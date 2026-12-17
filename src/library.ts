import {
  CHAPTER_RETRY_DELAYS_MS,
  CHECK_FAILURE_DELAY_MAX_MS,
  CHECK_FAILURE_DELAY_MS,
  upstreamCooldownScheduleMs,
  type Config,
} from "./config";
import type { LibraryDb } from "./db";
import { ApiError, badRequest, conflict, notFound } from "./errors";
import type { EventHub } from "./events";
import { buildEpub } from "./export/epub";
import { encodeChapterContent, decodeChapterContent } from "./export/encoding";
import { buildTxt } from "./export/txt";
import {
  toApiBook,
  toApiChapter,
  toApiUpstream,
  type ApiBook,
  type ApiChapter,
  type ApiUpstream,
} from "./serializers";
import type {
  BookRecord,
  ChapterCounts,
  ChapterWithoutContent,
  UpstreamState,
} from "./types";
import { EMPTY_COUNTS } from "./types";
import { RiskControlError, UpstreamError } from "./upstream/errors";
import type { AppChapterResult, FanqieAppClient } from "./upstream/app/client";
import type {
  ChapterCommentSummary,
  CommentPage,
  CommentSort,
  ReplyPage,
} from "./upstream/app/comments";
import {
  RANK_BOARDS,
  isDiscoverBookId,
  isRankCategory,
  type CategoryDirectory,
  type CategoryPage,
  type DiscoverBook,
  type DiscoverGender,
  type RankBoardConfig,
  type RankType,
  type RankedBook,
  type SearchSuggestion,
} from "./upstream/app/discovery";
import { normalizeAuthorNote, parseAppXhtmlContent } from "./upstream/app/xhtml";
import { FanqieClient } from "./upstream/fanqie";
import { countWords, errorMessage, safeFilename } from "./util";
import { Wakeup } from "./wakeup";

const COMMENT_SUMMARY_TTL_MS = 5 * 60_000;
const COMMENT_PAGE_TTL_MS = 2 * 60_000;
const COMMENT_CACHE_LIMIT = 300;
const DISCOVER_SEARCH_TTL_MS = 5 * 60_000;
const DISCOVER_SUGGEST_TTL_MS = 10 * 60_000;
const DISCOVER_CATEGORIES_TTL_MS = 6 * 60 * 60_000;
const DISCOVER_LIST_TTL_MS = 5 * 60_000;
const DISCOVER_RANK_TTL_MS = 15 * 60_000;
const DISCOVER_BOOK_TTL_MS = 10 * 60_000;
const DISCOVER_CACHE_LIMIT = 400;
const RANK_PAGE_SIZE = 20;
const RANK_MAX = 100;

export type DiscoverItem = DiscoverBook & { inLibrary: boolean };
export type RankedItem = RankedBook & { inLibrary: boolean };

export interface DiscoverListResult {
  items: DiscoverItem[];
  nextOffset: number | null;
}

export interface RankResult {
  gender: DiscoverGender;
  type: RankType;
  categoryId: number;
  items: RankedItem[];
  total: number;
  nextOffset: number | null;
  version: string | null;
}

function statsFromDiscover(book: DiscoverBook) {
  return {
    score: book.score,
    readCount: book.readCount,
    category: book.category,
    tags: book.tags,
    serialStatus: book.serialStatus,
  };
}

export interface CheckResult {
  book: ApiBook;
  added: number;
  queued: number;
}

export interface AddBookResult {
  book: ApiBook;
  created: boolean;
  added: number;
  queued: number;
}

export interface LibraryServiceOptions {
  config: Config;
  db: LibraryDb;
  client: FanqieClient;
  appClient: FanqieAppClient;
  hub: EventHub;
  now?: () => number;
  random?: () => number;
  log?: (message: string) => void;
  /** Test hooks; production uses the defaults from config.ts. */
  chapterRetryDelaysMs?: number[];
  checkFailureDelayMs?: number;
  checkFailureDelayMaxMs?: number;
  cooldownDelayMs?: (streak: number) => number;
}

export class LibraryService {
  readonly config: Config;
  readonly db: LibraryDb;
  readonly client: FanqieClient;
  readonly appClient: FanqieAppClient;
  readonly hub: EventHub;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly log: (message: string) => void;
  private readonly chapterRetryDelaysMs: number[];
  private readonly checkFailureDelayMs: number;
  private readonly checkFailureDelayMaxMs: number;
  private readonly cooldownDelayMs: (streak: number) => number;
  private readonly workerWake = new Wakeup();
  private readonly schedulerWake = new Wakeup();
  private readonly checksInFlight = new Map<string, Promise<CheckResult>>();
  private readonly commentCache = new Map<string, { expiresAt: number; value: unknown }>();
  private readonly discoverCache = new Map<string, { expiresAt: number; value: unknown }>();
  private readonly discoverInFlight = new Map<string, Promise<unknown>>();
  private workerDone: Promise<void> | null = null;
  private schedulerDone: Promise<void> | null = null;
  private stopping = false;

  constructor(options: LibraryServiceOptions) {
    this.config = options.config;
    this.db = options.db;
    this.client = options.client;
    this.appClient = options.appClient;
    this.hub = options.hub;
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? (() => Math.random());
    this.log = options.log ?? ((message) => console.error(message));
    this.chapterRetryDelaysMs = options.chapterRetryDelaysMs ?? CHAPTER_RETRY_DELAYS_MS;
    this.checkFailureDelayMs = options.checkFailureDelayMs ?? CHECK_FAILURE_DELAY_MS;
    this.checkFailureDelayMaxMs = options.checkFailureDelayMaxMs ?? CHECK_FAILURE_DELAY_MAX_MS;
    this.cooldownDelayMs = options.cooldownDelayMs ?? upstreamCooldownScheduleMs;
    this.client.setBeforeRequest(() => this.assertUpstreamAllowed());
    this.appClient.setBeforeRequest(() => this.assertUpstreamAllowed());
  }

  // ---------------------------------------------------------------------------
  // Lifecycle loops

  start(): void {
    if (this.workerDone || this.schedulerDone) return;
    this.stopping = false;
    const recovered = this.db.resetDownloadingOnStartup(this.now());
    if (recovered > 0) {
      this.log(`[startup] returned ${recovered} interrupted chapter(s) to the queue`);
    }
    this.schedulerDone = this.schedulerLoop();
    this.workerDone = this.workerLoop();
  }

  async stop(timeoutMs = 25_000): Promise<void> {
    this.stopping = true;
    this.workerWake.wake();
    this.schedulerWake.wake();
    const done = [this.workerDone, this.schedulerDone].filter(
      (p): p is Promise<void> => p !== null,
    );
    this.workerDone = null;
    this.schedulerDone = null;
    if (done.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const settled = Promise.allSettled(done).then(() => undefined);
    await Promise.race([
      settled,
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          this.log(
            `[shutdown] background loops did not stop within ${timeoutMs}ms; continuing shutdown`,
          );
          resolve();
        }, timeoutMs);
      }),
    ]);
    if (timer !== null) clearTimeout(timer);
  }

  get isStopping(): boolean {
    return this.stopping;
  }

  private wakeAll(): void {
    this.workerWake.wake();
    this.schedulerWake.wake();
  }

  // ---------------------------------------------------------------------------
  // Upstream cooldown / state

  private upstreamState(): UpstreamState {
    return this.db.getUpstreamState();
  }

  upstreamView(): ApiUpstream {
    return toApiUpstream(this.upstreamState(), this.now());
  }

  private cooldownUntil(): number | null {
    const state = this.upstreamState();
    if (
      state.state === "cooldown" &&
      state.cooldownUntil !== null &&
      state.cooldownUntil > this.now()
    ) {
      return state.cooldownUntil;
    }
    return null;
  }

  private assertUpstreamAllowed(): void {
    const until = this.cooldownUntil();
    if (until !== null) {
      const waitSeconds = Math.max(1, Math.ceil((until - this.now()) / 1000));
      throw new RiskControlError(
        `Fanqie verification cooldown is active; retry in ${waitSeconds}s or POST /api/upstream/resume`,
      );
    }
  }

  private noteRiskControl(error: RiskControlError): void {
    if (this.cooldownUntil() !== null) return;
    const now = this.now();
    const previous = this.upstreamState();
    const streak = previous.streak + 1;
    const delay = this.cooldownDelayMs(streak);
    const state: UpstreamState = {
      state: "cooldown",
      cooldownUntil: now + delay,
      message: `${error.message}. Pausing upstream requests until ${new Date(now + delay).toISOString()}.`,
      streak,
      updatedAt: now,
    };
    this.db.setUpstreamState(state);
    this.hub.publish("upstream.updated", { upstream: toApiUpstream(state, now) });
    this.wakeAll();
  }

  private noteUpstreamSuccess(): void {
    const previous = this.upstreamState();
    if (previous.state === "ready" && previous.streak === 0 && previous.message === null) return;
    const now = this.now();
    const state: UpstreamState = {
      state: "ready",
      cooldownUntil: null,
      message: null,
      streak: 0,
      updatedAt: now,
    };
    this.db.setUpstreamState(state);
    this.hub.publish("upstream.updated", { upstream: toApiUpstream(state, now) });
    if (previous.state === "cooldown") this.wakeAll();
  }

  private async withUpstream<T>(fn: () => Promise<T>): Promise<T> {
    this.assertUpstreamAllowed();
    try {
      const result = await fn();
      this.noteUpstreamSuccess();
      return result;
    } catch (error) {
      if (error instanceof RiskControlError) {
        this.noteRiskControl(error);
      }
      throw error;
    }
  }

  /** Manually clear a cooldown to retry immediately (does not bypass checks). */
  upstreamResume(): ApiUpstream {
    const now = this.now();
    const previous = this.upstreamState();
    const state: UpstreamState = {
      state: "ready",
      cooldownUntil: null,
      message: null,
      // Keep the streak so repeated risky retries still escalate; a successful
      // upstream request resets it in noteUpstreamSuccess().
      streak: previous.streak,
      updatedAt: now,
    };
    this.db.setUpstreamState(state);
    const view = toApiUpstream(state, now);
    this.hub.publish("upstream.updated", { upstream: view });
    this.wakeAll();
    return view;
  }

  // ---------------------------------------------------------------------------
  // Read API helpers

  health(): {
    ok: true;
    version: string;
    now: number;
    upstream: ApiUpstream;
  } {
    return {
      ok: true,
      version: this.config.version,
      now: this.now(),
      upstream: this.upstreamView(),
    };
  }

  private countsFor(bookId: string): ChapterCounts {
    return this.db.getChapterCounts(bookId);
  }

  summaryFor(bookId: string): ApiBook | null {
    const book = this.db.getBook(bookId);
    if (!book) return null;
    return toApiBook(book, this.countsFor(bookId));
  }

  listBooks(): ApiBook[] {
    const counts = this.db.getAllChapterCounts();
    return this.db.listBooks().map((book) => toApiBook(book, counts.get(book.bookId) ?? EMPTY_COUNTS()));
  }

  getBookDetail(bookId: string): { book: ApiBook; chapters: ApiChapter[] } {
    const book = this.requireBook(bookId);
    const chapters = this.db.getChapters(bookId).map(toApiChapter);
    return { book, chapters };
  }

  private requireBook(bookId: string): ApiBook {
    const summary = this.summaryFor(bookId);
    if (!summary) throw notFound();
    return summary;
  }

  private requireBookRecord(bookId: string) {
    const book = this.db.getBook(bookId);
    if (!book) throw notFound();
    return book;
  }

  getChapterContent(
    bookId: string,
    chapterId: string,
  ): {
    id: string;
    title: string;
    paragraphs: string[];
    paragraphIndices: number[];
    authorNote: string | null;
    wordCount: number;
  } {
    this.requireBookRecord(bookId);
    const chapter = this.db.getChapter(bookId, chapterId);
    if (!chapter || chapter.status !== "done" || !chapter.content) {
      throw new ApiError(404, "not_downloaded", "That chapter has not been downloaded yet");
    }
    const decoded = decodeChapterContent(chapter.content);
    if (!decoded) {
      throw new ApiError(500, "corrupt_content", "Stored chapter content could not be decoded");
    }
    const paragraphIndices =
      decoded.paragraphIndices &&
      decoded.paragraphIndices.length === decoded.paragraphs.length
        ? decoded.paragraphIndices
        : decoded.paragraphs.map((_, index) => index);
    return {
      id: chapter.itemId,
      title: decoded.title || chapter.title,
      paragraphs: decoded.paragraphs,
      paragraphIndices,
      authorNote: decoded.authorNote ?? null,
      wordCount: chapter.wordCount ?? decoded.paragraphs.join("").replace(/\s+/g, "").length,
    };
  }

  // ---------------------------------------------------------------------------
  // Read-only comments (cached briefly in memory)

  private requireChapterForComments(bookId: string, chapterId: string): ChapterWithoutContent {
    this.requireBookRecord(bookId);
    const chapter = this.db.getChapter(bookId, chapterId);
    if (!chapter) throw new ApiError(404, "not_found", "Chapter not found");
    const { content: _content, ...withoutContent } = chapter;
    return withoutContent as ChapterWithoutContent;
  }

  private cacheGet<T>(
    cache: Map<string, { expiresAt: number; value: unknown }>,
    key: string,
  ): T | null {
    const entry = cache.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      cache.delete(key);
      return null;
    }
    return entry.value as T;
  }

  private cacheSet(
    cache: Map<string, { expiresAt: number; value: unknown }>,
    limit: number,
    key: string,
    value: unknown,
    ttlMs: number,
  ): void {
    if (cache.size >= limit) {
      const now = this.now();
      for (const [cachedKey, entry] of cache) {
        if (entry.expiresAt <= now) cache.delete(cachedKey);
      }
      while (cache.size >= limit) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
    }
    cache.set(key, { expiresAt: this.now() + ttlMs, value });
  }

  private commentCacheGet<T>(key: string): T | null {
    return this.cacheGet<T>(this.commentCache, key);
  }

  private commentCacheSet(key: string, value: unknown, ttlMs: number): void {
    this.cacheSet(this.commentCache, COMMENT_CACHE_LIMIT, key, value, ttlMs);
  }

  async getChapterCommentSummary(
    bookId: string,
    chapterId: string,
  ): Promise<ChapterCommentSummary> {
    const chapter = this.requireChapterForComments(bookId, chapterId);
    const key = `summary:${bookId}:${chapter.itemId}`;
    const cached = this.commentCacheGet<ChapterCommentSummary>(key);
    if (cached) return cached;
    const value = await this.withUpstream(() =>
      this.appClient.getChapterCommentSummary(bookId, chapter.itemId),
    );
    this.commentCacheSet(key, value, COMMENT_SUMMARY_TTL_MS);
    return value;
  }

  async getParagraphComments(
    bookId: string,
    chapterId: string,
    paraIndex: number,
    options: { sort: CommentSort; cursor?: string },
  ): Promise<CommentPage> {
    const chapter = this.requireChapterForComments(bookId, chapterId);
    const cursor = options.cursor ?? "";
    const key = `para:${bookId}:${chapter.itemId}:${paraIndex}:${options.sort}:${cursor}`;
    const cached = this.commentCacheGet<CommentPage>(key);
    if (cached) return cached;
    const value = await this.withUpstream(() =>
      this.appClient.getParagraphComments(bookId, chapter.itemId, paraIndex, {
        sort: options.sort,
        cursor,
      }),
    );
    this.commentCacheSet(key, value, COMMENT_PAGE_TTL_MS);
    return value;
  }

  async getChapterComments(
    bookId: string,
    chapterId: string,
    options: { sort: CommentSort; cursor?: string },
  ): Promise<CommentPage> {
    const chapter = this.requireChapterForComments(bookId, chapterId);
    const cursor = options.cursor ?? "";
    const key = `chapter:${bookId}:${chapter.itemId}:${options.sort}:${cursor}`;
    const cached = this.commentCacheGet<CommentPage>(key);
    if (cached) return cached;
    const value = await this.withUpstream(() =>
      this.appClient.getChapterComments(bookId, chapter.itemId, {
        sort: options.sort,
        cursor,
      }),
    );
    this.commentCacheSet(key, value, COMMENT_PAGE_TTL_MS);
    return value;
  }

  async getCommentReplies(
    bookId: string,
    chapterId: string,
    commentId: string,
    cursor = "",
  ): Promise<ReplyPage> {
    const chapter = this.requireChapterForComments(bookId, chapterId);
    const key = `replies:${bookId}:${chapter.itemId}:${commentId}:${cursor}`;
    const cached = this.commentCacheGet<ReplyPage>(key);
    if (cached) return cached;
    const value = await this.withUpstream(() =>
      this.appClient.getCommentReplies(bookId, chapter.itemId, commentId, { cursor }),
    );
    this.commentCacheSet(key, value, COMMENT_PAGE_TTL_MS);
    return value;
  }

  // ---------------------------------------------------------------------------
  // Book discovery (read-only; cached briefly in memory, deduplicated in flight)

  private async discoverCached<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
    const cached = this.cacheGet<T>(this.discoverCache, key);
    if (cached) return cached;
    const pending = this.discoverInFlight.get(key) as Promise<T> | undefined;
    if (pending) return pending;
    const promise = this.withUpstream(load)
      .then((value) => {
        this.cacheSet(this.discoverCache, DISCOVER_CACHE_LIMIT, key, value, ttlMs);
        return value;
      })
      .finally(() => {
        this.discoverInFlight.delete(key);
      });
    this.discoverInFlight.set(key, promise);
    return promise;
  }

  private markLibrary<T extends DiscoverBook>(items: T[]): Array<T & { inLibrary: boolean }> {
    const ids = this.db.libraryBookIds();
    return items.map((item) => ({ ...item, inLibrary: ids.has(item.id) }));
  }

  /** Keep stored stats of library books fresh whenever discovery sees them. */
  private absorbStats(books: Iterable<DiscoverBook>): void {
    const ids = this.db.libraryBookIds();
    if (ids.size === 0) return;
    const now = this.now();
    for (const book of books) {
      if (!ids.has(book.id)) continue;
      if (this.db.setBookStats(book.id, statsFromDiscover(book), now)) this.publishBook(book.id);
    }
  }

  async discoverSearch(query: string, offset: number): Promise<DiscoverListResult & { query: string }> {
    const q = query.trim().replace(/\s+/g, " ");
    if (!q) throw badRequest("q must be a non-empty search query");
    if (Array.from(q).length > 60) throw badRequest("q must be at most 60 characters");
    const page = await this.discoverCached(`search:${offset}:${q}`, DISCOVER_SEARCH_TTL_MS, () =>
      this.appClient.searchBooks(q, offset),
    );
    this.absorbStats(page.items);
    return { query: q, items: this.markLibrary(page.items), nextOffset: page.nextOffset };
  }

  async discoverSuggest(query: string): Promise<SearchSuggestion[]> {
    const q = query.trim().replace(/\s+/g, " ");
    if (!q) return [];
    if (Array.from(q).length > 60) throw badRequest("q must be at most 60 characters");
    return this.discoverCached(`suggest:${q}`, DISCOVER_SUGGEST_TTL_MS, () =>
      this.appClient.searchSuggestions(q),
    );
  }

  discoverCategories(gender: DiscoverGender): Promise<CategoryDirectory> {
    return this.discoverCached(`categories:${gender}`, DISCOVER_CATEGORIES_TTL_MS, () =>
      this.appClient.getCategoryDirectory(gender),
    );
  }

  async discoverCategoryBooks(options: {
    categoryId: number;
    gender: DiscoverGender;
    offset: number;
    sort?: string;
    status?: string;
    words?: string;
    sub?: string;
  }): Promise<Omit<CategoryPage, "items"> & { items: DiscoverItem[] }> {
    const key = [
      "category",
      options.gender,
      options.categoryId,
      options.offset,
      options.sort ?? "",
      options.status ?? "",
      options.words ?? "",
      options.sub ?? "",
    ].join(":");
    const page = await this.discoverCached(key, DISCOVER_LIST_TTL_MS, () =>
      this.appClient.getCategoryBooks(options),
    );
    this.absorbStats(page.items);
    return { ...page, items: this.markLibrary(page.items) };
  }

  discoverRankBoards(): RankBoardConfig {
    return RANK_BOARDS;
  }

  async discoverRank(options: {
    gender: DiscoverGender;
    type: RankType;
    categoryId: number;
    offset: number;
  }): Promise<RankResult> {
    const { gender, type, categoryId, offset } = options;
    if (!isRankCategory(gender, categoryId)) {
      throw new ApiError(404, "not_found", "There is no ranking for that category");
    }
    if (!Number.isInteger(offset) || offset < 0 || offset >= RANK_MAX || offset % RANK_PAGE_SIZE !== 0) {
      throw badRequest(`offset must be a multiple of ${RANK_PAGE_SIZE} below ${RANK_MAX}`);
    }
    const key = `rank:${gender}:${type}:${categoryId}:${offset}`;
    const page = await this.discoverCached(key, DISCOVER_RANK_TTL_MS, async () => {
      const ranked = await this.client.fetchRank({
        gender,
        type,
        categoryId,
        offset,
        limit: RANK_PAGE_SIZE,
      });
      const details =
        ranked.entries.length > 0
          ? await this.appClient.getBookDetails(ranked.entries.map((entry) => entry.bookId))
          : new Map<string, DiscoverBook>();
      const items: RankedBook[] = [];
      for (const entry of ranked.entries) {
        const book = details.get(entry.bookId);
        if (!book) continue;
        items.push({
          ...book,
          // The ranking's own reader count is what it is sorted by.
          readCount: entry.readCount || book.readCount,
          rank: entry.rank,
          rankChange: entry.rankChange,
        });
      }
      const total = Math.min(ranked.total, RANK_MAX);
      const next = offset + RANK_PAGE_SIZE;
      return {
        items,
        total,
        nextOffset: ranked.entries.length > 0 && next < total ? next : null,
        version: ranked.version,
      };
    });
    this.absorbStats(page.items);
    return { gender, type, categoryId, ...page, items: this.markLibrary(page.items) };
  }

  async discoverBook(bookId: string): Promise<{ book: DiscoverItem }> {
    if (!isDiscoverBookId(bookId)) throw badRequest("Book ID must be numeric");
    const book = await this.discoverCached(`book:${bookId}`, DISCOVER_BOOK_TTL_MS, async () => {
      const details = await this.appClient.getBookDetails([bookId]);
      const found = details.get(bookId);
      if (!found) {
        throw new UpstreamError("upstream_not_found", "Book not found on Fanqie", {
          retryable: false,
          httpStatus: 404,
        });
      }
      return found;
    });
    this.absorbStats([book]);
    return { book: this.markLibrary([book])[0]! };
  }

  /**
   * Best-effort app stats for add/check. Ordinary failures keep the previous
   * stats; verification/rate-limit answers still propagate to the cooldown.
   */
  private async fetchStatsSafe(bookId: string): Promise<DiscoverBook | null> {
    try {
      return (await this.appClient.getBookDetails([bookId])).get(bookId) ?? null;
    } catch (error) {
      if (error instanceof RiskControlError) throw error;
      this.log(`[stats] could not refresh app stats for ${bookId}: ${errorMessage(error)}`);
      return null;
    }
  }

  exportBook(
    bookId: string,
    format: string,
  ): { data: Uint8Array; filename: string; contentType: string } {
    const book = this.requireBookRecord(bookId);
    if (format !== "txt" && format !== "epub") {
      throw badRequest("format must be txt or epub");
    }
    const chapters = this.db.getChaptersWithContent(bookId);
    const items = chapters.map((chapter) => ({ chapter, content: chapter.content }));
    const now = this.now();
    const data =
      format === "epub" ? buildEpub(book, items, new Date(now)) : buildTxt(book, items);
    if (data.length === 0) {
      throw conflict("no_content", "No downloaded chapters are available to export yet");
    }
    const base = safeFilename(book.title, `fanqie-${bookId}`);
    return {
      data,
      filename: `${base}.${format}`,
      contentType: format === "epub" ? "application/epub+zip" : "text/plain; charset=utf-8",
    };
  }

  // ---------------------------------------------------------------------------
  // Mutations

  private nextCheckAt(now: number): number {
    const interval = this.config.updateIntervalMinutes * 60_000;
    const jitter = (this.random() * 2 - 1) * interval * 0.1;
    return Math.round(now + interval + jitter);
  }

  async addBook(
    input: string,
    options: { autoUpdate: boolean; startDownload: boolean },
  ): Promise<AddBookResult> {
    const fetched = await this.withUpstream(async () => {
      const resolved = await this.client.resolveImport(input);
      const metadata = await this.client.fetchBookInfo(resolved.bookId);
      const directory = await this.client.fetchDirectory(resolved.bookId);
      const stats = await this.fetchStatsSafe(resolved.bookId);
      return {
        bookId: resolved.bookId,
        metadata: {
          ...metadata,
          serialStatus: stats?.serialStatus ?? metadata.serialStatus,
          latestChapterTitle: directory.latestChapterTitle ?? metadata.latestChapterTitle,
        },
        entries: directory.entries,
        stats,
      };
    });

    const now = this.now();
    const existing = this.db.getBook(fetched.bookId);
    const created = existing === null;
    const { book } = this.db.upsertBook(fetched.metadata, {
      sourceInput: input.trim(),
      autoUpdate: options.autoUpdate,
      now,
      nextCheckAt: options.autoUpdate ? this.nextCheckAt(now) : null,
    });
    const queueNew = created
      ? options.startDownload && !book.paused
      : !book.paused && (options.startDownload || book.autoUpdate);
    const refresh = this.db.refreshDirectory(fetched.bookId, fetched.entries, {
      now,
      queueNew,
    });
    this.db.markBookCheckSuccess(
      fetched.bookId,
      fetched.metadata,
      now,
      book.autoUpdate ? this.nextCheckAt(now) : null,
    );
    if (fetched.stats) this.db.setBookStats(fetched.bookId, statsFromDiscover(fetched.stats), now);
    this.publishBook(fetched.bookId);
    this.wakeAll();
    return {
      book: this.requireBook(fetched.bookId),
      created,
      added: refresh.added,
      queued: refresh.queued,
    };
  }

  private performCheck(bookId: string): Promise<CheckResult> {
    const inFlight = this.checksInFlight.get(bookId);
    if (inFlight) return inFlight;
    const promise = this.doCheck(bookId).finally(() => {
      this.checksInFlight.delete(bookId);
    });
    this.checksInFlight.set(bookId, promise);
    return promise;
  }

  private async doCheck(bookId: string): Promise<CheckResult> {
    this.requireBookRecord(bookId);
    try {
      const fetched = await this.withUpstream(async () => {
        const metadata = await this.client.fetchBookInfo(bookId);
        const directory = await this.client.fetchDirectory(bookId);
        const stats = await this.fetchStatsSafe(bookId);
        return {
          metadata: {
            ...metadata,
            serialStatus: stats?.serialStatus ?? metadata.serialStatus,
            latestChapterTitle: directory.latestChapterTitle ?? metadata.latestChapterTitle,
          },
          entries: directory.entries,
          stats,
        };
      });
      const still = this.db.getBook(bookId);
      if (!still) throw notFound();
      const now = this.now();
      const queueNew = still.autoUpdate && !still.paused;
      const refresh = this.db.refreshDirectory(bookId, fetched.entries, { now, queueNew });
      this.db.markBookCheckSuccess(
        bookId,
        fetched.metadata,
        now,
        still.autoUpdate ? this.nextCheckAt(now) : null,
      );
      if (fetched.stats) this.db.setBookStats(bookId, statsFromDiscover(fetched.stats), now);
      const book = this.summaryFor(bookId);
      if (!book) throw notFound();
      this.publishBook(bookId);
      this.wakeAll();
      return { book, added: refresh.added, queued: refresh.queued };
    } catch (error) {
      if (error instanceof ApiError) throw error;
      const still = this.db.getBook(bookId);
      if (!still) throw notFound();
      const now = this.now();
      this.db.markBookCheckFailure(
        bookId,
        errorMessage(error),
        now,
        this.checkFailureDelayMs,
        this.checkFailureDelayMaxMs,
      );
      this.publishBook(bookId);
      this.schedulerWake.wake();
      throw error;
    }
  }

  async checkBook(bookId: string): Promise<CheckResult> {
    this.requireBookRecord(bookId);
    this.assertUpstreamAllowed();
    const result = await this.performCheck(bookId);
    return { ...result, book: this.requireBook(bookId) };
  }

  updateBook(bookId: string, patch: { autoUpdate?: boolean; paused?: boolean }): ApiBook {
    const book = this.requireBookRecord(bookId);
    const now = this.now();
    if (patch.paused !== undefined && patch.paused !== book.paused) {
      this.db.setBookPaused(bookId, patch.paused, now);
    }
    if (patch.autoUpdate !== undefined && patch.autoUpdate !== book.autoUpdate) {
      this.db.setBookAutoUpdate(bookId, patch.autoUpdate, now, patch.autoUpdate ? now : null);
    }
    const summary = this.requireBook(bookId);
    this.hub.publish("book.updated", { book: summary });
    this.wakeAll();
    return summary;
  }

  deleteBook(bookId: string): void {
    this.requireBookRecord(bookId);
    this.db.deleteBook(bookId);
    this.hub.publish("book.removed", { bookId });
    this.wakeAll();
  }

  queueDownload(
    bookId: string,
    scope: "missing" | "failed" | "chapters",
    chapterIds: string[],
  ): { queued: number; skippedLocked: number } {
    const book = this.requireBookRecord(bookId);
    if (book.paused) {
      throw conflict("book_paused", "Book is paused; resume it before downloading");
    }
    if (scope === "chapters" && chapterIds.length === 0) {
      throw badRequest("chapterIds must be a non-empty array when scope is chapters");
    }
    const result = this.db.queueChapters(bookId, scope, chapterIds, this.now());
    this.publishBook(bookId);
    this.workerWake.wake();
    return result;
  }

  // ---------------------------------------------------------------------------
  // Events

  private publishBook(bookId: string): void {
    const book = this.summaryFor(bookId);
    if (book) this.hub.publish("book.updated", { book });
  }

  private publishChapter(bookId: string, itemId: string): void {
    const chapter = this.db.getChapter(bookId, itemId);
    if (!chapter) return;
    const { content: _content, ...withoutContent } = chapter;
    this.hub.publish("chapter.updated", {
      bookId,
      chapter: toApiChapter(withoutContent as ChapterWithoutContent),
    });
  }

  private publishBatchChanges(bookId: string, itemIds: string[]): void {
    for (const itemId of itemIds) this.publishChapter(bookId, itemId);
    this.publishBook(bookId);
  }

  // ---------------------------------------------------------------------------
  // Worker: fetches batches through the anonymous app gateway

  private async workerLoop(): Promise<void> {
    while (!this.stopping) {
      try {
        const now = this.now();
        const cooldown = this.cooldownUntil();
        if (cooldown !== null) {
          await this.workerWake.wait(cooldown - now);
          continue;
        }
        const wake = this.db.nextQueueWakeup();
        if (!wake) {
          await this.workerWake.wait();
          continue;
        }
        if (wake.earliest > now) {
          await this.workerWake.wait(wake.earliest - now);
          continue;
        }
        const claimed = this.db.claimNextBatch(30, now);
        if (!claimed) {
          await this.workerWake.wait(1000);
          continue;
        }
        if (this.stopping) {
          // Do not start new work during shutdown; put the claim back.
          const releasedAt = this.now();
          for (const chapter of claimed.chapters) {
            this.db.releaseDownloading(claimed.book.bookId, chapter.itemId, releasedAt);
          }
          break;
        }
        await this.processBatch(claimed.book, claimed.chapters);
      } catch (error) {
        if (this.stopping) break;
        this.log(`[worker] unexpected error: ${errorMessage(error)}`);
        await this.workerWake.wait(5000);
      }
    }
  }

  private async processBatch(book: BookRecord, chapters: ChapterWithoutContent[]): Promise<void> {
    const bookId = book.bookId;
    const itemIds = chapters.map((chapter) => chapter.itemId);
    let results: Map<string, AppChapterResult>;
    try {
      results = await this.withUpstream(() =>
        this.appClient.fetchChapters(itemIds, bookId),
      );
    } catch (error) {
      const now = this.now();
      if (!this.db.getBook(bookId)) return;
      if (error instanceof RiskControlError) {
        // Hand the batch back without consuming attempts; the global
        // cooldown (set by withUpstream) pauses the worker.
        for (const chapter of chapters) {
          this.db.releaseDownloading(bookId, chapter.itemId, now);
        }
        this.publishBatchChanges(bookId, itemIds);
        return;
      }
      const errorCode = error instanceof UpstreamError ? error.code : "download_error";
      const retryable = error instanceof UpstreamError ? error.retryable : true;
      const message = errorMessage(error);
      for (const chapter of chapters) {
        this.applyChapterFailure(
          bookId,
          chapter.itemId,
          { code: errorCode, message, retryable },
          now,
        );
      }
      this.publishBatchChanges(bookId, itemIds);
      return;
    }

    if (!this.db.getBook(bookId)) return;
    const now = this.now();
    for (const chapter of chapters) {
      const result = results.get(chapter.itemId);
      if (!result) {
        this.applyChapterFailure(
          bookId,
          chapter.itemId,
          {
            code: "missing_result",
            message: "App gateway returned no result for this chapter",
            retryable: true,
          },
          now,
        );
        continue;
      }
      if (!result.ok) {
        this.applyChapterFailure(
          bookId,
          chapter.itemId,
          { code: result.code, message: result.message, retryable: result.retryable },
          now,
        );
        continue;
      }
      let parsed: ReturnType<typeof parseAppXhtmlContent>;
      try {
        parsed = parseAppXhtmlContent(result.xhtml);
      } catch {
        parsed = { paragraphs: [], paragraphIndices: [] };
      }
      if (parsed.paragraphs.length === 0) {
        this.applyChapterFailure(
          bookId,
          chapter.itemId,
          {
            code: "parse_error",
            message: "App gateway chapter content had no readable paragraphs",
            retryable: true,
          },
          now,
        );
        continue;
      }
      try {
        const content = encodeChapterContent({
          title: chapter.title,
          paragraphs: parsed.paragraphs,
          paragraphIndices: parsed.paragraphIndices,
          authorNote: normalizeAuthorNote(result.authorSpeak),
        });
        this.db.finishChapterSuccess(bookId, chapter.itemId, {
          content,
          wordCount: countWords(parsed.paragraphs),
          now,
        });
      } catch (error) {
        this.applyChapterFailure(
          bookId,
          chapter.itemId,
          {
            code: "storage_error",
            message: `Could not store chapter: ${errorMessage(error)}`,
            retryable: true,
          },
          now,
        );
      }
    }
    this.publishBatchChanges(bookId, itemIds);
  }

  private applyChapterFailure(
    bookId: string,
    itemId: string,
    failure: { code: string; message: string; retryable: boolean },
    now: number,
  ): void {
    if (!this.db.getBook(bookId)) return;
    this.db.finishChapterFailure(bookId, itemId, {
      errorCode: failure.code,
      message: failure.message,
      now,
      maxAttempts: this.config.maxChapterAttempts,
      retryDelaysMs: this.chapterRetryDelaysMs,
      retryable: failure.retryable,
    });
  }

  // ---------------------------------------------------------------------------
  // Scheduler: periodic directory checks

  private async schedulerLoop(): Promise<void> {
    while (!this.stopping) {
      try {
        const now = this.now();
        const cooldown = this.cooldownUntil();
        if (cooldown !== null) {
          await this.schedulerWake.wait(cooldown - now);
          continue;
        }
        const due = this.db.getDueBooks(now);
        if (due.length > 0) {
          const book = due[0]!;
          const inFlight = this.checksInFlight.get(book.bookId);
          if (inFlight) {
            await inFlight.catch(() => undefined);
            continue;
          }
          try {
            await this.performCheck(book.bookId);
          } catch (error) {
            if (!(error instanceof ApiError)) {
              this.log(`[scheduler] check failed for ${book.bookId}: ${errorMessage(error)}`);
            }
          }
          continue;
        }
        const next = this.db.getNextCheckDueAt();
        if (next === null) {
          await this.schedulerWake.wait();
          continue;
        }
        const waitMs = next - this.now();
        await this.schedulerWake.wait(Math.max(0, waitMs));
      } catch (error) {
        if (this.stopping) break;
        this.log(`[scheduler] unexpected error: ${errorMessage(error)}`);
        await this.schedulerWake.wait(5000);
      }
    }
  }
}

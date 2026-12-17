// Typed client for the Fanqie Library backend HTTP API (src/http/server.ts).
// All requests are same-origin and relative; bodies are always JSON.

// Every chapter is fetched for free through Fanqie's anonymous app gateway, so
// the UI has no "locked" state. The wire schema still allows a legacy `locked`
// status/count (backward compatibility); `normalizeBook`/`normalizeChapter`
// fold it into `pending`, which is how the backend now treats such rows.
export type ChapterStatus = "pending" | "queued" | "downloading" | "done" | "failed";
export const CHAPTER_STATUSES: ChapterStatus[] = ["done", "downloading", "queued", "pending", "failed"];

export interface Counts {
  pending: number;
  queued: number;
  downloading: number;
  done: number;
  failed: number;
  total: number;
}

export interface Book {
  id: string;
  title: string;
  author: string;
  coverUrl: string | null;
  description: string;
  serialStatus: "ongoing" | "completed" | "unknown" | string;
  wordCount: number;
  chapterCount: number;
  autoUpdate: boolean;
  paused: boolean;
  latestChapterTitle: string | null;
  /** Fanqie reader score (0–10); null when unrated or not fetched yet. */
  score?: number | null;
  /** Current readers on Fanqie ("在读"). */
  readCount?: number | null;
  category?: string;
  tags?: string[];
  lastCheckedAt: number | null;
  lastCheckError: string | null;
  addedAt: number;
  updatedAt: number;
  counts: Counts;
}

export interface ErrorInfo {
  code: string;
  message: string;
}

export interface Chapter {
  id: string;
  order: number;
  volume: string;
  title: string;
  status: ChapterStatus;
  wordCount: number | null;
  error: ErrorInfo | null;
  attempts: number;
  downloadedAt: number | null;
}

export interface Upstream {
  state: "ready" | "cooldown" | string;
  cooldownUntil: number | null;
  message: string | null;
}

export interface ChapterContent {
  id: string;
  title: string;
  paragraphs: string[];
  /** Fanqie's paragraph index for each entry of `paragraphs` (may be non-sequential). */
  paragraphIndices?: number[];
  /** "作者有话说" as plain text, or null. */
  authorNote?: string | null;
  wordCount: number;
}

// ---------------------------------------------------------------- comments (read-only)

export type CommentSort = "hot" | "latest";

export interface CommentSummary {
  bookId: string;
  chapterId: string;
  paragraphs: Record<string, { count: number; authorCommented: boolean }>;
  chapterTitleCount: number;
  chapterTitleAuthorCommented: boolean;
  totalCount: number;
}

export interface CommentImage {
  url: string;
  width: number | null;
  height: number | null;
}

export interface Comment {
  id: string;
  text: string;
  author: string;
  userId: string | null;
  avatarUrl: string | null;
  isAuthor: boolean;
  isVip: boolean;
  badge: string | null;
  images: CommentImage[];
  createdAt: number | null;
  likes: number;
  liked: boolean;
  replyCount: number;
  replyTo: string | null;
  authorLiked: boolean;
  authorPinned: boolean;
}

export interface CommentPage {
  items: Comment[];
  total: number;
  cursor: string | null;
  hasMore: boolean;
  paraQuote?: string | null;
}

/** Only absolute http(s) URLs are ever used as image sources. */
export function safeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 4096) return null;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
  } catch {
    return null;
  }
}

const str = (v: unknown): string => (typeof v === "string" ? v : v == null ? "" : String(v));
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

/** Defensive normalization: comment data is untrusted upstream content. */
function normalizeComment(raw: Partial<Comment> & Record<string, unknown>): Comment {
  const images: CommentImage[] = [];
  for (const img of Array.isArray(raw.images) ? raw.images : []) {
    const url = safeHttpUrl((img as CommentImage | null)?.url);
    if (!url) continue;
    const w = num((img as CommentImage).width);
    const h = num((img as CommentImage).height);
    images.push({ url, width: w || null, height: h || null });
  }
  return {
    id: str(raw.id),
    text: str(raw.text),
    author: str(raw.author),
    userId: raw.userId == null ? null : str(raw.userId),
    avatarUrl: safeHttpUrl(raw.avatarUrl),
    isAuthor: raw.isAuthor === true,
    isVip: raw.isVip === true,
    badge: typeof raw.badge === "string" && raw.badge.trim() ? raw.badge.trim() : null,
    images,
    createdAt: typeof raw.createdAt === "number" && raw.createdAt > 0 ? raw.createdAt : null,
    likes: num(raw.likes),
    liked: false,
    replyCount: num(raw.replyCount),
    replyTo: typeof raw.replyTo === "string" && raw.replyTo ? raw.replyTo : null,
    authorLiked: raw.authorLiked === true,
    authorPinned: raw.authorPinned === true,
  };
}

function normalizePage(raw: CommentPage): CommentPage {
  const items = (Array.isArray(raw?.items) ? raw.items : []).map((c) => normalizeComment(c as Comment & Record<string, unknown>));
  const hasMore = raw?.hasMore === true && raw.cursor != null && raw.cursor !== "";
  return {
    items: items.filter((c) => c.id),
    total: num(raw?.total),
    cursor: hasMore ? str(raw.cursor) : null,
    hasMore,
    paraQuote: typeof raw?.paraQuote === "string" && raw.paraQuote.trim() ? raw.paraQuote : null,
  };
}

// ---------------------------------------------------------------- discovery (read-only)

export type Gender = "male" | "female";
export type RankType = "read" | "new";

export interface CategoryRef {
  id: number;
  name: string;
}

export interface DiscoverBook {
  id: string;
  title: string;
  author: string;
  coverUrl: string | null;
  abstract: string;
  category: string;
  categories: CategoryRef[];
  tags: string[];
  score: number | null;
  readCount: number;
  wordCount: number;
  chapterCount: number | null;
  serialStatus: "ongoing" | "completed" | "unknown";
  gender: Gender | null;
  roles: string[];
  qualityTags: string[];
  firstChapterTitle: string | null;
  lastChapterTitle: string | null;
  lastUpdatedAt: number | null;
  createdAt: number | null;
  inLibrary: boolean;
  /** Ranking boards only. */
  rank?: number;
  rankChange?: number;
}

export interface DiscoverList {
  items: DiscoverBook[];
  nextOffset: number | null;
}

export interface Suggestion {
  text: string;
  bookId: string | null;
  kind: "title" | "author" | "keyword";
}

export interface CategoryEntry {
  id: number;
  name: string;
  group: "theme" | "role" | "plot" | "other";
  coverUrl: string | null;
}

export interface FilterOption {
  value: string;
  label: string;
}

export interface CategoryListing extends DiscoverList {
  category: { id: number; name: string; description: string };
  filters: { sort: FilterOption[]; status: FilterOption[]; words: FilterOption[]; sub: FilterOption[] };
}

export interface RankBoards {
  genders: Array<{ gender: Gender; categories: CategoryRef[] }>;
  types: RankType[];
}

export interface RankListing extends DiscoverList {
  gender: Gender;
  type: RankType;
  categoryId: number;
  total: number;
  version: string | null;
}

const arr = <T,>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);

/** Defensive normalization of discovery books (untrusted upstream text). */
export function normalizeDiscoverBook(raw: Partial<DiscoverBook> & Record<string, unknown>): DiscoverBook {
  const score = typeof raw.score === "number" && raw.score > 0 && raw.score <= 10 ? raw.score : null;
  const status = raw.serialStatus === "ongoing" || raw.serialStatus === "completed" ? raw.serialStatus : "unknown";
  return {
    id: str(raw.id),
    title: str(raw.title),
    author: str(raw.author),
    coverUrl: safeHttpUrl(raw.coverUrl),
    abstract: str(raw.abstract),
    category: str(raw.category),
    categories: arr<CategoryRef>(raw.categories).filter((c) => c && Number.isInteger(c.id) && typeof c.name === "string"),
    tags: arr<unknown>(raw.tags).filter((x): x is string => typeof x === "string"),
    score,
    readCount: num(raw.readCount),
    wordCount: num(raw.wordCount),
    chapterCount: num(raw.chapterCount) || null,
    serialStatus: status,
    gender: raw.gender === "male" || raw.gender === "female" ? raw.gender : null,
    roles: arr<unknown>(raw.roles).filter((x): x is string => typeof x === "string"),
    qualityTags: arr<unknown>(raw.qualityTags).filter((x): x is string => typeof x === "string"),
    firstChapterTitle: typeof raw.firstChapterTitle === "string" ? raw.firstChapterTitle : null,
    lastChapterTitle: typeof raw.lastChapterTitle === "string" ? raw.lastChapterTitle : null,
    lastUpdatedAt: num(raw.lastUpdatedAt) || null,
    createdAt: num(raw.createdAt) || null,
    inLibrary: raw.inLibrary === true,
    rank: typeof raw.rank === "number" ? raw.rank : undefined,
    rankChange: typeof raw.rankChange === "number" ? raw.rankChange : undefined,
  };
}

function normalizeList<T extends DiscoverList>(raw: T): T {
  return {
    ...raw,
    items: arr<DiscoverBook & Record<string, unknown>>(raw.items).map(normalizeDiscoverBook).filter((b) => b.id && b.title),
    nextOffset: typeof raw.nextOffset === "number" ? raw.nextOffset : null,
  };
}

// ---------------------------------------------------------------- legacy normalization

export type WireCounts = Counts & { locked?: number };
export type WireBook = Omit<Book, "counts"> & { counts: WireCounts };
export type WireChapter = Omit<Chapter, "status"> & { status: ChapterStatus | "locked"; isLocked?: boolean };

export function normalizeBook(raw: WireBook): Book {
  const { locked = 0, ...counts } = raw.counts ?? ({} as WireCounts);
  return { ...raw, counts: locked > 0 ? { ...counts, pending: (counts.pending ?? 0) + locked } : counts };
}

export function normalizeChapter(raw: WireChapter): Chapter {
  const { isLocked: _ignored, status, ...rest } = raw;
  return { ...rest, status: status === "locked" ? "pending" : status };
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

/** Network-level failure (server unreachable). */
export const NETWORK_ERROR = "network_error";

async function parseError(res: Response): Promise<ApiError> {
  let code = `http_${res.status}`;
  let message = res.statusText || `HTTP ${res.status}`;
  try {
    const body = (await res.json()) as { error?: { code?: string; message?: string } };
    if (body?.error?.code) code = body.error.code;
    if (body?.error?.message) message = body.error.message;
  } catch {
    // Non-JSON error body; keep defaults.
  }
  return new ApiError(res.status, code, message);
}

async function request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const init: RequestInit = { method, signal, headers: { Accept: "application/json" } };
  if (method === "POST" || method === "PATCH" || method === "PUT") {
    init.headers = { Accept: "application/json", "Content-Type": "application/json" };
    init.body = JSON.stringify(body ?? {});
  }
  let res: Response;
  try {
    res = await fetch(path, init);
  } catch (err) {
    if ((err as Error)?.name === "AbortError") throw err;
    throw new ApiError(0, NETWORK_ERROR, (err as Error)?.message || "Network error");
  }
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as T;
}

const enc = encodeURIComponent;

export const api = {
  health: () =>
    request<{ ok: boolean; version: string; now: number; upstream: Upstream }>("GET", "/api/health"),
  books: async () => {
    const res = await request<{ books: WireBook[] }>("GET", "/api/books");
    return { books: res.books.map(normalizeBook) };
  },
  addBook: async (input: string, autoUpdate: boolean, startDownload: boolean) => {
    const res = await request<{ book: WireBook; created: boolean; added: number; queued: number }>("POST", "/api/books", {
      input,
      autoUpdate,
      startDownload,
    });
    return { ...res, book: normalizeBook(res.book) };
  },
  book: async (id: string, signal?: AbortSignal) => {
    const res = await request<{ book: WireBook; chapters: WireChapter[] }>("GET", `/api/books/${enc(id)}`, undefined, signal);
    return { book: normalizeBook(res.book), chapters: res.chapters.map(normalizeChapter) };
  },
  patchBook: async (id: string, patch: { paused?: boolean; autoUpdate?: boolean }) => {
    const res = await request<{ book: WireBook }>("PATCH", `/api/books/${enc(id)}`, patch);
    return { book: normalizeBook(res.book) };
  },
  deleteBook: (id: string) => request<{ deleted: boolean }>("DELETE", `/api/books/${enc(id)}`),
  check: async (id: string) => {
    const res = await request<{ book: WireBook; added: number; queued: number }>("POST", `/api/books/${enc(id)}/check`, {});
    return { ...res, book: normalizeBook(res.book) };
  },
  // The response also carries `skippedLocked` (always 0); the UI ignores it.
  download: (
    id: string,
    body: { scope: "missing" } | { scope: "failed" } | { scope: "chapters"; chapterIds: string[] },
  ) => request<{ queued: number }>("POST", `/api/books/${enc(id)}/download`, body),
  content: (bookId: string, chapterId: string, signal?: AbortSignal) =>
    request<ChapterContent>(
      "GET",
      `/api/books/${enc(bookId)}/chapters/${enc(chapterId)}/content`,
      undefined,
      signal,
    ),
  commentSummary: (bookId: string, chapterId: string, signal?: AbortSignal) =>
    request<CommentSummary>(
      "GET",
      `/api/books/${enc(bookId)}/chapters/${enc(chapterId)}/comment-summary`,
      undefined,
      signal,
    ),
  /** Line comments (段评) for one paragraph index. */
  paragraphComments: async (
    bookId: string,
    chapterId: string,
    paraIndex: number,
    sort: CommentSort,
    cursor: string | null,
    signal?: AbortSignal,
  ) => {
    const q = new URLSearchParams({ paraIndex: String(paraIndex), sort });
    if (cursor) q.set("cursor", cursor);
    const res = await request<CommentPage>(
      "GET",
      `/api/books/${enc(bookId)}/chapters/${enc(chapterId)}/comments?${q}`,
      undefined,
      signal,
    );
    return normalizePage(res);
  },
  /** Chapter comments (章评). */
  chapterComments: async (bookId: string, chapterId: string, sort: CommentSort, cursor: string | null, signal?: AbortSignal) => {
    const q = new URLSearchParams({ sort });
    if (cursor) q.set("cursor", cursor);
    const res = await request<CommentPage>(
      "GET",
      `/api/books/${enc(bookId)}/chapters/${enc(chapterId)}/chapter-comments?${q}`,
      undefined,
      signal,
    );
    return normalizePage(res);
  },
  /** Replies (楼中楼) to one comment. */
  replies: async (bookId: string, chapterId: string, commentId: string, cursor: string | null, signal?: AbortSignal) => {
    const q = cursor ? `?${new URLSearchParams({ cursor })}` : "";
    const res = await request<CommentPage>(
      "GET",
      `/api/books/${enc(bookId)}/chapters/${enc(chapterId)}/comments/${enc(commentId)}/replies${q}`,
      undefined,
      signal,
    );
    return normalizePage(res);
  },
  discover: {
    search: async (q: string, offset: number, signal?: AbortSignal) =>
      normalizeList(
        await request<DiscoverList & { query: string }>(
          "GET",
          `/api/discover/search?${new URLSearchParams({ q, offset: String(offset) })}`,
          undefined,
          signal,
        ),
      ),
    suggest: async (q: string, signal?: AbortSignal) => {
      const res = await request<{ suggestions: Suggestion[] }>(
        "GET",
        `/api/discover/suggest?${new URLSearchParams({ q })}`,
        undefined,
        signal,
      );
      return arr<Suggestion>(res.suggestions).filter((s) => s && typeof s.text === "string" && s.text);
    },
    categories: (gender: Gender, signal?: AbortSignal) =>
      request<{ gender: Gender; categories: CategoryEntry[] }>("GET", `/api/discover/categories?gender=${gender}`, undefined, signal),
    category: async (
      id: number,
      params: { gender: Gender; offset: number; sort?: string; status?: string; words?: string; sub?: string },
      signal?: AbortSignal,
    ) => {
      const q = new URLSearchParams({ gender: params.gender, offset: String(params.offset) });
      for (const k of ["sort", "status", "words", "sub"] as const) if (params[k]) q.set(k, params[k]!);
      return normalizeList(await request<CategoryListing>("GET", `/api/discover/categories/${id}?${q}`, undefined, signal));
    },
    rankBoards: (signal?: AbortSignal) => request<RankBoards>("GET", "/api/discover/ranks", undefined, signal),
    rank: async (gender: Gender, type: RankType, categoryId: number, offset: number, signal?: AbortSignal) =>
      normalizeList(
        await request<RankListing>("GET", `/api/discover/ranks/${gender}/${type}/${categoryId}?offset=${offset}`, undefined, signal),
      ),
    book: async (id: string, signal?: AbortSignal) => {
      const res = await request<{ book: DiscoverBook & Record<string, unknown> }>("GET", `/api/discover/books/${enc(id)}`, undefined, signal);
      return normalizeDiscoverBook(res.book);
    },
  },
  resumeUpstream: () => request<{ upstream: Upstream }>("POST", "/api/upstream/resume", {}),
};

/** Parse an RFC 6266 / RFC 5987 Content-Disposition filename. */
export function filenameFromDisposition(header: string | null, fallback: string): string {
  if (!header) return fallback;
  const star = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(header);
  if (star) {
    try {
      return decodeURIComponent(star[2].trim().replace(/^"|"$/g, ""));
    } catch {
      /* fall through */
    }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(header);
  return plain ? plain[1] : fallback;
}

/** Fetch an export and hand it to the browser as a download. */
export async function downloadExport(book: Book, format: "txt" | "epub"): Promise<string> {
  let res: Response;
  try {
    res = await fetch(`/api/books/${enc(book.id)}/export?format=${format}`);
  } catch (err) {
    throw new ApiError(0, NETWORK_ERROR, (err as Error)?.message || "Network error");
  }
  if (!res.ok) throw await parseError(res);
  const blob = await res.blob();
  const name = filenameFromDisposition(res.headers.get("Content-Disposition"), `${book.title || book.id}.${format}`);
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
  return name;
}

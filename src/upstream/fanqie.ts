import type { Config } from "../config";
import type { BookMetadata, DirectoryEntry } from "../types";
import { UpstreamError, RiskControlError } from "./errors";
import { SerializedLimiter } from "./limiter";
import { looksRiskControlledHtml, pageTitle } from "./reader";
import { isRecord, singleLine } from "../util";
import { parseRankIds, type DiscoverGender, type RankIdPage, type RankType } from "./app/discovery";

export const FANQIE_ORIGIN = "https://fanqienovel.com";
const ALLOWED_DOMAINS = ["fanqienovel.com", "changdunovel.com"];
const BOOK_ID_RE = /^\d{10,25}$/;
const URL_RE = /https?:\/\/[^\s<>"'，。！？、）】》]+/i;
const STANDALONE_ID_RE = /(?:^|[^\d])(\d{10,25})(?!\d)/;

export function isAllowedUpstreamHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (!host) return false;
  return ALLOWED_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

export function isAllowedUpstreamUrl(url: URL): boolean {
  return (
    (url.protocol === "https:" || url.protocol === "http:") &&
    !url.username &&
    !url.password &&
    isAllowedUpstreamHost(url.hostname)
  );
}

export function extractUrls(input: string): string[] {
  return [...input.matchAll(new RegExp(URL_RE.source, "gi"))].map((m) => m[0]);
}

export function parseDirectBookId(url: URL): string | null {
  if (!isAllowedUpstreamUrl(url)) return null;
  const pageMatch = /\/page\/(\d{10,25})(?:\/|$)/.exec(url.pathname);
  if (pageMatch?.[1]) return pageMatch[1];
  for (const key of ["bookId", "book_id", "bookid"]) {
    const value = url.searchParams.get(key);
    if (value && BOOK_ID_RE.test(value)) return value;
  }
  return null;
}

export function parseReaderItemId(url: URL): string | null {
  if (!isAllowedUpstreamUrl(url)) return null;
  const match = /\/reader\/(\d{10,25})(?:\/|$)/.exec(url.pathname);
  return match?.[1] ?? null;
}

export type ParsedImportInput =
  | { kind: "bookId"; bookId: string }
  | { kind: "reader"; url: URL; itemId: string }
  | { kind: "link"; url: URL };

/**
 * Pure input parsing. Any URL that could be fetched must already be on an
 * allow-listed Fanqie/Changdunovel host.
 */
export function parseImportInput(input: string): ParsedImportInput {
  const text = input.trim();
  if (!text) {
    throw new UpstreamError("invalid_input", "Enter a Fanqie book link, share text, or book ID", {
      retryable: false,
      httpStatus: 400,
    });
  }
  if (BOOK_ID_RE.test(text)) return { kind: "bookId", bookId: text };

  const urls = extractUrls(text);
  if (urls.length > 0) {
    let url: URL;
    try {
      url = new URL(urls[0]!);
    } catch {
      throw new UpstreamError("invalid_input", "That link is not a valid URL", {
        retryable: false,
        httpStatus: 400,
      });
    }
    if (!isAllowedUpstreamUrl(url)) {
      throw new UpstreamError(
        "invalid_input",
        "Only Fanqie (fanqienovel.com) and Changdunovel share links can be imported",
        { retryable: false, httpStatus: 400 },
      );
    }
    const directBookId = parseDirectBookId(url);
    if (directBookId) return { kind: "bookId", bookId: directBookId };
    const readerItemId = parseReaderItemId(url);
    if (readerItemId) return { kind: "reader", url, itemId: readerItemId };
    return { kind: "link", url };
  }

  const standalone = STANDALONE_ID_RE.exec(text);
  if (standalone?.[1]) return { kind: "bookId", bookId: standalone[1] };

  throw new UpstreamError(
    "invalid_input",
    "Could not find a Fanqie book link or numeric book ID in that input",
    { retryable: false, httpStatus: 400 },
  );
}

function extractBookIdFromHtml(html: string): string | null {
  const patterns = [
    /"bookId"\s*:\s*"(\d{10,25})"/,
    /"book_id"\s*:\s*"?(\d{10,25})"?/,
    /bookId=(\d{10,25})/,
    /book_id=(\d{10,25})/,
    /\/page\/(\d{10,25})(?:[/?"']|$)/,
    /"novelId"\s*:\s*"?(\d{10,25})"?/,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(html);
    if (match?.[1]) return match[1];
  }
  return null;
}

interface FetchedText {
  status: number;
  headers: Headers;
  url: string;
  text: string;
  finalUrl: URL;
}

export interface FanqieClientOptions {
  config: Pick<
    Config,
    "minRequestIntervalMs" | "requestJitterMs" | "requestTimeoutMs"
  >;
  fetchImpl?: FetchLike;
  limiter?: SerializedLimiter;
}

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export class FanqieClient {
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private beforeRequest?: () => void;
  readonly limiter: SerializedLimiter;

  constructor(options: FanqieClientOptions) {
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.timeoutMs = options.config.requestTimeoutMs;
    this.limiter =
      options.limiter ??
      new SerializedLimiter({
        intervalMs: options.config.minRequestIntervalMs,
        jitterMs: options.config.requestJitterMs,
      });
  }

  /** Called inside the request slot, immediately before any network request. */
  setBeforeRequest(hook: (() => void) | undefined): void {
    this.beforeRequest = hook;
  }

  private baseHeaders(accept: string): Record<string, string> {
    return {
      "User-Agent":
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      Accept: accept,
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
      Referer: `${FANQIE_ORIGIN}/`,
    };
  }

  private checkRisk(response: Response): void {
    if (response.headers.get("bdturing-verify") || response.headers.get("x-vc-bdturing-parameters")) {
      throw new RiskControlError();
    }
    if (response.status === 429 || response.status === 403) {
      throw new RiskControlError(`Fanqie responded with HTTP ${response.status}`);
    }
  }

  private async perform(
    url: string,
    init: { accept: string; redirect?: RequestRedirect },
  ): Promise<FetchedText> {
    return this.limiter.run(async () => {
      this.beforeRequest?.();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method: "GET",
          headers: this.baseHeaders(init.accept),
          redirect: init.redirect ?? "follow",
          signal: controller.signal,
        });
        this.checkRisk(response);
        const text = await response.text();
        let finalUrl: URL;
        try {
          finalUrl = new URL(response.url || url);
        } catch {
          throw new UpstreamError("upstream_changed", "Fanqie returned an invalid URL");
        }
        return {
          status: response.status,
          headers: response.headers,
          url: response.url || url,
          text,
          finalUrl,
        };
      } catch (error) {
        if (error instanceof UpstreamError) throw error;
        const aborted = controller.signal.aborted;
        throw new UpstreamError(
          "upstream_unavailable",
          aborted
            ? `Fanqie request timed out after ${this.timeoutMs}ms`
            : `Fanqie request failed: ${error instanceof Error ? error.message : String(error)}`,
          { retryable: true, httpStatus: 502, cause: error },
        );
      } finally {
        clearTimeout(timer);
      }
    });
  }

  private async fetchJson(url: string): Promise<unknown> {
    const fetched = await this.perform(url, { accept: "application/json, text/plain, */*" });
    if (fetched.status === 404) {
      throw new UpstreamError("upstream_not_found", "Fanqie returned 404", {
        retryable: false,
        httpStatus: 404,
      });
    }
    if (fetched.status < 200 || fetched.status >= 300) {
      throw new UpstreamError(
        "upstream_unavailable",
        `Fanqie returned HTTP ${fetched.status}`,
        { retryable: fetched.status >= 500, httpStatus: 502 },
      );
    }
    if (!fetched.text.trim()) {
      // Fanqie's risk-control gate replies 200 with an empty body and an
      // x-tt-logid; treat it as verification required rather than an empty book.
      throw new RiskControlError("Fanqie returned an empty response (verification likely required)");
    }
    try {
      return JSON.parse(fetched.text);
    } catch (error) {
      throw new UpstreamError(
        "upstream_changed",
        "Fanqie returned a response that was not valid JSON",
        { retryable: true, httpStatus: 502, cause: error },
      );
    }
  }

  async fetchBookInfo(bookId: string): Promise<BookMetadata> {
    if (!BOOK_ID_RE.test(bookId)) {
      throw new UpstreamError("invalid_input", "Book ID must be numeric", {
        retryable: false,
        httpStatus: 400,
      });
    }
    const raw = await this.fetchJson(
      `${FANQIE_ORIGIN}/api/book/info?bookId=${encodeURIComponent(bookId)}`,
    );
    if (!isRecord(raw)) {
      throw new UpstreamError("upstream_changed", "Unexpected book info response");
    }
    const data = isRecord(raw.data) ? raw.data : null;
    if (!data || Object.keys(data).length === 0) {
      throw new UpstreamError("upstream_not_found", "Book not found on Fanqie", {
        retryable: false,
        httpStatus: 404,
      });
    }
    const title = singleLine(String(data.bookName ?? data.title ?? ""));
    if (!title) {
      throw new UpstreamError("upstream_changed", "Book info did not contain a title");
    }
    const author = singleLine(String(data.authorName ?? data.author ?? ""));
    const cover =
      (typeof data.thumbUrl === "string" && data.thumbUrl) ||
      (typeof data.thumbUri === "string" && data.thumbUri) ||
      (typeof data.coverUrl === "string" && data.coverUrl) ||
      null;
    const description =
      (typeof data.abstract === "string" && data.abstract.trim()) ||
      (typeof data.description === "string" && data.description.trim()) ||
      "";
    const wordCount = Number.parseInt(String(data.wordNumber ?? "0"), 10);
    const latestChapterTitle =
      typeof data.lastChapterTitle === "string" && data.lastChapterTitle.trim()
        ? singleLine(data.lastChapterTitle)
        : null;
    return {
      bookId,
      title,
      author,
      coverUrl: cover ? (cover.startsWith("//") ? `https:${cover}` : cover) : null,
      description,
      serialStatus: "unknown",
      wordCount: Number.isFinite(wordCount) && wordCount > 0 ? wordCount : 0,
      latestChapterTitle,
    };
  }

  /**
   * One page of the official fanqienovel.com ranking for a gender, board type
   * (阅读榜 / 新书榜) and category. Titles in this response are font-obfuscated,
   * so callers enrich the returned IDs through the app detail endpoint.
   */
  async fetchRank(options: {
    gender: DiscoverGender;
    type: RankType;
    categoryId: number;
    offset: number;
    limit: number;
  }): Promise<RankIdPage> {
    const params = new URLSearchParams({
      app_id: "2503",
      rank_list_type: "3",
      offset: String(options.offset),
      limit: String(options.limit),
      category_id: String(options.categoryId),
      rank_version: "",
      gender: options.gender === "male" ? "1" : "0",
      rankMold: options.type === "read" ? "2" : "1",
    });
    const raw = await this.fetchJson(`${FANQIE_ORIGIN}/api/rank/category/list?${params.toString()}`);
    return parseRankIds(raw);
  }

  async fetchDirectory(bookId: string): Promise<{
    entries: DirectoryEntry[];
    latestChapterTitle: string | null;
  }> {
    const raw = await this.fetchJson(
      `${FANQIE_ORIGIN}/api/reader/directory/detail?bookId=${encodeURIComponent(bookId)}`,
    );
    if (!isRecord(raw)) {
      throw new UpstreamError("upstream_changed", "Unexpected directory response");
    }
    const data = isRecord(raw.data) ? raw.data : null;
    if (!data) {
      throw new UpstreamError("upstream_not_found", "Book directory not found on Fanqie", {
        retryable: false,
        httpStatus: 404,
      });
    }
    const entries: DirectoryEntry[] = [];
    const seen = new Set<string>();
    const volumes = Array.isArray(data.chapterListWithVolume) ? data.chapterListWithVolume : [];
    for (const volumeList of volumes) {
      if (!Array.isArray(volumeList)) continue;
      for (const item of volumeList) {
        if (!isRecord(item)) continue;
        const itemId = String(item.itemId ?? "");
        if (!/^\d{10,25}$/.test(itemId) || seen.has(itemId)) continue;
        const title = singleLine(String(item.title ?? "")) || `Chapter ${entries.length + 1}`;
        entries.push({
          itemId,
          title,
          volume: singleLine(String(item.volume_name ?? "")),
          index: entries.length,
          // The web directory marks chapters beyond its free preview as
          // "locked", but the Android app gateway serves every chapter without
          // login and at no cost. Downloading is handled by FanqieAppClient, so
          // web preview flags must not mark chapters unavailable.
          isLocked: false,
        });
        seen.add(itemId);
      }
    }
    if (entries.length === 0 && Array.isArray(data.allItemIds)) {
      for (const rawId of data.allItemIds) {
        const itemId = String(rawId ?? "");
        if (!/^\d{10,25}$/.test(itemId) || seen.has(itemId)) continue;
        entries.push({
          itemId,
          title: `Chapter ${entries.length + 1}`,
          volume: "",
          index: entries.length,
          isLocked: false,
        });
        seen.add(itemId);
      }
    }
    if (entries.length === 0) {
      throw new UpstreamError("upstream_changed", "Fanqie directory contained no chapters");
    }
    return {
      entries,
      latestChapterTitle: entries[entries.length - 1]?.title ?? null,
    };
  }

  async fetchReaderHtml(itemId: string): Promise<string> {
    if (!/^\d{10,25}$/.test(itemId)) {
      throw new UpstreamError("invalid_input", "Chapter ID must be numeric", {
        retryable: false,
        httpStatus: 400,
      });
    }
    const fetched = await this.perform(`${FANQIE_ORIGIN}/reader/${itemId}`, {
      accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    });
    if (fetched.status === 404) {
      throw new UpstreamError("upstream_not_found", "Chapter page returned 404", {
        retryable: false,
        httpStatus: 404,
      });
    }
    if (fetched.status < 200 || fetched.status >= 300) {
      throw new UpstreamError(
        "upstream_unavailable",
        `Reader page returned HTTP ${fetched.status}`,
        { retryable: fetched.status >= 500, httpStatus: 502 },
      );
    }
    if (!fetched.text.trim()) {
      throw new UpstreamError("upstream_unavailable", "Reader page was empty");
    }
    if (looksRiskControlledHtml(fetched.text)) {
      throw new RiskControlError(
        `Fanqie returned a verification page (${pageTitle(fetched.text) || "no title"})`,
      );
    }
    if (!isAllowedUpstreamHost(fetched.finalUrl.hostname)) {
      throw new UpstreamError("upstream_changed", "Reader page redirected off Fanqie");
    }
    return fetched.text;
  }

  /**
   * Resolve any accepted import input to a Fanqie book ID. Every outgoing URL
   * is validated against the domain allow-list, including redirect hops.
   */
  async resolveImport(
    input: string,
  ): Promise<{ bookId: string; parsed: ParsedImportInput }> {
    const parsed = parseImportInput(input);
    if (parsed.kind === "bookId") return { bookId: parsed.bookId, parsed };
    if (parsed.kind === "reader") {
      const fetched = await this.perform(parsed.url.toString(), {
        accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
      });
      if (fetched.status >= 400) {
        throw new UpstreamError("upstream_unavailable", `Reader link returned HTTP ${fetched.status}`);
      }
      if (looksRiskControlledHtml(fetched.text)) throw new RiskControlError();
      const bookId = extractBookIdFromHtml(fetched.text);
      if (bookId) return { bookId, parsed };
      throw new UpstreamError(
        "upstream_changed",
        "Could not find the book ID on that reader link",
        { retryable: false, httpStatus: 400 },
      );
    }

    let current = parsed.url;
    for (let hop = 0; hop < 6; hop++) {
      if (!isAllowedUpstreamUrl(current)) {
        throw new UpstreamError("invalid_input", "Link redirected to an unsupported domain", {
          retryable: false,
          httpStatus: 400,
        });
      }
      const direct = parseDirectBookId(current);
      if (direct) return { bookId: direct, parsed };
      const fetched = await this.perform(current.toString(), {
        accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
        redirect: "manual",
      });
      if (fetched.status >= 300 && fetched.status < 400) {
        const location = fetched.headers.get("location");
        if (!location) break;
        let next: URL;
        try {
          next = new URL(location, current);
        } catch {
          break;
        }
        if (!isAllowedUpstreamUrl(next)) {
          throw new UpstreamError("invalid_input", "Link redirected to an unsupported domain", {
            retryable: false,
            httpStatus: 400,
          });
        }
        current = next;
        continue;
      }
      if (fetched.status >= 200 && fetched.status < 300) {
        const fromUrl =
          parseDirectBookId(fetched.finalUrl) ??
          parseDirectBookId(current) ??
          (() => {
            const itemId = parseReaderItemId(current);
            return null;
          })();
        if (fromUrl) return { bookId: fromUrl, parsed };
        if (looksRiskControlledHtml(fetched.text)) throw new RiskControlError();
        const fromHtml = extractBookIdFromHtml(fetched.text);
        if (fromHtml) return { bookId: fromHtml, parsed };
        // Some share pages embed a reader or page link in script data.
        const readerMatch = /\/reader\/(\d{10,25})/.exec(fetched.text);
        if (readerMatch?.[1]) {
          const readerUrl = new URL(`/reader/${readerMatch[1]}`, current);
          const page = await this.perform(readerUrl.toString(), {
            accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
          });
          const bookId = extractBookIdFromHtml(page.text);
          if (bookId) return { bookId, parsed };
        }
      }
      break;
    }
    throw new UpstreamError(
      "invalid_input",
      "Could not resolve that link to a Fanqie book. Open the book on fanqienovel.com and paste its /page/ URL or numeric book ID.",
      { retryable: false, httpStatus: 400 },
    );
  }
}

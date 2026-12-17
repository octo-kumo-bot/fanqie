import { existsSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { isLoopbackHost, type Config } from "../config";
import { ApiError, badRequest } from "../errors";
import type { LibraryService } from "../library";
import { PuaDecodeError } from "../upstream/pua";
import { UpstreamError } from "../upstream/errors";
import type { CommentSort } from "../upstream/app/comments";
import type { DiscoverGender, RankType } from "../upstream/app/discovery";
import { errorMessage } from "../util";

const MAX_BODY_BYTES = 16 * 1024;
const SSE_HEARTBEAT_MS = 15_000;

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".wasm": "application/wasm",
};

function jsonResponse(
  data: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}

function errorResponse(status: number, code: string, message: string): Response {
  return jsonResponse({ error: { code, message } }, status);
}

function hostnameFromHostHeader(hostHeader: string): string {
  const value = hostHeader.trim().toLowerCase();
  if (!value) return "";
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    return end > 0 ? value.slice(1, end) : value;
  }
  return value.split(":")[0] ?? value;
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
}

/**
 * Read at most `limit` bytes from a request body. Rejects oversized bodies
 * without buffering the whole stream.
 */
async function readBodyLimited(req: Request, limit = MAX_BODY_BYTES): Promise<Uint8Array> {
  const declared = req.headers.get("content-length");
  if (declared !== null) {
    const n = Number(declared);
    if (Number.isFinite(n) && n > limit) {
      throw new ApiError(413, "payload_too_large", `Request body must be at most ${limit} bytes`);
    }
  }
  if (!req.body) return new Uint8Array();
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.length;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        throw new ApiError(413, "payload_too_large", `Request body must be at most ${limit} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

async function readJsonObject(req: Request, allowEmpty = false): Promise<Record<string, unknown>> {
  const contentType = req.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    throw new ApiError(
      415,
      "unsupported_media_type",
      "Requests with a body must use Content-Type: application/json",
    );
  }
  const bytes = await readBodyLimited(req);
  const text = new TextDecoder().decode(bytes).trim();
  if (!text) {
    if (allowEmpty) return {};
    throw badRequest("Request body must be a JSON object");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw badRequest("Request body is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw badRequest("Request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function requireBoolean(
  body: Record<string, unknown>,
  key: string,
  fallback?: boolean,
): boolean | undefined {
  const value = body[key];
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw badRequest(`${key} must be a boolean`);
  return value;
}

function parseCommentSort(url: URL): CommentSort {
  const raw = (url.searchParams.get("sort") ?? "hot").trim();
  if (raw === "hot" || raw === "latest") return raw;
  throw badRequest("sort must be hot or latest");
}

function parseCommentCursor(url: URL): string {
  const raw = (url.searchParams.get("cursor") ?? "").trim();
  if (raw && !/^\d{1,20}$/.test(raw)) {
    throw badRequest("cursor must be the numeric cursor returned by a previous page");
  }
  return raw;
}

function parseGender(raw: string | null | undefined): DiscoverGender {
  const value = (raw ?? "male").trim();
  if (value === "male" || value === "female") return value;
  throw badRequest("gender must be male or female");
}

function parseOffset(url: URL, max: number): number {
  const raw = (url.searchParams.get("offset") ?? "0").trim() || "0";
  if (!/^\d{1,6}$/.test(raw) || Number(raw) > max) {
    throw badRequest(`offset must be an integer between 0 and ${max}`);
  }
  return Number(raw);
}

function parseNumericFilter(url: URL, key: string): string | undefined {
  const raw = (url.searchParams.get(key) ?? "").trim();
  if (!raw) return undefined;
  if (!/^\d{1,12}$/.test(raw)) throw badRequest(`${key} must be numeric`);
  return raw;
}

function parseCategoryId(raw: string): number {
  if (!/^\d{1,7}$/.test(raw) || Number(raw) <= 0) throw badRequest("Category ID must be a positive integer");
  return Number(raw);
}

function mapErrorToResponse(error: unknown): Response {
  if (error instanceof ApiError) {
    return errorResponse(error.status, error.code, error.message);
  }
  if (error instanceof UpstreamError) {
    const status =
      error.code === "invalid_input"
        ? 400
        : error.code === "upstream_not_found"
          ? 404
          : error.code === "chapter_locked"
            ? 409
            : error.code === "upstream_captcha"
              ? 503
              : error.code === "unsupported_font" || error.code === "unmapped_glyphs"
                ? 422
                : 502;
    const headers: Record<string, string> = {};
    return jsonResponse({ error: { code: error.code, message: error.message } }, status, headers);
  }
  if (error instanceof PuaDecodeError) {
    return errorResponse(422, error.code, error.message);
  }
  console.error(`[http] unhandled error: ${errorMessage(error)}`);
  return errorResponse(500, "internal_error", "Unexpected server error");
}

/**
 * Build the request handler for both the real server and tests.
 */
export function createFetchHandler(
  service: LibraryService,
  config: Config = service.config,
): (req: Request) => Promise<Response> {
  const webRoot = resolve(config.webDir);
  const bindIsWildcard = config.host === "0.0.0.0" || config.host === "::";
  const configuredHostname = hostnameFromHostHeader(config.host);

  function hostAllowed(req: Request): boolean {
    if (bindIsWildcard) return true;
    const hostHeader = req.headers.get("host") ?? new URL(req.url).host;
    const hostname = hostnameFromHostHeader(hostHeader);
    if (isLoopbackHost(hostname)) return true;
    if (!isLoopbackHost(config.host) && hostname === configuredHostname) return true;
    return false;
  }

  function originAllowed(req: Request): boolean {
    const origin = req.headers.get("origin");
    if (origin === null) return true;
    if (origin === "null") return false;
    const host = req.headers.get("host") ?? new URL(req.url).host;
    try {
      const originUrl = new URL(origin);
      if (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") return false;
      if (originUrl.host.toLowerCase() !== host.toLowerCase()) return false;
      if (bindIsWildcard || isLoopbackHost(config.host) || isLoopbackHost(originUrl.hostname)) {
        return true;
      }
      return originUrl.hostname.toLowerCase() === configuredHostname;
    } catch {
      return false;
    }
  }

  async function handleApi(req: Request, url: URL): Promise<Response> {
    const method = req.method.toUpperCase();
    const segments = url.pathname
      .split("/")
      .filter((s) => s.length > 0)
      .map((s) => {
        try {
          return decodeURIComponent(s);
        } catch {
          throw badRequest("Invalid URL encoding");
        }
      });
    // /api/...
    const parts = segments.slice(1);
    const isMutation = method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
    if (isMutation && !originAllowed(req)) {
      return errorResponse(403, "forbidden_origin", "Cross-origin requests are not allowed");
    }

    // GET /api/health
    if (parts.length === 1 && parts[0] === "health" && method === "GET") {
      return jsonResponse(service.health());
    }

    // /api/books
    if (parts.length === 1 && parts[0] === "books") {
      if (method === "GET") return jsonResponse({ books: service.listBooks() });
      if (method === "POST") {
        const body = await readJsonObject(req);
        const input = body.input;
        if (typeof input !== "string" || !input.trim()) {
          throw badRequest("input must be a non-empty string");
        }
        const autoUpdate = requireBoolean(body, "autoUpdate", true)!;
        const startDownload = requireBoolean(body, "startDownload", true)!;
        const result = await service.addBook(input, { autoUpdate, startDownload });
        return jsonResponse(result, result.created ? 201 : 200);
      }
      return errorResponse(405, "method_not_allowed", "Method not allowed");
    }

    // /api/upstream/resume
    if (parts.length === 2 && parts[0] === "upstream" && parts[1] === "resume" && method === "POST") {
      const body = await readJsonObject(req, true);
      void body;
      return jsonResponse({ upstream: service.upstreamResume() });
    }

    // /api/books/:bookId
    if (parts[0] === "books" && parts.length >= 2) {
      const bookId = parts[1]!;
      if (parts.length === 2) {
        if (method === "GET") return jsonResponse(service.getBookDetail(bookId));
        if (method === "PATCH") {
          const body = await readJsonObject(req);
          const autoUpdate = requireBoolean(body, "autoUpdate");
          const paused = requireBoolean(body, "paused");
          if (autoUpdate === undefined && paused === undefined) {
            throw badRequest("Provide autoUpdate and/or paused");
          }
          const patch: { autoUpdate?: boolean; paused?: boolean } = {};
          if (autoUpdate !== undefined) patch.autoUpdate = autoUpdate;
          if (paused !== undefined) patch.paused = paused;
          return jsonResponse({ book: service.updateBook(bookId, patch) });
        }
        if (method === "DELETE") {
          service.deleteBook(bookId);
          return jsonResponse({ deleted: true });
        }
        return errorResponse(405, "method_not_allowed", "Method not allowed");
      }

      if (parts.length === 3 && parts[2] === "check") {
        if (method !== "POST") return errorResponse(405, "method_not_allowed", "Method not allowed");
        await readJsonObject(req, true);
        const result = await service.checkBook(bookId);
        return jsonResponse(result);
      }

      if (parts.length === 3 && parts[2] === "download") {
        if (method !== "POST") return errorResponse(405, "method_not_allowed", "Method not allowed");
        const body = await readJsonObject(req);
        const scope = body.scope ?? "missing";
        if (scope !== "missing" && scope !== "failed" && scope !== "chapters") {
          throw badRequest("scope must be missing, failed, or chapters");
        }
        let chapterIds: string[] = [];
        if (scope === "chapters") {
          const raw = body.chapterIds;
          if (
            !Array.isArray(raw) ||
            raw.length === 0 ||
            !raw.every((id): id is string => typeof id === "string" && id.length > 0)
          ) {
            throw badRequest("chapterIds must be a non-empty array of strings");
          }
          chapterIds = raw;
        }
        const result = service.queueDownload(bookId, scope, chapterIds);
        return jsonResponse(result, 202);
      }

      if (parts.length === 3 && parts[2] === "export") {
        if (method !== "GET") return errorResponse(405, "method_not_allowed", "Method not allowed");
        const format = url.searchParams.get("format") ?? "txt";
        const exported = service.exportBook(bookId, format);
        return new Response(exported.data as unknown as BodyInit, {
          status: 200,
          headers: {
            "Content-Type": exported.contentType,
            "Content-Length": String(exported.data.length),
            "Content-Disposition": contentDispositionHeader(exported.filename),
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }

      if (parts.length === 5 && parts[2] === "chapters" && parts[4] === "content") {
        if (method !== "GET") return errorResponse(405, "method_not_allowed", "Method not allowed");
        const content = service.getChapterContent(bookId, parts[3]!);
        return jsonResponse(content);
      }

      if (parts.length === 5 && parts[2] === "chapters" && parts[4] === "comment-summary") {
        if (method !== "GET") return errorResponse(405, "method_not_allowed", "Method not allowed");
        const summary = await service.getChapterCommentSummary(bookId, parts[3]!);
        return jsonResponse(summary);
      }

      if (parts.length === 5 && parts[2] === "chapters" && parts[4] === "comments") {
        if (method !== "GET") return errorResponse(405, "method_not_allowed", "Method not allowed");
        const rawParaIndex = url.searchParams.get("paraIndex");
        if (rawParaIndex === null || rawParaIndex.trim() === "") {
          throw badRequest("paraIndex is required");
        }
        if (!/^\d{1,5}$/.test(rawParaIndex.trim())) {
          throw badRequest("paraIndex must be an integer between 0 and 9999");
        }
        const paraIndex = Number(rawParaIndex.trim());
        if (!Number.isInteger(paraIndex) || paraIndex < 0 || paraIndex > 9999) {
          throw badRequest("paraIndex must be an integer between 0 and 9999");
        }
        const page = await service.getParagraphComments(bookId, parts[3]!, paraIndex, {
          sort: parseCommentSort(url),
          cursor: parseCommentCursor(url),
        });
        return jsonResponse(page);
      }

      if (parts.length === 5 && parts[2] === "chapters" && parts[4] === "chapter-comments") {
        if (method !== "GET") return errorResponse(405, "method_not_allowed", "Method not allowed");
        const page = await service.getChapterComments(bookId, parts[3]!, {
          sort: parseCommentSort(url),
          cursor: parseCommentCursor(url),
        });
        return jsonResponse(page);
      }

      if (
        parts.length === 7 &&
        parts[2] === "chapters" &&
        parts[4] === "comments" &&
        parts[6] === "replies"
      ) {
        if (method !== "GET") return errorResponse(405, "method_not_allowed", "Method not allowed");
        const replies = await service.getCommentReplies(
          bookId,
          parts[3]!,
          parts[5]!,
          parseCommentCursor(url),
        );
        return jsonResponse(replies);
      }
    }

    // /api/discover/... (read-only book discovery)
    if (parts[0] === "discover") {
      if (method !== "GET") return errorResponse(405, "method_not_allowed", "Method not allowed");
      const [, section, a, b, c] = parts;
      if (parts.length === 2 && section === "search") {
        return jsonResponse(
          await service.discoverSearch(url.searchParams.get("q") ?? "", parseOffset(url, 1000)),
        );
      }
      if (parts.length === 2 && section === "suggest") {
        return jsonResponse({ suggestions: await service.discoverSuggest(url.searchParams.get("q") ?? "") });
      }
      if (parts.length === 2 && section === "categories") {
        return jsonResponse(await service.discoverCategories(parseGender(url.searchParams.get("gender"))));
      }
      if (parts.length === 3 && section === "categories") {
        return jsonResponse(
          await service.discoverCategoryBooks({
            categoryId: parseCategoryId(a!),
            gender: parseGender(url.searchParams.get("gender")),
            offset: parseOffset(url, 5000),
            sort: parseNumericFilter(url, "sort"),
            status: parseNumericFilter(url, "status"),
            words: parseNumericFilter(url, "words"),
            sub: parseNumericFilter(url, "sub"),
          }),
        );
      }
      if (parts.length === 2 && section === "ranks") {
        return jsonResponse(service.discoverRankBoards());
      }
      if (parts.length === 5 && section === "ranks") {
        if (b !== "read" && b !== "new") throw badRequest("Ranking type must be read or new");
        return jsonResponse(
          await service.discoverRank({
            gender: parseGender(a),
            type: b as RankType,
            categoryId: parseCategoryId(c!),
            offset: parseOffset(url, 100),
          }),
        );
      }
      if (parts.length === 3 && section === "books") {
        return jsonResponse(await service.discoverBook(a!));
      }
      return errorResponse(404, "not_found", "API endpoint not found");
    }

    // GET /api/events (SSE)
    if (parts.length === 1 && parts[0] === "events") {
      if (method !== "GET") return errorResponse(405, "method_not_allowed", "Method not allowed");
      return streamEvents(service, req);
    }

    return errorResponse(404, "not_found", "API endpoint not found");
  }

  async function handleStatic(req: Request, url: URL): Promise<Response> {
    const method = req.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      return errorResponse(405, "method_not_allowed", "Method not allowed");
    }
    let pathname: string;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      return new Response("Bad Request", { status: 400 });
    }
    if (pathname.includes("\0")) return new Response("Bad Request", { status: 400 });

    const indexFile = join(webRoot, "index.html");
    const serveFile = async (absolutePath: string): Promise<Response | null> => {
      try {
        if (!existsSync(absolutePath) || !statSync(absolutePath).isFile()) return null;
      } catch {
        return null;
      }
      const file = Bun.file(absolutePath);
      const headers = new Headers();
      const ext = extname(absolutePath).toLowerCase();
      headers.set("Content-Type", MIME_TYPES[ext] ?? "application/octet-stream");
      headers.set("X-Content-Type-Options", "nosniff");
      const base = absolutePath.split(/[\\/]/).pop() ?? "";
      if (base === "index.html") {
        headers.set("Cache-Control", "no-cache");
      } else {
        headers.set("Cache-Control", "public, max-age=3600");
      }
      return new Response(method === "HEAD" ? null : file, { status: 200, headers });
    };

    if (!existsSync(indexFile)) {
      return new Response("Web UI has not been built yet (web/dist/index.html is missing).\n", {
        status: 503,
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
      });
    }

    if (pathname === "/" || pathname === "") {
      return (await serveFile(indexFile)) ?? new Response("Not Found", { status: 404 });
    }

    const target = resolve(webRoot, `.${pathname}`);
    const rootWithSep = webRoot.endsWith(sep) ? webRoot : webRoot + sep;
    if (target !== webRoot && !target.startsWith(rootWithSep)) {
      return new Response("Forbidden", { status: 403 });
    }
    const direct = await serveFile(target);
    if (direct) return direct;
    // Unknown paths with a file extension are missing assets, not SPA routes.
    if (extname(pathname)) return new Response("Not Found", { status: 404 });
    if ((req.headers.get("accept") ?? "").includes("text/html")) {
      return (await serveFile(indexFile)) ?? new Response("Not Found", { status: 404 });
    }
    return new Response("Not Found", { status: 404 });
  }

  return async (req: Request): Promise<Response> => {
    let url: URL;
    try {
      url = new URL(req.url);
    } catch {
      return errorResponse(400, "bad_request", "Invalid request URL");
    }
    if (!hostAllowed(req)) {
      return errorResponse(403, "forbidden_host", "Host is not allowed for this local service");
    }
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      try {
        return await handleApi(req, url);
      } catch (error) {
        return mapErrorToResponse(error);
      }
    }
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204 });
    }
    return handleStatic(req, url);
  };
}

function contentDispositionHeader(filename: string): string {
  // Local helper to keep header construction in one place.
  const asciiFallback = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(filename).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

function streamEvents(service: LibraryService, req: Request): Response {
  const encoder = new TextEncoder();
  let cleanup: (() => void) | null = null;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let heartbeat: ReturnType<typeof setInterval> | null = null;
      const safeClose = () => {
        if (closed) return;
        closed = true;
        if (heartbeat !== null) clearInterval(heartbeat);
        unsubscribe();
        req.signal.removeEventListener("abort", safeClose);
        cleanup = null;
        try {
          controller.close();
        } catch {
          // already closed
        }
      };
      const send = (chunk: string): boolean => {
        if (closed) return false;
        try {
          controller.enqueue(encoder.encode(chunk));
          return true;
        } catch {
          safeClose();
          return false;
        }
      };
      const unsubscribe = service.hub.subscribe((event, data) => {
        send(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      });
      cleanup = safeClose;
      send(`event: ready\ndata: ${JSON.stringify({ now: Date.now() })}\n\n`);
      send(`event: upstream.updated\ndata: ${JSON.stringify({ upstream: service.upstreamView() })}\n\n`);
      heartbeat = setInterval(() => {
        send(": heartbeat\n\n");
      }, SSE_HEARTBEAT_MS);
      req.signal.addEventListener("abort", safeClose, { once: true });
    },
    cancel() {
      cleanup?.();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export interface RunningServer {
  url: string;
  stop(): Promise<void>;
}

export function startHttpServer(service: LibraryService, config: Config = service.config): RunningServer {
  const handler = createFetchHandler(service, config);
  const server = Bun.serve({
    hostname: config.host,
    port: config.port,
    idleTimeout: 120,
    fetch: handler,
  });
  const hostForUrl = config.host.includes(":") ? `[${config.host}]` : config.host;
  const url = `http://${hostForUrl}:${server.port}/`;
  return {
    url,
    async stop() {
      server.stop(true);
    },
  };
}

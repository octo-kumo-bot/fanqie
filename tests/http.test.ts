import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFetchHandler } from "../src/http/server";
import { encodeChapterContent } from "../src/export/encoding";
import {
  BOOK_ID,
  bookInfoPayload,
  createFakeAppGateway,
  createTestEnv,
  directoryEntry,
  directoryPayload,
  fakeFetch,
  jsonUpstream,
  readerHtml,
  waitFor,
} from "./helpers";

const BASE = "http://127.0.0.1:38520";
let webDir = "";
let tmpRoot = "";

beforeAll(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "fanqie-web-"));
  webDir = join(tmpRoot, "dist");
  mkdirSync(join(webDir, "assets"), { recursive: true });
  writeFileSync(join(webDir, "index.html"), "<!doctype html><title>Test UI</title><div id=app></div>");
  writeFileSync(join(webDir, "assets", "app.js"), "console.log('ui');");
});

afterAll(() => {
  if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
});

function makeHandler(env: ReturnType<typeof createTestEnv>) {
  return createFetchHandler(env.service, { ...env.config, webDir });
}

function jsonRequest(path: string, method: string, body: unknown, headers: Record<string, string> = {}) {
  return new Request(`${BASE}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      Host: "127.0.0.1:38520",
      Origin: BASE,
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

function getRequest(path: string, headers: Record<string, string> = {}) {
  return new Request(`${BASE}${path}`, {
    method: "GET",
    headers: { Host: "127.0.0.1:38520", ...headers },
  });
}

async function readJson(response: Response): Promise<any> {
  return JSON.parse(await response.text());
}

describe("HTTP API", () => {
  test("serves health, books CRUD, content, export, checks, and deletes", async () => {
    let entries = [
      directoryEntry("1000000001", "第1章 测试", 0),
      directoryEntry("1000000002", "第2章 测试", 1),
      // Web preview lock flag: ignored because app-gateway chapters are free.
      directoryEntry("1000000003", "第3章 测试", 2, true),
    ];
    let infoCalls = 0;
    const fetchImpl = fakeFetch({
      info: () => {
        infoCalls += 1;
        return jsonUpstream(bookInfoPayload(BOOK_ID));
      },
      directory: () => jsonUpstream(directoryPayload(entries)),
      reader: () => new Response(readerHtml("第1章", ["正文"]), { status: 200 }),
    });
    const env = createTestEnv({ fetchImpl });
    const handler = makeHandler(env);
    try {
      // health
      let res = await handler(getRequest("/api/health"));
      expect(res.status).toBe(200);
      let body = await readJson(res);
      expect(body.ok).toBe(true);
      expect(body.version).toBe("1.0.0");
      expect(body.upstream).toEqual({ state: "ready", cooldownUntil: null, message: null });
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");

      // body validation and content type
      res = await handler(
        new Request(`${BASE}/api/books`, {
          method: "POST",
          headers: { Host: "127.0.0.1:38520", Origin: BASE },
          body: "{}",
        }),
      );
      expect(res.status).toBe(415);
      expect((await readJson(res)).error.code).toBe("unsupported_media_type");

      res = await handler(jsonRequest("/api/books", "POST", { input: "" }));
      expect(res.status).toBe(400);
      expect((await readJson(res)).error.code).toBe("bad_request");

      res = await handler(jsonRequest("/api/books", "POST", { input: BOOK_ID, autoUpdate: "yes" }));
      expect(res.status).toBe(400);

      // cross-origin and bad host rejection
      res = await handler(
        jsonRequest("/api/books", "POST", { input: BOOK_ID }, { Origin: "https://evil.example" }),
      );
      expect(res.status).toBe(403);
      expect((await readJson(res)).error.code).toBe("forbidden_origin");
      res = await handler(getRequest("/api/health", { Host: "evil.example" }));
      expect(res.status).toBe(403);
      expect((await readJson(res)).error.code).toBe("forbidden_host");

      // malformed JSON
      res = await handler(
        new Request(`${BASE}/api/books`, {
          method: "POST",
          headers: {
            Host: "127.0.0.1:38520",
            Origin: BASE,
            "Content-Type": "application/json",
          },
          body: "{not json",
        }),
      );
      expect(res.status).toBe(400);

      // oversized body (declared content-length path via a big string)
      res = await handler(jsonRequest("/api/books", "POST", { input: "x".repeat(20_000) }));
      expect(res.status).toBe(413);
      expect((await readJson(res)).error.code).toBe("payload_too_large");

      // upstream invalid input maps to 400 invalid_input
      res = await handler(jsonRequest("/api/books", "POST", { input: "https://evil.example/x" }));
      expect(res.status).toBe(400);
      expect((await readJson(res)).error.code).toBe("invalid_input");

      // create
      res = await handler(jsonRequest("/api/books", "POST", { input: BOOK_ID }));
      expect(res.status).toBe(201);
      body = await readJson(res);
      expect(body.created).toBe(true);
      expect(body.book.id).toBe(BOOK_ID);
      expect(body.book.counts).toMatchObject({ queued: 3, locked: 0, done: 0, total: 3 });
      expect(body.added).toBe(3);
      expect(body.queued).toBe(3);

      // re-add is idempotent
      res = await handler(jsonRequest("/api/books", "POST", { input: BOOK_ID, startDownload: false }));
      expect(res.status).toBe(200);
      body = await readJson(res);
      expect(body.created).toBe(false);

      // list and detail
      res = await handler(getRequest("/api/books"));
      body = await readJson(res);
      expect(body.books).toHaveLength(1);
      res = await handler(getRequest(`/api/books/${BOOK_ID}`));
      body = await readJson(res);
      expect(body.chapters).toHaveLength(3);
      expect(body.chapters[0].status).toBe("queued");
      expect(body.chapters[2].status).toBe("queued");
      expect(body.chapters[2].error).toBeNull();

      // patch pause, download while paused -> 409
      res = await handler(jsonRequest(`/api/books/${BOOK_ID}`, "PATCH", { paused: true }));
      expect(res.status).toBe(200);
      expect((await readJson(res)).book.paused).toBe(true);
      res = await handler(jsonRequest(`/api/books/${BOOK_ID}/download`, "POST", { scope: "missing" }));
      expect(res.status).toBe(409);
      expect((await readJson(res)).error.code).toBe("book_paused");
      res = await handler(jsonRequest(`/api/books/${BOOK_ID}`, "PATCH", {}));
      expect(res.status).toBe(400);
      res = await handler(jsonRequest(`/api/books/${BOOK_ID}`, "PATCH", { paused: false }));
      expect((await readJson(res)).book.paused).toBe(false);

      // download validation and queueing
      res = await handler(jsonRequest(`/api/books/${BOOK_ID}/download`, "POST", { scope: "bogus" }));
      expect(res.status).toBe(400);
      res = await handler(
        jsonRequest(`/api/books/${BOOK_ID}/download`, "POST", { scope: "chapters", chapterIds: [] }),
      );
      expect(res.status).toBe(400);
      res = await handler(
        jsonRequest(`/api/books/${BOOK_ID}/download`, "POST", {
          scope: "chapters",
          chapterIds: ["1000000001", "1000000003"],
        }),
      );
      expect(res.status).toBe(202);
      expect(await readJson(res)).toEqual({ queued: 2, skippedLocked: 0 });

      // content not downloaded yet
      res = await handler(getRequest(`/api/books/${BOOK_ID}/chapters/1000000001/content`));
      expect(res.status).toBe(404);
      expect((await readJson(res)).error.code).toBe("not_downloaded");
      res = await handler(getRequest(`/api/books/${BOOK_ID}/export?format=txt`));
      expect(res.status).toBe(409);
      expect((await readJson(res)).error.code).toBe("no_content");

      // simulate a completed chapter through the DB claim path
      // (1000000002 may be first because it was queued earlier; claim until 1000000001 is claimed)
      let claimed = env.db.claimNextChapter(Date.now())!;
      if (claimed.chapter.itemId !== "1000000001") {
        env.db.finishChapterFailure(BOOK_ID, claimed.chapter.itemId, {
          errorCode: "test_skip",
          message: "skip",
          now: Date.now(),
          maxAttempts: 1,
          retryDelaysMs: [1],
          retryable: false,
        });
        claimed = env.db.claimNextChapter(Date.now())!;
      }
      expect(claimed.chapter.itemId).toBe("1000000001");
      env.db.finishChapterSuccess(BOOK_ID, "1000000001", {
        content: encodeChapterContent({
          title: "第1章 测试",
          paragraphs: ["正文 & 内容", "第二段 <b>标签</b>"],
        }),
        wordCount: 12,
        now: Date.now(),
      });

      res = await handler(getRequest(`/api/books/${BOOK_ID}/chapters/1000000001/content`));
      expect(res.status).toBe(200);
      body = await readJson(res);
      expect(body).toEqual({
        id: "1000000001",
        title: "第1章 测试",
        paragraphs: ["正文 & 内容", "第二段 <b>标签</b>"],
        paragraphIndices: [0, 1],
        authorNote: null,
        wordCount: 12,
      });

      res = await handler(getRequest(`/api/books/${BOOK_ID}/export?format=txt`));
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(res.headers.get("content-disposition")).toContain("attachment;");
      expect(res.headers.get("content-disposition")).toContain("filename*=UTF-8''");
      expect(await res.text()).toContain("正文 & 内容");

      res = await handler(getRequest(`/api/books/${BOOK_ID}/export?format=epub`));
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/epub+zip");
      const epub = new Uint8Array(await res.arrayBuffer());
      expect(new TextDecoder().decode(epub.subarray(0, 4))).toBe("PK\u0003\u0004");
      expect(new TextDecoder().decode(epub.subarray(30, 38))).toBe("mimetype");
      expect(new TextDecoder().decode(epub.subarray(38, 58))).toBe("application/epub+zip");
      res = await handler(getRequest(`/api/books/${BOOK_ID}/export?format=pdf`));
      expect(res.status).toBe(400);

      // update check adds and queues only the new chapter
      entries = [...entries, directoryEntry("1000000004", "第4章 新", 3)];
      const before = infoCalls;
      res = await handler(jsonRequest(`/api/books/${BOOK_ID}/check`, "POST", {}));
      expect(res.status).toBe(200);
      body = await readJson(res);
      expect(body.added).toBe(1);
      expect(body.queued).toBe(1);
      expect(infoCalls).toBe(before + 1);
      res = await handler(getRequest(`/api/books/${BOOK_ID}`));
      body = await readJson(res);
      expect(body.chapters.find((c: any) => c.id === "1000000004").status).toBe("queued");
      expect(body.chapters.find((c: any) => c.id === "1000000001").status).toBe("done");

      // check requires JSON content type
      res = await handler(
        new Request(`${BASE}/api/books/${BOOK_ID}/check`, {
          method: "POST",
          headers: { Host: "127.0.0.1:38520", Origin: BASE },
        }),
      );
      expect(res.status).toBe(415);

      // upstream resume
      res = await handler(jsonRequest("/api/upstream/resume", "POST", {}));
      expect(res.status).toBe(200);
      expect((await readJson(res)).upstream.state).toBe("ready");

      // 404s and delete
      res = await handler(getRequest("/api/books/9999999999999999999"));
      expect(res.status).toBe(404);
      res = await handler(getRequest("/api/unknown"));
      expect(res.status).toBe(404);
      res = await handler(jsonRequest(`/api/books/${BOOK_ID}`, "DELETE", {}));
      expect(res.status).toBe(200);
      expect(await readJson(res)).toEqual({ deleted: true });
      res = await handler(getRequest(`/api/books/${BOOK_ID}`));
      expect(res.status).toBe(404);
      res = await handler(getRequest(`/api/books/${BOOK_ID}/chapters/1000000001/content`));
      expect(res.status).toBe(404);
    } finally {
      env.db.close();
    }
  });

  test("DELETE works without a body or content type", async () => {
    const env = createTestEnv({
      fetchImpl: fakeFetch({
        info: () => jsonUpstream(bookInfoPayload(BOOK_ID)),
        directory: () => jsonUpstream(directoryPayload([directoryEntry("1000000001", "第1章", 0)])),
      }),
    });
    const handler = makeHandler(env);
    try {
      await env.service.addBook(BOOK_ID, { autoUpdate: false, startDownload: false });
      const res = await handler(
        new Request(`${BASE}/api/books/${BOOK_ID}`, {
          method: "DELETE",
          headers: { Host: "127.0.0.1:38520", Origin: BASE },
        }),
      );
      expect(res.status).toBe(200);
    } finally {
      env.db.close();
    }
  });

  test("unhandled errors are returned as a 500 envelope", async () => {
    const env = createTestEnv({ fetchImpl: fakeFetch({}) });
    const handler = makeHandler(env);
    try {
      const res = await handler(jsonRequest("/api/books", "POST", { input: BOOK_ID }));
      // fake fetch has no info handler and throws -> network error -> upstream_unavailable
      expect(res.status).toBe(502);
      expect((await readJson(res)).error.code).toBe("upstream_unavailable");
    } finally {
      env.db.close();
    }
  });

  test("streams SSE ready/upstream events and unsubscribes on cancel", async () => {
    const env = createTestEnv({ fetchImpl: fakeFetch({}) });
    const handler = makeHandler(env);
    try {
      const res = await handler(getRequest("/api/events"));
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/event-stream");
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let text = "";
      for (let i = 0; i < 6 && !text.includes("upstream.updated"); i++) {
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
      expect(text).toContain("event: ready");
      expect(text).toContain("event: upstream.updated");
      expect(env.hub.subscriberCount).toBe(1);
      await reader.cancel();
      await waitFor(() => env.hub.subscriberCount === 0);
    } finally {
      env.db.close();
    }
  });

  test("serves cached comment summary, paragraph/chapter comments, replies, and validates inputs", async () => {
    const chapterId = "1000000001";
    const webFetch = fakeFetch({
      info: () => jsonUpstream(bookInfoPayload(BOOK_ID)),
      directory: () => jsonUpstream(directoryPayload([directoryEntry(chapterId, "第1章", 0)])),
    });
    const gateway = createFakeAppGateway({ chapters: {} });
    let summaryCalls = 0;
    let commentCalls = 0;
    let replyCalls = 0;
    const commentBodies: Array<{ url: string; body: any; headers: Record<string, string> }> = [];
    const appFetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (url.includes("/novel/commentapi/idea/list/")) {
        summaryCalls += 1;
        return jsonUpstream({
          code: 0,
          data: {
            data: {
              "0": { count: 3, is_author_comment: true },
              "10000": { count: 4, is_author_comment: false },
            },
          },
        });
      }
      if (url.includes("/novel/commentapi/comment/list/")) {
        commentCalls += 1;
        const body = JSON.parse(new TextDecoder().decode(init?.body as Uint8Array));
        commentBodies.push({ url, body, headers });
        return jsonUpstream({
          code: 0,
          data: {
            common_list_info: { cursor: "20", has_more: true, total: 25 },
            extra: { para_content: body.business_param.para_index === 10000 ? "" : "第一段" },
            data_list: [
              {
                comment: {
                  comment_id: "7254078665902146364",
                  common: {
                    content: { text: "评论内容" },
                    create_timestamp: 1692347592,
                    status: 1,
                    user_info: {
                      base_info: { user_name: "书友甲", user_id: "123" },
                      user_tag: { is_author: false, is_vip: true },
                    },
                  },
                  stat: { digg_count: 5, reply_count: 2 },
                  user_action: { author: 0, is_author_stick: true, user_digg: false },
                },
              },
            ],
          },
        });
      }
      if (url.includes("/novel/commentapi/reply/list/")) {
        replyCalls += 1;
        const body = JSON.parse(new TextDecoder().decode(init?.body as Uint8Array));
        commentBodies.push({ url, body, headers });
        return jsonUpstream({
          code: 0,
          data: {
            comment_list_info: { cursor: "2", has_more: true, total: 11 },
            reply_list: [
              {
                Common: {
                  status: 1,
                  content: { text: "回复内容" },
                  create_timestamp: 1714227532,
                  user_info: {
                    base_info: { user_name: "书友乙", user_id: "999" },
                    user_tag: { is_author: true },
                  },
                },
                reply_id: "7362542788255400729",
                reply_to_reply_id: "7362542788255400700",
                reply_to_user_info: { base_info: { user_name: "书友甲" } },
                stat: { digg_count: 2, reply_count: 0 },
                user_action: {},
              },
            ],
          },
        });
      }
      return gateway.fetchImpl(input, init);
    };
    const env = createTestEnv({ fetchImpl: webFetch, appFetchImpl });
    const handler = makeHandler(env);
    try {
      await env.service.addBook(BOOK_ID, { autoUpdate: false, startDownload: false });
      const base = `/api/books/${BOOK_ID}/chapters/${chapterId}`;

      let res = await handler(getRequest(`${base}/comment-summary`));
      expect(res.status).toBe(200);
      let body = await readJson(res);
      expect(body.paragraphs["0"]).toEqual({ count: 3, authorCommented: true });
      expect(body.chapterTitleCount).toBe(4);
      expect(body.totalCount).toBe(7);
      // Cached
      res = await handler(getRequest(`${base}/comment-summary`));
      expect(res.status).toBe(200);
      expect(summaryCalls).toBe(1);

      res = await handler(getRequest(`${base}/comments?paraIndex=0&sort=hot`));
      expect(res.status).toBe(200);
      body = await readJson(res);
      expect(body.items).toHaveLength(1);
      expect(body.items[0]).toMatchObject({
        id: "7254078665902146364",
        author: "书友甲",
        text: "评论内容",
        likes: 5,
        replyCount: 2,
        authorPinned: true,
      });
      expect(body.paraQuote).toBe("第一段");
      expect(body.cursor).toBe("20");
      expect(body.hasMore).toBe(true);
      res = await handler(getRequest(`${base}/comments?paraIndex=0`));
      expect(res.status).toBe(200);
      expect(commentCalls).toBe(1);
      expect(commentBodies[0]!.body.business_param.para_index).toBe(0);
      expect(commentBodies[0]!.body.sort).toBe(1);

      res = await handler(getRequest(`${base}/chapter-comments?sort=latest`));
      expect(res.status).toBe(200);
      expect(commentCalls).toBe(2);
      expect(commentBodies[1]!.body.business_param.para_index).toBe(10000);
      expect(commentBodies[1]!.body.sort).toBe(3);

      res = await handler(
        getRequest(`${base}/comments/7254078665902146364/replies?cursor=1`),
      );
      expect(res.status).toBe(200);
      body = await readJson(res);
      expect(body.items[0]).toMatchObject({
        id: "7362542788255400729",
        replyTo: "书友甲",
        isAuthor: true,
        likes: 2,
      });
      expect(body.cursor).toBe("2");
      expect(body.hasMore).toBe(true);
      expect(replyCalls).toBe(1);
      const replyBody = commentBodies.find((c) => c.url.includes("/reply/list/"))!.body;
      expect(replyBody.cursor).toBe("1");
      expect(replyBody.business_param.need_count).toBe(false);

      for (const badPath of [
        `${base}/comments`,
        `${base}/comments?paraIndex=abc`,
        `${base}/comments?paraIndex=10000`,
        `${base}/comments?paraIndex=0&sort=top`,
        `${base}/comments?paraIndex=0&cursor=abc`,
        `${base}/chapter-comments?sort=nope`,
        `${base}/comments/bad-id/replies`,
      ]) {
        res = await handler(getRequest(badPath));
        expect(res.status).toBe(400);
        expect(["bad_request", "invalid_input"]).toContain((await readJson(res)).error.code);
      }
      res = await handler(
        getRequest(`/api/books/${BOOK_ID}/chapters/9999999999999999999/comment-summary`),
      );
      expect(res.status).toBe(404);
      expect((await readJson(res)).error.code).toBe("not_found");
    } finally {
      env.db.close();
    }
  });
});

describe("static UI serving", () => {
  function envWithWeb() {
    const env = createTestEnv({ fetchImpl: fakeFetch({}) });
    const handler = createFetchHandler(env.service, { ...env.config, webDir });
    const noUi = createFetchHandler(env.service, {
      ...env.config,
      webDir: join(tmpRoot, "does-not-exist"),
    });
    return { env, handler, noUi };
  }

  test("serves index, assets, SPA fallback, and blocks traversal", async () => {
    const { env, handler } = envWithWeb();
    try {
      let res = await handler(getRequest("/"));
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(res.headers.get("cache-control")).toBe("no-cache");
      expect(await res.text()).toContain("Test UI");

      res = await handler(getRequest("/assets/app.js"));
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
      expect(await res.text()).toContain("console.log");

      res = await handler(getRequest("/library/some-route", { Accept: "text/html" }));
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("Test UI");

      res = await handler(getRequest("/assets/missing.js"));
      expect(res.status).toBe(404);
      res = await handler(getRequest("/some/route"));
      expect(res.status).toBe(404);
      res = await handler(getRequest("/..%2f..%2f..%2fetc%2fpasswd"));
      expect([403, 404]).toContain(res.status);
      const text = await res.text();
      expect(text).not.toContain("root:");
      res = await handler(
        new Request(`${BASE}/`, { method: "POST", headers: { Host: "127.0.0.1:38520" } }),
      );
      expect(res.status).toBe(405);
    } finally {
      env.db.close();
    }
  });

  test("returns 503 when the UI has not been built", async () => {
    const { env, noUi } = envWithWeb();
    try {
      const res = await noUi(getRequest("/"));
      expect(res.status).toBe(503);
      expect(await res.text()).toContain("not been built");
    } finally {
      env.db.close();
    }
  });
});

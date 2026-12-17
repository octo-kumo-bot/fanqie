import { describe, expect, test } from "bun:test";
import { RiskControlError } from "../src/upstream/errors";
import {
  BOOK_ID,
  appBookFixture,
  appXhtml,
  bookInfoPayload,
  createFakeAppGateway,
  createTestEnv,
  directoryEntry,
  directoryPayload,
  fakeFetch,
  insertBookForWorker,
  jsonUpstream,
  testConfig,
  waitFor,
  waitTick,
} from "./helpers";

describe("add and download flow", () => {
  test("adds a book, ignores web preview locks, batches chapters through the app gateway, and stores text", async () => {
    const chapters = new Map([
      [
        "1000000001",
        `<html><head></head><body><h1 class="chapterTitle1" idx="10000"><blk>第1章 测试</blk></h1>` +
          `<p idx="0"><blk>第一章 测试小说。</blk></p><p idx="3"><blk>跳号段落。</blk></p></body></html>`,
      ],
      ["1000000002", appXhtml("第2章 测试", ["第二段正文 小说。"])],
      ["1000000003", appXhtml("第3章 测试", ["第三章继续 测试。"])],
    ]);
    const gateway = createFakeAppGateway({
      chapters,
      authorSpeaks: { "1000000001": "<p>作者的话 &amp; 求票</p>" },
      details: { [BOOK_ID]: appBookFixture(BOOK_ID) },
    });
    const baseWebFetch = fakeFetch({
      info: () => jsonUpstream(bookInfoPayload(BOOK_ID)),
      directory: () =>
        jsonUpstream(
          directoryPayload([
            directoryEntry("1000000001", "第1章 测试", 0),
            directoryEntry("1000000002", "第2章 测试", 1),
            // The web directory flags this chapter as locked; the app gateway
            // still serves it for free, so it must be downloaded normally.
            directoryEntry("1000000003", "第3章 测试", 2, true),
          ]),
        ),
    });
    let active = 0;
    let maxActive = 0;
    let totalCalls = 0;
    const wrap = (inner: typeof baseWebFetch) =>
      (async (input: string | URL | Request, init?: RequestInit) => {
        totalCalls += 1;
        active += 1;
        maxActive = Math.max(maxActive, active);
        await waitTick(1);
        try {
          return await inner(input, init);
        } finally {
          active -= 1;
        }
      }) as typeof baseWebFetch;

    const env = createTestEnv({
      fetchImpl: wrap(baseWebFetch),
      appFetchImpl: wrap(gateway.fetchImpl),
    });
    env.service.start();
    try {
      const added = await env.service.addBook(BOOK_ID, { autoUpdate: false, startDownload: true });
      expect(added.created).toBe(true);
      expect(added.added).toBe(3);
      expect(added.queued).toBe(3);
      expect(added.book.counts).toMatchObject({
        pending: 0,
        queued: 3,
        done: 0,
        locked: 0,
        total: 3,
      });
      expect(added.book.chapterCount).toBe(3);
      expect(added.book.title).toBe("测试小说");

      await waitFor(() => {
        const detail = env.service.getBookDetail(BOOK_ID);
        return detail.book.counts.done === 3 && detail.book.counts.downloading === 0;
      });
      const detail = env.service.getBookDetail(BOOK_ID);
      expect(detail.chapters.map((c) => c.status)).toEqual(["done", "done", "done"]);
      expect(detail.book.counts).toMatchObject({ done: 3, locked: 0, queued: 0 });
      const content = env.service.getChapterContent(BOOK_ID, "1000000001");
      expect(content.title).toBe("第1章 测试");
      expect(content.paragraphs).toEqual(["第一章 测试小说。", "跳号段落。"]);
      expect(content.paragraphIndices).toEqual([0, 3]);
      expect(content.authorNote).toBe("作者的话 & 求票");
      expect(content.wordCount).toBe(13);
      const content2 = env.service.getChapterContent(BOOK_ID, "1000000002");
      expect(content2.paragraphs).toEqual(["第二段正文 小说。"]);
      const content3 = env.service.getChapterContent(BOOK_ID, "1000000003");
      expect(content3.paragraphs).toEqual(["第三章继续 测试。"]);

      expect(maxActive).toBe(1);
      // Web: info + directory. App: device + privilege + key + stats + one batch.
      expect(totalCalls).toBe(7);
      expect(gateway.state.detailRequests).toBe(1);
      expect(detail.book).toMatchObject({
        score: 9.3,
        readCount: 57972,
        category: "都市日常",
        tags: ["都市日常", "重生", "单女主"],
        serialStatus: "ongoing",
      });
      expect(gateway.state).toMatchObject({
        deviceRegistrations: 1,
        keyRegistrations: 1,
        premiumRequests: 1,
        batchRequests: 1,
      });
      expect(gateway.state.batchSizes).toEqual([3]);
    } finally {
      await env.service.stop();
      env.db.close();
    }
  });

  test("re-adding refreshes metadata without duplicating or overwriting downloaded chapters", async () => {
    let version = 1;
    const fetchImpl = fakeFetch({
      info: () =>
        jsonUpstream(bookInfoPayload(BOOK_ID, { bookName: version === 1 ? "旧名" : "新名" })),
      directory: () =>
        jsonUpstream(
          directoryPayload(
            version === 1
              ? [directoryEntry("1000000001", "第1章", 0)]
              : [
                  directoryEntry("1000000001", "第1章 新标题", 0),
                  directoryEntry("1000000002", "第2章", 1),
                ],
          ),
        ),
    });
    const env = createTestEnv({ fetchImpl });
    try {
      const first = await env.service.addBook(BOOK_ID, { autoUpdate: true, startDownload: true });
      expect(first.created).toBe(true);
      env.service.updateBook(BOOK_ID, { paused: true });
      version = 2;
      const second = await env.service.addBook(BOOK_ID, {
        autoUpdate: true,
        startDownload: true,
      });
      expect(second.created).toBe(false);
      expect(second.book.title).toBe("新名");
      expect(second.book.paused).toBe(true);
      expect(second.added).toBe(1);
      expect(second.queued).toBe(0); // paused books never queue new chapters
      const chapters = env.service.getBookDetail(BOOK_ID).chapters;
      expect(chapters.find((c) => c.id === "1000000001")!.status).toBe("queued");
      expect(chapters.find((c) => c.id === "1000000002")!.status).toBe("pending");
      expect(chapters.find((c) => c.id === "1000000001")!.title).toBe("第1章 新标题");
      expect(env.service.upstreamView().state).toBe("ready");
    } finally {
      env.db.close();
    }
  });
});

describe("update checks", () => {
  test("detects new chapters, queues only new ones when allowed, and preserves done content", async () => {
    let entries = [
      directoryEntry("1000000001", "第1章", 0),
      directoryEntry("1000000002", "第2章", 1, true),
    ];
    const fetchImpl = fakeFetch({
      info: () => jsonUpstream(bookInfoPayload(BOOK_ID, { lastChapterTitle: "x" })),
      directory: () => jsonUpstream(directoryPayload(entries)),
    });
    const env = createTestEnv({ fetchImpl });
    try {
      const added = await env.service.addBook(BOOK_ID, { autoUpdate: true, startDownload: false });
      expect(added.added).toBe(2);
      expect(added.queued).toBe(0);
      expect(env.service.getBookDetail(BOOK_ID).chapters.map((c) => c.status)).toEqual([
        "pending",
        "pending",
      ]);

      // Simulate a downloaded chapter 1 directly.
      expect(env.db.claimNextChapter(Date.now())).toBeNull();
      env.db.queueChapters(BOOK_ID, "chapters", ["1000000001"], 1000);
      const dbClaim = env.db.claimNextChapter(Date.now())!;
      expect(dbClaim.chapter.itemId).toBe("1000000001");
      env.db.finishChapterSuccess(BOOK_ID, "1000000001", {
        content: new Uint8Array([9, 9, 9]),
        wordCount: 2,
        now: Date.now(),
      });

      entries = [
        directoryEntry("1000000001", "第1章", 0),
        directoryEntry("1000000002", "第2章", 1, false),
        directoryEntry("1000000003", "第3章 新", 2),
      ];
      const checked = await env.service.checkBook(BOOK_ID);
      expect(checked.added).toBe(1);
      expect(checked.queued).toBe(1); // only the newly discovered chapter
      const chapters = Object.fromEntries(
        env.service.getBookDetail(BOOK_ID).chapters.map((c) => [c.id, c]),
      );
      expect(chapters["1000000001"]!.status).toBe("done");
      expect(chapters["1000000002"]!.status).toBe("pending");
      expect(chapters["1000000003"]!.status).toBe("queued");
      // done chapter keeps its original content blob
      expect(Array.from(env.db.getChapter(BOOK_ID, "1000000001")!.content!)).toEqual([9, 9, 9]);

      env.service.updateBook(BOOK_ID, { paused: true });
      entries = [
        directoryEntry("1000000001", "第1章", 0),
        directoryEntry("1000000002", "第2章", 1, false),
        directoryEntry("1000000003", "第3章 新", 2),
        directoryEntry("1000000004", "第4章 新", 3),
      ];
      const checkedPaused = await env.service.checkBook(BOOK_ID);
      expect(checkedPaused.added).toBe(1);
      expect(checkedPaused.queued).toBe(0);
      const pausedCh = env.service.getBookDetail(BOOK_ID).chapters.find(
        (c) => c.id === "1000000004",
      )!;
      expect(pausedCh.status).toBe("pending");

      env.service.updateBook(BOOK_ID, { autoUpdate: false });
      entries = [...entries, directoryEntry("1000000005", "第5章 新", 4)];
      const checkedNoAuto = await env.service.checkBook(BOOK_ID);
      expect(checkedNoAuto.queued).toBe(0);
      expect(checkedNoAuto.added).toBe(1);
      expect(env.service.getBookDetail(BOOK_ID).book.autoUpdate).toBe(false);
    } finally {
      env.db.close();
    }
  });
});

describe("upstream cooldown and risk control", () => {
  test("risk-control responses enter a persisted cooldown and block new upstream work until resumed", async () => {
    let risky = true;
    let calls = 0;
    const fetchImpl = async (input: string | URL | Request) => {
      calls += 1;
      const url = String(input);
      if (risky) {
        return new Response("", { status: 200, headers: { "bdturing-verify": "verify" } });
      }
      if (url.includes("/api/book/info")) return jsonUpstream(bookInfoPayload(BOOK_ID));
      if (url.includes("/api/reader/directory")) {
        return jsonUpstream(directoryPayload([directoryEntry("1000000001", "第1章", 0)]));
      }
      throw new Error(`unexpected ${url}`);
    };
    const env = createTestEnv({ fetchImpl, cooldownDelayMs: (streak) => streak * 1000 });
    try {
      await expect(
        env.service.addBook(BOOK_ID, { autoUpdate: true, startDownload: true }),
      ).rejects.toBeInstanceOf(RiskControlError);
      expect(calls).toBe(1);
      const health = env.service.health();
      expect(health.upstream.state).toBe("cooldown");
      expect(health.upstream.cooldownUntil).toBeGreaterThan(health.now);

      // While cooling down, no request should leave the process.
      await expect(
        env.service.addBook(BOOK_ID, { autoUpdate: false, startDownload: false }),
      ).rejects.toBeInstanceOf(RiskControlError);
      expect(calls).toBe(1);

      // Manual resume only clears the local cooldown; the next risky response
      // starts a longer cooldown (streak 2).
      expect(env.service.upstreamResume().state).toBe("ready");
      await expect(
        env.service.addBook(BOOK_ID, { autoUpdate: false, startDownload: false }),
      ).rejects.toBeInstanceOf(RiskControlError);
      expect(calls).toBe(2);
      const second = env.service.health();
      expect(second.upstream.state).toBe("cooldown");
      expect(second.upstream.cooldownUntil! - second.now).toBeGreaterThan(1000);

      risky = false;
      env.service.upstreamResume();
      const added = await env.service.addBook(BOOK_ID, {
        autoUpdate: false,
        startDownload: false,
      });
      expect(added.created).toBe(true);
      expect(env.service.health().upstream.state).toBe("ready");
    } finally {
      env.db.close();
    }
  });

  test("worker recovers the device once, then releases the batch without consuming attempts when app gateway stays empty", async () => {
    const gateway = createFakeAppGateway({ emptyResponses: 10 });
    const env = createTestEnv({
      appFetchImpl: gateway.fetchImpl,
      cooldownDelayMs: () => 60_000,
    });
    insertBookForWorker(env, [
      { itemId: "1000000001", title: "第1章", volume: "第一卷", index: 0, isLocked: false },
    ]);
    env.service.start();
    try {
      await waitFor(() => env.service.health().upstream.state === "cooldown");
      await waitFor(() => {
        const c = env.db.getChapter(BOOK_ID, "1000000001")!;
        return c.status === "queued" && c.attempts === 0;
      });
      const chapter = env.db.getChapter(BOOK_ID, "1000000001")!;
      expect(chapter.errorCode).toBeNull();
      expect(gateway.state.deviceRegistrations).toBe(2);
      expect(gateway.state.batchRequests).toBe(2);
      expect(env.service.health().upstream.state).toBe("cooldown");
    } finally {
      await env.service.stop();
      env.db.close();
    }
  });
});

describe("retries, app failures, and events", () => {
  test("batch-level app failures are retried and fail after max attempts", async () => {
    const gateway = createFakeAppGateway({
      chapters: { "1000000001": appXhtml("第1章", ["正文"]) },
    });
    let batchCalls = 0;
    const appFetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/reading/reader/batch_full/v")) {
        batchCalls += 1;
        return new Response("server error", { status: 500 });
      }
      return gateway.fetchImpl(input, init);
    };
    const env = createTestEnv({
      appFetchImpl,
      chapterRetryDelaysMs: [10],
      maxChapterAttempts: 2,
    });
    insertBookForWorker(env, [
      { itemId: "1000000001", title: "第1章", volume: "第一卷", index: 0, isLocked: false },
    ]);
    env.service.start();
    try {
      await waitFor(() => env.db.getChapter(BOOK_ID, "1000000001")!.status === "failed", 2000);
      const chapter = env.db.getChapter(BOOK_ID, "1000000001")!;
      expect(chapter.attempts).toBe(2);
      expect(chapter.errorCode).toBe("upstream_unavailable");
      expect(batchCalls).toBe(2);
    } finally {
      await env.service.stop();
      env.db.close();
    }
  });

  test("app gateway content with no readable paragraphs becomes a retryable failure", async () => {
    const gateway = createFakeAppGateway({
      chapters: {
        // Valid transport/decryption, but no <p> paragraphs or fallback text.
        "1000000001": "<html><head></head><body><h1>标题</h1></body></html>",
      },
    });
    const env = createTestEnv({
      appFetchImpl: gateway.fetchImpl,
      chapterRetryDelaysMs: [10],
      maxChapterAttempts: 1,
    });
    insertBookForWorker(env, [
      { itemId: "1000000001", title: "第1章", volume: "第一卷", index: 0, isLocked: false },
    ]);
    env.service.start();
    try {
      await waitFor(() => env.db.getChapter(BOOK_ID, "1000000001")!.status === "failed");
      const chapter = env.db.getChapter(BOOK_ID, "1000000001")!;
      expect(chapter.errorCode).toBe("parse_error");
      expect(chapter.attempts).toBe(1);
    } finally {
      await env.service.stop();
      env.db.close();
    }
  });

  test("event hub publishes chapter and book updates through the service", async () => {
    const events: string[] = [];
    const gateway = createFakeAppGateway({
      chapters: { "1000000001": appXhtml("第1章", ["正文"]) },
    });
    const env = createTestEnv({ appFetchImpl: gateway.fetchImpl });
    env.hub.subscribe((event) => events.push(event));
    insertBookForWorker(env, [
      { itemId: "1000000001", title: "第1章", volume: "第一卷", index: 0, isLocked: false },
    ]);
    env.service.start();
    try {
      await waitFor(() => env.db.getChapter(BOOK_ID, "1000000001")!.status === "done");
      expect(events).toContain("chapter.updated");
      expect(events).toContain("book.updated");
    } finally {
      await env.service.stop();
      env.db.close();
    }
  });

  test("test helpers default to sane config", () => {
    expect(testConfig().port).toBe(38520);
  });
});

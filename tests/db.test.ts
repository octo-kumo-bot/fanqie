import { describe, expect, test } from "bun:test";
import { LibraryDb } from "../src/db";
import type { BookMetadata, DirectoryEntry } from "../src/types";

const BOOK_ID = "7246248681131740175";

const metadata: BookMetadata = {
  bookId: BOOK_ID,
  title: "测试小说",
  author: "作者",
  coverUrl: null,
  description: "简介",
  serialStatus: "unknown",
  wordCount: 1000,
  latestChapterTitle: "第2章",
};

function entry(itemId: string, index: number, isLocked = false): DirectoryEntry {
  return {
    itemId,
    title: `第${index + 1}章`,
    volume: "第一卷",
    index,
    isLocked,
  };
}

function newDb(): LibraryDb {
  return new LibraryDb(":memory:");
}

describe("books and directory refresh", () => {
  test("upsert is idempotent and preserves user preferences for existing books", () => {
    const db = newDb();
    const created = db.upsertBook(metadata, {
      sourceInput: BOOK_ID,
      autoUpdate: true,
      now: 100,
      nextCheckAt: 1000,
    });
    expect(created.created).toBe(true);
    db.setBookPaused(BOOK_ID, true, 150);
    db.setBookAutoUpdate(BOOK_ID, false, 150, null);
    const again = db.upsertBook(
      { ...metadata, title: "新标题" },
      { sourceInput: "other", autoUpdate: true, now: 200, nextCheckAt: 5000 },
    );
    expect(again.created).toBe(false);
    expect(again.book.title).toBe("新标题");
    expect(again.book.paused).toBe(true);
    expect(again.book.autoUpdate).toBe(false);
    expect(again.book.sourceInput).toBe(BOOK_ID);
    expect(again.book.nextCheckAt).toBeNull();
    db.close();
  });

  test("refreshDirectory inserts, queues, locks, and unlocks chapters", () => {
    const db = newDb();
    db.upsertBook(metadata, {
      sourceInput: BOOK_ID,
      autoUpdate: true,
      now: 100,
      nextCheckAt: 1000,
    });
    const entries = [entry("ch1", 0), entry("ch2", 1), entry("ch3", 2, true)];
    const first = db.refreshDirectory(BOOK_ID, entries, { now: 200, queueNew: true });
    expect(first.added).toBe(3);
    expect(first.queued).toBe(2);
    expect(first.addedItemIds).toEqual(["ch1", "ch2", "ch3"]);
    let chapters = db.getChapters(BOOK_ID);
    expect(chapters.map((c) => c.status)).toEqual(["queued", "queued", "locked"]);
    expect(chapters[0]!.queuedAt).toBe(200);
    expect(chapters[2]!.isLocked).toBe(true);
    expect(db.getBook(BOOK_ID)!.chapterCount).toBe(3);

    // Download chapter 1 and ensure later refreshes never overwrite its content.
    const claimed = db.claimNextChapter(200)!;
    expect(claimed.chapter.itemId).toBe("ch1");
    expect(claimed.chapter.attempts).toBe(1);
    expect(
      db.finishChapterSuccess(BOOK_ID, "ch1", {
        content: new Uint8Array([1, 2, 3]),
        wordCount: 42,
        now: 250,
      }),
    ).toBe(true);
    // Chapter 2 is unlocked and now removed from the queue manually to simulate pending.
    db.raw
      .query("UPDATE chapters SET status = 'pending', queued_at = NULL WHERE item_id = 'ch2'")
      .run();
    // ch3 becomes free; ch2 becomes locked-looking while pending (must become locked).
    const second = db.refreshDirectory(
      BOOK_ID,
      [entry("ch1", 0), entry("ch2", 1, true), entry("ch3", 2, false), entry("ch4", 3)],
      { now: 300, queueNew: true },
    );
    expect(second.added).toBe(1);
    expect(second.unlocked).toBe(1);
    expect(second.queued).toBe(2); // ch3 unlocked + ch4 new
    chapters = db.getChapters(BOOK_ID);
    const byId = Object.fromEntries(chapters.map((c) => [c.itemId, c]));
    expect(byId.ch1!.status).toBe("done");
    expect(byId.ch2!.status).toBe("locked");
    expect(byId.ch3!.status).toBe("queued");
    expect(byId.ch4!.status).toBe("queued");
    // A done chapter stays done even if directory later marks it locked.
    db.refreshDirectory(
      BOOK_ID,
      [entry("ch1", 0, true), entry("ch2", 1, true), entry("ch3", 2), entry("ch4", 3)],
      { now: 350, queueNew: false },
    );
    expect(db.getChapters(BOOK_ID).find((c) => c.itemId === "ch1")!.status).toBe("done");
    db.close();
  });

  test("refreshDirectory with queueNew=false adds pending chapters and preserves failed", () => {
    const db = newDb();
    db.upsertBook(metadata, { sourceInput: BOOK_ID, autoUpdate: false, now: 1, nextCheckAt: null });
    db.refreshDirectory(BOOK_ID, [entry("ch1", 0)], { now: 2, queueNew: false });
    expect(db.getChapters(BOOK_ID)[0]!.status).toBe("pending");
    db.raw.query("UPDATE chapters SET status = 'failed', error_code = 'x' WHERE item_id = 'ch1'").run();
    db.refreshDirectory(BOOK_ID, [entry("ch1", 0), entry("ch2", 1)], { now: 3, queueNew: false });
    const ch = Object.fromEntries(db.getChapters(BOOK_ID).map((c) => [c.itemId, c]));
    expect(ch.ch1!.status).toBe("failed");
    expect(ch.ch2!.status).toBe("pending");
    db.close();
  });
});

describe("queue, worker selection and failures", () => {
  test("queue scopes reset attempts and skip locked chapters", () => {
    const db = newDb();
    db.upsertBook(metadata, { sourceInput: BOOK_ID, autoUpdate: true, now: 1, nextCheckAt: 100 });
    db.refreshDirectory(
      BOOK_ID,
      [entry("ch1", 0), entry("ch2", 1), entry("ch3", 2), entry("ch4", 3, true)],
      { now: 10, queueNew: false },
    );
    db.raw
      .query(
        "UPDATE chapters SET status='failed', attempts=3, error_code='x', last_error='bad' WHERE item_id='ch1'",
      )
      .run();
    db.raw
      .query("UPDATE chapters SET status='done', content=x'01', fetched_at=20 WHERE item_id='ch2'")
      .run();

    const failed = db.queueChapters(BOOK_ID, "failed", [], 30);
    expect(failed).toEqual({ queued: 1, skippedLocked: 0 });
    expect(db.getChapter(BOOK_ID, "ch1")!.status).toBe("queued");
    expect(db.getChapter(BOOK_ID, "ch1")!.attempts).toBe(0);

    const chapters = db.queueChapters(BOOK_ID, "chapters", ["ch1", "ch4", "missing", "ch2"], 40);
    expect(chapters).toEqual({ queued: 2, skippedLocked: 1 });
    expect(db.getChapter(BOOK_ID, "ch1")!.queuedAt).toBe(40);
    expect(db.getChapter(BOOK_ID, "ch2")!.status).toBe("queued");
    expect(db.getChapter(BOOK_ID, "ch4")!.status).toBe("locked");

    const missing = db.queueChapters(BOOK_ID, "missing", [], 50);
    // ch1, ch2, ch3 are not done/locked/downloading; ch4 stays locked.
    expect(missing.queued).toBe(3);
    expect(db.getChapter(BOOK_ID, "ch4")!.status).toBe("locked");
    db.close();
  });

  test("claim selects oldest queued non-paused chapter and respects not_before", () => {
    const db = newDb();
    db.upsertBook(metadata, { sourceInput: BOOK_ID, autoUpdate: true, now: 1, nextCheckAt: 100 });
    db.refreshDirectory(BOOK_ID, [entry("ch1", 0), entry("ch2", 1)], { now: 10, queueNew: true });
    db.setBookPaused(BOOK_ID, true, 20);
    expect(db.claimNextChapter(20)).toBeNull();
    expect(db.nextQueueWakeup()).toBeNull();
    db.setBookPaused(BOOK_ID, false, 21);
    db.raw.query("UPDATE chapters SET not_before = 500 WHERE item_id='ch1'").run();
    expect(db.nextQueueWakeup()).toEqual({ count: 2, earliest: 0 });
    const claim = db.claimNextChapter(30)!;
    expect(claim.chapter.itemId).toBe("ch2");
    expect(claim.book.bookId).toBe(BOOK_ID);
    db.raw.query("UPDATE chapters SET not_before = 500 WHERE item_id='ch1'").run();
    expect(db.nextQueueWakeup()).toEqual({ count: 1, earliest: 500 });
    db.close();
  });

  test("claimNextBatch claims up to the limit from one book and skips paused/future work", () => {
    const db = newDb();
    const metadata2: BookMetadata = { ...metadata, bookId: "7246249594810860092", title: "第二本" };
    db.upsertBook(metadata, { sourceInput: BOOK_ID, autoUpdate: true, now: 1, nextCheckAt: 100 });
    db.upsertBook(metadata2, {
      sourceInput: metadata2.bookId,
      autoUpdate: true,
      now: 2,
      nextCheckAt: 100,
    });
    db.refreshDirectory(BOOK_ID, [entry("a1", 0), entry("a2", 1), entry("a3", 2)], {
      now: 10,
      queueNew: true,
    });
    db.refreshDirectory(metadata2.bookId, [entry("b1", 0), entry("b2", 1)], {
      now: 11,
      queueNew: true,
    });
    const first = db.claimNextBatch(2, 20)!;
    expect(first.book.bookId).toBe(BOOK_ID);
    expect(first.chapters.map((c) => c.itemId)).toEqual(["a1", "a2"]);
    expect(first.chapters.every((c) => c.status === "downloading" && c.attempts === 1)).toBe(true);

    const second = db.claimNextBatch(30, 21)!;
    expect(second.book.bookId).toBe(BOOK_ID);
    expect(second.chapters.map((c) => c.itemId)).toEqual(["a3"]);
    const third = db.claimNextBatch(30, 22)!;
    expect(third.book.bookId).toBe(metadata2.bookId);
    expect(third.chapters.map((c) => c.itemId)).toEqual(["b1", "b2"]);
    expect(db.claimNextBatch(30, 23)).toBeNull();

    // Future retry windows and paused books are not eligible.
    db.queueChapters(BOOK_ID, "missing", [], 24);
    db.raw.query("UPDATE chapters SET status='queued', not_before=500 WHERE book_id=? AND item_id='a1'").run(BOOK_ID);
    db.raw.query("UPDATE chapters SET status='queued', not_before=0 WHERE book_id=? AND item_id='a2'").run(BOOK_ID);
    db.setBookPaused(metadata2.bookId, true, 25);
    db.raw.query("UPDATE chapters SET status='queued', not_before=0 WHERE book_id=?").run(metadata2.bookId);
    const fourth = db.claimNextBatch(10, 30)!;
    expect(fourth.book.bookId).toBe(BOOK_ID);
    expect(fourth.chapters.map((c) => c.itemId)).toEqual(["a2"]);
    expect(db.claimNextBatch(10, 30)).toBeNull();
    db.close();
  });

  test("failure backoff, exhaustion, non-retryable errors, and startup recovery", () => {
    const db = newDb();
    db.upsertBook(metadata, { sourceInput: BOOK_ID, autoUpdate: true, now: 1, nextCheckAt: 100 });
    db.refreshDirectory(BOOK_ID, [entry("ch1", 0)], { now: 10, queueNew: true });
    db.claimNextChapter(20);
    db.finishChapterFailure(BOOK_ID, "ch1", {
      errorCode: "upstream_unavailable",
      message: "timeout",
      now: 20,
      maxAttempts: 3,
      retryDelaysMs: [100, 200],
      retryable: true,
    });
    let ch = db.getChapter(BOOK_ID, "ch1")!;
    expect(ch.status).toBe("queued");
    expect(ch.attempts).toBe(1);
    expect(ch.notBefore).toBe(120);
    expect(ch.errorCode).toBe("upstream_unavailable");

    // Simulate restart while downloading: attempt is refunded and row requeued.
    db.raw.query("UPDATE chapters SET not_before = 0").run();
    db.claimNextChapter(130);
    expect(db.getChapter(BOOK_ID, "ch1")!.status).toBe("downloading");
    expect(db.getChapter(BOOK_ID, "ch1")!.attempts).toBe(2);
    expect(db.resetDownloadingOnStartup(140)).toBe(1);
    ch = db.getChapter(BOOK_ID, "ch1")!;
    expect(ch.status).toBe("queued");
    expect(ch.attempts).toBe(1);

    // Second failed attempt (attempts=2) still retries.
    db.claimNextChapter(150);
    db.finishChapterFailure(BOOK_ID, "ch1", {
      errorCode: "upstream_unavailable",
      message: "timeout",
      now: 150,
      maxAttempts: 3,
      retryDelaysMs: [100, 200],
      retryable: true,
    });
    ch = db.getChapter(BOOK_ID, "ch1")!;
    expect(ch.status).toBe("queued");
    expect(ch.attempts).toBe(2);
    expect(ch.notBefore).toBe(350);

    // Third attempt exhausts maxAttempts=3.
    db.raw.query("UPDATE chapters SET not_before = 0 WHERE item_id = 'ch1'").run();
    db.claimNextChapter(400);
    db.finishChapterFailure(BOOK_ID, "ch1", {
      errorCode: "upstream_unavailable",
      message: "timeout",
      now: 400,
      maxAttempts: 3,
      retryDelaysMs: [100, 200],
      retryable: true,
    });
    ch = db.getChapter(BOOK_ID, "ch1")!;
    expect(ch.status).toBe("failed");
    expect(ch.attempts).toBe(3);

    // A non-retryable failure fails immediately.
    db.queueChapters(BOOK_ID, "failed", [], 410);
    db.claimNextChapter(420);
    db.finishChapterFailure(BOOK_ID, "ch1", {
      errorCode: "unsupported_font",
      message: "unknown font",
      now: 420,
      maxAttempts: 5,
      retryDelaysMs: [100],
      retryable: false,
    });
    expect(db.getChapter(BOOK_ID, "ch1")!.status).toBe("failed");
    db.close();
  });

  test("deleting a book cascades chapters and counts", () => {
    const db = newDb();
    db.upsertBook(metadata, { sourceInput: BOOK_ID, autoUpdate: true, now: 1, nextCheckAt: 100 });
    db.refreshDirectory(BOOK_ID, [entry("ch1", 0)], { now: 2, queueNew: true });
    db.markChapterLocked(BOOK_ID, "ch1", "locked", 3);
    expect(db.getChapterCounts(BOOK_ID)).toMatchObject({ locked: 1, total: 1 });
    expect(db.deleteBook(BOOK_ID)).toBe(true);
    expect(db.getBook(BOOK_ID)).toBeNull();
    expect(db.getChapters(BOOK_ID)).toHaveLength(0);
    expect(db.deleteBook(BOOK_ID)).toBe(false);
    db.close();
  });

  test("runtime state round-trips and check failure backoff grows and caps", () => {
    const db = newDb();
    db.upsertBook(metadata, { sourceInput: BOOK_ID, autoUpdate: true, now: 1, nextCheckAt: 100 });
    db.setUpstreamState({
      state: "cooldown",
      cooldownUntil: 5000,
      message: "wait",
      streak: 2,
      updatedAt: 10,
    });
    expect(db.getUpstreamState()).toMatchObject({ state: "cooldown", cooldownUntil: 5000 });
    db.markBookCheckSuccess(BOOK_ID, metadata, 100, 200);
    expect(db.getBook(BOOK_ID)!.lastCheckError).toBeNull();
    const f1 = db.markBookCheckFailure(BOOK_ID, "e1", 1000, 100, 250)!;
    expect(f1.nextCheckAt).toBe(1100);
    const f2 = db.markBookCheckFailure(BOOK_ID, "e2", 2000, 100, 250)!;
    expect(f2.nextCheckAt).toBe(2200);
    const f3 = db.markBookCheckFailure(BOOK_ID, "e3", 3000, 100, 250)!;
    expect(f3.nextCheckAt).toBe(3250);
    db.markBookCheckSuccess(BOOK_ID, metadata, 4000, 5000);
    expect(db.getBook(BOOK_ID)!.lastCheckError).toBeNull();
    expect(db.getBook(BOOK_ID)!.nextCheckAt).toBe(5000);
    db.close();
  });
});

/**
 * Live smoke test against Fanqie using a throwaway data directory.
 * Fetches the first, 11th and final chapters of a book through the anonymous
 * app gateway (the web reader only previews the first 10 anonymously).
 * Usage: bun run scripts/smoke-live.ts [bookId]
 * Never touches the production library at ~/.local/share/fanqie.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { LibraryDb } from "../src/db";
import { EventHub } from "../src/events";
import { LibraryService } from "../src/library";
import { FanqieAppClient } from "../src/upstream/app/client";
import { FanqieClient } from "../src/upstream/fanqie";

const bookId = process.argv[2] ?? process.env.FANQIE_SMOKE_BOOK_ID ?? "7246248681131740175";
const tempDir = mkdtempSync(join(tmpdir(), "fanqie-smoke-"));
const config = loadConfig(
  {},
  {
    dataDir: tempDir,
    minRequestIntervalMs: 2500,
    requestJitterMs: 250,
    appMinRequestIntervalMs: 4000,
    appRequestJitterMs: 250,
    updateIntervalMinutes: 60,
  },
);
const db = new LibraryDb(config.dbPath);
const hub = new EventHub();
const service = new LibraryService({
  config,
  db,
  hub,
  client: new FanqieClient({ config }),
  appClient: new FanqieAppClient({ config }),
});
let exitCode = 0;

async function waitFor<T>(fn: () => T | null, timeoutMs: number, label: string): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = fn();
    if (value !== null) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

try {
  service.start();
  const added = await service.addBook(bookId, { autoUpdate: false, startDownload: false });
  console.log(
    `book=${added.book.title} chapters=${added.book.chapterCount} queued=${added.queued} locked=${added.book.counts.locked}`,
  );
  const detail = service.getBookDetail(bookId);
  const picks = [detail.chapters[0], detail.chapters[10], detail.chapters.at(-1)].filter(
    (c): c is NonNullable<typeof c> => c !== undefined,
  );
  const ids = [...new Set(picks.map((c) => c.id))];
  console.log(`queueing sample chapters: ${picks.map((c) => c.title).join(" | ")}`);
  service.queueDownload(bookId, "chapters", ids);
  await waitFor(
    () => {
      const current = service.getBookDetail(bookId);
      const selected = current.chapters.filter((c) => ids.includes(c.id));
      if (selected.every((c) => c.status === "done")) return true;
      const bad = selected.find((c) => c.status === "failed");
      if (bad) throw new Error(`chapter ${bad.id} failed: ${bad.error?.message}`);
      return null;
    },
    180_000,
    "sample chapters",
  );
  for (const id of ids) {
    const content = service.getChapterContent(bookId, id);
    if (content.paragraphs.length === 0) throw new Error(`chapter ${id} has no paragraphs`);
    console.log(
      `decoded ${content.title} | paragraphs=${content.paragraphs.length} words=${content.wordCount} | ${content.paragraphs[0]?.slice(0, 48)}...`,
    );
  }
  const firstChapter = ids[0]!;
  const firstContent = service.getChapterContent(bookId, firstChapter);
  const firstParaIndex = firstContent.paragraphIndices[0] ?? 0;
  const summary = await service.getChapterCommentSummary(bookId, firstChapter);
  const meta = summary.paragraphs[String(firstParaIndex)];
  console.log(
    `comment summary | paragraphs=${Object.keys(summary.paragraphs).length} chapterTitle=${summary.chapterTitleCount} paragraph[${firstParaIndex}]=${meta?.count ?? 0} total=${summary.totalCount}`,
  );
  if ((meta?.count ?? 0) > 0) {
    const page = await service.getParagraphComments(bookId, firstChapter, firstParaIndex, {
      sort: "hot",
    });
    console.log(
      `line comments (hot) | total=${page.total} returned=${page.items.length} hasMore=${page.hasMore} first="${page.items[0]?.text.slice(0, 30)}" by ${page.items[0]?.author}`,
    );
    if (page.items[0]) {
      const replies = await service.getCommentReplies(bookId, firstChapter, page.items[0].id);
      console.log(`replies for first comment | returned=${replies.items.length} total=${replies.total}`);
    }
  }
  const chapterComments = await service.getChapterComments(bookId, firstChapter, { sort: "hot" });
  console.log(
    `chapter comments | total=${chapterComments.total} returned=${chapterComments.items.length}`,
  );
  console.log("LIVE SMOKE OK");
} catch (error) {
  exitCode = 1;
  console.error(`LIVE SMOKE FAILED: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  await service.stop();
  db.close();
  rmSync(tempDir, { recursive: true, force: true });
  process.exit(exitCode);
}

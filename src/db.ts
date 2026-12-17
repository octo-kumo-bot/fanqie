import { Database as SqliteDatabase } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import type {
  BookMetadata,
  BookRecord,
  ChapterCounts,
  ChapterRecord,
  ChapterStatus,
  BookStats,
  ChapterWithoutContent,
  DirectoryEntry,
  SerialStatus,
  UpstreamState,
} from "./types";
import { CHAPTER_STATUSES, EMPTY_COUNTS } from "./types";

const SCHEMA_VERSION = 3;

type Row = Record<string, unknown>;

function asBook(row: Row): BookRecord {
  return {
    bookId: String(row.book_id),
    title: String(row.title),
    author: String(row.author ?? ""),
    coverUrl: row.cover_url == null ? null : String(row.cover_url),
    description: String(row.description ?? ""),
    serialStatus: (row.serial_status as SerialStatus) ?? "unknown",
    wordCount: Number(row.word_count ?? 0),
    chapterCount: Number(row.chapter_count ?? 0),
    sourceInput: String(row.source_input ?? ""),
    autoUpdate: Boolean(row.auto_update),
    paused: Boolean(row.paused),
    addedAt: Number(row.added_at),
    updatedAt: Number(row.updated_at),
    lastCheckedAt: row.last_checked_at == null ? null : Number(row.last_checked_at),
    lastCheckError: row.last_check_error == null ? null : String(row.last_check_error),
    nextCheckAt: row.next_check_at == null ? null : Number(row.next_check_at),
    latestChapterTitle:
      row.latest_chapter_title == null ? null : String(row.latest_chapter_title),
    score: row.score == null ? null : Number(row.score),
    readCount: row.read_count == null ? null : Number(row.read_count),
    category: String(row.category ?? ""),
    tags: parseTags(row.tags),
    statsUpdatedAt: row.stats_updated_at == null ? null : Number(row.stats_updated_at),
  };
}

function parseTags(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((tag): tag is string => typeof tag === "string") : [];
  } catch {
    return [];
  }
}

function asChapter(row: Row, includeContent: boolean): ChapterRecord {
  const record: ChapterRecord = {
    bookId: String(row.book_id),
    itemId: String(row.item_id),
    position: Number(row.position),
    volume: String(row.volume ?? ""),
    title: String(row.title),
    wordCount: row.word_count == null ? null : Number(row.word_count),
    isLocked: Boolean(row.is_locked),
    status: String(row.status) as ChapterStatus,
    attempts: Number(row.attempts ?? 0),
    notBefore: Number(row.not_before ?? 0),
    errorCode: row.error_code == null ? null : String(row.error_code),
    lastError: row.last_error == null ? null : String(row.last_error),
    content: null,
    queuedAt: row.queued_at == null ? null : Number(row.queued_at),
    fetchedAt: row.fetched_at == null ? null : Number(row.fetched_at),
    updatedAt: Number(row.updated_at ?? 0),
  };
  if (includeContent) {
    const raw = row.content;
    record.content =
      raw == null ? null : raw instanceof Uint8Array ? raw : new Uint8Array(raw as ArrayBuffer);
  }
  return record;
}

export interface RefreshResult {
  added: number;
  queued: number;
  unlocked: number;
  addedItemIds: string[];
}

export interface FinishFailureOptions {
  errorCode: string;
  message: string;
  now: number;
  maxAttempts: number;
  retryDelaysMs: number[];
  retryable: boolean;
}

export interface ClaimedChapter {
  chapter: ChapterWithoutContent;
  book: BookRecord;
}

export class LibraryDb {
  readonly raw: SqliteDatabase;
  readonly path: string;

  constructor(path: string) {
    this.path = path;
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    }
    this.raw = new SqliteDatabase(path, { create: true });
    this.raw.exec("PRAGMA journal_mode = WAL;");
    this.raw.exec("PRAGMA synchronous = NORMAL;");
    this.raw.exec("PRAGMA foreign_keys = ON;");
    this.raw.exec("PRAGMA busy_timeout = 5000;");
    this.migrate();
    if (path !== ":memory:") {
      try {
        chmodSync(path, 0o600);
        chmodSync(dirname(path), 0o700);
      } catch {
        // Best-effort permissions; systemd sets UMask as well.
      }
    }
  }

  close(): void {
    try {
      this.raw.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      // ignore checkpoint errors on shutdown
    }
    this.raw.close();
  }

  private tx<T>(fn: () => T): T {
    this.raw.exec("BEGIN IMMEDIATE;");
    try {
      const result = fn();
      this.raw.exec("COMMIT;");
      return result;
    } catch (error) {
      try {
        this.raw.exec("ROLLBACK;");
      } catch {
        // ignore rollback errors
      }
      throw error;
    }
  }

  private migrate(): void {
    const version = Number(
      (this.raw.query("PRAGMA user_version;").get() as { user_version?: number })?.user_version ?? 0,
    );
    if (version < 1) {
      this.tx(() => {
        this.raw.exec(`
          CREATE TABLE IF NOT EXISTS books (
            book_id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            author TEXT NOT NULL DEFAULT '',
            cover_url TEXT,
            description TEXT NOT NULL DEFAULT '',
            serial_status TEXT NOT NULL DEFAULT 'unknown',
            word_count INTEGER NOT NULL DEFAULT 0,
            chapter_count INTEGER NOT NULL DEFAULT 0,
            source_input TEXT NOT NULL DEFAULT '',
            auto_update INTEGER NOT NULL DEFAULT 1,
            paused INTEGER NOT NULL DEFAULT 0,
            added_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            last_checked_at INTEGER,
            last_check_error TEXT,
            next_check_at INTEGER,
            check_failures INTEGER NOT NULL DEFAULT 0,
            latest_chapter_title TEXT
          );

          CREATE TABLE IF NOT EXISTS chapters (
            book_id TEXT NOT NULL REFERENCES books(book_id) ON DELETE CASCADE,
            item_id TEXT NOT NULL,
            position INTEGER NOT NULL,
            volume TEXT NOT NULL DEFAULT '',
            title TEXT NOT NULL,
            word_count INTEGER,
            is_locked INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'pending'
              CHECK (status IN ('pending','queued','downloading','done','failed','locked')),
            attempts INTEGER NOT NULL DEFAULT 0,
            not_before INTEGER NOT NULL DEFAULT 0,
            error_code TEXT,
            last_error TEXT,
            content BLOB,
            queued_at INTEGER,
            fetched_at INTEGER,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (book_id, item_id)
          );

          CREATE INDEX IF NOT EXISTS idx_chapters_queue
            ON chapters(status, not_before, queued_at, book_id, position);
          CREATE INDEX IF NOT EXISTS idx_chapters_book
            ON chapters(book_id, position);

          CREATE TABLE IF NOT EXISTS runtime_state (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
          );
        `);
        this.raw.exec("PRAGMA user_version = 1;");
      });
    }
    if (version < 2) {
      // Chapters previously marked "locked" only because the anonymous web
      // reader shows a preview are downloadable through the free app gateway.
      this.tx(() => {
        this.raw.exec(`
          UPDATE chapters
          SET status = 'pending', queued_at = NULL, not_before = 0,
              error_code = NULL, last_error = NULL
          WHERE status = 'locked';
        `);
        this.raw.exec("PRAGMA user_version = 2;");
      });
    }
    if (version < 3) {
      // Reader score, reader count, category and tags from the Fanqie app.
      this.tx(() => {
        this.raw.exec(`
          ALTER TABLE books ADD COLUMN score REAL;
          ALTER TABLE books ADD COLUMN read_count INTEGER;
          ALTER TABLE books ADD COLUMN category TEXT NOT NULL DEFAULT '';
          ALTER TABLE books ADD COLUMN tags TEXT NOT NULL DEFAULT '[]';
          ALTER TABLE books ADD COLUMN stats_updated_at INTEGER;
        `);
        this.raw.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
      });
    }
  }

  getRuntimeState<T>(key: string, fallback: T): T {
    const row = this.raw.query("SELECT value FROM runtime_state WHERE key = ?").get(key) as
      | { value?: string }
      | undefined;
    if (!row?.value) return fallback;
    try {
      return JSON.parse(row.value) as T;
    } catch {
      return fallback;
    }
  }

  setRuntimeState(key: string, value: unknown): void {
    this.raw
      .query(
        "INSERT INTO runtime_state(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, JSON.stringify(value));
  }

  // ---------------------------------------------------------------------------
  // Books

  listBooks(): BookRecord[] {
    const rows = this.raw
      .query("SELECT * FROM books ORDER BY added_at DESC, book_id ASC")
      .all() as Row[];
    return rows.map(asBook);
  }

  libraryBookIds(): Set<string> {
    const rows = this.raw.query("SELECT book_id FROM books").all() as Array<{ book_id: string }>;
    return new Set(rows.map((row) => String(row.book_id)));
  }

  getBook(bookId: string): BookRecord | null {
    const row = this.raw.query("SELECT * FROM books WHERE book_id = ?").get(bookId) as
      | Row
      | undefined;
    return row ? asBook(row) : null;
  }

  private insertBookRow(
    metadata: BookMetadata,
    sourceInput: string,
    autoUpdate: boolean,
    now: number,
    nextCheckAt: number | null,
  ): void {
    this.raw
      .query(
        `INSERT INTO books (
          book_id, title, author, cover_url, description, serial_status, word_count,
          chapter_count, source_input, auto_update, paused, added_at, updated_at,
          last_checked_at, last_check_error, next_check_at, latest_chapter_title
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, ?, ?, ?, NULL, ?, ?)`,
      )
      .run(
        metadata.bookId,
        metadata.title,
        metadata.author,
        metadata.coverUrl,
        metadata.description,
        metadata.serialStatus,
        metadata.wordCount,
        sourceInput,
        autoUpdate ? 1 : 0,
        now,
        now,
        now,
        nextCheckAt,
        metadata.latestChapterTitle,
      );
  }

  /**
   * Create the book if missing, otherwise refresh metadata. Never overwrites
   * user preferences or schedule fields for an existing book.
   */
  upsertBook(
    metadata: BookMetadata,
    options: {
      sourceInput: string;
      autoUpdate: boolean;
      now: number;
      nextCheckAt: number | null;
    },
  ): { book: BookRecord; created: boolean } {
    return this.tx(() => {
      const existing = this.getBook(metadata.bookId);
      if (!existing) {
        this.insertBookRow(
          metadata,
          options.sourceInput,
          options.autoUpdate,
          options.now,
          options.nextCheckAt,
        );
        return { book: this.getBook(metadata.bookId)!, created: true };
      }
      this.raw
        .query(
          `UPDATE books SET title = ?, author = ?, cover_url = ?, description = ?,
             serial_status = CASE WHEN ? = 'unknown' THEN serial_status ELSE ? END,
             word_count = ?, updated_at = ?, latest_chapter_title = ?
           WHERE book_id = ?`,
        )
        .run(
          metadata.title,
          metadata.author,
          metadata.coverUrl,
          metadata.description,
          metadata.serialStatus,
          metadata.serialStatus,
          metadata.wordCount,
          options.now,
          metadata.latestChapterTitle,
          metadata.bookId,
        );
      return { book: this.getBook(metadata.bookId)!, created: false };
    });
  }

  /** Store app stats; returns false when nothing visible changed. */
  setBookStats(bookId: string, stats: BookStats, now: number): boolean {
    const before = this.getBook(bookId);
    if (!before) return false;
    const tags = JSON.stringify(stats.tags.slice(0, 20));
    this.raw
      .query(
        `UPDATE books SET score = ?, read_count = ?, category = ?, tags = ?, stats_updated_at = ?,
           serial_status = CASE WHEN ? = 'unknown' THEN serial_status ELSE ? END
         WHERE book_id = ?`,
      )
      .run(
        stats.score,
        stats.readCount,
        stats.category,
        tags,
        now,
        stats.serialStatus,
        stats.serialStatus,
        bookId,
      );
    return (
      before.score !== stats.score ||
      before.readCount !== stats.readCount ||
      before.category !== stats.category ||
      JSON.stringify(before.tags) !== tags ||
      (stats.serialStatus !== "unknown" && before.serialStatus !== stats.serialStatus)
    );
  }

  deleteBook(bookId: string): boolean {
    const result = this.raw.query("DELETE FROM books WHERE book_id = ?").run(bookId);
    return result.changes > 0;
  }

  setBookPaused(bookId: string, paused: boolean, now: number): BookRecord | null {
    this.raw
      .query("UPDATE books SET paused = ?, updated_at = ? WHERE book_id = ?")
      .run(paused ? 1 : 0, now, bookId);
    return this.getBook(bookId);
  }

  setBookAutoUpdate(
    bookId: string,
    autoUpdate: boolean,
    now: number,
    nextCheckAt: number | null,
  ): BookRecord | null {
    this.raw
      .query("UPDATE books SET auto_update = ?, next_check_at = ?, updated_at = ? WHERE book_id = ?")
      .run(autoUpdate ? 1 : 0, autoUpdate ? nextCheckAt : null, now, bookId);
    return this.getBook(bookId);
  }

  markBookCheckSuccess(
    bookId: string,
    metadata: BookMetadata,
    now: number,
    nextCheckAt: number | null,
  ): BookRecord | null {
    this.raw
      .query(
        `UPDATE books SET title = ?, author = ?, cover_url = ?, description = ?,
           serial_status = CASE WHEN ? = 'unknown' THEN serial_status ELSE ? END,
           word_count = ?, latest_chapter_title = ?,
           last_checked_at = ?, last_check_error = NULL, check_failures = 0,
           next_check_at = ?, updated_at = ?
         WHERE book_id = ?`,
      )
      .run(
        metadata.title,
        metadata.author,
        metadata.coverUrl,
        metadata.description,
        metadata.serialStatus,
        metadata.serialStatus,
        metadata.wordCount,
        metadata.latestChapterTitle,
        now,
        nextCheckAt,
        now,
        bookId,
      );
    return this.getBook(bookId);
  }

  markBookCheckFailure(
    bookId: string,
    message: string,
    now: number,
    baseDelayMs: number,
    maxDelayMs: number,
  ): BookRecord | null {
    const row = this.raw
      .query("SELECT check_failures FROM books WHERE book_id = ?")
      .get(bookId) as { check_failures?: number } | undefined;
    if (!row) return null;
    const failures = Number(row.check_failures ?? 0) + 1;
    const delay = Math.min(baseDelayMs * 2 ** (failures - 1), maxDelayMs);
    const nextCheckAt = now + delay;
    this.raw
      .query(
        "UPDATE books SET last_check_error = ?, check_failures = ?, next_check_at = ?, updated_at = ? WHERE book_id = ?",
      )
      .run(message, failures, nextCheckAt, now, bookId);
    return this.getBook(bookId);
  }

  getDueBooks(now: number): BookRecord[] {
    const rows = this.raw
      .query(
        `SELECT * FROM books
         WHERE auto_update = 1 AND (next_check_at IS NULL OR next_check_at <= ?)
         ORDER BY COALESCE(next_check_at, 0) ASC, added_at ASC`,
      )
      .all(now) as Row[];
    return rows.map(asBook);
  }

  getNextCheckDueAt(): number | null {
    const row = this.raw
      .query(
        "SELECT MIN(COALESCE(next_check_at, 0)) AS due FROM books WHERE auto_update = 1",
      )
      .get() as { due?: number | null } | undefined;
    if (row?.due == null) return null;
    return Number(row.due);
  }

  // ---------------------------------------------------------------------------
  // Chapters

  getChapters(bookId: string): ChapterWithoutContent[] {
    const rows = this.raw
      .query(
        `SELECT book_id, item_id, position, volume, title, word_count, is_locked,
                status, attempts, not_before, error_code, last_error, queued_at,
                fetched_at, updated_at
         FROM chapters WHERE book_id = ? ORDER BY position ASC, item_id ASC`,
      )
      .all(bookId) as Row[];
    return rows.map((row) => asChapter(row, false));
  }

  getChapter(bookId: string, itemId: string): ChapterRecord | null {
    const row = this.raw
      .query("SELECT * FROM chapters WHERE book_id = ? AND item_id = ?")
      .get(bookId, itemId) as Row | undefined;
    return row ? asChapter(row, true) : null;
  }

  getChaptersWithContent(bookId: string): ChapterRecord[] {
    const rows = this.raw
      .query("SELECT * FROM chapters WHERE book_id = ? ORDER BY position ASC, item_id ASC")
      .all(bookId) as Row[];
    return rows.map((row) => asChapter(row, true));
  }

  getChapterCounts(bookId: string): ChapterCounts {
    const counts = EMPTY_COUNTS();
    const rows = this.raw
      .query("SELECT status, COUNT(*) AS n FROM chapters WHERE book_id = ? GROUP BY status")
      .all(bookId) as { status: string; n: number }[];
    for (const row of rows) {
      if ((CHAPTER_STATUSES as string[]).includes(row.status)) {
        counts[row.status as ChapterStatus] = Number(row.n);
        counts.total += Number(row.n);
      }
    }
    return counts;
  }

  getAllChapterCounts(): Map<string, ChapterCounts> {
    const map = new Map<string, ChapterCounts>();
    const rows = this.raw
      .query("SELECT book_id, status, COUNT(*) AS n FROM chapters GROUP BY book_id, status")
      .all() as { book_id: string; status: string; n: number }[];
    for (const row of rows) {
      let counts = map.get(row.book_id);
      if (!counts) {
        counts = EMPTY_COUNTS();
        map.set(row.book_id, counts);
      }
      if ((CHAPTER_STATUSES as string[]).includes(row.status)) {
        counts[row.status as ChapterStatus] = Number(row.n);
        counts.total += Number(row.n);
      }
    }
    return map;
  }

  /**
   * Insert/update chapters from a directory snapshot. Existing downloaded
   * chapters are preserved; new or newly-unlocked chapters are queued only
   * when queueNew is true.
   */
  refreshDirectory(
    bookId: string,
    entries: DirectoryEntry[],
    options: { now: number; queueNew: boolean },
  ): RefreshResult {
    return this.tx(() => {
      const result: RefreshResult = { added: 0, queued: 0, unlocked: 0, addedItemIds: [] };
      const selectStmt = this.raw.query(
        "SELECT status FROM chapters WHERE book_id = ? AND item_id = ?",
      );
      const insertStmt = this.raw.query(
        `INSERT INTO chapters (
           book_id, item_id, position, volume, title, is_locked, status,
           queued_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const updateStmt = this.raw.query(
        "UPDATE chapters SET position = ?, volume = ?, title = ?, is_locked = ?, updated_at = ? WHERE book_id = ? AND item_id = ?",
      );
      const lockStmt = this.raw.query(
        `UPDATE chapters SET status = 'locked', queued_at = NULL, not_before = 0,
           error_code = NULL, last_error = NULL, updated_at = ?
         WHERE book_id = ? AND item_id = ?`,
      );
      const unlockStmt = this.raw.query(
        `UPDATE chapters SET status = ?, queued_at = ?, not_before = 0,
           error_code = NULL, last_error = NULL, updated_at = ?
         WHERE book_id = ? AND item_id = ?`,
      );

      for (const entry of entries) {
        const existing = selectStmt.get(bookId, entry.itemId) as { status: string } | undefined;
        if (!existing) {
          let status: ChapterStatus;
          if (entry.isLocked) status = "locked";
          else if (options.queueNew) status = "queued";
          else status = "pending";
          insertStmt.run(
            bookId,
            entry.itemId,
            entry.index,
            entry.volume,
            entry.title,
            entry.isLocked ? 1 : 0,
            status,
            status === "queued" ? options.now : null,
            options.now,
          );
          result.added += 1;
          result.addedItemIds.push(entry.itemId);
          if (status === "queued") result.queued += 1;
          continue;
        }

        updateStmt.run(
          entry.index,
          entry.volume,
          entry.title,
          entry.isLocked ? 1 : 0,
          options.now,
          bookId,
          entry.itemId,
        );

        const status = existing.status as ChapterStatus;
        if (entry.isLocked) {
          // Already-downloaded content stays available; anything else is locked.
          if (status !== "done" && status !== "locked") {
            lockStmt.run(options.now, bookId, entry.itemId);
          }
        } else if (status === "locked") {
          const nextStatus: ChapterStatus = options.queueNew ? "queued" : "pending";
          unlockStmt.run(
            nextStatus,
            nextStatus === "queued" ? options.now : null,
            options.now,
            bookId,
            entry.itemId,
          );
          result.unlocked += 1;
          if (nextStatus === "queued") result.queued += 1;
        }
      }

      this.raw
        .query("UPDATE books SET chapter_count = ? WHERE book_id = ?")
        .run(entries.length, bookId);
      return result;
    });
  }

  /**
   * Queue chapters for download. Returns how many rows are now queued and how
   * many explicit chapter requests were skipped because they are locked.
   */
  queueChapters(
    bookId: string,
    scope: "missing" | "failed" | "chapters",
    itemIds: string[],
    now: number,
  ): { queued: number; skippedLocked: number } {
    return this.tx(() => {
      let queued = 0;
      let skippedLocked = 0;
      if (scope === "missing") {
        const result = this.raw
          .query(
            `UPDATE chapters
             SET status = 'queued', queued_at = ?, not_before = 0, attempts = 0,
                 error_code = NULL, last_error = NULL, updated_at = ?
             WHERE book_id = ? AND status NOT IN ('done', 'locked', 'downloading')`,
          )
          .run(now, now, bookId);
        queued = Number(result.changes);
      } else if (scope === "failed") {
        const result = this.raw
          .query(
            `UPDATE chapters
             SET status = 'queued', queued_at = ?, not_before = 0, attempts = 0,
                 error_code = NULL, last_error = NULL, updated_at = ?
             WHERE book_id = ? AND status = 'failed'`,
          )
          .run(now, now, bookId);
        queued = Number(result.changes);
      } else {
        const selectStmt = this.raw.query(
          "SELECT status FROM chapters WHERE book_id = ? AND item_id = ?",
        );
        const updateStmt = this.raw.query(
          `UPDATE chapters
           SET status = 'queued', queued_at = ?, not_before = 0, attempts = 0,
               error_code = NULL, last_error = NULL, updated_at = ?
           WHERE book_id = ? AND item_id = ?`,
        );
        for (const itemId of itemIds) {
          const row = selectStmt.get(bookId, itemId) as { status: string } | undefined;
          if (!row) continue;
          if (row.status === "locked") {
            skippedLocked += 1;
            continue;
          }
          if (row.status === "downloading") continue;
          updateStmt.run(now, now, bookId, itemId);
          queued += 1;
        }
      }
      return { queued, skippedLocked };
    });
  }

  /** Return the oldest ready queued chapter from a non-paused book. */
  claimNextChapter(now: number): ClaimedChapter | null {
    return this.tx(() => {
      const row = this.raw
        .query(
          `SELECT c.* FROM chapters c
           JOIN books b ON b.book_id = c.book_id
           WHERE c.status = 'queued' AND c.not_before <= ? AND b.paused = 0
           ORDER BY COALESCE(c.queued_at, 0) ASC, c.book_id ASC, c.position ASC
           LIMIT 1`,
        )
        .get(now) as Row | undefined;
      if (!row) return null;
      const bookId = String(row.book_id);
      const itemId = String(row.item_id);
      this.raw
        .query(
          `UPDATE chapters SET status = 'downloading', attempts = attempts + 1, updated_at = ?
           WHERE book_id = ? AND item_id = ? AND status = 'queued'`,
        )
        .run(now, bookId, itemId);
      const updated = this.raw
        .query("SELECT * FROM chapters WHERE book_id = ? AND item_id = ?")
        .get(bookId, itemId) as Row;
      const bookRow = this.raw.query("SELECT * FROM books WHERE book_id = ?").get(bookId) as Row;
      return { chapter: asChapter(updated, false), book: asBook(bookRow) };
    });
  }

  /**
   * Claim up to `limit` ready chapters from the book with the oldest queued
   * work. Batching lets the app gateway fetch many chapters per request.
   */
  claimNextBatch(
    limit: number,
    now: number,
  ): { book: BookRecord; chapters: ChapterWithoutContent[] } | null {
    return this.tx(() => {
      const bookRow = this.raw
        .query(
          `SELECT b.* FROM books b
           WHERE b.paused = 0 AND EXISTS (
             SELECT 1 FROM chapters c
             WHERE c.book_id = b.book_id AND c.status = 'queued' AND c.not_before <= ?
           )
           ORDER BY (
             SELECT MIN(COALESCE(c.queued_at, 0)) FROM chapters c
             WHERE c.book_id = b.book_id AND c.status = 'queued' AND c.not_before <= ?
           ) ASC, b.added_at ASC
           LIMIT 1`,
        )
        .get(now, now) as Row | undefined;
      if (!bookRow) return null;
      const bookId = String(bookRow.book_id);
      const rows = this.raw
        .query(
          `SELECT * FROM chapters
           WHERE book_id = ? AND status = 'queued' AND not_before <= ?
           ORDER BY position ASC, item_id ASC
           LIMIT ?`,
        )
        .all(bookId, now, Math.max(1, Math.min(200, Math.floor(limit)))) as Row[];
      if (rows.length === 0) return null;
      const update = this.raw.query(
        `UPDATE chapters SET status = 'downloading', attempts = attempts + 1, updated_at = ?
         WHERE book_id = ? AND item_id = ? AND status = 'queued'`,
      );
      const select = this.raw.query(
        "SELECT * FROM chapters WHERE book_id = ? AND item_id = ?",
      );
      const chapters: ChapterWithoutContent[] = [];
      for (const row of rows) {
        const itemId = String(row.item_id);
        update.run(now, bookId, itemId);
        const updated = select.get(bookId, itemId) as Row;
        chapters.push(asChapter(updated, false));
      }
      return { book: asBook(bookRow), chapters };
    });
  }

  /**
   * Earliest moment at which a queued chapter could be claimed. Returns null
   * when nothing is queued for an unpaused book.
   */
  nextQueueWakeup(): { count: number; earliest: number } | null {
    const row = this.raw
      .query(
        `SELECT COUNT(*) AS n, MIN(CASE WHEN c.not_before > 0 THEN c.not_before ELSE 0 END) AS earliest
         FROM chapters c JOIN books b ON b.book_id = c.book_id
         WHERE c.status = 'queued' AND b.paused = 0`,
      )
      .get() as { n: number; earliest: number | null } | undefined;
    if (!row || Number(row.n) === 0) return null;
    return { count: Number(row.n), earliest: Number(row.earliest ?? 0) };
  }

  finishChapterSuccess(
    bookId: string,
    itemId: string,
    data: { content: Uint8Array; wordCount: number; now: number },
  ): boolean {
    const result = this.raw
      .query(
        `UPDATE chapters
         SET status = 'done', content = ?, word_count = ?, error_code = NULL,
             last_error = NULL, not_before = 0, fetched_at = ?, updated_at = ?
         WHERE book_id = ? AND item_id = ? AND status = 'downloading'`,
      )
      .run(data.content, data.wordCount, data.now, data.now, bookId, itemId);
    return result.changes > 0;
  }

  finishChapterFailure(bookId: string, itemId: string, options: FinishFailureOptions): void {
    const row = this.raw
      .query("SELECT attempts FROM chapters WHERE book_id = ? AND item_id = ?")
      .get(bookId, itemId) as { attempts?: number } | undefined;
    if (!row) return;
    const attempts = Number(row.attempts ?? 1);
    const exhausted = !options.retryable || attempts >= options.maxAttempts;
    if (exhausted) {
      this.raw
        .query(
          `UPDATE chapters
           SET status = 'failed', not_before = 0, error_code = ?, last_error = ?, updated_at = ?
           WHERE book_id = ? AND item_id = ?`,
        )
        .run(options.errorCode, options.message, options.now, bookId, itemId);
      return;
    }
    const delays = options.retryDelaysMs;
    const delay = delays[Math.min(Math.max(attempts - 1, 0), delays.length - 1)] ?? 60_000;
    this.raw
      .query(
        `UPDATE chapters
         SET status = 'queued', not_before = ?, queued_at = COALESCE(queued_at, ?),
             error_code = ?, last_error = ?, updated_at = ?
         WHERE book_id = ? AND item_id = ?`,
      )
      .run(options.now + delay, options.now, options.errorCode, options.message, options.now, bookId, itemId);
  }

  markChapterLocked(bookId: string, itemId: string, message: string, now: number): void {
    this.raw
      .query(
        `UPDATE chapters
         SET status = 'locked', queued_at = NULL, not_before = 0,
             error_code = 'chapter_locked', last_error = ?, updated_at = ?
         WHERE book_id = ? AND item_id = ?`,
      )
      .run(message, now, bookId, itemId);
  }

  /** Return an interrupted download to the queue without consuming an attempt. */
  releaseDownloading(bookId: string, itemId: string, now: number): void {
    this.raw
      .query(
        `UPDATE chapters
         SET status = 'queued', attempts = MAX(attempts - 1, 0), not_before = 0,
             queued_at = COALESCE(queued_at, ?), updated_at = ?
         WHERE book_id = ? AND item_id = ? AND status = 'downloading'`,
      )
      .run(now, now, bookId, itemId);
  }

  resetDownloadingOnStartup(now: number): number {
    const result = this.raw
      .query(
        `UPDATE chapters
         SET status = 'queued', attempts = MAX(attempts - 1, 0), not_before = 0,
             queued_at = COALESCE(queued_at, ?), updated_at = ?
         WHERE status = 'downloading'`,
      )
      .run(now, now);
    return Number(result.changes);
  }

  // ---------------------------------------------------------------------------
  // Upstream runtime state

  getUpstreamState(): UpstreamState {
    return this.getRuntimeState<UpstreamState>("upstream", {
      state: "ready",
      cooldownUntil: null,
      message: null,
      streak: 0,
      updatedAt: 0,
    });
  }

  setUpstreamState(state: UpstreamState): void {
    this.setRuntimeState("upstream", state);
  }
}

export function statExists(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

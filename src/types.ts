export type ChapterStatus =
  | "pending"
  | "queued"
  | "downloading"
  | "done"
  | "failed"
  | "locked";

export const CHAPTER_STATUSES: ChapterStatus[] = [
  "pending",
  "queued",
  "downloading",
  "done",
  "failed",
  "locked",
];

export type SerialStatus = "ongoing" | "completed" | "unknown";

export interface BookMetadata {
  bookId: string;
  title: string;
  author: string;
  coverUrl: string | null;
  description: string;
  serialStatus: SerialStatus;
  wordCount: number;
  latestChapterTitle: string | null;
}

export interface DirectoryEntry {
  itemId: string;
  title: string;
  volume: string;
  index: number;
  isLocked: boolean;
}

export interface BookRecord {
  bookId: string;
  title: string;
  author: string;
  coverUrl: string | null;
  description: string;
  serialStatus: SerialStatus;
  wordCount: number;
  chapterCount: number;
  sourceInput: string;
  autoUpdate: boolean;
  paused: boolean;
  addedAt: number;
  updatedAt: number;
  lastCheckedAt: number | null;
  lastCheckError: string | null;
  nextCheckAt: number | null;
  latestChapterTitle: string | null;
  /** Fanqie app stats; null until the first successful app detail fetch. */
  score: number | null;
  readCount: number | null;
  category: string;
  tags: string[];
  statsUpdatedAt: number | null;
}

/** Book stats from the Fanqie app (score, readers, category, tags, status). */
export interface BookStats {
  score: number | null;
  readCount: number;
  category: string;
  tags: string[];
  serialStatus: SerialStatus;
}

export interface ChapterRecord {
  bookId: string;
  itemId: string;
  position: number;
  volume: string;
  title: string;
  wordCount: number | null;
  isLocked: boolean;
  status: ChapterStatus;
  attempts: number;
  notBefore: number;
  errorCode: string | null;
  lastError: string | null;
  content: Uint8Array | null;
  queuedAt: number | null;
  fetchedAt: number | null;
  updatedAt: number;
}

export type ChapterWithoutContent = Omit<ChapterRecord, "content">;

export type ChapterCounts = Record<ChapterStatus, number> & { total: number };

export interface UpstreamState {
  state: "ready" | "cooldown";
  cooldownUntil: number | null;
  message: string | null;
  streak: number;
  updatedAt: number;
}

export interface ReaderChapter {
  title: string;
  paragraphs: string[];
  wordCount: number;
  fontKey: string | null;
}

export const EMPTY_COUNTS = (): ChapterCounts => ({
  pending: 0,
  queued: 0,
  downloading: 0,
  done: 0,
  failed: 0,
  locked: 0,
  total: 0,
});

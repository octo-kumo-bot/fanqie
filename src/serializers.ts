import type {
  BookRecord,
  ChapterCounts,
  ChapterWithoutContent,
  ChapterStatus,
  UpstreamState,
} from "./types";

export interface ApiBook {
  id: string;
  title: string;
  author: string;
  coverUrl: string | null;
  description: string;
  serialStatus: string;
  wordCount: number;
  chapterCount: number;
  autoUpdate: boolean;
  paused: boolean;
  latestChapterTitle: string | null;
  score: number | null;
  readCount: number | null;
  category: string;
  tags: string[];
  lastCheckedAt: number | null;
  lastCheckError: string | null;
  addedAt: number;
  updatedAt: number;
  counts: ChapterCounts;
}

export interface ApiChapter {
  id: string;
  order: number;
  volume: string;
  title: string;
  status: ChapterStatus;
  isLocked: boolean;
  wordCount: number | null;
  error: { code: string; message: string } | null;
  attempts: number;
  downloadedAt: number | null;
}

export interface ApiUpstream {
  state: "ready" | "cooldown";
  cooldownUntil: number | null;
  message: string | null;
}

export function toApiBook(book: BookRecord, counts: ChapterCounts): ApiBook {
  return {
    id: book.bookId,
    title: book.title,
    author: book.author,
    coverUrl: book.coverUrl,
    description: book.description,
    serialStatus: book.serialStatus,
    wordCount: book.wordCount,
    chapterCount: book.chapterCount,
    autoUpdate: book.autoUpdate,
    paused: book.paused,
    latestChapterTitle: book.latestChapterTitle,
    score: book.score,
    readCount: book.readCount,
    category: book.category,
    tags: book.tags,
    lastCheckedAt: book.lastCheckedAt,
    lastCheckError: book.lastCheckError,
    addedAt: book.addedAt,
    updatedAt: book.updatedAt,
    counts,
  };
}

export function toApiChapter(chapter: ChapterWithoutContent): ApiChapter {
  return {
    id: chapter.itemId,
    order: chapter.position,
    volume: chapter.volume,
    title: chapter.title,
    status: chapter.status,
    isLocked: chapter.isLocked,
    wordCount: chapter.wordCount,
    error:
      chapter.lastError || chapter.errorCode
        ? {
            code: chapter.errorCode ?? "error",
            message: chapter.lastError ?? "Chapter could not be downloaded",
          }
        : null,
    attempts: chapter.attempts,
    downloadedAt: chapter.fetchedAt,
  };
}

export function toApiUpstream(state: UpstreamState, now: number): ApiUpstream {
  if (state.state === "cooldown" && state.cooldownUntil && state.cooldownUntil > now) {
    return {
      state: "cooldown",
      cooldownUntil: state.cooldownUntil,
      message: state.message,
    };
  }
  return { state: "ready", cooldownUntil: null, message: null };
}

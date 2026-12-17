import type { BookRecord, ChapterWithoutContent } from "../types";
import { decodeChapterContent } from "./encoding";

export interface ExportChapter {
  chapter: ChapterWithoutContent;
  content: Uint8Array | null;
}

export function buildTxt(book: BookRecord, chapters: ExportChapter[]): Uint8Array {
  const parts: string[] = [];
  parts.push(book.title);
  if (book.author) parts.push(`作者：${book.author}`);
  if (book.description.trim()) parts.push(`简介：\n${book.description.trim()}`);
  parts.push("=".repeat(32));

  let count = 0;
  for (const item of chapters) {
    if (item.chapter.status !== "done") continue;
    const decoded = decodeChapterContent(item.content);
    if (!decoded) continue;
    count += 1;
    parts.push(decoded.title || item.chapter.title);
    parts.push(decoded.paragraphs.join("\n"));
  }
  if (count === 0) return new Uint8Array();
  const text = `${parts.join("\n\n")}\n`;
  return new TextEncoder().encode(text);
}

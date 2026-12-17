import { gunzipSync, gzipSync } from "node:zlib";

export interface StoredChapterContent {
  title: string;
  paragraphs: string[];
  /** Fanqie paragraph indices (`<p idx="N">`) aligned with `paragraphs`. */
  paragraphIndices?: number[];
  /** Author's note ("作者有话说"), normalized to plain text. */
  authorNote?: string | null;
}

export function encodeChapterContent(content: StoredChapterContent): Uint8Array {
  return new Uint8Array(gzipSync(Buffer.from(JSON.stringify(content), "utf8")));
}

export function decodeChapterContent(blob: Uint8Array | null): StoredChapterContent | null {
  if (!blob || blob.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(gunzipSync(Buffer.from(blob)).toString("utf8"));
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      typeof (parsed as StoredChapterContent).title !== "string" ||
      !Array.isArray((parsed as StoredChapterContent).paragraphs) ||
      !(parsed as StoredChapterContent).paragraphs.every((p) => typeof p === "string")
    ) {
      return null;
    }
    return {
      title: (parsed as StoredChapterContent).title,
      paragraphs: (parsed as StoredChapterContent).paragraphs,
      paragraphIndices: Array.isArray((parsed as StoredChapterContent).paragraphIndices)
        ? (parsed as StoredChapterContent).paragraphIndices
        : undefined,
      authorNote:
        typeof (parsed as StoredChapterContent).authorNote === "string"
          ? (parsed as StoredChapterContent).authorNote
          : null,
    };
  } catch {
    return null;
  }
}

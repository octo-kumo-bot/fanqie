import { htmlFragmentToText } from "../../util";

function stripNonContent(html: string): string {
  return html
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "");
}

function contentRoot(html: string): string {
  const article = /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(html);
  if (article?.[1]) return article[1];
  const body = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(html);
  if (body?.[1]) return body[1];
  return html;
}

/**
 * Extract readable paragraphs from the plaintext XHTML returned by the app
 * gateway. Chapter headings are rendered in <h1> and excluded; body text lives
 * in <p> elements (often wrapped in <blk> inline elements).
 */
export interface ParsedAppXhtml {
  paragraphs: string[];
  /** Original Fanqie paragraph indices (the `idx` attribute), used for line comments. */
  paragraphIndices: number[];
}

export function parseAppXhtmlContent(xhtml: string): ParsedAppXhtml {
  const cleaned = stripNonContent(xhtml);
  const root = contentRoot(cleaned);
  const paragraphs: string[] = [];
  const paragraphIndices: number[] = [];
  const pRe = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
  let match: RegExpExecArray | null;
  let sequence = 0;
  while ((match = pRe.exec(root)) !== null) {
    const attrs = match[1] ?? "";
    const idxMatch = /\bidx\s*=\s*["']?(\d+)["']?/i.exec(attrs);
    const explicitIndex = idxMatch ? Number(idxMatch[1]) : null;
    const index =
      explicitIndex !== null && Number.isFinite(explicitIndex) && explicitIndex >= 0
        ? explicitIndex
        : sequence;
    sequence += 1;
    const text = htmlFragmentToText(match[2] ?? "");
    if (text) {
      paragraphs.push(text);
      paragraphIndices.push(index);
    }
  }
  if (paragraphs.length > 0) return { paragraphs, paragraphIndices };

  // Defensive fallback for markup variants that omit <p> wrappers. Headings
  // are removed so the chapter title is not duplicated into the body.
  const withoutHeadings = root.replace(/<h[1-6]\b[^>]*>[\s\S]*?<\/h[1-6]>/gi, "");
  const fallback = htmlFragmentToText(withoutHeadings);
  if (!fallback) return { paragraphs: [], paragraphIndices: [] };
  const lines = fallback
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return {
    paragraphs: lines.length > 0 ? lines : [fallback],
    paragraphIndices: (lines.length > 0 ? lines : [fallback]).map((_, i) => i),
  };
}

export function parseAppXhtmlParagraphs(xhtml: string): string[] {
  return parseAppXhtmlContent(xhtml).paragraphs;
}

/**
 * Author notes ("作者有话说") arrive as HTML or plain text. Normalize them to
 * plain text paragraphs while keeping line breaks.
 */
export function normalizeAuthorNote(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let text = raw.trim();
  if (!text) return null;
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed === "string") return normalizeAuthorNote(parsed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        for (const key of ["text", "content", "author_speak", "speak"]) {
          if (typeof record[key] === "string") {
            return normalizeAuthorNote(record[key] as string);
          }
        }
      }
    } catch {
      // not JSON; treat as ordinary text/HTML
    }
  }
  const plain = htmlFragmentToText(text).trim();
  return plain || null;
}

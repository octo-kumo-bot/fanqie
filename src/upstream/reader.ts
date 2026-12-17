import { decodeHtmlEntities, hasPua, htmlFragmentToText, singleLine, stripHtmlTags } from "../util";
import type { ReaderChapter } from "../types";
import { fontKeyFromUrl, type PuaDecoder } from "./pua";

const FONT_FACE_RE = /@font-face\s*\{([^}]*)\}/gi;
const FONT_URL_RE = /src\s*:\s*url\(\s*["']?([^"')]+)["']?\s*\)/i;
const READER_CONTENT_CLASS_RE =
  /<div\b[^>]*\bclass\s*=\s*["'][^"']*\bmuye-reader-content\b[^"']*["'][^>]*>/i;
const READER_TITLE_RE =
  /<h1\b[^>]*\bclass\s*=\s*["'][^"']*\bmuye-reader-title\b[^"']*["'][^>]*>([\s\S]*?)<\/h1>/i;
const HTML_TITLE_RE = /<title\b[^>]*>([\s\S]*?)<\/title>/i;

function normalizeHtmlForCss(html: string): string {
  return html.replace(/\\u002[fF]/g, "/").replace(/&amp;/g, "&");
}

export function extractFontUrl(html: string): string | null {
  const normalized = normalizeHtmlForCss(html);
  const urls: string[] = [];
  FONT_FACE_RE.lastIndex = 0;
  let block: RegExpExecArray | null;
  while ((block = FONT_FACE_RE.exec(normalized)) !== null) {
    const match = FONT_URL_RE.exec(block[1] ?? "");
    if (match?.[1]) urls.push(match[1].trim());
  }
  // Prefer the regular face over explicit weight variants.
  const regular = urls.find((url) => !/-\d+\.(?:woff2?|otf|ttf)(?:\?|$)/i.test(url));
  return regular ?? urls[0] ?? null;
}

export function extractReaderTitle(html: string): string | null {
  const match = READER_TITLE_RE.exec(html);
  if (!match) return null;
  const title = singleLine(stripHtmlTags(match[1] ?? ""));
  return title || null;
}

export function pageTitle(html: string): string {
  const match = HTML_TITLE_RE.exec(html);
  return match ? singleLine(decodeHtmlEntities(stripHtmlTags(match[1] ?? ""))) : "";
}

/** Find the inner HTML of the reader content div by balancing nested <div> tags. */
export function extractReaderContentHtml(html: string): string | null {
  const marker = READER_CONTENT_CLASS_RE.exec(html);
  if (!marker) return null;
  const start = marker.index + marker[0].length;
  const tagRe = /<\/?div\b[^>]*>/gi;
  tagRe.lastIndex = start;
  let depth = 1;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(html)) !== null) {
    if (match[0].startsWith("</")) depth -= 1;
    else depth += 1;
    if (depth === 0) return html.slice(start, match.index);
  }
  return null;
}

export function extractParagraphsFromContentHtml(contentHtml: string): string[] {
  const paragraphs: string[] = [];
  const pRe = /<p\b[^>]*>([\s\S]*?)<\/p>/gi;
  let match: RegExpExecArray | null;
  while ((match = pRe.exec(contentHtml)) !== null) {
    const text = htmlFragmentToText(match[1] ?? "");
    if (text) paragraphs.push(text);
  }
  if (paragraphs.length > 0) return paragraphs;
  const whole = htmlFragmentToText(contentHtml);
  return whole ? [whole] : [];
}

export function looksLockedHtml(html: string): boolean {
  const normalized = normalizeHtmlForCss(html);
  if (/\bpay-page\b|muye-to-fanqie|paywall-page/i.test(normalized)) return true;
  const title = pageTitle(normalized);
  if (/登录|付费|购买/.test(title)) return true;
  // These phrases only matter when the reader container is absent; callers only
  // use this helper in that case.
  return /本章为付费章节|付费章节[，,]?\s*请|购买本章|登录后阅读|请先登录后阅读|会员专享内容/.test(
    normalized,
  );
}

export function looksRiskControlledHtml(html: string): boolean {
  const title = pageTitle(html);
  if (/安全验证|验证码|访问验证|人机验证|验证中心|风险验证/.test(title)) return true;
  if (/<div[^>]+(?:id|class)\s*=\s*["'][^"']*(?:captcha|verify-container|secsdk-captcha)[^"']*["']/i.test(html)) {
    return true;
  }
  return false;
}

export function countWords(paragraphs: string[]): number {
  return paragraphs.join("").replace(/\s+/g, "").length;
}

export function chapterFromReaderHtml(
  html: string,
  decoder: PuaDecoder,
): ReaderChapter | null {
  const contentHtml = extractReaderContentHtml(html);
  if (contentHtml === null) return null;
  const rawParagraphs = extractParagraphsFromContentHtml(contentHtml);
  if (rawParagraphs.length === 0) return null;

  const fontUrl = extractFontUrl(html);
  const key = fontUrl ? fontKeyFromUrl(fontUrl) : null;

  const paragraphs: string[] = [];
  for (const raw of rawParagraphs) {
    const decoded = decoder.decode(raw, key);
    for (const line of decoded.split("\n")) {
      const cleaned = line.trim();
      if (cleaned) paragraphs.push(cleaned);
    }
  }
  if (paragraphs.length === 0) return null;

  const title =
    extractReaderTitle(html) ?? singleLine(pageTitle(html).replace(/在线免费阅读.*$/, "")) ?? "";
  return {
    title,
    paragraphs,
    wordCount: countWords(paragraphs),
    fontKey: key,
  };
}

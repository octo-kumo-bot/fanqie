import { useEffect, useState } from "preact/hooks";
import type { Book, Chapter } from "./api";

export type InputKind =
  | { kind: "book"; id: string }
  | { kind: "reader"; id: string }
  | { kind: "share" }
  | { kind: "unknown" }
  | { kind: "empty" };

/** Client-side hint only; the service is the source of truth. */
export function detectInput(raw: string): InputKind {
  const s = raw.trim();
  if (!s) return { kind: "empty" };
  const page = /fanqienovel\.com\/(?:page|api\/book\/info\?bookId=)\/?(\d{6,})/i.exec(s);
  if (page) return { kind: "book", id: page[1] };
  const reader = /fanqienovel\.com\/reader\/(\d{6,})/i.exec(s);
  if (reader) return { kind: "reader", id: reader[1] };
  if (/changdunovel\.com|changdu|fanqienovel\.com|番茄|常读/i.test(s)) {
    const id = /book_?id=(\d{6,})/i.exec(s);
    if (id) return { kind: "book", id: id[1] };
    return { kind: "share" };
  }
  if (/^\d{6,25}$/.test(s)) return { kind: "book", id: s };
  const any = /(?:^|\D)(\d{15,25})(?:\D|$)/.exec(s);
  if (any) return { kind: "book", id: any[1] };
  return { kind: "unknown" };
}

/** Does pasted text look like something worth opening the add dialog for? */
export function looksLikeBookRef(raw: string): boolean {
  const d = detectInput(raw);
  return d.kind === "book" || d.kind === "reader" || d.kind === "share";
}

export function hash(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Palette for generated covers: muted, bookish, all readable with light text. */
const COVER_PALETTES: Array<[string, string, string]> = [
  ["#b8432f", "#7d2a1d", "#f4d9b0"],
  ["#2f5d50", "#1b3b33", "#e9dcb8"],
  ["#36557a", "#1f3550", "#f0e2c2"],
  ["#7a3f62", "#4f2340", "#f3d7c9"],
  ["#8a6a2c", "#5a4216", "#f6e7c1"],
  ["#4a4f6b", "#2b2f45", "#e8d8bd"],
  ["#5d7a3a", "#3a4f22", "#f1e6bf"],
  ["#9a4a2a", "#5e2b15", "#f5dfc0"],
];

export function coverPalette(id: string): [string, string, string] {
  return COVER_PALETTES[hash(id) % COVER_PALETTES.length];
}

export function percent(book: Book): number {
  const total = book.counts.total;
  if (total <= 0) return 0;
  return Math.min(100, (book.counts.done / total) * 100);
}

export type BookState =
  | "downloading"
  | "queued"
  | "paused"
  | "failed"
  | "checkError"
  | "complete"
  | "pending"
  | "empty";

/** One headline state per book for cards and filters. */
export function bookState(book: Book): BookState {
  const c = book.counts;
  if (c.total === 0) return book.lastCheckError ? "checkError" : "empty";
  if (book.paused && (c.queued > 0 || c.pending > 0 || c.failed > 0)) return "paused";
  if (c.downloading > 0) return "downloading";
  if (c.queued > 0) return "queued";
  if (c.failed > 0) return "failed";
  if (book.lastCheckError) return "checkError";
  if (c.pending > 0) return "pending";
  return "complete";
}

export function needsAttention(book: Book): boolean {
  return book.counts.failed > 0 || !!book.lastCheckError || book.counts.pending > 0;
}

export function missingCount(book: Book): number {
  const c = book.counts;
  return c.pending + c.failed + c.queued;
}

/** Chapters that "download missing" would actually (re)queue. */
export function queueableMissing(book: Book): number {
  const c = book.counts;
  return c.pending + c.failed;
}

export function nextReadable(chapters: Chapter[], fromOrder: number, dir: 1 | -1): Chapter | undefined {
  if (dir === 1) return chapters.find((c) => c.order > fromOrder && c.status === "done");
  for (let i = chapters.length - 1; i >= 0; i--) {
    if (chapters[i].order < fromOrder && chapters[i].status === "done") return chapters[i];
  }
  return undefined;
}

export function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

/** Live result of a CSS media query (read synchronously on first render, so layouts don't flash). */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => !!window.matchMedia?.(query).matches);
  useEffect(() => {
    const mq = window.matchMedia?.(query);
    if (!mq) return;
    const on = () => setMatches(mq.matches);
    on();
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, [query]);
  return matches;
}

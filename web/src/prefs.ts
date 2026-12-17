import { effect, signal } from "@preact/signals";

function load<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (raw == null) return fallback;
    const parsed = JSON.parse(raw);
    if (fallback && typeof fallback === "object" && !Array.isArray(fallback)) {
      return { ...fallback, ...parsed };
    }
    return parsed as T;
  } catch {
    return fallback;
  }
}

function save(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage full or disabled: preferences are best-effort */
  }
}

export type Theme = "system" | "light" | "dark";
const THEMES: Theme[] = ["system", "light", "dark"];
export const theme = signal<Theme>(oneOf(load<Theme>("fq.theme", "system"), THEMES, "system"));

/** Palette used whenever the app is dark (chosen "dark", or "system" on a dark OS). */
export type DarkPalette = "ink" | "midnight" | "pine" | "dusk" | "graphite";
export const DARK_PALETTES: DarkPalette[] = ["ink", "midnight", "pine", "dusk", "graphite"];
export const darkPalette = signal<DarkPalette>(oneOf(load<DarkPalette>("fq.darkPalette", "ink"), DARK_PALETTES, "ink"));

/** Browser chrome colour (meta theme-color) per resolved theme; matches --bg in app.css. */
const THEME_COLOR: Record<"light" | DarkPalette, string> = {
  light: "#f5efe4",
  ink: "#16120e",
  midnight: "#0e1320",
  pine: "#0d1411",
  dusk: "#150f19",
  graphite: "#0b0b0c",
};

function oneOf<T>(v: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(v as T) ? (v as T) : fallback;
}

const media = window.matchMedia?.("(prefers-color-scheme: dark)");
export const systemDark = signal<boolean>(!!media?.matches);
media?.addEventListener?.("change", (e) => (systemDark.value = e.matches));

/** Whether the app currently renders dark. */
export const isDark = (): boolean => theme.value === "dark" || (theme.value === "system" && systemDark.value);

effect(() => {
  save("fq.theme", theme.value);
  save("fq.darkPalette", darkPalette.value);
  const dark = isDark();
  const root = document.documentElement;
  root.dataset.theme = dark ? "dark" : "light";
  if (dark && darkPalette.value !== "ink") root.dataset.palette = darkPalette.value;
  else delete root.dataset.palette;
  const meta = document.querySelector('meta[name="theme-color"]');
  meta?.setAttribute("content", THEME_COLOR[dark ? darkPalette.value : "light"]);
});

/** Pick a dark palette; if the app is light right now, switch to dark so the choice is visible. */
export function chooseDarkPalette(p: DarkPalette): void {
  darkPalette.value = p;
  if (!isDark()) theme.value = "dark";
}

export type ReaderTheme = "auto" | "paper" | "sepia" | "green" | "night" | "midnight" | "pine" | "dusk" | "graphite";
export const LIGHT_READER_THEMES: ReaderTheme[] = ["auto", "paper", "sepia", "green"];
export const DARK_READER_THEMES: ReaderTheme[] = ["night", "midnight", "pine", "dusk", "graphite"];
export type ReaderFont = "serif" | "sans" | "kai";
export interface ReaderPrefs {
  fontSize: number;
  lineHeight: number;
  width: "narrow" | "medium" | "wide";
  font: ReaderFont;
  theme: ReaderTheme;
  indent: boolean;
  /** Show paragraph-comment (段评) markers; off means no comment-count requests. */
  comments: boolean;
}

export const readerPrefs = signal<ReaderPrefs>(
  load<ReaderPrefs>("fq.reader", {
    fontSize: 19,
    lineHeight: 1.9,
    width: "medium",
    font: "serif",
    theme: "auto",
    indent: true,
    comments: true,
  }),
);
if (![...LIGHT_READER_THEMES, ...DARK_READER_THEMES].includes(readerPrefs.value.theme)) {
  readerPrefs.value = { ...readerPrefs.value, theme: "auto" };
}
effect(() => save("fq.reader", readerPrefs.value));

export function updateReader(patch: Partial<ReaderPrefs>): void {
  readerPrefs.value = { ...readerPrefs.value, ...patch };
}

/** Last reading position per book. */
export interface ReadingSpot {
  chapterId: string;
  title: string;
  order: number;
  ratio: number;
  at: number;
}

export const reading = signal<Record<string, ReadingSpot>>(load("fq.reading", {}));

export function saveSpot(bookId: string, spot: ReadingSpot): void {
  reading.value = { ...reading.value, [bookId]: spot };
  save("fq.reading", reading.value);
}

export function forgetSpot(bookId: string): void {
  if (!(bookId in reading.value)) return;
  const next = { ...reading.value };
  delete next[bookId];
  reading.value = next;
  save("fq.reading", next);
}

export type SortKey = "recent" | "updated" | "title" | "progress";
export const shelfSort = signal<SortKey>(load<SortKey>("fq.sort", "recent"));
effect(() => save("fq.sort", shelfSort.value));

export const addDefaults = signal(load("fq.addDefaults", { autoUpdate: true, startDownload: true }));
effect(() => save("fq.addDefaults", addDefaults.value));

// ---------------------------------------------------------------- discovery

export interface DiscoverPrefs {
  rankGender: "male" | "female";
  rankType: "read" | "new";
  /** Last ranking category per gender. */
  rankCategory: { male: number; female: number };
  catGender: "male" | "female";
  recent: string[];
}
const DISCOVER_DEFAULTS: DiscoverPrefs = {
  rankGender: "male",
  rankType: "read",
  rankCategory: { male: 261, female: 1139 },
  catGender: "male",
  recent: [],
};
function sanitizeDiscover(p: DiscoverPrefs): DiscoverPrefs {
  return {
    rankGender: p.rankGender === "female" ? "female" : "male",
    rankType: p.rankType === "new" ? "new" : "read",
    rankCategory: {
      male: Number.isInteger(p.rankCategory?.male) ? p.rankCategory.male : 261,
      female: Number.isInteger(p.rankCategory?.female) ? p.rankCategory.female : 1139,
    },
    catGender: p.catGender === "female" ? "female" : "male",
    recent: Array.isArray(p.recent) ? p.recent.filter((x) => typeof x === "string" && x.trim()).slice(0, 10) : [],
  };
}
export const discoverPrefs = signal<DiscoverPrefs>(sanitizeDiscover(load("fq.discover", DISCOVER_DEFAULTS)));
effect(() => save("fq.discover", discoverPrefs.value));

export function rememberSearch(q: string): void {
  const text = q.trim();
  if (!text) return;
  const recent = [text, ...discoverPrefs.value.recent.filter((x) => x !== text)].slice(0, 10);
  discoverPrefs.value = { ...discoverPrefs.value, recent };
}

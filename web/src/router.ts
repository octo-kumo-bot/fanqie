import { computed, signal } from "@preact/signals";

export type Route =
  | { name: "library" }
  | { name: "book"; bookId: string }
  | { name: "reader"; bookId: string; chapterId: string }
  | { name: "discover" }
  | { name: "discoverSearch" }
  | { name: "discoverCategories" }
  | { name: "discoverCategory"; categoryId: number }
  | { name: "discoverBook"; bookId: string }
  | { name: "notfound" };

export const path = signal(location.pathname);
/** Current query string, including the leading "?" (or ""). */
export const search = signal(location.search);
/** true when the last navigation came from back/forward. */
export const fromHistory = signal(false);

const scrollMemory = new Map<string, number>();
const here = () => location.pathname + location.search;

export function parse(p: string): Route {
  const parts = p.split("/").filter(Boolean).map((s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  });
  if (parts.length === 0) return { name: "library" };
  if (parts[0] === "book" && parts.length === 2) return { name: "book", bookId: parts[1] };
  if (parts[0] === "book" && parts.length === 4 && parts[2] === "read") {
    return { name: "reader", bookId: parts[1], chapterId: parts[3] };
  }
  if (parts[0] === "discover") {
    if (parts.length === 1) return { name: "discover" };
    if (parts.length === 2 && parts[1] === "search") return { name: "discoverSearch" };
    if (parts.length === 2 && parts[1] === "categories") return { name: "discoverCategories" };
    if (parts.length === 3 && parts[1] === "categories" && /^\d{1,7}$/.test(parts[2])) {
      return { name: "discoverCategory", categoryId: Number(parts[2]) };
    }
    if (parts.length === 3 && parts[1] === "book" && /^\d{6,25}$/.test(parts[2])) {
      return { name: "discoverBook", bookId: parts[2] };
    }
  }
  return { name: "notfound" };
}

export const route = computed(() => parse(path.value));
export const query = computed(() => new URLSearchParams(search.value));

/** Position of the current entry among this app's history entries (0 = landed here). */
function historyIndex(): number {
  const idx = (history.state as { idx?: unknown } | null)?.idx;
  return typeof idx === "number" ? idx : 0;
}

/** True when the previous history entry belongs to this app, so Back stays in-app. */
export function canGoBack(): boolean {
  return historyIndex() > 0;
}

export function navigate(to: string, opts: { replace?: boolean; keepScroll?: boolean } = {}): void {
  if (to === here()) return;
  scrollMemory.set(here(), window.scrollY);
  const idx = historyIndex();
  if (opts.replace) history.replaceState({ idx }, "", to);
  else history.pushState({ idx: idx + 1 }, "", to);
  fromHistory.value = false;
  path.value = location.pathname;
  search.value = location.search;
  if (!opts.keepScroll) window.scrollTo(0, 0);
}

if ("scrollRestoration" in history) history.scrollRestoration = "manual";

let lastUrl = here();
window.addEventListener("popstate", () => {
  scrollMemory.set(lastUrl, window.scrollY);
  fromHistory.value = true;
  path.value = location.pathname;
  search.value = location.search;
});
// Track the URL that scroll positions belong to (popstate fires after the URL changed).
path.subscribe(() => (lastUrl = here()));
search.subscribe(() => (lastUrl = here()));

/** Called by views after they render enough content to restore scroll. */
export function restoreScroll(): void {
  if (!fromHistory.value) return;
  const y = scrollMemory.get(here());
  if (y != null) requestAnimationFrame(() => window.scrollTo(0, y));
}

export function rememberScroll(): void {
  scrollMemory.set(here(), window.scrollY);
}

export const bookPath = (id: string) => `/book/${encodeURIComponent(id)}`;
export const readerPath = (bookId: string, chapterId: string) =>
  `/book/${encodeURIComponent(bookId)}/read/${encodeURIComponent(chapterId)}`;
export const discoverBookPath = (id: string) => `/discover/book/${encodeURIComponent(id)}`;
export const searchPath = (q: string) => `/discover/search?${new URLSearchParams({ q })}`;
export const categoryPath = (id: number, gender: "male" | "female" | null | undefined) =>
  `/discover/categories/${id}${gender === "female" ? "?g=female" : ""}`;

/** Click handler for <a> elements so they route in-app but keep real hrefs. */
export function onLinkClick(e: MouseEvent): void {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const a = (e.currentTarget as HTMLElement).closest("a");
  if (!a || a.target === "_blank" || a.hasAttribute("download")) return;
  const href = a.getAttribute("href");
  if (!href || !href.startsWith("/")) return;
  e.preventDefault();
  navigate(href);
}

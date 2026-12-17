import { batch, computed, signal } from "@preact/signals";
import { api, ApiError, normalizeBook, normalizeChapter, type Book, type Chapter, type Upstream, type WireBook, type WireChapter } from "./api";

// ---------------------------------------------------------------- state

export const books = signal<Record<string, Book>>({});
export const booksLoaded = signal(false);
export const booksError = signal<ApiError | null>(null);

export interface Detail {
  chapters: Chapter[];
  loadedAt: number;
}
export const details = signal<Record<string, Detail>>({});
export const detailErrors = signal<Record<string, ApiError>>({});

export const upstream = signal<Upstream>({ state: "ready", cooldownUntil: null, message: null });
export type Conn = "connecting" | "live" | "offline";
export const conn = signal<Conn>("connecting");
export const serviceVersion = signal<string | null>(null);
/** serverNow - clientNow, so countdowns follow the service clock. */
export const clockSkew = signal(0);
/** Ticks every second while something on screen needs a live clock. */
export const now = signal(Date.now());

export interface Downloading {
  bookId: string;
  chapter: Chapter;
  since: number;
}
export const nowDownloading = signal<Downloading | null>(null);

export type ActivityKind =
  | "downloaded"
  | "failed"
  | "retrying"
  | "newChapters"
  | "added"
  | "removed"
  | "cooldown"
  | "ready";

export interface Activity {
  id: number;
  at: number;
  kind: ActivityKind;
  bookId?: string;
  bookTitle?: string;
  chapterId?: string;
  chapterTitle?: string;
  count: number;
  detail?: string;
}
export const activity = signal<Activity[]>([]);
export const unseenActivity = signal(0);
export const activityOpen = signal(false);

// ---------------------------------------------------------------- derived

export const bookList = computed(() => Object.values(books.value));

export const queueTotals = computed(() => {
  let queued = 0;
  let downloading = 0;
  let held = 0;
  for (const b of bookList.value) {
    if (b.paused) held += b.counts.queued;
    else queued += b.counts.queued;
    downloading += b.counts.downloading;
  }
  return { queued, downloading, held, active: queued + downloading };
});

export const cooldownLeft = computed(() => {
  const u = upstream.value;
  if (u.state !== "cooldown") return 0;
  if (!u.cooldownUntil) return 1; // cooldown without a deadline: still "on"
  return Math.max(0, u.cooldownUntil - (now.value + clockSkew.value));
});

// ---------------------------------------------------------------- clock

let clockUsers = 0;
let clockTimer: number | undefined;
export function startClock(): () => void {
  clockUsers++;
  if (clockTimer === undefined) {
    clockTimer = window.setInterval(() => (now.value = Date.now()), 1000);
  }
  return () => {
    clockUsers--;
    if (clockUsers <= 0 && clockTimer !== undefined) {
      clearInterval(clockTimer);
      clockTimer = undefined;
      clockUsers = 0;
    }
  };
}

// ---------------------------------------------------------------- mutations of local state

let activitySeq = 1;
function pushActivity(item: Omit<Activity, "id" | "at" | "count"> & { count?: number }): void {
  const at = Date.now();
  const list = activity.value;
  const last = list[0];
  // Merge bursts (e.g. a run of downloads for one book) into a single entry.
  if (
    last &&
    last.kind === item.kind &&
    last.bookId === item.bookId &&
    (item.kind === "downloaded" || item.kind === "retrying") &&
    at - last.at < 5 * 60_000
  ) {
    const merged: Activity = {
      ...last,
      at,
      count: last.count + (item.count ?? 1),
      chapterId: item.chapterId,
      chapterTitle: item.chapterTitle,
      bookTitle: item.bookTitle ?? last.bookTitle,
      detail: item.detail ?? last.detail,
    };
    activity.value = [merged, ...list.slice(1)];
  } else {
    activity.value = [{ id: activitySeq++, at, count: 1, ...item }, ...list].slice(0, 150);
  }
  if (!activityOpen.value) unseenActivity.value++;
}

export function clearActivity(): void {
  activity.value = [];
  unseenActivity.value = 0;
}

export function putBook(book: Book): void {
  books.value = { ...books.value, [book.id]: book };
}

function dropBook(id: string): void {
  if (!(id in books.value) && !(id in details.value)) return;
  batch(() => {
    const next = { ...books.value };
    delete next[id];
    books.value = next;
    const d = { ...details.value };
    delete d[id];
    details.value = d;
    if (nowDownloading.value?.bookId === id) nowDownloading.value = null;
  });
}

function putChapter(bookId: string, chapter: Chapter): Chapter | undefined {
  const d = details.value[bookId];
  if (!d) return undefined;
  const idx = d.chapters.findIndex((c) => c.id === chapter.id);
  let prev: Chapter | undefined;
  let chapters: Chapter[];
  if (idx >= 0) {
    prev = d.chapters[idx];
    chapters = d.chapters.slice();
    chapters[idx] = chapter;
  } else {
    chapters = [...d.chapters, chapter].sort((a, b) => a.order - b.order);
    scheduleDetailRefresh(bookId);
  }
  details.value = { ...details.value, [bookId]: { ...d, chapters } };
  return prev;
}

// ---------------------------------------------------------------- loading

let booksInflight: Promise<void> | null = null;
export function loadBooks(): Promise<void> {
  if (booksInflight) return booksInflight;
  booksInflight = (async () => {
    try {
      const res = await api.books();
      const map: Record<string, Book> = {};
      for (const b of res.books) map[b.id] = b;
      batch(() => {
        books.value = map;
        booksLoaded.value = true;
        booksError.value = null;
      });
    } catch (err) {
      if (err instanceof ApiError) booksError.value = err;
    } finally {
      booksInflight = null;
    }
  })();
  return booksInflight;
}

const detailInflight = new Map<string, Promise<void>>();
export function loadDetail(bookId: string): Promise<void> {
  const existing = detailInflight.get(bookId);
  if (existing) return existing;
  const p = (async () => {
    try {
      const res = await api.book(bookId);
      batch(() => {
        putBook(res.book);
        details.value = { ...details.value, [bookId]: { chapters: res.chapters, loadedAt: Date.now() } };
        if (bookId in detailErrors.value) {
          const e = { ...detailErrors.value };
          delete e[bookId];
          detailErrors.value = e;
        }
      });
    } catch (err) {
      if (err instanceof ApiError) {
        detailErrors.value = { ...detailErrors.value, [bookId]: err };
        if (err.code === "not_found") dropBook(bookId);
      }
    } finally {
      detailInflight.delete(bookId);
    }
  })();
  detailInflight.set(bookId, p);
  return p;
}

const refreshTimers = new Map<string, number>();
function scheduleDetailRefresh(bookId: string, delay = 600): void {
  if (refreshTimers.has(bookId)) return;
  refreshTimers.set(
    bookId,
    window.setTimeout(() => {
      refreshTimers.delete(bookId);
      if (details.value[bookId]) void loadDetail(bookId);
    }, delay),
  );
}

/** Views call this so we only keep chapter lists for books on screen. */
const watched = new Map<string, number>();
export function watchDetail(bookId: string): () => void {
  watched.set(bookId, (watched.get(bookId) ?? 0) + 1);
  void loadDetail(bookId);
  return () => {
    const n = (watched.get(bookId) ?? 1) - 1;
    if (n <= 0) watched.delete(bookId);
    else watched.set(bookId, n);
  };
}

function refreshAll(): void {
  void loadBooks();
  for (const id of watched.keys()) void loadDetail(id);
}

// ---------------------------------------------------------------- SSE

let es: EventSource | null = null;
let backoff = 1000;
let reconnectTimer: number | undefined;
let offlineSince = 0;
let pollTimer: number | undefined;

function parse<T>(e: Event): T | null {
  try {
    return JSON.parse((e as MessageEvent).data) as T;
  } catch {
    return null;
  }
}

function setUpstream(next: Upstream, quiet = false): void {
  const prev = upstream.value;
  upstream.value = next;
  if (quiet) return;
  if (prev.state !== "cooldown" && next.state === "cooldown") {
    pushActivity({ kind: "cooldown", detail: next.message ?? undefined });
  } else if (prev.state === "cooldown" && next.state !== "cooldown") {
    pushActivity({ kind: "ready" });
  }
}

let upstreamSeen = false;

function onBookUpdated(book: Book): void {
  const prev = books.value[book.id];
  putBook(book);
  if (!booksLoaded.value) return;
  if (!prev) {
    pushActivity({ kind: "added", bookId: book.id, bookTitle: book.title });
  } else if (book.chapterCount > prev.chapterCount) {
    pushActivity({
      kind: "newChapters",
      bookId: book.id,
      bookTitle: book.title,
      count: book.chapterCount - prev.chapterCount,
      detail: book.latestChapterTitle ?? undefined,
    });
  }
  const d = details.value[book.id];
  if (d && d.chapters.length !== book.counts.total) scheduleDetailRefresh(book.id);
  const nd = nowDownloading.value;
  if (nd && nd.bookId === book.id && book.counts.downloading === 0) nowDownloading.value = null;
}

function onChapterUpdated(bookId: string, chapter: Chapter): void {
  const prev = putChapter(bookId, chapter);
  const book = books.value[bookId];
  const base = { bookId, bookTitle: book?.title, chapterId: chapter.id, chapterTitle: chapter.title };
  if (chapter.status === "downloading") {
    nowDownloading.value = { bookId, chapter, since: Date.now() };
    return;
  }
  const nd = nowDownloading.value;
  if (nd && nd.bookId === bookId && nd.chapter.id === chapter.id) nowDownloading.value = null;
  if (prev && prev.status === chapter.status && prev.attempts === chapter.attempts) return;
  switch (chapter.status) {
    case "done":
      if (!prev || prev.status !== "done" || prev.downloadedAt !== chapter.downloadedAt) {
        pushActivity({ kind: "downloaded", ...base });
      }
      break;
    case "failed":
      pushActivity({ kind: "failed", ...base, detail: chapter.error?.message });
      break;
    case "queued":
      if (chapter.error) pushActivity({ kind: "retrying", ...base, detail: chapter.error.message });
      break;
  }
}

export function connect(): void {
  clearTimeout(reconnectTimer);
  es?.close();
  conn.value = conn.value === "live" ? "offline" : conn.value;
  const source = new EventSource("/api/events");
  es = source;

  source.addEventListener("ready", (e) => {
    const data = parse<{ now: number }>(e);
    if (data?.now) clockSkew.value = data.now - Date.now();
    backoff = 1000;
    offlineSince = 0;
    conn.value = "live";
    stopPolling();
    // Events are not replayed: resync everything we display.
    refreshAll();
  });
  source.addEventListener("upstream.updated", (e) => {
    const data = parse<{ upstream: Upstream }>(e);
    if (data?.upstream) {
      setUpstream(data.upstream, !upstreamSeen);
      upstreamSeen = true;
    }
  });
  source.addEventListener("book.updated", (e) => {
    const data = parse<{ book: WireBook }>(e);
    if (data?.book) onBookUpdated(normalizeBook(data.book));
  });
  source.addEventListener("book.removed", (e) => {
    const data = parse<{ bookId: string }>(e);
    if (!data?.bookId) return;
    const title = books.value[data.bookId]?.title;
    dropBook(data.bookId);
    if (title !== undefined) pushActivity({ kind: "removed", bookId: data.bookId, bookTitle: title });
  });
  source.addEventListener("chapter.updated", (e) => {
    const data = parse<{ bookId: string; chapter: WireChapter }>(e);
    if (data?.bookId && data.chapter) onChapterUpdated(data.bookId, normalizeChapter(data.chapter));
  });
  source.onerror = () => {
    if (es !== source) return;
    if (conn.value === "live") {
      conn.value = "offline";
      offlineSince = Date.now();
    } else if (!offlineSince) {
      offlineSince = Date.now();
      conn.value = "offline";
    }
    startPolling();
    if (source.readyState === EventSource.CLOSED) {
      // The browser gave up (e.g. non-200 while the service restarts): retry ourselves.
      reconnectTimer = window.setTimeout(connect, backoff);
      backoff = Math.min(backoff * 2, 30_000);
    }
  };
}

/** Fallback while the stream is down: gentle polling of what's on screen. */
function startPolling(): void {
  if (pollTimer !== undefined) return;
  pollTimer = window.setInterval(() => {
    if (conn.value === "live") return stopPolling();
    if (document.hidden) return;
    void api
      .health()
      .then((h) => {
        serviceVersion.value = h.version;
        clockSkew.value = h.now - Date.now();
        setUpstream(h.upstream);
        refreshAll();
        // Service is back but the stream isn't: force a fresh EventSource.
        if (es && es.readyState !== EventSource.OPEN) connect();
      })
      .catch(() => {
        /* still down */
      });
  }, 15_000);
}

function stopPolling(): void {
  if (pollTimer !== undefined) clearInterval(pollTimer);
  pollTimer = undefined;
}

export async function loadHealth(): Promise<void> {
  try {
    const h = await api.health();
    serviceVersion.value = h.version;
    clockSkew.value = h.now - Date.now();
    setUpstream(h.upstream, !upstreamSeen);
    upstreamSeen = true;
  } catch {
    /* connection indicator covers this */
  }
}

export function setUpstreamState(u: Upstream): void {
  setUpstream(u);
}

export function removeBookLocally(id: string): void {
  dropBook(id);
}

export function start(): void {
  connect();
  void loadBooks();
  void loadHealth();
  // Coming back to a backgrounded tab: make sure the stream is alive.
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && es && es.readyState === EventSource.CLOSED) connect();
  });
  window.addEventListener("online", () => {
    if (!es || es.readyState !== EventSource.OPEN) connect();
  });
}

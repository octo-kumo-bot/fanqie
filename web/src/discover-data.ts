// Client-side cache for discovery data. The backend caches too; this layer
// makes back/forward navigation instant and keeps "load more" pages, so a
// list comes back exactly as it was left (and scroll can be restored).
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { ApiError, type DiscoverBook, type DiscoverList } from "./api";

const TTL_MS = 5 * 60_000;
const LIMIT = 60;

interface Entry {
  at: number;
  value: unknown;
}
const cache = new Map<string, Entry>();

function getCached<T>(key: string): T | undefined {
  const e = cache.get(key);
  if (!e) return undefined;
  if (Date.now() - e.at > TTL_MS) {
    cache.delete(key);
    return undefined;
  }
  return e.value as T;
}

function setCached(key: string, value: unknown): void {
  cache.delete(key);
  cache.set(key, { at: Date.now(), value });
  while (cache.size > LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function asApiError(err: unknown): ApiError {
  return err instanceof ApiError ? err : new ApiError(0, "generic", String((err as Error)?.message ?? err));
}

/** One remote value, cached by key. `key === null` disables loading. */
export function useRemote<T>(key: string | null, load: (signal: AbortSignal) => Promise<T>) {
  const [state, setState] = useState<{ key: string | null; data?: T; error?: ApiError }>(() => ({
    key,
    data: key ? getCached<T>(key) : undefined,
  }));
  const [nonce, setNonce] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;
  const cur = state.key === key ? state : { key, data: key ? getCached<T>(key) : undefined };

  useEffect(() => {
    if (!key) return;
    if (getCached<T>(key) !== undefined) {
      setState({ key, data: getCached<T>(key) });
      return;
    }
    const ctrl = new AbortController();
    setState((s) => (s.key === key ? { key, data: s.data } : { key }));
    loadRef
      .current(ctrl.signal)
      .then((data) => {
        setCached(key, data);
        setState({ key, data });
      })
      .catch((err) => {
        if ((err as Error)?.name === "AbortError") return;
        setState({ key, error: asApiError(err) });
      });
    return () => ctrl.abort();
  }, [key, nonce]);

  const reload = useCallback(() => {
    if (key) cache.delete(key);
    setNonce((n) => n + 1);
  }, [key]);

  return { data: cur.data, error: cur.error, loading: !!key && cur.data === undefined && !cur.error, reload };
}

interface PagedState<M> {
  meta: M;
  items: DiscoverBook[];
  nextOffset: number | null;
}

/**
 * A list that grows with "load more". The first page's response (minus items)
 * is kept as `meta` (filters, totals…).
 */
export function usePagedList<M extends DiscoverList>(
  key: string | null,
  loadPage: (offset: number, signal: AbortSignal) => Promise<M>,
) {
  const first = useRemote<PagedState<M>>(key, async (signal) => {
    const page = await loadPage(0, signal);
    return { meta: page, items: page.items, nextOffset: page.nextOffset };
  });
  const [more, setMore] = useState<{ key: string | null; busy: boolean; error?: ApiError }>({ key, busy: false });
  const [, force] = useState(0);
  const pageRef = useRef(loadPage);
  pageRef.current = loadPage;
  const moreState = more.key === key ? more : { key, busy: false };

  const loadMore = useCallback(async () => {
    if (!key) return;
    const state = getCached<PagedState<M>>(key) ?? first.data;
    if (!state || state.nextOffset === null || moreState.busy) return;
    setMore({ key, busy: true });
    try {
      const page = await pageRef.current(state.nextOffset, new AbortController().signal);
      const seen = new Set(state.items.map((b) => b.id));
      const next: PagedState<M> = {
        meta: state.meta,
        items: [...state.items, ...page.items.filter((b) => !seen.has(b.id))],
        // Stop if a page adds nothing new, so a looping cursor can't spin forever.
        nextOffset: page.items.some((b) => !seen.has(b.id)) ? page.nextOffset : null,
      };
      setCached(key, next);
      setMore({ key, busy: false });
      force((n) => n + 1);
    } catch (err) {
      setMore({ key, busy: false, error: asApiError(err) });
    }
  }, [key, first.data, moreState.busy]);

  const data = key ? getCached<PagedState<M>>(key) ?? first.data : undefined;
  return {
    meta: data?.meta,
    items: data?.items ?? [],
    nextOffset: data?.nextOffset ?? null,
    loading: first.loading,
    error: first.error,
    reload: first.reload,
    loadMore,
    loadingMore: moreState.busy,
    moreError: moreState.error,
  };
}

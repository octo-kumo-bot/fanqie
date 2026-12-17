// Read-only Fanqie comments: paragraph comments (段评), chapter comments (章评),
// replies (楼中楼) and the author's note. Everything here is fetched on demand;
// nothing is polled. Comment content is untrusted: it is rendered as text nodes
// only and images are limited to http(s) URLs (see api.ts normalizeComment).
import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { api, ApiError, type Comment, type CommentImage, type CommentPage, type CommentSort, type CommentSummary } from "../api";
import { errorText, fmtClock, fmtCompact, fmtDateTime, fmtNum, relTime, t } from "../i18n";
import { cooldownLeft, startClock, upstream } from "../store";
import { coverPalette, cx } from "../util";
import { IconAlert, IconComment, IconDown, IconNote, IconPin, IconQuote, IconRefresh, IconThumb, IconUp, IconX } from "./Icons";
import { Dialog, Spinner } from "./ui";

export type CommentTarget =
  | { kind: "para"; paraIndex: number; text: string; count: number }
  | { kind: "chapter"; count: number | null };

const isCooldownError = (err: unknown) =>
  err instanceof ApiError && (err.status === 503 || err.code === "upstream_captcha");
const isAbort = (err: unknown) => (err as Error)?.name === "AbortError";

function useCooling(): boolean {
  return upstream.value.state === "cooldown" && cooldownLeft.value > 0;
}

// ------------------------------------------------------------------ summary

// Client-side memo matching the service's ~5 min summary cache, so flipping
// between chapters doesn't re-request counts.
const SUMMARY_TTL = 5 * 60_000;
const summaryCache = new Map<string, { at: number; data: CommentSummary }>();

export type SummaryState =
  | { status: "off" | "loading" | "cooldown" }
  | { status: "ready"; data: CommentSummary }
  | { status: "error"; error: ApiError };

/**
 * Line-comment counts for one chapter. Requested once per chapter view, a beat
 * after the text renders (so quick chapter flipping doesn't fire requests), and
 * retried once automatically when an upstream cooldown ends.
 */
export function useCommentSummary(bookId: string, chapterId: string, enabled: boolean): SummaryState & { retry: () => void } {
  const key = `${bookId}:${chapterId}`;
  const cooling = useCooling();
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{ key: string; s: SummaryState }>({ key, s: { status: "loading" } });

  useEffect(() => {
    if (!enabled) return;
    const hit = summaryCache.get(key);
    if (hit && Date.now() - hit.at < SUMMARY_TTL) {
      setState({ key, s: { status: "ready", data: hit.data } });
      return;
    }
    if (cooling) {
      setState({ key, s: { status: "cooldown" } });
      return;
    }
    setState({ key, s: { status: "loading" } });
    const ac = new AbortController();
    const timer = window.setTimeout(() => {
      api.commentSummary(bookId, chapterId, ac.signal).then(
        (data) => {
          summaryCache.set(key, { at: Date.now(), data });
          if (summaryCache.size > 60) summaryCache.delete(summaryCache.keys().next().value!);
          setState({ key, s: { status: "ready", data } });
        },
        (err) => {
          if (isAbort(err)) return;
          setState({ key, s: isCooldownError(err) ? { status: "cooldown" } : { status: "error", error: err as ApiError } });
        },
      );
    }, 650);
    return () => {
      clearTimeout(timer);
      ac.abort();
    };
  }, [key, enabled, cooling, attempt]);

  const retry = () => setAttempt((n) => n + 1);
  if (!enabled) return { status: "off", retry };
  // A stale state from the previous chapter must never leak into this one.
  if (state.key !== key) return { status: "loading", retry };
  return { ...state.s, retry };
}

/** Lookup for a paragraph's count by Fanqie paragraph index. */
export function paraInfo(summary: SummaryState, paraIndex: number) {
  if (summary.status !== "ready") return null;
  const info = summary.data.paragraphs?.[String(paraIndex)];
  if (!info || (!(info.count > 0) && !info.authorCommented)) return null;
  return { count: Math.max(0, info.count | 0), authorCommented: !!info.authorCommented };
}

/** Id of the docked comments column (wide screens). */
export const DOCK_ID = "cmt-dock";

/**
 * ARIA for a control that opens comments: a modal dialog on narrow screens, the
 * docked side panel (a disclosure-like relationship) on wide ones.
 */
export function opensPanel(docked: boolean, expanded: boolean): Record<string, string | boolean> {
  return docked ? { "aria-controls": DOCK_ID, "aria-expanded": expanded } : { "aria-haspopup": "dialog" };
}

/** Small count bubble at the end of a paragraph. */
export function ParaMarker(props: { count: number; authorCommented: boolean; active: boolean; docked: boolean; onOpen: () => void }) {
  const label = t("cmtOnParagraph", { n: fmtNum(props.count) }) + (props.authorCommented ? ` · ${t("cmtAuthorHere")}` : "");
  return (
    <button
      type="button"
      class={cx("pmark", props.authorCommented && "is-author", props.active && "is-active")}
      aria-label={label}
      title={label}
      {...opensPanel(props.docked, props.active)}
      onClick={props.onOpen}
    >
      <IconComment size={12} />
      {props.count > 0 ? <span class="tabnum">{props.count > 999 ? "999+" : props.count}</span> : null}
      {props.authorCommented ? <span class="pmark-author" aria-hidden="true" /> : null}
    </button>
  );
}

// ------------------------------------------------------------------ chapter end: author note + chapter comments

export function AuthorNote(props: { text: string }) {
  return (
    <aside class="author-note" aria-labelledby="author-note-title">
      <h2 id="author-note-title" class="author-note-title">
        <IconNote size={16} /> {t("authorNote")}
      </h2>
      <p class="author-note-text">{props.text}</p>
    </aside>
  );
}

function summaryStatus(summary: SummaryState & { retry: () => void }): ComponentChildren {
  let status: ComponentChildren = null;
  if (summary.status === "loading") {
    status = (
      <>
        <Spinner size={12} /> {t("cmtSummaryLoading")}
      </>
    );
  } else if (summary.status === "ready") {
    status = summary.data.totalCount > 0 ? t("cmtSummaryTotal", { n: fmtNum(summary.data.totalCount) }) : t("cmtSummaryNone");
  } else if (summary.status === "cooldown") {
    status = t("cmtSummaryCooldown");
  } else if (summary.status === "error") {
    status = (
      <>
        {t("cmtSummaryFailed")}{" "}
        <button type="button" class="linklike" onClick={summary.retry}>
          {t("retry")}
        </button>
      </>
    );
  } else if (summary.status === "off") {
    status = t("cmtSummaryOff");
  }
  return status;
}

export function ChapterCommentsEntry(props: {
  summary: SummaryState & { retry: () => void };
  docked: boolean;
  expanded: boolean;
  onOpen: () => void;
}) {
  const { summary } = props;
  const count = summary.status === "ready" ? summary.data.chapterTitleCount : null;
  const status = summaryStatus(summary);
  return (
    <div class="chapter-cmt">
      <button type="button" class="btn" {...opensPanel(props.docked, props.expanded)} onClick={props.onOpen}>
        <IconComment size={16} />
        {count != null && count > 0 ? t("cmtChapterN", { n: fmtCompact(count) }) : t("cmtChapter")}
        {summary.status === "ready" && summary.data.chapterTitleAuthorCommented ? (
          <span class="cmt-tag cmt-tag-author">{t("cmtAuthorTag")}</span>
        ) : null}
      </button>
      <p class="chapter-cmt-status small" role="status">
        {status}
      </p>
    </div>
  );
}

// ------------------------------------------------------------------ panel

interface ListState {
  items: Comment[];
  total: number;
  cursor: string | null;
  hasMore: boolean;
  quote: string | null;
  status: "loading" | "ready" | "error" | "cooldown";
  error?: ApiError;
  more?: "loading" | "error" | "cooldown";
}

// Loaded pages per paragraph/sort for the open chapter, kept briefly so closing
// and reopening a paragraph doesn't re-request (matches the ~2 min service cache).
const PAGE_TTL = 2 * 60_000;
const pageCache = new Map<string, { at: number; list: ListState }>();

function targetKey(bookId: string, chapterId: string, target: CommentTarget, sort: CommentSort): string {
  return `${bookId}:${chapterId}:${target.kind === "para" ? `p${target.paraIndex}` : "ch"}:${sort}`;
}

/** Narrow screens: comments in a modal drawer (bottom sheet on phones). */
export function CommentsPanel(props: {
  open: boolean;
  onClose: () => void;
  bookId: string;
  chapterId: string;
  target: CommentTarget | null;
}) {
  const { target } = props;
  return (
    <Dialog open={props.open && !!target} onClose={props.onClose} labelledBy="cmt-title" class="drawer comments-drawer cmt-surface">
      {target ? (
        <CommentsBody
          key={`${props.chapterId}:${target.kind === "para" ? target.paraIndex : "ch"}`}
          bookId={props.bookId}
          chapterId={props.chapterId}
          target={target}
          onClose={props.onClose}
          docked={false}
        />
      ) : null}
    </Dialog>
  );
}

/**
 * Wide screens: comments docked in the page's right-hand column. The column is
 * always part of the reader layout (its width never depends on what is shown in
 * it), so opening, switching or closing comments never moves the chapter text.
 * With nothing selected it shows a quiet overview of the chapter's comments.
 */
export function CommentsDock(props: {
  bookId: string;
  chapterId: string;
  target: CommentTarget | null;
  onClose: () => void;
  onOpenChapter: () => void;
  summary: SummaryState & { retry: () => void };
  available: boolean;
}) {
  const { target } = props;
  return (
    <aside id={DOCK_ID} class="cmt-dock cmt-surface" aria-labelledby={target ? "cmt-title" : "cmt-dock-title"}>
      {target ? (
        <div class="cmt-dock-inner" key={`${props.chapterId}:${target.kind === "para" ? target.paraIndex : "ch"}`}>
          <CommentsBody bookId={props.bookId} chapterId={props.chapterId} target={target} onClose={props.onClose} docked />
        </div>
      ) : (
        <DockOverview summary={props.summary} available={props.available} onOpenChapter={props.onOpenChapter} />
      )}
    </aside>
  );
}

function DockOverview(props: { summary: SummaryState & { retry: () => void }; available: boolean; onOpenChapter: () => void }) {
  const { summary } = props;
  const count = summary.status === "ready" ? summary.data.chapterTitleCount : null;
  return (
    <div class="cmt-dock-inner cmt-dock-idle">
      <div class="drawer-head cmt-head">
        <div class="cmt-head-text">
          <h2 id="cmt-dock-title" tabIndex={-1}>
            <IconComment size={18} /> {t("cmtDockTitle")}
          </h2>
        </div>
      </div>
      <div class="cmt-scroll cmt-overview">
        {props.available ? (
          <>
            <section class="cmt-ov-card" aria-labelledby="cmt-ov-chapter">
              <h3 id="cmt-ov-chapter" class="cmt-ov-title">
                {t("cmtChapter")}
                {count != null && count > 0 ? <span class="cmt-head-count tabnum">{fmtNum(count)}</span> : null}
                {summary.status === "ready" && summary.data.chapterTitleAuthorCommented ? (
                  <span class="cmt-tag cmt-tag-author">{t("cmtAuthorTag")}</span>
                ) : null}
              </h3>
              <p class="cmt-ov-status" role="status">
                {summaryStatus(summary)}
              </p>
              <button type="button" class="btn btn-sm" aria-controls={DOCK_ID} aria-expanded={false} onClick={props.onOpenChapter}>
                <IconComment size={15} /> {t("cmtDockOpenChapter")}
              </button>
            </section>
            <div class="cmt-ov-tip">
              <span class="cmt-ov-bubble" aria-hidden="true">
                <IconComment size={12} />
                <span class="tabnum">12</span>
              </span>
              <p>{summary.status === "off" ? t("cmtSummaryOff") : t("cmtDockHint")}</p>
            </div>
            <p class="cmt-ov-keys">
              {t("cmtReadOnly")}
              <span class="cmt-ov-shortcuts"> · {t("cmtDockKeys")}</span>
            </p>
          </>
        ) : (
          <div class="cmt-state" role="status">
            <div class="cmt-state-icon">
              <IconComment size={22} />
            </div>
            <p>{t("cmtDockNotDone")}</p>
          </div>
        )}
      </div>
    </div>
  );
}

function CommentsBody(props: { bookId: string; chapterId: string; target: CommentTarget; onClose: () => void; docked: boolean }) {
  const { bookId, chapterId, target } = props;
  const [sort, setSort] = useState<CommentSort>("hot");
  const [lists, setLists] = useState<Partial<Record<CommentSort, ListState>>>(() => {
    const init: Partial<Record<CommentSort, ListState>> = {};
    for (const s of ["hot", "latest"] as const) {
      const hit = pageCache.get(targetKey(bookId, chapterId, target, s));
      if (hit && Date.now() - hit.at < PAGE_TTL) init[s] = hit.list;
    }
    return init;
  });
  const cooling = useCooling();
  const acs = useRef(new Set<AbortController>());
  const scrollRef = useRef<HTMLDivElement>(null);
  const headRef = useRef<HTMLHeadingElement>(null);
  const wasCooling = useRef(cooling);

  useEffect(() => () => acs.current.forEach((ac) => ac.abort()), []);
  // Docked panel isn't a dialog, so move focus to it ourselves (without scrolling the page).
  useEffect(() => {
    if (props.docked) headRef.current?.focus({ preventScroll: true });
  }, []);

  const update = (s: CommentSort, fn: (prev: ListState | undefined) => ListState) => {
    setLists((prev) => {
      const next = fn(prev[s]);
      if (next.status === "ready") {
        pageCache.set(targetKey(bookId, chapterId, target, s), { at: Date.now(), list: { ...next, more: undefined } });
        if (pageCache.size > 40) pageCache.delete(pageCache.keys().next().value!);
      }
      return { ...prev, [s]: next };
    });
  };

  const fetchPage = (s: CommentSort, cursor: string | null, signal: AbortSignal): Promise<CommentPage> =>
    target.kind === "para"
      ? api.paragraphComments(bookId, chapterId, target.paraIndex, s, cursor, signal)
      : api.chapterComments(bookId, chapterId, s, cursor, signal);

  const loadFirst = (s: CommentSort) => {
    const empty: ListState = { items: [], total: 0, cursor: null, hasMore: false, quote: null, status: "loading" };
    if (cooling) {
      update(s, () => ({ ...empty, status: "cooldown" }));
      return;
    }
    update(s, () => empty);
    const ac = new AbortController();
    acs.current.add(ac);
    fetchPage(s, null, ac.signal)
      .then(
        (page) =>
          update(s, () => ({
            items: page.items,
            total: page.total,
            cursor: page.cursor,
            hasMore: page.hasMore,
            quote: page.paraQuote ?? null,
            status: "ready",
          })),
        (err) => {
          if (isAbort(err)) return;
          update(s, () => ({ ...empty, status: isCooldownError(err) ? "cooldown" : "error", error: err as ApiError }));
        },
      )
      .finally(() => acs.current.delete(ac));
  };

  const loadMore = () => {
    const cur = lists[sort];
    if (!cur || !cur.cursor || cur.more === "loading") return;
    const s = sort;
    update(s, (prev) => ({ ...prev!, more: "loading" }));
    const ac = new AbortController();
    acs.current.add(ac);
    fetchPage(s, cur.cursor, ac.signal)
      .then(
        (page) =>
          update(s, (prev) => {
            const seen = new Set(prev!.items.map((c) => c.id));
            return {
              ...prev!,
              items: [...prev!.items, ...page.items.filter((c) => !seen.has(c.id))],
              total: page.total || prev!.total,
              cursor: page.cursor,
              hasMore: page.hasMore,
              quote: prev!.quote ?? page.paraQuote ?? null,
              more: undefined,
            };
          }),
        (err) => {
          if (isAbort(err)) return;
          update(s, (prev) => ({ ...prev!, more: isCooldownError(err) ? "cooldown" : "error" }));
        },
      )
      .finally(() => acs.current.delete(ac));
  };

  // First page for the current sort, on demand.
  useEffect(() => {
    if (!lists[sort]) loadFirst(sort);
  }, [sort]);

  // One automatic retry when a cooldown ends (no polling while it lasts).
  useEffect(() => {
    if (wasCooling.current && !cooling && lists[sort]?.status === "cooldown") loadFirst(sort);
    wasCooling.current = cooling;
  }, [cooling]);

  const list = lists[sort];
  const title = target.kind === "para" ? t("cmtParagraph") : t("cmtChapter");
  const total = list?.status === "ready" ? list.total : target.count;
  const quote = target.kind === "para" ? (list?.quote ?? target.text) : null;

  const pickSort = (s: CommentSort) => {
    if (s === sort) return;
    setSort(s);
    scrollRef.current?.scrollTo({ top: 0 });
  };

  return (
    <>
      <div class="drawer-head cmt-head">
        <div class="cmt-head-text">
          <h2 id="cmt-title" ref={headRef} tabIndex={props.docked ? -1 : undefined}>
            <IconComment size={18} /> {title}
            {total != null && total > 0 ? <span class="cmt-head-count tabnum">{fmtNum(total)}</span> : null}
          </h2>
          {props.docked ? null : <p class="cmt-readonly">{t("cmtReadOnly")}</p>}
        </div>
        <button type="button" class="icon-btn" aria-label={t("close")} onClick={props.onClose}>
          <IconX />
        </button>
      </div>
      <div class="cmt-toolbar">
        <div class="segmented" role="radiogroup" aria-label={t("cmtSortLabel")}>
          {(["hot", "latest"] as const).map((s) => (
            <button
              key={s}
              type="button"
              role="radio"
              aria-checked={sort === s}
              class={sort === s ? "is-on" : ""}
              onClick={() => pickSort(s)}
              onKeyDown={(e) => {
                if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                  e.preventDefault();
                  const nextSort = s === "hot" ? "latest" : "hot";
                  pickSort(nextSort);
                  ((e.currentTarget as HTMLElement).parentElement?.querySelector(`[data-sort="${nextSort}"]`) as HTMLElement | null)?.focus();
                }
              }}
              data-sort={s}
              tabIndex={sort === s ? 0 : -1}
            >
              {t(s === "hot" ? "cmtSortHot" : "cmtSortLatest")}
            </button>
          ))}
        </div>
        {props.docked ? <p class="cmt-readonly">{t("cmtReadOnly")}</p> : null}
      </div>
      <div class="cmt-scroll" ref={scrollRef}>
        {quote ? (
          <figure class="cmt-quote">
            <figcaption class="sr-only">{t("cmtQuote")}</figcaption>
            <IconQuote size={16} class="cmt-quote-mark" />
            <blockquote lang="zh-CN">{quote}</blockquote>
          </figure>
        ) : null}
        <CommentList
          list={list}
          bookId={bookId}
          chapterId={chapterId}
          onRetry={() => loadFirst(sort)}
          onMore={loadMore}
          cooling={cooling}
        />
      </div>
    </>
  );
}

function CooldownNote(props: { title?: string; compact?: boolean }) {
  useEffect(() => startClock(), []);
  const left = cooldownLeft.value;
  const until = upstream.value.cooldownUntil;
  const clock = until && left > 0 ? t("cooldownEndsIn", { t: fmtClock(left) }) : left > 0 ? "" : t("cooldownEnding");
  if (props.compact) {
    return (
      <span class="cmt-cooldown-inline">
        {t("cmtCooldown")}
        {clock ? <span class="tabnum"> · {clock}</span> : null}
      </span>
    );
  }
  return (
    <>
      <h3>{props.title ?? t("cmtCooldown")}</h3>
      <p>{t("cmtCooldownBody")}</p>
      {clock ? <p class="cmt-clock tabnum">{clock}</p> : null}
    </>
  );
}

function CommentList(props: {
  list: ListState | undefined;
  bookId: string;
  chapterId: string;
  onRetry: () => void;
  onMore: () => void;
  cooling: boolean;
}) {
  const { list } = props;
  if (!list || list.status === "loading") {
    return (
      <div class="cmt-loading" aria-busy="true">
        <span class="sr-only" role="status">
          {t("cmtLoading")}
        </span>
        {Array.from({ length: 4 }, (_, i) => (
          <div key={i} class="cmt-skel">
            <div class="skeleton cmt-skel-avatar" />
            <div>
              <div class="skeleton skeleton-line short" />
              <div class="skeleton skeleton-line" />
              <div class="skeleton skeleton-line" style={{ width: `${40 + i * 12}%` }} />
            </div>
          </div>
        ))}
      </div>
    );
  }
  if (list.status === "cooldown") {
    return (
      <div class="cmt-state cmt-state-cooldown" role="status">
        <div class="cmt-state-icon">
          <IconAlert size={22} />
        </div>
        <CooldownNote />
        <button type="button" class="btn btn-sm" onClick={props.onRetry} disabled={props.cooling}>
          <IconRefresh size={15} /> {t("retry")}
        </button>
      </div>
    );
  }
  if (list.status === "error") {
    return (
      <div class="cmt-state cmt-state-error" role="alert">
        <div class="cmt-state-icon">
          <IconAlert size={22} />
        </div>
        <h3>{t("cmtFailed")}</h3>
        <p>{errorText(list.error)}</p>
        <button type="button" class="btn btn-sm" onClick={props.onRetry}>
          <IconRefresh size={15} /> {t("retry")}
        </button>
      </div>
    );
  }
  if (list.items.length === 0) {
    return (
      <div class="cmt-state" role="status">
        <div class="cmt-state-icon">
          <IconComment size={22} />
        </div>
        <h3>{t("cmtEmpty")}</h3>
        <p>{t("cmtEmptyBody")}</p>
      </div>
    );
  }
  return (
    <>
      <ol class="cmt-list">
        {list.items.map((c) => (
          <CommentItem key={c.id} c={c} bookId={props.bookId} chapterId={props.chapterId} />
        ))}
      </ol>
      <div class="cmt-foot">
        {list.hasMore ? (
          <>
            <button type="button" class="btn btn-sm" onClick={props.onMore} disabled={list.more === "loading" || (list.more === "cooldown" && props.cooling)}>
              {list.more === "loading" ? <Spinner size={14} /> : <IconDown size={15} />} {t("cmtLoadMore")}
            </button>
            {list.more === "error" ? (
              <p class="cmt-foot-msg" role="alert">
                {t("cmtFailed")}
              </p>
            ) : list.more === "cooldown" ? (
              <p class="cmt-foot-msg" role="status">
                <CooldownNote compact />
              </p>
            ) : null}
          </>
        ) : (
          <p class="cmt-foot-msg">{t("cmtEnd")}</p>
        )}
      </div>
    </>
  );
}

// ------------------------------------------------------------------ one comment

function Monogram(props: { c: Comment }) {
  const name = props.c.author.trim();
  const ch = name ? Array.from(name)[0] : "书";
  const [c1, , ink] = coverPalette(props.c.userId || name || props.c.id);
  return (
    <span class="cmt-avatar" aria-hidden="true" style={{ background: c1, color: ink }}>
      {ch}
    </span>
  );
}

function CommentItem(props: { c: Comment; bookId: string; chapterId: string; nested?: boolean }) {
  const { c } = props;
  const name = c.author.trim() || t("cmtAnon");
  return (
    <li class={cx("cmt", props.nested && "cmt-nested", c.isAuthor && "is-author")}>
      <Monogram c={c} />
      <div class="cmt-body">
        <div class="cmt-meta-top">
          <span class="cmt-name">{name}</span>
          {c.isAuthor ? <span class="cmt-tag cmt-tag-author">{t("cmtAuthorTag")}</span> : null}
          {c.isVip ? <span class="cmt-tag cmt-tag-vip">{t("cmtVip")}</span> : null}
          {c.badge ? <span class="cmt-tag cmt-tag-badge">{c.badge}</span> : null}
          {c.replyTo ? <span class="cmt-replyto">{t("cmtReplyTo", { name: c.replyTo })}</span> : null}
        </div>
        {c.authorPinned ? (
          <p class="cmt-flag cmt-flag-pin">
            <IconPin size={13} /> {t("cmtPinned")}
          </p>
        ) : null}
        {c.text ? (
          <p class="cmt-text" lang="zh-CN">
            {c.text}
          </p>
        ) : null}
        {c.images.length > 0 ? <CommentImages images={c.images} /> : null}
        <div class="cmt-meta">
          {c.createdAt ? (
            <time dateTime={new Date(c.createdAt).toISOString()} title={fmtDateTime(c.createdAt)}>
              {relTime(c.createdAt)}
            </time>
          ) : null}
          {c.likes > 0 ? (
            <span class="cmt-likes" aria-label={t("cmtLikes", { n: fmtNum(c.likes) })} title={t("cmtLikes", { n: fmtNum(c.likes) })}>
              <IconThumb size={13} />
              <span class="tabnum" aria-hidden="true">
                {fmtCompact(c.likes)}
              </span>
            </span>
          ) : null}
          {c.authorLiked ? <span class="cmt-flag cmt-flag-liked">{t("cmtAuthorLiked")}</span> : null}
        </div>
        {!props.nested && c.replyCount > 0 ? <Replies c={c} bookId={props.bookId} chapterId={props.chapterId} /> : null}
      </div>
    </li>
  );
}

function CommentImages(props: { images: CommentImage[] }) {
  return (
    <div class="cmt-images">
      {props.images.map((img, i) => (
        <CommentImg key={img.url + i} img={img} n={i + 1} />
      ))}
    </div>
  );
}

function CommentImg(props: { img: CommentImage; n: number }) {
  const [big, setBig] = useState(false);
  const [failed, setFailed] = useState(false);
  const { img } = props;
  if (failed) return <span class="cmt-img-failed">{t("cmtImageFailed")}</span>;
  const ratio = img.width && img.height ? `${img.width} / ${img.height}` : undefined;
  return (
    <button
      type="button"
      class={cx("cmt-img", big && "is-big")}
      aria-pressed={big}
      aria-label={`${t("cmtImage", { n: props.n })} · ${big ? t("cmtImageShrink") : t("cmtImageZoom")}`}
      onClick={() => setBig(!big)}
    >
      <img
        src={img.url}
        alt=""
        loading="lazy"
        decoding="async"
        referrerpolicy="no-referrer"
        width={img.width ?? undefined}
        height={img.height ?? undefined}
        style={{ aspectRatio: ratio, "--w": img.width ? `${img.width}px` : undefined } as Record<string, string | undefined>}
        onError={() => setFailed(true)}
      />
    </button>
  );
}

// ------------------------------------------------------------------ replies

function Replies(props: { c: Comment; bookId: string; chapterId: string }) {
  const { c } = props;
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<Comment[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<"error" | "cooldown" | null>(null);
  const ac = useRef<AbortController | null>(null);
  const cooling = useCooling();
  const id = `replies-${c.id}`;

  useEffect(() => () => ac.current?.abort(), []);

  const load = (from: string | null) => {
    if (cooling) {
      setErr("cooldown");
      return;
    }
    setBusy(true);
    setErr(null);
    const ctl = new AbortController();
    ac.current = ctl;
    api.replies(props.bookId, props.chapterId, c.id, from, ctl.signal).then(
      (page) => {
        setItems((prev) => {
          const seen = new Set(prev.map((r) => r.id));
          return [...prev, ...page.items.filter((r) => !seen.has(r.id))];
        });
        setCursor(page.cursor);
        setHasMore(page.hasMore);
        setLoaded(true);
        setBusy(false);
      },
      (e) => {
        if (isAbort(e)) return;
        setErr(isCooldownError(e) ? "cooldown" : "error");
        setBusy(false);
      },
    );
  };

  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next && !loaded && !busy) load(null);
  };

  return (
    <div class="cmt-replies">
      <button type="button" class="cmt-replies-toggle" aria-expanded={open} aria-controls={id} onClick={toggle}>
        {open ? <IconUp size={14} /> : <IconDown size={14} />}
        {open ? t("cmtRepliesHide") : t("cmtReplies", { n: fmtNum(c.replyCount) })}
      </button>
      {open ? (
        <div id={id} class="cmt-replies-body">
          {items.length > 0 ? (
            <ol class="cmt-list cmt-list-nested">
              {items.map((r) => (
                <CommentItem key={r.id} c={r} bookId={props.bookId} chapterId={props.chapterId} nested />
              ))}
            </ol>
          ) : null}
          {busy ? (
            <p class="cmt-replies-msg" role="status">
              <Spinner size={13} /> {t("cmtLoading")}
            </p>
          ) : err ? (
            <p class="cmt-replies-msg" role={err === "error" ? "alert" : "status"}>
              {err === "cooldown" ? <CooldownNote compact /> : t("cmtRepliesFailed")}{" "}
              <button type="button" class="linklike" onClick={() => load(loaded ? cursor : null)} disabled={cooling}>
                {t("retry")}
              </button>
            </p>
          ) : loaded && items.length === 0 ? (
            <p class="cmt-replies-msg">{t("cmtRepliesEmpty")}</p>
          ) : hasMore ? (
            <button type="button" class="cmt-replies-toggle" onClick={() => load(cursor)}>
              <IconDown size={14} /> {t("cmtRepliesMore")}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

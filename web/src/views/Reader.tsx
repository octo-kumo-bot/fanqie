import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { api, ApiError, type Book, type Chapter, type ChapterContent } from "../api";
import {
  AuthorNote,
  ChapterCommentsEntry,
  CommentsDock,
  CommentsPanel,
  DOCK_ID,
  opensPanel,
  ParaMarker,
  paraInfo,
  useCommentSummary,
  type CommentTarget,
} from "../components/Comments";
import { IconBack, IconCheck, IconComment, IconDownload, IconList, IconNext, IconType, IconX } from "../components/Icons";
import { Dialog, Spinner, toast } from "../components/ui";
import { errorText, fmtCompact, fmtNum, t, type Key } from "../i18n";
import { DARK_READER_THEMES, LIGHT_READER_THEMES, readerPrefs, reading, saveSpot, updateReader, type ReaderFont, type ReaderTheme } from "../prefs";
import { bookPath, navigate, onLinkClick, readerPath } from "../router";
import { books, details, detailErrors, watchDetail } from "../store";
import { clamp, cx, nextReadable, useMediaQuery } from "../util";

/**
 * Wide enough to dock comments beside the text instead of over it. Keep in sync
 * with the `.reader-shell.is-docked` rules in app.css (they key off the class
 * this sets, so CSS and JS can't disagree).
 */
const DOCK_QUERY = "(min-width: 1120px)";

// Small in-memory cache keyed by chapter + download time (re-downloads invalidate it).
const cache = new Map<string, ChapterContent>();
const cacheKey = (bookId: string, ch: Chapter) => `${bookId}:${ch.id}:${ch.downloadedAt ?? 0}`;

/** Fanqie paragraph indices for each paragraph; falls back to 0..n-1 when absent or malformed. */
function paragraphIndices(c: ChapterContent): number[] {
  const raw = c.paragraphIndices;
  if (Array.isArray(raw) && raw.length === c.paragraphs.length && raw.every((n) => Number.isInteger(n) && n >= 0)) return raw;
  return c.paragraphs.map((_, i) => i);
}

async function fetchContent(bookId: string, ch: Chapter, signal?: AbortSignal): Promise<ChapterContent> {
  const key = cacheKey(bookId, ch);
  const hit = cache.get(key);
  if (hit) return hit;
  const res = await api.content(bookId, ch.id, signal);
  cache.set(key, res);
  if (cache.size > 40) cache.delete(cache.keys().next().value!);
  return res;
}

export function Reader(props: { bookId: string; chapterId: string }) {
  const { bookId, chapterId } = props;
  const book = books.value[bookId];
  const chapters = details.value[bookId]?.chapters ?? null;
  const detailErr = detailErrors.value[bookId];
  useEffect(() => watchDetail(bookId), [bookId]);

  const idx = useMemo(() => (chapters ? chapters.findIndex((c) => c.id === chapterId) : -1), [chapters, chapterId]);
  const ch = chapters && idx >= 0 ? chapters[idx] : null;

  if (detailErr && !chapters) {
    return (
      <div class="reader-shell">
        <div class="reader-state">
          <h1>{detailErr.code === "not_found" ? t("bookNotFound") : errorText(detailErr)}</h1>
          <a href="/" class="btn btn-primary" onClick={onLinkClick}>
            {t("backToLibrary")}
          </a>
        </div>
      </div>
    );
  }
  if (!book || !chapters) {
    return (
      <div class="reader-shell" aria-busy="true">
        <div class="reader-state">
          <Spinner size={24} label={t("loadingBook")} />
        </div>
      </div>
    );
  }
  if (!ch) {
    return (
      <div class="reader-shell">
        <div class="reader-state">
          <h1>{t("err_not_found")}</h1>
          <a href={bookPath(bookId)} class="btn btn-primary" onClick={onLinkClick}>
            {t("readerBackToBook")}
          </a>
        </div>
      </div>
    );
  }
  return <ReaderView book={book} chapters={chapters} ch={ch} />;
}

function ReaderView(props: { book: Book; chapters: Chapter[]; ch: Chapter }) {
  const { book, chapters, ch } = props;
  const prefs = readerPrefs.value;
  const [content, setContent] = useState<ChapterContent | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [tocOpen, setTocOpen] = useState(false);
  const [setOpen, setSetOpen] = useState(false);
  const [chromeHidden, setChromeHidden] = useState(false);
  const [progress, setProgress] = useState(0);
  const [queueBusy, setQueueBusy] = useState(false);
  const [cmt, setCmt] = useState<CommentTarget | null>(null);
  const docked = useMediaQuery(DOCK_QUERY);
  const opener = useRef<HTMLElement | null>(null);
  const articleRef = useRef<HTMLElement>(null);
  const restoredFor = useRef<string | null>(null);

  // Comments: counts load once the text is on screen; everything resets per chapter.
  const summary = useCommentSummary(book.id, ch.id, prefs.comments && ch.status === "done" && !!content && content.id === ch.id);
  const chapterCmtCount = summary.status === "ready" ? summary.data.chapterTitleCount : null;
  const indices = useMemo(() => (content ? paragraphIndices(content) : []), [content]);
  useEffect(() => setCmt(null), [ch.id]);
  const openCmt = (target: CommentTarget) => {
    const el = document.activeElement as HTMLElement | null;
    // Remember where focus came from (not from inside the panel itself) to return to it on close.
    if (el && el !== document.body && !el.closest(`#${DOCK_ID}`)) opener.current = el;
    setCmt(target);
  };
  const closeCmt = () => {
    setCmt(null);
    // A modal <dialog> restores focus itself; the docked panel is plain page content.
    if (!docked) return;
    requestAnimationFrame(() => {
      const back = opener.current;
      if (back?.isConnected) back.focus({ preventScroll: true });
      else document.getElementById("cmt-dock-title")?.focus({ preventScroll: true });
    });
  };
  const openChapterComments = () => openCmt({ kind: "chapter", count: chapterCmtCount });

  const prev = nextReadable(chapters, ch.order, -1);
  const next = nextReadable(chapters, ch.order, 1);
  const nextAny = chapters.find((c) => c.order === ch.order + 1);

  useEffect(() => {
    document.title = `${ch.title} · ${book.title}`;
  }, [ch.title, book.title]);

  // Load content whenever the chapter (or its download) changes.
  useEffect(() => {
    if (ch.status !== "done") {
      setContent(null);
      setError(null);
      return;
    }
    const key = cacheKey(book.id, ch);
    const hit = cache.get(key);
    if (hit) {
      setContent(hit);
      setError(null);
      return;
    }
    setContent(null);
    setError(null);
    const ac = new AbortController();
    fetchContent(book.id, ch, ac.signal)
      .then((c) => setContent(c))
      .catch((err) => {
        if ((err as Error).name !== "AbortError") setError(err as ApiError);
      });
    return () => ac.abort();
  }, [book.id, ch.id, ch.status, ch.downloadedAt]);

  // Prefetch the next readable chapter quietly.
  useEffect(() => {
    if (!content || !next) return;
    const id = setTimeout(() => void fetchContent(book.id, next).catch(() => {}), 800);
    return () => clearTimeout(id);
  }, [content, next?.id]);

  // Restore scroll position for the saved spot, else start at top.
  useEffect(() => {
    if (!content) return;
    const marker = `${ch.id}:${ch.downloadedAt}`;
    if (restoredFor.current === marker) return;
    restoredFor.current = marker;
    const spot = reading.value[book.id];
    requestAnimationFrame(() => {
      if (spot && spot.chapterId === ch.id && spot.ratio > 0.01) {
        const max = document.documentElement.scrollHeight - window.innerHeight;
        window.scrollTo(0, spot.ratio * max);
      } else {
        window.scrollTo(0, 0);
      }
    });
  }, [content, ch.id]);

  // Track reading progress + auto-hide chrome on scroll.
  useEffect(() => {
    let lastY = window.scrollY;
    let saveTimer: number | undefined;
    const onScroll = () => {
      const y = window.scrollY;
      const max = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
      const ratio = clamp(y / max, 0, 1);
      setProgress(ratio);
      if (y > lastY + 8 && y > 120) setChromeHidden(true);
      else if (y < lastY - 8 || y < 60) setChromeHidden(false);
      lastY = y;
      clearTimeout(saveTimer);
      saveTimer = window.setTimeout(() => {
        if (ch.status === "done") saveSpot(book.id, { chapterId: ch.id, title: ch.title, order: ch.order, ratio, at: Date.now() });
      }, 400);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      window.removeEventListener("scroll", onScroll);
      clearTimeout(saveTimer);
    };
  }, [book.id, ch.id, ch.status]);

  // Mark as current reading spot when a readable chapter opens.
  useEffect(() => {
    if (ch.status !== "done" || !content) return;
    const spot = reading.value[book.id];
    if (!spot || spot.chapterId !== ch.id) {
      saveSpot(book.id, { chapterId: ch.id, title: ch.title, order: ch.order, ratio: 0, at: Date.now() });
    }
  }, [content, ch.id]);

  const go = (target?: Chapter) => {
    if (!target) return;
    restoredFor.current = null;
    navigate(readerPath(book.id, target.id), { replace: true });
  };

  // Keyboard navigation.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const el = e.target as HTMLElement;
      if (el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return;
      if (e.defaultPrevented || document.querySelector("dialog[open]")) return;
      const inDock = !!el?.closest?.(`#${DOCK_ID}`);
      if (e.key === "Escape" && cmt) {
        // Docked comments close first; Esc again leaves the reader.
        e.preventDefault();
        closeCmt();
        return;
      }
      // Keep chapter flipping out of the comments column (focus there means "reading comments").
      if (inDock && (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "[" || e.key === "]")) return;
      if (e.key === "ArrowLeft" || e.key === "[") {
        e.preventDefault();
        go(prev);
      } else if (e.key === "ArrowRight" || e.key === "]") {
        e.preventDefault();
        go(next);
      } else if (e.key === "Escape") {
        navigate(bookPath(book.id));
      } else if (e.key === "t" || e.key === "T") {
        setTocOpen(true);
      } else if (e.key === "s" || e.key === "S") {
        setSetOpen(true);
      } else if ((e.key === "c" || e.key === "C") && ch.status === "done") {
        openCmt({ kind: "chapter", count: chapterCmtCount });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [prev?.id, next?.id, book.id, ch.id, ch.status, chapterCmtCount, cmt, docked]);

  const queueThis = async () => {
    setQueueBusy(true);
    try {
      const res = await api.download(book.id, { scope: "chapters", chapterIds: [ch.id] });
      if (res.queued > 0) toast("success", t("chapterQueuedToast", { title: ch.title }));
    } catch (err) {
      toast("error", errorText(err), { detail: (err as ApiError).message });
    } finally {
      setQueueBusy(false);
    }
  };

  const theme: ReaderTheme = prefs.theme;
  const style = {
    "--r-size": `${prefs.fontSize}px`,
    "--r-lh": String(prefs.lineHeight),
    "--r-width": prefs.width === "narrow" ? "34em" : prefs.width === "wide" ? "48em" : "40em",
  } as Record<string, string>;

  return (
    <div
      class={cx("reader-shell", `rfont-${prefs.font}`, !prefs.indent && "no-indent", docked && "is-docked")}
      data-rtheme={theme}
      style={style}
    >
      <div class="reader-progress" aria-hidden="true">
        <span style={{ transform: `scaleX(${progress})` }} />
      </div>
      <div class="reader-col">
        <header class={cx("reader-bar", chromeHidden && "is-hidden")}>
          <a href={bookPath(book.id)} class="reader-back" onClick={onLinkClick} aria-label={t("readerBackToBook")}>
            <IconBack size={18} />
            <span class="reader-book">{book.title}</span>
          </a>
          <span class="reader-bar-ch" aria-hidden="true">
            {ch.title}
          </span>
          <div class="reader-bar-actions">
            {ch.status === "done" ? (
              <button
                type="button"
                class="icon-btn reader-cmt-btn"
                onClick={openChapterComments}
                {...opensPanel(docked, cmt?.kind === "chapter")}
                aria-label={chapterCmtCount ? `${t("cmtChapter")} (${fmtNum(chapterCmtCount)})` : t("cmtChapter")}
                title={`${t("cmtChapter")} (C)`}
              >
                <IconComment />
                {chapterCmtCount ? (
                  <span class="reader-cmt-count tabnum" aria-hidden="true">
                    {fmtCompact(chapterCmtCount)}
                  </span>
                ) : null}
              </button>
            ) : null}
            <button type="button" class="icon-btn" onClick={() => setTocOpen(true)} aria-label={t("readerToc")} title={`${t("readerToc")} (T)`}>
              <IconList />
            </button>
            <button type="button" class="icon-btn" onClick={() => setSetOpen(true)} aria-label={t("readerSettings")} title={`${t("readerSettings")} (S)`}>
              <IconType />
            </button>
          </div>
        </header>

        <main id="main" class="reader-main">
          <article
            ref={articleRef}
            class="reader-article"
            lang="zh-CN"
            onClick={(e) => {
              // Tap on text toggles the toolbars on touch devices.
              if ((e.target as HTMLElement).closest("a,button")) return;
              if (window.matchMedia("(hover: none)").matches) setChromeHidden((h) => !h);
            }}
          >
            <p class="reader-pos tabnum">{t("readerChapterOf", { n: fmtNum(ch.order + 1), total: fmtNum(chapters.length) })}</p>
            <h1 class="reader-title">{content?.title || ch.title}</h1>
            {ch.status === "done" ? (
              error ? (
                <div class="reader-state">
                  <h2>{t("readerLoadFailed")}</h2>
                  <p class="muted">{errorText(error)}</p>
                  <button
                    type="button"
                    class="btn"
                    onClick={() => {
                      setError(null);
                      fetchContent(book.id, ch).then(setContent, (e) => setError(e));
                    }}
                  >
                    {t("retry")}
                  </button>
                </div>
              ) : content ? (
                <>
                  <div class="reader-text">
                    {content.paragraphs.map((p, i) => {
                      const pidx = indices[i];
                      const info = paraInfo(summary, pidx);
                      const active = cmt?.kind === "para" && cmt.paraIndex === pidx;
                      return (
                        <p key={i} class={active ? "is-commenting" : undefined}>
                          {p}
                          {info ? (
                            <ParaMarker
                              count={info.count}
                              authorCommented={info.authorCommented}
                              active={active}
                              docked={docked}
                              onOpen={() => openCmt({ kind: "para", paraIndex: pidx, text: p, count: info.count })}
                            />
                          ) : null}
                        </p>
                      );
                    })}
                  </div>
                  <section class="reader-extras" aria-label={t("cmtChapter")}>
                    {content.authorNote && content.authorNote.trim() ? <AuthorNote text={content.authorNote.trim()} /> : null}
                    <ChapterCommentsEntry summary={summary} docked={docked} expanded={cmt?.kind === "chapter"} onOpen={openChapterComments} />
                  </section>
                </>
              ) : (
                <div class="reader-loading" aria-busy="true">
                  {Array.from({ length: 9 }, (_, i) => (
                    <div key={i} class="skeleton skeleton-line" style={{ width: `${70 + ((i * 37) % 30)}%` }} />
                  ))}
                </div>
              )
            ) : (
              <NotDone ch={ch} busy={queueBusy} paused={book.paused} onQueue={queueThis} onSkip={next ? () => go(next) : undefined} />
            )}
          </article>

          <nav class="reader-nav" aria-label={t("readerToc")}>
            <button type="button" class="btn btn-lg reader-nav-prev" onClick={() => go(prev)} disabled={!prev}>
              <IconBack size={18} /> {t("readerPrev")}
            </button>
            <button type="button" class="btn btn-lg" onClick={() => setTocOpen(true)}>
              <IconList size={18} /> {t("readerToc")}
            </button>
            <button type="button" class="btn btn-lg btn-primary reader-nav-next" onClick={() => go(next)} disabled={!next}>
              {t("readerNext")} <IconNext size={18} />
            </button>
          </nav>
          {!next && ch.status === "done" ? (
            <div class="reader-end">
              <b>{t("readerEnd")}</b>
              <p class="muted">{nextAny ? t("readerEndBody") : ""}</p>
              <a href={bookPath(book.id)} class="btn" onClick={onLinkClick}>
                {t("readerBackToBook")}
              </a>
            </div>
          ) : null}
          <p class="reader-keys muted small">{t("readerKeys")}</p>
        </main>
      </div>

      <Toc open={tocOpen} onClose={() => setTocOpen(false)} chapters={chapters} current={ch} bookId={book.id} />
      <ReaderSettings open={setOpen} onClose={() => setSetOpen(false)} />
      {docked ? (
        <CommentsDock
          bookId={book.id}
          chapterId={ch.id}
          target={cmt}
          onClose={closeCmt}
          onOpenChapter={openChapterComments}
          summary={summary}
          available={ch.status === "done"}
        />
      ) : (
        <CommentsPanel open={!!cmt} onClose={closeCmt} bookId={book.id} chapterId={ch.id} target={cmt} />
      )}
    </div>
  );
}

function NotDone(props: { ch: Chapter; busy: boolean; paused: boolean; onQueue: () => void; onSkip?: () => void }) {
  const { ch } = props;
  const s = ch.status;
  const body =
    s === "failed" ? t("readerFailedBody") : s === "queued" || s === "downloading" ? t("readerQueuedBody") : t("readerPendingBody");
  return (
    <div class={cx("reader-state", `reader-state-${s}`)} role="status">
      <div class="reader-state-icon">
        {s === "queued" || s === "downloading" ? <Spinner size={26} /> : <IconDownload size={26} />}
      </div>
      <h2>{t("readerNotDone")}</h2>
      <p>{body}</p>
      {ch.error ? <p class="muted small mono">{ch.error.message}</p> : null}
      <div class="reader-state-actions">
        {s === "failed" || s === "pending" ? (
          <button type="button" class="btn btn-primary" onClick={props.onQueue} disabled={props.busy || props.paused} title={props.paused ? t("err_book_paused") : undefined}>
            {props.busy ? <Spinner size={16} /> : <IconDownload size={16} />} {t("readerQueueIt")}
          </button>
        ) : null}
        {props.onSkip ? (
          <button type="button" class="btn" onClick={props.onSkip}>
            {t("readerSkip")} <IconNext size={16} />
          </button>
        ) : null}
      </div>
    </div>
  );
}

function Toc(props: { open: boolean; onClose: () => void; chapters: Chapter[]; current: Chapter; bookId: string }) {
  const [q, setQ] = useState("");
  const listRef = useRef<HTMLOListElement>(null);
  useEffect(() => {
    if (!props.open) return;
    setQ("");
    requestAnimationFrame(() => {
      const el = listRef.current?.querySelector<HTMLElement>(".is-current");
      el?.scrollIntoView({ block: "center" });
      el?.querySelector<HTMLElement>("a,button")?.focus({ preventScroll: true });
    });
  }, [props.open]);
  const needle = q.trim().toLowerCase();
  const list = needle
    ? props.chapters.filter((c) => c.title.toLowerCase().includes(needle) || String(c.order + 1) === needle)
    : props.chapters;
  return (
    <Dialog open={props.open} onClose={props.onClose} labelledBy="toc-title" class="drawer drawer-left toc">
      <div class="drawer-head">
        <h2 id="toc-title">{t("readerToc")}</h2>
        <button type="button" class="icon-btn" aria-label={t("close")} onClick={props.onClose}>
          <IconX />
        </button>
      </div>
      <div class="toc-search">
        <input
          type="search"
          class="input"
          placeholder={t("findChapter")}
          aria-label={t("findChapter")}
          value={q}
          onInput={(e) => setQ((e.currentTarget as HTMLInputElement).value)}
        />
      </div>
      <ol class="toc-list" ref={listRef}>
        {list.map((c) => {
          const cur = c.id === props.current.id;
          const inner = (
            <>
              <span class="toc-num tabnum">{c.order + 1}</span>
              <span class="toc-title">{c.title}</span>
              {c.status === "done" ? null : c.status === "downloading" ? (
                <Spinner size={11} />
              ) : (
                <span class={cx("sdot", `st-${c.status}`)} title={t(`st_${c.status}` as Key)} />
              )}
              {cur ? <IconCheck size={14} class="toc-cur" /> : null}
            </>
          );
          return (
            <li key={c.id} class={cx("toc-item", cur && "is-current", c.status !== "done" && "is-unavailable")}>
              <a
                href={readerPath(props.bookId, c.id)}
                aria-current={cur ? "page" : undefined}
                onClick={(e) => {
                  e.preventDefault();
                  props.onClose();
                  navigate(readerPath(props.bookId, c.id), { replace: true });
                }}
              >
                {inner}
              </a>
            </li>
          );
        })}
      </ol>
    </Dialog>
  );
}

function ReaderSettings(props: { open: boolean; onClose: () => void }) {
  const p = readerPrefs.value;
  const themeKey: Record<ReaderTheme, Key> = {
    auto: "readerThemeAuto",
    paper: "readerThemePaper",
    sepia: "readerThemeSepia",
    green: "readerThemeGreen",
    night: "readerThemeNight",
    midnight: "readerThemeMidnight",
    pine: "readerThemePine",
    dusk: "readerThemeDusk",
    graphite: "readerThemeGraphite",
  };
  const groups: Array<{ k: Key; themes: ReaderTheme[] }> = [
    { k: "readerThemeLightGroup", themes: LIGHT_READER_THEMES },
    { k: "readerThemeDarkGroup", themes: DARK_READER_THEMES },
  ];
  const fonts: Array<{ v: ReaderFont; k: Key }> = [
    { v: "serif", k: "readerFontSerif" },
    { v: "sans", k: "readerFontSans" },
    { v: "kai", k: "readerFontKai" },
  ];
  return (
    <Dialog open={props.open} onClose={props.onClose} labelledBy="rset-title" class="dialog-reader-settings">
      <div class="dialog-head">
        <h2 id="rset-title">{t("readerSettings")}</h2>
        <button type="button" class="icon-btn" aria-label={t("close")} onClick={props.onClose}>
          <IconX />
        </button>
      </div>
      <div class="rset">
        <div class="rset-row">
          <span class="settings-label" id="rs-size">{t("readerFontSize")}</span>
          <div class="stepper" role="group" aria-labelledby="rs-size">
            <button type="button" class="btn btn-sm" aria-label="−" onClick={() => updateReader({ fontSize: clamp(p.fontSize - 1, 14, 30) })} disabled={p.fontSize <= 14}>
              A−
            </button>
            <output class="tabnum" aria-live="polite">{p.fontSize}</output>
            <button type="button" class="btn btn-sm" aria-label="+" onClick={() => updateReader({ fontSize: clamp(p.fontSize + 1, 14, 30) })} disabled={p.fontSize >= 30}>
              A+
            </button>
          </div>
        </div>
        <div class="rset-row">
          <label class="settings-label" for="rs-lh">{t("readerLineHeight")}</label>
          <input
            id="rs-lh"
            type="range"
            min="1.4"
            max="2.4"
            step="0.1"
            value={p.lineHeight}
            onInput={(e) => updateReader({ lineHeight: Number((e.currentTarget as HTMLInputElement).value) })}
          />
        </div>
        <div class="rset-row">
          <span class="settings-label">{t("readerWidth")}</span>
          <div class="segmented" role="radiogroup" aria-label={t("readerWidth")}>
            {(["narrow", "medium", "wide"] as const).map((w) => (
              <button
                key={w}
                type="button"
                role="radio"
                aria-checked={p.width === w}
                class={p.width === w ? "is-on" : ""}
                onClick={() => updateReader({ width: w })}
              >
                {t(w === "narrow" ? "readerNarrow" : w === "wide" ? "readerWide" : "readerMedium")}
              </button>
            ))}
          </div>
        </div>
        <div class="rset-row">
          <span class="settings-label">{t("readerFont")}</span>
          <div class="segmented" role="radiogroup" aria-label={t("readerFont")}>
            {fonts.map((f) => (
              <button
                key={f.v}
                type="button"
                role="radio"
                aria-checked={p.font === f.v}
                class={cx(p.font === f.v && "is-on", `rfont-${f.v}`)}
                onClick={() => updateReader({ font: f.v })}
              >
                {t(f.k)}
              </button>
            ))}
          </div>
        </div>
        <div class="rset-row rset-row-stack">
          <span class="settings-label" id="rs-theme">{t("readerTheme")}</span>
          <div class="swatch-groups" role="radiogroup" aria-labelledby="rs-theme">
            {groups.map((g) => (
              <div key={g.k} class="swatch-group" role="group" aria-label={t(g.k)}>
                <span class="swatch-group-label" aria-hidden="true">
                  {t(g.k)}
                </span>
                <div class="swatches">
                  {g.themes.map((v) => (
                    <button
                      key={v}
                      type="button"
                      role="radio"
                      aria-checked={p.theme === v}
                      class={cx("swatch", `swatch-${v}`, p.theme === v && "is-on")}
                      onClick={() => updateReader({ theme: v })}
                    >
                      <span class="swatch-chip" aria-hidden="true">文</span>
                      <span>{t(themeKey[v])}</span>
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
        <label class="rset-row rset-check">
          <span class="settings-label">{t("readerIndent")}</span>
          <input type="checkbox" role="switch" class="switch" checked={p.indent} onChange={(e) => updateReader({ indent: (e.currentTarget as HTMLInputElement).checked })} />
        </label>
        <label class="rset-row rset-check">
          <span class="switch-text">
            <span class="settings-label">{t("readerShowComments")}</span>
            <span class="switch-hint">{t("readerShowCommentsHint")}</span>
          </span>
          <input type="checkbox" role="switch" class="switch" checked={p.comments} onChange={(e) => updateReader({ comments: (e.currentTarget as HTMLInputElement).checked })} />
        </label>
        <div class="rset-preview" aria-hidden="true">
          <p>夜色渐深，窗外的雨声慢慢小了下去。</p>
          <p>她合上书页，望着灯下浮动的尘埃，轻轻笑了。</p>
        </div>
      </div>
    </Dialog>
  );
}

import { Component, Fragment } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { api, ApiError, downloadExport, type Book, type Chapter, type ChapterStatus } from "../api";
import {
  IconAlert,
  IconAuto,
  IconBack,
  IconCheck,
  IconClock,
  IconDownload,
  IconFile,
  IconOpenBook,
  IconPause,
  IconPlay,
  IconRefresh,
  IconSearch,
  IconTrash,
  IconX,
} from "../components/Icons";
import { Cover, Dialog, Empty, Legend, Menu, ProgressBar, Spinner, Switch, toast } from "../components/ui";
import { errorText, fmtNum, fmtWords, lang, relTime, t, type Key } from "../i18n";
import { forgetSpot, reading } from "../prefs";
import { discoverBookPath, navigate, onLinkClick, readerPath, restoreScroll } from "../router";
import { Score, readersText } from "../components/Discovery";
import { books, detailErrors, details, loadDetail, nowDownloading, putBook, removeBookLocally, upstream, watchDetail } from "../store";
import { cx, queueableMissing } from "../util";

type ListFilter = "all" | ChapterStatus;

export function BookDetail(props: { bookId: string }) {
  const { bookId } = props;
  const book = books.value[bookId];
  const detail = details.value[bookId];
  const err = detailErrors.value[bookId];

  useEffect(() => watchDetail(bookId), [bookId]);
  useEffect(() => {
    if (book) document.title = `${book.title} · ${t("brand")}`;
  }, [book?.title, lang.value]);
  useEffect(() => {
    if (detail) restoreScroll();
  }, [!!detail]);

  if (!book) {
    if (err && err.code === "not_found") {
      return (
        <main id="main" class="page">
          <Empty icon={<IconOpenBook size={30} />} title={t("bookNotFound")}>
            <p class="muted">{t("bookNotFoundBody")}</p>
            <a href="/" class="btn btn-primary" onClick={onLinkClick}>
              {t("backToLibrary")}
            </a>
          </Empty>
        </main>
      );
    }
    if (err) {
      return (
        <main id="main" class="page">
          <Empty icon={<IconAlert size={28} />} title={errorText(err)}>
            <p class="muted mono small">{err.message}</p>
            <button type="button" class="btn btn-primary" onClick={() => void loadDetail(bookId)}>
              {t("retry")}
            </button>
          </Empty>
        </main>
      );
    }
    return (
      <main id="main" class="page" aria-busy="true">
        <div class="book-hero is-skeleton">
          <div class="cover cover-lg skeleton" />
          <div class="book-hero-text">
            <div class="skeleton skeleton-title" />
            <div class="skeleton skeleton-line short" />
          </div>
        </div>
        <span class="sr-only">{t("loadingBook")}</span>
      </main>
    );
  }

  return <BookView book={book} chapters={detail?.chapters ?? null} />;
}

// ------------------------------------------------------------------ main view

function useAction() {
  const [busy, setBusy] = useState<string | null>(null);
  const run = async (key: string, fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(key);
    try {
      await fn();
    } finally {
      setBusy(null);
    }
  };
  return { busy, run };
}

function BookView(props: { book: Book; chapters: Chapter[] | null }) {
  const { book, chapters } = props;
  const c = book.counts;
  const { busy, run } = useAction();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [listFilter, setListFilter] = useState<ListFilter>("all");
  const [flashId, setFlashId] = useState<string | null>(null);
  const listRef = useRef<HTMLElement>(null);
  const spot = reading.value[book.id];
  const cooling = upstream.value.state === "cooldown";

  const firstDone = useMemo(() => chapters?.find((ch) => ch.status === "done"), [chapters]);
  const spotValid = spot && chapters ? chapters.some((ch) => ch.id === spot.chapterId && ch.status === "done") : !!spot;
  const readTarget = spot && spotValid ? spot.chapterId : firstDone?.id;
  const missing = queueableMissing(book);

  const fail = (err: unknown, retry?: () => void) => {
    const e = err as ApiError;
    if (e?.code === "book_paused") {
      toast("warn", t("err_book_paused"), {
        action: {
          label: t("resume"),
          run: () =>
            void run("pause", async () => {
              try {
                putBook((await api.patchBook(book.id, { paused: false })).book);
                toast("success", t("resumedToast"));
                retry?.();
              } catch (e2) {
                fail(e2);
              }
            }),
        },
      });
      return;
    }
    toast("error", errorText(err), {
      detail: e?.message && e.code !== "network_error" ? e.message : undefined,
    });
  };

  const queue = (scope: "missing" | "failed") =>
    run(scope, async () => {
      try {
        const res = await api.download(book.id, { scope });
        if (res.queued === 0) toast("info", t("nothingToQueue"));
        else toast("success", t("queuedToast", { n: fmtNum(res.queued) }));
      } catch (err) {
        fail(err, () => void queue(scope));
      }
    });

  const queueChapter = (ch: Chapter) =>
    run(`ch-${ch.id}`, async () => {
      try {
        const res = await api.download(book.id, { scope: "chapters", chapterIds: [ch.id] });
        if (res.queued > 0) toast("success", t("chapterQueuedToast", { title: ch.title }));
        else toast("info", t("nothingToQueue"));
      } catch (err) {
        fail(err, () => void queueChapter(ch));
      }
    });

  const check = () =>
    run("check", async () => {
      try {
        const res = await api.check(book.id);
        putBook(res.book);
        if (res.added === 0) toast("info", t("checkNone"));
        else if (res.queued < res.added) toast("success", t("checkResultPending", { added: fmtNum(res.added) }));
        else toast("success", t("checkResult", { added: fmtNum(res.added), queued: fmtNum(res.queued) }));
        void loadDetail(book.id);
      } catch (err) {
        fail(err);
        void loadDetail(book.id); // lastCheckError is recorded on the book
      }
    });

  const patch = (key: string, body: { paused?: boolean; autoUpdate?: boolean }, okText: string) =>
    run(key, async () => {
      try {
        putBook((await api.patchBook(book.id, body)).book);
        toast("success", okText);
      } catch (err) {
        fail(err);
      }
    });

  const exportAs = (format: "txt" | "epub") =>
    run(`export-${format}`, async () => {
      try {
        const name = await downloadExport(book, format);
        toast("success", t("exportDone", { name }), c.done < c.total ? { detail: t("exportPartial", { done: fmtNum(c.done) }) } : {});
      } catch (err) {
        fail(err);
      }
    });

  const remove = () =>
    run("delete", async () => {
      try {
        await api.deleteBook(book.id);
        forgetSpot(book.id);
        setConfirmDelete(false);
        navigate("/", { replace: true });
        removeBookLocally(book.id);
        toast("success", t("deleted", { title: book.title }));
      } catch (err) {
        fail(err);
        if ((err as ApiError).code === "not_found") {
          setConfirmDelete(false);
          navigate("/", { replace: true });
          removeBookLocally(book.id);
        }
      }
    });

  const jumpTo = (ch: Chapter) => {
    if (ch.status === "done") {
      navigate(readerPath(book.id, ch.id));
      return;
    }
    setListFilter("all");
    setFlashId(ch.id);
    setTimeout(() => {
      const row = document.getElementById(`ch-${ch.id}`);
      row?.scrollIntoView({ behavior: "smooth", block: "center" });
      row?.querySelector<HTMLElement>("button, a")?.focus({ preventScroll: true });
    }, 60);
    setTimeout(() => setFlashId(null), 2200);
  };

  const pickStatus = (s: ChapterStatus) => {
    setListFilter((cur) => (cur === s ? "all" : s));
    listRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  return (
    <main id="main" class="page page-book">
      <a href="/" class="crumb" onClick={onLinkClick}>
        <IconBack size={16} /> {t("navLibrary")}
      </a>

      <section class="book-hero">
        <div class="book-hero-cover">
          <Cover book={book} size="lg" eager />
        </div>
        <div class="book-hero-text">
          <div class="eyebrow-row">
            {book.serialStatus === "ongoing" || book.serialStatus === "completed" ? (
              <span class={cx("tag", `tag-${book.serialStatus}`)}>{t(`serial_${book.serialStatus}` as Key)}</span>
            ) : null}
            {book.autoUpdate ? (
              <span class="tag tag-auto">
                <IconAuto size={12} /> {t("autoUpdateOn")}
              </span>
            ) : null}
            {book.paused ? (
              <span class="tag tag-paused">
                <IconPause size={12} /> {t("statusPaused")}
              </span>
            ) : null}
            {book.category ? <span class="tag">{book.category}</span> : null}
          </div>
          <h1 class="book-title">{book.title || book.id}</h1>
          <p class="book-author">{book.author ? t("by", { author: book.author }) : t("unknownAuthor")}</p>
          <ul class="book-facts">
            {book.score != null || book.readCount ? (
              <li class="book-facts-score">
                <Score score={book.score ?? null} />
                {book.readCount ? <span class="drow-readers">{readersText(book.readCount)}</span> : null}
              </li>
            ) : null}
            <li>{t("words", { n: fmtWords(book.wordCount) })}</li>
            <li>{t("chaptersN", { n: fmtNum(book.chapterCount || c.total) })}</li>
            <li title={book.lastCheckedAt ? new Date(book.lastCheckedAt).toLocaleString() : undefined}>
              {book.lastCheckedAt ? t("lastChecked", { t: relTime(book.lastCheckedAt) }) : t("neverChecked")}
            </li>
          </ul>
          {book.latestChapterTitle ? (
            <p class="book-latest">
              <span class="eyebrow">{t("latest")}</span> {book.latestChapterTitle}
            </p>
          ) : null}
          <p class="book-tagline">
            {(book.tags ?? [])
              .filter((tag) => tag !== book.category)
              .slice(0, 6)
              .map((tag) => (
                <span key={tag} class="mini-tag">
                  {tag}
                </span>
              ))}
            <a href={discoverBookPath(book.id)} class="linklike book-fanqie-link" onClick={onLinkClick}>
              {t("fanqieDetails")} →
            </a>
          </p>

          <div class="book-actions">
            {readTarget ? (
              <a class="btn btn-primary btn-lg" href={readerPath(book.id, readTarget)} onClick={onLinkClick}>
                <IconOpenBook size={18} />
                <span class="btn-text-clip">{spot && spotValid ? t("readContinue", { title: spot.title }) : t("read")}</span>
              </a>
            ) : (
              <button type="button" class="btn btn-primary btn-lg" disabled title={t("readerUnavailable")}>
                <IconOpenBook size={18} /> {t("read")}
              </button>
            )}
            {book.paused ? (
              <button type="button" class="btn btn-lg" onClick={() => patch("pause", { paused: false }, t("resumedToast"))} disabled={!!busy}>
                {busy === "pause" ? <Spinner size={16} /> : <IconPlay size={16} />} {t("resume")}
              </button>
            ) : missing > 0 ? (
              <button type="button" class="btn btn-lg" onClick={() => queue("missing")} disabled={!!busy}>
                {busy === "missing" ? <Spinner size={16} /> : <IconDownload size={16} />}
                {t("downloadMissingN", { n: fmtNum(missing) })}
              </button>
            ) : null}
            <button type="button" class="btn btn-lg" onClick={check} disabled={!!busy} aria-busy={busy === "check"}>
              {busy === "check" ? <Spinner size={16} /> : <IconRefresh size={16} />}
              {busy === "check" ? t("checking") : t("checkNow")}
            </button>
            <Menu
              label={
                <>
                  {busy?.startsWith("export") ? <Spinner size={16} /> : <IconFile size={16} />} {t("exportLabel")}
                </>
              }
              buttonClass="btn btn-lg"
              disabled={!!busy}
              items={[
                { label: t("exportEpub"), icon: <IconOpenBook size={16} />, onSelect: () => exportAs("epub"), disabled: c.done === 0, hint: c.done === 0 ? t("err_no_content") : undefined },
                { label: t("exportTxt"), icon: <IconFile size={16} />, onSelect: () => exportAs("txt"), disabled: c.done === 0 },
              ]}
            />
          </div>
        </div>
      </section>

      <Callouts book={book} chapters={chapters} busy={busy} onQueue={queue} onCheck={check} onResume={() => patch("pause", { paused: false }, t("resumedToast"))} cooling={cooling} />

      <div class="book-layout">
        <div class="book-main">
          <section class="panel" aria-labelledby="progress-title">
            <div class="panel-head">
              <h2 id="progress-title" class="section-title">
                {t("progress")}
              </h2>
              <span class="progress-figure tabnum">
                <b>{fmtNum(c.done)}</b> / {fmtNum(c.total)}
              </span>
            </div>
            <ProgressBar counts={c} thick />
            <Legend counts={c} onPick={pickStatus} active={listFilter} />
            <NowLine bookId={book.id} />
          </section>

          {chapters && chapters.length > 0 ? (
            <section class="panel" aria-labelledby="map-title">
              <div class="panel-head">
                <h2 id="map-title" class="section-title">
                  {t("chapterMap")}
                </h2>
              </div>
              <p class="muted small">{t("chapterMapHint")}</p>
              <ChapterMap chapters={chapters} onPick={jumpTo} />
            </section>
          ) : null}

          <section class="panel panel-chapters" aria-labelledby="chapters-title" ref={listRef}>
            {chapters ? (
              <ChapterList
                book={book}
                chapters={chapters}
                filter={listFilter}
                setFilter={setListFilter}
                flashId={flashId}
                busy={busy}
                onQueue={queueChapter}
                currentId={spot?.chapterId}
              />
            ) : (
              <div class="center-pad">
                <Spinner size={22} label={t("loadingBook")} />
              </div>
            )}
          </section>
        </div>

        <aside class="book-side">
          {book.description ? <About text={book.description} /> : null}

          <section class="panel" aria-label={t("settings")}>
            <Switch
              id="auto-update"
              checked={book.autoUpdate}
              disabled={busy === "auto"}
              label={t("autoUpdate")}
              hint={book.autoUpdate ? t("autoUpdateHintOn") : t("autoUpdateHintOff")}
              onChange={(v) => patch("auto", { autoUpdate: v }, v ? t("autoOnToast") : t("autoOffToast"))}
            />
            <Switch
              id="paused"
              checked={!book.paused}
              disabled={busy === "pause"}
              label={t("downloadsSwitch")}
              hint={book.paused ? t("downloadsHintOff") : t("downloadsHintOn")}
              onChange={(v) => patch("pause", { paused: !v }, v ? t("resumedToast") : t("pausedToast"))}
            />
            <dl class="side-facts">
              <div>
                <dt>{t("added", { t: "" }).trim() || "Added"}</dt>
                <dd>{new Date(book.addedAt).toLocaleDateString(lang.value === "zh" ? "zh-CN" : "en-US")}</dd>
              </div>
              <div>
                <dt>ID</dt>
                <dd class="mono">{book.id}</dd>
              </div>
            </dl>
            {c.failed > 0 ? (
              <button type="button" class="btn btn-block" onClick={() => queue("failed")} disabled={!!busy || book.paused}>
                {busy === "failed" ? <Spinner size={16} /> : <IconRefresh size={16} />} {t("retryFailed", { n: c.failed })}
              </button>
            ) : null}
            <button type="button" class="btn btn-block btn-danger-ghost" onClick={() => setConfirmDelete(true)} disabled={!!busy}>
              <IconTrash size={16} /> {t("deleteBook")}
            </button>
          </section>
        </aside>
      </div>

      <Dialog open={confirmDelete} onClose={() => busy !== "delete" && setConfirmDelete(false)} labelledBy="del-title" class="dialog-confirm">
        <div class="dialog-head">
          <h2 id="del-title">{t("deleteConfirmTitle", { title: book.title })}</h2>
        </div>
        <p>{t("deleteConfirmBody", { n: fmtNum(c.done) })}</p>
        <div class="dialog-foot">
          <button type="button" class="btn btn-ghost" autoFocus onClick={() => setConfirmDelete(false)} disabled={busy === "delete"}>
            {t("cancel")}
          </button>
          <button type="button" class="btn btn-danger" onClick={remove} disabled={busy === "delete"}>
            {busy === "delete" ? <Spinner size={16} /> : <IconTrash size={16} />} {t("deleteConfirm")}
          </button>
        </div>
      </Dialog>
    </main>
  );
}

// ------------------------------------------------------------------ callouts

function Callouts(props: {
  book: Book;
  chapters: Chapter[] | null;
  busy: string | null;
  cooling: boolean;
  onQueue: (s: "missing" | "failed") => void;
  onCheck: () => void;
  onResume: () => void;
}) {
  const { book, chapters, busy } = props;
  const c = book.counts;
  const failedReasons = useMemo(() => {
    if (!chapters || c.failed === 0) return [];
    const m = new Map<string, { code: string; message: string; n: number }>();
    for (const ch of chapters) {
      if (ch.status !== "failed") continue;
      const code = ch.error?.code ?? "unknown";
      const cur = m.get(code);
      if (cur) cur.n++;
      else m.set(code, { code, message: ch.error?.message ?? "", n: 1 });
    }
    return Array.from(m.values()).sort((a, b) => b.n - a.n);
  }, [chapters, c.failed]);

  return (
    <div class="callouts">
      {book.paused ? (
        <div class="callout callout-paused">
          <IconPause size={18} />
          <div>
            <b>{t("statusPaused")}</b>
            <div>{t("pausedBanner")}</div>
          </div>
          <button type="button" class="btn btn-sm" onClick={props.onResume} disabled={!!busy}>
            <IconPlay size={14} /> {t("resume")}
          </button>
        </div>
      ) : null}
      {book.lastCheckError ? (
        <div class="callout callout-error">
          <IconAlert size={18} />
          <div>
            <b>{t("checkErrorTitle")}</b>
            <div class="callout-detail">{book.lastCheckError}</div>
          </div>
          <button type="button" class="btn btn-sm" onClick={props.onCheck} disabled={!!busy || props.cooling}>
            {busy === "check" ? <Spinner size={14} /> : <IconRefresh size={14} />} {t("retry")}
          </button>
        </div>
      ) : null}
      {c.failed > 0 ? (
        <div class="callout callout-error">
          <IconAlert size={18} />
          <div>
            <b>{t("statusFailed", { n: c.failed })}</b>
            {failedReasons.length > 0 ? (
              <ul class="reason-list">
                {failedReasons.map((r) => (
                  <li key={r.code}>
                    <span class="reason-n tabnum">{r.n}×</span> {reasonText(r.code, r.message)}
                  </li>
                ))}
              </ul>
            ) : (
              <div>{t("stHelp_failed")}</div>
            )}
          </div>
          <button type="button" class="btn btn-sm" onClick={() => props.onQueue("failed")} disabled={!!busy || book.paused}>
            {busy === "failed" ? <Spinner size={14} /> : <IconRefresh size={14} />} {t("retryFailed", { n: c.failed })}
          </button>
        </div>
      ) : null}
      {c.pending > 0 && !book.paused ? (
        <div class="callout callout-info">
          <IconClock size={18} />
          <div>
            <b>{t("statusPending", { n: c.pending })}</b>
            <div>{t("stHelp_pending")}</div>
          </div>
          <button type="button" class="btn btn-sm" onClick={() => props.onQueue("missing")} disabled={!!busy}>
            {busy === "missing" ? <Spinner size={14} /> : <IconDownload size={14} />} {t("downloadMissing")}
          </button>
        </div>
      ) : null}
    </div>
  );
}

function reasonText(code: string, message: string): string {
  const key = `err_${code}`;
  const known = t(key as Key);
  if (known && known !== key) return message ? `${known} (${message})` : known;
  return message || code;
}

// ------------------------------------------------------------------ now downloading

function NowLine(props: { bookId: string }) {
  const nd = nowDownloading.value;
  if (!nd || nd.bookId !== props.bookId) return null;
  return (
    <p class="nowline" role="status">
      <Spinner size={12} /> <span class="muted">{t("activityNow")}</span> {nd.chapter.title}
    </p>
  );
}

// ------------------------------------------------------------------ about

function About(props: { text: string }) {
  const [open, setOpen] = useState(false);
  const long = props.text.length > 160;
  return (
    <section class="panel about" aria-labelledby="about-title">
      <h2 id="about-title" class="section-title">
        {t("about")}
      </h2>
      <p class={cx("about-text", long && !open && "is-clamped")}>{props.text}</p>
      {long ? (
        <button type="button" class="linklike" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? t("showLess") : t("showMore")}
        </button>
      ) : null}
    </section>
  );
}

// ------------------------------------------------------------------ chapter map

function ChapterMap(props: { chapters: Chapter[]; onPick: (c: Chapter) => void }) {
  const { chapters } = props;
  const [hover, setHover] = useState<Chapter | null>(null);
  const pick = (e: Event) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-i]");
    if (!el) return;
    const ch = chapters[Number(el.dataset.i)];
    if (ch) props.onPick(ch);
  };
  const over = (e: Event) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-i]");
    setHover(el ? chapters[Number(el.dataset.i)] ?? null : null);
  };
  return (
    <div class="chmap-wrap">
      {/* Visual overview for pointer users; the chapter list below is the accessible equivalent. */}
      <div class={cx("chmap", chapters.length > 800 && "chmap-dense")} onClick={pick} onPointerOver={over} onPointerLeave={() => setHover(null)} aria-hidden="true">
        {chapters.map((ch, i) => (
          <i key={ch.id} data-i={i} class={`st-${ch.status}`} />
        ))}
      </div>
      <div class="chmap-tip" aria-hidden="true">
        {hover ? (
          <>
            <span class={cx("sdot", `st-${hover.status}`)} /> <b>{hover.title}</b> · {t(`st_${hover.status}` as Key)}
            {hover.error ? <span class="muted"> · {reasonText(hover.error.code, "")}</span> : null}
          </>
        ) : (
          "\u00a0"
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ chapter list

const PAGE = 200;
const LIST_FILTERS: ListFilter[] = ["all", "done", "queued", "pending", "failed"];

function ChapterList(props: {
  book: Book;
  chapters: Chapter[];
  filter: ListFilter;
  setFilter: (f: ListFilter) => void;
  flashId: string | null;
  busy: string | null;
  onQueue: (c: Chapter) => void;
  currentId?: string;
}) {
  const { book, chapters, filter } = props;
  const [q, setQ] = useState("");
  const [limit, setLimit] = useState(PAGE);
  const sentinel = useRef<HTMLLIElement>(null);
  const counts = book.counts;
  useEffect(() => setLimit(PAGE), [filter, q]);

  const visible = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const num = /^\d+$/.test(needle) ? Number(needle) : null;
    return chapters.filter((ch) => {
      if (filter !== "all") {
        if (filter === "queued" ? ch.status !== "queued" && ch.status !== "downloading" : ch.status !== filter) return false;
      }
      if (!needle) return true;
      if (num != null && ch.order + 1 === num) return true;
      return ch.title.toLowerCase().includes(needle);
    });
  }, [chapters, filter, q]);

  const n = (f: ListFilter) => (f === "all" ? counts.total : f === "queued" ? counts.queued + counts.downloading : counts[f]);

  // Make sure a chapter we jump to is rendered.
  useEffect(() => {
    if (!props.flashId) return;
    const i = visible.findIndex((c) => c.id === props.flashId);
    if (i >= limit) setLimit(i + PAGE);
  }, [props.flashId]);

  // Grow the rendered window as the reader scrolls near the end.
  useEffect(() => {
    const el = sentinel.current;
    if (!el || limit >= visible.length || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) setLimit((l) => l + PAGE);
      },
      { rootMargin: "600px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [limit, visible.length]);

  let lastVolume: string | null = null;
  const multiVolume = useMemo(() => new Set(chapters.map((c) => c.volume)).size > 1, [chapters]);
  const lang_ = lang.value; // re-render rows on language change

  return (
    <>
      <div class="panel-head panel-head-wrap">
        <h2 id="chapters-title" class="section-title">
          {t("chapters")}
        </h2>
        <div class="search search-sm">
          <IconSearch size={15} />
          <input
            type="search"
            value={q}
            placeholder={t("findChapter")}
            aria-label={t("findChapter")}
            onInput={(e) => setQ((e.currentTarget as HTMLInputElement).value)}
          />
          {q ? (
            <button type="button" class="icon-btn icon-btn-sm" aria-label={t("close")} onClick={() => setQ("")}>
              <IconX size={14} />
            </button>
          ) : null}
        </div>
      </div>
      <div class="tabs" role="group" aria-label={t("chapters")}>
        {LIST_FILTERS.map((f) =>
          f === "all" || n(f) > 0 || filter === f ? (
            <button
              key={f}
              type="button"
              class={cx("tab", filter === f && "is-on")}
              aria-pressed={filter === f}
              onClick={() => props.setFilter(f)}
            >
              {f !== "all" ? <span class={cx("sdot", `st-${f}`)} aria-hidden="true" /> : null}
              {f === "all" ? t("chapterFilterAll") : t(`st_${f}` as Key)}
              <span class="tab-count">{fmtNum(n(f))}</span>
            </button>
          ) : null,
        )}
      </div>
      {visible.length === 0 ? (
        <p class="no-match">{t("noChaptersMatch")}</p>
      ) : (
        <ol class="chlist">
          {visible.slice(0, limit).map((ch) => {
            const showVol = multiVolume && ch.volume !== lastVolume;
            lastVolume = ch.volume;
            return (
              <Fragment key={ch.id}>
                {showVol ? (
                  <li key={`vol-${ch.volume}-${ch.id}`} class="chvol" aria-hidden="false">
                    {ch.volume || t("volumeDefault")}
                  </li>
                ) : null}
                <ChapterRow
                  key={ch.id}
                  bookId={book.id}
                  ch={ch}
                  flash={props.flashId === ch.id}
                  busy={props.busy === `ch-${ch.id}`}
                  disabled={!!props.busy}
                  paused={book.paused}
                  current={props.currentId === ch.id}
                  onQueue={props.onQueue}
                  lang={lang_}
                />
              </Fragment>
            );
          })}
          {limit < visible.length ? (
            <li ref={sentinel} class="chmore">
              <button type="button" class="btn btn-sm" onClick={() => setLimit(visible.length)}>
                {t("showAllChapters", { n: fmtNum(visible.length) })}
              </button>
            </li>
          ) : null}
        </ol>
      )}
    </>
  );
}

interface RowProps {
  bookId: string;
  ch: Chapter;
  flash: boolean;
  busy: boolean;
  disabled: boolean;
  paused: boolean;
  current: boolean;
  lang: string;
  onQueue: (c: Chapter) => void;
}

/** Rows re-render only when their own chapter or flags change (lists can be thousands long). */
class ChapterRow extends Component<RowProps> {
  shouldComponentUpdate(next: RowProps) {
    const p = this.props;
    return (
      next.ch !== p.ch ||
      next.flash !== p.flash ||
      next.busy !== p.busy ||
      next.disabled !== p.disabled ||
      next.paused !== p.paused ||
      next.current !== p.current ||
      next.lang !== p.lang
    );
  }

  render() {
    const { ch, bookId, busy, disabled, paused } = this.props;
    const s = ch.status;
    const num = <span class="ch-num tabnum">{ch.order + 1}</span>;
    const title = (
      <span class="ch-title">
        {ch.title}
        {this.props.current ? <span class="ch-current" title={t("continueReading")} /> : null}
      </span>
    );
    const meta = (
      <span class="ch-meta">
        <span class={cx("ch-status", `st-text-${s}`)}>
          {s === "downloading" ? <Spinner size={11} /> : s === "done" ? <IconCheck size={12} /> : <span class={cx("sdot", `st-${s}`)} />}
          {s === "done" ? <span class="sr-only">{t("st_done")}</span> : t(`st_${s}` as Key)}
        </span>
        {ch.wordCount && s === "done" ? <span class="muted tabnum">{t("readerWords", { n: fmtNum(ch.wordCount) })}</span> : null}
        {ch.attempts > 1 && (s === "failed" || s === "queued") ? <span class="muted">{t("attempts", { n: ch.attempts })}</span> : null}
      </span>
    );
    const err = ch.error && s !== "done" ? <span class="ch-error">{reasonText(ch.error.code, ch.error.message)}</span> : null;

    let action = null;
    if (s === "failed" || s === "pending") {
      action = (
        <button type="button" class="btn btn-sm" onClick={() => this.props.onQueue(ch)} disabled={disabled || paused} title={paused ? t("err_book_paused") : undefined}>
          {busy ? <Spinner size={13} /> : <IconDownload size={14} />}
          {s === "failed" ? t("chapterRetry") : t("chapterDownload")}
        </button>
      );
    } else if (s === "done") {
      action = (
        <button
          type="button"
          class="icon-btn icon-btn-sm ch-redl"
          onClick={() => this.props.onQueue(ch)}
          disabled={disabled || paused}
          aria-label={`${t("chapterRedownload")}: ${ch.title}`}
          title={t("chapterRedownload")}
        >
          {busy ? <Spinner size={13} /> : <IconRefresh size={14} />}
        </button>
      );
    }

    return (
      <li id={`ch-${ch.id}`} class={cx("chrow", `chrow-${s}`, this.props.flash && "is-flash", this.props.current && "is-current")}>
        {s === "done" ? (
          <a href={readerPath(bookId, ch.id)} class="chrow-main" onClick={onLinkClick}>
            {num}
            {title}
            {meta}
          </a>
        ) : (
          <div class="chrow-main">
            {num}
            <span class="ch-stack">
              {title}
              {err}
            </span>
            {meta}
          </div>
        )}
        <span class="chrow-act">{action}</span>
      </li>
    );
  }
}


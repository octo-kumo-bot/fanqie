import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { Book } from "../api";
import { Cover, Empty, ProgressBar, Spinner } from "../components/ui";
import { IconAlert, IconAuto, IconCheck, IconClock, IconCompass, IconOpenBook, IconPause, IconPlus, IconSearch, IconStar, IconX, Logo } from "../components/Icons";
import { errorText, fmtNum, fmtWords, relTime, t } from "../i18n";
import { reading, shelfSort, type SortKey } from "../prefs";
import { bookPath, onLinkClick, readerPath, restoreScroll } from "../router";
import { bookList, booksError, booksLoaded, loadBooks, queueTotals } from "../store";
import { openAdd } from "../ui-state";
import { bookState, cx, needsAttention, percent } from "../util";

type Filter = "all" | "active" | "attention" | "paused" | "complete";

const FILTERS: Array<{ key: Filter; label: () => string; test: (b: Book) => boolean }> = [
  { key: "all", label: () => t("filterAll"), test: () => true },
  {
    key: "active",
    label: () => t("filterActive"),
    test: (b) => !b.paused && (b.counts.queued > 0 || b.counts.downloading > 0),
  },
  { key: "attention", label: () => t("filterAttention"), test: needsAttention },
  { key: "paused", label: () => t("filterPaused"), test: (b) => b.paused },
  { key: "complete", label: () => t("filterComplete"), test: (b) => bookState(b) === "complete" },
];

function sortBooks(list: Book[], key: SortKey): Book[] {
  const out = list.slice();
  switch (key) {
    case "recent":
      return out.sort((a, b) => b.addedAt - a.addedAt);
    case "updated":
      return out.sort((a, b) => b.updatedAt - a.updatedAt);
    case "title":
      return out.sort((a, b) => a.title.localeCompare(b.title, "zh-Hans-CN"));
    case "progress":
      return out.sort((a, b) => percent(b) - percent(a));
  }
}

export function Library() {
  const loaded = booksLoaded.value;
  const err = booksError.value;
  const all = bookList.value;
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);

  useEffect(() => {
    document.title = t("brand");
  });

  useEffect(() => {
    if (loaded) restoreScroll();
  }, [loaded]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "/" && !isTyping(e) && !document.querySelector("dialog[open]")) {
        e.preventDefault();
        search.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const counts = useMemo(() => {
    const c: Record<Filter, number> = { all: 0, active: 0, attention: 0, paused: 0, complete: 0 };
    for (const b of all) for (const f of FILTERS) if (f.test(b)) c[f.key]++;
    return c;
  }, [all]);

  const visible = useMemo(() => {
    const f = FILTERS.find((x) => x.key === filter)!;
    const q = query.trim().toLowerCase();
    const list = all.filter((b) => f.test(b) && (!q || b.title.toLowerCase().includes(q) || b.author.toLowerCase().includes(q)));
    return sortBooks(list, shelfSort.value);
  }, [all, filter, query, shelfSort.value]);

  if (!loaded) {
    if (err) {
      return (
        <main id="main" class="page">
          <Empty icon={<IconAlert size={28} />} title={t("libraryLoadFailed")}>
            <p class="muted">{errorText(err)}</p>
            <button class="btn btn-primary" onClick={() => void loadBooks()}>
              {t("retry")}
            </button>
          </Empty>
        </main>
      );
    }
    return (
      <main id="main" class="page" aria-busy="true">
        <div class="lib-head">
          <div class="skeleton skeleton-title" />
        </div>
        <div class="shelf" aria-label={t("loadingLibrary")}>
          {Array.from({ length: 8 }, (_, i) => (
            <div key={i} class="book-card is-skeleton">
              <div class="cover cover-md skeleton" />
              <div class="skeleton skeleton-line" />
              <div class="skeleton skeleton-line short" />
            </div>
          ))}
        </div>
      </main>
    );
  }

  if (all.length === 0) return <EmptyShelf />;

  const totals = all.reduce(
    (acc, b) => {
      acc.chapters += b.counts.done;
      acc.words += b.wordCount;
      return acc;
    },
    { chapters: 0, words: 0 },
  );
  const q = queueTotals.value;

  return (
    <main id="main" class="page">
      <section class="lib-head">
        <div class="lib-title">
          <h1>{t("navLibrary")}</h1>
          <dl class="stats">
            <div>
              <dt>{t("statBooks")}</dt>
              <dd>{fmtNum(all.length)}</dd>
            </div>
            <div>
              <dt>{t("statChapters")}</dt>
              <dd>{fmtNum(totals.chapters)}</dd>
            </div>
            <div>
              <dt>{t("statWords")}</dt>
              <dd>{fmtWords(totals.words)}</dd>
            </div>
            <div>
              <dt>{t("statQueue")}</dt>
              <dd class={cx(q.active > 0 && "is-live")}>{fmtNum(q.active)}</dd>
            </div>
          </dl>
        </div>
      </section>

      <ContinueShelf books={all} />

      <section class="lib-toolbar" aria-label={t("navLibrary")}>
        <div class="chips" role="group" aria-label={t("navLibrary")}>
          {FILTERS.map((f) =>
            f.key === "all" || counts[f.key] > 0 || filter === f.key ? (
              <button
                key={f.key}
                type="button"
                class={cx("chip", filter === f.key && "is-on", f.key === "attention" && counts.attention > 0 && "chip-warn")}
                aria-pressed={filter === f.key}
                onClick={() => setFilter(f.key)}
              >
                {f.label()} <span class="chip-count">{counts[f.key]}</span>
              </button>
            ) : null,
          )}
        </div>
        <div class="lib-tools">
          <div class="search">
            <IconSearch size={16} />
            <input
              ref={search}
              type="search"
              value={query}
              placeholder={t("searchShelf")}
              aria-label={t("searchShelf")}
              aria-keyshortcuts="/"
              onInput={(e) => setQuery((e.currentTarget as HTMLInputElement).value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setQuery("");
                  (e.currentTarget as HTMLInputElement).blur();
                }
              }}
            />
            {query ? (
              <button type="button" class="icon-btn icon-btn-sm" aria-label={t("close")} onClick={() => setQuery("")}>
                <IconX size={14} />
              </button>
            ) : (
              <kbd class="search-kbd" aria-hidden="true">/</kbd>
            )}
          </div>
          <label class="select">
            <span class="sr-only">{t("sortLabel")}</span>
            <select value={shelfSort.value} onChange={(e) => (shelfSort.value = (e.currentTarget as HTMLSelectElement).value as SortKey)}>
              <option value="recent">{t("sortRecent")}</option>
              <option value="updated">{t("sortUpdated")}</option>
              <option value="title">{t("sortTitle")}</option>
              <option value="progress">{t("sortProgress")}</option>
            </select>
          </label>
        </div>
      </section>

      {visible.length === 0 ? (
        <p class="no-match">{t("noMatches")}</p>
      ) : (
        <ul class="shelf" role="list">
          {visible.map((b) => (
            <li key={b.id}>
              <BookCard book={b} />
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}

function isTyping(e: KeyboardEvent): boolean {
  const el = e.target as HTMLElement;
  return !!el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
}

function StateLine(props: { book: Book }) {
  const b = props.book;
  const s = bookState(b);
  const c = b.counts;
  switch (s) {
    case "downloading":
      return (
        <span class="state state-downloading">
          <Spinner size={11} /> {t("statusDownloading")}
        </span>
      );
    case "queued":
      return (
        <span class="state state-queued">
          <IconClock size={13} /> {t("statusQueued")}
        </span>
      );
    case "paused":
      return (
        <span class="state state-paused">
          <IconPause size={13} /> {t("statusPaused")}
        </span>
      );
    case "failed":
      return (
        <span class="state state-failed">
          <IconAlert size={13} /> {t("statusFailed", { n: c.failed })}
        </span>
      );
    case "checkError":
      return (
        <span class="state state-failed">
          <IconAlert size={13} /> {t("statusCheckError")}
        </span>
      );
    case "pending":
      return (
        <span class="state state-pending">
          <IconClock size={13} /> {t("statusPending", { n: c.pending })}
        </span>
      );
    case "empty":
      return <span class="state">{t("statusEmpty")}</span>;
    case "complete":
      return (
        <span class="state state-done">
          <IconCheck size={13} /> {t("statusComplete")}
        </span>
      );
  }
}

export function BookCard(props: { book: Book }) {
  const b = props.book;
  return (
    <a href={bookPath(b.id)} class={cx("book-card", b.paused && "is-paused")} onClick={onLinkClick}>
      <div class="book-card-cover">
        <Cover book={b} />
        {b.serialStatus === "completed" || b.serialStatus === "ongoing" ? (
          <span class={cx("ribbon", `ribbon-${b.serialStatus}`)}>{t(`serial_${b.serialStatus}`)}</span>
        ) : null}
        {b.score ? (
          <span class="cover-score" aria-label={t("scoreAria", { n: b.score.toFixed(1) })}>
            <IconStar size={11} />
            <span aria-hidden="true">{b.score.toFixed(1)}</span>
          </span>
        ) : null}
      </div>
      <div class="book-card-body">
        <h3 class="book-card-title">{b.title || b.id}</h3>
        <p class="book-card-author">{b.author || t("unknownAuthor")}</p>
        <ProgressBar counts={b.counts} />
        <div class="book-card-meta">
          <StateLine book={b} />
          <span class="tabnum muted">{t("chaptersShort", { done: fmtNum(b.counts.done), total: fmtNum(b.counts.total) })}</span>
        </div>
        {b.autoUpdate ? (
          <span class="book-card-auto" title={t("autoUpdateHintOn")}>
            <IconAuto size={12} /> {t("autoUpdateOn")}
          </span>
        ) : null}
      </div>
    </a>
  );
}

function ContinueShelf(props: { books: Book[] }) {
  const spots = reading.value;
  const items = props.books
    .filter((b) => spots[b.id])
    .sort((a, b) => spots[b.id].at - spots[a.id].at)
    .slice(0, 4);
  if (items.length === 0) return null;
  return (
    <section class="continue" aria-labelledby="continue-title">
      <h2 id="continue-title" class="section-title">
        {t("continueReading")}
      </h2>
      <ul class="continue-list" role="list">
        {items.map((b) => {
          const s = spots[b.id];
          const pct = b.counts.total > 0 ? Math.round(((s.order + s.ratio) / b.counts.total) * 100) : 0;
          return (
            <li key={b.id}>
              <a href={readerPath(b.id, s.chapterId)} class="continue-card" onClick={onLinkClick}>
                <Cover book={b} size="sm" />
                <div class="continue-body">
                  <span class="continue-title">{b.title}</span>
                  <span class="continue-ch">{s.title}</span>
                  <span class="continue-meta">
                    <span class="minibar" aria-hidden="true">
                      <span style={{ width: `${pct}%` }} />
                    </span>
                    <span class="muted tabnum">{pct}% · {relTime(s.at)}</span>
                  </span>
                </div>
                <IconOpenBook size={18} class="continue-icon" />
              </a>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function EmptyShelf() {
  return (
    <main id="main" class="page page-empty">
      <div class="hero-empty">
        <div class="hero-art" aria-hidden="true">
          <div class="hero-book b1" />
          <div class="hero-book b2" />
          <div class="hero-book b3" />
          <div class="hero-logo">
            <Logo size={64} />
          </div>
        </div>
        <h1>{t("libraryEmptyTitle")}</h1>
        <p class="hero-lead">{t("libraryEmptyBody")}</p>
        <div class="hero-ctas">
          <button type="button" class="btn btn-primary btn-lg" onClick={() => openAdd()}>
            <IconPlus /> {t("libraryEmptyCta")}
          </button>
          <a href="/discover" class="btn btn-lg" onClick={onLinkClick}>
            <IconCompass size={18} /> {t("navDiscover")}
          </a>
        </div>
        <p class="muted small">{t("libraryEmptyTip")}</p>
      </div>
    </main>
  );
}

import { signal } from "@preact/signals";
import type { ComponentChildren } from "preact";
import { api, ApiError, type DiscoverBook } from "../api";
import { errorText, fmtCompact, fmtNum, fmtWords, t, type Key } from "../i18n";
import { addDefaults } from "../prefs";
import { bookPath, discoverBookPath, navigate, onLinkClick } from "../router";
import { books, booksLoaded, putBook } from "../store";
import { cx } from "../util";
import { IconAlert, IconCheck, IconPlus, IconStar } from "./Icons";
import { Cover, Empty, Spinner, toast } from "./ui";

// ------------------------------------------------------------------ score

export function Score(props: { score: number | null; size?: "sm" | "lg" }) {
  if (props.score == null) {
    return <span class={cx("score", "is-none", props.size === "lg" && "score-lg")}>{t("scoreNone")}</span>;
  }
  const value = props.score.toFixed(1);
  return (
    <span class={cx("score", props.size === "lg" && "score-lg")} aria-label={t("scoreAria", { n: value })}>
      <IconStar size={props.size === "lg" ? 18 : 12} />
      <b aria-hidden="true">{value}</b>
    </span>
  );
}

export function readersText(n: number): string {
  return t("readers", { n: fmtCompact(n) });
}

// ------------------------------------------------------------------ add to library

const adding = signal<Record<string, true>>({});

export function isInLibrary(book: Pick<DiscoverBook, "id" | "inLibrary">): boolean {
  return !!books.value[book.id] || (!booksLoaded.value && book.inLibrary);
}

export async function addToLibrary(book: Pick<DiscoverBook, "id" | "title">): Promise<void> {
  if (adding.value[book.id]) return;
  adding.value = { ...adding.value, [book.id]: true };
  try {
    const opts = addDefaults.value;
    const res = await api.addBook(book.id, opts.autoUpdate, opts.startDownload);
    putBook(res.book);
    toast("success", t("addedToLibrary", { title: res.book.title || book.title }), {
      action: { label: t("open"), run: () => navigate(bookPath(res.book.id)) },
    });
  } catch (err) {
    const e = err as ApiError;
    toast("error", errorText(err), { detail: e?.message && e.code !== "network_error" ? e.message : undefined });
  } finally {
    const { [book.id]: _done, ...rest } = adding.value;
    adding.value = rest;
  }
}

export function AddButton(props: { book: Pick<DiscoverBook, "id" | "title" | "inLibrary">; size?: "sm" | "lg"; compact?: boolean }) {
  const { book } = props;
  const busy = !!adding.value[book.id];
  const lg = props.size === "lg";
  if (isInLibrary(book)) {
    return (
      <a href={bookPath(book.id)} class={cx("btn", lg ? "btn-lg" : "btn-sm", "btn-inlib")} onClick={onLinkClick}>
        <IconCheck size={lg ? 18 : 14} />
        <span class={cx(props.compact && "btn-label-compact")}>{lg ? t("openInLibrary") : t("inLibrary")}</span>
      </a>
    );
  }
  return (
    <button
      type="button"
      class={cx("btn", lg ? "btn-lg btn-primary" : "btn-sm btn-add-lib")}
      onClick={() => void addToLibrary(book)}
      disabled={busy}
      aria-busy={busy}
      aria-label={props.compact ? `${t("addToLibrary")}: ${book.title}` : undefined}
    >
      {busy ? <Spinner size={lg ? 16 : 13} /> : <IconPlus size={lg ? 18 : 14} />}
      <span class={cx(props.compact && "btn-label-compact")}>
        {busy ? t("addingToLibrary") : lg ? t("addToLibrary") : t("addToLibraryShort")}
      </span>
    </button>
  );
}

// ------------------------------------------------------------------ rows

function RankChange(props: { n: number | undefined }) {
  const n = props.n ?? 0;
  if (n === 0) return null;
  const up = n > 0;
  return (
    <span class={cx("rank-move", up ? "is-up" : "is-down")} title={up ? t("rankUp", { n }) : t("rankDown", { n: -n })}>
      <span aria-hidden="true">{up ? "▲" : "▼"}</span>
      <span class="sr-only">{up ? t("rankUp", { n }) : t("rankDown", { n: -n })}</span>
      <span aria-hidden="true">{Math.abs(n)}</span>
    </span>
  );
}

export function BookRow(props: { book: DiscoverBook; ranked?: boolean }) {
  const b = props.book;
  const meta = [b.author, b.category, b.serialStatus !== "unknown" ? t(`serial_${b.serialStatus}` as Key) : "", b.wordCount ? t("words", { n: fmtWords(b.wordCount) }) : ""].filter(Boolean);
  const tags = b.tags.filter((x) => x !== b.category).slice(0, 3);
  return (
    <li class={cx("drow", props.ranked && "is-ranked")}>
      <a href={discoverBookPath(b.id)} class="drow-main" onClick={onLinkClick}>
        {props.ranked && b.rank ? (
          <span class={cx("drow-rank", b.rank <= 3 && `top-${b.rank}`)} aria-label={`#${b.rank}`}>
            {b.rank}
          </span>
        ) : null}
        <Cover book={b} size="sm" />
        <div class="drow-body">
          <h3 class="drow-title">{b.title}</h3>
          <p class="drow-meta">
            {meta.map((m, i) => (
              <span key={i}>{m}</span>
            ))}
          </p>
          {b.abstract ? <p class="drow-abstract">{b.abstract}</p> : null}
          <p class="drow-stats">
            <Score score={b.score} />
            {b.readCount > 0 ? <span class="drow-readers">{readersText(b.readCount)}</span> : null}
            {props.ranked ? <RankChange n={b.rankChange} /> : null}
            {tags.map((tag) => (
              <span key={tag} class="mini-tag">
                {tag}
              </span>
            ))}
          </p>
        </div>
      </a>
      <div class="drow-side">
        <AddButton book={b} compact />
      </div>
    </li>
  );
}

function SkeletonRows(props: { n?: number }) {
  return (
    <ul class="drows" aria-hidden="true">
      {Array.from({ length: props.n ?? 6 }, (_, i) => (
        <li key={i} class="drow is-skeleton">
          <div class="drow-main">
            <div class="cover cover-sm skeleton" />
            <div class="drow-body">
              <div class="skeleton skeleton-line" style={{ width: "45%", height: "18px" }} />
              <div class="skeleton skeleton-line short" />
              <div class="skeleton skeleton-line" />
            </div>
          </div>
        </li>
      ))}
    </ul>
  );
}

export interface ListState {
  items: DiscoverBook[];
  nextOffset: number | null;
  loading: boolean;
  error?: ApiError;
  reload: () => void;
  loadMore: () => void;
  loadingMore: boolean;
  moreError?: ApiError;
}

export function LoadError(props: { error: ApiError; onRetry: () => void }) {
  return (
    <Empty icon={<IconAlert size={28} />} title={t("discoverLoadFailed")}>
      <p class="muted">{errorText(props.error)}</p>
      <button type="button" class="btn btn-primary" onClick={props.onRetry}>
        {t("retry")}
      </button>
    </Empty>
  );
}

export function BookList(props: { list: ListState; ranked?: boolean; empty: ComponentChildren; label: string }) {
  const { list } = props;
  if (list.loading) {
    return (
      <div aria-busy="true">
        <span class="sr-only">{t("loadingMore")}</span>
        <SkeletonRows />
      </div>
    );
  }
  if (list.error) return <LoadError error={list.error} onRetry={list.reload} />;
  if (list.items.length === 0) return <>{props.empty}</>;
  return (
    <>
      <ul class="drows" aria-label={props.label}>
        {list.items.map((b) => (
          <BookRow key={b.id} book={b} ranked={props.ranked} />
        ))}
      </ul>
      <div class="drows-foot">
        {list.moreError ? (
          <p class="muted small">
            {errorText(list.moreError)}{" "}
            <button type="button" class="linklike" onClick={list.loadMore}>
              {t("retry")}
            </button>
          </p>
        ) : list.nextOffset !== null ? (
          <button type="button" class="btn" onClick={list.loadMore} disabled={list.loadingMore} aria-busy={list.loadingMore}>
            {list.loadingMore ? <Spinner size={14} /> : null}
            {list.loadingMore ? t("loadingMore") : t("loadMore")}
          </button>
        ) : (
          <p class="muted small">
            {t("endOfList")} · {fmtNum(list.items.length)}
          </p>
        )}
      </div>
    </>
  );
}

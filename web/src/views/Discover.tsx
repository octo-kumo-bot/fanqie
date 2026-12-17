import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { api, type CategoryEntry, type FilterOption, type Gender, type RankType, type Suggestion } from "../api";
import { BookList, LoadError } from "../components/Discovery";
import { IconCompass, IconGrid, IconSearch, IconTrophy, IconUser, IconBook, IconX } from "../components/Icons";
import { Empty, Spinner } from "../components/ui";
import { usePagedList, useRemote } from "../discover-data";
import { fmtDateTime, hasKey, lang, t, type Key } from "../i18n";
import { discoverPrefs, rememberSearch } from "../prefs";
import { categoryPath, discoverBookPath, navigate, onLinkClick, query, restoreScroll, searchPath } from "../router";
import { cx } from "../util";

type Tab = "ranks" | "categories" | "search";

function isTyping(el: EventTarget | null): boolean {
  const e = el as HTMLElement | null;
  return !!e && (e.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(e.tagName));
}

/** Restore the scroll position once a list has rendered (back/forward only). */
function useRestoreScroll(ready: boolean) {
  const done = useRef(false);
  useEffect(() => {
    if (ready && !done.current) {
      done.current = true;
      restoreScroll();
    }
  }, [ready]);
}

// ------------------------------------------------------------------ shell

function DiscoverShell(props: { tab: Tab; q?: string; children: ComponentChildren }) {
  useEffect(() => {
    document.title = `${t("discoverTitle")} · ${t("brand")}`;
  }, [lang.value]);
  const tabs: Array<{ key: Tab; href: string; label: string; icon: ComponentChildren }> = [
    { key: "ranks", href: "/discover", label: t("tabRanks"), icon: <IconTrophy size={17} /> },
    { key: "categories", href: "/discover/categories", label: t("tabCategories"), icon: <IconGrid size={17} /> },
  ];
  return (
    <main id="main" class="page page-discover">
      <section class="disc-head">
        <div class="disc-title">
          <h1>
            <IconCompass size={30} class="disc-title-icon" /> {t("discoverTitle")}
          </h1>
          <p class="muted">{t("discoverLead")}</p>
        </div>
        <SearchBox key={props.q ?? ""} initial={props.q ?? ""} />
      </section>
      <nav class="disc-tabs" aria-label={t("discoverTitle")}>
        {tabs.map((tab) => (
          <a
            key={tab.key}
            href={tab.href}
            class={cx("disc-tab", props.tab === tab.key && "is-on")}
            aria-current={props.tab === tab.key ? "page" : undefined}
            onClick={onLinkClick}
          >
            {tab.icon}
            {tab.label}
          </a>
        ))}
      </nav>
      {props.children}
    </main>
  );
}

// ------------------------------------------------------------------ search box (combobox)

// ARIA 1.2 combobox on the input itself (Preact's types only allow it alongside a native `list`).
const COMBOBOX_ROLE = { role: "combobox" } as Record<string, string>;

function SearchBox(props: { initial: string }) {
  const [value, setValue] = useState(props.initial);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [suggestions, setSuggestions] = useState<{ q: string; items: Suggestion[] }>({ q: "", items: [] });
  const [suggesting, setSuggesting] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const wrap = useRef<HTMLFormElement>(null);
  const recent = discoverPrefs.value.recent;
  const trimmed = value.trim();

  // "/" focuses the search box anywhere on Discover pages.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "/" && !isTyping(e.target) && !document.querySelector("dialog[open]")) {
        e.preventDefault();
        input.current?.focus();
        input.current?.select();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Debounced suggestions while typing.
  useEffect(() => {
    if (!open || !trimmed || trimmed === props.initial.trim()) {
      setSuggesting(false);
      return;
    }
    const ctrl = new AbortController();
    setSuggesting(true);
    const timer = setTimeout(() => {
      api.discover
        .suggest(trimmed, ctrl.signal)
        .then((items) => setSuggestions({ q: trimmed, items }))
        .catch(() => undefined)
        .finally(() => !ctrl.signal.aborted && setSuggesting(false));
    }, 220);
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [trimmed, open]);

  type Option = { key: string; label: string; kind: "recent" | Suggestion["kind"]; run: () => void };
  const options: Option[] = useMemo(() => {
    if (!trimmed) {
      return recent.map((r) => ({ key: `r-${r}`, label: r, kind: "recent" as const, run: () => go(r) }));
    }
    const items = suggestions.q === trimmed ? suggestions.items : [];
    return items.map((s, i) => ({
      key: `s-${i}-${s.text}`,
      label: s.text,
      kind: s.kind,
      run: () => (s.kind === "title" && s.bookId ? openBook(s.bookId, s.text) : go(s.text)),
    }));
  }, [trimmed, suggestions, recent]);

  const close = () => {
    setOpen(false);
    setActive(-1);
  };
  function go(text: string) {
    const q = text.trim();
    if (!q) return;
    rememberSearch(q);
    setValue(q);
    close();
    input.current?.blur();
    navigate(searchPath(q));
  }
  function openBook(id: string, text: string) {
    rememberSearch(text);
    close();
    input.current?.blur();
    navigate(discoverBookPath(id));
  }

  const showList = open && (options.length > 0 || (!!trimmed && suggesting));
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setOpen(true);
      setActive((i) => (options.length ? (i + 1) % options.length : -1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => (options.length ? (i - 1 + options.length) % options.length : -1));
    } else if (e.key === "Escape") {
      if (open) {
        e.preventDefault();
        close();
      } else if (value) {
        setValue("");
      }
    } else if (e.key === "Enter" && open && active >= 0 && options[active]) {
      e.preventDefault();
      options[active].run();
    }
  };

  return (
    <form
      class="disc-search"
      role="search"
      ref={wrap}
      onSubmit={(e) => {
        e.preventDefault();
        go(value);
      }}
      onFocusOut={(e) => {
        if (!wrap.current?.contains(e.relatedTarget as Node | null)) close();
      }}
    >
      <div class={cx("disc-search-box", showList && "is-open")}>
        <IconSearch size={18} />
        <input
          ref={input}
          type="search"
          enterKeyHint="search"
          value={value}
          maxLength={60}
          placeholder={t("discoverSearchPlaceholder")}
          aria-label={t("discoverSearchLabel")}
          aria-keyshortcuts="/"
          {...COMBOBOX_ROLE}
          aria-autocomplete="list"
          aria-expanded={showList}
          aria-controls="disc-suggest"
          aria-activedescendant={showList && active >= 0 ? `disc-opt-${active}` : undefined}
          autoComplete="off"
          onFocus={() => setOpen(true)}
          onInput={(e) => {
            setValue((e.currentTarget as HTMLInputElement).value);
            setOpen(true);
            setActive(-1);
          }}
          onKeyDown={onKeyDown}
        />
        {value ? (
          <button
            type="button"
            class="icon-btn icon-btn-sm"
            aria-label={t("close")}
            onClick={() => {
              setValue("");
              input.current?.focus();
            }}
          >
            <IconX size={14} />
          </button>
        ) : (
          <kbd class="search-kbd" aria-hidden="true">/</kbd>
        )}
        <button type="submit" class="btn btn-primary btn-sm disc-search-go" disabled={!trimmed}>
          {t("discoverSearchBtn")}
        </button>
      </div>
      {showList ? (
        <div class="disc-suggest">
          {!trimmed ? (
            <div class="disc-suggest-head">
              <span class="eyebrow">{t("discoverRecent")}</span>
              <button
                type="button"
                class="linklike"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => (discoverPrefs.value = { ...discoverPrefs.value, recent: [] })}
              >
                {t("discoverClearRecent")}
              </button>
            </div>
          ) : null}
          <ul id="disc-suggest" role="listbox" aria-label={t("discoverSearchLabel")}>
            {options.map((o, i) => (
              <li
                key={o.key}
                id={`disc-opt-${i}`}
                role="option"
                aria-selected={i === active}
                class={cx("disc-opt", i === active && "is-active")}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setActive(i)}
                onClick={o.run}
              >
                <span class="disc-opt-icon" aria-hidden="true">
                  {o.kind === "title" ? <IconBook size={15} /> : o.kind === "author" ? <IconUser size={15} /> : <IconSearch size={15} />}
                </span>
                <span class="disc-opt-text">{o.label}</span>
                {o.kind === "title" || o.kind === "author" ? (
                  <span class="disc-opt-kind">{o.kind === "title" ? t("suggestTitle") : t("suggestAuthor")}</span>
                ) : null}
              </li>
            ))}
            {options.length === 0 && suggesting ? (
              <li class="disc-opt is-loading" aria-hidden="true">
                <Spinner size={14} />
              </li>
            ) : null}
          </ul>
        </div>
      ) : null}
    </form>
  );
}

// ------------------------------------------------------------------ segmented control

function Segmented<T extends string>(props: {
  label: string;
  value: T;
  options: Array<{ value: T; label: string }>;
  onChange: (v: T) => void;
}) {
  return (
    <div class="seg" role="radiogroup" aria-label={props.label}>
      {props.options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={props.value === o.value}
          class={cx("seg-btn", props.value === o.value && "is-on")}
          onClick={() => props.onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

const genderOptions = () => [
  { value: "male" as Gender, label: t("genderMale") },
  { value: "female" as Gender, label: t("genderFemale") },
];

function asGender(raw: string | null, fallback: Gender): Gender {
  return raw === "male" || raw === "female" ? raw : fallback;
}

// ------------------------------------------------------------------ rankings

export function DiscoverRanks() {
  const q = query.value;
  const prefs = discoverPrefs.value;
  const gender = asGender(q.get("g"), prefs.rankGender);
  const type: RankType = q.get("t") === "new" ? "new" : q.get("t") === "read" ? "read" : prefs.rankType;
  const boards = useRemote("rank-boards", (signal) => api.discover.rankBoards(signal));
  const cats = boards.data?.genders.find((g) => g.gender === gender)?.categories ?? [];
  const wanted = Number(q.get("c")) || prefs.rankCategory[gender];
  const categoryId = cats.some((c) => c.id === wanted) ? wanted : cats[0]?.id;
  const key = boards.data && categoryId ? `rank:${gender}:${type}:${categoryId}` : null;
  const list = usePagedList(key, (offset, signal) => api.discover.rank(gender, type, categoryId!, offset, signal));
  useRestoreScroll(!!list.items.length);

  useEffect(() => {
    if (!categoryId) return;
    const p = discoverPrefs.value;
    if (p.rankGender !== gender || p.rankType !== type || p.rankCategory[gender] !== categoryId) {
      discoverPrefs.value = { ...p, rankGender: gender, rankType: type, rankCategory: { ...p.rankCategory, [gender]: categoryId } };
    }
  }, [gender, type, categoryId]);

  const set = (next: { g?: Gender; t?: RankType; c?: number }) => {
    const g = next.g ?? gender;
    const c = next.c ?? (next.g && next.g !== gender ? discoverPrefs.value.rankCategory[g] : categoryId);
    const params = new URLSearchParams({ g, t: next.t ?? type });
    if (c) params.set("c", String(c));
    navigate(`/discover?${params}`, { replace: true, keepScroll: true });
  };

  const catName = cats.find((c) => c.id === categoryId)?.name ?? "";
  const version = list.meta && "version" in list.meta ? Number((list.meta as { version: string | null }).version) : 0;

  return (
    <DiscoverShell tab="ranks">
      {boards.error ? (
        <LoadError error={boards.error} onRetry={boards.reload} />
      ) : (
        <>
          <section class="disc-controls" aria-label={t("tabRanks")}>
            <div class="disc-controls-row">
              <Segmented label={t("tabRanks")} value={gender} options={genderOptions()} onChange={(g) => set({ g })} />
              <Segmented
                label={t("tabRanks")}
                value={type}
                options={[
                  { value: "read", label: t("rank_read") },
                  { value: "new", label: t("rank_new") },
                ]}
                onChange={(tp) => set({ t: tp })}
              />
            </div>
            <div class="chips chips-scroll" role="group" aria-label={t("rankCategory")}>
              {boards.loading
                ? Array.from({ length: 8 }, (_, i) => <span key={i} class="chip skeleton chip-skel" />)
                : cats.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      class={cx("chip", c.id === categoryId && "is-on")}
                      aria-pressed={c.id === categoryId}
                      onClick={() => set({ c: c.id })}
                    >
                      {c.name}
                    </button>
                  ))}
            </div>
          </section>
          <div class="disc-board-head">
            <h2 class="section-title">
              {t(gender === "male" ? "genderMale" : "genderFemale")} · {t(`rank_${type}` as Key)}
              {catName ? ` · ${catName}` : ""}
            </h2>
            <p class="muted small">
              {t(`rankHint_${type}` as Key)}
              {version > 1_000_000_000 ? ` · ${t("rankAsOf", { t: fmtDateTime(version * 1000) })}` : ""}
            </p>
          </div>
          <BookList
            list={list}
            ranked
            label={catName}
            empty={<p class="no-match">{t("endOfList")}</p>}
          />
        </>
      )}
    </DiscoverShell>
  );
}

// ------------------------------------------------------------------ categories

const GROUPS: CategoryEntry["group"][] = ["theme", "plot", "role", "other"];

export function DiscoverCategories() {
  const gender = asGender(query.value.get("g"), discoverPrefs.value.catGender);
  const dir = useRemote(`categories:${gender}`, (signal) => api.discover.categories(gender, signal));
  useRestoreScroll(!!dir.data);
  useEffect(() => {
    if (discoverPrefs.value.catGender !== gender) discoverPrefs.value = { ...discoverPrefs.value, catGender: gender };
  }, [gender]);
  const grouped = useMemo(() => {
    const out: Record<string, CategoryEntry[]> = {};
    for (const c of dir.data?.categories ?? []) (out[c.group] ??= []).push(c);
    return out;
  }, [dir.data]);

  return (
    <DiscoverShell tab="categories">
      <section class="disc-controls">
        <div class="disc-controls-row">
          <Segmented
            label={t("tabCategories")}
            value={gender}
            options={genderOptions()}
            onChange={(g) => navigate(`/discover/categories?g=${g}`, { replace: true, keepScroll: true })}
          />
        </div>
      </section>
      {dir.error ? (
        <LoadError error={dir.error} onRetry={dir.reload} />
      ) : dir.loading ? (
        <div class="center-pad">
          <Spinner size={22} label={t("loadingMore")} />
        </div>
      ) : (
        GROUPS.filter((g) => grouped[g]?.length).map((g) => (
          <section key={g} class="cat-group" aria-labelledby={`cat-${g}`}>
            <h2 id={`cat-${g}`} class="section-title">
              {t(`catGroup_${g}` as Key)}
            </h2>
            <ul class="cat-grid" role="list">
              {grouped[g].map((c) => (
                <li key={c.id}>
                  <a href={categoryPath(c.id, gender)} class="cat-tile" onClick={onLinkClick}>
                    {c.name}
                  </a>
                </li>
              ))}
            </ul>
          </section>
        ))
      )}
    </DiscoverShell>
  );
}

function filterLabel(kind: "sort" | "status" | "words" | "sub", o: FilterOption): string {
  if (lang.value === "zh" && kind !== "sub") return o.label;
  const key = `f${kind}_${o.value}`;
  return hasKey(key) && (kind !== "sub" || o.value === "0") ? t(key as Key) : o.label;
}

function FilterRow(props: {
  kind: "sort" | "status" | "words" | "sub";
  label: string;
  options: FilterOption[];
  value: string;
  onPick: (v: string) => void;
  collapsible?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  if (props.options.length <= 1) return null;
  const limit = 12;
  const collapsed = props.collapsible && !expanded && props.options.length > limit;
  let shown = collapsed ? props.options.slice(0, limit) : props.options;
  if (collapsed && !shown.some((o) => o.value === props.value)) {
    const cur = props.options.find((o) => o.value === props.value);
    if (cur) shown = [...shown, cur];
  }
  return (
    <div class="frow">
      <span class="frow-label">{props.label}</span>
      <div class="chips" role="group" aria-label={props.label}>
        {shown.map((o) => (
          <button
            key={o.value}
            type="button"
            class={cx("chip chip-sm", o.value === props.value && "is-on")}
            aria-pressed={o.value === props.value}
            onClick={() => props.onPick(o.value)}
          >
            {filterLabel(props.kind, o)}
          </button>
        ))}
        {props.collapsible && props.options.length > limit ? (
          <button type="button" class="linklike frow-more" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            {expanded ? t("filterLess") : t("filterMore")}
          </button>
        ) : null}
      </div>
    </div>
  );
}

export function DiscoverCategory(props: { categoryId: number }) {
  const q = query.value;
  const gender = asGender(q.get("g"), "male");
  const params = {
    sort: q.get("sort") ?? "",
    status: q.get("status") ?? "",
    words: q.get("words") ?? "",
    sub: q.get("sub") ?? "",
  };
  // Remember the filter rows from the unfiltered page so they don't vanish when a filter matches nothing.
  const key = `category:${gender}:${props.categoryId}:${params.sort}:${params.status}:${params.words}:${params.sub}`;
  const list = usePagedList(key, (offset, signal) =>
    api.discover.category(props.categoryId, { gender, offset, ...params }, signal),
  );
  useRestoreScroll(!!list.items.length);
  const lastMeta = useRef(list.meta);
  if (list.meta && list.meta.filters.sort.length > 0) lastMeta.current = list.meta;
  const meta = lastMeta.current;
  const name = meta?.category.name ?? "";
  useEffect(() => {
    if (name) document.title = `${name} · ${t("discoverTitle")} · ${t("brand")}`;
  }, [name, lang.value]);

  const setParam = (k: keyof typeof params, v: string) => {
    const next = new URLSearchParams();
    if (gender === "female") next.set("g", "female");
    const merged = { ...params, [k]: v };
    for (const [pk, pv] of Object.entries(merged)) if (pv) next.set(pk, pv);
    const qs = next.toString();
    navigate(`/discover/categories/${props.categoryId}${qs ? `?${qs}` : ""}`, { replace: true, keepScroll: true });
  };
  const cur = (k: keyof typeof params, opts: FilterOption[] | undefined) => params[k] || opts?.[0]?.value || "";

  return (
    <DiscoverShell tab="categories">
      <a href={`/discover/categories${gender === "female" ? "?g=female" : ""}`} class="crumb" onClick={onLinkClick}>
        ← {t("allCategories")}
      </a>
      <div class="disc-board-head">
        <h2 class="disc-cat-title">{name || "…"}</h2>
        {meta?.category.description ? <p class="muted small">{meta.category.description}</p> : null}
      </div>
      {meta ? (
        <section class="filters" aria-label={t("filterSort")}>
          <FilterRow kind="sort" label={t("filterSort")} options={meta.filters.sort} value={cur("sort", meta.filters.sort)} onPick={(v) => setParam("sort", v)} />
          <FilterRow kind="status" label={t("filterStatus")} options={meta.filters.status} value={cur("status", meta.filters.status)} onPick={(v) => setParam("status", v)} />
          <FilterRow kind="words" label={t("filterWords")} options={meta.filters.words} value={cur("words", meta.filters.words)} onPick={(v) => setParam("words", v)} />
          <FilterRow kind="sub" label={t("filterSub")} options={meta.filters.sub} value={cur("sub", meta.filters.sub)} onPick={(v) => setParam("sub", v)} collapsible />
        </section>
      ) : null}
      <BookList list={list} label={name} empty={<p class="no-match">{t("categoryEmpty")}</p>} />
    </DiscoverShell>
  );
}

// ------------------------------------------------------------------ search results

export function DiscoverSearch() {
  const q = (query.value.get("q") ?? "").trim();
  const list = usePagedList(q ? `search:${q}` : null, (offset, signal) => api.discover.search(q, offset, signal));
  useRestoreScroll(!!list.items.length);
  useEffect(() => {
    if (q) rememberSearch(q);
  }, [q]);
  useEffect(() => {
    if (q) document.title = `${q} · ${t("discoverTitle")} · ${t("brand")}`;
  }, [q, lang.value]);

  return (
    <DiscoverShell tab="search" q={q}>
      {q ? (
        <>
          <div class="disc-board-head">
            <h2 class="section-title">{t("searchResultsFor", { q })}</h2>
          </div>
          <BookList
            list={list}
            label={t("searchResultsFor", { q })}
            empty={
              <Empty icon={<IconSearch size={28} />} title={t("searchNoResults", { q })}>
                <p class="muted">{t("searchTryOther")}</p>
              </Empty>
            }
          />
        </>
      ) : (
        <Empty icon={<IconSearch size={28} />} title={t("discoverSearchLabel")}>
          <p class="muted">{t("searchTryOther")}</p>
        </Empty>
      )}
    </DiscoverShell>
  );
}

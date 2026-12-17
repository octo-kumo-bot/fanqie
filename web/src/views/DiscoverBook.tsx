import { useEffect } from "preact/hooks";
import { api } from "../api";
import { AddButton, LoadError, Score } from "../components/Discovery";
import { IconBack, IconExternal, IconOpenBook, IconUser } from "../components/Icons";
import { Cover, Empty } from "../components/ui";
import { useRemote } from "../discover-data";
import { fmtCompact, fmtDateTime, fmtNum, fmtWords, lang, relTime, t, type Key } from "../i18n";
import { canGoBack, categoryPath, onLinkClick, searchPath } from "../router";
import { cx } from "../util";

export function DiscoverBook(props: { bookId: string }) {
  const remote = useRemote(`book:${props.bookId}`, (signal) => api.discover.book(props.bookId, signal));
  const b = remote.data;
  useEffect(() => {
    if (b) document.title = `${b.title} · ${t("discoverTitle")} · ${t("brand")}`;
  }, [b?.title, lang.value]);

  const back = (
    <a
      href="/discover"
      class="crumb"
      onClick={(e) => {
        if (canGoBack() && !e.metaKey && !e.ctrlKey && !e.shiftKey && e.button === 0) {
          e.preventDefault();
          history.back();
        } else onLinkClick(e);
      }}
    >
      <IconBack size={16} /> {t("discoverTitle")}
    </a>
  );

  if (remote.error) {
    return (
      <main id="main" class="page">
        {back}
        {remote.error.status === 404 ? (
          <Empty icon={<IconOpenBook size={30} />} title={t("discoverBookMissing")} />
        ) : (
          <LoadError error={remote.error} onRetry={remote.reload} />
        )}
      </main>
    );
  }
  if (!b) {
    return (
      <main id="main" class="page" aria-busy="true">
        {back}
        <div class="book-hero is-skeleton">
          <div class="cover cover-lg skeleton" />
          <div class="book-hero-text">
            <div class="skeleton skeleton-title" />
            <div class="skeleton skeleton-line short" />
            <div class="skeleton skeleton-line" />
          </div>
        </div>
        <span class="sr-only">{t("loadingBook")}</span>
      </main>
    );
  }

  const gender = b.gender;
  const extraTags = b.tags.filter((tag) => !b.categories.some((c) => c.name === tag));
  const dateFmt = (ts: number) =>
    new Date(ts).toLocaleDateString(lang.value === "zh" ? "zh-CN" : "en-US", { year: "numeric", month: "short", day: "numeric" });

  return (
    <main id="main" class="page page-book page-dbook">
      {back}
      <section class="book-hero">
        <div class="book-hero-cover">
          <Cover book={b} size="lg" eager />
        </div>
        <div class="book-hero-text">
          <div class="eyebrow-row">
            {b.serialStatus !== "unknown" ? (
              <span class={cx("tag", `tag-${b.serialStatus}`)}>{t(`serial_${b.serialStatus}` as Key)}</span>
            ) : null}
            {b.category ? <span class="tag">{b.category}</span> : null}
          </div>
          <h1 class="book-title">{b.title}</h1>
          <p class="book-author">
            {b.author ? (
              <a href={searchPath(b.author)} class="author-link" onClick={onLinkClick} title={t("moreByAuthor", { author: b.author })}>
                {t("by", { author: b.author })}
              </a>
            ) : (
              t("unknownAuthor")
            )}
          </p>
          <dl class="dstats">
            <div class="dstat dstat-score">
              <dt>{t("scoreLabel")}</dt>
              <dd>
                <Score score={b.score} size="lg" />
              </dd>
            </div>
            {b.readCount > 0 ? (
              <div class="dstat">
                <dt>{t("readersLabel")}</dt>
                <dd title={fmtNum(b.readCount)}>{fmtCompact(b.readCount)}</dd>
              </div>
            ) : null}
            {b.wordCount > 0 ? (
              <div class="dstat">
                <dt>{t("statWords")}</dt>
                <dd>{fmtWords(b.wordCount)}</dd>
              </div>
            ) : null}
            {b.chapterCount ? (
              <div class="dstat">
                <dt>{t("chaptersLabel")}</dt>
                <dd>{fmtNum(b.chapterCount)}</dd>
              </div>
            ) : null}
          </dl>
          {b.qualityTags.length > 0 ? (
            <ul class="hl-tags" aria-label={t("highlights")}>
              {b.qualityTags.map((tag) => (
                <li key={tag}>{tag}</li>
              ))}
            </ul>
          ) : null}
          <div class="book-actions">
            <AddButton book={b} size="lg" />
            <a class="btn btn-lg" href={`https://fanqienovel.com/page/${encodeURIComponent(b.id)}`} target="_blank" rel="noopener noreferrer">
              <IconExternal size={16} /> {t("viewOnFanqie")}
            </a>
          </div>
        </div>
      </section>

      <div class="book-layout">
        <div class="book-main">
          {b.abstract ? (
            <section class="panel" aria-labelledby="dbook-about">
              <h2 id="dbook-about" class="section-title">
                {t("about")}
              </h2>
              <p class="dbook-abstract">{b.abstract}</p>
            </section>
          ) : null}
          <section class="panel" aria-label={t("latest")}>
            <dl class="side-facts dbook-facts">
              {b.lastChapterTitle ? (
                <div>
                  <dt>{t("latest")}</dt>
                  <dd>
                    {b.lastChapterTitle}
                    {b.lastUpdatedAt ? (
                      <span class="muted small" title={fmtDateTime(b.lastUpdatedAt)}>
                        {" "}
                        · {t("updatedAgo", { t: relTime(b.lastUpdatedAt) })}
                      </span>
                    ) : null}
                  </dd>
                </div>
              ) : null}
              {b.firstChapterTitle ? (
                <div>
                  <dt>{t("firstChapter")}</dt>
                  <dd>{b.firstChapterTitle}</dd>
                </div>
              ) : null}
              {b.createdAt ? (
                <div>
                  <dt>{t("publishedOn")}</dt>
                  <dd>{dateFmt(b.createdAt)}</dd>
                </div>
              ) : null}
              <div>
                <dt>ID</dt>
                <dd class="mono">{b.id}</dd>
              </div>
            </dl>
          </section>
        </div>
        <aside class="book-side">
          {b.categories.length > 0 || extraTags.length > 0 ? (
            <section class="panel" aria-labelledby="dbook-tags">
              <h2 id="dbook-tags" class="section-title">
                {t("tabCategories")}
              </h2>
              <div class="chips dbook-chips">
                {b.categories.map((c) => (
                  <a key={c.id} href={categoryPath(c.id, gender)} class="chip chip-sm" onClick={onLinkClick}>
                    {c.name}
                  </a>
                ))}
                {extraTags.map((tag) => (
                  <span key={tag} class="mini-tag">
                    {tag}
                  </span>
                ))}
              </div>
            </section>
          ) : null}
          {b.roles.length > 0 ? (
            <section class="panel" aria-labelledby="dbook-roles">
              <h2 id="dbook-roles" class="section-title">
                {t("protagonists")}
              </h2>
              <p class="dbook-roles">{b.roles.join(" · ")}</p>
            </section>
          ) : null}
          {b.author ? (
            <a href={searchPath(b.author)} class="panel panel-link" onClick={onLinkClick}>
              <IconUser size={18} /> {t("moreByAuthor", { author: b.author })}
            </a>
          ) : null}
        </aside>
      </div>
    </main>
  );
}

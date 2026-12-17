import { useEffect } from "preact/hooks";
import { fmtNum, relTime, t } from "../i18n";
import { bookPath, onLinkClick, readerPath } from "../router";
import {
  activity,
  activityOpen,
  books,
  clearActivity,
  now,
  nowDownloading,
  queueTotals,
  startClock,
  unseenActivity,
  upstream,
  type Activity,
} from "../store";
import { cx } from "../util";
import { IconAlert, IconCheck, IconClock, IconPlay, IconPlus, IconPulse, IconRefresh, IconSpark, IconTrash, IconX } from "./Icons";
import { Dialog, Spinner } from "./ui";

function ActIcon(props: { kind: Activity["kind"] }) {
  switch (props.kind) {
    case "downloaded":
      return <IconCheck size={15} />;
    case "failed":
      return <IconAlert size={15} />;
    case "retrying":
      return <IconRefresh size={15} />;
    case "newChapters":
      return <IconSpark size={15} />;
    case "added":
      return <IconPlus size={15} />;
    case "removed":
      return <IconTrash size={15} />;
    case "cooldown":
      return <IconClock size={15} />;
    case "ready":
      return <IconPlay size={15} />;
  }
}

function headline(a: Activity): string {
  switch (a.kind) {
    case "downloaded":
      return a.count > 1 ? `${t("actDownloaded")} ×${fmtNum(a.count)}` : t("actDownloaded");
    case "failed":
      return t("actFailed");
    case "retrying":
      return a.count > 1 ? `${t("actRetrying")} ×${a.count}` : t("actRetrying");
    case "newChapters":
      return t("actNewChapters", { n: a.count });
    case "added":
      return t("actBookAdded");
    case "removed":
      return t("actBookRemoved");
    case "cooldown":
      return t("actCooldown");
    case "ready":
      return t("actReady");
  }
}

export function ActivityPanel() {
  const open = activityOpen.value;
  useEffect(() => (open ? startClock() : undefined), [open]);
  const close = () => {
    activityOpen.value = false;
    unseenActivity.value = 0;
  };
  const list = activity.value;
  const nd = nowDownloading.value;
  const q = queueTotals.value;
  const cooling = upstream.value.state === "cooldown";
  now.value; // re-render relative times every tick while open

  return (
    <Dialog open={open} onClose={close} labelledBy="activity-title" class="drawer">
      <div class="drawer-head">
        <h2 id="activity-title">
          <IconPulse size={18} /> {t("activityTitle")}
        </h2>
        <div class="drawer-head-actions">
          {list.length > 0 ? (
            <button type="button" class="btn btn-ghost btn-sm" onClick={clearActivity}>
              {t("actClear")}
            </button>
          ) : null}
          <button type="button" class="icon-btn" aria-label={t("close")} onClick={close}>
            <IconX />
          </button>
        </div>
      </div>

      <div class="drawer-now">
        {nd && !cooling ? (
          <a href={bookPath(nd.bookId)} onClick={(e) => { close(); onLinkClick(e); }} class="now-card">
            <Spinner size={18} />
            <div>
              <div class="eyebrow">{t("activityNow")}</div>
              <div class="now-title">{nd.chapter.title}</div>
              <div class="now-book">{books.value[nd.bookId]?.title}</div>
            </div>
          </a>
        ) : null}
        <div class="queue-stats">
          <span class={cx("queue-stat", cooling && "is-held")}>
            {cooling ? <IconClock size={14} /> : <IconPulse size={14} />}
            {q.active > 0 ? t("activityQueued", { n: fmtNum(q.active) }) : t("queueIdle")}
          </span>
          {q.held > 0 ? (
            <span class="queue-stat is-held">
              {t("statusPaused")} · {fmtNum(q.held)}
            </span>
          ) : null}
        </div>
      </div>

      {list.length === 0 ? (
        <p class="drawer-empty">{t("activityEmpty")}</p>
      ) : (
        <ol class="feed">
          {list.map((a) => {
            const href =
              a.kind === "downloaded" && a.bookId && a.chapterId
                ? readerPath(a.bookId, a.chapterId)
                : a.bookId && a.kind !== "removed"
                  ? bookPath(a.bookId)
                  : undefined;
            const body = (
              <>
                <span class={cx("feed-icon", `feed-${a.kind}`)}>
                  <ActIcon kind={a.kind} />
                </span>
                <span class="feed-body">
                  <span class="feed-head">
                    <b>{headline(a)}</b>
                    <time class="feed-time" dateTime={new Date(a.at).toISOString()}>
                      {relTime(a.at, now.value)}
                    </time>
                  </span>
                  {a.bookTitle ? <span class="feed-book">{a.bookTitle}</span> : null}
                  {a.chapterTitle ? <span class="feed-ch">{a.chapterTitle}</span> : null}
                  {a.detail && a.kind !== "downloaded" ? <span class="feed-detail">{a.detail}</span> : null}
                </span>
              </>
            );
            return (
              <li key={a.id}>
                {href ? (
                  <a href={href} class="feed-item" onClick={(e) => { close(); onLinkClick(e); }}>
                    {body}
                  </a>
                ) : (
                  <div class="feed-item">{body}</div>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </Dialog>
  );
}

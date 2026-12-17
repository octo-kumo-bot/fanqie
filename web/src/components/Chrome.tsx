import { useEffect, useRef, useState } from "preact/hooks";
import { api } from "../api";
import { errorText, fmtClock, t } from "../i18n";
import { bookPath, onLinkClick, route } from "../router";
import {
  activityOpen,
  books,
  conn,
  cooldownLeft,
  nowDownloading,
  queueTotals,
  setUpstreamState,
  unseenActivity,
  upstream,
  startClock,
} from "../store";
import { openAdd, settingsOpen } from "../ui-state";
import { cx } from "../util";
import { IconBook, IconClock, IconCompass, IconPlus, IconSettings, IconWifiOff, Logo } from "./Icons";
import { Spinner, toast } from "./ui";

export function TopBar() {
  const r = route.value;
  const q = queueTotals.value;
  const cooling = upstream.value.state === "cooldown";
  const nd = nowDownloading.value;
  const unseen = unseenActivity.value;
  const ndBook = nd ? books.value[nd.bookId] : undefined;

  return (
    <header class="topbar">
      <div class="topbar-inner">
        <a href="/" class="brand" onClick={onLinkClick} aria-label={t("brand")}>
          <Logo size={30} />
          <span class="brand-text">
            <span class="brand-name">{t("brand")}</span>
            <span class="brand-sub">{t("tagline")}</span>
          </span>
        </a>

        <nav class="topnav" aria-label={t("brand")}>
          <a
            href="/"
            class={cx("topnav-link", (r.name === "library" || r.name === "book") && "is-on")}
            aria-current={r.name === "library" ? "page" : undefined}
            onClick={onLinkClick}
          >
            <IconBook size={17} />
            <span class="topnav-label">{t("navLibrary")}</span>
          </a>
          <a
            href="/discover"
            class={cx("topnav-link", r.name.startsWith("discover") && "is-on")}
            aria-current={r.name === "discover" ? "page" : undefined}
            onClick={onLinkClick}
          >
            <IconCompass size={17} />
            <span class="topnav-label">{t("navDiscover")}</span>
          </a>
        </nav>

        <div class="topbar-status">
          <ConnPill />
          {cooling ? <CooldownPill /> : null}
          <button
            type="button"
            class={cx("pill pill-queue", q.active === 0 && "is-idle", q.downloading > 0 && !cooling && "is-working", activityOpen.value && "is-open")}
            onClick={() => {
              activityOpen.value = true;
              unseenActivity.value = 0;
            }}
            aria-label={`${t("activityTitle")}: ${q.active > 0 ? t("queueWorking", { n: q.active }) : t("queueIdle")}`}
            title={ndBook && nd ? `${ndBook.title} · ${nd.chapter.title}` : undefined}
          >
            {q.downloading > 0 && !cooling ? <Spinner size={12} /> : <span class="pill-dot" />}
            <span class="pill-label">
              {q.active > 0 ? (cooling ? t("queuePaused") : t("queueWorking", { n: q.active })) : t("queueIdle")}
            </span>
            {unseen > 0 ? <span class="badge" aria-hidden="true">{unseen > 99 ? "99+" : unseen}</span> : null}
          </button>
        </div>

        <div class="topbar-actions">
          {r.name !== "reader" ? (
            <button type="button" class="btn btn-primary btn-add" onClick={() => openAdd()} aria-keyshortcuts="a">
              <IconPlus size={18} />
              <span class="btn-add-label">{t("addBook")}</span>
            </button>
          ) : null}
          <button
            type="button"
            class="icon-btn"
            aria-label={t("settings")}
            title={t("settings")}
            onClick={() => (settingsOpen.value = true)}
          >
            <IconSettings />
          </button>
        </div>
      </div>
    </header>
  );
}

function ConnPill() {
  const c = conn.value;
  // Avoid flashing "connecting" on fast loads.
  const [show, setShow] = useState(false);
  useEffect(() => {
    if (c === "live") {
      setShow(false);
      return;
    }
    const id = setTimeout(() => setShow(true), c === "offline" ? 1500 : 2500);
    return () => clearTimeout(id);
  }, [c]);
  if (!show || c === "live") return null;
  return (
    <span class="pill pill-offline" role="status" title={t("connOfflineLong")}>
      <IconWifiOff size={14} />
      <span class="pill-label">{c === "offline" ? t("connOffline") : t("connConnecting")}</span>
    </span>
  );
}

function CooldownPill() {
  useEffect(() => startClock(), []);
  const left = cooldownLeft.value;
  return (
    <a href="#cooldown" class="pill pill-cooldown" onClick={(e) => {
      e.preventDefault();
      document.getElementById("cooldown")?.scrollIntoView({ behavior: "smooth", block: "center" });
      document.getElementById("cooldown")?.focus();
    }}>
      <IconClock size={14} />
      <span class="pill-label">
        {t("upstreamCooldown")}
        {upstream.value.cooldownUntil && left > 0 ? <span class="tabnum"> {fmtClock(left)}</span> : null}
      </span>
    </a>
  );
}

export function CooldownBanner() {
  const u = upstream.value;
  useEffect(() => (u.state === "cooldown" ? startClock() : undefined), [u.state]);
  const [busy, setBusy] = useState(false);
  const [more, setMore] = useState(false);
  // Remember how long this cooldown was when first seen so the ring drains proportionally.
  const span = useRef<{ until: number | null; total: number }>({ until: null, total: 1 });
  if (u.state !== "cooldown") return null;
  const left = cooldownLeft.value;
  if (span.current.until !== u.cooldownUntil) span.current = { until: u.cooldownUntil, total: Math.max(left, 1) };
  const frac = u.cooldownUntil ? Math.min(100, (left / span.current.total) * 100) : 100;
  const resume = async () => {
    setBusy(true);
    try {
      const res = await api.resumeUpstream();
      setUpstreamState(res.upstream);
      toast("success", t("cooldownCleared"));
    } catch (err) {
      toast("error", errorText(err), { detail: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };
  return (
    <section class="banner banner-cooldown" id="cooldown" tabIndex={-1} aria-labelledby="cooldown-title" role="status">
      <div class="banner-inner">
        <div class="cooldown-clock" aria-hidden="true">
          <svg viewBox="0 0 36 36" width="40" height="40">
            <circle cx="18" cy="18" r="15" class="cooldown-ring-bg" />
            <circle cx="18" cy="18" r="15" class="cooldown-ring" pathLength={100}
              style={{ strokeDasharray: `${frac} 100` }} />
          </svg>
          <IconClock size={16} />
        </div>
        <div class="banner-text">
          <h2 id="cooldown-title" class="banner-title">
            {t("cooldownTitle")}
            <span class="banner-time tabnum">
              {u.cooldownUntil ? (left > 0 ? t("cooldownEndsIn", { t: fmtClock(left) }) : t("cooldownEnding")) : null}
            </span>
          </h2>
          <p>{t("cooldownBody")}</p>
          {u.message ? (
            <button type="button" class="linklike" aria-expanded={more} onClick={() => setMore(!more)}>
              {t("cooldownDetails")}
            </button>
          ) : null}
          {more && u.message ? <p class="banner-detail mono">{u.message}</p> : null}
        </div>
        <div class="banner-actions">
          <button type="button" class="btn btn-sm" onClick={resume} disabled={busy} title={t("cooldownTryNowHint")}>
            {busy ? <Spinner size={14} /> : null}
            {t("cooldownTryNow")}
          </button>
          <small class="banner-hint">{t("cooldownTryNowHint")}</small>
        </div>
      </div>
    </section>
  );
}

export function OfflineBanner() {
  const c = conn.value;
  const [show, setShow] = useState(false);
  useEffect(() => {
    if (c !== "offline") {
      setShow(false);
      return;
    }
    const id = setTimeout(() => setShow(true), 4000);
    return () => clearTimeout(id);
  }, [c]);
  if (!show) return null;
  return (
    <div class="banner banner-offline" role="status">
      <div class="banner-inner">
        <IconWifiOff size={18} />
        <p>{t("connOfflineLong")}</p>
      </div>
    </div>
  );
}

export function NowDownloadingLink() {
  const nd = nowDownloading.value;
  if (!nd) return null;
  const b = books.value[nd.bookId];
  return (
    <a href={bookPath(nd.bookId)} onClick={onLinkClick} class="nowdl">
      <Spinner size={12} />
      <span class="nowdl-book">{b?.title}</span>
      <span class="nowdl-ch">{nd.chapter.title}</span>
    </a>
  );
}

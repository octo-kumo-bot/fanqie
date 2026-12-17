import { useEffect } from "preact/hooks";
import { ActivityPanel } from "./components/Activity";
import { AddBookDialog } from "./components/AddBook";
import { CooldownBanner, OfflineBanner, TopBar } from "./components/Chrome";
import { Logo } from "./components/Icons";
import { SettingsDialog } from "./components/Settings";
import { Empty, Toasts } from "./components/ui";
import { lang, t } from "./i18n";
import { onLinkClick, route } from "./router";
import { activityOpen, unseenActivity } from "./store";
import { openAdd, settingsOpen } from "./ui-state";
import { looksLikeBookRef } from "./util";
import { BookDetail } from "./views/BookDetail";
import { DiscoverCategories, DiscoverCategory, DiscoverRanks, DiscoverSearch } from "./views/Discover";
import { DiscoverBook } from "./views/DiscoverBook";
import { Library } from "./views/Library";
import { Reader } from "./views/Reader";

function isTyping(el: EventTarget | null): boolean {
  const e = el as HTMLElement | null;
  return !!e && (e.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(e.tagName));
}

export function App() {
  const r = route.value;
  lang.value; // re-render everything on language change

  // Global shortcuts.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target)) return;
      if (document.querySelector("dialog[open]")) return;
      const name = route.value.name;
      if ((e.key === "a" || e.key === "A") && name !== "reader") {
        e.preventDefault();
        openAdd();
      } else if (e.key === "g" || e.key === "G") {
        activityOpen.value = true;
        unseenActivity.value = 0;
      } else if (e.key === "?") {
        settingsOpen.value = true;
      }
    };
    // Paste a link anywhere (outside inputs) to add it.
    const onPaste = (e: ClipboardEvent) => {
      if (isTyping(e.target) || document.querySelector("dialog[open]") || route.value.name === "reader") return;
      const text = e.clipboardData?.getData("text") ?? "";
      if (text && looksLikeBookRef(text)) {
        e.preventDefault();
        openAdd(text.trim());
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("paste", onPaste);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("paste", onPaste);
    };
  }, []);

  const reader = r.name === "reader";
  return (
    <>
      <a href="#main" class="skip-link">
        {t("skipToContent")}
      </a>
      {reader ? null : <TopBar />}
      {reader ? null : <OfflineBanner />}
      {reader ? null : <CooldownBanner />}
      {r.name === "library" ? (
        <Library />
      ) : r.name === "book" ? (
        <BookDetail key={r.bookId} bookId={r.bookId} />
      ) : r.name === "reader" ? (
        <Reader key={r.bookId} bookId={r.bookId} chapterId={r.chapterId} />
      ) : r.name === "discover" ? (
        <DiscoverRanks />
      ) : r.name === "discoverSearch" ? (
        <DiscoverSearch />
      ) : r.name === "discoverCategories" ? (
        <DiscoverCategories />
      ) : r.name === "discoverCategory" ? (
        <DiscoverCategory key={r.categoryId} categoryId={r.categoryId} />
      ) : r.name === "discoverBook" ? (
        <DiscoverBook key={r.bookId} bookId={r.bookId} />
      ) : (
        <main id="main" class="page">
          <Empty icon={<Logo size={48} />} title="404">
            <a href="/" class="btn btn-primary" onClick={onLinkClick}>
              {t("backToLibrary")}
            </a>
          </Empty>
        </main>
      )}
      {reader ? null : <footer class="footer muted small">{t("brand")} · {t("addShortcut")}</footer>}
      <AddBookDialog />
      <SettingsDialog />
      <ActivityPanel />
      <Toasts />
    </>
  );
}

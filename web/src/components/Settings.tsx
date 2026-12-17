import { lang, setLang, t, type Key, type Lang } from "../i18n";
import { chooseDarkPalette, DARK_PALETTES, darkPalette, isDark, theme, type DarkPalette, type Theme } from "../prefs";
import { serviceVersion } from "../store";
import { settingsOpen } from "../ui-state";
import { IconX, Logo } from "./Icons";
import { Dialog } from "./ui";
import { cx } from "../util";

function Segmented<T extends string>(props: {
  name: string;
  value: T;
  options: Array<{ value: T; label: string }>;
  onChange: (v: T) => void;
  label: string;
}) {
  return (
    <fieldset class="segmented">
      <legend class="sr-only">{props.label}</legend>
      {props.options.map((o) => (
        <label key={o.value} class={props.value === o.value ? "is-on" : ""}>
          <input
            type="radio"
            name={props.name}
            value={o.value}
            checked={props.value === o.value}
            onChange={() => props.onChange(o.value)}
          />
          <span>{o.label}</span>
        </label>
      ))}
    </fieldset>
  );
}

const PALETTE_KEY: Record<DarkPalette, Key> = {
  ink: "paletteInk",
  midnight: "paletteMidnight",
  pine: "palettePine",
  dusk: "paletteDusk",
  graphite: "paletteGraphite",
};

/** Dark palette picker: native radios (arrow keys move between them), drawn as mini previews. */
function PalettePicker() {
  const current = darkPalette.value;
  const active = isDark();
  return (
    <fieldset class={cx("palettes", !active && "is-idle")}>
      <legend class="sr-only">{t("darkTheme")}</legend>
      {DARK_PALETTES.map((p) => (
        <label key={p} class={cx("palette", `palette-${p}`, current === p && "is-on")}>
          <input type="radio" name="dark-palette" value={p} checked={current === p} onChange={() => chooseDarkPalette(p)} />
          <span class="palette-art" aria-hidden="true">
            <span class="palette-card">
              <span class="palette-line" />
              <span class="palette-line short" />
            </span>
            <span class="palette-dot" />
          </span>
          <span class="palette-name">{t(PALETTE_KEY[p])}</span>
        </label>
      ))}
    </fieldset>
  );
}

export function SettingsDialog() {
  const open = settingsOpen.value;
  const close = () => (settingsOpen.value = false);
  return (
    <Dialog open={open} onClose={close} labelledBy="settings-title" class="dialog-settings">
      <div class="dialog-head">
        <h2 id="settings-title">{t("settings")}</h2>
        <button type="button" class="icon-btn" aria-label={t("close")} onClick={close}>
          <IconX />
        </button>
      </div>

      <div class="settings-grid">
        <div class="settings-row">
          <span class="settings-label">{t("appearance")}</span>
          <Segmented<Theme>
            name="theme"
            label={t("appearance")}
            value={theme.value}
            onChange={(v) => (theme.value = v)}
            options={[
              { value: "system", label: t("themeSystem") },
              { value: "light", label: t("themeLight") },
              { value: "dark", label: t("themeDark") },
            ]}
          />
        </div>
        <div class="settings-row settings-row-stack">
          <span class="settings-label-wrap">
            <span class="settings-label">{t("darkTheme")}</span>
            <span class="settings-hint">{t("darkThemeHint")}</span>
          </span>
          <PalettePicker />
        </div>
        <div class="settings-row">
          <span class="settings-label">{t("language")}</span>
          <Segmented<Lang>
            name="lang"
            label={t("language")}
            value={lang.value}
            onChange={setLang}
            options={[
              { value: "zh", label: "中文" },
              { value: "en", label: "English" },
            ]}
          />
        </div>
      </div>

      <h3 class="settings-sub">{t("keyboard")}</h3>
      <dl class="shortcuts">
        <div>
          <dt><kbd>A</kbd></dt>
          <dd>{t("shortcutsAdd")}</dd>
        </div>
        <div>
          <dt><kbd>/</kbd></dt>
          <dd>{t("shortcutsSearch")}</dd>
        </div>
        <div>
          <dt><kbd>G</kbd></dt>
          <dd>{t("shortcutsActivity")}</dd>
        </div>
        <div>
          <dt><kbd>?</kbd></dt>
          <dd>{t("shortcutsHelp")}</dd>
        </div>
        <div>
          <dt><kbd>←</kbd> <kbd>→</kbd></dt>
          <dd>{t("readerKeys")}</dd>
        </div>
      </dl>

      <div class="settings-about">
        <Logo size={36} />
        <div>
          <b>{t("brand")}</b>
          <p class="muted">{t("about2")}</p>
          {serviceVersion.value ? <p class="muted small">{t("serviceVersion", { v: serviceVersion.value })}</p> : null}
        </div>
      </div>
    </Dialog>
  );
}

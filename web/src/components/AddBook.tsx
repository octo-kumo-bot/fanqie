import { signal } from "@preact/signals";
import { useEffect, useRef, useState } from "preact/hooks";
import { api, ApiError, type Book } from "../api";
import { errorText, fmtNum, t } from "../i18n";
import { addDefaults } from "../prefs";
import { bookPath, navigate, searchPath } from "../router";
import { putBook } from "../store";
import { addOpen, addPrefill } from "../ui-state";
import { cx, detectInput } from "../util";
import { IconAlert, IconCheck, IconLink, IconSearch, IconX } from "./Icons";
import { Cover, Dialog, Spinner, Switch } from "./ui";

type Result = { book: Book; created: boolean; added: number; queued: number };

const addBusy = signal(false);

const clipText = (s: string, n: number) => (Array.from(s).length > n ? Array.from(s).slice(0, n).join("") + "…" : s);

export function AddBookDialog() {
  const open = addOpen.value;
  const busy = addBusy.value;
  const close = () => {
    if (addBusy.value) return;
    addOpen.value = false;
  };
  return (
    <Dialog open={open} onClose={close} labelledBy="add-title" class="dialog-add" dismissable={!busy}>
      <AddBookBody close={close} />
    </Dialog>
  );
}

/** Mounted fresh each time the dialog opens, so state starts from the prefill. */
function AddBookBody(props: { close: () => void }) {
  const close = props.close;
  const [input, setInput] = useState(() => addPrefill.value);
  const [busy, setBusyState] = useState(false);
  const setBusy = (v: boolean) => {
    addBusy.value = v;
    setBusyState(v);
  };
  const [error, setError] = useState<ApiError | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const opts = addDefaults.value;

  useEffect(() => {
    requestAnimationFrame(() => area.current?.focus());
    return () => {
      addBusy.value = false;
    };
  }, []);

  const det = detectInput(input);

  const submit = async (e?: Event) => {
    e?.preventDefault();
    const value = input.trim();
    if (!value || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.addBook(value, opts.autoUpdate, opts.startDownload);
      putBook(res.book);
      setResult(res);
    } catch (err) {
      setError(err instanceof ApiError ? err : new ApiError(0, "generic", String(err)));
      requestAnimationFrame(() => area.current?.focus());
    } finally {
      setBusy(false);
    }
  };

  const again = () => {
    setInput("");
    setResult(null);
    setError(null);
    requestAnimationFrame(() => area.current?.focus());
  };

  return (
    <>
      <div class="dialog-head">
        <div>
          <h2 id="add-title">{t("addTitle")}</h2>
          <p class="dialog-lead">{t("addLead")}</p>
        </div>
        <button type="button" class="icon-btn" aria-label={t("close")} onClick={close} disabled={busy}>
          <IconX />
        </button>
      </div>

      {result ? (
        <div class="add-result" role="status">
          <Cover book={result.book} size="sm" eager />
          <div class="add-result-text">
            <div class="add-result-flag">
              <IconCheck size={16} /> {result.created ? t("addCreated") : t("addExisting")}
            </div>
            <h3>{result.book.title}</h3>
            <p class="muted">{result.book.author}</p>
            <p class="add-result-counts">
              {result.added > 0 || result.queued > 0
                ? t("addResult", { added: fmtNum(result.added), queued: fmtNum(result.queued) })
                : t("addResultNone")}
            </p>
          </div>
          <div class="dialog-foot">
            <button type="button" class="btn" onClick={again}>
              {t("addAnother")}
            </button>
            <button
              type="button"
              class="btn btn-primary"
              autoFocus
              onClick={() => {
                addOpen.value = false;
                navigate(bookPath(result.book.id));
              }}
            >
              {t("addOpen")}
            </button>
          </div>
        </div>
      ) : (
        <form onSubmit={submit} class="add-form" aria-busy={busy}>
          <label for="add-input" class="field-label">
            {t("addInputLabel")}
          </label>
          <div class={cx("add-input-wrap", error && "has-error", busy && "is-busy")}>
            <IconLink size={18} class="add-input-icon" />
            <textarea
              id="add-input"
              ref={area}
              rows={3}
              value={input}
              placeholder={t("addPlaceholder")}
              spellcheck={false}
              autoComplete="off"
              disabled={busy}
              aria-invalid={!!error}
              aria-describedby="add-hint add-error"
              onInput={(e) => {
                setInput((e.currentTarget as HTMLTextAreaElement).value);
                if (error) setError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
                  e.preventDefault();
                  void submit();
                }
              }}
            />
          </div>
          <div id="add-hint" class="add-detect" aria-live="polite">
            {det.kind === "book" ? (
              <span class="detect detect-ok">
                <IconCheck size={14} /> {t("addDetectBook", { id: det.id })}
              </span>
            ) : det.kind === "reader" ? (
              <span class="detect detect-ok">
                <IconCheck size={14} /> {t("addDetectReader")}
              </span>
            ) : det.kind === "share" ? (
              <span class="detect detect-ok">
                <IconCheck size={14} /> {t("addDetectShare")}
              </span>
            ) : det.kind === "unknown" ? (
              <span class="detect detect-warn">
                {t("addDetectUnknown")}
                {input.trim().length <= 60 ? (
                  <button
                    type="button"
                    class="btn btn-sm add-search-btn"
                    disabled={busy}
                    onClick={() => {
                      addOpen.value = false;
                      navigate(searchPath(input.trim().replace(/\s+/g, " ")));
                    }}
                  >
                    <IconSearch size={14} /> {t("searchFanqieFor", { q: clipText(input.trim(), 18) })}
                  </button>
                ) : null}
              </span>
            ) : (
              <span class="detect muted">{t("addExamples")}</span>
            )}
          </div>

          {error ? (
            <div id="add-error" class="callout callout-error" role="alert">
              <IconAlert size={18} />
              <div>
                <b>{errorText(error)}</b>
                {error.message && error.code !== "network_error" ? <div class="callout-detail">{error.message}</div> : null}
              </div>
            </div>
          ) : null}

          <div class="add-options">
            <Switch
              id="add-auto"
              checked={opts.autoUpdate}
              disabled={busy}
              label={t("addAutoUpdate")}
              hint={t("addAutoUpdateHint")}
              onChange={(v) => (addDefaults.value = { ...opts, autoUpdate: v })}
            />
            <Switch
              id="add-start"
              checked={opts.startDownload}
              disabled={busy}
              label={t("addStartDownload")}
              hint={t("addStartDownloadHint")}
              onChange={(v) => (addDefaults.value = { ...opts, startDownload: v })}
            />
          </div>

          {busy ? (
            <div class="add-busy" role="status">
              <Spinner size={18} />
              <div>
                <b>{t("addBusy")}</b>
                <div class="muted">{t("addBusyHint")}</div>
              </div>
            </div>
          ) : null}

          <div class="dialog-foot">
            <button type="button" class="btn btn-ghost" onClick={close} disabled={busy}>
              {t("cancel")}
            </button>
            <button type="submit" class="btn btn-primary" disabled={busy || !input.trim()}>
              {busy ? <Spinner size={16} /> : null}
              {t("addSubmit")}
            </button>
          </div>
        </form>
      )}
    </>
  );
}

import { signal } from "@preact/signals";

export const addOpen = signal(false);
export const addPrefill = signal("");
export const settingsOpen = signal(false);

export function openAdd(prefill = ""): void {
  addPrefill.value = prefill;
  addOpen.value = true;
}

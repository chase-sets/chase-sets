// @ts-check

/** A count the picker changed from the one the page was drawn with. @param {HTMLInputElement | undefined} field */
const changed = (field) => field !== undefined && field.value !== field.defaultValue;

/**
 * Saves counts as they change. A save sends only the rows changed since the page was drawn; the
 * server keeps every other saved count, and the rows stay those of the search last asked for, so a
 * search still being typed never redraws the rows mid-count. A count typed while an earlier save
 * was on its way stays in the redrawn form unsaved, so it is saved once the form is in. When the server refused the
 * earlier save because the counts changed elsewhere (`hold`), every count goes back to the latest
 * the page shows, so nothing typed before the picker saw them is sent later. While a post that
 * changes the page (search, view, print, previous or next) is on its way, the counts cannot be
 * edited: the rows they belong to may not be on the page that comes back.
 * @param {HTMLFormElement} form @param {AbortSignal} signal @param {string} hold
 * @param {HTMLInputElement[]} rows @param {HTMLInputElement[]} labels
 * @param {HTMLInputElement[]} picked @param {HTMLInputElement[]} missing
 */
export function autosave(form, signal, hold, rows, labels, picked, missing) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  const cancel = () => clearTimeout(timer);
  const save = () => {
    cancel();
    timer = setTimeout(() => {
      if (form.isConnected && !signal.aborted && form.checkValidity()) form.requestSubmit();
    }, 650);
  };
  form.addEventListener(
    "input",
    (event) => {
      const field = event.target;
      if (field instanceof HTMLInputElement && field.type === "number" && !field.readOnly) save();
    },
    { signal },
  );
  const columns = [rows, labels, picked, missing];
  form.addEventListener(
    "formdata",
    (event) => {
      const keep = picked.map((field, index) => changed(field) || changed(missing[index]));
      const data = event.formData;
      const names = columns.map((fields) => fields[0]?.name ?? "");
      const all = names.map((name) => data.getAll(name));
      // Not the rows this page drew (a field added since): send them all, as without the script.
      if (keep.length === 0 || all.some((values) => values.length !== keep.length)) return;
      names.forEach((name, at) => {
        data.delete(name);
        all[at]?.forEach((value, index) => keep[index] && data.append(name, value));
      });
    },
    { signal },
  );
  form.addEventListener("submit", cancel, { signal });
  signal.addEventListener("abort", cancel, { once: true });
  const counts = [...picked, ...missing];
  /** @type {Set<HTMLInputElement>} */
  const locked = new Set();
  // The runtime marks the button whose post is on its way or queued, and the form until it ends.
  const moving = () =>
    Array.from(form.elements).some(
      (el) => el instanceof HTMLButtonElement && el.type === "submit" && el.getAttribute("aria-busy") === "true",
    );
  const watch = new MutationObserver(() => {
    if (moving()) {
      for (const field of counts) {
        if (field.readOnly) continue;
        field.readOnly = true;
        locked.add(field);
      }
    } else if (form.getAttribute("aria-busy") !== "true") {
      for (const field of locked) field.readOnly = false;
      locked.clear();
    }
  });
  watch.observe(form, { subtree: true, attributes: true, attributeFilter: ["aria-busy"] });
  signal.addEventListener("abort", () => watch.disconnect(), { once: true });
  if (hold === "hold") {
    for (const field of counts) field.value = field.defaultValue;
  } else if (counts.some(changed)) save();
}

/** @param {HTMLFormElement} form @param {AbortSignal} signal @param {string} seconds */
export function retry(form, signal, seconds) {
  const timer = setTimeout(
    () => {
      if (form.isConnected && !signal.aborted) form.requestSubmit();
    },
    Number(seconds) * 1000,
  );
  const cancel = () => clearTimeout(timer);
  form.addEventListener("submit", cancel, { once: true, signal });
  signal.addEventListener("abort", cancel, { once: true });
}

/** @param {HTMLInputElement} picked @param {HTMLInputElement} missing @param {HTMLDivElement} warning */
export function check(picked, missing, warning) {
  const over = picked.valueAsNumber + missing.valueAsNumber > Number(picked.max);
  warning.hidden = !over;
  picked.setCustomValidity(over ? warning.textContent || "" : "");
}

/** @param {HTMLButtonElement} button */
export function reveal(button) {
  button.hidden = false;
}

/** Counts save as they change, so the fallback submit button is not needed. @param {HTMLButtonElement} button */
export function conceal(button) {
  button.hidden = true;
}

/** @param {HTMLInputElement} picked @param {HTMLInputElement} missing @param {HTMLDivElement} warning */
export function complete(picked, missing, warning) {
  if (picked.readOnly || !missing.reportValidity()) return;
  const left = Number(picked.max) - missing.valueAsNumber;
  if (!Number.isFinite(left) || left < 0) return;
  picked.value = String(left);
  check(picked, missing, warning);
  picked.form?.requestSubmit();
}

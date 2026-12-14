// @ts-check

/** A count the picker changed from the one the page was drawn with. @param {Element | undefined} field */
const changed = (field) => field instanceof HTMLInputElement && field.value !== field.defaultValue;

/**
 * Saves counts as they change. A save sends only the rows changed since the page was drawn; the
 * server keeps every other saved count. A count typed while an earlier save was on its way stays
 * in the redrawn form unsaved, so it is saved once the form is in, unless the server refused the
 * earlier save because the counts changed elsewhere (`hold`): the picker sees the latest first.
 * @param {HTMLFormElement} form @param {AbortSignal} signal @param {string} hold
 * @param {string} row @param {string} label @param {string} picked @param {string} missing
 */
export function autosave(form, signal, hold, row, label, picked, missing) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  const cancel = () => clearTimeout(timer);
  /** @param {string} name */
  const fields = (name) => Array.from(form.elements).filter((el) => el instanceof HTMLInputElement && el.name === name);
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
  form.addEventListener(
    "formdata",
    (event) => {
      const counts = fields(missing);
      const keep = fields(picked).map((field, index) => changed(field) || changed(counts[index]));
      const data = event.formData;
      const all = [row, label, picked, missing].map((name) => data.getAll(name));
      // Not the rows this page drew (a field added since): send them all, as without the script.
      if (all.some((values) => values.length !== keep.length)) return;
      [row, label, picked, missing].forEach((name, at) => {
        data.delete(name);
        all[at]?.forEach((value, index) => keep[index] && data.append(name, value));
      });
    },
    { signal },
  );
  form.addEventListener("submit", cancel, { signal });
  signal.addEventListener("abort", cancel, { once: true });
  if (hold !== "hold" && [...fields(picked), ...fields(missing)].some(changed)) save();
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
  if (!missing.reportValidity()) return;
  const left = Number(picked.max) - missing.valueAsNumber;
  if (!Number.isFinite(left) || left < 0) return;
  picked.value = String(left);
  check(picked, missing, warning);
  picked.form?.requestSubmit();
}

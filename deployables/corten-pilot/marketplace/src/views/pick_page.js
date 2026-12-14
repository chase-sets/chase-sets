// @ts-check

/** @param {HTMLFormElement} form @param {AbortSignal} signal */
export function autosave(form, signal) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  const cancel = () => clearTimeout(timer);
  form.addEventListener(
    "input",
    (event) => {
      const field = event.target;
      if (!(field instanceof HTMLInputElement) || field.type !== "number" || field.readOnly) return;
      cancel();
      timer = setTimeout(() => {
        if (form.isConnected && !signal.aborted && form.checkValidity()) form.requestSubmit();
      }, 650);
    },
    { signal },
  );
  form.addEventListener("submit", cancel, { signal });
  signal.addEventListener("abort", cancel, { once: true });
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

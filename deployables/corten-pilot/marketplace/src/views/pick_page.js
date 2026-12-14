// @ts-check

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

/** @param {HTMLInputElement} picked @param {HTMLInputElement} missing @param {HTMLDivElement} warning */
export function complete(picked, missing, warning) {
  if (!missing.reportValidity()) return;
  const left = Number(picked.max) - missing.valueAsNumber;
  if (!Number.isFinite(left) || left < 0) return;
  picked.value = String(left);
  check(picked, missing, warning);
  picked.form?.requestSubmit();
}

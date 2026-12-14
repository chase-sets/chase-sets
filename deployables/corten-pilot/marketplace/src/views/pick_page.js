// @ts-check

/** @param {HTMLFormElement} form @param {AbortSignal} signal */
export function retry(form, signal) {
  const timer = setTimeout(() => {
    if (form.isConnected && !signal.aborted) form.requestSubmit();
  }, 3000);
  const cancel = () => clearTimeout(timer);
  form.addEventListener("submit", cancel, { once: true, signal });
  signal.addEventListener("abort", cancel, { once: true });
}

// @ts-check

/**
 * Sends an unfinished batch's confirmation again after a short pause, so a seller who stays on the
 * page sees every label bought without pressing Continue. The API never buys a package twice.
 * @param {HTMLFormElement} form @param {AbortSignal} signal
 */
export function resume(form, signal) {
  const timer = setTimeout(() => {
    if (form.isConnected && !signal.aborted) form.requestSubmit();
  }, 1500);
  const cancel = () => clearTimeout(timer);
  form.addEventListener("submit", cancel, { once: true, signal });
  signal.addEventListener("abort", cancel, { once: true });
}

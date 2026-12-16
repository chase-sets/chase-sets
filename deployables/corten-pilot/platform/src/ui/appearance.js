/** Corten owns the pending state, including cleanup on failure and navigation.
 * @param {HTMLFormElement} form
 * @param {AbortSignal} signal
 */
export function guard(form, signal) {
  const observer = new MutationObserver(() => {
    for (const group of form.querySelectorAll("fieldset")) group.inert = form.getAttribute("aria-busy") === "true";
  });
  observer.observe(form, { attributes: true, attributeFilter: ["aria-busy"] });
  signal.addEventListener("abort", () => observer.disconnect(), { once: true });
}

/** @param {HTMLDialogElement} dialog */
export function reset(dialog) {
  const form = dialog.querySelector("form");
  if (form) {
    form.reset();
    edited(form);
  }
}

/** @param {HTMLFormElement} form */
export function edited(form) {
  form.querySelector("p")?.remove();
}

/** Only the result fragment is replaced. Leave the underlying page, focus and drafts alone.
 * @param {HTMLDivElement} result
 */
export function applied(result) {
  const color = result.dataset.confirmed;
  const form = result.closest("form");
  if (!color || !form) return;
  const motion = result.dataset.motion;
  const root = document.documentElement;
  root.dataset.colorMode = color;
  if (color === "system") delete root.dataset.theme;
  else root.dataset.theme = color;
  if (motion === "user") delete document.body.dataset.reducedMotion;
  else document.body.dataset.reducedMotion = String(motion === "always");
  for (const input of form.querySelectorAll('input[type="radio"]')) {
    if (!(input instanceof HTMLInputElement)) continue;
    input.defaultChecked = input.checked = input.value === (input.hasAttribute("data-theme-choice") ? color : motion);
  }
}

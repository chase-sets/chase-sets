// @ts-check
// Only the grip captures a vertical pointer. The sheet content keeps native
// scrolling, text selection, pinch zoom, and the browser's dismissal behavior.
/**
 * @param {HTMLDivElement} handle
 * @param {AbortSignal} signal
 */
export function grip(handle, signal) {
  const dialog = handle.closest("dialog");
  if (!dialog) return;
  handle.hidden = false;
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const reduce = () => {
    const override = document.body.dataset.reducedMotion;
    return override === undefined ? reduced.matches : override === "true";
  };
  /** @type {{id: number, top: number, height: number} | undefined} */
  let drag;
  /** @type {Animation | undefined} */
  let travel;
  function reset() {
    drag = undefined;
    travel?.cancel();
    travel = undefined;
  }
  signal.addEventListener("abort", reset, { once: true });
  // A closing drag can finish visually after native close has restored focus.
  // Cancel any remaining travel if the dialog is immediately reopened.
  dialog.addEventListener("beforetoggle", reset, { signal });
  dialog.addEventListener(
    "close",
    () => {
      if (drag) reset();
    },
    { signal },
  );
  reduced.addEventListener("change", reset, { signal });
  handle.addEventListener(
    "pointerdown",
    (event) => {
      if (!event.isPrimary || event.button !== 0 || !dialog.matches(":modal")) return;
      reset();
      const height = dialog.getBoundingClientRect().height;
      handle.setPointerCapture(event.pointerId);
      drag = { id: event.pointerId, top: event.clientY, height };
      if (reduce()) return;
      // A paused, linear animation maps one pixel of travel to one millisecond.
      travel = dialog.animate([{ translate: "0 0" }, { translate: "0 100%" }], { duration: height, fill: "both" });
      travel.pause();
      travel.currentTime = 0;
    },
    { signal },
  );
  handle.addEventListener(
    "pointermove",
    (event) => {
      if (drag?.id === event.pointerId && travel) travel.currentTime = Math.max(0, event.clientY - drag.top);
    },
    { signal },
  );
  /** @param {PointerEvent} event */
  const release = (event) => {
    if (!drag || drag.id !== event.pointerId) return;
    const distance = Math.max(0, event.clientY - drag.top);
    const dismiss = event.type === "pointerup" && distance >= Math.min(120, drag.height * 0.28);
    const current = travel?.currentTime;
    reset();
    if (dismiss) dialog.close();
    if (typeof current === "number" && current > 0 && !reduce()) {
      const tokens = getComputedStyle(dialog);
      const time = tokens.getPropertyValue(dismiss ? "--motion-fast" : "--motion-slow").trim();
      travel = dialog.animate([{ translate: "0 " + current + "px" }, { translate: dismiss ? "0 100%" : "0 0" }], {
        duration: parseFloat(time) * (time.endsWith("ms") ? 1 : 1000),
        easing: tokens.getPropertyValue(dismiss ? "--motion-exit" : "--motion-ease"),
      });
    }
  };
  handle.addEventListener("pointerup", release, { signal });
  handle.addEventListener("pointercancel", release, { signal });
  handle.addEventListener("lostpointercapture", release, { signal });
}

/**
 * Swiping changes only the inspected photo, never the variant, listing or cart.
 * Radio buttons retain focus, keyboard selection and the no-script experience.
 * @param {HTMLDivElement} gallery
 * @param {AbortSignal} signal
 */
export function photos(gallery, signal) {
  /** @type {{id:number, x:number, y:number} | undefined} */
  let start;
  gallery.addEventListener(
    "pointerdown",
    (event) => {
      if (!event.isPrimary) {
        start = undefined;
        return;
      }
      if (event.button !== 0 || !(event.target instanceof HTMLImageElement) || event.target.parentElement !== gallery)
        return;
      start = { id: event.pointerId, x: event.clientX, y: event.clientY };
      gallery.setPointerCapture(event.pointerId);
    },
    { signal },
  );
  gallery.addEventListener(
    "pointercancel",
    () => {
      start = undefined;
    },
    { signal },
  );
  gallery.addEventListener(
    "lostpointercapture",
    () => {
      start = undefined;
    },
    { signal },
  );
  gallery.addEventListener(
    "pointerup",
    (event) => {
      if (!start || start.id !== event.pointerId) return;
      const dx = event.clientX - start.x;
      const dy = event.clientY - start.y;
      start = undefined;
      if (Math.abs(dx) < Math.max(42, Math.abs(dy) * 1.5)) return;
      const radios = Array.from(gallery.querySelectorAll('input[type="radio"]'));
      const index = radios.findIndex((r) => r instanceof HTMLInputElement && r.checked);
      if (index < 0) return;
      const step = getComputedStyle(gallery).direction === "rtl" ? -1 : 1;
      const next = radios[index + (dx < 0 ? step : -step)];
      if (next instanceof HTMLInputElement) next.click();
    },
    { signal },
  );
}

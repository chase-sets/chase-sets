// @ts-check
/** @param {HTMLAnchorElement} link @param {AbortSignal} signal */
export function refresh(link, signal) {
  const timer = setInterval(() => {
    if (
      link.isConnected &&
      document.visibilityState === "visible" &&
      !link.closest("section")?.querySelector("details[open]")
    )
      link.click();
  }, 60000);
  signal.addEventListener("abort", () => clearInterval(timer), { once: true });
}

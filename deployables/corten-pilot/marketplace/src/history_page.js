// @ts-check
/** @param {HTMLAnchorElement} link @param {AbortSignal} signal */
export function refresh(link, signal) {
  const timer = setInterval(() => {
    if (
      link.isConnected &&
      !new URL(location.href).searchParams.has("offset") &&
      window.scrollY === 0 &&
      document.visibilityState === "visible" &&
      !link.closest("section")?.querySelector("details[open]")
    )
      link.click();
  }, 60000);
  signal.addEventListener("abort", () => clearInterval(timer), { once: true });
}

/**
 * Tabs through a page's `<main>`: how many controls the keyboard stopped at, and each one that a fixed or
 * stuck bar covered in part, or that stood off the screen, while it had focus. `left` says the keyboard went
 * on to a control past `<main>`, so every control was looked at. Focus a page dropped is one of `covered`.
 */
export async function coveredStops(page, limit = 250) {
  const covered = [];
  await page.evaluate(() => {
    const main = document.querySelector("main");
    const own = main.getAttribute("tabindex");
    scrollTo({ top: 0, behavior: "instant" });
    main.tabIndex = -1;
    main.focus({ preventScroll: true });
    if (own === null) main.removeAttribute("tabindex");
    else main.setAttribute("tabindex", own);
  });
  let stops = 0;
  for (; stops < limit; stops += 1) {
    await page.keyboard.press("Tab");
    // Two frames. The wait is out here because a page with scripts off never runs an animation frame.
    await page.waitForTimeout(34);
    const found = await page.evaluate(() => {
      const el = document.activeElement;
      if (!el || el === document.body) return "the page dropped focus";
      if (!el?.closest("main")) return null;
      const box = el.getBoundingClientRect();
      const words = el.getAttribute("aria-label") ?? (el.innerText || el.name) ?? "";
      const name = `${el.localName} ${words.trim().replace(/\s+/g, " ").slice(0, 50)}`;
      if (box.bottom <= 0 || box.top >= innerHeight) return `${name}: off the screen`;
      const inset = Math.min(3, box.width / 4, box.height / 4);
      if (box.height <= innerHeight && (box.top + inset < 0 || box.bottom - inset > innerHeight)) {
        return `${name}: partly off the screen`;
      }
      for (const y of [box.top + inset, box.top + box.height / 2, box.bottom - inset]) {
        for (const x of [box.left + inset, box.left + box.width / 2, box.right - inset]) {
          const hit = document.elementFromPoint(x, y);
          if (!hit || el.contains(hit)) continue;
          for (let bar = hit; bar && !bar.contains(el); bar = bar.parentElement) {
            if (["fixed", "sticky"].includes(getComputedStyle(bar).position)) {
              return `${name}: under ${bar.localName}.${bar.classList[0] ?? ""}`;
            }
          }
        }
      }
      return "";
    });
    if (found === null) return { covered, stops, left: true };
    if (found) covered.push(found);
    if (found === "the page dropped focus") break;
  }
  return { covered, stops, left: false };
}

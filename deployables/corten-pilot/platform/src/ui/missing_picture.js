// @ts-check
// A picture whose file does not load keeps the box its page gave it and shows the outline of a
// missing one there. The outline is the picture's own new file, so its size, its place and its text
// for a screen reader stay as they are.

const NS = "http://www.w3.org/2000/svg";

/** @param {string} name @param {Record<string, string | number>} attributes @param {(Node | string)[]} children */
function make(name, attributes, ...children) {
  const el = document.createElementNS(NS, name);
  for (const [key, value] of Object.entries(attributes)) el.setAttribute(key, String(value));
  el.append(...children);
  return el;
}

/** The icon, over the words where the box has room for them, in the colors the picture stands in.
 * @param {HTMLImageElement} img @param {HTMLTemplateElement} outline */
function draw(img, outline) {
  const { color } = getComputedStyle(img);
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
  const glyph = outline.content.querySelector("svg")?.cloneNode(true).childNodes ?? [];
  // The file's own rules, so a picture that failed while hidden has its words once it is shown.
  const style = `
    g { fill: none; stroke: ${color}; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round;
      transform: translate(-12px, -12px); }
    text { display: none; fill: ${color}; font: 600 ${rem * 0.75}px system-ui, sans-serif; text-anchor: middle; }
    @media (min-width: ${rem * 8.5}px) and (min-height: ${rem * 6}px) {
      g { transform: translate(-12px, -24px); }
      text { display: inline; }
    }`;
  // No size and no viewBox: the file has no shape of its own to give the page.
  const svg = make(
    "svg",
    {},
    make("style", {}, style),
    make("svg", { x: "50%", y: "50%", overflow: "visible" }, make("g", {}, ...glyph)),
    make("text", { x: "50%", y: "50%", dy: rem }, outline.content.textContent?.trim() ?? ""),
  );
  img.src = `data:image/svg+xml,${encodeURIComponent(new XMLSerializer().serializeToString(svg))}`;
}

/**
 * Mount once in a layout. `error` does not bubble, so one listener hears it on its way down, also for
 * a picture a redraw or a script adds later. A redraw that keeps a lost picture's element takes the
 * marks of `lose` off before it sets the file. A script that gives one another file must do that
 * itself; none does today.
 * @param {HTMLTemplateElement} outline
 * @param {AbortSignal} signal
 */
export function watch(outline, signal) {
  /** @param {HTMLImageElement} img */
  const lose = (img) => {
    if ("lostPicture" in img.dataset) return;
    if ("ownFallback" in img.dataset) {
      img.style.visibility = "hidden";
      return;
    }
    img.dataset.lostPicture = "";
    img.classList.add(...outline.classList);
    img.loading = "eager";
    draw(img, outline);
    img.removeAttribute("srcset");
  };
  document.addEventListener("error", (event) => event.target instanceof HTMLImageElement && lose(event.target), {
    capture: true,
    signal,
  });
  // The ones that failed before this ran. A file without a size of its own has no natural width
  // either, so ask whether it can be drawn. By the answer it may have another file, which speaks for
  // itself.
  for (const img of document.images) {
    if (!img.complete || img.naturalWidth) continue;
    const file = img.currentSrc;
    img.decode().catch(() => img.currentSrc === file && img.complete && !img.naturalWidth && lose(img));
  }

  const redraw = () => {
    for (const img of document.querySelectorAll("img[data-lost-picture]"))
      if (img instanceof HTMLImageElement) draw(img, outline);
  };
  const theme = new MutationObserver(redraw);
  theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  signal.addEventListener("abort", () => theme.disconnect(), { once: true });
  for (const query of ["(prefers-color-scheme: dark)", "(forced-colors: active)"])
    matchMedia(query).addEventListener("change", redraw, { signal });
}

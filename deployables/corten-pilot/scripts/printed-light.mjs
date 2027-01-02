import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";

const prints = new URL("../../../artifacts/corten-pilot/", import.meta.url);

/** Every word, line, fill and control on the paper, as the browser paints it. */
const painted = () => {
  const paper = getComputedStyle(document.body);
  return {
    paper: `${paper.backgroundColor} ${paper.backgroundImage}`,
    parts: Array.from(document.querySelectorAll("main, main *"))
      .filter((el) => el.checkVisibility())
      .map((el) => {
        const style = getComputedStyle(el);
        const paints = [
          "color",
          "background-color",
          "background-image",
          "border-color",
          "box-shadow",
          "fill",
          "stroke",
        ];
        const controls = ["accent-color", "color-scheme"];
        return [
          el.localName,
          ...[...paints, ...controls].map((name) => `${name}: ${style.getPropertyValue(name)}`),
        ].join("; ");
      }),
  };
};

/** A PDF without the time it was made. */
const undated = (pdf) => pdf.toString("latin1").replace(/\/(Creation|Mod)Date \([^)]*\)/g, "");

/**
 * A page prints on white paper in dark mode too, chosen here or by the device: what it paints there, and the PDF
 * with and without backgrounds, are light mode's. `open` brings a page to what is printed. It is still drawn for the
 * screen then, as it is when a person presses Print.
 */
export async function printsAsInLight(browser, origin, name, session, open) {
  mkdirSync(prints, { recursive: true });
  const drawn = {};
  for (const [mode, device] of [
    ["light", "light"],
    ["dark", "light"],
    ["system", "dark"],
  ]) {
    const context = await browser.newContext({ baseURL: origin, colorScheme: device, serviceWorkers: "block" });
    await context.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    );
    await context.addCookies([
      ...(session ? [{ name: "chase_sets_session", value: session, url: origin }] : []),
      { name: "chase_sets_color_mode", value: mode, url: origin },
    ]);
    const page = await context.newPage();
    await open(page);
    // The last press leaves the pointer over a row, whose hover color may still be fading in. It goes off the page:
    // laid out for paper, the page has a link in its corner, which would be underlined.
    await page.mouse.move(-1, -1);
    await page.evaluate(() =>
      Promise.all(
        document
          .getAnimations()
          .filter((animation) => animation instanceof CSSTransition)
          .map((animation) => animation.finished.catch(() => undefined)),
      ),
    );
    await page.evaluate(() => document.fonts.ready);
    const scheme = await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme);
    assert.equal(scheme, mode === "light" ? "light" : "dark", `${name} is on screen in ${mode} mode`);
    await page.emulateMedia({ media: "print" });
    drawn[mode] = await page.evaluate(painted);
    await page.emulateMedia({ media: null });
    for (const printBackground of [true, false]) {
      const pdf = await page.pdf({ preferCSSPageSize: true, printBackground });
      const kind = printBackground ? "with backgrounds" : "without backgrounds";
      writeFileSync(new URL(`print-${name}-${mode}-${kind.replaceAll(" ", "-")}.pdf`, prints), pdf);
      drawn[mode][kind] = undated(pdf);
    }
    await context.close();
  }
  const { light, ...others } = drawn;
  assert.ok(light.parts.length > 10, `${name} has something to print`);
  assert.equal(light.paper, "rgb(255, 255, 255) none", `${name} prints on white paper`);
  for (const [mode, { paper, parts, ...pdfs }] of Object.entries(others)) {
    assert.equal(paper, light.paper, `${name} prints on white paper in ${mode} mode`);
    assert.deepEqual(parts, light.parts, `${name} prints in ${mode} mode as in light`);
    for (const [kind, pdf] of Object.entries(pdfs)) {
      assert.ok(pdf === light[kind], `${name}'s PDF ${kind} is the same in ${mode} mode as in light`);
    }
  }
}

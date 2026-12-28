// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { shell } from "../deployables/corten-pilot/marketplace/src/views/header_search.js";

// The phone header's folding search row, checked here because the Corten pilot has no unit lane for
// its browser scripts. jsdom lays nothing out, so each test says how the page is laid out.
const size = { width: 390, height: 3000, y: 0 };
let observed;
let page;

const row = () => document.body.getAttribute("data-search-row-state");
const scroll = (y) => {
  size.y = y;
  dispatchEvent(new Event("scroll"));
};

beforeEach(() => {
  Object.assign(size, { width: 390, height: 3000, y: 0 });
  Object.defineProperty(window, "innerWidth", { configurable: true, get: () => size.width });
  Object.defineProperty(window, "scrollY", { configurable: true, get: () => size.y });
  Object.defineProperty(document.documentElement, "scrollHeight", { configurable: true, get: () => size.height });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback) {
        observed = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  document.body.innerHTML = "<header><input></header><main></main>";
  page = new AbortController();
  shell(document.querySelector("header"), page.signal);
});

afterEach(() => {
  page.abort();
  history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
});

describe("the phone header's search row", () => {
  it("folds as the reader goes down and opens as they turn back", () => {
    expect(row()).toBe("expanded");
    scroll(200);
    expect(row()).toBe("collapsed");
    scroll(170);
    expect(row()).toBe("expanded");
  });

  it("stays folded when a new layout moves the page and the scroll is told first", () => {
    scroll(200);
    // What Chromium did once while a full page was captured: one pixel wide for a moment, then back.
    Object.assign(size, { width: 1, height: 10507 });
    scroll(723);
    Object.assign(size, { width: 390, height: 3000 });
    scroll(200);
    expect(row()).toBe("collapsed");
  });

  it("stays folded when a new layout moves the page and the size is told first", () => {
    scroll(200);
    Object.assign(size, { height: 2900, y: 120 });
    observed();
    scroll(120);
    expect(row()).toBe("collapsed");
  });

  it("does not fold an open row when a new layout moves the page down", () => {
    scroll(200);
    scroll(170);
    size.height = 3400;
    scroll(570);
    expect(row()).toBe("expanded");
  });

  it("still follows the reader after a new layout", () => {
    scroll(300);
    size.height = 2800;
    scroll(250);
    expect(row()).toBe("collapsed");
    scroll(220);
    expect(row()).toBe("expanded");
  });

  it("counts what the reader scrolled while the page was laid out again", () => {
    size.height = 3060;
    scroll(200);
    expect(row()).toBe("collapsed");
    size.height = 3000;
    scroll(110);
    expect(row()).toBe("expanded");
  });

  it("counts the scroll after the page grew below the reader", () => {
    size.height = 5000;
    observed();
    scroll(200);
    expect(row()).toBe("collapsed");
  });

  it("folds when Back returns to a place far down a taller page", async () => {
    size.height = 2400;
    observed();
    // Back tells the address first, while the page left is still shown.
    history.replaceState(null, "", "/items/one");
    dispatchEvent(new PopStateEvent("popstate"));
    document.querySelector("main").append(document.createElement("section"));
    size.height = 9000;
    await Promise.resolve();
    scroll(1500);
    expect(row()).toBe("collapsed");
  });

  it("opens near the top however the page got there", () => {
    scroll(200);
    size.height = 900;
    scroll(56);
    expect(row()).toBe("expanded");
  });
});

describe("the shell's menus", () => {
  const menus = () => Array.from(document.querySelectorAll("details"));
  const press = (selector, options = {}) => {
    const at = document.querySelector(selector);
    // jsdom follows no link; the page's own navigation is not what is tested.
    at.addEventListener("click", (event) => event.preventDefault(), { once: true });
    at.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...options }));
  };

  beforeEach(() => {
    document.querySelector("main").innerHTML = `
      <details data-shell-menu open><summary>Account</summary><p>Signed in</p><a href="/account">Account home</a></details>
      <details id="own" open><summary>The page's own</summary></details>
      <h1>Page</h1>`;
  });

  it("closes the menu whose link is followed, since the shell outlives the page", () => {
    press("a");
    expect(menus().map((menu) => menu.open)).toEqual([false, true]);
  });

  it("closes the menu a press lands outside of, and not one of the page's own", () => {
    press("h1");
    expect(menus().map((menu) => menu.open)).toEqual([false, true]);
  });

  it("keeps the menu open for a press on its words, or a link opened in another tab", () => {
    press("details p");
    press("a", { ctrlKey: true });
    expect(menus()[0].open).toBe(true);
  });

  it("keeps the menu open for a press in a window one of its buttons opened, wherever that is drawn", () => {
    document.querySelector("details p").innerHTML = `<button commandfor="look">Appearance</button>`;
    document
      .querySelector("main")
      .insertAdjacentHTML("beforeend", `<dialog id="look" open><label>Dark</label><button>Close</button></dialog>`);
    press("#look label");
    press("#look button");
    press("#look");
    expect(menus()[0].open).toBe(true);
    press("h1");
    expect(menus()[0].open).toBe(false);
  });

  it("closes the menu for a press in a window something else opened", () => {
    document.querySelector("main").insertAdjacentHTML("beforeend", `<dialog id="other" open><p>Other</p></dialog>`);
    press("#other p");
    expect(menus().map((menu) => menu.open)).toEqual([false, true]);
  });

  it("closes on Escape and gives the focus back to the menu's button", () => {
    const button = document.querySelector("summary");
    button.tabIndex = 0;
    document.querySelector("a").focus();
    document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(menus()[0].open).toBe(false);
    expect(document.activeElement).toBe(button);
  });
});

import { describe, expect, it } from "vitest";
import {
  checkChosenFill,
  checkDashedBorders,
  checkFigureFace,
  checkBareHeadings,
  checkFolds,
  checkBareTables,
  checkFilterSubmits,
  checkLocalBadges,
  checkLocalChips,
  checkLocalPhoneSummaries,
  checkLocalEyebrows,
  checkLocalTables,
  checkPluralMarks,
  checkQuietOpeners,
  checkSemanticPaintFiles,
  checkSharedHoverFill,
  checkSpotlightTheme,
  checkStorySurfaces,
  checkSurfaceRoles,
  checkTouchHover,
  checkWayBack,
  checkHeadActions,
  checkButtonKinds,
  checkLocalFields,
  checkOwnRedButtons,
  collectLocalButtonCounts,
  collectLocalHeadingCounts,
  collectLocalNoticeCounts,
  collectLocalWashCounts,
  compareCortenPaintCounts,
  compareLocalButtonCounts,
  compareLocalHeadingCounts,
  compareLocalNoticeCounts,
  compareLocalWashCounts,
  countPaintLiterals,
} from "./check-corten-paint-drift.mjs";

describe("Corten paint drift guard", () => {
  it("counts hex and functional color literals without counting ordinary numbers", () => {
    expect(countPaintLiterals("color: #fff; background: rgb(0 0 0 / .4); gap: 1rem;")).toBe(2);
    expect(countPaintLiterals("outline: 3px solid white; color: oklch(0.5 0.1 20); fill: color(srgb 1 0 0);")).toBe(3);
    expect(countPaintLiterals("color: RGB(0 0 0); background: White; fill: #FFF;")).toBe(3);
  });

  it("counts neither comments nor names that only look like colors", () => {
    expect(
      countPaintLiterals(
        "/* corten-run/corten#3670: a white sheet */ .a { white-space: nowrap; background: color-mix(in srgb, var(--color-text), transparent); }",
      ),
    ).toBe(0);
    expect(countPaintLiterals("#add-stock, #fee-calculator { gap: 1rem; }")).toBe(0);
  });

  it("fails closed for a new governed file", () => {
    expect(compareCortenPaintCounts({ "deployables/corten-pilot/marketplace/src/views/new.css": 1 }, {})).toEqual([
      "deployables/corten-pilot/marketplace/src/views/new.css: introduces 1 raw paint literal; use semantic tokens.",
    ]);
  });

  it("allows existing counts to stay flat or decrease", () => {
    expect(
      compareCortenPaintCounts(
        { "deployables/corten-pilot/platform/src/ui/card.css": 1 },
        { "deployables/corten-pilot/platform/src/ui/card.css": 2 },
      ),
    ).toEqual([]);
  });

  it("rejects increases in an existing exception", () => {
    expect(
      compareCortenPaintCounts(
        { "deployables/corten-pilot/platform/src/ui/card.css": 3 },
        { "deployables/corten-pilot/platform/src/ui/card.css": 2 },
      ),
    ).toEqual([
      "deployables/corten-pilot/platform/src/ui/card.css: raw paint literals increased from 2 to 3; use semantic tokens.",
    ]);
  });

  it("keeps every app page on semantic paint tokens, whatever the budget says", () => {
    expect(
      checkSemanticPaintFiles({
        "deployables/corten-pilot/marketplace/src/views/search_page.css": 1,
        "deployables/corten-pilot/admin/src/views/new_page.css": 2,
        "deployables/corten-pilot/platform/src/ui/card.css": 1,
      }),
    ).toEqual([
      "deployables/corten-pilot/marketplace/src/views/search_page.css: must use semantic design tokens; raw paint literals are not allowed.",
      "deployables/corten-pilot/admin/src/views/new_page.css: must use semantic design tokens; raw paint literals are not allowed.",
    ]);
    expect(checkSemanticPaintFiles({})).toEqual([]);
  });

  it("holds React, Corten and the language document to the same surface roles", () => {
    const react =
      'export interface SurfaceOwnProps extends SystemProps {\n  tone?: "accent";\n  elevation?: "flush" | "spotlight";\n}';
    const corten = "pub enum Elevation {\n    Flush,\n    /// Dark, in both modes.\n    Spotlight,\n}\n";
    const language =
      "## Semantic Roles\n\n| Role |\n| --- |\n| `flush` | a |\n| `spotlight` | b |\n\n## Next\n\n| `other` | c |\n";
    expect(checkSurfaceRoles({ react, corten, language })).toEqual([]);
    expect(
      checkSurfaceRoles({ react, corten: corten.replace("    Flush,\n", "    Flush,\n    Raised,\n"), language }),
    ).toEqual([
      'packages/design-system/src/primitives/layout.tsx: surface role "raised" is missing; the three lists of roles must match.',
      'packages/design-system/INK_FOIL_LANGUAGE.md: surface role "raised" is missing; the three lists of roles must match.',
    ]);
    expect(checkSurfaceRoles({ react: "", corten, language })).toEqual([
      "packages/design-system/src/primitives/layout.tsx: no surface roles found; keep the shape this guard reads, or teach it the new one.",
    ]);
    // A variant that carries a value is a role too.
    expect(
      checkSurfaceRoles({ react, corten: corten.replace("    Flush,\n", "    Flush,\n    Glass(u8),\n"), language }),
    ).toHaveLength(2);
  });

  it("holds a spotlight surface to the dark theme on the same element", () => {
    const surface = "class={(Window, Surface { elevation: Elevation::Spotlight })}";
    expect(
      checkSpotlightTheme({
        "inline.rs": `html! {\n<section ${surface} data-theme="dark"></section>\n}`,
        "lines.rs": `<section\n  data-theme="dark"\n  ${surface}\n  data-surface-role="hero"\n>`,
        "other.rs": "<section class={Surface { elevation: Elevation::Process }}></section>",
      }),
    ).toEqual([]);
    expect(
      checkSpotlightTheme({
        "missing.rs": `html! {\n<section ${surface}>\n<div data-theme="dark"></div></section>\n}`,
        "light.rs": `<section ${surface} data-theme="light"></section>`,
      }),
    ).toEqual([
      'missing.rs:2: a Spotlight surface needs data-theme="dark" on the same element.',
      'light.rs:1: a Spotlight surface needs data-theme="dark" on the same element.',
    ]);
  });

  it("lets a shared button hover tint a fill but not replace it", () => {
    expect(
      checkSharedHoverFill({
        "tint.css":
          "button:hover:not(:disabled) {\n  background-image: linear-gradient(var(--hover), var(--hover));\n}",
        "own.css": ".primary:hover { background: var(--color-primary-hover); }",
        "note.css": "/* button:hover { background: red; } */",
      }),
    ).toEqual([]);
    expect(
      checkSharedHoverFill({
        "fill.css":
          "button {\n  color: red;\n}\n\nbutton:hover:not(:disabled) {\n  background: var(--color-primary-hover);\n}",
        "color.css": "a, button:hover { background-color: var(--color-primary); }",
      }),
    ).toEqual([
      "fill.css:5: a shared button hover must tint with background-image, not set a fill.",
      "color.css:1: a shared button hover must tint with background-image, not set a fill.",
    ]);
  });

  it("keeps hover styles off a screen that is only touched", () => {
    expect(
      checkTouchHover({
        "wrapped.css": "@media (hover: hover) {\n  .go:hover {\n    color: red;\n  }\n}",
        "nested.css":
          "@supports (appearance: base-select) {\n  @media (hover: hover) { .option:hover { color: red; } }\n}",
        "resting.css": "/* .go:hover { color: red; } */\n.go:not(:hover) { color: red; }",
        "easing.css": ".go:is(:hover, :focus-visible) {\n  transition: color 1s;\n}",
      }),
    ).toEqual([]);
    expect(
      checkTouchHover({
        "page.css":
          "@media (hover: hover) { .a:hover { color: red; } }\n.b { gap: 0; }\n.b:hover,\n.b:focus { color: red; }",
        "wide.css": "@media (min-width: 64rem) {\n  .row:hover { background: red; }\n}",
        "both.css": ".go:hover { transition: color 1s; color: red; }",
      }),
    ).toEqual([
      "page.css:3: put a :hover style inside @media (hover: hover); a tap leaves it on.",
      "wide.css:2: put a :hover style inside @media (hover: hover); a tap leaves it on.",
      "both.css:1: put a :hover style inside @media (hover: hover); a tap leaves it on.",
    ]);
  });

  it("refuses an admin page's own table look", () => {
    const table = ".rows {\n  border-collapse: collapse;\n}";
    const file = (path) => ({ [`deployables/corten-pilot/${path}.css`]: table });
    expect(checkLocalTables(file("admin/src/growth/views/promo_page"))).toEqual([
      "deployables/corten-pilot/admin/src/growth/views/promo_page.css:2: lay the table on crate::views::TableSheet instead of a page's own rules.",
    ]);
    expect(checkLocalTables(file("admin/src/views/table_sheet"))).toEqual([]);
    expect(checkLocalTables(file("marketplace/src/views/repricing_page"))).toEqual([]);
  });

  it("keeps one look for the line above a title", () => {
    const line = "/* .eyebrow */\n.eyebrow {\n  color: var(--color-text-secondary);\n}";
    const file = (path) => ({ [`deployables/corten-pilot/${path}.css`]: line });
    expect(checkLocalEyebrows(file("admin/src/growth/views/promo_page"))).toEqual([
      "deployables/corten-pilot/admin/src/growth/views/promo_page.css:2: draw .eyebrow with platform::heading::Eyebrow instead of a page's own rule.",
    ]);
    expect(checkLocalEyebrows(file("public/src/views/home_page"))).toEqual([]);
    expect(checkLocalEyebrows(file("platform/src/page_title"))).toEqual([]);
  });

  it("holds the way back to one shared link at the top of a page's head", () => {
    const views = "deployables/corten-pilot/marketplace/src/views/";
    const head = (link) =>
      `<header class={HeadStack {}}>\n  ${link}\n  <h1 class={PageTitle {}}>{t.title()}</h1>\n</header>`;
    const button = "<a class={outline()} href={url::Money::default()}>{p.money_back()}</a>";
    const passed = "<a class={outline()} href={href}>{*label}</a>";
    expect(
      checkWayBack(
        {
          [`${views}order_page.css`]: ".backdrop {\n  inset: 0;\n}",
          "deployables/corten-pilot/platform/src/page_title.css": ".back-link {}",
        },
        {
          [`${views}money_page.rs`]: head("<BackLink href={&url::Money::default().href()} label={p.money_back()} />"),
          [`${views}wizard_page.rs`]: `<form>${button}</form>`,
          [`${views}checkout_page.rs`]: head(button),
        },
      ),
    ).toEqual([]);
    expect(
      checkWayBack(
        { [`${views}order_page.css`]: "\n.back {\n  color: blue;\n}" },
        { [`${views}money_page.rs`]: head(button) },
      ),
    ).toEqual([
      `${views}order_page.css:2: draw the way back with platform::heading::BackLink instead of a page's own rule.`,
      `${views}money_page.rs:2: put the way back first in the head with platform::heading::BackLink.`,
    ]);
    expect(checkWayBack({}, { [`${views}agents_page.rs`]: head(passed) })).toHaveLength(1);
    const named = "<a class={Button { variant: ButtonVariant::Outline }} href={back}>\n    {t.wb_return()}\n  </a>";
    for (const href of ["back", "&back", "back.clone()", "screen.back_url"]) {
      const link = named.replace("href={back}", `href={${href}}`);
      expect(checkWayBack({}, { [`${views}desk_page.rs`]: head(link) })).toHaveLength(1);
    }
    const last = "<p class={Row}><a href={url::Connection { id }}>{p.ebay_new_back()}</a></p>";
    expect(checkWayBack({}, { [`${views}channels_page.rs`]: `${head("")}\n${last}` })).toEqual([
      `${views}channels_page.rs:5: put the way back first in the head with platform::heading::BackLink.`,
    ]);
  });

  it("keeps a page's actions beside its title", () => {
    const file = "deployables/corten-pilot/marketplace/src/views/money_page.rs";
    const title = "<h1 class={PageTitle {}}>{t.title()}</h1>";
    const nav = "<nav class={Row}><a class={outline()} href={url::Desk}>{t.desk()}</a></nav>";
    const beside = `<header class={HeadRow {}}>\n<div class={HeadStack {}}><div>${title}</div></div>\n${nav}\n</header>`;
    const under = `<header class={(HeadStack {}, Header)}>\n${title}\n${nav}\n</header>`;
    const button = `<div class={HeadStack {}}><div>${title}</div><button class={primary()}>{t.add()}</button></div>`;
    expect(checkHeadActions({ [file]: beside })).toEqual([]);
    expect(checkHeadActions({ [file]: under })).toEqual([
      `${file}:3: put a page's actions beside its HeadStack, in a HeadRow.`,
    ]);
    expect(checkHeadActions({ [file]: button })).toHaveLength(1);
  });

  it("has one button for what does not lead", () => {
    const file = "deployables/corten-pilot/marketplace/src/views/money_page.rs";
    expect(checkButtonKinds({ [file]: "<button class={outline()}>" })).toEqual([]);
    expect(checkButtonKinds({ [file]: "\n<button class={Button { variant: ButtonVariant::Secondary }}>" })).toEqual([
      `${file}:2: draw a button that does not lead as outline, not secondary.`,
    ]);
  });

  it("leaves a red button to the shared one", () => {
    const page = "deployables/corten-pilot/admin/src/catalog/views/observation_page";
    const view = { [`${page}.rs`]: '<button type="submit" class={(outline(), Reject)}>\n<p class={Wrong}>' };
    const red = "draw a red button with platform::buttons::destructive, not a page's own rule.";
    expect(
      checkOwnRedButtons(
        {
          [`${page}.css`]:
            ".actions {\n  gap: 1rem;\n}\n.reject {\n  background: var(--color-danger);\n}\n.actions > button:hover {\n  color: var(--color-danger);\n}",
        },
        view,
      ),
    ).toEqual([`${page}.css:4: ${red}`, `${page}.css:7: ${red}`]);
    // Words and marks may be red: they say what is wrong.
    expect(
      checkOwnRedButtons({ [`${page}.css`]: ".wrong, .step::before {\n  color: var(--color-danger);\n}" }, view),
    ).toEqual([]);
  });

  it("leaves a field's border and fill to the platform", () => {
    const views = "deployables/corten-pilot/marketplace/src/views/";
    expect(
      checkLocalFields(
        {
          [`${views}imports_page.css`]:
            '.field input[type="file"] {\n  border: 1px dashed;\n}\n.field textarea {\n  min-height: 10rem;\n}',
          [`${views}save_dialog.css`]:
            '.choice:has(input:checked) {\n  border-color: blue;\n}\n.pick input[type="checkbox"] {\n  border-radius: 0;\n}',
          [`${views}cart_page.css`]: ".amount {\n  --control-height: 3rem;\n  width: 6rem;\n}\n.row {\n  border: 0;\n}",
          "deployables/corten-pilot/platform/src/unit_box.css": ".unit > input {\n  background: transparent;\n}",
        },
        { [`${views}cart_page.rs`]: '<div class={Row}><input class={Amount} name="amount" value={a > b}></div>' },
      ),
    ).toEqual([]);
    expect(
      checkLocalFields(
        {
          [`${views}desk_page.css`]: "\n.field > :is(input, select) {\n  border: 1px solid;\n}",
          [`${views}cart_page.css`]: ".quantity-box {\n  background: white;\n}",
          "deployables/corten-pilot/admin/static/style.css": "input {\n  border-bottom-width: 2px;\n}",
          [`${views}orders_page.css`]: ".words {\n  outline-color: red;\n}",
        },
        {
          [`${views}cart_page.rs`]: "<select class={(QuantityBox, Wide)} name={f.quantity}>",
          [`${views}orders_page.rs`]: "<input class={(Input {}, Words)}>",
        },
      ),
    ).toEqual([
      `${views}desk_page.css:2: leave a field's border and fill to platform's page_canvas.css.`,
      `${views}cart_page.css:1: leave a field's border and fill to platform's page_canvas.css.`,
      "deployables/corten-pilot/admin/static/style.css:1: leave a field's border and fill to platform's page_canvas.css.",
      `${views}orders_page.css:1: leave a field's border and fill to platform's page_canvas.css.`,
    ]);
  });

  it("refuses an admin table that is not on the shared sheet", () => {
    const views = "deployables/corten-pilot/admin/src/growth/views/";
    const table = (around) => `html! {\n    ${around}\n            <table aria-label="Rows">\n}`;
    const kit = "<KitTable layout={TableLayout::Stack}>";
    const sheet = "<div class={crate::views::TableSheet::PLAIN.tight()}>";
    expect(
      checkBareTables({
        [`${views}promo_page.rs`]: table(`${sheet}\n        ${kit}`),
        "deployables/corten-pilot/admin/src/operations/views/attention_page.rs": table(""),
        "deployables/corten-pilot/marketplace/src/views/repricing_page.rs": table(kit),
      }),
    ).toEqual([]);
    for (const around of [kit, sheet, `<div class={Rows}>\n        ${kit}`]) {
      expect(checkBareTables({ [`${views}promo_page.rs`]: table(around) })).toEqual([
        `${views}promo_page.rs:${around.split("\n").length + 2}: put crate::views::TableSheet and the kit's Table around the table.`,
      ]);
    }
  });

  it("holds the marketplace's statuses and tags to the kit's badge", () => {
    const views = "deployables/corten-pilot/marketplace/src/views/";
    expect(
      checkLocalBadges({
        [`${views}cart.css`]: ".badges {\n  display: flex;\n}\n/* .badge is the kit's */",
        [`${views}market_nav.css`]: ".badge {\n  position: absolute;\n}",
        "deployables/corten-pilot/platform/src/ui/badge.css": ".badge { display: inline-block; }",
      }),
    ).toEqual([]);
    expect(
      checkLocalBadges({
        [`${views}order.css`]: '.row {\n  gap: 0;\n}\n.badge[data-tone="success"] {\n  color: green;\n}',
        [`${views}item.css`]: ".chips > .pill { color: red; }",
      }),
    ).toEqual([
      `${views}order.css:4: draw .badge with platform::ui::badge::Badge instead of a page's own rule.`,
      `${views}item.css:1: draw .pill with platform::ui::badge::Badge instead of a page's own rule.`,
    ]);
  });

  it("holds the admin's statuses and tags to the kit's badge", () => {
    const views = "deployables/corten-pilot/admin/src/";
    expect(
      checkLocalBadges({
        [`${views}support/views/lookup_page.css`]: ".pills {\n  display: flex;\n}\n/* .pill is the kit's */",
      }),
    ).toEqual([]);
    expect(
      checkLocalBadges({
        [`${views}support/views/lookup_page.css`]: ".row {\n  gap: 0;\n}\n.pill {\n  color: green;\n}",
        [`${views}policy_console/views/policy_console_page.css`]: '.tag[data-tone="good"] { color: green; }',
        [`${views}views/market_nav.css`]: ".badge { position: absolute; }",
      }),
    ).toEqual([
      `${views}support/views/lookup_page.css:4: draw .pill with platform::ui::badge::Badge instead of a page's own rule.`,
      `${views}policy_console/views/policy_console_page.css:1: draw .tag with platform::ui::badge::Badge instead of a page's own rule.`,
      `${views}views/market_nav.css:1: draw .badge with platform::ui::badge::Badge instead of a page's own rule.`,
    ]);
  });

  it("holds a page's filter pills to the platform's chip", () => {
    const page = "deployables/corten-pilot/marketplace/src/views/search_page.css";
    expect(
      checkLocalChips({
        [page]: ".chips {\n  display: flex;\n}\n/* .chip is the platform's */",
        "deployables/corten-pilot/platform/src/ui/chip.css": ".chip { display: inline-flex; }",
      }),
    ).toEqual([]);
    expect(checkLocalChips({ [page]: ".row {\n  gap: 0;\n}\n.chip:hover {\n  color: green;\n}" })).toEqual([
      `${page}:4: draw .chip with platform::ui::chip::Chip instead of a page's own rule.`,
    ]);
  });

  it("keeps a button's solid fill off what is only chosen", () => {
    const page = "deployables/corten-pilot/marketplace/src/views/search_page.css";
    expect(
      checkChosenFill({
        [page]: [
          '.tab[aria-current="page"] { background: var(--color-primary-soft); }',
          '.option[aria-selected="true"] { background: var(--color-surface); }',
          '.steps [aria-current="step"]::before { background: var(--primary); }',
          '.step[aria-current="step"] .number { background: var(--color-primary); }',
          '.tab[aria-current="page"]::after { background: var(--color-primary); }',
          ".pick:has(input:checked) { background: var(--color-primary-soft); }",
          ".buy { background: var(--color-primary); }",
        ].join("\n"),
      }),
    ).toEqual([]);
    expect(
      checkChosenFill({
        [page]: [
          ".row { gap: 0; }",
          '.tab[aria-current="page"] { color: red; background: var(--color-primary); }',
          '.page[aria-pressed="true"] { background-color: var(--primary); }',
          '.option[aria-selected="true"] { background: var(--color-text); }',
          ".pick:has(> input:checked) { background: var(--color-primary, #333); }",
          ".tab.current { background: var(--color-primary); }",
          '.steps [aria-current="step"], .tab[aria-current="page"] { background: var(--color-primary); }',
        ].join("\n"),
      }),
    ).toEqual(
      [2, 3, 4, 5, 6, 7].map(
        (line) => `${page}:${line}: mark what is chosen with --color-primary-soft, not a button's solid fill.`,
      ),
    );
  });

  it("sets figures in the figure face and leaves words to the headings'", () => {
    const page = "deployables/corten-pilot/marketplace/src/views/search_page.css";
    expect(
      checkFigureFace({
        [page]: [
          ".total { font: 600 1rem/1 var(--font-mono); font-variant-numeric: tabular-nums; }",
          ".title { font: 600 1rem/1 var(--font-display); /* tabular-nums */ }",
          ".facts { font-variant-numeric: tabular-nums; }",
        ].join("\n"),
      }),
    ).toEqual([]);
    const rule = ".total { font: 600 1rem/1 var(--font-display); font-variant-numeric: tabular-nums; }";
    expect(checkFigureFace({ [page]: [rule, ".row { gap: 0; }", rule].join("\n") })).toEqual(
      [1, 3].map(
        (line) => `${page}:${line}: set a figure in --font-mono; words in --font-display need no tabular-nums.`,
      ),
    );
  });

  it("holds the public site's statuses and tags to the kit's badge", () => {
    const page = "deployables/corten-pilot/public/src/views/home_page.css";
    expect(checkLocalBadges({ [page]: ".chip {\n  display: grid;\n}" })).toEqual([]);
    expect(checkLocalBadges({ [page]: ".row {\n  gap: 0;\n}\n.badge {\n  color: green;\n}" })).toEqual([
      `${page}:4: draw .badge with platform::ui::badge::Badge instead of a page's own rule.`,
    ]);
  });

  it("holds the folded summary on a phone to the kit's", () => {
    const page = "deployables/corten-pilot/marketplace/src/views/payment_page.css";
    expect(
      checkLocalPhoneSummaries({
        [page]: "/* .mobile-summary is the kit's */\n.summary-card {\n  gap: 0;\n}",
        "deployables/corten-pilot/platform/src/ui/phone_summary.css": ".phone-summary { display: block; }",
      }),
    ).toEqual([]);
    expect(checkLocalPhoneSummaries({ [page]: ".mobile-summary-bar { display: flex; }" })).toEqual([
      `${page}: draw the folded summary with platform::ui::phone_summary::PhoneSummary instead of a page's own rule.`,
    ]);
  });

  it("leaves a dashed edge to what takes a file, a missing picture and a test stamp", () => {
    const views = "deployables/corten-pilot/marketplace/src/views/";
    const page = `${views}orders_page.css`;
    expect(
      checkDashedBorders({
        [page]: "/* .empty { border: 1px dashed red; } */\n.row {\n  border: 1px solid red;\n}",
        [`${views}imports_page.css`]: '.field input[type="file"] {\n  border: 1px dashed red;\n}',
        [`${views}seller_listing_page.css`]: ".drop {\n  border: 1px dashed red;\n}",
        "deployables/corten-pilot/platform/src/ui/missing_picture.css": ".missing-picture { border: 1px dashed red; }",
      }),
    ).toEqual([]);
    expect(
      checkDashedBorders({ [page]: ".row {\n  gap: 0;\n}\n.drop,\n.empty {\n  border-block: 1px dashed red;\n}" }),
    ).toEqual([`${page}:4: say that a list is empty with platform::ui::empty_state::EmptyState, not a dashed box.`]);
    // An allowed name is allowed in its own file only, and beside nothing else.
    const elsewhere = {
      [page]: ".drop { border: 1px dashed red; }",
      [`${views}seller_listing_page.css`]: ".drop, .empty { border: 1px dashed red; }",
      [`${views}desk_page.css`]: ".row { border: 2px dotted red; }",
      [`${views}cart_page.css`]: ".row { --edge: 1px dashed red; }",
    };
    expect(checkDashedBorders(elsewhere)).toHaveLength(4);
  });

  it("sizes every heading", () => {
    const page = "deployables/corten-pilot/admin/src/catalog/views/integrations_page.rs";
    expect(
      checkBareHeadings(
        {
          [page]: [
            "<h2 id={id} class={PartTitle {}}>{title}</h2>",
            "<div class={DialogHeader {}}>\n  <h2 id={&title_id}>{title}</h2>",
            '<header class={CardHeader {}}><h2 id="mh-runs">',
            '<Alert variant={variant}>\n  <h2 id="listing-status">',
            "/// `<h2>` in a comment",
            "if count < 3 {\n  <Alert variant={variant}><h4 id={id}>{title}</h4></Alert>",
            "<h3 class={VisuallyHidden {}}>{title}</h3> // a <p> of its own",
            "<header class={CardHeader {}}><h4 id={id}>{title}</h4></header>",
            "<Alert><h3 id={id}>{title}</h3></Alert>",
          ].join("\n"),
          [`${page.replace("integrations_page.rs", "tests.rs")}`]: "<h2>",
          "deployables/corten-pilot/platform/src/ui/recovery_state.rs": "<div><h1>{title}</h1>",
        },
        {},
      ),
    ).toEqual([]);
    // A page's own class counts when its component's stylesheet gives that class itself a size.
    const own = "#[component(css = IntegrationsPage)]\nfn Block() -> impl Render {\n  <h2 class={Words}>{title}</h2>";
    const sheet = page.replace(".rs", ".css");
    expect(checkBareHeadings({ [page]: own }, { [sheet]: ".words {\n  font-size: 1rem;\n}" })).toEqual([]);
    for (const styles of [
      { [sheet]: ".words {\n  overflow-wrap: anywhere;\n}\n.words small,\n.words-2 {\n  font-size: 1rem;\n}" },
      { [sheet.replace("integrations_page", "daily_page")]: ".words {\n  font-size: 1rem;\n}" },
      { [sheet]: ".words {\n  font: inherit;\n}\n@media (width < 48rem) {\n  .words {\n    font-size: 1rem;\n  }\n}" },
    ]) {
      expect(checkBareHeadings({ [page]: own }, styles)).toHaveLength(1);
    }
    const sized = { [sheet]: ".words {\n  font-size: 1rem;\n}" };
    expect(checkBareHeadings({ [page]: own.replace("class={Words}", "id={Words}") }, sized)).toHaveLength(1);
    const allowed = own.replace("\nfn", "\n#[allow(dead_code)]\nfn");
    expect(checkBareHeadings({ [page]: allowed }, sized)).toEqual([]);
    // What a box sizes: straight inside it, and the levels it names.
    for (const outside of [
      "<header class={CardHeader {}}><KitStack><h2 id={id}>{title}</h2>",
      "fn Block(tone: Option<Callout>) -> impl Render {\n  html! { <h3 id={id}>{title}</h3>",
      "<Alert variant={variant}><p>{text}</p></Alert>\n<h2 id={id}>{title}</h2>",
      "<div class={Callout::INFO}><h4 id={id}>{title}</h4>",
      "<div class={DialogHeader {}}><h1 id={id}>{title}</h1>",
    ]) {
      expect(checkBareHeadings({ [page]: outside }, {})).toHaveLength(1);
    }
    const bare = "<header class={(CardHeader {}, ModuleHead)}>\n  <div>\n    <h2 id={id}>{title}</h2>";
    expect(checkBareHeadings({ [page]: bare }, {})).toEqual([
      `${page}:3: size the heading with platform::heading, or put it in the kit's header.`,
    ]);
  });

  it("folds a page's parts in one of three ways", () => {
    const views = "deployables/corten-pilot/marketplace/src/views/";
    const page = `${views}orders_page.rs`;
    expect(
      checkFolds({
        [page]: [
          "<Fold title={t.notes()} note={None} open={false}>",
          '<details class={(Accordion {}, Stage)} name="stage" open={a > b}>\n  <summary>{title}</summary>',
          "<details class={More}><summary class={small::outline()}>{t.reject()}</summary>",
        ].join("\n"),
        [`${views}search_page.rs`]: "<details class={Facet} open><summary>",
        [`${views}tests.rs`]: "<details><summary>",
        "deployables/corten-pilot/platform/src/fold.rs": "<details class={Fold} open={open}><summary>",
      }),
    ).toEqual([]);
    const own = "<div>\n  <details class={Facet} open={open}>\n    <summary>{t.more()}</summary>";
    expect(checkFolds({ [page]: own })).toEqual([
      `${page}:2: fold it with platform::fold::Fold, or FoldLine inside a part.`,
    ]);
    expect(checkFolds({ [`${views}search_page.rs`]: "<details class={Other}><summary>" })).toHaveLength(1);
    // The Accordion look alone is a box with a title, which is what Fold is for.
    const alone = "<details class={(Accordion {}, Notes)} open={open}>\n  <summary>{title}</summary>";
    expect(checkFolds({ [page]: alone })).toHaveLength(1);
    const elsewhere = alone.replace("<summary>", '<summary name="stage">');
    expect(checkFolds({ [page]: elsewhere })).toHaveLength(1);
    const group = "<details class={(Accordion {}, AddressGroup)} open={missing}>\n  <summary>{title}</summary>";
    expect(checkFolds({ [`${views}shipment_page.rs`]: group })).toEqual([]);
  });

  it("keeps red for the confirmation, not for what opens it", () => {
    const page = "deployables/corten-pilot/admin/src/access/views/account_page.rs";
    const opener = (look) =>
      `<button\n  type="button"\n  class={${look}}\n  command="show-modal"\n  commandfor={&dialog}\n>`;
    expect(
      checkQuietOpeners({
        [page]: `${opener("outline()")}\n<summary class={small::outline()}>\n<button type="submit" class={destructive()}>`,
      }),
    ).toEqual([]);
    expect(checkQuietOpeners({ [page]: `${opener("destructive()")}\n<summary class={small::destructive()}>` })).toEqual(
      [
        `${page}:1: draw the control that opens a question as outline; only its confirm is red.`,
        `${page}:7: draw the control that opens a question as outline; only its confirm is red.`,
      ],
    );
    const red = "class={Button { variant: if gone { ButtonVariant::Destructive } else { ButtonVariant::Outline } }}";
    expect(
      checkQuietOpeners({
        [page]: [
          `<button disabled={count > 1} ${red} command="show-modal">`,
          `<button title="a > b" command="show-modal" class={destructive()}>`,
          `<a href={&back} class={destructive()}>`,
          `<a href={&back}>{label}</a><button type="submit" ${red}>`,
          `<aside><button command="show-modal" class={outline()}></aside><button class={destructive()}>`,
        ].join("\n"),
      }),
    ).toEqual(
      [1, 2, 3].map(
        (line) => `${page}:${line}: draw the control that opens a question as outline; only its confirm is red.`,
      ),
    );
    const pieces = '("<a ", destructive(), ">")';
    expect(checkQuietOpeners({ [page]: pieces })).toHaveLength(1);
    expect(checkQuietOpeners({ "deployables/corten-pilot/admin/src/tests.rs": pieces })).toEqual([]);
  });

  it("lets the pages' own buttons only go down", () => {
    const page = "deployables/corten-pilot/admin/src/views/page.css";
    const counts = collectLocalButtonCounts({
      [page]:
        "/* .primary is the kit's */\n.primary,\n.secondary {\n  padding: 0;\n}\n@media (hover: hover) {\n  .primary:hover {\n    color: red;\n  }\n}\n.primary-facts { gap: 0; }",
      "deployables/corten-pilot/platform/src/ui/button.css": ".primary { color: red; }",
    });
    expect(counts).toEqual({ [page]: 2 });
    expect(compareLocalButtonCounts(counts, { [page]: 2 })).toEqual([]);
    expect(compareLocalButtonCounts(counts, { [page]: 3 })).toEqual([
      `${page}: 2 button rules, 3 budgeted; run node scripts/check-corten-paint-drift.mjs --write.`,
    ]);
    expect(compareLocalButtonCounts({}, { [page]: 1 })).toHaveLength(1);
    expect(compareLocalButtonCounts(counts, { [page]: 1 })).toEqual([
      `${page}: 2 button rules, 1 allowed; use platform::ui::button::Button.`,
    ]);
    expect(compareLocalButtonCounts(counts, {})).toHaveLength(1);
  });

  it("lets the boxes pages fill with a status color only go down", () => {
    const page = "deployables/corten-pilot/admin/src/views/page.css";
    const counts = collectLocalNoticeCounts({
      [page]:
        "/* background: var(--color-info-soft) */\n.said {\n  color: var(--color-danger);\n  background: var(--color-danger-soft);\n}\n@media (width < 48rem) {\n  .tip { background-color: color-mix(in srgb, var(--color-info-soft) 38%, var(--color-surface)); }\n}\n.quiet { background: var(--color-surface-2); border-color: var(--color-warning-soft); }",
      "deployables/corten-pilot/platform/src/section.css": ".banner { background: var(--color-info-soft); }",
    });
    expect(counts).toEqual({ [page]: 2 });
    expect(compareLocalNoticeCounts(counts, { [page]: 2 })).toEqual([]);
    expect(compareLocalNoticeCounts(counts, { [page]: 3 })).toEqual([
      `${page}: 2 notice rules, 3 budgeted; run node scripts/check-corten-paint-drift.mjs --write.`,
    ]);
    expect(compareLocalNoticeCounts(counts, {})).toEqual([
      `${page}: 2 notice rules, 0 allowed; use platform::callout::Callout.`,
    ]);
  });

  it("lets the headings pages size themselves only go down", () => {
    const page = "deployables/corten-pilot/marketplace/src/views/page.css";
    const counts = collectLocalHeadingCounts({
      [page]:
        "/* font: 600 1rem var(--font-display) */\n.title { font: 600 1.3rem/1.2 var(--font-display); }\n@media (width < 48rem) {\n  .name { font-family: var(--font-display, serif); }\n}\n.price { font-family: var(--font-mono); }\n.panel > h3 { margin: 0; font-size: 1rem; }\n.panel h3 { margin: 0; }\n.panel h3 small { font-size: 1rem; }",
      "deployables/corten-pilot/platform/src/page_title.css": ".page-title { font-family: var(--font-display); }",
    });
    expect(counts).toEqual({ [page]: 3 });
    expect(compareLocalHeadingCounts(counts, { [page]: 3 })).toEqual([]);
    expect(compareLocalHeadingCounts(counts, { [page]: 4 })).toEqual([
      `${page}: 3 heading rules, 4 budgeted; run node scripts/check-corten-paint-drift.mjs --write.`,
    ]);
    expect(compareLocalHeadingCounts(counts, {})).toEqual([
      `${page}: 3 heading rules, 0 allowed; use a size from platform::heading.`,
    ]);
  });

  it("lets the gradients pages mix themselves only go down", () => {
    const page = "deployables/corten-pilot/marketplace/src/views/page.css";
    const counts = collectLocalWashCounts({
      [page]:
        "/* linear-gradient(red) */\n.a { background: linear-gradient(120deg, var(--a), var(--b)); }\n@media (--md) {\n  .b { background-image: repeating-radial-gradient(circle, var(--a), var(--b)), linear-gradient(var(--a), var(--b)); }\n}\n.gradient { color: var(--a); }",
      "deployables/corten-pilot/platform/src/surface.css":
        ".editorial { background: linear-gradient(var(--a), var(--b)); }",
    });
    expect(counts).toEqual({ [page]: 2 });
    expect(compareLocalWashCounts(counts, { [page]: 2 })).toEqual([]);
    expect(compareLocalWashCounts(counts, {})).toEqual([
      `${page}: 2 gradient rules, 0 allowed; use a role from platform::surface.`,
    ]);
  });

  it("keeps the story surfaces off work screens", () => {
    const loud = (role) => `html! {\n<section class={(Panel, Surface { elevation: Elevation::${role} })}></section>\n}`;
    const page = "deployables/corten-pilot/marketplace/src/views/imports_page.rs";
    expect(
      checkStorySurfaces({
        "deployables/corten-pilot/public/src/views/home_page.rs": loud("Editorial"),
        "deployables/corten-pilot/marketplace/src/views/search_page.rs": loud("Spotlight"),
        [page]: loud("Elevated") + loud("Process"),
      }),
    ).toEqual([]);
    for (const role of ["Editorial", "Spotlight"]) {
      expect(checkStorySurfaces({ [page]: loud(role) })).toEqual([
        `${page}:2: ${role} is for a page that tells a story; use Elevated for the step a person acts on, or Process, Outlined, Tinted or Flush.`,
      ]);
    }
  });

  it("keeps the filled button for what a page is for, not for its filters", () => {
    const page = "deployables/corten-pilot/admin/src/views/list_page.rs";
    const form = (tag, tone, words) =>
      `html! {\n<form ${tag} action={url::List { page: Some(1) }}>\n<button type="submit" class={${tone}}>{${words}}</button>\n</form>\n}`;
    expect(
      checkFilterSubmits({
        [page]:
          form('method="get"', "outline()", "t.apply_filters()") +
          form('method="get"', "primary()", "t.lookup_find()") +
          form('method="post"', "primary()", "t.apply_price()"),
      }),
    ).toEqual([]);
    for (const refused of [
      form('method="get"', "primary()", "t.apply_filters()"),
      form('action="/items"', "primary()", "t.apply_filters()"),
      form('role="search" method="get"', "small::primary()", "t.search()"),
      form('method="get"', "Button { variant: ButtonVariant::Primary, size: ButtonSize::Md }", "t.apply()"),
    ]) {
      expect(checkFilterSubmits({ [page]: refused })).toEqual([
        `${page}:3: draw a filter form's button as outline; the page's main action is the filled one.`,
      ]);
    }
  });

  it("refuses a plural the reader has to finish", () => {
    const file = "deployables/corten-pilot/admin/locales/pilot.en.json";
    expect(checkPluralMarks({ [file]: '{\n  "a": "Sources: {count}",\n  "b": "Open (soon)"\n}' })).toEqual([]);
    expect(checkPluralMarks({ [file]: '{\n  "a": "{count} source(s)"\n}' })).toEqual([
      `${file}:2: write "Results: {count}" or both plural forms instead of "result(s)".`,
    ]);
  });
});

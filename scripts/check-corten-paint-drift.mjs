import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { collectFiles } from "./lib/files.mjs";
import { normalizeRelative, repoRoot } from "./lib/repo.mjs";

const baselineRelativePath = "packages/design-system/CORTEN_PAINT_BUDGET.json";
const governedPrefix = "deployables/corten-pilot/";
const surfaceRolePath = "deployables/corten-pilot/platform/src/surface.rs";
const reactSurfacePath = "packages/design-system/src/primitives/layout.tsx";
const languagePath = "packages/design-system/INK_FOIL_LANGUAGE.md";
const colorLiteralPattern =
  /#[0-9a-f]{3,8}(?![\w-])|(?<![\w-])(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(|(?<![\w-])(?:white|black)(?![\w-])/gi;

function isGoverned(relativePath) {
  return (
    relativePath.startsWith(governedPrefix) &&
    relativePath.endsWith(".css") &&
    !relativePath.includes("/static/") &&
    !relativePath.includes("/fake-cdn/") &&
    !relativePath.includes("/scripts/fixtures/")
  );
}

export function countPaintLiterals(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").match(colorLiteralPattern)?.length ?? 0;
}

export async function collectCortenPaintCounts({ rootDir = repoRoot } = {}) {
  const files = await collectFiles(path.join(rootDir, "deployables", "corten-pilot"), {
    extensions: new Set([".css"]),
  });
  return Object.fromEntries(
    files
      .map((filePath) => normalizeRelative(filePath, rootDir))
      .filter(isGoverned)
      .map((relativePath) => [relativePath, countPaintLiterals(readFileSync(path.join(rootDir, relativePath), "utf8"))])
      .filter(([, count]) => count > 0)
      .sort(([left], [right]) => left.localeCompare(right, "en")),
  );
}

function loadBaseline(rootDir) {
  const absolutePath = path.join(rootDir, baselineRelativePath);
  if (!existsSync(absolutePath)) return { files: {}, buttons: {}, notices: {}, headings: {}, washes: {} };
  const parsed = JSON.parse(readFileSync(absolutePath, "utf8"));
  for (const key of ["files", "buttons", "notices", "headings", "washes"]) {
    if (!parsed?.[key] || typeof parsed[key] !== "object") {
      throw new Error(`${baselineRelativePath} must contain a ${key} object`);
    }
  }
  return parsed;
}

export function compareCortenPaintCounts(current, baseline) {
  const violations = [];
  for (const [file, count] of Object.entries(current)) {
    const allowed = baseline[file];
    if (allowed === undefined) {
      violations.push(`${file}: introduces ${count} raw paint literal${count === 1 ? "" : "s"}; use semantic tokens.`);
    } else if (count > allowed) {
      violations.push(`${file}: raw paint literals increased from ${allowed} to ${count}; use semantic tokens.`);
    }
  }
  return violations.sort((left, right) => left.localeCompare(right, "en"));
}

/** Only the platform's copies of the kit still hold raw paint. An app's page may not, budget or no budget. */
export function checkSemanticPaintFiles(current) {
  return Object.entries(current)
    .filter(([file, count]) => count > 0 && /^deployables\/corten-pilot\/(?:admin|marketplace|public)\//.test(file))
    .map(([file]) => `${file}: must use semantic design tokens; raw paint literals are not allowed.`);
}

/**
 * React's Surface, Corten's Surface and the language document name the same roles. A role that only
 * one of them knows is a second visual language.
 */
export function checkSurfaceRoles({ react, corten, language }) {
  const roles = {
    [reactSurfacePath]: [
      ...(/interface SurfaceOwnProps\b[^}]*?\belevation\?:([^;]*);/.exec(react)?.[1] ?? "").matchAll(/"([^"]+)"/g),
    ].map(([, role]) => role),
    [surfaceRolePath]: [
      ...(/pub enum Elevation \{([\s\S]*?)\n\}/.exec(corten)?.[1] ?? "").matchAll(/^\s*([A-Z]\w*)\s*[,({]/gm),
    ].map(([, role]) => role.replace(/(?<!^)[A-Z]/g, "-$&").toLowerCase()),
    [languagePath]: [
      ...(/^## Semantic Roles\r?\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(language)?.[1] ?? "").matchAll(
        /^\| `([^`]+)` \|/gm,
      ),
    ].map(([, role]) => role),
  };
  const all = [...new Set(Object.values(roles).flat())].sort();
  return Object.entries(roles).flatMap(([file, known]) =>
    known.length === 0
      ? [`${file}: no surface roles found; keep the shape this guard reads, or teach it the new one.`]
      : all
          .filter((role) => !known.includes(role))
          .map((role) => `${file}: surface role "${role}" is missing; the three lists of roles must match.`),
  );
}

/**
 * A spotlight is dark in both color modes. Without `data-theme="dark"` on the same tag, the cards,
 * inputs and banners inside it keep the light palette's backgrounds under the spotlight's light text.
 */
export function checkSpotlightTheme(sources) {
  const violations = [];
  for (const [file, source] of Object.entries(sources)) {
    for (const match of source.matchAll(/Elevation::Spotlight\b/g)) {
      const start = source.lastIndexOf("<", match.index);
      const end = source.slice(match.index).search(/(?<![-=])>/);
      const tag = source.slice(start, end < 0 ? undefined : match.index + end);
      if (!/\sdata-theme="dark"/.test(tag)) {
        const line = source.slice(0, match.index).split("\n").length;
        violations.push(`${file}:${line}: a Spotlight surface needs data-theme="dark" on the same element.`);
      }
    }
  }
  return violations;
}

/** The pages with a story to tell. Everywhere else a person works, and the work is the loudest thing. */
const storyPages = new Set([
  `${governedPrefix}public/src/views/home_page.rs`,
  `${governedPrefix}marketplace/src/views/search_page.rs`,
]);

/**
 * An Editorial or Spotlight surface tells a story or holds a page's one big moment. On a work screen it
 * outshouts the step the person came for, so only the pages named here may draw one.
 */
export function checkStorySurfaces(sources) {
  return Object.entries(sources).flatMap(([file, source]) => {
    if (storyPages.has(file)) return [];
    return [...source.matchAll(/Elevation::(Editorial|Spotlight)\b/g)].map((match) => {
      const line = source.slice(0, match.index).split("\n").length;
      return `${file}:${line}: ${match[1]} is for a page that tells a story; use Elevated for the step a person acts on, or Process, Outlined, Tinted or Flush.`;
    });
  });
}

/**
 * An app's own stylesheet reaches every button there is. A hover fill in it outweighs the quieter
 * kinds' own and leaves their text on the wrong color, so a hover there may only tint.
 */
export function checkSharedHoverFill(sources) {
  const violations = [];
  for (const [file, source] of Object.entries(sources)) {
    const rules = source.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
    for (const rule of rules.matchAll(/([^{}]*\bbutton\b[^{}]*:hover[^{}]*)\{([^{}]*)\}/g)) {
      if (!/(?:^|[;\s])background(?:-color)?\s*:/.test(rule[2])) continue;
      const line = rules.slice(0, rule.index + rule[1].search(/\S/)).split("\n").length;
      violations.push(`${file}:${line}: a shared button hover must tint with background-image, not set a fill.`);
    }
  }
  return violations;
}

/**
 * A touch screen keeps `:hover` on the last thing tapped, so a hover style outside
 * `@media (hover: hover)` leaves a tapped control looking chosen. Easing alone paints nothing.
 */
export function checkTouchHover(sources) {
  const violations = [];
  for (const [file, source] of Object.entries(sources)) {
    const rules = source.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
    const open = [];
    let start = 0;
    for (const { 0: brace, index } of rules.matchAll(/[{};]/g)) {
      const text = rules.slice(start, index);
      start = index + 1;
      if (brace === "{") {
        const hovers = text.replaceAll(":not(:hover)", "").includes(":hover");
        const paints = !/^\s*transition(?:-[\w-]+)?:[^;{}]*;?\s*\}/.test(rules.slice(start));
        if (hovers && paints && !open.some((prelude) => /@media\b.*\(hover: hover\)/.test(prelude))) {
          const line = rules.slice(0, index - text.trimStart().length).split("\n").length;
          violations.push(`${file}:${line}: put a :hover style inside @media (hover: hover); a tap leaves it on.`);
        }
        open.push(text);
      } else if (brace === "}") {
        open.pop();
      }
    }
  }
  return violations;
}

/** The apps whose statuses and tags are all the kit's. */
const badgeApps = ["admin", "marketplace", "public"].map((app) => `${governedPrefix}${app}/`);
/** The count on a navigation entry sits over its icon, so it is not one of the page's badges. */
const ownBadgeFiles = new Set([`${governedPrefix}marketplace/src/views/market_nav.css`]);

/**
 * A status or a tag is the kit's Badge. A page's own copy loses its outline when forced colors
 * replace its fill, and its tones drift from the other pages'.
 */
export function checkLocalBadges(sources) {
  const violations = [];
  for (const [file, source] of Object.entries(sources)) {
    if (!badgeApps.some((app) => file.startsWith(app)) || ownBadgeFiles.has(file)) continue;
    const rules = source.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
    for (const rule of rules.matchAll(/\.(badge|pill|tag)(?![\w-])/g)) {
      const line = rules.slice(0, rule.index).split("\n").length;
      violations.push(
        `${file}:${line}: draw .${rule[1]} with platform::ui::badge::Badge instead of a page's own rule.`,
      );
    }
  }
  return violations;
}

const ownTableFiles = new Set([
  "deployables/corten-pilot/admin/src/views/table_sheet.css",
  // On a phone each item here is a card with its action beside its name, not a stack of labelled lines.
  "deployables/corten-pilot/admin/src/operations/views/attention_page.css",
  "deployables/corten-pilot/admin/src/catalog/views/attention_panel.css",
]);

/** An admin list's cells, header and lines are TableSheet's, so one table reads like the next. */
export function checkLocalTables(sources) {
  const violations = [];
  for (const [file, source] of Object.entries(sources)) {
    if (!file.startsWith("deployables/corten-pilot/admin/") || ownTableFiles.has(file)) continue;
    const rules = source.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
    for (const rule of rules.matchAll(/\bborder-collapse:/g)) {
      const line = rules.slice(0, rule.index).split("\n").length;
      violations.push(`${file}:${line}: lay the table on crate::views::TableSheet instead of a page's own rules.`);
    }
  }
  return violations;
}

const onSheet = /TableSheet[^\n]*\}>\s*<(?:Kit)?Table layout=\{(?:TableLayout::\w+|layout)\}>\s*$/;

/** The kit's table alone has the kit's cells, so an admin list lies on the sheet every other one does. */
export function checkBareTables(sources) {
  const violations = [];
  for (const [file, source] of Object.entries(sources)) {
    if (!file.startsWith("deployables/corten-pilot/admin/") || file.endsWith("/tests.rs")) continue;
    if (ownTableFiles.has(file.replace(/\.rs$/, ".css"))) continue;
    for (const table of source.matchAll(/<table\b/g)) {
      const before = source.slice(0, table.index);
      if (onSheet.test(before)) continue;
      violations.push(
        `${file}:${before.split("\n").length}: put crate::views::TableSheet and the kit's Table around the table.`,
      );
    }
  }
  return violations;
}

/** A choice drawn as a pill is the platform's, so what is chosen looks the same on every page. */
export function checkLocalChips(sources) {
  const violations = [];
  for (const [file, source] of Object.entries(sources)) {
    if (!badgeApps.some((app) => file.startsWith(app))) continue;
    const rules = source.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
    for (const rule of rules.matchAll(/\.chip(?![\w-])/g)) {
      const line = rules.slice(0, rule.index).split("\n").length;
      violations.push(`${file}:${line}: draw .chip with platform::ui::chip::Chip instead of a page's own rule.`);
    }
  }
  return violations;
}

/**
 * The line above a title is the platform's, so it has one size and one color on every page. The two story
 * pages set their own beside a headline of their own.
 */
export function checkLocalEyebrows(sources) {
  const violations = [];
  for (const [file, source] of Object.entries(sources)) {
    if (!badgeApps.some((app) => file.startsWith(app)) || storyPages.has(file.replace(/css$/, "rs"))) continue;
    const rules = source.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
    for (const rule of rules.matchAll(/\.(eyebrow|kicker)(?![\w-])/g)) {
      const line = rules.slice(0, rule.index).split("\n").length;
      violations.push(
        `${file}:${line}: draw .${rule[1]} with platform::heading::Eyebrow instead of a page's own rule.`,
      );
    }
  }
  return violations;
}

/** The kit's own sizes: the tags that size a heading straight inside them, and the levels each one sizes. */
const headingHolders = [
  [/\bCardHeader\b|^<Alert\b/, /^<h[2-6]/],
  [/\b(?:DialogHeader|SheetHeader|Callout)\b/, /^<h[23]/],
];
// The last tag before a heading. `Option<Callout>` in a signature is no tag: a component's name has a space after it.
const tagStart = String.raw`<(?:/[A-Za-z]|[a-z][\w-]*[\s>]|[A-Z][\w:]*\s)`;
const lastTag = new RegExp(String.raw`${tagStart}(?:(?!${tagStart})[\s\S])*$`);
const sharedHeading = /\b(?:(?:Page|Lead|Part|Sub|Reading)Title|Eyebrow|VisuallyHidden|Badge) \{/;

/** Whether a rule for `name` itself, not for something inside it, sets a text size at every width. */
function sizesText(css, name) {
  const rules = css
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/@(?:media|container)[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, "");
  const own = new RegExp(String.raw`[.]${name}(?![\w-])[^\s>+~,]*\s*(?:,|$)`);
  return [...rules.matchAll(/([^{}]+)\{([^{}]*)\}/g)].some(
    ([, selector, body]) => own.test(selector) && /(?:^|[;\s])font(?:-size)?\s*:\s*(?!inherit)\S/.test(body),
  );
}

/** The stylesheet a component draws its own classes from: the one it names, or its own. */
function stylesheetOf(before) {
  const [, args, name] =
    [...before.matchAll(/#\[component\(([^\]]*)\)\]\s*(?:#\[[^\]]*\]\s*)*(?:pub(?:\([^)]*\))? )?fn (\w+)/g)].pop() ??
    [];
  const owner = args?.match(/css = (?:\w+::)*(\w+)/)?.[1] ?? name ?? "";
  return kebab(owner).replaceAll("-", "_");
}
const kebab = (name) => name.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();

/**
 * A heading takes one of the shared sizes, a class of its page that sets one, or sits where the kit gives it
 * one. Any other is as big as the browser likes.
 */
export function checkBareHeadings(views, styles) {
  const violations = [];
  const classes = new RegExp(String.raw`\bclass=${braced(3)}`);
  const tag = new RegExp(String.raw`<h[1-6]\b(?:[^>{"]|"[^"]*"|${braced(3)})*>`, "g");
  for (const [file, source] of Object.entries(views)) {
    if (file.startsWith("deployables/corten-pilot/platform/") || file.endsWith("/tests.rs")) continue;
    const markup = source.replace(/(?<![:"\w])\/\/.*$/gm, (comment) => " ".repeat(comment.length));
    for (const heading of markup.matchAll(tag)) {
      const before = markup.slice(0, heading.index);
      const [holder = ""] = before.match(lastTag) ?? [];
      if (headingHolders.some(([box, level]) => box.test(holder) && level.test(heading[0]))) continue;
      if (sharedHeading.test(heading[0])) continue;
      const sheet = `/${stylesheetOf(before)}.css`;
      const [drawn = ""] = heading[0].match(classes) ?? [];
      const own = [...drawn.matchAll(/\b[A-Z]\w*\b/g)].map(([name]) => kebab(name));
      const sized = Object.entries(styles).some(
        ([path, css]) => path.endsWith(sheet) && own.some((name) => sizesText(css, name)),
      );
      if (sized) continue;
      const line = before.split("\n").length;
      violations.push(`${file}:${line}: size the heading with platform::heading, or put it in the kit's header.`);
    }
  }
  return violations;
}

// Checkout's way back can also let go of the stock it holds, so there it is a button.
const ownWayBack = new Set(["deployables/corten-pilot/marketplace/src/views/checkout_page.rs"]);

/**
 * The way back is the first line of a page's head and looks the same on every page. Where going back is the
 * next thing to do, it is the page's primary button.
 */
export function checkWayBack(styles, views) {
  const violations = [];
  for (const [file, source] of Object.entries(styles)) {
    if (!badgeApps.some((app) => file.startsWith(app))) continue;
    const rules = source.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
    for (const rule of rules.matchAll(/\.back(?:-link)?(?![\w-])/g)) {
      const line = rules.slice(0, rule.index).split("\n").length;
      violations.push(
        `${file}:${line}: draw the way back with platform::heading::BackLink instead of a page's own rule.`,
      );
    }
  }
  for (const [file, source] of Object.entries(views)) {
    if (ownWayBack.has(file)) continue;
    for (const head of source.matchAll(/<header\b[\s\S]*?<\/header>/g)) {
      for (const link of head[0].matchAll(
        /<a\b(?![^>]*primary\(\))(?:[^>]*\shref=\{&?(?:\w+\.)*back(?:_\w+)?(?:\.\w+\(\))*\}|[^>]*>\s*\{(?:[\w.]*(?:_back|\.back|\bback)(?:_to_\w+)?\b|\*?label\}))/g,
      )) {
        const line = source.slice(0, head.index + link.index).split("\n").length;
        violations.push(`${file}:${line}: put the way back first in the head with platform::heading::BackLink.`);
      }
    }
    // A plain link back at the end of a page is the head's own link, put where nobody looks for it.
    const body = source.replace(/<header\b[\s\S]*?<\/header>/g, (head) => head.replace(/[^\n]/g, " "));
    for (const link of body.matchAll(/<a\b(?![^>]*\bclass=)[^>]*>\s*\{[\w.]*(?:_back|\.back)(?:_to_\w+)?\(\)\}/g)) {
      const line = body.slice(0, link.index).split("\n").length;
      violations.push(`${file}:${line}: put the way back first in the head with platform::heading::BackLink.`);
    }
  }
  return violations;
}

/**
 * What a page offers stands beside its title in a `HeadRow`. Inside the `HeadStack` it drops under the
 * title at every width, so the same kind of page looks different from one screen to the next.
 */
export function checkHeadActions(views) {
  const violations = [];
  for (const [file, source] of Object.entries(views)) {
    if (file.endsWith("/tests.rs")) continue;
    for (const stack of source.matchAll(/<(header|div)\b(?=[^>]*HeadStack \{\})/g)) {
      const rest = source.slice(stack.index);
      let depth = 0;
      let end = rest.length;
      for (const tag of rest.matchAll(new RegExp(`<(/?)${stack[1]}\\b`, "g"))) {
        depth += tag[1] ? -1 : 1;
        if (depth === 0) {
          end = tag.index;
          break;
        }
      }
      const action = rest
        .slice(0, end)
        .match(/<(?:nav|form|button)\b|\{(?:primary|outline|ghost|destructive)\(\)\}|\{Button \{/);
      if (!action) continue;
      const line = source.slice(0, stack.index + action.index).split("\n").length;
      violations.push(`${file}:${line}: put a page's actions beside its HeadStack, in a HeadRow.`);
    }
  }
  return violations;
}

/** A button that does not lead is outline. The kit's filled gray one would be a second way to say it. */
export function checkButtonKinds(views) {
  // The kit's own Button names every kind it has.
  const pages = Object.entries(views).filter(([file]) => !file.startsWith("deployables/corten-pilot/platform/src/ui/"));
  return pages.flatMap(([file, source]) =>
    [...source.matchAll(/ButtonVariant::Secondary/g)].map((use) => {
      const line = source.slice(0, use.index).split("\n").length;
      return `${file}:${line}: draw a button that does not lead as outline, not secondary.`;
    }),
  );
}

/** The selectors of a rule: a comma inside `:is(...)` does not end one. */
function selectorsOf(prelude) {
  const selectors = [""];
  let depth = 0;
  for (const character of prelude) {
    if (character === "(") depth += 1;
    if (character === ")") depth -= 1;
    if (character === "," && depth === 0) selectors.push("");
    else selectors[selectors.length - 1] += character;
  }
  return selectors.map((selector) => selector.trim());
}

const chosen = /\[aria-(?:current|pressed|selected)\b|\.(?:current|chosen|selected)(?![\w-])|:has\([^)]*:checked/;
const solidFill =
  /(?:^|[;\s])background(?:-color)?\s*:\s*var\(--(?:primary|color-primary|color-text|foreground)\s*[,)]/;

/**
 * What is chosen is soft primary or raised. A solid fill is what a button that does something looks
 * like, so a filter or a page number filled that way reads as the page's main action. A step is
 * where someone is, not a choice, and a mark drawn beside a chosen name is not its fill.
 */
export function checkChosenFill(sources) {
  const violations = [];
  for (const [file, source] of Object.entries(sources)) {
    const rules = source.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
    for (const rule of rules.matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
      const [, selector, styles] = rule;
      const fills = selectorsOf(selector).some(
        (one) => chosen.test(one) && !/\[aria-current=["']?step["']?\]/.test(one) && !/::(?:before|after)$/.test(one),
      );
      if (!fills || !solidFill.test(styles)) continue;
      const line = rules.slice(0, rule.index + selector.search(/\S/)).split("\n").length;
      violations.push(`${file}:${line}: mark what is chosen with --color-primary-soft, not a button's solid fill.`);
    }
  }
  return violations;
}

/**
 * Digits that line up are figures, and figures have one face. A rule that asks for both the figures
 * and the headings' face is one of the two: a figure in the wrong face, or words with no digits to line up.
 */
export function checkFigureFace(sources) {
  const violations = [];
  for (const [file, source] of Object.entries(sources)) {
    const rules = source.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
    for (const rule of rules.matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
      const [, selector, styles] = rule;
      if (!/\btabular-nums\b/.test(styles) || !/var\(--font-display\)/.test(styles)) continue;
      const line = rules.slice(0, rule.index + selector.search(/\S/)).split("\n").length;
      violations.push(`${file}:${line}: set a figure in --font-mono; words in --font-display need no tabular-nums.`);
    }
  }
  return violations;
}

/** The summary folded above a page's work on a phone is the kit's, so all of them open, wrap and hide alike. */
export function checkLocalPhoneSummaries(sources) {
  return Object.entries(sources).flatMap(([file, source]) => {
    if (!file.startsWith(`${governedPrefix}marketplace/`)) return [];
    const rules = source.replace(/\/\*[\s\S]*?\*\//g, "");
    return /\.(?:mobile|phone)-summary/.test(rules)
      ? [
          `${file}: draw the folded summary with platform::ui::phone_summary::PhoneSummary instead of a page's own rule.`,
        ]
      : [];
  });
}

/** What a dashed edge may still mean, and where: a place to drop a file, a picture that is missing, a test label's stamp. */
const dashedPlaces = new Map([
  ["deployables/corten-pilot/marketplace/src/views/imports_page.css", /input\[type="file"\]/],
  ["deployables/corten-pilot/marketplace/src/views/new_listing_page.css", /\.photos(?![\w-])/],
  ["deployables/corten-pilot/marketplace/src/views/seller_listing_page.css", /\.drop(?![\w-])/],
  ["deployables/corten-pilot/marketplace/src/views/batch_documents_page.css", /\.test(?![\w-])/],
  ["deployables/corten-pilot/platform/src/ui/missing_picture.css", /\.missing-picture(?![\w-])/],
]);

/** A dashed edge says "put something here". Around "nothing here yet" it invites a drop that does nothing. */
export function checkDashedBorders(sources) {
  const violations = [];
  for (const [file, source] of Object.entries(sources)) {
    const rules = source.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
    for (const rule of rules.matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
      const [, selector, styles] = rule;
      if (!/(?:\bborder[\w-]*|--[\w-]+)\s*:[^;]*\b(?:dashed|dotted)\b/.test(styles)) continue;
      const allowed = dashedPlaces.get(file);
      if (allowed && selectorsOf(selector).every((one) => allowed.test(one))) continue;
      const line = rules.slice(0, rule.index + selector.search(/\S/)).split("\n").length;
      violations.push(
        `${file}:${line}: say that a list is empty with platform::ui::empty_state::EmptyState, not a dashed box.`,
      );
    }
  }
  return violations;
}

/** A tag up to its own end: a `>` inside a quoted value or a braced expression does not close it. */
const braced = (depth) => (depth === 0 ? String.raw`\{[^{}]*\}` : String.raw`\{(?:[^{}]|${braced(depth - 1)})*\}`);
const openerTag = new RegExp(String.raw`<(button|summary|a)\b(?:[^>{"]|"[^"]*"|${braced(3)})*>`, "g");

/**
 * Red is for what cannot be undone, so the control that only asks about it is quiet: one that opens
 * a dialog or a fold, and a link, which never acts by itself.
 */
export function checkQuietOpeners(sources) {
  const violations = [];
  for (const [file, source] of Object.entries(sources)) {
    // A test quotes pieces of tags, which have no end to read to.
    if (file.endsWith("/tests.rs")) continue;
    for (const tag of source.matchAll(openerTag)) {
      const opens = tag[1] !== "button" || /command="show-modal"/.test(tag[0]);
      if (opens && /destructive\(\)|ButtonVariant::Destructive/.test(tag[0])) {
        const line = source.slice(0, tag.index).split("\n").length;
        violations.push(`${file}:${line}: draw the control that opens a question as outline; only its confirm is red.`);
      }
    }
  }
  return violations;
}

const classValue = new RegExp(String.raw`\bclass=${braced(3)}`, "g");

/** The stylesheet classes a view puts on one kind of tag: `class={(outline(), Wide)}` names `wide`. */
function classesOn(tags, view = "") {
  const named = new Set();
  for (const [tag] of view.matchAll(tags)) {
    for (const [value] of tag.matchAll(classValue)) {
      for (const [name] of value.matchAll(/\b[A-Z]\w*/g)) {
        named.add(name.replace(/(?!^)([A-Z])/g, "-$1").toLowerCase());
      }
    }
  }
  return named;
}

/** What a selector styles: its last compound, without what `:has` and `:not` only ask about. */
function subjectOf(selector) {
  return selector
    .replace(/:(?:has|not)\([^)]*\)/g, "")
    .split(/[\s>+~]+(?![^([]*[)\]])/)
    .at(-1);
}

const buttonTag = new RegExp(String.raw`<button\b(?:[^>{"]|"[^"]*"|${braced(3)})*>`, "g");
const redPaint = /(?:^|[;\s])(?:color|background(?:-color)?|border(?:-color)?)\s*:[^;]*var\(--color-danger\s*[,)]/;

/**
 * A red button is the shared destructive one, so red always means the same thing. A page that colors
 * its own button red, or only its words, makes a second kind that no other page has.
 */
export function checkOwnRedButtons(styles, views) {
  const violations = [];
  for (const [file, source] of Object.entries(styles)) {
    if (!badgeApps.some((app) => file.startsWith(app))) continue;
    const named = classesOn(buttonTag, views[file.replace(/css$/, "rs")]);
    const rules = source.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
    for (const rule of rules.matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
      const [, prelude, declarations] = rule;
      if (!redPaint.test(declarations)) continue;
      const drawn = selectorsOf(prelude).some((selector) => {
        const subject = subjectOf(selector);
        return (
          /^button(?![\w-])/.test(subject) || [...subject.matchAll(/\.([\w-]+)/g)].some(([, name]) => named.has(name))
        );
      });
      if (!drawn) continue;
      const line = rules.slice(0, rule.index + prelude.search(/\S/)).split("\n").length;
      violations.push(`${file}:${line}: draw a red button with platform::buttons::destructive, not a page's own rule.`);
    }
  }
  return violations;
}

const formTag = new RegExp(String.raw`<form\b(?:[^>{"]|"[^"]*"|${braced(3)})*>`, "g");

/**
 * Narrowing a list is never what a page is for, so Apply beside its filters is outline. Filled, it
 * outranks the create or the decision the page leads with. A form without a method is a GET one. The
 * phone's filter sheet is not one of these: "Show results" is the one thing to do there, so it leads.
 */
export function checkFilterSubmits(sources) {
  const violations = [];
  for (const [file, source] of Object.entries(sources)) {
    if (file.endsWith("/tests.rs")) continue;
    for (const form of source.matchAll(formTag)) {
      if (/method=(?!"get")/.test(form[0])) continue;
      const start = form.index + form[0].length;
      const body = source.slice(start, source.indexOf("</form>", start));
      for (const button of body.matchAll(openerTag)) {
        if (button[1] !== "button" || !/\bprimary\(\)|ButtonVariant::Primary/.test(button[0])) continue;
        const end = button.index + button[0].length;
        const words = body.slice(end, body.indexOf("</button>", end));
        if (!/role="search"/.test(form[0]) && !/apply|filter/i.test(words)) continue;
        const line = source.slice(0, start + button.index).split("\n").length;
        violations.push(
          `${file}:${line}: draw a filter form's button as outline; the page's main action is the filled one.`,
        );
      }
    }
  }
  return violations;
}

const fieldTag = new RegExp(String.raw`<(?:input|select|textarea)\b(?:[^>{"]|"[^"]*"|${braced(3)})*>`, "g");
const fieldPaint = /(?:^|[;\s])(?:border(?:-[\w-]+)?|outline(?:-[\w-]+)?|background(?:-color)?|box-shadow)\s*:/;
const ownFields = new Set([
  // Where a file is dropped, not a line to type in.
  'deployables/corten-pilot/marketplace/src/views/imports_page.css .field input[type="file"]',
  // The marketplace's search has one shape wherever it stands, in the header and on Browse.
  "deployables/corten-pilot/marketplace/src/views/market_nav.css .search .words",
  // The landing page's closing form lies on its dark scene.
  'deployables/corten-pilot/public/src/views/home_page.css .section[data-section="final_cta"] .input',
]);

/**
 * What someone types in or picks from has one box in every app, drawn by page_canvas.css. A page gives a
 * field its place, its width and, with --control-height and --control-font-size, its size.
 */
export function checkLocalFields(styles, views) {
  const violations = [];
  for (const [file, source] of Object.entries(styles)) {
    if (!badgeApps.some((app) => file.startsWith(app))) continue;
    const named = classesOn(fieldTag, views[file.replace(/css$/, "rs")]);
    const rules = source.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
    for (const rule of rules.matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
      const [, prelude, declarations] = rule;
      if (!fieldPaint.test(declarations)) continue;
      const drawn = selectorsOf(prelude).some((selector) => {
        if (ownFields.has(`${file} ${selector}`) || /::[\w-]+$/.test(selector)) return false;
        const subject = subjectOf(selector);
        if (/\[type=["']?(?:checkbox|radio|range)/.test(subject)) return false;
        return (
          /(?:^|[(,]\s*)(?:input|select|textarea)(?![\w-])/.test(subject) ||
          [...subject.matchAll(/\.([\w-]+)/g)].some(([, name]) => named.has(name))
        );
      });
      if (!drawn) continue;
      const line = rules.slice(0, rule.index + prelude.search(/\S/)).split("\n").length;
      violations.push(`${file}:${line}: leave a field's border and fill to platform's page_canvas.css.`);
    }
  }
  return violations;
}

const foldTag = new RegExp(
  String.raw`<details\b(?:[^>{"]|"[^"]*"|${braced(3)})*>\s*<summary\b(?:[^>{"]|"[^"]*"|${braced(3)})*>`,
  "g",
);
const marketplaceViews = "deployables/corten-pilot/marketplace/src/views/";
const catalogViews = "deployables/corten-pilot/admin/src/catalog/views/";
/** Folds whose closed line is more than a title, and what each is. */
const ownFolds = new Map([
  // The header's menus.
  [`${marketplaceViews}market_nav.rs`, /<details>|class=\{(?:Account|Group)\}/],
  // A group of filters in the rail.
  [`${marketplaceViews}search_page.rs`, /class=\{(?:Facet|More)\}/],
  // A saved answer with its Change.
  [`${marketplaceViews}sell_checkout_page.rs`, /class=\{Saved\}/],
  // An offer with its price.
  [`${marketplaceViews}item_detail.rs`, /class=\{ProductBuy\}/],
  // What a cheaper seller would save.
  [`${marketplaceViews}cart_item.rs`, /class=\{Comparison\}/],
  // The public site's questions and its fee note.
  ["deployables/corten-pilot/public/src/views/home_page.rs", /class=\{(?:GroupItem|Disclosure)\}/],
  ["deployables/corten-pilot/public/src/views/compare_page.rs", /class=\{GroupItem\}/],
  // A box in the kit's Accordion look whose line carries a state, a count or its own hooks.
  [`${marketplaceViews}shipment_page.rs`, /class=\{\(Accordion \{\}, AddressGroup\)\}/],
  [`${catalogViews}integrations_page.rs`, /class=\{\(Accordion \{\}, Drawer\)\}/],
  [`${catalogViews}import_context.rs`, /class=\{\(Accordion \{\}, Bar, /],
  [`${catalogViews}profile_sections.rs`, /class=\{\(Accordion \{\}, Sheet\)\}/],
  [`${catalogViews}provider_page.rs`, /class=\{\(Accordion \{\}, JobBox\)\}/],
  [`${catalogViews}validation.rs`, /class=\{\(Accordion \{\}, Sheet\)\}/],
]);

/**
 * What a page folds opens from one of three things: a box with a title (`Fold`, or the kit's `Accordion`
 * for a list of them that opens one at a time, so with a `name`), a line of text inside a part (`FoldLine`), or a button.
 */
export function checkFolds(views) {
  const violations = [];
  for (const [file, source] of Object.entries(views)) {
    if (file.startsWith("deployables/corten-pilot/platform/") || file.endsWith("/tests.rs")) continue;
    for (const fold of source.matchAll(foldTag)) {
      const [tag] = fold;
      const [box] = tag.split(/<summary\b/);
      const oneOfMany = /Accordion \{\}/.test(box) && /\sname=/.test(box);
      if (oneOfMany || /\b(?:primary|outline|ghost)\(\)/.test(tag) || ownFolds.get(file)?.test(tag)) continue;
      const line = source.slice(0, fold.index).split("\n").length;
      violations.push(`${file}:${line}: fold it with platform::fold::Fold, or FoldLine inside a part.`);
    }
  }
  return violations;
}

/** "3 result(s)" asks the reader to finish the grammar. Put the count after a plural, or give the text both forms. */
export function checkPluralMarks(catalogs) {
  return Object.entries(catalogs).flatMap(([file, source]) =>
    source
      .split("\n")
      .flatMap((text, index) =>
        /[a-z]\((?:s|es)\)/.test(text)
          ? [`${file}:${index + 1}: write "Results: {count}" or both plural forms instead of "result(s)".`]
          : [],
      ),
  );
}

/** Counts the rules in which a page draws its own button. `.danger` alone also names warnings, so it does not count. */
export function countLocalButtons(source) {
  const rules = source.replace(/\/\*[\s\S]*?\*\//g, "");
  return [...rules.matchAll(/([^{}]+)\{/g)].filter(([, selector]) =>
    /\.(?:button|primary|secondary|outline|ghost|danger-button|destructive)(?![\w-])/.test(selector),
  ).length;
}

/** Counts the rules in which a page fills a box of its own with a status color. */
export function countLocalNotices(source) {
  const rules = source.replace(/\/\*[\s\S]*?\*\//g, "");
  return [...rules.matchAll(/\{([^{}]*)\}/g)].filter(([, styles]) =>
    /(?:^|[;\s])background(?:-color)?\s*:[^;]*var\(--color-(?:info|success|warning|danger)-soft\b/.test(styles),
  ).length;
}

/**
 * Counts the rules in which a page sizes a heading itself: they name the headings' face, or give a size
 * to an `h1` to `h4`, which has that face already.
 */
export function countLocalHeadings(source) {
  const rules = source.replace(/\/\*[\s\S]*?\*\//g, "");
  return [...rules.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(
    ([, selector, styles]) =>
      /var\(--font-display\b/.test(styles) ||
      (/(?:^|[\s>+~])h[1-4](?![\w-])[^\s>+~,]*\s*(?:,|$)/.test(selector) &&
        /(?:^|[;\s])font(?:-size)?\s*:/.test(styles)),
  ).length;
}

/** Counts the rules in which a page mixes a gradient of its own instead of taking a surface role's. */
export function countLocalWashes(source) {
  const rules = source.replace(/\/\*[\s\S]*?\*\//g, "");
  return [...rules.matchAll(/\{([^{}]*)\}/g)].filter(([, styles]) => /\bgradient\(|-gradient\(/.test(styles)).length;
}

function collectLocalCounts(sources, count) {
  return Object.fromEntries(
    Object.entries(sources)
      .filter(([file]) => /^deployables\/corten-pilot\/(?:admin|marketplace|public)\//.test(file))
      .map(([file, source]) => [file, count(source)])
      .filter(([, rules]) => rules > 0)
      .sort(([left], [right]) => left.localeCompare(right, "en")),
  );
}

export const collectLocalButtonCounts = (sources) => collectLocalCounts(sources, countLocalButtons);
export const collectLocalNoticeCounts = (sources) => collectLocalCounts(sources, countLocalNotices);
export const collectLocalHeadingCounts = (sources) => collectLocalCounts(sources, countLocalHeadings);
export const collectLocalWashCounts = (sources) => collectLocalCounts(sources, countLocalWashes);

/**
 * What the platform draws, a page does not draw again: its copy differs from the other pages', and a
 * fix to the shared one never reaches it. The copies there still are may only go down. A page that
 * drew fewer also has to lower its budget, or the next change could use up what this one saved.
 */
function compareLocalCounts(current, baseline, what, shared) {
  return [...new Set([...Object.keys(current), ...Object.keys(baseline)])].flatMap((file) => {
    const count = current[file] ?? 0;
    const allowed = baseline[file] ?? 0;
    if (count > allowed) {
      return [`${file}: ${count} ${what} rules, ${allowed} allowed; use ${shared}.`];
    }
    if (count < allowed) {
      return [
        `${file}: ${count} ${what} rules, ${allowed} budgeted; run node scripts/check-corten-paint-drift.mjs --write.`,
      ];
    }
    return [];
  });
}

export const compareLocalButtonCounts = (current, baseline) =>
  compareLocalCounts(current, baseline, "button", "platform::ui::button::Button");
export const compareLocalNoticeCounts = (current, baseline) =>
  compareLocalCounts(current, baseline, "notice", "platform::callout::Callout");
export const compareLocalHeadingCounts = (current, baseline) =>
  compareLocalCounts(current, baseline, "heading", "a size from platform::heading");
export const compareLocalWashCounts = (current, baseline) =>
  compareLocalCounts(current, baseline, "gradient", "a role from platform::surface");

async function readCortenStyles(rootDir) {
  const files = await collectFiles(path.join(rootDir, "deployables", "corten-pilot"), {
    extensions: new Set([".css"]),
  });
  return Object.fromEntries(
    files
      .map((filePath) => normalizeRelative(filePath, rootDir))
      .filter(isGoverned)
      .map((file) => [file, readFileSync(path.join(rootDir, file), "utf8")]),
  );
}

function readAppStyles(rootDir) {
  return Object.fromEntries(
    ["admin", "marketplace", "public"]
      .map((app) => `${governedPrefix}${app}/static/style.css`)
      .filter((file) => existsSync(path.join(rootDir, file)))
      .map((file) => [file, readFileSync(path.join(rootDir, file), "utf8")]),
  );
}

async function collectCortenViews(rootDir) {
  const files = await collectFiles(path.join(rootDir, "deployables", "corten-pilot"), { extensions: new Set([".rs"]) });
  return Object.fromEntries(
    files
      .map((filePath) => normalizeRelative(filePath, rootDir))
      .filter((file) => file.startsWith(governedPrefix) && file !== surfaceRolePath)
      .map((file) => [file, readFileSync(path.join(rootDir, file), "utf8")]),
  );
}

async function readCatalogs(rootDir) {
  const files = await collectFiles(path.join(rootDir, "deployables", "corten-pilot"), {
    extensions: new Set([".json"]),
  });
  return Object.fromEntries(
    files
      .map((filePath) => normalizeRelative(filePath, rootDir))
      .filter((file) => /^deployables\/corten-pilot\/(?:admin|marketplace|public)\/locales\//.test(file))
      .map((file) => [file, readFileSync(path.join(rootDir, file), "utf8")]),
  );
}

export async function checkCortenPaintDrift({ rootDir = repoRoot } = {}) {
  const current = await collectCortenPaintCounts({ rootDir });
  const baseline = loadBaseline(rootDir);
  const styles = await readCortenStyles(rootDir);
  const views = await collectCortenViews(rootDir);
  const buttons = collectLocalButtonCounts(styles);
  const notices = collectLocalNoticeCounts({ ...styles, ...readAppStyles(rootDir) });
  const headings = collectLocalHeadingCounts({ ...styles, ...readAppStyles(rootDir) });
  const washes = collectLocalWashCounts({ ...styles, ...readAppStyles(rootDir) });
  const violations = [
    ...compareCortenPaintCounts(current, baseline.files),
    ...compareLocalButtonCounts(buttons, baseline.buttons),
    ...compareLocalNoticeCounts(notices, baseline.notices),
    ...compareLocalHeadingCounts(headings, baseline.headings),
    ...compareLocalWashCounts(washes, baseline.washes),
    ...checkSemanticPaintFiles(current),
    ...checkSpotlightTheme(views),
    ...checkStorySurfaces(views),
    ...checkSurfaceRoles({
      react: readFileSync(path.join(rootDir, reactSurfacePath), "utf8"),
      corten: readFileSync(path.join(rootDir, surfaceRolePath), "utf8"),
      language: readFileSync(path.join(rootDir, languagePath), "utf8"),
    }),
    ...checkQuietOpeners(views),
    ...checkFilterSubmits(views),
    ...checkPluralMarks(await readCatalogs(rootDir)),
    ...checkSharedHoverFill(readAppStyles(rootDir)),
    ...checkTouchHover({ ...styles, ...readAppStyles(rootDir) }),
    ...checkLocalBadges(styles),
    ...checkLocalTables(styles),
    ...checkBareTables(views),
    ...checkLocalChips(styles),
    ...checkLocalEyebrows(styles),
    ...checkWayBack(styles, views),
    ...checkHeadActions(views),
    ...checkBareHeadings(views, styles),
    ...checkButtonKinds(views),
    ...checkLocalFields({ ...styles, ...readAppStyles(rootDir) }, views),
    ...checkFolds(views),
    ...checkOwnRedButtons(styles, views),
    ...checkChosenFill({ ...styles, ...readAppStyles(rootDir) }),
    ...checkFigureFace({ ...styles, ...readAppStyles(rootDir) }),
    ...checkLocalPhoneSummaries(styles),
    ...checkDashedBorders({ ...styles, ...readAppStyles(rootDir) }),
  ].sort();
  return {
    passed: violations.length === 0,
    current,
    buttons,
    notices,
    headings,
    washes,
    baseline,
    violations,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const rootDir = repoRoot;
  if (process.argv.includes("--write")) {
    const current = await collectCortenPaintCounts({ rootDir });
    const styles = await readCortenStyles(rootDir);
    const buttons = collectLocalButtonCounts(styles);
    const notices = collectLocalNoticeCounts({ ...styles, ...readAppStyles(rootDir) });
    const headings = collectLocalHeadingCounts({ ...styles, ...readAppStyles(rootDir) });
    const washes = collectLocalWashCounts({ ...styles, ...readAppStyles(rootDir) });
    const description =
      "Counts that may only go down. files: raw paint literals; move a file to semantic tokens. buttons: rules that draw a page's own button; use platform::ui::button::Button. notices: rules that fill a page's own box with a status color; use platform::callout::Callout. headings: rules that set words in the headings' face at a size of their own; use platform::heading. washes: rules that mix a page's own gradient; use platform::surface.";
    writeFileSync(
      path.join(rootDir, baselineRelativePath),
      `${JSON.stringify({ version: 1, description, files: current, buttons, notices, headings, washes }, null, 2)}\n`,
      "utf8",
    );
    console.log(`Wrote ${baselineRelativePath} (${Object.keys(current).length} files).`);
    process.exit(0);
  }
  const result = await checkCortenPaintDrift({ rootDir });
  if (!result.passed) {
    console.error("Corten paint drift guard failed:");
    for (const violation of result.violations) console.error(`- ${violation}`);
    process.exit(1);
  }
  console.log(`Corten paint drift guard passed (${Object.keys(result.current).length} ratcheted files).`);
}

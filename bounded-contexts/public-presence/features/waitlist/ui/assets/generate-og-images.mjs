// Generates the committed 1200x630 Open Graph / Twitter card images for the
// public landing surfaces: the default landing card, one card per launch
// game (the `?game=` roster campaign-link variants), and the founders-offer
// terms card. SVG composed from the design-system brand mark
// and dark-theme palette, rasterized to PNG with sharp -- no runtime OG
// service, no design tooling. Outputs are committed, so consumers never
// re-render them at build time.
//
// Re-run after changing card copy or the brand palette:
//   pnpm --filter @chase-sets/public-presence run generate:og-images
//   node --import tsx deployables/corten-pilot/scripts/export.mjs
import { stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const assetsDir = path.dirname(fileURLToPath(import.meta.url));

const WIDTH = 1200;
const HEIGHT = 630;

// Design-system dark theme + brand gradient (packages/design-system/src/styles/styles.css
// and packages/design-system/src/brand/chase-sets-logo.tsx dark palette).
const palette = {
  background: "#020617",
  surface: "#0b1428",
  foreground: "#f8fafc",
  muted: "#94a3b8",
  gradientStart: "#b9863b",
  gradientMid: "#edd28d",
  gradientEnd: "#d4a94e",
};

// The two brand-mark paths from chaseSetsLogoSvg (viewBox 0 0 1254 1254).
const logoPaths = [
  "M638 66 L988 310 L867 395 L640 246 L423 393 L423 488 L735 706 L628 788 L272 538 L272 323 Z",
  "M647 385 L994 621 L994 852 L645 1108 L286 842 L399 759 L630 928 L832 778 L832 666 L540 461 Z",
];

const fontStack = `'IBM Plex Sans', 'Segoe UI', Arial, sans-serif`;

// These are campaign interests, not stock or coverage. Publisher examples are
// identified on the image itself because link previews travel without the page.
// See the public host's FEATURED-PRINTS.md for the approved files and withdrawal.
const prints = {
  pokemon: {
    file: "bulbasaur-166.webp",
    title: "Bulbasaur  ·  166/165",
    set: "Pokémon  /  Scarlet & Violet—151",
    credit: "© Pokémon/Nintendo/Creatures/GAME FREAK",
  },
  lorcana: {
    file: "ariel-137.webp",
    title: "Ariel - Whoseit Collector  ·  137/204",
    set: "Disney Lorcana  /  The First Chapter",
    credit: "Disney Lorcana © Disney",
  },
  onePiece: {
    file: "luffy-op01-003.webp",
    title: "Monkey.D.Luffy  ·  OP01-003",
    set: "One Piece  /  Romance Dawn",
    credit: "ONE PIECE © Eiichiro Oda/Shueisha, Toei Animation",
  },
};

const cards = [
  { name: "default", lines: ["Finish a set.", "Stock a shop."], print: prints.pokemon },
  { name: "pokemon", lines: ["Pokémon"], print: prints.pokemon },
  { name: "magic-the-gathering", lines: ["Magic:", "The Gathering"] },
  { name: "yu-gi-oh", lines: ["Yu-Gi-Oh!"] },
  { name: "disney-lorcana", lines: ["Disney", "Lorcana"], print: prints.lorcana },
  { name: "one-piece-card-game", lines: ["One Piece", "Card Game"], print: prints.onePiece },
  { name: "founders", lines: ["Founders", "offer terms"] },
];

function escapeXml(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function mark(x, y, size) {
  return `<g transform="translate(${x} ${y}) scale(${size / 1254})" fill="url(#logoGradient)">
    ${logoPaths.map((d) => `<path d="${d}"/>`).join("\n    ")}
  </g>`;
}

async function featured(print) {
  if (!print) return mark(691, 54, 465);
  const source = new URL(
    `../../../../../../deployables/corten-pilot/public/static/home/${print.file}`,
    import.meta.url,
  );
  // Keep the whole face, including legal lines, the SAMPLE mark and Ariel's
  // transparent surround. The publisher's square mat needs a larger viewport.
  const { data: image, info } = await sharp(fileURLToPath(source)).png().toBuffer({ resolveWithObject: true });
  const size = Math.min(Math.max(info.width, info.height), print === prints.lorcana ? 570 : 390);
  return `<image x="${922 - size / 2}" y="${263 - size / 2}" width="${size}" height="${size}"
       preserveAspectRatio="xMidYMid meet" xlink:href="data:image/png;base64,${image.toString("base64")}"/>
    <g text-anchor="middle" fill="${palette.foreground}">
      <text x="922" y="502" font-size="24" font-weight="600">${escapeXml(print.title)}</text>
      <text x="922" y="533" font-size="21">${escapeXml(print.set)}</text>
    </g>
    <text x="922" y="583" text-anchor="middle" fill="${palette.muted}" font-size="17">${escapeXml(print.credit)}</text>`;
}

async function cardSvg({ name, lines, print }) {
  const founders = name === "founders";
  const eyebrow = founders ? "Draft for review" : "For collectors and shops";
  const subtitle = founders
    ? "Eligibility, benefits and limits"
    : name === "default"
      ? "Singles, graded cards and sealed products"
      : "Choose your games on the waitlist.";
  const orbits = Array.from({ length: 24 }, (_, i) => `<ellipse rx="${132 + 23 * i}" ry="${84 + 12 * i}"/>`).join(
    "\n    ",
  );
  const size = lines.some((line) => line.length > 12) ? 82 : 94;
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}" font-family="${fontStack}">
  <defs>
    <linearGradient id="logoGradient" gradientUnits="userSpaceOnUse" x1="248" y1="420" x2="1012" y2="842">
      <stop offset="0" stop-color="${palette.gradientStart}"/>
      <stop offset="0.52" stop-color="${palette.gradientMid}"/>
      <stop offset="1" stop-color="${palette.gradientEnd}"/>
    </linearGradient>
    <radialGradient id="glow" cx="82%" cy="31%" r="69%">
      <stop stop-color="${print === prints.pokemon ? "#366859" : print === prints.lorcana ? "#146d8b" : "#633b89"}"/>
      <stop offset="0.48" stop-color="#292049"/>
      <stop offset="0.83" stop-color="${palette.surface}"/>
      <stop offset="1" stop-color="${palette.background}"/>
    </radialGradient>
    <linearGradient id="thread">
      <stop stop-color="#aeefff" stop-opacity="0"/>
      <stop offset="0.45" stop-color="#aeefff" stop-opacity="0.3"/>
      <stop offset="1" stop-color="#f4b6dd" stop-opacity="0.12"/>
    </linearGradient>
    <linearGradient id="shade" x2="0" y2="1">
      <stop stop-color="${palette.background}" stop-opacity="0"/>
      <stop offset="1" stop-color="${palette.background}" stop-opacity="0.88"/>
    </linearGradient>
    <path id="spark" d="M0 -17 Q2 -2 17 0 Q2 2 0 17 Q-2 2 -17 0 Q-2 -2 0 -17Z"/>
  </defs>
  <rect width="${WIDTH}" height="${HEIGHT}" fill="url(#glow)"/>
  <g transform="translate(922 263) rotate(-26)" fill="none" stroke="url(#thread)" stroke-width="1.5">
    ${orbits}
  </g>
  <rect y="413" width="${WIDTH}" height="217" fill="url(#shade)"/>
  <g fill="${palette.gradientMid}">
    <use xlink:href="#spark" x="713" y="174"/>
    <use xlink:href="#spark" x="1118" y="377"/>
    <use xlink:href="#spark" transform="translate(1103 106) scale(.56)"/>
  </g>
  ${mark(54, 42, 74)}
  <text x="139" y="92" font-size="39" font-weight="700" fill="${palette.foreground}">Chase Sets</text>
  <text x="72" y="206" font-size="22" font-weight="600" letter-spacing="3.8" fill="#b8c1ff">${eyebrow.toUpperCase()}</text>
  <g font-weight="700" letter-spacing="-4" font-size="${size}">
    ${lines.map((line, i) => `<text x="68" y="${lines.length === 1 ? 344 : 301 + i * 94}" fill="${i === 1 ? palette.gradientMid : palette.foreground}">${escapeXml(line)}</text>`).join("\n    ")}
  </g>
  <text x="72" y="459" font-size="29" fill="${palette.foreground}">${subtitle}</text>
  <text x="72" y="544" font-size="30" font-weight="600" fill="#b8c1ff">${founders ? "chasesets.com/founders" : "Request early access at chasesets.com"}</text>
  ${founders ? "" : `<text x="72" y="583" font-size="17" fill="${palette.muted}">Independent marketplace. No publisher endorsement.</text>`}
  ${await featured(print)}
</svg>`;
}

async function generate() {
  for (const card of cards) {
    const outputPath = path.join(assetsDir, `chase-sets-og-${card.name}.png`);
    await sharp(Buffer.from(await cardSvg(card)))
      .png({ compressionLevel: 9, palette: true })
      .toFile(outputPath);
    const metadata = await sharp(outputPath).metadata();
    if (metadata.width !== WIDTH || metadata.height !== HEIGHT) {
      throw new Error(`${outputPath} rendered at ${metadata.width}x${metadata.height}, expected ${WIDTH}x${HEIGHT}`);
    }
    const { size } = await stat(outputPath);
    console.log(`chase-sets-og-${card.name}.png (${size} bytes)`);
  }
}

generate().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

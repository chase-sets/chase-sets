// Holds every committed image of the brand mark to the gold and the shape of the design system's logo, by
// reading the logo's sources and decoding the images.
import { readdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import yaml from "yaml";
import sharp from "sharp";
import { repoRoot as root } from "../lib/repo.mjs";

const assets = "bounded-contexts/public-presence/features/waitlist/ui/assets";
const ogGenerator = `${assets}/generate-og-images.mjs`;
const logoSources = [
  "packages/design-system/src/brand/chase-sets-logo.svg",
  "packages/design-system/src/brand/chase-sets-logo.tsx",
];
const pngFiles = (directory) =>
  readdirSync(join(root, directory))
    .filter((name) => name.endsWith(".png"))
    .map((name) => `${directory}/${name}`);
const cardPaths = pngFiles(assets);
const iconPaths = ["marketplace", "admin"].flatMap((app) => pngFiles(`deployables/corten-pilot/${app}/static/icons`));

const fixture = JSON.parse(
  readFileSync(join(root, "packages/design-system/src/theme/__fixtures__/ink-foil-candidate-tokens.json"), "utf8"),
);
const lightCandidateStops = ["--chase-logo-start", "--chase-logo-mid", "--chase-logo-end"].map(
  (name) => fixture.light[name].candidate,
);
const darkCandidateStops = ["--chase-logo-start", "--chase-logo-mid", "--chase-logo-end"].map(
  (name) => fixture.dark[name].candidate,
);
const retiringStops = ["#0f766e", "#1d5fd6", "#174db0", "#2dd4bf", "#5b8ef4", "#93c5fd"];

// Every opaque pixel is examined, which strictly contains any committed
// sample-point list: the candidate stops must each appear within
// CANDIDATE_TOLERANCE somewhere in the decoded image, and no pixel anywhere
// may fall within RETIRING_TOLERANCE of a retiring stop.
const CANDIDATE_TOLERANCE = 32;
const RETIRING_TOLERANCE = 16;

function hexToRgb(hex) {
  return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
}

function distance(a, b) {
  return Math.sqrt((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2);
}

async function decodeParity(relativePath, candidateStops) {
  const { data, info } = await sharp(join(root, relativePath)).raw().toBuffer({ resolveWithObject: true });
  const channels = info.channels;
  const candidates = candidateStops.map(hexToRgb);
  const retiring = retiringStops.map(hexToRgb);
  const nearestCandidate = candidates.map(() => Infinity);
  const nearestRetiring = retiring.map(() => Infinity);
  for (let i = 0; i < data.length; i += channels) {
    if (channels === 4 && data[i + 3] < 200) continue;
    const px = [data[i], data[i + 1], data[i + 2]];
    for (let c = 0; c < candidates.length; c++) {
      const d = distance(px, candidates[c]);
      if (d < nearestCandidate[c]) nearestCandidate[c] = d;
    }
    for (let r = 0; r < retiring.length; r++) {
      const d = distance(px, retiring[r]);
      if (d < nearestRetiring[r]) nearestRetiring[r] = d;
    }
  }
  return { nearestCandidate, nearestRetiring, width: info.width, height: info.height };
}

async function measureNonWhiteBox(relativePath) {
  const { data, info } = await sharp(join(root, relativePath)).raw().toBuffer({ resolveWithObject: true });
  const channels = info.channels;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < info.height; y++) {
    for (let x = 0; x < info.width; x++) {
      const i = (y * info.width + x) * channels;
      const opaque = channels !== 4 || data[i + 3] > 0;
      const white = data[i] === 255 && data[i + 1] === 255 && data[i + 2] === 255;
      if (opaque && !white) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  return { minX, minY, maxX, maxY, width: info.width, height: info.height };
}

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

describe("the logo's sources", () => {
  it.each(logoSources)("%s carries the token values, light then dark", (file) => {
    const source = readFileSync(join(root, file), "utf8");
    const values = (pattern) => [...source.matchAll(pattern)].map((match) => match[1]);
    const all = [...lightCandidateStops, ...darkCandidateStops];
    expect(values(/--chase-logo-(?:start|mid|end): (#[0-9a-f]{6});/g)).toEqual(all);
    if (file.endsWith(".svg")) return;
    expect(values(/^ {4}(?:start|mid|end): "(#[0-9a-f]{6})",$/gm)).toEqual(all);
    expect(values(/var\(--chase-logo-(?:start|mid|end), (#[0-9a-f]{6})\)/g)).toEqual(lightCandidateStops);
  });

  it("are the same drawing", () => {
    const [svg, tsx] = logoSources.map((file) => readFileSync(join(root, file), "utf8").replaceAll("\r\n", "\n"));
    expect(tsx.match(/export const chaseSetsLogoSvg = `([^`]*)`/)?.[1].trim()).toBe(svg.trim());
    expect(svg).toMatch(/@media \(prefers-color-scheme: dark\) \{\s*:root \{\s*--chase-logo-start/);
  });

  it("run the gradient from start through mid to end, which the social cards repeat", () => {
    const stops = (file, pattern) =>
      [...readFileSync(join(root, file), "utf8").matchAll(pattern)].map((match) => [match[1], match[2].toLowerCase()]);
    const gradient = [
      ["0", "start"],
      ["0.52", "mid"],
      ["1", "end"],
    ];
    const [svg, tsx] = logoSources;
    expect(stops(svg, /<stop offset="([\d.]+)" stop-color="var\(--chase-logo-(\w+)\)"\/>/g)).toEqual(gradient);
    expect(stops(tsx, /<stop\s+offset="([\d.]+)"\s+stopColor=\{[^}]*var\(--chase-logo-(\w+),[^}]*\}/g)).toEqual(
      gradient,
    );
    expect(stops(tsx, /<stop\s+offset="([\d.]+)"\s+stopColor=\{[^}]*forcedPalette\.(\w+)\}/g)).toEqual(gradient);
    expect(stops(ogGenerator, /<stop offset="([\d.]+)" stop-color="\$\{palette\.gradient(\w+)\}"\/>/g)).toEqual(
      gradient,
    );
  });

  it("draw one shape, which the social cards repeat", () => {
    const [shape, ...others] = [...logoSources, ogGenerator].map((file) => [
      ...new Set([...readFileSync(join(root, file), "utf8").matchAll(/"(M[\dL ]+Z)"/g)].map((match) => match[1])),
    ]);
    expect(shape).toHaveLength(2);
    for (const other of others) expect(other).toEqual(shape);
  });
});

describe("the generators", () => {
  it("declare exactly the committed images", () => {
    const cardNames = [...readFileSync(join(root, ogGenerator), "utf8").matchAll(/name: "([\w-]+)"/g)];
    expect(cardNames.map((match) => `${assets}/chase-sets-og-${match[1]}.png`).sort()).toEqual([...cardPaths].sort());
    const icons = ["", "maskable-"].flatMap((role) =>
      [192, 512].flatMap((size) => [
        `deployables/corten-pilot/marketplace/static/icons/chase-sets-${role}${size}.png`,
        `deployables/corten-pilot/admin/static/icons/chase-sets-admin-${role}${size}.png`,
      ]),
    );
    expect([...iconPaths].sort()).toEqual(icons.sort());
  });

  it("gives the social cards the dark gold", () => {
    const source = readFileSync(join(root, ogGenerator), "utf8");
    const literal = (name) => {
      const match = source.match(new RegExp(`${name}: "(#[0-9a-f]{6})"`));
      if (!match) throw new Error(`palette literal ${name} not found`);
      return match[1];
    };
    expect(literal("gradientStart")).toBe(fixture.dark["--chase-logo-start"].candidate);
    expect(literal("gradientMid")).toBe(fixture.dark["--chase-logo-mid"].candidate);
    expect(literal("gradientEnd")).toBe(fixture.dark["--chase-logo-end"].candidate);
  });

  it("gives the icons the tokens' gold, the logo's shape and a white canvas", () => {
    const source = readFileSync(join(root, "scripts/generate-brand-icons.mjs"), "utf8");
    const hexes = [...new Set([...source.matchAll(/#[0-9a-fA-F]{6}/g)].map((m) => m[0]))];
    expect(hexes).toEqual(["#ffffff"]);
    expect(source).toContain("chase-sets-logo.svg");
    expect(source).toContain("ink-foil-candidate-tokens.json");
    // The two mark paths are read from the design-system source; a re-typed
    // path literal (d="M...") in the generator is the desynchronisation defect.
    expect(/d="M\d/.test(source)).toBe(false);
  });
});

describe("icon framing and digest structure", () => {
  it("reproduces the committed framing within tolerance and keeps four distinct images over eight paths", async () => {
    const digests = new Map();
    for (const relativePath of iconPaths) {
      digests.set(relativePath, sha256(readFileSync(join(root, relativePath))));
    }
    expect(new Set(digests.values()).size).toBe(4);
    for (const size of ["192", "512"]) {
      expect(digests.get(`deployables/corten-pilot/marketplace/static/icons/chase-sets-${size}.png`)).toBe(
        digests.get(`deployables/corten-pilot/admin/static/icons/chase-sets-admin-${size}.png`),
      );
      expect(digests.get(`deployables/corten-pilot/marketplace/static/icons/chase-sets-maskable-${size}.png`)).toBe(
        digests.get(`deployables/corten-pilot/admin/static/icons/chase-sets-admin-maskable-${size}.png`),
      );
    }

    // Committed framing fractions with a one-percent tolerance for
    // antialiased edge pixels.
    const STANDARD_FRACTION = 350 / 512;
    const MASKABLE_FRACTION = 290 / 512;
    const TOLERANCE = 0.01;
    for (const relativePath of iconPaths.filter((p) => p.includes("marketplace"))) {
      const box = await measureNonWhiteBox(relativePath);
      const expectedSize = relativePath.includes("512") ? 512 : 192;
      expect(box.width, `${relativePath} width`).toBe(expectedSize);
      expect(box.height, `${relativePath} height`).toBe(expectedSize);
      const fraction = (box.maxY - box.minY + 1) / box.height;
      const expected = relativePath.includes("maskable") ? MASKABLE_FRACTION : STANDARD_FRACTION;
      console.log(
        `${relativePath}: bbox ${box.minX},${box.minY}-${box.maxX},${box.maxY} markHeightFraction ${fraction.toFixed(4)} (expected ${expected.toFixed(4)})`,
      );
      expect(Math.abs(fraction - expected), `${relativePath} mark-height fraction ${fraction}`).toBeLessThanOrEqual(
        TOLERANCE,
      );
    }
  }, 60_000);
});

describe("decoded positive parity for every committed raster", () => {
  it("finds every candidate stop and no retiring stop in each image", async () => {
    const cases = [
      ...cardPaths.map((p) => ({ path: p, stops: darkCandidateStops, mode: "dark" })),
      ...iconPaths.map((p) => ({ path: p, stops: lightCandidateStops, mode: "light" })),
    ];
    for (const entry of cases) {
      const parity = await decodeParity(entry.path, entry.stops);
      console.log(
        `${entry.path} [${entry.mode}]: nearest-candidate distances ${parity.nearestCandidate
          .map((d) => d.toFixed(1))
          .join(" / ")}; nearest-retiring distances ${parity.nearestRetiring.map((d) => d.toFixed(1)).join(" / ")}`,
      );
      for (let i = 0; i < entry.stops.length; i++) {
        expect(
          parity.nearestCandidate[i],
          `${entry.path}: candidate stop ${entry.stops[i]} not found within ${CANDIDATE_TOLERANCE}`,
        ).toBeLessThanOrEqual(CANDIDATE_TOLERANCE);
      }
      for (let i = 0; i < retiringStops.length; i++) {
        expect(
          parity.nearestRetiring[i],
          `${entry.path}: a pixel sits within ${RETIRING_TOLERANCE} of retiring stop ${retiringStops[i]}`,
        ).toBeGreaterThan(RETIRING_TOLERANCE);
      }
    }
  }, 120_000);
});

it("ships only the brand's font families", () => {
  const lock = yaml.parse(readFileSync(join(root, "pnpm-lock.yaml"), "utf8"));
  const families = Object.keys(lock.packages)
    .filter((key) => key.startsWith("@fontsource"))
    .map((key) => key.slice(0, key.lastIndexOf("@")));
  expect(families.sort()).toEqual([
    "@fontsource/ibm-plex-mono",
    "@fontsource/ibm-plex-sans",
    "@fontsource/space-grotesk",
  ]);
});

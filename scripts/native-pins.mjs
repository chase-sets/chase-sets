#!/usr/bin/env node
// Lists the text pins of the native crates that no longer hold: a source file, the text a passage starts with, the
// text it ends before, and the FNV-1a 64 hash of what lies between. A stale pin says that TypeScript changed and that
// the Rust beside it may need the same change, so nothing is written unless a pin is named.
//
//   node ./scripts/native-pins.mjs                                 report; exit 1 when a pin does not hold
//   node ./scripts/native-pins.mjs --accept <file>:<line>:<hash>   write the new hash of that pin, may be repeated;
//                                                                  the line may be left out when the hash is there once
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { gitListingOptions, readGitText } from "./lib/git-listing.mjs";

const STRING = String.raw`"(?:[^"\\]|\\[\s\S])*"`;
const HASH = /\b0x[0-9a-f]{4}(?:_[0-9a-f]{4}){3}\b/g;
const FNV_START = "0xcbf2_9ce4_8422_2325";
// `SOURCE, "from", "to", 0x...` and `part(SOURCE, "from", "to"), 0x...`; without the two texts it is the whole file.
const PIN = new RegExp(
  String.raw`(?<![\w!])(?<source>include_str!\(\s*"[^"]+"\s*,?\s*\)|\w+),\s*` +
    String.raw`(?:(?<from>${STRING}|\w+),\s*(?<to>${STRING}|\w+)\s*,?\s*\)?,\s*)?(?<hash>${HASH.source})`,
  "g",
);
const CONSTANT = new RegExp(
  String.raw`\b(?:const|static|let) (?<name>\w+)(?:: &(?:'static )?str)? =\s*(?:(?<macro>\w+)!\(\s*(?<file>"[^"]+")\s*,?\s*\)|(?<text>${STRING}))\s*;`,
  "g",
);
// macro_rules! words { ($file:literal) => { include_str!(concat!("../en/", $file)) }; }
const FILE_MACRO =
  /macro_rules! (\w+) \{\s*\(\$\w+:literal\) => \{\s*include_str!\(concat!\(\s*"([^"]+)",\s*\$\w+\s*,?\s*\)\)\s*\};?\s*\}/g;

/** FNV-1a 64 in the notation the crates use. The product with the prime 2^40 + 0x1b3 is kept in two halves. */
export function pinHash(text) {
  let high = 0xcbf29ce4;
  let low = 0x84222325;
  for (const byte of Buffer.from(text)) {
    low = (low ^ byte) >>> 0;
    const product = low * 0x1b3;
    high = (high * 0x1b3 + Math.floor(product / 2 ** 32) + ((low << 8) >>> 0)) % 2 ** 32;
    low = product % 2 ** 32;
  }
  const digits = [high, low].map((half) => half.toString(16).padStart(8, "0")).join("");
  return `0x${digits.match(/.{4}/g).join("_")}`;
}

function rustString(literal) {
  return literal
    .slice(1, -1)
    .replace(/\\(?:u\{([\da-fA-F]+)\}|x([\da-fA-F]{2})|\n\s*|(.))/g, (_, unicode, hex, plain) =>
      unicode || hex
        ? String.fromCodePoint(parseInt(unicode ?? hex, 16))
        : ({ n: "\n", t: "\t", r: "\r", 0: "\0" }[plain] ?? plain ?? ""),
    );
}

/** The passage from the one place that says `from` to where it next says `to`, or to the end. */
export function passage(source, from, to) {
  const start = source.indexOf(from);
  if (start < 0) return { problem: "the text it starts with is gone" };
  const end = to ? source.indexOf(to, start + from.length) : source.length;
  if (end < 0) return { problem: "the text it ends before is gone" };
  const repeated = from !== "" && source.indexOf(from, start + 1) >= 0;
  return { text: source.slice(start, end), problem: repeated ? "the text it starts with is not unique" : undefined };
}

function createReader(root) {
  const texts = new Map();
  const constants = new Map();
  const read = (file) => {
    if (!texts.has(file)) {
      const absolute = path.join(root, file);
      texts.set(file, existsSync(absolute) ? readFileSync(absolute, "utf8").replaceAll("\r", "") : undefined);
    }
    return texts.get(file);
  };
  const constantsOf = (file) => {
    if (constants.has(file)) return constants.get(file);
    const text = read(file) ?? "";
    const beside = (name) => path.posix.join(path.posix.dirname(file), name);
    const prefixes = new Map([...text.matchAll(FILE_MACRO)].map(([, name, prefix]) => [name, prefix]));
    prefixes.set("include_str", "");
    const found = new Map();
    for (const { groups } of text.matchAll(CONSTANT)) {
      if (groups.text) found.set(groups.name, { text: rustString(groups.text) });
      else if (prefixes.has(groups.macro)) {
        found.set(groups.name, { file: beside(prefixes.get(groups.macro) + rustString(groups.file)) });
      }
    }
    constants.set(file, found);
    return found;
  };
  /** A constant of the file itself, else of the modules around it. */
  const constant = (file, name) => {
    const own = constantsOf(file).get(name);
    if (own) return own;
    const directory = path.posix.dirname(file);
    if (!/\/src(?:\/|$)/.test(directory)) return undefined;
    const outer = directory.endsWith("/src") ? ["lib.rs", "main.rs"].map((end) => `${directory}/${end}`) : [];
    if (outer.length === 0) outer.push(`${directory}.rs`, `${directory}/mod.rs`);
    for (const module of outer.filter((candidate) => candidate !== file)) {
      const found = read(module) === undefined ? undefined : constant(module, name);
      if (found) return found;
    }
    return undefined;
  };
  return { read, constant };
}

/** Every pin that can be read, and how many hashes beside them are written in another way. */
export function readPins(root) {
  const list = (...args) => readGitText({ cwd: root, args }).split("\0").filter(Boolean);
  const files = list("ls-files", "-z", "--deduplicate", "--", "*.rs");
  const unmerged = new Set(list("diff", "-z", "--name-only", "--diff-filter=U"));
  const { read, constant } = createReader(root);
  const pins = [];
  let unread = 0;
  for (const file of files) {
    const text = read(file);
    if (!text?.includes("0x")) continue;
    const hashes = [...text.matchAll(HASH)].filter(([hash]) => hash !== FNV_START);
    if (hashes.length === 0) continue;
    const before = pins.length;
    for (const match of text.matchAll(PIN)) {
      const { source, from, to, hash } = match.groups;
      const included = /^include_str!\(\s*("[^"]+")/.exec(source);
      const target = included
        ? path.posix.join(path.posix.dirname(file), rustString(included[1]))
        : constant(file, source)?.file;
      const [start, end] = [from ?? '""', to ?? '""'].map((bound) =>
        /^\w+$/.test(bound) ? constant(file, bound)?.text : rustString(bound),
      );
      if (!target || start === undefined || end === undefined) continue;
      const at = match.index + match[0].length - hash.length;
      const line = text.slice(0, at).split("\n").length;
      const current = read(target);
      const found = current === undefined ? { problem: "the file is gone" } : passage(current, start, end);
      const now = found.text === undefined ? undefined : pinHash(found.text);
      // Some whole-file pins carry a label in place of the text they end before.
      const held = now === hash || (start === "" && current !== undefined && pinHash(current) === hash);
      const conflict = [target, file].find((name) => unmerged.has(name));
      if (conflict) found.problem = `${conflict} has unresolved conflicts`;
      pins.push({ file, line, at, hash, source: target, from: start, to: end, now, held, ...found });
    }
    if (pins.length > before || text.includes("include_str!")) unread += hashes.length - (pins.length - before);
  }
  return { pins, unread };
}

function git(root, args, options = {}) {
  return spawnSync("git", args, gitListingOptions({ cwd: root, encoding: "utf8", windowsHide: true, ...options }));
}

/** Finds a stale pin's passage in the latest version of its file for which it held, also in an unfinished merge. */
function createHistory(root) {
  const has = (head) => git(root, ["rev-parse", "-q", "--verify", head]).status === 0;
  const heads = ["HEAD", "MERGE_HEAD"].filter(has);
  const shallow = git(root, ["rev-parse", "--is-shallow-repository"]).stdout.trim() === "true";
  const histories = new Map();
  const versionsOf = (source) => {
    if (histories.has(source)) return histories.get(source);
    const log = git(root, ["log", "--full-history", "--format=%H", ...heads, "--", source]).stdout;
    const commits = log.split("\n").filter(Boolean);
    const input = commits.map((commit) => `${commit}:${source}\n`).join("");
    const output = git(root, ["cat-file", "--batch"], { input, encoding: null, maxBuffer: 2 ** 30 }).stdout;
    const versions = [];
    let offset = 0;
    for (const commit of commits) {
      const line = output.indexOf("\n", offset);
      const size = / blob (\d+)$/.exec(output.toString("utf8", offset, line))?.[1];
      offset = line + 1;
      if (size === undefined) continue;
      versions.push({ commit, source: output.toString("utf8", offset, offset + Number(size)).replaceAll("\r", "") });
      offset += Number(size) + 1;
    }
    histories.set(source, versions);
    return versions;
  };
  return ({ source, from, to, hash, problem }) => {
    for (const version of versionsOf(source)) {
      const { text } = passage(version.source, from, to);
      if (text !== undefined && pinHash(text) === hash) return { commit: version.commit, text, problem };
    }
    // Its test may read the passage in another way than this script, so the hash has to come from that test.
    const never = "no version of that file in this history gives the pinned hash";
    return { problem: problem ?? (shallow ? `${never}, but this clone is shallow` : never) };
  };
}

function difference(before, after) {
  const directory = mkdtempSync(path.join(os.tmpdir(), "native-pins-"));
  try {
    writeFileSync(path.join(directory, "before"), `${before}\n`);
    writeFileSync(path.join(directory, "after"), `${after}\n`);
    const { stdout } = git(directory, ["diff", "--no-index", "--no-color", "--", "before", "after"]);
    return stdout.slice(stdout.indexOf("@@"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const nameOf = (pin) => `${pin.file}:${pin.line}:${pin.hash}`;

function describe(pin, held) {
  const bounds = `from ${JSON.stringify(pin.from)} to ${pin.to ? JSON.stringify(pin.to) : "the end"}`;
  const lines = [nameOf(pin), `  ${pin.source}, ${bounds}`, `  ${held.problem ?? `now ${pin.now}`}`];
  if (held.commit) {
    lines.push(`  last held at ${held.commit.slice(0, 10)}`, difference(held.text, pin.text ?? "").trimEnd());
  }
  return lines.join("\n");
}

/** Writes the hashes of the named pins, or nothing at all when one of them cannot be taken. */
export function acceptPins(root, stale, names) {
  const history = createHistory(root);
  const chosen = names.map((name) => {
    const wanted = name.replaceAll("\\", "/");
    const named = stale.filter((pin) => wanted === nameOf(pin) || wanted === `${pin.file}:${pin.hash}`);
    if (named.length === 0) throw new Error(`No stale pin is called ${name}. Nothing was written.`);
    if (named.length > 1) {
      throw new Error(`${name} is several pins. Nothing was written. Name one:\n${named.map(nameOf).join("\n")}`);
    }
    const { problem } = history(named[0]);
    if (problem) throw new Error(`${name}: ${problem}. Nothing was written.`);
    return named[0];
  });
  for (const file of new Set(chosen.map((pin) => pin.file))) {
    const absolute = path.join(root, file);
    let text = readFileSync(absolute, "utf8").replaceAll("\r", "");
    for (const pin of new Set(chosen.filter((candidate) => candidate.file === file))) {
      text = text.slice(0, pin.at) + pin.now + text.slice(pin.at + pin.hash.length);
    }
    writeFileSync(absolute, text);
  }
  return new Set(chosen).size;
}

export function main(argv, { cwd = process.cwd(), log = console.log } = {}) {
  const root = readGitText({ cwd, args: ["rev-parse", "--show-toplevel"] }).trim();
  const { accept = [] } = parseArgs({ args: argv, options: { accept: { type: "string", multiple: true } } }).values;
  const { pins, unread } = readPins(root);
  if (pins.length === 0) throw new Error(`No pin was read in ${root}.`);
  const stale = pins.filter((pin) => !pin.held);
  if (accept.length > 0) {
    log(`Wrote ${acceptPins(root, stale, accept)} of ${stale.length} stale pins.`);
    return 0;
  }
  const history = createHistory(root);
  for (const pin of stale) log(`${describe(pin, history(pin))}\n`);
  log(`${pins.length} pins read, ${stale.length} stale.`);
  log(`Not read: ${unread} hashes in other shapes, and every SHA-256 pin. The crates' own tests remain the check.`);
  return stale.length > 0 ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

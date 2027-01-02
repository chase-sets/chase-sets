#!/usr/bin/env node
// Lists the text pins of the native crates that no longer hold: a source file, the text a passage starts with, the
// text it ends before, and the FNV-1a 64 or SHA-256 hash of what lies between. A stale pin says that TypeScript changed
// and that the Rust beside it may need the same change, so nothing is written unless a pin is named.
//
//   node ./scripts/native-pins.mjs                                 report; exit 1 when a pin does not hold
//   node ./scripts/native-pins.mjs --accept <file>:<line>:<hash>   write the new hash of that pin, may be repeated;
//                                                                  the line may be left out when the hash is there once
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { gitListingOptions, readGitText } from "./lib/git-listing.mjs";

const STRING = String.raw`"(?:[^"\\]|\\[\s\S])*"`;
const HASH = /\b0x[0-9a-f]{4}(?:_[0-9a-f]{4}){3}\b/g;
// A SHA-256 is a text of its own. Most name data and not a passage, so one counts as a pin only once it held.
const SHA = /(?<=")[0-9a-f]{64}(?=")/g;
const SHA_ARGUMENT = new RegExp(String.raw`\w+!\(\s*"[^"]+"\s*,?\s*\)|${STRING}|\b[A-Za-z_]\w*\b`, "g");
const FNV_START = "0xcbf2_9ce4_8422_2325";
const ARGUMENT = String.raw`\w+!\(\s*"[^"]+"\s*,?\s*\)|${STRING}|\w+`;
// Up to five arguments and a hash: `SOURCE, "from", "to", 0x...`, `part(SOURCE, "from", "to"), 0x...` or
// `whole!("folder/", "file.ts", 0x...)`. A label may come first, and the length of the passage before the hash.
const PIN = new RegExp(
  String.raw`(?<![\w!:])(?:(?<call>\w+!?)\(\s*)?(?<args>(?:(?:${ARGUMENT}),\s*){0,4}(?:${ARGUMENT}))\s*` +
    String.raw`(?:,\s*|,?\s*(?<closed>\)),\s*(?:(?<length>\d[\d_]*),\s*)?)(?<hash>${HASH.source})`,
  "dg",
);
const CONSTANT = new RegExp(
  String.raw`\b(?<kind>const|static|let) (?<name>\w+)(?:: &(?:'static )?str)? =\s*(?<value>\w+!\(\s*"[^"]+"\s*,?\s*\)|${STRING})\s*;`,
  "g",
);
// let method = |name: &str| part(STORE, &format!("async {name}("), "\n}\n");
const CLOSURE = new RegExp(
  String.raw`let (?<name>\w+) = \|(?<params>[^|]*)\| part\((?<source>\w+), &format!\((?<from>${STRING})\), (?<to>${STRING})\);`,
  "g",
);
// macro_rules! words { ($file:literal) => { include_str!(concat!("../en/", $file)) }; }
const FILE_MACRO = /macro_rules! (\w+) \{(?:(?!macro_rules!)[\s\S])*?include_str!\(\s*concat!\(\s*"([^"]+)"/g;

const hashed = new Map();
/** FNV-1a 64 in the notation the crates use. The product with the prime 2^40 + 0x1b3 is kept in two halves. */
export function pinHash(text) {
  if (hashed.has(text)) return hashed.get(text);
  let high = 0xcbf29ce4;
  let low = 0x84222325;
  for (const byte of Buffer.from(text)) {
    low = (low ^ byte) >>> 0;
    const product = low * 0x1b3;
    high = (high * 0x1b3 + Math.floor(product / 2 ** 32) + ((low << 8) >>> 0)) % 2 ** 32;
    low = product % 2 ** 32;
  }
  const digits = [high, low].map((half) => half.toString(16).padStart(8, "0")).join("");
  hashed.set(text, `0x${digits.match(/.{4}/g).join("_")}`);
  return hashed.get(text);
}

const digestOf = (pin, text) =>
  pin.hash.startsWith("0x") ? pinHash(text) : createHash("sha256").update(text).digest("hex");
const flat = (text) => text.split(/\s+/).filter(Boolean).join(" ");

/** The passage a pin is of. Crates may leave out the text it starts with, and its line breaks and indentation. */
function pinned(source, { from, to, after, unbroken }) {
  const found = passage(source, from, to);
  if (found.text === undefined) return found;
  const text = found.text.slice(after ? from.length : 0);
  return { ...found, text: unbroken ? flat(text) : text };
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
  const macros = new Map();
  /** The file a macro includes: its own prefix, if any, followed by the texts it is given. */
  const included = (file, name, texts) => {
    if (!macros.has(file)) {
      const found = [...(read(file) ?? "").matchAll(FILE_MACRO)].map(([, macro, prefix]) => [macro, prefix]);
      macros.set(file, new Map([["include_str", ""], ...found]));
    }
    const prefix = macros.get(file).get(name);
    return prefix === undefined ? undefined : path.posix.join(path.posix.dirname(file), prefix + texts.join(""));
  };
  const constantsOf = (file) => {
    if (constants.has(file)) return constants.get(file);
    const found = [...(read(file) ?? "").matchAll(CONSTANT)].map(({ groups: { kind, name, value }, index }) => {
      return { name, index, local: kind === "let", value: valueOf(file, value) };
    });
    constants.set(file, found);
    return found;
  };
  const outerModules = (file) => {
    const directory = path.posix.dirname(file);
    if (!/\/src(?:\/|$)/.test(directory)) return [];
    const top = directory.endsWith("/src");
    const names = (top ? ["/lib.rs", "/main.rs"] : [".rs", "/mod.rs"]).map((name) => directory + name);
    const outer = names.filter((name) => name !== file && read(name) !== undefined);
    return top ? outer : outer.flatMap((module) => [module, ...outerModules(module)]);
  };
  /** The one of that name above this place, since tests may each define their own, else a later one that is not local. */
  const nearest = (found, name, index) =>
    found.findLast((one) => one.name === name && one.index < index) ??
    found.find((one) => one.name === name && !one.local);
  /** A constant of the file itself, else of the modules around it, whose local ones it cannot see. */
  const constant = (file, name, index) =>
    [constantsOf(file), ...outerModules(file).map((module) => constantsOf(module).filter((one) => !one.local))]
      .map((found) => nearest(found, name, index)?.value)
      .find(Boolean);
  /** What an argument stands for: a text, or the file whose text it is. */
  const valueOf = (file, argument, index) => {
    if (argument.startsWith('"')) return { text: rustString(argument) };
    const [, macro, name] = /^(\w+)!\(\s*("[^"]+")/.exec(argument) ?? [];
    if (!macro) return constant(file, argument, index);
    const target = included(file, macro, [rustString(name)]);
    return target && { file: target };
  };
  /** The passages a match of PIN may stand for, likeliest first. `sure` when no other reading is known. */
  const locate = (file, { call = "", closed }, args, index) => {
    const values = args.map((argument) => valueOf(file, argument, index));
    if (call.endsWith("!") && values.every((value) => value?.text !== undefined)) {
      const texts = values.map(({ text }) => text);
      const source = included(file, call.slice(0, -1), texts);
      return { sure: true, places: source ? [{ source, from: "", to: "" }] : [] };
    }
    const closures = closed ? [...read(file).matchAll(CLOSURE)] : [];
    const closure = nearest(
      closures.map((one) => ({ name: one.groups.name, index: one.index, local: true, ...one })),
      call,
      index,
    )?.groups;
    if (closure) {
      const params = closure.params.split(",").map((param) => param.split(":")[0].trim());
      const given = (name) => values[params.indexOf(name)];
      const source = (given(closure.source) ?? constant(file, closure.source, index))?.file;
      const from = rustString(closure.from).replace(/\{\{|\}\}|\{(\w+)\}/g, (all, name) =>
        name ? (given(name)?.text ?? all) : all[0],
      );
      return { sure: true, places: source ? [{ source, from, to: rustString(closure.to) }] : [] };
    }
    const at = values.findIndex((value) => value?.file);
    if (at < 0) return { places: [] };
    const source = values[at].file;
    const texts = values.slice(at + 1).map((value) => value?.text ?? "");
    if (texts.length > 2) return { places: [] };
    const [from = "", to] = texts;
    const ways = [[from, to ?? ""]];
    if (to === undefined) ways.push(["", from]);
    if (from === "" || to === undefined) ways.push(["", ""]);
    // A helper other than `part` may cut its passage in a way of its own.
    return { sure: !closed || !call || call === "part", places: ways.map(([from, to]) => ({ source, from, to })) };
  };
  /** The passages a SHA-256 may be of: first of the file named last before it, then of every file the tests include. */
  const locateSha = (file, start, at, sources) => {
    const named = [...read(file).slice(start, at).matchAll(SHA_ARGUMENT)];
    const values = named.map(({ 0: argument, index }) => valueOf(file, argument, start + index));
    const placesIn = (source, some) => {
      const texts = some
        .map((value) => value?.text)
        .filter(Boolean)
        .slice(-8);
      const places = texts.flatMap((from, index) => [...texts.slice(index + 1), ""].map((to) => ({ from, to })));
      return [...places, { from: "", to: "" }].flatMap((place) =>
        [false, true].flatMap((unbroken) =>
          (place.from ? [false, true] : [false]).map((after) => ({ source, ...place, after, unbroken })),
        ),
      );
    };
    const last = values.findLastIndex((value) => value?.file);
    const beside = last < 0 ? [] : placesIn(values[last].file, values.slice(last + 1));
    return [beside, sources.flatMap((source) => placesIn(source, values))];
  };
  /** Every file whose text a test file includes, by itself or through the modules around it. */
  const sourcesOf = (file) => {
    const found = [file, ...outerModules(file)].flatMap((module) =>
      [...(read(module) ?? "").matchAll(/(\w+)!\(\s*((?:"[^"\n]+"\s*,?\s*)+)/g)].map(([, macro, texts]) =>
        included(module, macro, texts.match(/[^"]+(?="\s*(?:,|$))/g) ?? []),
      ),
    );
    return [...new Set(found.filter(Boolean))];
  };
  return { read, locate, locateSha, sourcesOf };
}

/** Every pin that can be read, and the files with hashes that cannot, with whether this branch may affect them. */
export function readPins(root) {
  const list = (...args) => readGitText({ cwd: root, args }).split("\0").filter(Boolean);
  const files = list("ls-files", "-z", "--deduplicate", "--", "*.rs");
  const unmerged = new Set(list("diff", "-z", "--name-only", "--diff-filter=U"));
  // What this branch may affect: whatever differs from its last commit, from main, or from either side of its last merge.
  const base = git(root, ["merge-base", "HEAD", "origin/main"]).stdout.trim();
  const merge = git(root, ["rev-list", "-1", "--merges", "--parents", "HEAD", "^origin/main"]).stdout.trim();
  const merging = git(root, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).stdout.trim();
  const olds = [...new Set(["HEAD", merging, base, ...merge.split(" ").slice(1)].filter(Boolean))];
  const changed = new Set(olds.flatMap((old) => list("diff", "-z", "--name-only", old)));
  const { read, locate, locateSha, sourcesOf } = createReader(root);
  const history = createHistory(root);
  const pins = [];
  const unread = [];
  const examine = (pin) => {
    const current = read(pin.source);
    const found = current === undefined ? { problem: "the file is gone" } : pinned(current, pin);
    const conflict = [pin.source, pin.file].find((name) => unmerged.has(name));
    if (conflict) found.problem = `${conflict} has unresolved conflicts`;
    const now = found.text === undefined ? undefined : digestOf(pin, found.text);
    return { ...pin, ...found, now, held: now === pin.hash };
  };
  /** The reading that gives the pinned hash, now or in an earlier version; if it is not a sure one, there must be one. */
  const choose = (candidates, sure, commits) => {
    const examined = candidates.map(examine);
    const held = examined.find((pin) => pin.held);
    if (held) return held;
    const stale = examined
      .filter((pin) => !commits || changed.has(pin.source))
      .map((pin) => ({ ...pin, was: history(pin, commits) }));
    return stale.find((pin) => pin.was.commit) ?? (sure ? stale[0] : undefined);
  };
  /** Like `choose`, for a SHA-256. Readings that gave it once but no longer agree leave it unread. */
  const chooseSha = (groups) => {
    for (const candidates of groups) {
      const fit = candidates.map(examine).flatMap((pin) => {
        const was = changed.has(pin.source) ? history(pin, olds) : undefined;
        return pin.held || was?.commit ? [{ ...pin, was }] : [];
      });
      if (fit.length > 0) return new Set(fit.map((pin) => pin.now)).size === 1 ? fit[0] : undefined;
    }
  };
  for (const file of files) {
    const text = read(file);
    const hashes = new Map();
    for (const { 0: hash, index } of text?.matchAll(HASH) ?? []) if (hash !== FNV_START) hashes.set(index, hash);
    const digests = [...(text?.matchAll(SHA) ?? [])];
    if (hashes.size + digests.length === 0) continue;
    const sources = sourcesOf(file);
    const found = hashes.size;
    let unreadDigests = 0;
    const take = (at, places, { sure, commits, ...rest }) => {
      if (!hashes.has(at)) return;
      const line = text.slice(0, at).split("\n").length;
      const known = { file, line, at, hash: hashes.get(at), ...rest };
      const candidates = places.map((place) => ({ ...known, ...place }));
      const pin = choose(candidates, sure, commits);
      if (pin && hashes.delete(at)) pins.push(pin);
    };
    for (const { groups, indices } of text.matchAll(PIN)) {
      const args = groups.args.match(new RegExp(ARGUMENT, "g"));
      const last = /^\d/.test(args.at(-1)) ? args.pop() : undefined;
      const { places, sure } = locate(file, groups, args, indices[0][0]);
      const length = groups.length ?? last;
      const lengthAt = groups.length ? indices.groups.length[0] : last && indices.groups.args[1] - last.length;
      take(indices.groups.hash[0], places, { sure, length, lengthAt });
    }
    let start = 0;
    for (const { 0: hash, index: at } of sources.length > 0 ? digests : []) {
      const line = text.slice(0, at).split("\n").length;
      const groups = locateSha(file, Math.max(start, text.lastIndexOf("\n}\n", at)), at, sources);
      const pin = chooseSha(groups.map((places) => places.map((place) => ({ file, line, at, hash, ...place }))));
      if (pin) pins.push(pin);
      else unreadDigests += 1;
      start = at + hash.length + 1;
    }
    // Whatever surrounds it, a hash of a whole file that is named here pins that file.
    const whole = sources.map((source) => ({ source, from: "", to: "" }));
    for (const at of [...hashes.keys()]) take(at, whole, { commits: olds });
    const affected = sources.length === 0 || [file, ...sources].some((name) => changed.has(name));
    const count = hashes.size + unreadDigests;
    if (count > 0 && (hashes.size < found || sources.length > 0)) unread.push({ file, count, affected });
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
  const versionsOf = (source, only) => {
    const key = [source, only].join();
    if (histories.has(key)) return histories.get(key);
    const log = () => git(root, ["log", "--full-history", "--format=%H", ...heads, "--", source]).stdout;
    const commits = only ?? log().split("\n").filter(Boolean);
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
    histories.set(key, versions);
    return versions;
  };
  return (pin, only) => {
    const { source, hash, problem } = pin;
    for (const version of versionsOf(source, only)) {
      const { text } = pinned(version.source, pin);
      if (text !== undefined && digestOf(pin, text) === hash) return { commit: version.commit, text, problem };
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

function describe(pin) {
  const held = pin.was;
  const bounds = `${pin.after ? "after" : "from"} ${JSON.stringify(pin.from)} to ${pin.to ? JSON.stringify(pin.to) : "the end"}`;
  const lines = [nameOf(pin), `  ${pin.source}, ${bounds}`, `  ${held.problem ?? `now ${pin.now}`}`];
  if (held.commit) {
    lines.push(`  last held at ${held.commit.slice(0, 10)}`, difference(held.text, pin.text ?? "").trimEnd());
  }
  return lines.join("\n");
}

/** Writes the hashes of the named pins, or nothing at all when one of them cannot be taken. */
export function acceptPins(root, stale, names) {
  const chosen = names.map((name) => {
    const wanted = name.replaceAll("\\", "/");
    const named = stale.filter((pin) => wanted === nameOf(pin) || wanted === `${pin.file}:${pin.hash}`);
    if (named.length === 0) throw new Error(`No stale pin is called ${name}. Nothing was written.`);
    if (named.length > 1) {
      throw new Error(`${name} is several pins. Nothing was written. Name one:\n${named.map(nameOf).join("\n")}`);
    }
    const [pin] = named;
    const wrong = pin.length && Number(pin.length.replaceAll("_", "")) !== Buffer.byteLength(pin.was.text ?? "");
    const problem = pin.was.problem ?? (wrong ? `its length ${pin.length} is not that of the pinned text` : undefined);
    if (problem) throw new Error(`${name}: ${problem}. Nothing was written.`);
    return pin;
  });
  for (const file of new Set(chosen.map((pin) => pin.file))) {
    const absolute = path.join(root, file);
    let text = readFileSync(absolute, "utf8").replaceAll("\r", "");
    // From the end, because a new length may move what follows it.
    for (const pin of [...new Set(chosen.filter((one) => one.file === file))].sort((a, b) => b.at - a.at)) {
      text = text.slice(0, pin.at) + pin.now + text.slice(pin.at + pin.hash.length);
      if (!pin.length) continue;
      text = text.slice(0, pin.lengthAt) + Buffer.byteLength(pin.text) + text.slice(pin.lengthAt + pin.length.length);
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
  for (const pin of stale) log(`${describe(pin)}\n`);
  log(`${pins.length} pins read, ${stale.length} stale.`);
  const total = (some) => some.reduce((sum, { count }) => sum + count, 0);
  const affected = unread.filter((one) => one.affected);
  log(`Not read: ${total(unread)} hashes in other shapes or of data. The crates' own tests remain the check.`);
  if (affected.length > 0) log(`This branch may affect ${total(affected)} of them, so run the tests in:`);
  for (const { file, count } of affected) log(`  ${count} in ${file}`);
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

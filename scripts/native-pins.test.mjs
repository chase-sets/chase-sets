import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { main, passage, pinHash } from "./native-pins.mjs";

const TESTS = "crate/src/incumbent_tests.rs";
const RULES = `export function total(a, b) {
  return a + b;
}

export function fee(a) {
  return a * 2;
}
`;
const hashOf = (from, to) => pinHash(passage(RULES, from, to).text);
const TOTAL = hashOf("export function total(", "\n}\n");
const FEE = hashOf("export function fee(", "\n}\n");
const NAMES = pinHash("export const NAMES = [];\n");
const crate = (pins) => `const RULES: &str = include_str!("../../rules.ts");
macro_rules! words {
    ($file:literal) => {
        include_str!(concat!("../../words/", $file))
    };
}
const NAMES: &str = words!("names.ts");
const END: &str = "\\n}\\n";

fn hash(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| step(hash, byte))
}

fn pins() {
    [
${pins}
    ]
}
`;
const PINS = `        (RULES, "export function total(", "\\n}\\n", ${TOTAL}),
        (part(RULES, "export function fee(", END), ${FEE}),
        (
            NAMES,
            "",
            "",
            ${NAMES},
        ),`;

let root;
const git = (...args) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "core.autocrlf=false", "-c", "user.email=t@example.test", ...args], {
    cwd: root,
  });
const write = (file, text) => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), text);
};
const commit = () => {
  git("add", "-A");
  git("commit", "-q", "-m", "change");
};
const tests = () => readFileSync(path.join(root, TESTS), "utf8");
function run(...argv) {
  const lines = [];
  const status = main(argv, { cwd: path.join(root, "crate"), log: (line) => lines.push(line) });
  return { status, output: lines.join("\n") };
}

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "native-pins-test-"));
  git("init", "-q", "-b", "main");
  write("rules.ts", RULES);
  write("words/names.ts", "export const NAMES = [];\n");
  write(TESTS, crate(PINS));
  commit();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("hashes as the crates do", () => {
  expect(pinHash("")).toBe("0xcbf2_9ce4_8422_2325");
  expect(pinHash("foobar")).toBe("0x8594_4171_f739_67e8");
});

it("says nothing about pins that hold, in each way they are written", () => {
  const { status, output } = run();
  expect(status).toBe(0);
  expect(output).toMatch(/^3 pins read, 0 stale\.\nNot read: 0 hashes in other shapes or of data\./);
});

it("shows what changed in a pinned passage and writes only the pin that is named", () => {
  write("rules.ts", RULES.replace("a + b", "a - b").replace("a * 2", "a * 3"));
  commit();
  const { status, output } = run();
  expect(status).toBe(1);
  expect(output).toContain(`${TESTS}:16:${TOTAL}`);
  expect(output).toContain('rules.ts, from "export function total(" to "\\n}\\n"');
  expect(output).toContain("-  return a + b;\n");
  expect(output).toContain("+  return a - b;");
  expect(output).toContain("3 pins read, 2 stale.");
  expect(tests()).toBe(crate(PINS));

  expect(run("--accept", `${TESTS}:${TOTAL}`).output).toBe("Wrote 1 of 2 stale pins.");
  const now = pinHash("export function total(a, b) {\n  return a - b;");
  expect(tests()).toBe(crate(PINS.replace(TOTAL, now)));
  expect(run().output).toContain("3 pins read, 1 stale.");
});

it("finds the text a pin was taken from while a merge is unfinished", () => {
  git("checkout", "-q", "-b", "branch");
  write("other.ts", "");
  commit();
  git("checkout", "-q", "main");
  const changed = RULES.replace("a + b", "b + a");
  write("rules.ts", changed);
  write(TESTS, crate(PINS.replace(TOTAL, pinHash(passage(changed, "export function total(", "\n}\n").text))));
  commit();
  write("rules.ts", RULES);
  commit();
  git("checkout", "-q", "branch");
  git("merge", "-q", "--no-commit", "--no-ff", "main");
  expect(run().output).toMatch(/last held at [0-9a-f]{10}\n@@[\s\S]*-  return b \+ a;/);
});

it.each([
  ["starts with is gone", (text) => text.replace("function total(", "function sum(")],
  ["ends before is gone", () => "export function total(a, b) {"],
  ["starts with is not unique", (text) => `${text}export function total() {\n}\n`.replace("a + b", "a - b")],
])("writes nothing when the text it %s", (problem, change) => {
  write("rules.ts", change(RULES));
  commit();
  expect(run().output).toContain(problem);
  expect(() => run("--accept", `${TESTS}:${TOTAL}`)).toThrow(`${problem}. Nothing was written.`);
  expect(tests()).toBe(crate(PINS));
});

it("writes nothing for a hash that never held, or for a pin that is not stale", () => {
  const unknown = "0x1111_2222_3333_4444";
  write(TESTS, crate(PINS.replace(TOTAL, unknown)));
  expect(run().output).toContain("no version of that file in this history gives the pinned hash");
  expect(() => run("--accept", `${TESTS}:${unknown}`)).toThrow("Nothing was written.");
  expect(() => run("--accept", `${TESTS}:${FEE}`)).toThrow("No stale pin is called");
});

const CHANGED = RULES.replace("a + b", "a - b + 100");

it.each([
  ["with its length", (hash, length) => `("total", part(RULES, "export function total(", END), ${length}, ${hash}),`],
  ["with a label", (hash) => `("total", RULES, "export function total(", "\\n}\\n", ${hash}),`],
  ["by a closure", (hash, length) => `(function("total"), ${length}, ${hash}),`],
  ["to the end", (hash) => `(RULES, "export function total(", ${hash}),`, ""],
])("reads a passage pinned %s and writes what it is now", (_, pin, to = "\n}\n") => {
  const closure = `let function = |name: &str| part(RULES, &format!("export function {name}("), "\\n}\\n");\n`;
  const test = (text) => {
    const pinned = passage(text, "export function total(", to).text;
    return crate(`${closure}${pin(pinHash(pinned), Buffer.byteLength(pinned))}`);
  };
  write(TESTS, test(RULES));
  commit();
  expect(run()).toMatchObject({ status: 0, output: expect.stringContaining("1 pins read, 0 stale.\nNot read: 0 ") });
  write("rules.ts", CHANGED);
  const [name] = run().output.match(/^crate\S+$/m);
  expect(run("--accept", name).output).toBe("Wrote 1 of 1 stale pins.");
  expect(tests()).toBe(test(CHANGED));
});

it.each([
  ["a file macro", (hash) => `words!("rules.ts", ${hash}),`, "words/rules.ts"],
  ["any macro beside the file's name", (hash) => `same!(from: RULES, is: ${hash});`, "rules.ts"],
])("reads a whole file pinned by %s", (_, pin, source) => {
  write(source, RULES);
  write(TESTS, crate(pin(pinHash(RULES))));
  commit();
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  expect(run().output).toContain("1 pins read, 0 stale.\nNot read: 0 ");
  write(source, CHANGED);
  commit();
  expect(run().output).toContain(`${source}, from "" to the end`);
  expect(run("--accept", `${TESTS}:${pinHash(RULES)}`).output).toBe("Wrote 1 of 1 stale pins.");
  expect(tests()).toBe(crate(pin(pinHash(CHANGED))));
});

const sha = (text) => createHash("sha256").update(text).digest("hex");
const flat = (text) => text.split(/\s+/).filter(Boolean).join(" ");
const inner = (text) => passage(text, "export function total(", "\n}\n").text.slice("export function total(".length);

it.each([
  [
    "a passage without the text it starts with",
    (hash) => `let ends = "\\n}\\n";\n("total", between(RULES, "export function total(", ends), "${hash}"),`,
    (text) => sha(inner(text)),
    'rules.ts, after "export function total(" to "\\n}\\n"',
  ],
  [
    "a passage without line breaks",
    (hash) => `("total", flat(part(RULES, "export function total(", END)), "${hash}"),`,
    (text) => sha(flat(passage(text, "export function total(", "\n}\n").text)),
    'rules.ts, from "export function total(" to "\\n}\\n"',
  ],
  [
    "a passage cut by hand",
    (hash) => `assert_eq!(sha256(RULES.split_once("export function total(").unwrap().1), "${hash}");`,
    (text) => sha(text.slice("export function total(".length)),
    'rules.ts, after "export function total(" to the end',
  ],
  [
    "a whole file",
    (hash) => `("rules.ts", include_str!("../../rules.ts"), "${hash}"),`,
    (text) => sha(text),
    'rules.ts, from "" to the end',
  ],
])("reports and writes a SHA-256 of %s when it changed", (_, pin, digest, place) => {
  // A digest before it, so that what it names is not taken for a part of this pin.
  const test = (text) => crate(`(NAMES, "${sha("export const NAMES = [];\n")}"),\n${pin(digest(text))}`);
  write(TESTS, test(RULES));
  commit();
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  expect(run()).toMatchObject({ status: 0, output: expect.stringContaining("2 pins read, 0 stale.\nNot read: 0 ") });
  write("rules.ts", CHANGED);
  commit();
  const { status, output } = run();
  expect(status).toBe(1);
  expect(output).toContain(place);
  expect(output).toContain(`now ${digest(CHANGED)}`);
  expect(output).toContain("2 pins read, 1 stale.");
  expect(run("--accept", `${TESTS}:${digest(RULES)}`).output).toBe("Wrote 1 of 1 stale pins.");
  expect(tests()).toBe(test(CHANGED));
});

it("leaves a SHA-256 unread when it can't tell whether line breaks count", () => {
  const digest = sha("return a + b");
  const pin = crate(`(flat(between(RULES, "{\\n  ", ";")), "${digest}"),\n${PINS}`);
  write(TESTS, pin);
  commit();
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  expect(run().output).toContain("4 pins read, 0 stale.\nNot read: 0 ");
  for (const text of ["a +\n    b", "a +\n    c"]) {
    write("rules.ts", RULES.replace("a + b", text));
    commit();
    expect(run().output).toMatch(new RegExp(`3 pins read, 1 stale[\\s\\S]*tests in:\\n {2}1 in ${TESTS}$`));
    expect(() => run("--accept", `${TESTS}:${digest}`)).toThrow("No stale pin is called");
  }
});

it("reports a SHA-256 of the file named beside it, also when another file still has that text", () => {
  const digest = sha(inner(RULES));
  write("copy.ts", RULES);
  const copy = 'const COPY: &str = include_str!("../../copy.ts");';
  write(TESTS, crate(`${copy}\n(between(RULES, "export function total(", END), "${digest}"),`));
  commit();
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  write("rules.ts", CHANGED);
  commit();
  expect(run().output).toContain(`now ${sha(inner(CHANGED))}`);
});

it("names the file of a SHA-256 it cannot read when the branch may affect it, and skips files that pin nothing", () => {
  write(TESTS, crate(`${PINS}\n    assert_eq!(digest("acc_1"), "${sha("acc_1")}");`));
  write("crate/src/data.rs", `const EMPTY: &str = "${sha("")}";\n`);
  commit();
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  expect(run().output).toMatch(/3 pins read, 0 stale\.\nNot read: 1 hashes[^\n]*$/);
  write("rules.ts", `${RULES}// more\n`);
  commit();
  expect(run().output).toContain(`This branch may affect 1 of them, so run the tests in:\n  1 in ${TESTS}`);
});

it("does not guess the file of a passage that is pinned away from it", () => {
  write("copy.ts", RULES);
  const pin = `const COPY: &str = include_str!("../../copy.ts");\n("export function total(", END, ${TOTAL}),`;
  write(TESTS, crate(`${PINS}\n${pin}`));
  commit();
  expect(run().output).toContain("3 pins read, 0 stale.\nNot read: 1 hashes");
});

it.each([
  ["closure", 'let of = |name: &str| part(RULES, &format!("export function {name}("), END);', '(of("total"), HASH),'],
  ["constant", 'const TEXT: &str = include_str!("../../rules.ts");', '(TEXT, "export function total(", END, HASH),'],
])("reads the %s defined last above a pin when there are two of that name", (_, define, use) => {
  write("copy.ts", RULES);
  const first = define.replace("RULES", "COPY").replace("rules.ts", "copy.ts").replace("END", '"\\n}\\n"');
  const second = define.replace("END", '"\\n}\\n"');
  const pin = use.replace("HASH", TOTAL);
  write(TESTS, crate(`const COPY: &str = include_str!("../../copy.ts");\n${first}\n${pin}\n${second}\n${pin}`));
  commit();
  write("rules.ts", CHANGED);
  expect(run().output).toMatch(/\n {2}rules\.ts, from "export function total\("[\s\S]*2 pins read, 1 stale\./);
  write("rules.ts", RULES);
  write("copy.ts", CHANGED);
  expect(run().output).toMatch(/\n {2}copy\.ts, from "export function total\("[\s\S]*2 pins read, 1 stale\./);
});

it("does not read a pin by a closure below it, or by a local name of an outer module", () => {
  const closure = 'let of = |name: &str| part(RULES, &format!("export function {name}("), "\\n}\\n");';
  write(TESTS, crate(`${PINS}\n(of("total"), ${TOTAL}),\n${closure}\nlet local = include_str!("../../rules.ts");`));
  write("crate/src/incumbent_tests/more.rs", `(local, "export function total(", "\\n}\\n", ${TOTAL}),\n`);
  commit();
  expect(run().output).toContain("3 pins read, 0 stale.\nNot read: 2 hashes");
});

it("names a file whose unread hash belongs to a source of an outer module", () => {
  const inner = "crate/src/incumbent_tests/more.rs";
  write(inner, 'signed("other", 0x1111_2222_3333_4444);\n');
  write("crate/src/tables.rs", "const TABLE: [u64; 1] = [0x1111_2222_3333_4444];\n");
  commit();
  write("rules.ts", `${RULES}// more\n`);
  expect(run().output).toMatch(new RegExp(`Not read: 1 hashes[\\s\\S]*tests in:\\n {2}1 in ${inner}$`));
});

it("writes nothing when the length beside a hash is not that of the pinned text", () => {
  const pinned = crate(`(part(RULES, "export function total(", END), 7, ${TOTAL}),`);
  write(TESTS, pinned);
  write("rules.ts", CHANGED);
  commit();
  expect(() => run("--accept", `${TESTS}:${TOTAL}`)).toThrow("its length 7 is not that of the pinned text. Nothing");
  expect(tests()).toBe(pinned);
});

it("counts the hashes it cannot read and names their files when the branch may affect them", () => {
  write(TESTS, crate(`${PINS}\n    through(RULES, "export function total(", END), 0x1111_2222_3333_4444),`));
  commit();
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const before = run();
  expect(before.status).toBe(0);
  expect(before.output).toContain("3 pins read, 0 stale.\nNot read: 1 hashes");
  expect(before.output).not.toContain("This branch may affect");
  write("rules.ts", `${RULES}// more\n`);
  commit();
  expect(run().output).toContain(`This branch may affect 1 of them, so run the tests in:\n  1 in ${TESTS}`);
});

it("fails when it reads no pin", () => {
  write(TESTS, crate(""));
  expect(() => run()).toThrow("No pin was read");
});

it.each([
  ["the source", "rules.ts", (text) => write("rules.ts", RULES.replace("a + b", text))],
  ["the test", TESTS, (text) => write(TESTS, crate(PINS.replace("part(", `${text}(`)))],
])("reads each pin once and writes nothing while %s is unmerged", (_, file, change) => {
  git("checkout", "-q", "-b", "branch");
  change("ours");
  commit();
  git("checkout", "-q", "main");
  change("theirs");
  write("rules.ts", readFileSync(path.join(root, "rules.ts"), "utf8").replace("a * 2", "a * 3"));
  commit();
  git("checkout", "-q", "branch");
  expect(() => git("merge", "-q", "main")).toThrow();
  const before = tests();
  const names = run().output.match(/^crate\S+$/gm);
  expect(new Set(names).size).toBe(names.length);
  expect(() => run("--accept", names[0])).toThrow(`${file} has unresolved conflicts. Nothing was written.`);
  expect(tests()).toBe(before);
});

it("asks for the line when one hash is pinned twice", () => {
  const twice = crate(`${PINS}\n        (RULES, "export function total(", "\\n}\\n", ${TOTAL}),`);
  write(TESTS, twice);
  write("rules.ts", RULES.replace("a + b", "a - b"));
  commit();
  const names = [`${TESTS}:16:${TOTAL}`, `${TESTS}:24:${TOTAL}`];
  expect(() => run("--accept", `${TESTS}:${TOTAL}`)).toThrow(`Name one:\n${names.join("\n")}`);
  expect(tests()).toBe(twice);
  expect(run("--accept", names[1]).output).toBe("Wrote 1 of 2 stale pins.");
  expect(tests().indexOf(TOTAL)).toBe(twice.indexOf(TOTAL));
  expect(tests().split(TOTAL)).toHaveLength(2);
});

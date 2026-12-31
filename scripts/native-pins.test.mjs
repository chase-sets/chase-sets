import { execFileSync } from "node:child_process";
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
  const status = main(argv, { root, log: (line) => lines.push(line) });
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
  expect(run()).toEqual({
    status: 0,
    output: "3 pins read, 0 stale. 0 hashes in other shapes are left to the crates' own tests.",
  });
});

it("shows what changed in a pinned passage and writes only the pin that is named", () => {
  write("rules.ts", RULES.replace("a + b", "a - b").replace("a * 2", "a * 3"));
  commit();
  const { status, output } = run();
  expect(status).toBe(1);
  expect(output).toContain(`${TESTS}:${TOTAL} (line 16)`);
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

it("counts the hashes it cannot read", () => {
  write(TESTS, crate(`${PINS}\n        ("total", 42, 0x1111_2222_3333_4444),`));
  expect(run()).toMatchObject({ status: 0, output: expect.stringContaining("3 pins read, 0 stale. 1 hashes") });
});

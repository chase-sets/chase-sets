import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPlatformApiContextsForRuntimeProfile } from "../src/config";
import { apiContextRegistry } from "../src/context-registry";
import { applySchemaNatively, lookAtSchemaNatively, skipNativeSchemaLook } from "../src/native-schema-look";
import { seedNatively, skipNativeSeed } from "../src/native-seed";
import { exportSchema } from "../src/schema-export";

// The native program is a script here, which Node has to start on every system.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (program: string, args: readonly string[], options: import("node:child_process").SpawnOptions) =>
      program.endsWith(".mjs")
        ? actual.spawn(process.execPath, [program, ...args], options)
        : actual.spawn(program, args, options),
  };
});

const databases = {
  controlDatabaseUrl: "postgres://direct/control",
  contextDatabaseUrls: { auth: "postgres://direct/auth", "public-presence": "postgres://direct/presence" },
};
let directory: string;
let file: string;
let problems: string[];

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "native-schema-look-"));
  file = path.join(directory, "schema.json");
  await writeFile(file, exportSchema({ contexts: apiContextRegistry }));
  problems = [];
  vi.spyOn(console, "error").mockImplementation((line: string) => void problems.push(line));
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

async function program(source: string): Promise<string> {
  const script = path.join(directory, "program.mjs");
  await writeFile(script, source);
  return script;
}

describe("the native look at the schema", () => {
  it("says that it is off, in the words the deployment script looks for, and so does the seed", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    skipNativeSchemaLook();
    skipNativeSeed();
    expect(log.mock.calls).toEqual([["[native-schema-look] off."], ["[native-seed] off."]]);
  });

  it("gets the moment, the file and the addresses this bootstrap uses", async () => {
    vi.stubEnv("DATABASE_URL_AUTH", "postgres://pooled/auth");
    const told = path.join(directory, "told.json");
    const names = ["DATABASE_URL_AUTH", "DATABASE_URL_PUBLIC_PRESENCE", "PLATFORM_CONTROL_DATABASE_URL"];
    const source = `import { writeFileSync } from "node:fs";
const names = ${JSON.stringify(names)};
writeFileSync(${JSON.stringify(told)}, JSON.stringify([process.argv.slice(2), names.map((name) => process.env[name])]));`;
    await lookAtSchemaNatively("before", databases, { program: await program(source), file });
    expect(JSON.parse(await readFile(told, "utf8"))).toEqual([
      ["schema-look", "before", file],
      ["postgres://direct/auth", "postgres://direct/presence", "postgres://direct/control"],
    ]);
    expect(problems).toEqual([]);
  });

  it.each([
    ["found a problem and said so itself", "process.exit(1)", 10_000, []],
    [
      "broke",
      "process.exit(101)",
      10_000,
      ["[native-schema-look] after problem: the native program ended with code 101."],
    ],
    [
      "never ends",
      "setInterval(() => undefined, 1000)",
      500,
      ["[native-schema-look] after problem: the native program ended with SIGKILL."],
    ],
  ])("lets the bootstrap go on when the program %s", async (_, source, longestMs, expected) => {
    await lookAtSchemaNatively("after", databases, { program: await program(source), file, longestMs });
    expect(problems).toEqual(expected);
  });

  it("lets the bootstrap go on without the program, without the file and with one of another release", async () => {
    await lookAtSchemaNatively("before", databases, { program: path.join(directory, "none"), file });
    await lookAtSchemaNatively("before", databases, { program: "none", file: path.join(directory, "none") });
    await writeFile(file, "{}");
    await lookAtSchemaNatively("before", databases, { program: "none", file });
    expect(problems).toHaveLength(3);
    expect(problems[0]).toContain("did not start (ENOENT)");
    expect(problems[1]).toContain("ENOENT");
    expect(problems[2]).toContain("not of this release");
  });

  it("lets the program apply the schema with the addresses this bootstrap uses, and goes on when it can't", async () => {
    const told = path.join(directory, "told.json");
    const source = `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(told)}, JSON.stringify([process.argv.slice(2), process.env.DATABASE_URL_AUTH]));`;
    await applySchemaNatively(databases, { program: await program(source), file });
    expect(JSON.parse(await readFile(told, "utf8"))).toEqual([["schema-apply", file], "postgres://direct/auth"]);
    await applySchemaNatively(databases, { program: await program("process.exit(1)"), file });
    expect(problems).toEqual([]);

    const endless = await program("setInterval(() => undefined, 1000)");
    await applySchemaNatively(databases, { program: endless, file, longestMs: 500 });
    await writeFile(file, "{}");
    await applySchemaNatively(databases, { program: "none", file });
    expect(problems).toEqual([
      "[native-schema-apply] problem: the native program ended with SIGKILL.",
      "[native-schema-apply] problem: the schema file is not of this release.",
    ]);
  });

  it("lets the program seed after this bootstrap with the same addresses, and goes on when it can't", async () => {
    const told = path.join(directory, "told.json");
    const source = `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(told)}, JSON.stringify([process.argv.slice(2), process.env.DATABASE_URL_AUTH]));`;
    await seedNatively(databases, { program: await program(source) });
    expect(JSON.parse(await readFile(told, "utf8"))).toEqual([["seed"], "postgres://direct/auth"]);
    await seedNatively(databases, { program: await program("process.exit(1)") });
    expect(problems).toEqual([]);

    await seedNatively(databases, { program: await program("setInterval(() => undefined, 1000)"), longestMs: 500 });
    await seedNatively(databases, { program: path.join(directory, "none") });
    expect(problems).toEqual([
      "[native-seed] problem: the native program ended with SIGKILL.",
      "[native-seed] problem: the native program did not start (ENOENT).",
    ]);
  });

  it("has an address for every database of the file where it runs", () => {
    expect([...getPlatformApiContextsForRuntimeProfile("public")].sort()).toEqual(
      apiContextRegistry.map(({ contextName }) => contextName).sort(),
    );
  });
});

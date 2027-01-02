import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path/posix";
import { fileURLToPath, pathToFileURL } from "node:url";

// Plans the runs of .github/workflows/native-parity.yml. A name such as "checkout" is a spec of the
// native API host. A path is a spec of one native runner crate: what its server and its probe have to
// be called is read from the spec itself, so a new runner needs no entry here.

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const runnerSpecPattern =
  /^(bounded-contexts\/[a-z0-9-]+|deployables\/platform-worker|infrastructure\/platform-runtime)\/([A-Za-z0-9_./-]+-native-runner-parity\.db\.test\.ts)$/u;

const unique = (text, pattern) => [...new Set([...text.matchAll(pattern)].map((match) => match[1]))];

/** Every example of a crate below these folders, as `[name, crate]`. */
function examplesOf(root, folders) {
  const found = [];
  const walk = (directory) => {
    for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === "node_modules" || entry.name === "target") continue;
      const child = join(directory, entry.name);
      if (entry.name !== "examples") walk(child);
      else for (const file of readdirSync(join(root, child))) found.push([file.replace(/\.rs$/u, ""), directory]);
    }
  };
  for (const folder of folders) if (existsSync(join(root, folder))) walk(folder);
  return found;
}

function probeOf(root, workspace, names) {
  for (const folders of [[workspace], ["bounded-contexts", "infrastructure", "deployables/platform-worker"]]) {
    const examples = examplesOf(root, folders);
    for (const name of names) {
      const crates = examples.filter(([example]) => example === name);
      if (crates.length > 0) return crates.map(([example, crate]) => ({ example, crate }));
    }
  }
  return [];
}
function only(values, what, spec) {
  if (values.length !== 1) throw new Error(`${spec}: cannot tell its ${what}, found ${values.length}`);
  return values[0];
}

/** The support files a spec imports itself. */
function supportOf(root, spec, text) {
  return unique(text, /from "(\.[^"]+(?:parity|test-support)[^"]*)"/gu)
    .map((path) => join(dirname(spec), `${path}.ts`))
    .filter((path) => existsSync(join(root, path)));
}

/** The features of its crate that Cargo wants for this example. */
function featuresOf(root, crate, example) {
  const sections = readFileSync(join(root, crate, "Cargo.toml"), "utf8").split(/^(?=\[)/mu);
  const own = sections.find((text) => text.startsWith("[[example]]") && text.includes(`name = "${example}"`)) ?? "";
  const required = /^required-features = \[([^\]]*)\]/mu.exec(own)?.[1] ?? "";
  return [...new Set(["native-postgres", ...unique(required, /"([a-z0-9-]+)"/gu)])].join(",");
}

/** What a runner spec says of its own server and probe. */
export function runnerSpec(root, spec) {
  const match = runnerSpecPattern.exec(spec);
  if (!match || spec.split("/").includes("..") || !existsSync(join(root, spec)))
    throw new Error(`${spec} is no runner parity spec of this commit`);
  const [, workspace, file] = match;
  const name = spec
    .split("/")
    .at(-1)
    .replace(/-native-runner-parity\.db\.test\.ts$/u, "");
  const own = readFileSync(join(root, spec), "utf8");
  const support = supportOf(root, spec, own);
  // Shared support names other specs' servers too, so it is asked last, and only about what is still missing.
  const mine = support.filter((path) => path.split("/").at(-1).startsWith(`${name}-native-runner-parity.`));
  const texts = [
    own,
    ...[mine, support].map((paths) => paths.map((path) => readFileSync(join(root, path), "utf8")).join("\n")),
  ];
  const read = (pattern) => texts.map((text) => unique(text, pattern)).find((values) => values.length > 0) ?? [];
  const prefix = only(read(/\bprocess\.env\.([A-Z][A-Z0-9_]+)_BINARY\b/gu), "environment prefix", spec);
  const cluster = only(read(/["'`]([a-z][a-z0-9_]*_parity)["'`]/gu), "server name", spec);
  const comment = only(read(/["'`]([a-z][a-z0-9-]*-parity):/gu), "marker comment", spec);
  const context = `${workspace.split("/").at(-1).replaceAll("-", "_")}_`;
  const ownProbe = `${name.replaceAll("-", "_")}_runner_parity`;
  const names = [cluster, `${prefix.toLowerCase()}_parity`, ownProbe].flatMap((candidate) =>
    candidate.startsWith(context) ? [candidate, candidate.slice(context.length)] : [candidate],
  );
  const { example, crate } = only(probeOf(root, workspace, names), "probe", spec);
  const pictures = texts.some((text) => text.includes(`${prefix}_PICTURE_MAKER`));
  const features = featuresOf(root, crate, example);
  return { kind: "runner", name, workspace, file, prefix, cluster, comment, example, crate, features, pictures };
}
/** What a spec of the native API host needs. */
function hostSpec(root, spec) {
  const file = `__tests__/native-${spec}-parity.test.ts`;
  if (!existsSync(join(root, "deployables/platform-api", file)))
    throw new Error(`deployables/platform-api/${file} does not exist at this commit`);
  const workspace = "deployables/platform-api";
  const own = readFileSync(join(root, workspace, file), "utf8");
  const texts = [
    own,
    ...supportOf(root, join(workspace, file), own).map((path) => readFileSync(join(root, path), "utf8")),
  ];
  const prefix = "PLATFORM_API_NATIVE_PARITY";
  return {
    kind: "host",
    name: spec,
    workspace,
    file,
    prefix,
    cluster: "platform_api_native_parity",
    comment: "platform-api-native-parity",
    pictures: texts.some((text) => text.includes(`${prefix}_PICTURE_MAKER`)),
  };
}

const recordOf = (spec) => spec.replace(/\.test\.ts$/u, ".recorded.txt");

/** Without this a run that should do without TypeScript would compare with it and pass. */
function needsRecord(root, run, spec, recorded) {
  if (run.kind !== "runner" || !readFileSync(join(root, spec), "utf8").includes("openRecordedIncumbent("))
    throw new Error(`${spec} records nothing`);
  if (recorded === "alone" && !existsSync(join(root, recordOf(spec)))) throw new Error(`${spec} has no record yet`);
}

/**
 * One record of each spec from those that the runs on PostgreSQL 16 and 18 wrote. `from` has a folder for each run with
 * its record at the path it has in the repository.
 */
export function joinRecords(from, to) {
  const records = new Map();
  const walk = (run, folder) => {
    for (const entry of readdirSync(join(from, run, folder), { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) walk(run, path);
      else records.set(path, [...(records.get(path) ?? []), readFileSync(join(from, run, path), "utf8")]);
    }
  };
  for (const run of readdirSync(from)) walk(run, "");
  if (records.size === 0) throw new Error("no run wrote a record");
  for (const [path, texts] of records) {
    const written = texts.map((text) => /^(.*\nfrom .* on PostgreSQL )([\d ]+)(\n[\s\S]*)$/u.exec(text));
    const majors = new Set(written.flatMap((record) => record?.[2].split(" ") ?? []));
    if (texts.length < 2 || !majors.has("16") || !majors.has("18"))
      throw new Error(`${path}: not written on PostgreSQL 16 and 18`);
    const [joined, ...others] = written.map((record) => (record ? `${record[1]}16 18${record[3]}` : undefined));
    if (!joined || others.some((other) => other !== joined))
      throw new Error(`${path}: PostgreSQL 16 and 18 did not write the same`);
    mkdirSync(join(to, dirname(path)), { recursive: true });
    writeFileSync(join(to, path), joined);
  }
  return [...records.keys()].sort();
}

/** `recorded` is compare (both sides run), alone (the record stands for TypeScript) or write (a new record). */
export function planNativeParity(root, { specs, postgres, recorded = "compare" }) {
  const names = [...new Set(specs.split(/[\s,]+/u).filter(Boolean))];
  if (names.length === 0 || names.length > 30) throw new Error("name between 1 and 30 specs");
  if (!["16", "18", "both"].includes(postgres)) throw new Error("PostgreSQL is 16, 18 or both");
  if (!["compare", "alone", "write"].includes(recorded)) throw new Error("recorded is compare, alone or write");
  if (recorded === "write" && postgres !== "both") throw new Error("a record is written on both PostgreSQL versions");
  const majors = postgres === "both" ? ["16", "18"] : [postgres];
  const refused = [];
  const runs = names.flatMap((spec) => {
    try {
      const run = /^[a-z][a-z0-9-]*$/u.test(spec) ? hostSpec(root, spec) : runnerSpec(root, spec);
      if (recorded !== "compare") needsRecord(root, run, spec, recorded);
      return majors.map((major) => ({ ...run, postgres: major }));
    } catch (error) {
      refused.push(error.message);
      return [];
    }
  });
  if (refused.length > 0) throw new Error(refused.join("\n"));
  return runs;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, from, to] = process.argv.slice(2);
  if (command === "join") {
    for (const path of joinRecords(from, to)) console.log(path);
    process.exit(0);
  }
  const runs = planNativeParity(repoRoot, {
    specs: process.env.SPECS ?? "",
    postgres: process.env.POSTGRES ?? "",
    recorded: process.env.RECORDED,
  });
  for (const run of runs)
    console.log(`${run.name} on PostgreSQL ${run.postgres}${run.crate ? `, probe ${run.crate}` : ""}`);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `runs=${JSON.stringify(runs)}\nhost=${runs.some((run) => run.kind === "host")}\n`,
    );
  }
}

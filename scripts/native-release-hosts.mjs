#!/usr/bin/env node
// Lets a release reuse the native hosts that main already compiled. native-release-hosts.yml compiles the release
// variant of each host once per set of inputs and keeps the output as a run artifact named by those inputs. A release
// works out the same name from its own checkout, and takes an artifact only from a run it can trust. The build then
// gets the files as a named build context, which BuildKit uses instead of the Dockerfile stage of that name. It
// imports only Node built-ins because Platform Deploy extracts this one file from the workflow's commit.
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export const HOSTS = ["category-host", "api-host"];
export const WORKFLOW = ".github/workflows/native-release-hosts.yml";
export const compileJobName = (host) => `Compile ${host}`;
// Part of every digest: raise it when this file changes what an artifact holds.
const FORMAT = "native-release-host/1";
const PINNED = /@sha256:[0-9a-f]{64}$/;
const FILE = /^out\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAX_BYTES = 512 * 1024 * 1024;

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const errorText = (error) => String(error?.message ?? error).split("\n")[0];

/** The Dockerfile's stages: the text of each as written, and its instructions without comments or line breaks. */
function stagesOf(dockerfile) {
  const [preamble, ...bodies] = dockerfile.replaceAll("\r\n", "\n").split(/^(?=FROM )/m);
  if (/^\s*from\s/im.test(preamble)) throw new Error("the Dockerfile has a FROM line this script does not read");
  const stages = bodies.map((text) => {
    const instructions = text
      .split("\n")
      .filter((line) => !/^\s*#/.test(line))
      .join("\n")
      .replace(/\s*\\\s*\n\s*/g, " ")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    const [, base, name] = /^FROM (\S+)(?: AS (\S+))?$/.exec(instructions[0]) ?? [];
    if (!base) throw new Error(`the Dockerfile has a FROM line this script does not read: ${instructions[0]}`);
    return { text, instructions: instructions.slice(1), base, name };
  });
  return { preamble, stages };
}

/**
 * What the Dockerfile says about building `host`: the text of every stage it needs, the crate it builds, and the files
 * other stages copy from it. Throws when the host could read something that inputDigest does not cover.
 */
export function hostRecipe(dockerfile, host) {
  const { preamble, stages } = stagesOf(dockerfile);
  const syntax = /^# syntax=(\S+)$/m.exec(preamble)?.[1];
  if (!PINNED.test(syntax ?? "")) throw new Error("the Dockerfile frontend is not pinned to a digest");
  const named = (name) => stages.filter((stage) => stage.name === name);
  const needed = new Set();
  const need = (name) => {
    const [stage, ...others] = named(name);
    if (!stage || others.length > 0) throw new Error(`the Dockerfile has no single ${name} stage`);
    if (needed.has(stage)) return;
    needed.add(stage);
    if (named(stage.base).length > 0) need(stage.base);
    else if (!PINNED.test(stage.base)) throw new Error(`base image ${stage.base} is not pinned to a digest`);
    for (const line of stage.instructions) {
      for (const [, from] of line.matchAll(/(?:--|[,=])from=([^\s,]+)/g)) need(from);
    }
  };
  need(host);

  const sources = `${host}-sources`;
  let crate;
  for (const { name, instructions } of needed) {
    for (const line of instructions) {
      // BuildKit accepts many spellings of a mount and its default type is a bind, so RUN may only have these flags.
      const command = line
        .replace(/ --mount=type=cache,target=[\w./-]+(?= )/g, "")
        .replace(/^RUN --network=none /, "RUN ");
      const reads = /^(?:COPY(?! --from=)|ADD|ONBUILD|RUN\s+--)|<</i.test(command);
      if (!reads) continue;
      // The one way in: the projection, whose output the digest covers.
      const projection =
        name === sources &&
        crate === undefined &&
        /^RUN --network=none(?: --mount=type=bind,source=([\w./-]+),target=\/context\/\1)+ node \/context\/scripts\/native-host-sources\.mjs \/context \/out( [\w./-]+)?$/.exec(
          line,
        );
      if (!projection) throw new Error(`stage ${name} reads something the digest does not cover`);
      crate = projection[2]?.trim() ?? "";
    }
  }
  if (crate === undefined) throw new Error(`stage ${sources} does not project the host's sources`);

  const files = new Set();
  for (const { base, instructions } of stages) {
    if (base === host) throw new Error(`another stage is based on ${host}`);
    for (const line of instructions.filter((entry) =>
      entry.split(/[\s,]/).some((word) => word.endsWith(`from=${host}`)),
    )) {
      const [, from, file] = /^COPY(?: --link)? --from=(\S+) \/(\S+) \/\S+$/.exec(line) ?? [];
      if (from !== host || !FILE.test(file ?? ""))
        throw new Error(`the Dockerfile uses ${host} for more than its files in /out`);
      files.add(file);
    }
  }
  if (files.size === 0) throw new Error(`nothing in the Dockerfile copies from ${host}`);
  const text = [preamble, ...stages.filter((stage) => needed.has(stage)).map((stage) => stage.text)].join("");
  return { text, crate, files: [...files].sort() };
}

/** One digest over the files in `root`: each path, whether it is executable, and its content. */
export function treeDigest(root) {
  const lines = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => {
      const file = join(entry.parentPath, entry.name);
      if (!entry.isFile()) throw new Error(`${file} is not a regular file`);
      const name = file.slice(root.length + 1).replaceAll("\\", "/");
      return `${JSON.stringify(name)} ${statSync(file).mode & 0o111 ? "x" : "-"} ${sha256(readFileSync(file))}\n`;
    });
  if (lines.length === 0) throw new Error("the host has no sources");
  return sha256(lines.sort().join(""));
}

/** Copies the host's sources out of the checkout with the checkout's own script, as its Dockerfile stage does. */
async function projectSources(root, out, crate) {
  // Without the job's environment: this runs code from the release's commit, and needs no token.
  const { PATH, HOME, CARGO_HOME, RUSTUP_HOME, SystemRoot, USERPROFILE } = process.env;
  await promisify(execFile)(
    process.execPath,
    [join(root, "scripts/native-host-sources.mjs"), root, out, ...(crate ? [crate] : [])],
    { env: { PATH, HOME, CARGO_HOME, RUSTUP_HOME, SystemRoot, USERPROFILE }, maxBuffer: 16 * 1024 * 1024 },
  );
}

/**
 * Names everything in the repository that decides the compiled host: its projected sources, the Dockerfile text it is
 * built with (base images, toolchain, flags and default build arguments), .dockerignore and the platform. Not named,
 * because the Dockerfile does not pin them: the versions of the packages and the rustup installer it downloads.
 */
export async function inputDigest(root, host, { project = projectSources, platform = `linux/${process.arch}` } = {}) {
  const recipe = hostRecipe(readFileSync(join(root, "Dockerfile"), "utf8"), host);
  const out = realpathSync(mkdtempSync(join(tmpdir(), "native-release-host-")));
  try {
    await project(root, out, recipe.crate);
    const inputs = {
      format: FORMAT,
      host,
      platform,
      // The release passes none; a build that did would compile something else.
      buildArguments: [],
      dockerfile: sha256(recipe.text),
      dockerignore: sha256(readFileSync(join(root, ".dockerignore"))),
      sources: treeDigest(out),
    };
    return { digest: sha256(JSON.stringify(inputs)), files: recipe.files };
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

export const artifactName = (host, digest) => `native-${host}-${digest}`;

/** Reads GitHub's API. The token is only ever sent to that API: fetch drops it on a redirect to another host. */
export function githubApi({ token, repository, base = "https://api.github.com", fetch = globalThis.fetch }) {
  const get = async (path) => {
    const response = await fetch(`${base}/repos/${repository}/${path}`, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
      },
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${path.split("?")[0]}`);
    return response;
  };
  return {
    json: async (path) => (await get(path)).json(),
    bytes: async (path) => Buffer.from(await (await get(path)).arrayBuffer()),
  };
}

/** Why a run's artifact must not be used for `commit`, or undefined when it may. */
async function distrust(api, { runId, host, repository, commit }) {
  const run = await api.json(`actions/runs/${runId}`);
  if (run.path !== WORKFLOW) return "came from another workflow";
  if (run.event !== "push" || run.head_branch !== "main") return "was not made by a push to main";
  if (run.repository?.full_name !== repository || run.head_repository?.full_name !== repository)
    return "came from another repository";
  if (!/^[0-9a-f]{40}$/.test(run.head_sha ?? "")) return "names no commit";
  if (run.head_sha !== commit) {
    const comparison = await api.json(`compare/${run.head_sha}...${commit}?per_page=1`);
    if (comparison.status !== "ahead" || comparison.merge_base_commit?.sha !== run.head_sha)
      return "was made from a commit that is not part of this release";
  }
  const { total_count: total, jobs } = await api.json(`actions/runs/${runId}/jobs?filter=latest&per_page=100`);
  const own = jobs.filter((job) => job.name === compileJobName(host));
  if (total !== jobs.length || own.length !== 1) return "has no single job that compiled it";
  if (own[0].status !== "completed" || own[0].conclusion !== "success") return "was made by a job that did not succeed";
  return undefined;
}

/** The newest trusted, unexpired artifact for these inputs. Throws the reason when there is none. */
export async function findArtifact(api, { host, digest, repository, commit }) {
  const name = artifactName(host, digest);
  const { total_count: total, artifacts } = await api.json(`actions/artifacts?name=${name}&per_page=100`);
  if (total !== artifacts.length) throw new Error("too many artifacts have this name");
  const listed = artifacts.filter((artifact) => artifact.name === name);
  if (listed.length === 0) throw new Error("main has no artifact for it");
  const current = listed.filter((artifact) => artifact.expired === false);
  if (current.length === 0) throw new Error("main's artifact has expired");
  const reasons = [];
  // Any trusted one will do, as each comes from the same inputs. The newest has the newest downloaded packages.
  for (const artifact of current.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))) {
    const runId = artifact.workflow_run?.id;
    const reason = Number.isSafeInteger(runId)
      ? await distrust(api, { runId, host, repository, commit })
      : "names no run";
    if (!reason) return { id: artifact.id, runId, zipDigest: artifact.digest };
    reasons.push(`the artifact of run ${runId} ${reason}`);
  }
  throw new Error(reasons[0]);
}

function unzip(args) {
  const result = spawnSync("unzip", args, { maxBuffer: MAX_BYTES, stdio: ["ignore", "pipe", "ignore"] });
  if (result.status !== 0) throw new Error("the artifact could not be unpacked");
  return result.stdout;
}

/** Checks a downloaded artifact and writes the host's files to `directory`, as its Dockerfile stage leaves them. */
export function unpackArtifact(archive, { host, digest, files, zipDigest, directory }) {
  if (zipDigest !== `sha256:${sha256(archive)}`) throw new Error("the artifact is not the file its run uploaded");
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(join(directory, "out"), { recursive: true });
  const zip = `${directory}.zip`;
  writeFileSync(zip, archive);
  try {
    const listed = unzip(["-Z1", zip]).toString().split("\n").filter(Boolean).sort();
    // Each file is read by name, so a path in the archive never decides where anything is written.
    const manifest = listed.includes("manifest.json") && JSON.parse(unzip(["-p", zip, "manifest.json"]));
    if (manifest?.host !== host || manifest?.digest !== digest) throw new Error("the artifact describes other inputs");
    const described = Object.keys(manifest.files ?? {}).sort();
    if (
      described.some((file) => !FILE.test(file)) ||
      files.some((file) => !described.includes(file)) ||
      JSON.stringify([...described, "manifest.json"].sort()) !== JSON.stringify(listed)
    )
      throw new Error("the artifact does not hold the host's files");
    for (const file of described) {
      const content = unzip(["-p", zip, file]);
      const { sha256: expected, mode } = manifest.files[file];
      if (sha256(content) !== expected) throw new Error(`${file} is not the file main compiled`);
      if (!/^0[0-7]{3}$/.test(mode)) throw new Error(`${file} has no valid mode`);
      writeFileSync(join(directory, file), content);
      chmodSync(join(directory, file), Number.parseInt(mode, 8));
    }
    checkBuildId(directory, described);
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  } finally {
    rmSync(zip, { force: true });
  }
}

/** A host that comes with a build id file must carry that id in its own bytes. */
function checkBuildId(directory, files) {
  for (const file of files.filter((name) => name.endsWith(".build"))) {
    const id = readFileSync(join(directory, file), "utf8").trim();
    const binary = join(directory, file.slice(0, -".build".length));
    if (!/^src-[0-9a-f]{40}$/.test(id) || !existsSync(binary) || !readFileSync(binary).includes(id))
      throw new Error(`${posix.basename(file)} does not match its program`);
  }
}

/** Decides for each host whether the release reuses it. A problem with one host only means that one is compiled. */
export async function reuseHosts({ root, commit, repository, directory, api, digestOf = inputDigest }) {
  return Promise.all(
    HOSTS.map(async (host) => {
      let digest;
      try {
        const inputs = await digestOf(root, host);
        digest = inputs.digest;
        const { id, runId, zipDigest } = await findArtifact(api, { host, digest, repository, commit });
        const context = join(directory, host);
        unpackArtifact(await api.bytes(`actions/artifacts/${id}/zip`), {
          host,
          ...inputs,
          zipDigest,
          directory: context,
        });
        return { host, digest, runId, context };
      } catch (error) {
        return { host, digest, reason: errorText(error) };
      }
    }),
  );
}

/** Compiles one host as a release does, without any cache, and leaves its files and a manifest in `directory`. */
export async function compileHost({ root, host, digest, directory, run = spawnSync, digestOf = inputDigest }) {
  const inputs = await digestOf(root, host);
  if (inputs.digest !== digest) throw new Error(`${host} has other inputs than this job was given.`);
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(directory, { recursive: true });
  // The checkout's Dockerfile with one more stage, so that only the host's output leaves the builder.
  const recipe = mkdtempSync(join(tmpdir(), "native-release-host-"));
  const dockerfile = join(recipe, "Dockerfile");
  let status;
  try {
    writeFileSync(
      dockerfile,
      `${readFileSync(join(root, "Dockerfile"), "utf8")}\nFROM scratch AS release-host-files\nCOPY --from=${host} /out/ /out/\n`,
    );
    const args = ["buildx", "build", "--pull", "--no-cache", "--file", dockerfile, "--target", "release-host-files"];
    ({ status } = run("docker", [...args, "--output", `type=local,dest=${directory}`, "."], {
      cwd: root,
      stdio: ["ignore", "inherit", "inherit"],
    }));
  } finally {
    rmSync(recipe, { recursive: true, force: true });
  }
  if (status !== 0) throw new Error(`${host} did not compile (${status}).`);
  const names = readdirSync(join(directory, "out")).map((name) => `out/${name}`);
  if (names.some((name) => !FILE.test(name)) || inputs.files.some((name) => !names.includes(name)))
    throw new Error(`${host} did not leave the files the Dockerfile copies.`);
  checkBuildId(directory, names);
  const files = Object.fromEntries(
    names.sort().map((name) => {
      const mode = `0${(statSync(join(directory, name)).mode & 0o777).toString(8)}`;
      return [name, { sha256: sha256(readFileSync(join(directory, name))), mode }];
    }),
  );
  writeFileSync(join(directory, "manifest.json"), `${JSON.stringify({ host, digest, files }, null, 2)}\n`);
  return files;
}

function required(env, name, pattern = /^\S+$/) {
  if (!pattern.test(env[name] ?? "")) throw new Error(`${name} is missing or invalid.`);
  return env[name];
}

/** The release's step. It never fails the release: whatever goes wrong, the build compiles as it always did. */
async function reuse(env, root) {
  let results;
  try {
    const repository = required(env, "GITHUB_REPOSITORY");
    results = await reuseHosts({
      root: realpathSync(root),
      commit: required(env, "RELEASE_COMMIT", /^[0-9a-f]{40}$/),
      repository,
      directory: join(realpathSync(required(env, "RUNNER_TEMP")), "native-release-hosts"),
      api: githubApi({ token: required(env, "GITHUB_TOKEN"), repository, base: env.GITHUB_API_URL }),
    });
  } catch (error) {
    results = HOSTS.map((host) => ({ host, reason: errorText(error) }));
  }
  report(env, results);
}

export function report(env, results, log = console.log) {
  const rows = results.map(({ host, digest, runId, context, reason }) => {
    log(
      context
        ? `${host}: reuses the files compiled by run ${runId} (inputs ${digest}).`
        : `${host}: compiles in this build, because ${reason} (inputs ${digest ?? "unknown"}).`,
    );
    const run = `[${runId}](${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${runId})`;
    const why = String(reason).replace(/[|`<>[\]]/g, " ");
    return `| ${host} | ${context ? `reused from run ${run}` : `compiled here: ${why}`} | \`${digest ?? "unknown"}\` |`;
  });
  if (env.GITHUB_STEP_SUMMARY)
    appendFileSync(
      env.GITHUB_STEP_SUMMARY,
      `### Native hosts, if this run builds the image\n\n| Host | Source | Inputs |\n| --- | --- | --- |\n${rows.join("\n")}\n`,
    );
  const contexts = results.filter(({ context }) => context).map(({ host, context }) => `${host}=${context}`);
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `contexts=${contexts.join(" ")}\n`);
}

/** The hosts main has no artifact for yet, for the jobs that compile them. */
async function plan(env, root, only) {
  const repository = required(env, "GITHUB_REPOSITORY");
  const commit = required(env, "GITHUB_SHA", /^[0-9a-f]{40}$/);
  const api = githubApi({ token: required(env, "GITHUB_TOKEN"), repository, base: env.GITHUB_API_URL });
  const checkout = realpathSync(root);
  const missing = await Promise.all(
    HOSTS.filter((host) => !only || host === only).map(async (host) => {
      const { digest } = await inputDigest(checkout, host);
      try {
        const { runId } = await findArtifact(api, { host, digest, repository, commit });
        console.log(`${host}: run ${runId} already compiled inputs ${digest}.`);
        return [];
      } catch (error) {
        console.log(`${host}: compiling inputs ${digest}, because ${errorText(error)}.`);
        return [{ host, digest }];
      }
    }),
  );
  appendFileSync(required(env, "GITHUB_OUTPUT"), `missing=${JSON.stringify(missing.flat())}\n`);
}

async function main([command, root, ...rest]) {
  if (command === "reuse" && root && rest.length === 0) return reuse(process.env, root);
  if (command === "plan" && root && rest.length <= 1) return plan(process.env, root, rest[0]);
  if (command === "compile" && root && rest.length === 3 && HOSTS.includes(rest[0])) {
    const [host, digest, directory] = rest;
    const files = await compileHost({ root: realpathSync(root), host, digest, directory: resolve(directory) });
    return console.log(JSON.stringify(files, null, 2));
  }
  throw new Error("Usage: native-release-hosts.mjs reuse|plan <checkout> | compile <checkout> <host> <digest> <out>");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

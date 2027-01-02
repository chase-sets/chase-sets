#!/usr/bin/env node
// Gives a release its platform image: keeps the one that exists, else promotes the image the merge queue built from
// the same tree, else builds it. A built image is only loaded here; Push release image publishes it after its boot
// smoke. It imports only Node built-ins because Platform Deploy extracts this one file from the workflow's commit.
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const EVIDENCE = "artifacts/release-health";
// How many earlier releases to look through for reusable layers. The checkout must be one commit deeper.
export const EARLIER_RELEASES = 12;

/** Runs a command and returns its exit and output. `silent` also hides what it writes to stderr. */
export function runCommand(command, args, { cwd, capture = false, silent = false }) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", capture ? "pipe" : "inherit", silent ? "ignore" : "inherit"],
  });
  return { exit: result.error?.code ?? result.status ?? result.signal, stdout: result.stdout ?? "" };
}

export function required(env, name, pattern = /^\S+$/) {
  if (!pattern.test(env[name] ?? "")) throw new Error(`${name} is missing or invalid.`);
  return env[name];
}

/** What the release and the preview image builds share. Every command runs in `root`. */
export function imageCommands({ root, run = runCommand, log = console.log }) {
  const execute = (command, args, options) => {
    const { exit, stdout } = run(command, args, { cwd: root, ...options });
    if (exit !== 0) throw new Error(`${[command, ...args.slice(0, 3)].join(" ")} failed (${exit}).`);
    return stdout.trim();
  };
  const inspect = ["buildx", "imagetools", "inspect"];
  const exists = (image) => run("docker", [...inspect, image], { cwd: root, capture: true, silent: true }).exit === 0;
  return {
    execute,
    exists,
    digestOf: (image) => execute("docker", [...inspect, image, "--format", "{{.Manifest.Digest}}"], { capture: true }),
    /** Signs in to the account's registry, creating it when there is none, and returns its name. */
    openRegistry(fallback, { recovery = false } = {}) {
      const lookup = run("doctl", ["registry", "get", "--format", "Name", "--no-header"], {
        cwd: root,
        capture: true,
        silent: true,
      });
      let registry = lookup.stdout.replace(/\s/g, "");
      if (recovery && registry !== fallback)
        throw new Error("Staging-only recovery requires the existing release registry.");
      if (!registry) {
        log(
          "DigitalOcean registry is absent; create-only fallback is not a registry image write and remains covered by the writer census.",
        );
        execute("doctl", ["registry", "create", fallback, "--region", "nyc3"]);
        registry = fallback;
      }
      execute("doctl", ["registry", "login", "--expiry-seconds", "3600", `--read-only=${recovery}`]);
      return registry;
    },
    /** Fails unless the registry takes writes now; garbage collection makes it read-only. */
    assertWritable(registry, out) {
      execute("node", [
        "./scripts/digitalocean-registry-gc-gate.mjs",
        "assert-writable",
        `--registry=${registry}`,
        `--out=${out}`,
      ]);
    },
    /**
     * Build arguments that reuse the native hosts from the nearest earlier release: its image carries inline cache
     * metadata, so this needs no cache storage. Without one, everything builds from cold.
     */
    cacheFrom(tagged) {
      const earlier = execute(
        "git",
        ["rev-list", "--first-parent", "--skip=1", `--max-count=${EARLIER_RELEASES}`, "HEAD"],
        { capture: true },
      );
      const cache = earlier.split(/\s+/).filter(Boolean).map(tagged).find(exists);
      log(`Build cache source: ${cache ?? "none"}`);
      return cache ? ["--cache-from", `type=registry,ref=${cache}`] : [];
    },
  };
}

/**
 * Build arguments that replace a native host's stage with files main already compiled, which
 * native-release-hosts.mjs has checked. A host it did not accept has no entry and compiles here.
 */
export function hostContexts(contexts = "") {
  return contexts
    .split(/\s+/)
    .filter(Boolean)
    .flatMap((context) => {
      if (!/^(?:category-host|api-host)=\/\S+$/.test(context)) throw new Error("NATIVE_HOST_CONTEXTS is invalid.");
      return ["--build-context", context];
    });
}

export function buildReleaseImage(env, { root, run, log = console.log } = {}) {
  if (!root) throw new Error("Usage: build-release-image.mjs <workspace>");
  const commit = required(env, "RELEASE_COMMIT", /^[0-9a-f]{40}$/);
  const repository = required(env, "PLATFORM_IMAGE_REPOSITORY");
  const releaseRegistry = required(env, "DIGITALOCEAN_CONTAINER_REGISTRY_FALLBACK");
  const recovery = required(env, "STAGING_RECOVERY_ONLY", /^(?:true|false)$/) === "true";
  const reused = hostContexts(env.NATIVE_HOST_CONTEXTS);
  const { execute, exists, digestOf, openRegistry, assertWritable, cacheFrom } = imageCommands({ root, run, log });
  const registry = openRegistry(releaseRegistry, { recovery });

  const tagged = (tag) => `registry.digitalocean.com/${registry}/${repository}:${tag}`;
  const image = tagged(commit);
  if (exists(image)) {
    log(`Release image ${image} already exists; skipping rebuild.`);
    return { image, built: "false" };
  }
  if (recovery) throw new Error("Staging-only recovery cannot rebuild or promote a missing release image.");

  const treeImage = tagged(`tree-${execute("git", ["rev-parse", "HEAD^{tree}"], { capture: true })}`);
  if (exists(treeImage)) {
    const treeDigest = digestOf(treeImage);
    mkdirSync(join(root, EVIDENCE), { recursive: true });
    assertWritable(registry, `${EVIDENCE}/registry-gc-gate.json`);
    execute("docker", ["buildx", "imagetools", "create", "--tag", image, treeImage]);
    const digest = digestOf(image);
    if (digest !== treeDigest)
      throw new Error(
        `Promoted release image digest ${digest} did not match merge-queue tree image digest ${treeDigest}.`,
      );
    log(
      `Promoted merge-queue validated image ${treeImage}@${treeDigest} to ${image}@${digest}; skipping rebuild and boot smoke.`,
    );
    return { image, built: "false" };
  }

  execute("docker", [
    "buildx",
    "build",
    "--pull",
    ...cacheFrom(tagged),
    ...reused,
    "--cache-to",
    "type=inline",
    "--load",
    "--tag",
    image,
    ".",
  ]);
  return { image, built: "true" };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  try {
    const { image, built } = buildReleaseImage(process.env, { root: process.argv[2] });
    appendFileSync(process.env.GITHUB_OUTPUT, `image=${image}\nbuilt=${built}\n`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

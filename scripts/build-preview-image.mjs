#!/usr/bin/env node
// Builds a pull request's platform image and pushes it for the preview. It shares its registry commands and its choice
// of build cache with the release image.
import { appendFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { EARLIER_RELEASES, imageCommands, required, runCommand } from "./build-release-image.mjs";

export function buildPreviewImage(env, { root = ".", run = runCommand, log = console.log } = {}) {
  const tag = required(env, "PREVIEW_IMAGE_TAG", /^pr-[1-9]\d*-[0-9a-f]{40}$/);
  const commit = required(env, "GITHUB_SHA", /^[0-9a-f]{40}$/);
  const repository = required(env, "PLATFORM_IMAGE_REPOSITORY");
  const fallback = required(env, "DIGITALOCEAN_CONTAINER_REGISTRY_FALLBACK");
  const scratch = required(env, "RUNNER_TEMP", /./);
  const { execute, digestOf, openRegistry, assertWritable, cacheFrom } = imageCommands({ root, run, log });

  const registry = openRegistry(fallback);
  const tagged = (name) => `registry.digitalocean.com/${registry}/${repository}:${name}`;
  const image = tagged(tag);

  // The checkout is one commit deep. If the main commits before it cannot be fetched, the build only starts from cold.
  run("git", ["fetch", "--quiet", "--no-tags", `--depth=${EARLIER_RELEASES + 1}`, "origin", commit], { cwd: root });
  // The workflow restores main's compiled native hosts here. A missing folder only costs their compilation.
  const nativeHosts = ["--cache-from", `type=local,src=${join(scratch, "native-hosts")}`];
  const cache = [...cacheFrom(tagged), ...nativeHosts];
  assertWritable(registry, join(scratch, "preview-registry-gc-gate.json"));
  execute("docker", ["buildx", "build", "--pull", ...cache, "--push", "--tag", image, "."]);

  const digest = digestOf(image);
  if (!/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error(`The registry returned no digest for ${image}.`);
  log(`Pushed ${image}@${digest}`);
  return { image, digest };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  try {
    const { image, digest } = buildPreviewImage(process.env);
    appendFileSync(process.env.GITHUB_OUTPUT, `image=${image}\ndigest=${digest}\n`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

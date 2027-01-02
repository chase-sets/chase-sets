import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { buildPreviewImage } from "./build-preview-image.mjs";

const script = "scripts/build-preview-image.mjs";
const job = parse(readFileSync(".github/workflows/platform-pr.yml", "utf8")).jobs["preview-deploy-smoke"];
const step = job.steps.find(({ name }) => name === "Build and push platform image");

const commit = "e".repeat(40);
const earlier = ["b", "c", "d"].map((digit) => digit.repeat(40));
const digest = `sha256:${"1".repeat(64)}`;
const repository = "registry.digitalocean.com/chase-sets/chase-sets-platform";
const tag = `pr-1-${"a".repeat(40)}`;
const image = `${repository}:${tag}`;
const settings = {
  PREVIEW_IMAGE_TAG: tag,
  GITHUB_SHA: commit,
  PLATFORM_IMAGE_REPOSITORY: "chase-sets-platform",
  DIGITALOCEAN_CONTAINER_REGISTRY_FALLBACK: "chase-sets",
  RUNNER_TEMP: "temp",
};
const gate = `node ./scripts/digitalocean-registry-gc-gate.mjs assert-writable --registry=chase-sets --out=${join("temp", "preview-registry-gc-gate.json")}`;
const push = (options = "") => `docker buildx build --pull ${options}--push --tag ${image} .`;

/** Runs the script against a registry holding `images`; `fail` names the commands that exit 1. */
function build({ env = {}, registry = "chase-sets", images = [], history = earlier, pushed = digest, fail = [] } = {}) {
  const calls = [];
  const run = (command, args) => {
    const call = [command, ...args].join(" ");
    calls.push(call);
    if (fail.some((prefix) => call.startsWith(prefix))) return { exit: 1, stdout: "" };
    if (call.startsWith("doctl registry get "))
      return registry ? { exit: 0, stdout: `${registry}\n` } : { exit: 1, stdout: "" };
    if (call.endsWith("--format {{.Manifest.Digest}}")) return { exit: 0, stdout: `${pushed}\n` };
    if (call.startsWith("docker buildx imagetools inspect "))
      return { exit: images.includes(args[3]) ? 0 : 1, stdout: "" };
    if (call.startsWith("git rev-list ")) return { exit: 0, stdout: `${history.join("\n")}\n` };
    return { exit: 0, stdout: "" };
  };
  const result = { calls };
  try {
    result.outputs = buildPreviewImage({ ...settings, ...env }, { root: ".", run, log: () => {} });
  } catch (error) {
    result.error = error.message;
  }
  result.writes = calls.filter((call) => /^(?:doctl registry create|node|docker buildx build) /.test(call));
  return result;
}

describe("preview image", () => {
  it("builds with the nearest main release's image as cache and pushes once the registry admits a write", () => {
    const nearest = `${repository}:${earlier[1]}`;
    const result = build({ images: [nearest, `${repository}:${earlier[2]}`] });
    expect(result.outputs).toEqual({ image, digest });
    expect(result.writes).toEqual([gate, push(`--cache-from type=registry,ref=${nearest} `)]);
    const fetched = result.calls.indexOf(`git fetch --quiet --no-tags --depth=13 origin ${commit}`);
    expect(fetched).toBeGreaterThan(-1);
    expect(result.calls[fetched + 1]).toBe("git rev-list --first-parent --skip=1 --max-count=12 HEAD");
  });

  it.each([
    ["no earlier release has an image", {}],
    ["the earlier commits cannot be fetched", { fail: ["git fetch"], history: [] }],
  ])("builds from cold when %s", (_name, options) => {
    const result = build(options);
    expect(result.outputs).toEqual({ image, digest });
    expect(result.writes).toEqual([gate, push()]);
  });

  it("takes the native hosts main compiled, and compiles the ones it was not given", () => {
    const category = "category-host=/temp/native-release-hosts/category-host";
    const api = "api-host=/temp/native-release-hosts/api-host";
    for (const [given, options] of [
      ["", ""],
      [category, `--build-context ${category} `],
      [`${category} ${api}`, `--build-context ${category} --build-context ${api} `],
    ]) {
      const result = build({ env: { NATIVE_HOST_CONTEXTS: given } });
      expect(result.outputs).toEqual({ image, digest });
      expect(result.writes).toEqual([gate, push(options)]);
    }
    const refused = build({ env: { NATIVE_HOST_CONTEXTS: "picture-maker=/temp/other" } });
    expect(refused.error).toBe("NATIVE_HOST_CONTEXTS is invalid.");
    expect(refused.calls).toEqual([]);
  });

  it("creates the registry when there is none", () => {
    const result = build({ registry: "" });
    expect(result.outputs).toEqual({ image, digest });
    expect(result.writes).toEqual(["doctl registry create chase-sets --region nyc3", gate, push()]);
  });

  it("pushes nothing while the registry refuses writes", () => {
    const result = build({ fail: ["node "] });
    expect(result.error).toMatch(/^node .* failed \(1\)\.$/);
    expect(result.writes).toEqual([gate]);
  });

  it.each(["doctl registry login", "git rev-list", "docker buildx build"])("fails when %s fails", (command) => {
    const result = build({ fail: [command] });
    expect(result.error).toMatch(/ failed \(1\)\.$/);
    expect(result.calls.at(-1)).toMatch(new RegExp(`^${command}`));
  });

  it("fails when the registry returns no digest", () => {
    expect(build({ pushed: "" }).error).toBe(`The registry returned no digest for ${image}.`);
  });

  it.each(Object.keys(settings))("asks the registry nothing without a valid %s", (name) => {
    for (const value of [undefined, ""]) {
      const result = build({ env: { [name]: value } });
      expect(result.error).toContain(name);
      expect(result.calls).toEqual([]);
    }
  });
});

describe("the Build and push platform image step", () => {
  let root;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "preview-image-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("passes on everything the script reads and only runs it", () => {
    const given = { ...job.env, ...step.env };
    // The runner sets the other two.
    for (const name of ["PREVIEW_IMAGE_TAG", "PLATFORM_IMAGE_REPOSITORY", "DIGITALOCEAN_CONTAINER_REGISTRY_FALLBACK"]) {
      expect(given, name).toHaveProperty(name);
    }
    expect(step.env.PREVIEW_IMAGE_TAG).toBe("${{ env.TF_VAR_platform_image_tag }}");
    expect(job.env.TF_VAR_platform_image_tag).toBe(
      "pr-${{ github.event.pull_request.number }}-${{ github.event.pull_request.head.sha }}",
    );
    expect(step.run).toBe(`node ./${script}`);
  });

  it("gets the native hosts as a release does, and can read only what that takes", () => {
    const lookup = job.steps.findIndex(({ id }) => id === "native_hosts");
    expect(lookup).toBeGreaterThan(-1);
    expect(lookup).toBeLessThan(job.steps.indexOf(step));
    expect(job.steps[lookup]).toEqual({
      name: "Look for native hosts main compiled",
      id: "native_hosts",
      "continue-on-error": true,
      "timeout-minutes": 18,
      env: { GITHUB_TOKEN: "${{ github.token }}", RELEASE_COMMIT: "${{ github.sha }}" },
      run: "node ./scripts/native-release-hosts.mjs reuse .",
    });
    expect(step.env.NATIVE_HOST_CONTEXTS).toBe("${{ steps.native_hosts.outputs.contexts }}");
    expect(job.permissions).toEqual({ actions: "read", contents: "read", "pull-requests": "read" });
    // The files carry no build arguments, so an image built with one could not use them.
    expect(JSON.stringify(job)).not.toContain("NATIVE_HOST_OPT_LEVEL");
  });

  it.skipIf(process.platform === "win32")(
    "writes the image and its digest for the deployment, and nothing on failure",
    () => {
      for (const [name, body] of Object.entries({
        doctl: '[ "$2" != get ] || echo chase-sets',
        git: "exit 0",
        docker: `[ "$2" != "$FAILING" ] || exit 1; [ "$3" != inspect ] || echo ${digest}`,
        node: "exit 0",
      })) {
        writeFileSync(join(root, name), `#!/bin/sh\n${body}\n`);
        chmodSync(join(root, name), 0o755);
      }
      const output = join(root, "output");
      const run = (failing) => {
        writeFileSync(output, "");
        const { status } = spawnSync(process.execPath, [resolve(script)], {
          encoding: "utf8",
          env: {
            ...settings,
            PATH: `${root}${delimiter}${process.env.PATH}`,
            RUNNER_TEMP: root,
            GITHUB_OUTPUT: output,
            FAILING: failing,
          },
        });
        return { status, output: readFileSync(output, "utf8") };
      };
      expect(run("none")).toEqual({ status: 0, output: `image=${image}\ndigest=${digest}\n` });
      expect(run("build")).toEqual({ status: 1, output: "" });
    },
  );
});

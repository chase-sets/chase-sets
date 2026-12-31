import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { buildReleaseImage, EARLIER_RELEASES } from "./build-release-image.mjs";

const script = "scripts/build-release-image.mjs";
const smokeScript = "scripts/platform-image-boot-smoke.mjs";
const job = parse(readFileSync(".github/workflows/platform-production.yml", "utf8")).jobs["build-image"];
const step = job.steps.find(({ name }) => name === "Build release image");

const commit = "a".repeat(40);
const earlier = ["b", "c", "d"].map((digit) => digit.repeat(40));
const digest = `sha256:${"1".repeat(64)}`;
const repository = "registry.digitalocean.com/chase-sets/chase-sets-platform";
const image = `${repository}:${commit}`;
const treeImage = `${repository}:tree-${"e".repeat(40)}`;
const settings = {
  RELEASE_COMMIT: commit,
  PLATFORM_IMAGE_REPOSITORY: "chase-sets-platform",
  DIGITALOCEAN_CONTAINER_REGISTRY_FALLBACK: "chase-sets",
  STAGING_RECOVERY_ONLY: "false",
};

let root;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "release-image-")));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** Runs the script against a registry holding `images`; `fail` names the commands that exit 1. */
function build({ env = {}, registry = "chase-sets", images = {}, fail = [] } = {}) {
  const stored = { ...images };
  const calls = [];
  const logs = [];
  const run = (command, args) => {
    const call = [command, ...args].join(" ");
    calls.push(call);
    const done = (stdout = "") => ({ exit: 0, stdout });
    if (fail.some((prefix) => call.startsWith(prefix))) return { exit: 1, stdout: "" };
    if (call.startsWith("doctl registry get ")) return registry ? done(`${registry}\n`) : { exit: 1, stdout: "" };
    if (call.startsWith("docker buildx imagetools inspect ")) {
      return stored[args[3]] ? done(`${stored[args[3]]}\n`) : { exit: 1, stdout: "" };
    }
    if (call.startsWith("docker buildx imagetools create ")) stored[args[4]] ??= stored[args[5]];
    if (call === "git rev-parse HEAD^{tree}") return done(`${"e".repeat(40)}\n`);
    if (call.startsWith("git rev-list ")) return done(`${earlier.join("\n")}\n`);
    return done();
  };
  const result = { calls, logs };
  try {
    result.outputs = buildReleaseImage({ ...settings, ...env }, { root, run, log: (line) => logs.push(line) });
  } catch (error) {
    result.error = error.message;
  }
  // Everything that changes the registry or this runner's images, in order.
  result.writes = calls.filter((call) =>
    /^(?:doctl registry create|node|docker buildx (?:build|imagetools create)) /.test(call),
  );
  return result;
}

const gate =
  "node ./scripts/digitalocean-registry-gc-gate.mjs assert-writable --registry=chase-sets --out=artifacts/release-health/registry-gc-gate.json";
const promote = `docker buildx imagetools create --tag ${image} ${treeImage}`;

describe("release image", () => {
  it("keeps an image that already exists", () => {
    const result = build({ images: { [image]: digest, [treeImage]: digest } });
    expect(result.outputs).toEqual({ image, built: "false" });
    expect(result.writes).toEqual([]);
    expect(result.calls).toContain("doctl registry login --expiry-seconds 3600 --read-only=false");
  });

  it("promotes the merge queue's image of the same tree once the registry admits a write", () => {
    const result = build({ images: { [treeImage]: digest } });
    expect(result.outputs).toEqual({ image, built: "false" });
    expect(result.writes).toEqual([gate, promote]);
    expect(existsSync(join(root, "artifacts/release-health"))).toBe(true);
    expect(result.logs).toEqual([expect.stringContaining("skipping rebuild and boot smoke")]);
  });

  it("uses the account's own registry when its name is not the fallback's", () => {
    const own = (name) => name.replaceAll("/chase-sets/", "/other/");
    const result = build({ registry: "other", images: { [own(treeImage)]: digest } });
    expect(result.outputs).toEqual({ image: own(image), built: "false" });
    expect(result.writes).toEqual([gate.replace("--registry=chase-sets", "--registry=other"), own(promote)]);
  });

  it.each([
    ["the registry refuses writes", { fail: ["node "] }, [gate], /^node .* failed \(1\)\.$/],
    ["the promotion fails", { fail: ["docker buildx imagetools create"] }, [gate, promote], /create failed \(1\)\.$/],
  ])("does not publish an image when %s", (_name, options, writes, message) => {
    const result = build({ images: { [treeImage]: digest }, ...options });
    expect(result.error).toMatch(message);
    expect(result.writes).toEqual(writes);
  });

  it("refuses a promoted image with another digest than the validated one", () => {
    let created = false;
    const run = (command, args) => {
      if (args[2] === "create") created = true;
      if (args[2] !== "inspect") return { exit: 0, stdout: command === "doctl" ? "chase-sets" : "e".repeat(40) };
      if (args[3] === treeImage) return { exit: 0, stdout: digest };
      return created ? { exit: 0, stdout: `sha256:${"2".repeat(64)}` } : { exit: 1, stdout: "" };
    };
    expect(() => buildReleaseImage(settings, { root, run, log: () => {} })).toThrow(/did not match merge-queue tree/);
    expect(created).toBe(true);
  });

  it.each([
    ["the nearest earlier release's image", { [`${repository}:${earlier[1]}`]: digest }, earlier[1]],
    ["nothing when no earlier image exists", {}, undefined],
  ])("builds with %s as cache and publishes nothing", (_name, images, source) => {
    const result = build({ images });
    expect(result.outputs).toEqual({ image, built: "true" });
    const cache = source ? `--cache-from type=registry,ref=${repository}:${source} ` : "";
    expect(result.writes).toEqual([
      `docker buildx build --pull ${cache}--cache-to type=inline --load --tag ${image} .`,
    ]);
    expect(result.calls).toContain("git rev-list --first-parent --skip=1 --max-count=12 HEAD");
    expect(result.calls.some((call) => call.endsWith(earlier[2]))).toBe(!source);
  });

  it("replaces a host's stage with files main compiled, and only with those", () => {
    const contexts = "category-host=/t/category-host api-host=/t/api-host";
    const result = build({ env: { NATIVE_HOST_CONTEXTS: contexts } });
    expect(result.outputs).toEqual({ image, built: "true" });
    expect(result.writes).toEqual([
      `docker buildx build --pull --build-context category-host=/t/category-host --build-context api-host=/t/api-host --cache-to type=inline --load --tag ${image} .`,
    ]);
    expect(build({ env: { NATIVE_HOST_CONTEXTS: "" } }).writes.join()).not.toContain("--build-context");
    for (const invalid of ["runtime=/t", "api-host=docker-image://x", "/t"]) {
      const refused = build({ env: { NATIVE_HOST_CONTEXTS: invalid } });
      expect(refused.error).toBe("NATIVE_HOST_CONTEXTS is invalid.");
      expect(refused.calls).toEqual([]);
    }
  });

  it("creates only the registry when there is none", () => {
    const result = build({ registry: "" });
    expect(result.outputs).toEqual({ image, built: "true" });
    expect(result.writes[0]).toBe("doctl registry create chase-sets --region nyc3");
  });

  it.each(["doctl registry create", "doctl registry login", "git rev-parse", "git rev-list", "docker buildx build"])(
    "fails when %s fails",
    (command) => {
      const result = build({ registry: command.endsWith("create") ? "" : "chase-sets", fail: [command] });
      expect(result.error).toMatch(/ failed \(1\)\.$/);
      expect(result.calls.at(-1)).toMatch(new RegExp(`^${command}`));
    },
  );

  it("gives a staging recovery the existing image and no way to write one", () => {
    const env = { STAGING_RECOVERY_ONLY: "true" };
    const found = build({ env, images: { [image]: digest } });
    expect(found.outputs).toEqual({ image, built: "false" });
    expect(found.calls).toContain("doctl registry login --expiry-seconds 3600 --read-only=true");
    const elsewhere = { registry: "other", images: { [image.replace("/chase-sets/", "/other/")]: digest } };
    for (const options of [{ registry: "" }, elsewhere, { images: { [treeImage]: digest } }]) {
      const refused = build({ env, ...options });
      expect(refused.error).toMatch(/^Staging-only recovery /);
      expect(refused.writes).toEqual([]);
    }
  });

  it.each(Object.keys(settings))("asks the registry nothing without a valid %s", (name) => {
    for (const value of [undefined, "", "not valid"]) {
      const result = build({ env: { [name]: value } });
      expect(result.error).toContain(name);
      expect(result.calls).toEqual([]);
    }
  });
});

describe("the Build release image step", () => {
  it("passes on everything the script reads", () => {
    const given = { ...job.env, ...step.env };
    for (const name of Object.keys(settings)) expect(given, name).toHaveProperty(name);
    expect(step.env.RELEASE_COMMIT).toBe("${{ needs.resolve-release.outputs.release_commit }}");
    expect(step.env.STAGING_RECOVERY_ONLY).toBe("${{ inputs.staging_recovery_only == true && 'true' || 'false' }}");
    // The deepest lookup needs its commits in the checkout.
    expect(job.steps[0].with["fetch-depth"]).toBe(EARLIER_RELEASES + 1);
  });

  // Windows tar reads a drive letter as a remote host.
  it.skipIf(process.platform === "win32")(
    "runs the workflow's script on a shallow checkout, keeps its history and leaves the boot smoke for the next step",
    () => {
      const origin = join(root, "origin");
      const bin = join(root, "bin");
      const calls = join(root, "calls");
      const git = (cwd, ...args) =>
        execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], {
          cwd,
          encoding: "utf8",
        }).trim();
      const save = (message) => {
        git(origin, "add", "--all");
        git(origin, "commit", "--quiet", "--allow-empty", "--no-gpg-sign", "-m", message);
        return git(origin, "rev-parse", "HEAD");
      };
      mkdirSync(join(origin, "scripts"), { recursive: true });
      git(origin, "init", "--quiet", "--initial-branch=main");
      git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
      const history = Array.from({ length: 15 }, (_, index) => save(`release ${index}`));
      const older = history.at(-1);
      cpSync(script, join(origin, script));
      cpSync(smokeScript, join(origin, smokeScript));
      const workflowCommit = save("workflow");

      mkdirSync(bin);
      const stub = (name, body) => {
        writeFileSync(join(bin, name), `#!/usr/bin/env bash\necho "${name} $*" >> "$CALLS"\n${body}\n`);
        chmodSync(join(bin, name), 0o755);
      };
      stub("doctl", '[ "$2" != get ] || echo chase-sets');
      stub("docker", '[ "$3" != inspect ] && [ "$2" != "$FAILING" ]');

      const run = (release, env = {}) => {
        const runner = mkdtempSync(join(root, "runner-"));
        const workspace = join(runner, "workspace");
        const output = join(runner, "output");
        mkdirSync(workspace);
        git(workspace, "init", "--quiet");
        git(workspace, "remote", "add", "origin", `file://${origin}`);
        git(workspace, "fetch", "--quiet", "--depth=13", "origin", release);
        git(workspace, "checkout", "--quiet", "--detach", "FETCH_HEAD");
        writeFileSync(calls, "");
        writeFileSync(output, "");
        const result = spawnSync("bash", ["-e", "-c", step.run], {
          cwd: workspace,
          encoding: "utf8",
          env: {
            PATH: `${bin}${delimiter}${process.env.PATH}`,
            CALLS: calls,
            FAILING: "none",
            GITHUB_SHA: workflowCommit,
            GITHUB_WORKSPACE: workspace,
            GITHUB_OUTPUT: output,
            RUNNER_TEMP: runner,
            ...settings,
            RELEASE_COMMIT: release,
            ...env,
          },
        });
        return {
          ...result,
          output: readFileSync(output, "utf8"),
          calls: readFileSync(calls, "utf8"),
          smokeExtracted: existsSync(join(runner, "release-image", smokeScript)),
        };
      };

      for (const release of [older, workflowCommit]) {
        const built = run(release);
        expect(built.status, built.stderr).toBe(0);
        expect(built.output).toBe(`image=${repository}:${release}\nbuilt=true\n`);
        expect(built.smokeExtracted).toBe(true);
        const looked = [...history, workflowCommit].filter((entry) =>
          built.calls.includes(`inspect ${repository}:${entry}\n`),
        );
        // The release itself and the 12 before it.
        expect(looked, release).toHaveLength(13);
        expect(looked.at(-1)).toBe(release);
      }

      for (const env of [{ FAILING: "build" }, { STAGING_RECOVERY_ONLY: "true" }, { GITHUB_SHA: "f".repeat(40) }]) {
        const failed = run(older, env);
        expect(failed.status, JSON.stringify(env)).not.toBe(0);
        expect(failed.output).toBe("");
      }
    },
  );
});

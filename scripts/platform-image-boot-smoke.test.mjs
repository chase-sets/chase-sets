import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { classifyChanges } from "./change-scope.mjs";
import { smokePlatformImage } from "./platform-image-boot-smoke.mjs";

const image = "chase-sets-platform:test";
const loaded = '{"type":"observability.started"}';
const apiRefusal = "PLATFORM_CONTROL_DATABASE_URL or DATABASE_URL is required for platform control-plane coordination.";
const workerRefusal = "PLATFORM_CONTROL_DATABASE_URL or DATABASE_URL is required.";
const api = { exit: 1, output: `${loaded}\nError: ${apiRefusal}\n` };
const worker = { exit: 1, output: `${loaded}\nError: ${workerRefusal}\n` };

/** Smokes an image whose services end as given, in the order they start. */
function smoke(...results) {
  const calls = [];
  const logs = [];
  const run = (command, args) => {
    calls.push([command, ...args].join(" "));
    return results.shift();
  };
  let error;
  try {
    smokePlatformImage(image, { run, log: (line) => logs.push(line) });
  } catch (caught) {
    error = caught.message;
  }
  return { calls, logs, error };
}

describe("platform image boot smoke", () => {
  it("passes when each service loads and stops at its database refusal", () => {
    const start = (workspace) =>
      `docker run --rm -e NODE_ENV=production ${image} pnpm --filter ${workspace} run start:production`;
    expect(smoke(api, worker)).toEqual({
      calls: [start("@chase-sets/app-platform-api"), start("@chase-sets/app-platform-worker")],
      logs: ["platform-api", "platform-worker"].map(
        (name) => `Entry smoke passed for ${name}: it loaded and refused to start without a database.`,
      ),
      error: undefined,
    });
  });

  it.each([
    ["ends without an error", { ...api, exit: 0 }],
    ["runs into the time limit", { ...api, exit: "ETIMEDOUT" }],
    ["is stopped by a signal", { ...api, exit: "SIGTERM" }],
    ["never finishes loading", { ...api, output: `Error: ${apiRefusal}\n` }],
    ["stops for another reason", { ...api, output: `${loaded}\nError: Cannot find module 'sharp'\n` }],
  ])("fails with the service's output when it %s", (_name, result) => {
    const { calls, error } = smoke(result, worker);
    expect(error).toBe(`Entry smoke failed for platform-api (exit ${result.exit}).\n${result.output}`);
    expect(calls).toHaveLength(1);
  });

  it("fails when only the worker is broken", () => {
    expect(smoke(api, { exit: 1, output: "" }).error).toMatch(/^Entry smoke failed for platform-worker \(exit 1\)\./);
  });

  it("needs an image", () => {
    expect(() => smokePlatformImage(undefined)).toThrow("Usage: platform-image-boot-smoke.mjs <image>");
  });

  it("knows the refusals the services print", () => {
    const config = (service) => readFileSync(`deployables/${service}/src/config.ts`, "utf8");
    expect(config("platform-api")).toContain(`"${apiRefusal}"`);
    expect(config("platform-worker")).toContain(`"${workerRefusal}"`);
  });

  it("runs on a real image in the merge group of a change to it", () => {
    const changedFiles = ["scripts/platform-image-boot-smoke.mjs"];
    expect(classifyChanges({ changedFiles, workspaces: [] }).dockerImageRequired).toBe(true);
  });

  it("runs on the image the merge queue built, and before a release publishes its own", () => {
    const steps = (workflow, job) => parse(readFileSync(`.github/workflows/${workflow}.yml`, "utf8")).jobs[job].steps;
    const local = "chase-sets-platform:pr-validation";
    const released = "${{ steps.release_image.outputs.image }}";
    for (const [workflow, job, build, smokeName, push, smokeIf, buildRun, smokeRun, smokeEnv, pushImage] of [
      [
        "platform-pr",
        "docker-image",
        "Build runtime image",
        "Boot smoke runtime image",
        undefined,
        "github.event_name == 'merge_group'",
        `--tag ${local} `,
        `node ./scripts/platform-image-boot-smoke.mjs ${local}`,
        undefined,
        undefined,
      ],
      [
        "platform-production",
        "build-image",
        "Build release image",
        "Boot smoke release image",
        "Push release image",
        "steps.release_image.outputs.built == 'true'",
        // The release runs the copy that its build step takes from the workflow's commit.
        'git archive "$GITHUB_SHA" scripts/build-release-image.mjs scripts/platform-image-boot-smoke.mjs ',
        'cd "$RUNNER_TEMP/release-image"\nnode scripts/platform-image-boot-smoke.mjs "$SMOKE_IMAGE"\n',
        { SMOKE_IMAGE: released },
        { RELEASE_IMAGE: released },
      ],
    ]) {
      const names = steps(workflow, job).map(({ name }) => name);
      const order = [build, smokeName, ...(push ? [push] : [])].map((name) => names.indexOf(name));
      expect(order).not.toContain(-1);
      expect(order).toEqual([...order].sort((a, b) => a - b));
      const step = steps(workflow, job)[order[1]];
      expect(step.run).toBe(smokeRun);
      expect(step.env).toEqual(smokeEnv);
      expect(step["continue-on-error"]).toBeUndefined();
      // Only the condition that the job built an image may skip it.
      expect(step.if).toBe(smokeIf);
      expect(steps(workflow, job)[order[0]].run).toContain(buildRun);
      if (!push) continue;
      expect(steps(workflow, job)[order[2]].env).toMatchObject(pushImage);
      expect(steps(workflow, job)[order[2]].if).toContain(smokeIf);
    }
  });
});

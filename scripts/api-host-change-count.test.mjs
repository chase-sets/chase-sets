import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";

const workflow = parse(readFileSync(new URL("../.github/workflows/platform-production.yml", import.meta.url), "utf8"));
const step = workflow.jobs["deploy-staging"].steps.find(
  ({ name }) => name === "Say which API host answered the staging seller changes",
);
const bash =
  process.platform === "win32"
    ? resolve(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "../../../bin/bash.exe")
    : "bash";

describe("the count of the changes each API host answered", () => {
  let directory;
  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  /** Runs the step where the API's pods have `containers`. As kubectl does, a container that is not there fails. */
  function counted(containers) {
    directory = mkdtempSync(join(tmpdir(), "api-host-count-"));
    const native =
      'INFO HTTP request completed. type="http.request.completed" method=PUT route="/api/inventory/items/:id"';
    const typescript = '{"type":"http.request.completed","method":"POST","route":"/api/collections/saved-lists"}';
    const stub = [
      "kubectl() {",
      `  if [ "$1" = get ]; then echo '${containers.join(" ")}'; return; fi`,
      '  while [ "$1" != -c ]; do shift; done',
      `  case " ${containers.join(" ")} " in *" $2 "*) ;; *) echo "container $2 is not valid" >&2; return 1 ;; esac`,
      `  case "$2" in platform-api-native) echo '${native}' ;; *) echo '${typescript}' ;; esac`,
      "}",
    ];
    writeFileSync(join(directory, "step.sh"), [...stub, step.run].join("\n"));
    const result = spawnSync(bash, ["./step.sh"], {
      cwd: directory,
      encoding: "utf8",
      env: {
        ...process.env,
        CHASE_SETS_KUBERNETES_NAMESPACE: "synthetic",
        SMOKE_STARTED_AT: "2027-01-02T00:00:00Z",
        GITHUB_STEP_SUMMARY: "./summary.md",
      },
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const summary = readFileSync(join(directory, "summary.md"), "utf8");
    const count = (what) => {
      const line = summary.split("\n").find((line) => line.startsWith(`Changes of ${what} `));
      return /: (\d+) answered by the native host, (\d+) by/.exec(line).slice(1).map(Number);
    };
    return { stock: count("its stock"), lists: count("saved lists"), absent: summary.match(/^No API pod .*$/gm) };
  }

  it("counts both while both are there", () => {
    expect(counted(["platform-api", "platform-api-native"])).toEqual({ stock: [1, 0], lists: [0, 1], absent: null });
  });

  it.each([
    ["platform-api-native", "platform-api", { stock: [1, 0], lists: [0, 0] }],
    ["platform-api", "platform-api-native", { stock: [0, 0], lists: [0, 1] }],
  ])("counts %s alone and says that %s is not there", (there, gone, counts) => {
    const absent = [`No API pod has the container ${gone}, so it answered none of these.`];
    expect(counted([there, there])).toEqual({ ...counts, absent });
  });
});

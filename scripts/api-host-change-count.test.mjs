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
const byTypeScript = "- /api/marketplace/listing-evidence-policy/selectors";
const bash =
  process.platform === "win32"
    ? resolve(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "../../../bin/bash.exe")
    : "bash";

describe("the count of what each API host answered", () => {
  let directory;
  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  /** Runs the step where each API pod has the containers listed for it. As kubectl does, one it lacks fails. */
  function run(pods, gone = []) {
    directory = mkdtempSync(join(tmpdir(), "api-host-count-"));
    const native =
      'INFO HTTP request completed. type="http.request.completed" method=PUT route="/api/inventory/items/:id"';
    const calls = [
      native.replace("PUT", "POST").replace("/api/inventory/items/:id", "/mcp"),
      native.replace("PUT", "POST").replace("/api/inventory/items/:id", "/ucp/mcp"),
    ];
    const typescript = '{"type":"http.request.completed","method":"POST","route":"/api/collections/saved-lists"}';
    const read = (route) => native.replace("PUT", "GET").replace("/api/inventory/items/:id", route);
    const reads = {
      native: ["/api/marketplace/reviews/:id", "/api/marketplace/reviews/written", "/api/catalog/items"].map(read),
      typescript: ["/api/marketplace/listing-evidence-policy/selectors", "/api/auth/session"].map((route) =>
        typescript.replace("POST", "GET").replace("/api/collections/saved-lists", route),
      ),
    };
    const stub = [
      "kubectl() {",
      `  if [ "$1" = get ]; then echo '${pods.map((containers, index) => `pod-${index} ${containers.join(" ")}`).join("\n")}'; return; fi`,
      '  local pod="$4"; while [ "$1" != -c ]; do shift; done',
      '  case "$pod $2" in',
      ...gone.map((pod) => `    "${pod} "*) echo "pod $pod not found" >&2; return 1 ;;`),
      ...pods.flatMap((containers, index) => containers.map((container) => `    "pod-${index} ${container}") ;;`)),
      '    *) echo "container $2 is not valid for pod $pod" >&2; return 1 ;;',
      "  esac",
      `  case "$2" in platform-api-native) echo '${[native, ...calls, ...reads.native].join("\n")}' ;; *) echo '${[typescript, ...reads.typescript].join("\n")}' ;; esac`,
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
    return result;
  }

  function counted(pods) {
    const result = run(pods);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const summary = readFileSync(join(directory, "summary.md"), "utf8");
    const count = (what) => {
      const line = summary.split("\n").find((line) => line.startsWith(`Changes of ${what} `));
      return /: (\d+) answered by the native host, (\d+) by/.exec(line).slice(1).map(Number);
    };
    const [, routes, left] = /^Marketplace reads .*: (\d+) routes answered .*:\n\n((?:- .*\n)+)/m.exec(summary) ?? [];
    return {
      stock: count("its stock"),
      lists: count("saved lists"),
      reads: [Number(routes), left?.trimEnd()],
      calls: /^Agents' tool calls .*: (\d+) answered by the native host, (\d+) by/m.exec(summary).slice(1).map(Number),
      absent: summary.match(/^No API pod .*$/gm),
    };
  }

  it("counts both while both are there", () => {
    const both = ["platform-api", "platform-api-native"];
    expect(counted([both, both])).toEqual({
      stock: [2, 0],
      lists: [0, 2],
      reads: [2, byTypeScript],
      calls: [2, 0],
      absent: null,
    });
  });

  it("counts each pod by what it has while a release takes the TypeScript API away", () => {
    expect(counted([["platform-api", "platform-api-native"], ["platform-api-native"]])).toEqual({
      stock: [2, 0],
      lists: [0, 1],
      reads: [2, byTypeScript],
      calls: [2, 0],
      absent: null,
    });
  });

  it("counts nothing where a pod can't be read", () => {
    const result = run([["platform-api-native"], ["platform-api-native"]], ["pod-0"]);
    expect(result.status).not.toBe(0);
    expect(result.stdout).not.toContain("Changes of");
  });

  it.each([
    ["platform-api-native", "platform-api", { stock: [2, 0], lists: [0, 0], reads: [2, "- none"], calls: [2, 0] }],
    ["platform-api", "platform-api-native", { stock: [0, 0], lists: [0, 2], reads: [0, byTypeScript], calls: [0, 0] }],
  ])("counts %s alone and says that %s is not there", (there, gone, counts) => {
    const absent = [`No API pod has the container ${gone}, so it answered none of these.`];
    expect(counted([[there], [there]])).toEqual({ ...counts, absent });
  });
});

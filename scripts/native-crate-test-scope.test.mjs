import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  nativeCrateInputs,
  nativeCratesOfPart,
  nativeCrateTestsResultProblem,
  rustSourceInputs,
  selectNativeCrates,
  testOnlyCrateFile,
} from "./lib/native-crate-test-scope.mjs";
import { repoRoot } from "./lib/repo.mjs";

const scratch = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function write(root, file, contents) {
  const target = path.join(root, ...file.split("/"));
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, contents);
}

function crate(root, dir, name, { manifest = "", sources = {} } = {}) {
  write(
    root,
    dir + "/Cargo.toml",
    '[package]\nname = "' + name + '"\nversion = "0.1.0"\nedition = "2021"\n\n' + manifest,
  );
  write(root, dir + "/src/lib.rs", sources["src/lib.rs"] ?? "// " + name + "\n");
  for (const [file, text] of Object.entries(sources)) if (file !== "src/lib.rs") write(root, dir + "/" + file, text);
}

// A runner that pins its incumbent, a shared crate whose library and tests include different files,
// a crate nested inside another and an unrelated crate.
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "native-crate-test-scope-"));
  scratch.push(root);
  crate(root, "infrastructure/shared", "shared", {
    sources: {
      "src/lib.rs":
        'pub const WAKE: &str = include_str!("../../wake.json");\n#[cfg(test)]\n#[path = "lib_tests.rs"]\nmod tests;\n',
      "src/lib_tests.rs": 'const SOURCE: &str = include_str!("../../shared.ts");\n',
      "README.md": "shared\n",
    },
  });
  crate(root, "bounded-contexts/a/read-model/a-runner", "a-runner", {
    manifest:
      '[features]\nnative-postgres = []\n\n[dependencies]\nshared = { path = "../../../../infrastructure/shared" }\n',
    sources: {
      "src/tests.rs":
        'const PROJECTION: &str = include_str!("../../projection.ts");\nconst RAW: &[u8] = include_bytes!(r#"../../binds.json"#);\n',
    },
  });
  crate(root, "bounded-contexts/a/read-model/a-runner/corten", "a-corten", {
    sources: { "src/lib.rs": 'const VIEW: &str = include_str!("../../../view.ts");\n' },
  });
  crate(root, "bounded-contexts/policy", "policy", {
    sources: {
      "src/tests.rs":
        'macro_rules! contract {\n    ($name:literal) => {\n        include_str!(concat!(\n            "../../",\n            $name,\n            "/tests/contract.json"\n        ))\n    };\n}\n',
    },
  });
  crate(root, "infrastructure/unrelated", "unrelated");
  return root;
}

describe("native crate test scope", () => {
  it("reads literal, raw, concat and #[path] inputs, with a wildcard for a non-literal part", () => {
    expect(
      rustSourceInputs(
        [
          'include_str!("a.ts")',
          'include_bytes!(r#"b "x".json"#)',
          'include!(concat!("../", $name, "/c.json"))',
          'include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/d.ts"))',
          "include_str!(PATH)",
          '#[path = "e_tests.rs"]',
        ].join("\n"),
      ),
    ).toEqual(["a.ts", 'b "x".json', "../*/c.json", "*/d.ts", "*", "e_tests.rs"]);
  });

  it("classifies the files a dependent never compiles", () => {
    expect(
      [
        "tests/db.rs",
        "examples/parity.rs",
        "benches/b.rs",
        "src/tests.rs",
        "src/pass_tests.rs",
        "src/x_test.rs",
        "README.md",
      ].every(testOnlyCrateFile),
    ).toBe(true);
    expect(
      ["src/lib.rs", "src/tests/mod.rs", "Cargo.toml", "Cargo.lock", "fixtures/binds.json"].some(testOnlyCrateFile),
    ).toBe(false);
  });

  it("collects each crate's inputs and its dependencies' library inputs", async () => {
    const inputs = await nativeCrateInputs(fixture());
    const reads = inputs.map(({ crate, inputs, dependencies, dependencyInputs }) => {
      return { crate, inputs, dependencies, dependencyInputs };
    });
    expect(reads).toEqual([
      {
        crate: "bounded-contexts/a/read-model/a-runner",
        inputs: ["bounded-contexts/a/read-model/binds.json", "bounded-contexts/a/read-model/projection.ts"],
        dependencies: ["infrastructure/shared"],
        dependencyInputs: ["infrastructure/wake.json"],
      },
      {
        crate: "bounded-contexts/a/read-model/a-runner/corten",
        inputs: ["bounded-contexts/a/read-model/view.ts"],
        dependencies: [],
        dependencyInputs: [],
      },
      {
        crate: "bounded-contexts/policy",
        inputs: ["bounded-contexts/*/tests/contract.json"],
        dependencies: [],
        dependencyInputs: [],
      },
      {
        crate: "infrastructure/shared",
        inputs: ["infrastructure/shared.ts", "infrastructure/shared/src/lib_tests.rs", "infrastructure/wake.json"],
        dependencies: [],
        dependencyInputs: [],
      },
      { crate: "infrastructure/unrelated", inputs: [], dependencies: [], dependencyInputs: [] },
    ]);
  });

  it("selects the crates a change can affect", async () => {
    const inputs = await nativeCrateInputs(fixture());
    const select = (files) => selectNativeCrates(inputs, files);
    const runner = "bounded-contexts/a/read-model/a-runner";
    expect(select(["bounded-contexts/a/read-model/projection.ts"])).toEqual([runner]);
    expect(select([runner + "/src/tests.rs"])).toEqual([runner]);
    expect(select([runner + "/corten/src/lib.rs"])).toEqual([runner + "/corten"]);
    expect(select([runner + "/README.md"])).toEqual([]);
    expect(select(["bounded-contexts/payments/tests/contract.json"])).toEqual(["bounded-contexts/policy"]);
    // The shared crate's library reaches its dependent; its tests, their includes and its docs do not.
    expect(select(["infrastructure/shared/src/lib.rs"])).toEqual([runner, "infrastructure/shared"]);
    expect(select(["infrastructure/wake.json"])).toEqual([runner, "infrastructure/shared"]);
    expect(select(["infrastructure/shared/Cargo.toml"])).toEqual([runner, "infrastructure/shared"]);
    expect(select(["infrastructure/shared/src/lib_tests.rs"])).toEqual(["infrastructure/shared"]);
    expect(select(["infrastructure/shared.ts"])).toEqual(["infrastructure/shared"]);
    expect(select(["infrastructure/shared/README.md"])).toEqual([]);
    expect(select(["README.md", "bounded-contexts/a/read-model/other.ts"])).toEqual([]);
  });

  it("selects a native host, which builds on a crate that is tested elsewhere", async () => {
    const root = fixture();
    write(
      root,
      "deployables/pilot/Cargo.toml",
      '[workspace]\nresolver = "2"\nmembers = ["platform", "web"]\n\n[workspace.dependencies]\nserde = "1"\n',
    );
    crate(root, "deployables/pilot/platform", "pilot-platform", {
      manifest: "[dependencies]\nserde = { workspace = true }\n",
      sources: {
        "src/lib.rs": 'pub const TOKENS: &str = include_str!("../../tokens.json");\n',
        "src/tests.rs": 'const THEME: &str = include_str!("../../theme.json");\n',
      },
    });
    crate(root, "deployables/pilot/web", "pilot-web");
    crate(root, "deployables/other/native", "other-host");
    const host = "deployables/platform-api/native";
    crate(root, host, "api-host", {
      manifest:
        '[dependencies]\npilot-platform = { path = "../../pilot/platform" }\nshared = { path = "../../../infrastructure/shared" }\n',
      sources: { "src/incumbent_tests.rs": 'const APP: &str = include_str!("../../src/app.ts");\n' },
    });

    const inputs = await nativeCrateInputs(root);
    expect(inputs.map((entry) => entry.crate)).not.toContain("deployables/pilot/platform");
    expect(inputs.map((entry) => entry.crate)).not.toContain("deployables/other/native");
    expect(inputs.find((entry) => entry.crate === host)).toEqual({
      crate: host,
      locked: { name: "api-host", file: host + "/Cargo.lock" },
      workspaceManifest: host + "/Cargo.toml",
      inputs: ["deployables/platform-api/src/app.ts"],
      dependencies: ["deployables/pilot/platform", "infrastructure/shared"],
      dependencyInputs: ["deployables/pilot/Cargo.toml", "deployables/pilot/tokens.json", "infrastructure/wake.json"],
    });
    const select = (files) => selectNativeCrates(inputs, files);
    for (const file of [
      "deployables/platform-api/src/app.ts",
      host + "/src/lib.rs",
      host + "/Cargo.lock",
      "deployables/pilot/platform/src/lib.rs",
      "deployables/pilot/tokens.json",
      "deployables/pilot/Cargo.toml",
    ])
      expect(select([file])).toEqual([host]);
    for (const file of [
      "deployables/platform-api/src/other.ts",
      host + "/README.md",
      "deployables/pilot/platform/src/tests.rs",
      "deployables/pilot/theme.json",
      "deployables/pilot/web/src/lib.rs",
    ])
      expect(select([file])).toEqual([]);
    expect(select(["infrastructure/shared/src/lib.rs"])).toEqual([
      "bounded-contexts/a/read-model/a-runner",
      host,
      "infrastructure/shared",
    ]);
  });

  const locked = (packages) =>
    packages
      .map(([name, version, ...uses]) => {
        const dependencies = uses.length > 0 ? `dependencies = ${JSON.stringify(uses)}\n` : "";
        return `[[package]]\nname = "${name}"\nversion = "${version}"\n${dependencies}`;
      })
      .join("\n");

  it("selects a crate for its own lock file, and not for the one of a crate it builds on", async () => {
    const inputs = await nativeCrateInputs(fixture());
    const runner = "bounded-contexts/a/read-model/a-runner";
    const before = locked([
      ["a-runner", "0.1.0", "serde", "shared"],
      ["serde", "1.0.0"],
      ["shared", "0.1.0"],
    ]);
    const select = (crate, earlier, later) =>
      selectNativeCrates(inputs, [crate + "/Cargo.lock"], { before: () => earlier, after: () => later });
    expect(select(runner, before, before.replace("1.0.0", "1.0.1"))).toEqual([runner]);
    expect(select(runner, before, "# This file is automatically @generated by Cargo.\n" + before)).toEqual([]);
    // A new, deleted or unreadable lock file tells nothing about what moved.
    expect(select(runner, undefined, before)).toEqual([runner]);
    expect(select(runner, before, undefined)).toEqual([runner]);
    expect(select(runner, before, "<<<<<<< HEAD\n" + before)).toEqual([runner]);
    expect(selectNativeCrates(inputs, [runner + "/Cargo.lock"])).toEqual([runner]);
    // Nor does one that lacks the crate itself or a package that it names.
    const unrelated = (text) => select(runner, text, text + "\n" + locked([["new", "0.1.0"]]));
    expect(unrelated(before)).toEqual([]);
    expect(unrelated(before.replace('"a-runner"', '"renamed"'))).toEqual([runner]);
    expect(unrelated(before.replace('name = "serde"', 'name = "renamed"'))).toEqual([runner]);
    // Two sources of one version: cargo names the source where the package is used, without its commit.
    const sourced = (one, two) =>
      locked([["a-runner", "0.1.0", "d 1.0.0 (git+https://example.test/one?rev=1)"]]) +
      [
        ["one", one],
        ["two", two],
      ]
        .map(
          ([repository, commit]) =>
            `\n[[package]]\nname = "d"\nversion = "1.0.0"\nsource = "git+https://example.test/${repository}?rev=1#${commit}"\n`,
        )
        .join("");
    expect(select(runner, sourced("aaa", "bbb"), sourced("aaa", "ccc"))).toEqual([]);
    expect(select(runner, sourced("aaa", "bbb"), sourced("ccc", "bbb"))).toEqual([runner]);
    expect(select("infrastructure/shared", undefined, locked([["shared", "0.1.0"]]))).toEqual([
      "infrastructure/shared",
    ]);
  });

  it("selects the crates of a workspace whose locked dependencies moved", async () => {
    const root = fixture();
    const home = "bounded-contexts/shop";
    const manifest = (members) => `[workspace]\nresolver = "3"\nmembers = ${JSON.stringify(members)}\n`;
    write(root, home + "/Cargo.toml", manifest(["cart", "list"]));
    crate(root, home + "/cart", "cart", {
      manifest: '[dependencies]\nshared = { path = "../../../infrastructure/shared" }\n',
    });
    crate(root, home + "/list", "list");
    crate(root, "deployables/platform-api/native", "api-host", {
      manifest: '[dependencies]\ncart = { path = "../../../bounded-contexts/shop/cart" }\n',
    });
    const inputs = await nativeCrateInputs(root);
    const [cart, list] = [home + "/cart", home + "/list"];
    expect(inputs.map((entry) => entry.crate)).toEqual(expect.arrayContaining([cart, list]));
    expect(inputs.map((entry) => entry.crate)).not.toContain(home);

    const before = [
      ["cart", "0.1.0", "shared"],
      ["list", "0.1.0", "url 2.5.0"],
      ["shared", "0.1.0", "serde"],
      ["serde", "1.0.0"],
      ["url", "2.5.0"],
      ["url", "1.7.0"],
    ];
    const change = (name, ...entry) => before.map((each) => (each[0] === name ? entry : each));
    const select = (file, earlier, later) =>
      selectNativeCrates(inputs, [file], { before: () => earlier, after: () => later });
    const lock = (after) => select(home + "/Cargo.lock", locked(before), locked(after));
    // The hosts have lock files of their own, so none of this reaches them.
    expect(lock(change("serde", "serde", "1.0.1"))).toEqual([cart]);
    expect(lock(change("shared", "shared", "0.1.0", "serde", "url 1.7.0"))).toEqual([cart]);
    expect(lock(change("list", "list", "0.1.0", "url 1.7.0"))).toEqual([list]);
    expect(lock([...before, ["new", "0.1.0", "serde"]])).toEqual([]);
    // A second version of a package makes cargo write the longer form wherever it is used.
    const longer = change("shared", "shared", "0.1.0", "serde 1.0.0");
    expect(lock([...longer, ["new", "0.1.0", "serde 2.0.0"], ["serde", "2.0.0"]])).toEqual([]);
    expect(select(home + "/Cargo.lock", undefined, locked(before))).toEqual([cart, list]);

    const members = (after) => select(home + "/Cargo.toml", manifest(["cart", "list"]), after);
    expect(members(manifest(["cart", "list", "new"]))).toEqual([]);
    expect(members(manifest(["cart", "list"]) + "\n[profile.dev]\nopt-level = 1\n")).toEqual([cart, list]);
  });

  it("reads a workspace in the repository's root, and leaves out what it excludes", async () => {
    const root = fixture();
    const host = "deployables/platform-api/native";
    crate(root, host, "api-host", {
      manifest: '[dependencies]\nshared = { path = "../../../infrastructure/shared" }\n',
    });
    const all = (await nativeCrateInputs(root)).map((entry) => entry.crate);
    const crates = all.filter((each) => each !== host);
    write(root, "Cargo.toml", `[workspace]\nexclude = ["deployables"]\nmembers = ${JSON.stringify(crates)}\n`);
    const inputs = await nativeCrateInputs(root);
    expect(inputs.map((entry) => entry.crate)).toEqual(all);
    expect(inputs.filter((entry) => entry.locked.file === "Cargo.lock").map((entry) => entry.crate)).toEqual(crates);
    expect(selectNativeCrates(inputs, ["Cargo.lock"])).toEqual(crates);
  });

  it("runs one crate for a workflow change and every crate when the selection itself is in doubt", async () => {
    const inputs = await nativeCrateInputs(fixture());
    const all = inputs.map((entry) => entry.crate);
    expect(selectNativeCrates(inputs, [".github/workflows/platform-pr.yml"])).toEqual([all[0]]);
    expect(selectNativeCrates(inputs, [".github/workflows/platform-pr.yml", "infrastructure/shared.ts"])).toEqual([
      "infrastructure/shared",
    ]);
    expect(selectNativeCrates(inputs, ["scripts/lib/native-crate-test-scope.mjs"])).toEqual(all);
    for (const unknown of [undefined, [], [""], [7], "infrastructure/shared.ts"]) {
      expect(selectNativeCrates(inputs, unknown)).toEqual(all);
    }
  });

  it("refuses a crate whose include or path dependency leaves the repository", async () => {
    const root = fixture();
    write(root, "infrastructure/unrelated/src/lib.rs", 'const X: &str = include_str!("../../../../outside.ts");\n');
    await expect(nativeCrateInputs(root)).rejects.toThrow("resolves outside the repository");
  });

  it("selects the real incumbents' runners", async () => {
    const inputs = await nativeCrateInputs(repoRoot);
    const select = (files) => selectNativeCrates(inputs, files);
    const runner = "bounded-contexts/catalog/features/provider-scope-mapping/read-model/provider-scope-mapping-runner";
    expect(inputs.map((entry) => entry.crate)).toContain(runner);
    expect(select(["bounded-contexts/catalog/features/provider-scope-mapping/read-model/projection.ts"])).toEqual([
      runner,
    ]);
    const shared = "infrastructure/bounded-context-runtime/native-projection-runner";
    const dependents = inputs.filter((entry) => entry.dependencies.includes(shared)).map((entry) => entry.crate);
    expect(dependents).toContain(runner);
    expect(select([shared + "/src/lib.rs"])).toEqual([...dependents, shared].sort());
    expect(select([shared + "/src/pass_tests.rs"])).toEqual([shared]);
    expect(select(["bounded-contexts/discovery/tests/worker-graph.contract.json"])).toContain(
      "infrastructure/platform-policy/native-projection-runner",
    );
    const host = "deployables/platform-api/native";
    expect(dependents).toContain(host);
    for (const file of ["deployables/platform-api/src/app.ts", "infrastructure/observability/native/src/lib.rs"])
      expect(select([file])).toContain(host);
    // The worker's host compiles every runner it registers, so a change to one runs the host's tests too.
    const worker = "deployables/platform-worker/native";
    expect(dependents).toContain(worker);
    expect(select([worker + "/src/projections/tests.rs"])).toEqual([worker]);
    expect(select([runner + "/src/lib.rs"])).toEqual([runner, worker]);
  }, 60_000);

  it("runs the native hosts' tests here because their image build does not", async () => {
    const stages = readFileSync(path.join(repoRoot, "Dockerfile"), "utf8").replaceAll("\r\n", "\n").split("\nFROM ");
    const built = stages.filter(
      (stage) => stage.includes("cargo build --release") || stage.includes('cargo build "$@"'),
    );
    const hosts = built.map((stage) => /^WORKDIR \/src\/(\S+)$/m.exec(stage)?.[1]);
    expect(hosts).toEqual([
      "deployables/platform-worker/native",
      "bounded-contexts/catalog/features/source-observations/api/seeding/picture-maker",
      "deployables/platform-api/native",
    ]);
    for (const stage of stages) expect(stage).not.toContain("cargo test");
    const tested = (await nativeCrateInputs(repoRoot)).map((entry) => entry.crate);
    for (const host of hosts) expect(tested).toContain(host);
    const [first, second] = ["1/2", "2/2"].map((part) => nativeCratesOfPart(tested, part));
    expect([...first, ...second]).toEqual(tested);
    // Both hosts are slow and last in the list, so the second job has fewer crates.
    expect(second.length).toBeGreaterThan(0);
    expect(second.length).toBeLessThan(first.length * 2);
  }, 60_000);

  const crates = Array.from({ length: 101 }, (_, index) => "crates/c" + String(index).padStart(3, "0"));
  const { "native-crate-tests": testJob } = parseYaml(
    readFileSync(path.join(repoRoot, ".github/workflows/platform-pr.yml"), "utf8"),
  ).jobs;
  // The parts GitHub starts a job for, read from the matrix expression.
  const partsOf = (selected) => {
    const [, index, many, few] = testJob.strategy.matrix.part.match(
      /^\$\{\{ fromJSON\(fromJSON\(needs\['change-scope'\]\.outputs\.native_crates_json\)\[(\d+)\] && '(\[.*?\])' \|\| '(\[.*?\])'\) \}\}$/,
    );
    return JSON.parse(selected[index] ? many : few);
  };
  // Runs the job's own step with a cargo that names the crate it was asked to test and fails for the given ones.
  const runPart = (selected, part, failing = [], node = "") => {
    const bash =
      process.platform === "win32"
        ? path.resolve(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "../../../bin/bash.exe")
        : "bash";
    const { run } = testJob.steps.find((step) => step.name === "Test the selected native crates");
    const cargo = 'cargo() { echo "tested $3"; case " $FAILING " in *" $3 "*) return 101 ;; esac; }\n';
    const { status, stdout, stderr } = spawnSync(bash, ["-c", cargo + node + run], {
      cwd: repoRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        RUNNER_TEMP: "unused",
        NATIVE_CRATES_JSON: JSON.stringify(selected),
        NATIVE_CRATE_PART: part,
        FAILING: failing.map((crate) => crate + "/Cargo.toml").join(" "),
      },
    });
    return { status, stderr, tested: [...stdout.matchAll(/^tested (.*)\/Cargo\.toml$/gm)].map(([, crate]) => crate) };
  };

  it.each([
    [1, ["1/1"]],
    [100, ["1/1"]],
    [101, ["1/2", "2/2"]],
  ])("tests each of %i selected crates in exactly one job", (count, parts) => {
    const selected = crates.slice(0, count);
    expect(partsOf(selected)).toEqual(parts);
    const runs = parts.map((part) => runPart(selected, part));
    expect(runs.map(({ status }) => status)).toEqual(parts.map(() => 0));
    expect(runs.flatMap(({ tested }) => tested)).toEqual(selected);
    for (const { tested } of runs) expect(tested.length).toBeGreaterThanOrEqual(Math.floor(count / parts.length));
  });

  it("fails the job that holds a failing crate, after testing the rest, and a job without a known part", () => {
    const [first, second] = ["1/2", "2/2"].map((part) => runPart(crates, part, [crates[0], crates[2]]));
    expect(first.status).toBe(1);
    expect(first.stderr).toBe(
      "Native crate tests failed in " + crates[0] + "\nNative crate tests failed in " + crates[2] + "\n",
    );
    expect([...first.tested, ...second.tested]).toEqual(crates);
    expect(second.status).toBe(0);
    for (const unknown of ["", "3/2"]) expect(runPart(crates, unknown)).toMatchObject({ status: 1, tested: [] });
  });

  it("fails the job when the list of crates breaks off", () => {
    const node = "node() { echo " + crates[0] + "; return 1; }\n";
    expect(runPart(crates, "1/2", [], node)).toMatchObject({ status: 1, tested: [] });
  });

  it("lets PR Required skip Native Crate Tests only for an empty selection", () => {
    expect(nativeCrateTestsResultProblem('["a"]', "success")).toBeUndefined();
    expect(nativeCrateTestsResultProblem("[]", "skipped")).toBeUndefined();
    expect(nativeCrateTestsResultProblem("[]", "success")).toBeUndefined();
    expect(nativeCrateTestsResultProblem('["a"]', "skipped")).toMatch("required for 1 crate(s)");
    expect(nativeCrateTestsResultProblem('["a"]', "failure")).toMatch("required for 1 crate(s)");
    expect(nativeCrateTestsResultProblem('["a"]', "cancelled")).toMatch("required for 1 crate(s)");
    expect(nativeCrateTestsResultProblem("[]", "failure")).toMatch("not required");
    for (const unknown of ["", "nope", "{}", '[""]', "[1]", undefined]) {
      expect(nativeCrateTestsResultProblem(unknown, "skipped")).toMatch("unknown or missing");
    }
  });

  it("wires the selection, the job and PR Required's check together", () => {
    const workflow = parseYaml(readFileSync(path.join(repoRoot, ".github/workflows/platform-pr.yml"), "utf8"));
    const scope = workflow.jobs["change-scope"];
    expect(scope.outputs.native_crates_json).toBe("${{ steps.native-crates.outputs.crates_json }}");
    const select = scope.steps.find((step) => step.id === "native-crates");
    expect(select.env).toEqual({
      CHANGED_FILES_JSON: "${{ steps.scope.outputs.changed_files_json }}",
      CHANGED_FILES_BASE: "${{ github.event.merge_group.base_sha || 'HEAD^1' }}",
    });
    expect(select.run).toContain("node ./scripts/lib/native-crate-test-scope.mjs select");
    const job = workflow.jobs["native-crate-tests"];
    expect(job.name).toBe("Native Crate Tests (${{ matrix.part }})");
    // A failure in one half must not cancel the other, whose failures would stay unseen.
    expect(job.strategy["fail-fast"]).toBe(false);
    expect(job.needs).toBe("change-scope");
    expect(job.if).toBe(
      "needs['change-scope'].result == 'success' && !cancelled() && needs['change-scope'].outputs.native_crates_json != '[]'",
    );
    expect(job.steps[0].with.ref).toBe("${{ github.sha }}");
    const test = job.steps.find((step) => step.name === "Test the selected native crates");
    expect(test.env.NATIVE_CRATES_JSON).toBe("${{ needs['change-scope'].outputs.native_crates_json }}");
    expect(test.env.NATIVE_CRATE_PART).toBe("${{ matrix.part }}");
    expect(test.env.CARGO_HTTP_TIMEOUT).toBe("30");
    expect(test.env.CARGO_NET_RETRY).toBe("2");
    expect(test.run).toContain(
      'cargo test "${locked[@]}" --manifest-path "$crate/Cargo.toml" --target-dir "$target" --all-targets --all-features',
    );
    expect(test.run).toContain("locked=(--locked)");
    const required = workflow.jobs["pr-required"];
    expect(required.needs).toContain("native-crate-tests");
    expect(required.steps.filter((step) => step.name === "Verify native crate tests")).toEqual([
      {
        name: "Verify native crate tests",
        env: {
          NATIVE_CRATES_JSON: "${{ needs['change-scope'].outputs.native_crates_json }}",
          NATIVE_CRATE_TESTS_RESULT: "${{ needs['native-crate-tests'].result }}",
        },
        run: "node ./scripts/lib/native-crate-test-scope.mjs require-result",
      },
    ]);
  });
});

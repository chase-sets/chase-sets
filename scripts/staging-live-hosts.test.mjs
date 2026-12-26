import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { CORTEN_HEALTH_URLS, checkStagingLiveHosts } from "./staging-live-hosts.mjs";

const outputs = {
  landing_domain: "www.example.test",
  admin_domain: "admin.example.test",
  marketplace_domains: ["marketplace.example.test", "second.example.test"],
  staging_root_marketplace_domains: ["root.example.test"],
  catalog_asset_public_base_url: "https://assets.example.test",
};
const socialLogin = {
  TF_VAR_google_social_login_client_id: "synthetic",
  TF_VAR_google_social_login_client_secret: "synthetic",
  TF_VAR_facebook_social_login_client_id: "synthetic",
  TF_VAR_facebook_social_login_client_secret: "synthetic",
};

async function check(
  mode,
  { env = { INHERITED: "yes" }, values = outputs, exits = {}, cdn = [403], root = "/release" } = {},
) {
  const started = [];
  const requests = [];
  const sleeps = [];
  const lines = [];
  let error = null;
  await checkStagingLiveHosts(mode, env, {
    root,
    run: (command, args, { cwd, env: commandEnv, capture }) => {
      expect(cwd).toBe(root);
      if (command === "terraform") {
        expect(args.slice(0, -1)).toEqual(["-chdir=infrastructure/digitalocean/platform", "output", "-json"]);
        expect(capture).toBe(true);
        return { exit: exits.terraform ?? 0, stdout: JSON.stringify(values[args.at(-1)]) };
      }
      started.push({ command: [command, ...args], env: commandEnv });
      return { exit: exits[command] ?? 0 };
    },
    fetchImpl: async (url, { method, signal }) => {
      expect(signal).toBeInstanceOf(AbortSignal);
      requests.push([method, url]);
      const status = cdn[Math.min(requests.length, cdn.length) - 1];
      if (status === "error") throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } });
      if (status === "timeout") throw new DOMException("synthetic", "TimeoutError");
      return { status };
    },
    sleep: async (ms) => sleeps.push(ms),
    log: (line) => lines.push(line),
  }).catch((caught) => (error = caught.message));
  return { error, started, requests, sleeps, lines };
}

describe("staging live hosts", () => {
  it("waits for every host the staging ingress serves, and stops early on a missing route", async () => {
    const result = await check("wait");

    expect(result.error).toBeNull();
    expect(result.started.map(({ command }) => command)).toEqual([
      [
        ...["node", "./scripts/platform-ingress-wait.mjs", "--attempts", "60", "--delay-ms", "30000"],
        ...["--topology-streak", "4", "--warmup-grace-ms", "60000"],
        ...[
          "https://www.example.test/health/ready",
          "https://admin.example.test/health/ready",
          "https://admin-corten.staging.chasesets.com/health/ready",
          "https://marketplace-corten.staging.chasesets.com/health/ready",
          "https://public-corten.staging.chasesets.com/health/ready",
          "https://marketplace.example.test/health/ready",
          "https://second.example.test/health/ready",
          "https://root.example.test/health/ready",
        ].flatMap((url) => ["--url", url]),
      ],
    ]);
    expect(result.requests).toEqual([]);
  });

  it("smokes the Corten apps, then the platform, then the protected CDN root", async () => {
    const result = await check("smoke");

    expect(result.error).toBeNull();
    expect(result.started.map(({ command }) => command)).toEqual([
      [
        ...["node", "./scripts/platform-ingress-wait.mjs", "--attempts", "1", "--expect-status", "200"],
        ...CORTEN_HEALTH_URLS.flatMap((url) => ["--url", url]),
      ],
      [
        ...["pnpm", "run", "smoke:platform", "--"],
        ...["https://www.example.test", "https://admin.example.test", "https://marketplace.example.test"],
      ],
    ]);
    expect(result.started[1].env).toEqual({
      INHERITED: "yes",
      MARKETPLACE_ROOT_WEB_URL: "https://root.example.test",
      SMOKE_REQUIRE_SOCIAL_LOGIN: "false",
    });
    expect(result.requests).toEqual([["HEAD", "https://assets.example.test/"]]);
  });

  it("requires social login only when all four staging secrets are set", async () => {
    const required = async (env) => (await check("smoke", { env })).started[1].env.SMOKE_REQUIRE_SOCIAL_LOGIN;

    expect(await required(socialLogin)).toBe("true");
    for (const name of Object.keys(socialLogin)) {
      expect(await required({ ...socialLogin, [name]: "" }), name).toBe("false");
    }
  });

  it.each([
    ["wait", "node", "Staging ingress readiness failed (exit 1).", 1],
    ["smoke", "node", "Staging ingress readiness failed (exit 1).", 1],
    ["smoke", "pnpm", "Staging platform smoke failed (exit 1).", 2],
  ])("stops %s when %s fails", async (mode, command, message, startedCount) => {
    const result = await check(mode, { exits: { [command]: 1 } });

    expect(result.error).toBe(message);
    expect(result.started).toHaveLength(startedCount);
    expect(result.requests).toEqual([]);
  });

  it("stops when a command cannot start or is killed", async () => {
    expect((await check("smoke", { exits: { pnpm: "ENOENT" } })).error).toContain("(exit ENOENT)");
    expect((await check("wait", { exits: { node: "SIGKILL" } })).error).toContain("(exit SIGKILL)");
    expect((await check("wait", { exits: { terraform: 1 } })).error).toBe(
      "Could not read the Terraform output landing_domain (exit 1).",
    );
  });

  it.each([
    ["landing_domain", ""],
    ["admin_domain", ""],
    ["marketplace_domains", []],
    ["staging_root_marketplace_domains", []],
  ])("checks nothing without %s", async (name, empty) => {
    for (const mode of ["wait", "smoke"]) {
      const result = await check(mode, { values: { ...outputs, [name]: empty } });
      expect(result.error).toBe("Required staging domains were not present in Terraform outputs.");
      expect(result.started).toEqual([]);
    }
  });

  it("smokes nothing without the catalog asset address", async () => {
    const result = await check("smoke", { values: { ...outputs, catalog_asset_public_base_url: "" } });

    expect(result.error).toBe("The catalog asset address was not present in Terraform outputs.");
    expect(result.started).toEqual([]);
  });

  it("retries the CDN root until it refuses the request", async () => {
    const result = await check("smoke", { cdn: ["error", "timeout", 200, 403] });

    expect(result.error).toBeNull();
    expect(result.sleeps).toEqual([10_000, 10_000, 10_000]);
    expect(result.lines).toEqual([
      "Catalog asset CDN root status none (ENOTFOUND) on attempt 1.",
      "Catalog asset CDN root status none (TimeoutError) on attempt 2.",
      "Catalog asset CDN root status 200 on attempt 3.",
      "Catalog asset CDN root status 403 on attempt 4.",
    ]);
  });

  it.each([
    [200, "200"],
    ["error", "none (ENOTFOUND)"],
  ])("stops the release when the CDN root keeps answering %s", async (status, shown) => {
    const result = await check("smoke", { cdn: [status] });

    expect(result.error).toBe(`Catalog asset CDN root must stay protected; expected 403, got ${shown}.`);
    expect(result.requests).toHaveLength(12);
    expect(result.sleeps).toHaveLength(11);
  });

  it.each([
    [undefined, "/release"],
    ["other", "/release"],
    ["wait", ""],
  ])("refuses mode %s with workspace '%s'", async (mode, root) => {
    const result = await check(mode, { root });

    expect(result.error).toContain("Usage:");
    expect(result.started).toEqual([]);
  });
});

describe("Deploy Staging's live host steps", () => {
  const { steps } = parse(readFileSync(resolve(".github/workflows/platform-production.yml"), "utf8")).jobs[
    "deploy-staging"
  ];
  const step = (name) => steps.find((candidate) => candidate.name === name);

  // The stand-in commands are shell scripts, which Windows cannot start by these names.
  it.skipIf(process.platform === "win32")(
    "takes the script from the workflow's commit and stops on a failure of the deployed release's tools",
    () => {
      const root = mkdtempSync(join(tmpdir(), "staging-live-hosts-"));
      try {
        // The release checkout does not hold the script, as in a recovery to an older release.
        const release = join(root, "release");
        const bin = join(root, "bin");
        const calls = join(root, "calls");
        for (const folder of [release, bin]) mkdirSync(folder);
        const stub = (name, body) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
        stub("git", '[ "$1 $2" = "archive $GITHUB_SHA" ] || exit 9; shift 2; exec tar -c -C "$STUB_COMMIT" "$@"');
        stub("terraform", `case "$4" in *_domains) echo '["d.example.test"]' ;; *) echo '"d.example.test"' ;; esac`);
        stub("pnpm", 'echo "$PWD pnpm $*" >> "$STUB_CALLS"; exit 1');
        // Only the workflow's own script runs on the real Node; the release's tool is recorded.
        stub(
          "node",
          'case "$1" in scripts/staging-live-hosts.mjs) exec "$STUB_NODE" "$@" ;; esac; echo "$PWD node $1" >> "$STUB_CALLS"',
        );
        const env = {
          PATH: `${bin}:${process.env.PATH}`,
          GITHUB_SHA: "a".repeat(40),
          GITHUB_WORKSPACE: release,
          RUNNER_TEMP: root,
          STUB_COMMIT: resolve("."),
          STUB_CALLS: calls,
          STUB_NODE: process.execPath,
        };
        const runStep = (name) =>
          spawnSync("bash", ["-e", "-c", step(name).run], { cwd: release, env, encoding: "utf8" });

        const wait = runStep("Wait for staging ingress URLs");
        expect(wait.status, wait.stderr).toBe(0);
        const smoke = runStep("Smoke check");
        expect(smoke.status, smoke.stderr).toBe(1);
        expect(smoke.stderr).toContain("Staging platform smoke failed (exit 1).");
        expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual([
          `${release} node ./scripts/platform-ingress-wait.mjs`,
          `${release} node ./scripts/platform-ingress-wait.mjs`,
          `${release} pnpm run smoke:platform --${" https://d.example.test".repeat(3)}`,
        ]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("waits before it smokes, on every deploy, and ignores neither result", () => {
    const names = steps.map(({ name }) => name);
    expect(names.indexOf("Wait for staging ingress URLs")).toBeLessThan(names.indexOf("Smoke check"));
    for (const name of ["Wait for staging ingress URLs", "Smoke check"]) {
      expect(step(name).if, name).toBe("env.SHOULD_DEPLOY != 'false'");
      expect(step(name), name).not.toHaveProperty("continue-on-error");
    }
  });
});

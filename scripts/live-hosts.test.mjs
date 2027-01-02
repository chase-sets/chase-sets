import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { CORTEN_HEALTH_URLS, checkLiveHosts } from "./live-hosts.mjs";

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
  {
    environment = "staging",
    env = { INHERITED: "yes" },
    values = outputs,
    exits = {},
    cdn = [403],
    root = "/release",
  } = {},
) {
  const started = [];
  const requests = [];
  const sleeps = [];
  const lines = [];
  let error = null;
  await checkLiveHosts(environment, mode, env, {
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
    ["staging", undefined, "/release"],
    ["staging", "other", "/release"],
    ["staging", "wait", ""],
    ["production", "wait", "/release"],
    ["preview", "smoke", "/release"],
  ])("refuses %s %s with workspace '%s'", async (environment, mode, root) => {
    const result = await check(mode, { environment, root });

    expect(result.error).toContain("Usage:");
    expect(result.started).toEqual([]);
  });
});

describe("production live hosts", () => {
  // Production has no staging root, so the script must not ask Terraform for it.
  const { staging_root_marketplace_domains: _, ...values } = outputs;
  const smoke = (options = {}) => check("smoke", { environment: "production", values, ...options });

  it("smokes the platform with its marketplace signed in, then the protected CDN root", async () => {
    const result = await smoke({ cdn: [200, 403] });

    expect(result.error).toBeNull();
    expect(result.started).toEqual([
      {
        command: [
          ...["pnpm", "run", "smoke:platform", "--"],
          ...["https://www.example.test", "https://admin.example.test", "https://marketplace.example.test"],
        ],
        env: {
          INHERITED: "yes",
          SMOKE_REQUIRE_NATIVE_MCP: "false",
          SMOKE_REQUIRE_FULFILLMENT_POSTAGE: "false",
          SMOKE_ADMIN_TOPOLOGY: "public-marketplace",
          SMOKE_REQUIRE_MARKETPLACE: "true",
          SMOKE_REQUIRE_MARKETPLACE_SIGNED_IN: "true",
        },
      },
    ]);
    expect(result.requests).toEqual(Array(2).fill(["HEAD", "https://assets.example.test/"]));
  });

  it("smokes only the landing and admin hosts when production serves no marketplace", async () => {
    const result = await smoke({ values: { ...values, marketplace_domains: [] } });

    expect(result.error).toBeNull();
    expect(result.started[0].command.slice(4)).toEqual(["https://www.example.test", "https://admin.example.test"]);
    expect(result.started[0].env).toEqual({
      INHERITED: "yes",
      SMOKE_REQUIRE_NATIVE_MCP: "false",
      SMOKE_REQUIRE_FULFILLMENT_POSTAGE: "false",
      SMOKE_ADMIN_TOPOLOGY: "production-platform-disabled",
    });
  });

  it.each([
    ["", "", "false", "false"],
    ["landing", "false", "false", "false"],
    ["proof", "true", "true", "true"],
    ["public", "false", "true", "false"],
  ])("with runtime profile '%s' and postage approval '%s'", async (profile, approved, nativeMcp, postage) => {
    const env = {
      TF_VAR_production_runtime_profile: profile,
      TF_VAR_production_fulfillment_postage_approved: approved,
    };
    expect((await smoke({ env })).started[0].env).toMatchObject({
      SMOKE_REQUIRE_NATIVE_MCP: nativeMcp,
      SMOKE_REQUIRE_FULFILLMENT_POSTAGE: postage,
    });
  });

  it("stops when the platform smoke fails or the CDN root is open", async () => {
    const failed = await smoke({ exits: { pnpm: 1 } });
    expect(failed.error).toBe("Production platform smoke failed (exit 1).");
    expect(failed.requests).toEqual([]);
    expect((await smoke({ cdn: [200] })).error).toBe(
      "Catalog asset CDN root must stay protected; expected 403, got 200.",
    );
  });

  it.each([
    ["landing_domain", "Required production domains were not present in Terraform outputs."],
    ["admin_domain", "Required production domains were not present in Terraform outputs."],
    ["catalog_asset_public_base_url", "The catalog asset address was not present in Terraform outputs."],
  ])("smokes nothing without %s", async (name, message) => {
    const result = await smoke({ values: { ...values, [name]: "" } });

    expect(result.error).toBe(message);
    expect(result.started).toEqual([]);
  });
});

describe("Platform Deploy's live host steps", () => {
  const { jobs } = parse(readFileSync(resolve(".github/workflows/platform-production.yml"), "utf8"));
  const { steps } = jobs["deploy-staging"];
  const step = (name, job = "deploy-staging") => jobs[job].steps.find((candidate) => candidate.name === name);

  // The stand-in commands are shell scripts, which Windows cannot start by these names.
  it.skipIf(process.platform === "win32")(
    "takes the script from the workflow's commit and stops on a failure of the deployed release's tools",
    () => {
      const root = mkdtempSync(join(tmpdir(), "live-hosts-"));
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
          'case "$1" in scripts/live-hosts.mjs) exec "$STUB_NODE" "$@" ;; esac; echo "$PWD node $1" >> "$STUB_CALLS"',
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
        const runStep = (name, job) =>
          spawnSync("bash", ["-e", "-c", step(name, job).run], { cwd: release, env, encoding: "utf8" });

        const wait = runStep("Wait for staging ingress URLs");
        expect(wait.status, wait.stderr).toBe(0);
        const smoke = runStep("Smoke check");
        expect(smoke.status, smoke.stderr).toBe(1);
        expect(smoke.stderr).toContain("Staging platform smoke failed (exit 1).");
        // Deploy Production runs on its own runner, so its step extracts the script itself.
        rmSync(join(root, "live-hosts"), { recursive: true });
        const production = runStep("Smoke check", "deploy-production");
        expect(production.status, production.stderr).toBe(1);
        expect(production.stderr).toContain("Production platform smoke failed (exit 1).");
        expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual([
          `${release} node ./scripts/platform-ingress-wait.mjs`,
          `${release} node ./scripts/platform-ingress-wait.mjs`,
          ...Array(2).fill(`${release} pnpm run smoke:platform --${" https://d.example.test".repeat(3)}`),
        ]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")("waits for every production domain and names the one that fails", () => {
    const { run } = step("Wait for production domains", "deploy-production");
    const wait = (failing) =>
      spawnSync(
        "bash",
        [
          "-e",
          "-c",
          `terraform() {
            case "$3" in
              public_domains) echo '["example.test","www.example.test"]' ;;
              marketplace_domains) echo '["marketplace.example.test"]' ;;
              *) echo admin.example.test ;;
            esac
          }
          curl() { echo "curl $*" >&2; [ "\${*: -1}" != "$FAILING" ]; }
          ${run}`,
        ],
        { env: { PATH: process.env.PATH, FAILING: failing }, encoding: "utf8" },
      );
    const urls = ["example.test", "www.example.test", "marketplace.example.test", "admin.example.test"].map(
      (domain) => `https://${domain}`,
    );

    const ready = wait("");
    expect(ready.status, ready.stderr).toBe(0);
    const calls = ready.stderr.trim().split("\n");
    expect(calls.map((call) => call.split(" ").at(-1))).toEqual(urls);
    for (const call of calls) {
      const option = (name) => Number(new RegExp(`--${name} (\\d+)`).exec(call)?.[1]);
      expect(option("retry") * option("retry-delay")).toBe(3600);
      expect(option("retry-max-time")).toBe(3600);
      expect(call).toContain("--fail ");
      expect(call).not.toMatch(/--insecure| -k /);
    }

    const failed = wait(urls[2]);
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain(`${urls[2]} did not answer without an error`);
    expect(failed.stdout.trim().split("\n").at(-1)).toBe(`Waiting for ${urls[2]}.`);
  });

  it("waits before it smokes, on every deploy, and ignores neither result", () => {
    const names = steps.map(({ name }) => name);
    expect(names.indexOf("Wait for staging ingress URLs")).toBeLessThan(names.indexOf("Smoke check"));
    // Only a staging deploy can be turned off, when its release has left main.
    for (const [checked, condition] of [
      [step("Wait for staging ingress URLs"), "env.SHOULD_DEPLOY != 'false'"],
      [step("Smoke check"), "env.SHOULD_DEPLOY != 'false'"],
      [step("Smoke check", "deploy-production"), undefined],
    ]) {
      expect(checked.if, checked.name).toBe(condition);
      expect(checked, checked.name).not.toHaveProperty("continue-on-error");
    }
  });
});

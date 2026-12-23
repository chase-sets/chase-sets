import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { browserE2eLifecyclePathEnv } from "./browser-e2e-evidence.mjs";
import { buildSandboxEnv, resolveWorktreeSandbox } from "./lib/sandbox.mjs";
import {
  acquireDevSystemHeavySlot,
  applyCurrentPlatformBootstrapSelectors,
  applyDevTargetEnvOverrides,
  browserE2eDirectCiCommands,
  browserE2ePlatformAdminEnv,
  browserE2ePlatformWorkerCiCommand,
  browserE2ePlatformWorkerEnv,
  browserE2eProductionIngressEnv,
  browserE2eRateLimitEnv,
  browserE2eReadConsistencyEnv,
  buildPlatformBootstrapEnvironment,
  buildPlatformChildEnvironment,
  buildRepresentativeSnapshotCommandEnvironment,
  createBrowserE2eProductionIngressDefinitions,
  createMarketplaceDevProcessDefinition,
  browserE2eCortenAdminTarget,
  browserE2eCortenMarketplaceTarget,
  browserE2eCortenPublicTarget,
  resolveBrowserE2ePlatformAdminEnv,
  cortenAdminBinaryPath,
  cortenPublicBinaryPath,
  cortenMarketplaceBinaryPath,
  devDiscoveryHostWorkerEnv,
  discoveryHostBinaryPath,
  isBrowserE2eTarget,
  readSandboxPostgresCa,
  resolveBrowserE2eSystemTarget,
  resolveDevDiscoveryHost,
} from "./dev-system-config.mjs";

const temporaryDirectories = [];

const marketplaceSandbox = {
  urls: { platformApi: "http://localhost:6412", marketplaceWeb: "http://localhost:6403" },
  ports: { marketplaceWeb: 6403 },
};

function expectMarketplaceCliBinding(source) {
  expect(source).toContain("createMarketplaceDevProcessDefinition,");
  expect(source).toContain("createMarketplaceDevProcessDefinition(sandbox, sandboxEnv),");
  expect(source).toContain('[browserE2eCortenMarketplaceTarget]: ["platform-api", "platform-worker", "marketplace"]');
  expect(source).toContain('[browserE2eCortenAdminTarget]: ["platform-api", "platform-worker", "admin-web"]');
  expect(source).toContain('all: ["platform-api", "platform-worker"]');
  expect(source).toContain("applyDevTargetEnvOverrides(targetName, resolveProcessesForTarget(targetName))");
  expect(source).toContain("env: buildPlatformChildEnvironment(process.env, definition.env)");
}

function expectMarketplaceOrigin(environment) {
  expect(environment.CHASE_SETS_INTERNAL_API_ORIGIN).toBe(marketplaceSandbox.urls.platformApi);
}

describe("marketplace dev sandbox origin", () => {
  it("binds the shared definition into the CLI process table and only the Corten marketplace target", () => {
    const source = readFileSync(new URL("./dev-system.mjs", import.meta.url), "utf8");
    expectMarketplaceCliBinding(source);
    expect(() =>
      expectMarketplaceCliBinding(source.replace("createMarketplaceDevProcessDefinition(sandbox, sandboxEnv),", "")),
    ).toThrow();
  });

  it.each([[false], [true]])(
    "resolves the sandbox API origin in the sanitized base definition, which names no workspace (ci %s)",
    (ci) => {
      const definition = createMarketplaceDevProcessDefinition(marketplaceSandbox, {
        CHASE_SETS_SANDBOX_ID: "synthetic-marketplace-test",
        CHASE_SETS_INTERNAL_API_ORIGIN: "https://synthetic-inherited-api.invalid",
      });
      const [resolved] = applyDevTargetEnvOverrides(browserE2eCortenAdminTarget, [definition], { ci });
      expect(resolved).toBe(definition);
      expect(resolved).not.toHaveProperty("workspace");
      const environment = buildPlatformChildEnvironment(
        {
          PATH: "C:\\tools",
          CHASE_SETS_INTERNAL_API_ORIGIN: "https://synthetic-ambient-api.invalid",
          PGHOSTADDR: "203.0.113.42",
          SEED_PACKS_SPACES_SECRET_KEY: "synthetic-secret",
        },
        resolved.env,
      );
      expectMarketplaceOrigin(environment);
      expect(resolved).toMatchObject({
        name: "marketplace",
        port: marketplaceSandbox.ports.marketplaceWeb,
        env: {
          CHASE_SETS_SANDBOX_ID: "synthetic-marketplace-test",
          PLATFORM_API_URL: marketplaceSandbox.urls.platformApi,
          VITE_PLATFORM_API_URL: marketplaceSandbox.urls.platformApi,
          PORT: String(marketplaceSandbox.ports.marketplaceWeb),
        },
      });
      expect(environment).toMatchObject(resolved.env);
      expect(environment).not.toHaveProperty("PGHOSTADDR");
      expect(environment).not.toHaveProperty("SEED_PACKS_SPACES_SECRET_KEY");
      const missing = { ...environment };
      delete missing.CHASE_SETS_INTERNAL_API_ORIGIN;
      expect(() => expectMarketplaceOrigin(missing)).toThrow();
      for (const origin of [marketplaceSandbox.urls.marketplaceWeb, "https://synthetic-wrong-origin.invalid"]) {
        expect(() => expectMarketplaceOrigin({ ...environment, CHASE_SETS_INTERNAL_API_ORIGIN: origin })).toThrow();
      }
    },
  );
});

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

function createFreshAttemptDirectory() {
  const directory = mkdtempSync(path.join(tmpdir(), "chase-sets-browser-e2e-attempt-"));
  temporaryDirectories.push(directory);
  return directory;
}

describe("dev system target env overrides", () => {
  it("configures only the browser e2e platform api with test-safe runtime overrides", () => {
    const processes = [
      { name: "platform-api", env: { PORT: "6182" } },
      {
        name: "platform-worker",
        env: {
          PORT: "6183",
          DATABASE_URL_IDENTITY: "postgres://identity",
        },
      },
      { name: "marketplace", env: { PORT: "6173" } },
    ];

    expect(applyDevTargetEnvOverrides("public-web", processes, { ci: true })).toBe(processes);

    const browserE2eProcesses = applyDevTargetEnvOverrides(browserE2eCortenAdminTarget, processes, { ci: true });
    expect(browserE2eProcesses).not.toBe(processes);
    expect(browserE2eProcesses[0]).toMatchObject({
      name: "platform-api",
      env: {
        PORT: "6182",
        ...browserE2eRateLimitEnv,
        ...browserE2ePlatformAdminEnv,
        ...browserE2eReadConsistencyEnv,
      },
    });
    expect(browserE2eProcesses[1]).toEqual({
      name: "platform-worker",
      env: {
        PORT: "6183",
        DATABASE_URL_IDENTITY: "postgres://identity",
        ...browserE2ePlatformWorkerEnv,
      },
      ...browserE2ePlatformWorkerCiCommand,
    });
    expect(browserE2eProcesses[2]).toBe(processes[2]);
    expect(processes[0].env).toEqual({ PORT: "6182" });
  });

  it("starts the CI worker through its declared non-watch script", () => {
    const definition = { name: "platform-worker", workspace: "@chase-sets/app-platform-worker", env: {} };
    for (const platform of ["win32", "linux", "darwin"]) {
      const [selected] = applyDevTargetEnvOverrides(browserE2eCortenAdminTarget, [definition], {
        ci: true,
        platform,
        environment: {},
      });
      expect(selected).toMatchObject(
        platform === "win32"
          ? { command: undefined, args: undefined, script: "dev:ci" }
          : { command: "pnpm", args: ["--filter", definition.workspace, "run", "dev:ci"] },
      );
    }
  });

  it("keeps the watch-based worker loop for local browser development", () => {
    const worker = { name: "platform-worker", env: { PORT: "6183" } };

    expect(applyDevTargetEnvOverrides(browserE2eCortenAdminTarget, [worker], { ci: false })[0]).toEqual({
      ...worker,
      env: { ...worker.env, ...browserE2ePlatformWorkerEnv },
    });
  });

  it.each([browserE2eCortenAdminTarget, browserE2eCortenMarketplaceTarget])(
    "gives only the %s worker a fresh contained structured-log mirror",
    (targetName) => {
      const attemptDirectory = createFreshAttemptDirectory();
      const lifecyclePath = path.join(attemptDirectory, "lifecycle.json");
      const logFilePath = path.join(attemptDirectory, "platform-worker.jsonl");
      const processes = [
        { name: "platform-api", env: { PORT: "6182" } },
        { name: "platform-worker", env: { PORT: "6183" } },
        { name: "marketplace", env: { PORT: "6173", PLATFORM_API_URL: "http://localhost:6182" }, port: 6173 },
      ];
      const environment = { [browserE2eLifecyclePathEnv]: lifecyclePath };

      expect(existsSync(logFilePath)).toBe(false);
      const selected = applyDevTargetEnvOverrides(targetName, processes, { ci: false, environment });

      expect(selected[0].env).not.toHaveProperty("LOG_FILE_PATH");
      expect(selected[1].env.LOG_FILE_PATH).toBe(logFilePath);
      expect(selected[2].env).not.toHaveProperty("LOG_FILE_PATH");
      expect(buildPlatformChildEnvironment({ PATH: "C:\\tools" }, selected[1].env)).toMatchObject({
        LOG_FILE_PATH: logFilePath,
      });
      expect(existsSync(logFilePath)).toBe(false);

      writeFileSync(logFilePath, "", "utf8");
      expect(statSync(logFilePath).size).toBe(0);
    },
  );

  it("leaves ordinary targets unchanged when browser evidence is absent", () => {
    const attemptDirectory = createFreshAttemptDirectory();
    const worker = { name: "platform-worker", env: { PORT: "6183" } };
    const evidenceEnvironment = {
      [browserE2eLifecyclePathEnv]: path.join(attemptDirectory, "lifecycle.json"),
    };

    expect(applyDevTargetEnvOverrides("public-web", [worker], { environment: evidenceEnvironment })).toEqual([worker]);
    expect(
      applyDevTargetEnvOverrides(browserE2eCortenAdminTarget, [worker], { ci: false, environment: {} })[0].env,
    ).toEqual({
      PORT: "6183",
      ...browserE2ePlatformWorkerEnv,
    });
  });

  it("refuses a lifecycle evidence path that is not already absolute and resolved", () => {
    const attemptDirectory = createFreshAttemptDirectory();
    const unresolvedLifecyclePath = `${attemptDirectory}${path.sep}nested${path.sep}..${path.sep}lifecycle.json`;

    expect(() =>
      applyDevTargetEnvOverrides(browserE2eCortenAdminTarget, [{ name: "platform-worker", env: {} }], {
        environment: { [browserE2eLifecyclePathEnv]: unresolvedLifecyclePath },
      }),
    ).toThrow(`${browserE2eLifecyclePathEnv} must be an absolute resolved path.`);
  });

  it("refuses a worker log path outside the lifecycle evidence directory", () => {
    const attemptDirectory = createFreshAttemptDirectory();
    const lifecyclePath = path.join(attemptDirectory, "lifecycle.json");
    const outsideLogPath = path.join(path.dirname(attemptDirectory), "outside-platform-worker.jsonl");

    expect(() =>
      applyDevTargetEnvOverrides(
        browserE2eCortenAdminTarget,
        [{ name: "platform-worker", env: { LOG_FILE_PATH: outsideLogPath } }],
        {
          environment: { [browserE2eLifecyclePathEnv]: lifecyclePath },
        },
      ),
    ).toThrow("platform-worker.jsonl must resolve inside the lifecycle evidence directory.");
  });

  it("defaults to the Corten admin system and refuses the retired TypeScript admin systems", () => {
    expect(resolveBrowserE2eSystemTarget({})).toBe(browserE2eCortenAdminTarget);
    for (const mode of ["development", "production", "preview"]) {
      expect(() => resolveBrowserE2eSystemTarget({ CHASE_SETS_BROWSER_E2E_SYSTEM: mode })).toThrow(
        /must be "corten-marketplace", "corten-admin" or "corten-public"/,
      );
    }
  });

  it("derives isolated platform-admin credentials and IDs per Corten admin shard", () => {
    expect(resolveBrowserE2ePlatformAdminEnv({})).toEqual(browserE2ePlatformAdminEnv);
    expect(
      resolveBrowserE2ePlatformAdminEnv({
        CHASE_SETS_BROWSER_E2E_SYSTEM: "corten-admin",
        BROWSER_E2E_ADMIN_SHARD: "2",
      }),
    ).toEqual({
      PLATFORM_ADMIN_EMAIL: "browser-e2e-platform-admin-s2@chasesets.test",
      PLATFORM_ADMIN_PASSWORD: "browser-e2e-platform-admin-password-s2",
      PLATFORM_ADMIN_USER_ID: "usr_browser_e2e_s2",
      PLATFORM_ADMIN_ACCOUNT_ID: "acc_browser_e2e_s2",
      PLATFORM_ADMIN_MEMBERSHIP_ID: "mbr_browser_e2e_s2",
      PLATFORM_ADMIN_CREDENTIAL_ID: "crd_browser_e2e_s2",
    });
    expect(
      resolveBrowserE2ePlatformAdminEnv({
        CHASE_SETS_BROWSER_E2E_SYSTEM: "corten-public",
        BROWSER_E2E_ADMIN_SHARD: "2",
      }),
    ).toEqual(browserE2ePlatformAdminEnv);
    expect(resolveBrowserE2ePlatformAdminEnv({ BROWSER_E2E_ADMIN_SHARD: "0" })).toEqual(browserE2ePlatformAdminEnv);
  });

  it("serves admin from the Corten pilot's admin binary behind an ingress on the admin port, with the API's internal capability", () => {
    expect(resolveBrowserE2eSystemTarget({ CHASE_SETS_BROWSER_E2E_SYSTEM: "corten-admin" })).toBe(
      browserE2eCortenAdminTarget,
    );
    expect(isBrowserE2eTarget(browserE2eCortenAdminTarget)).toBe(true);
    const processes = [
      { name: "platform-api", env: { PORT: "6182" }, port: 6182 },
      {
        name: "admin-web",
        workspace: "@chase-sets/app-admin-web",
        env: {
          PORT: "6172",
          PLATFORM_API_URL: "http://localhost:6182",
          VITE_PLATFORM_API_URL: "http://localhost:6182",
        },
        port: 6172,
      },
    ];
    const [api, admin] = applyDevTargetEnvOverrides(browserE2eCortenAdminTarget, processes, {
      ci: true,
      environment: {},
      platform: "linux",
    });
    expect(api.env.PLATFORM_INTERNAL_AUTH_SECRET).toBe(admin.env.PLATFORM_INTERNAL_AUTH_SECRET);
    expect(api.env.PLATFORM_INTERNAL_AUTH_SECRET).toMatch(/\S/);
    expect(api.env.CHASE_SETS_TRUST_FORWARDED_HEADERS).toBe("true");
    const [shardedApi] = applyDevTargetEnvOverrides(browserE2eCortenAdminTarget, processes, {
      ci: true,
      environment: { CHASE_SETS_BROWSER_E2E_SYSTEM: "corten-admin", BROWSER_E2E_ADMIN_SHARD: "2" },
      platform: "linux",
    });
    expect(shardedApi.env).toEqual(
      expect.objectContaining({
        PLATFORM_ADMIN_EMAIL: "browser-e2e-platform-admin-s2@chasesets.test",
        PLATFORM_ADMIN_USER_ID: "usr_browser_e2e_s2",
        PLATFORM_ADMIN_ACCOUNT_ID: "acc_browser_e2e_s2",
      }),
    );
    expect(admin).toEqual({
      name: "admin-web",
      command: cortenAdminBinaryPath({}, "linux"),
      args: [],
      env: expect.objectContaining({
        CHASE_SETS_INTERNAL_API_ORIGIN: "http://localhost:6182",
        ADMIN_WEB_ORIGIN: "http://localhost:6172",
        HOST: "127.0.0.1",
        PORT: "6176",
      }),
      port: 6176,
      publicPort: 6172,
    });
    expect(admin).not.toHaveProperty("workspace");
    expect(
      createBrowserE2eProductionIngressDefinitions([api, admin], {
        apiUrl: "http://localhost:6182",
        ingressScriptPath: "/repo/scripts/platform-compose-ingress.mjs",
      }),
    ).toEqual([
      {
        name: "admin-web-ingress",
        command: "node",
        args: [
          "/repo/scripts/platform-compose-ingress.mjs",
          "--port",
          "6172",
          "--label",
          "admin-web",
          "--web-target",
          "http://127.0.0.1:6176",
          "--api-target",
          "http://localhost:6182",
        ],
        env: {},
        port: 6172,
      },
    ]);
    expect(cortenAdminBinaryPath({}, "linux")).toMatch(
      /deployables[\\/]corten-pilot[\\/]target[\\/]debug[\\/]corten-pilot-admin$/,
    );
    expect(cortenAdminBinaryPath({ CORTEN_ADMIN_BINARY: "/opt/admin" }, "linux")).toBe("/opt/admin");
    // The Corten marketplace target keeps admin-web as it is.
    const [, marketplaceTargetAdmin] = applyDevTargetEnvOverrides(browserE2eCortenMarketplaceTarget, processes, {
      ci: true,
      environment: {},
      platform: "linux",
    });
    expect(marketplaceTargetAdmin).toBe(processes[1]);
  });

  it("serves public-web from the Corten pilot's public binary behind an ingress on the public port, with the API's internal capability", () => {
    expect(resolveBrowserE2eSystemTarget({ CHASE_SETS_BROWSER_E2E_SYSTEM: "corten-public" })).toBe(
      browserE2eCortenPublicTarget,
    );
    expect(isBrowserE2eTarget(browserE2eCortenPublicTarget)).toBe(true);
    const processes = [
      { name: "platform-api", env: { PORT: "6182" }, port: 6182 },
      {
        name: "public-web",
        workspace: "@chase-sets/app-public-web",
        env: {
          PORT: "6174",
          PLATFORM_API_URL: "http://localhost:6182",
          CHASE_SETS_INTERNAL_API_ORIGIN: "http://localhost:6182",
          CHASE_SETS_MARKETPLACE_ORIGIN: "http://localhost:6173",
        },
        port: 6174,
      },
    ];
    const [api, site] = applyDevTargetEnvOverrides(browserE2eCortenPublicTarget, processes, {
      ci: true,
      environment: {},
      platform: "linux",
    });
    expect(api.env.PLATFORM_INTERNAL_AUTH_SECRET).toBe(site.env.PLATFORM_INTERNAL_AUTH_SECRET);
    expect(api.env.PLATFORM_INTERNAL_AUTH_SECRET).toMatch(/\S/);
    expect(api.env.CHASE_SETS_TRUST_FORWARDED_HEADERS).toBe("true");
    expect(site).toEqual({
      name: "public-web",
      command: cortenPublicBinaryPath({}, "linux"),
      args: [],
      env: expect.objectContaining({
        CHASE_SETS_INTERNAL_API_ORIGIN: "http://localhost:6182",
        CHASE_SETS_MARKETPLACE_ORIGIN: "http://localhost:6173",
        CHASE_SETS_PUBLIC_ORIGIN: "http://localhost:6174",
        PUBLIC_WEB_ORIGIN: "http://localhost:6174",
        HOST: "127.0.0.1",
        PORT: "6178",
      }),
      port: 6178,
      publicPort: 6174,
    });
    expect(site).not.toHaveProperty("workspace");
    expect(
      createBrowserE2eProductionIngressDefinitions([api, site], {
        apiUrl: "http://localhost:6182",
        ingressScriptPath: "/repo/scripts/platform-compose-ingress.mjs",
      }),
    ).toEqual([
      {
        name: "public-web-ingress",
        command: "node",
        args: [
          "/repo/scripts/platform-compose-ingress.mjs",
          "--port",
          "6174",
          "--label",
          "public-web",
          "--web-target",
          "http://127.0.0.1:6178",
          "--api-target",
          "http://localhost:6182",
        ],
        env: {},
        port: 6174,
      },
    ]);
    // Without the Corten public target, public-web keeps no ingress: no other target serves it behind one.
    expect(
      createBrowserE2eProductionIngressDefinitions([api, processes[1]], {
        apiUrl: "http://localhost:6182",
        ingressScriptPath: "/repo/scripts/platform-compose-ingress.mjs",
      }),
    ).toEqual([]);
    expect(cortenPublicBinaryPath({}, "linux")).toMatch(
      /deployables[\\/]corten-pilot[\\/]target[\\/]debug[\\/]corten-pilot-public$/,
    );
    expect(cortenPublicBinaryPath({ CORTEN_PUBLIC_BINARY: "/opt/public" }, "linux")).toBe("/opt/public");
    // The Corten admin target keeps public-web as it is.
    const [, adminTargetSite] = applyDevTargetEnvOverrides(browserE2eCortenAdminTarget, processes, {
      ci: true,
      environment: {},
      platform: "linux",
    });
    expect(adminTargetSite).toBe(processes[1]);
  });

  it("serves the marketplace from the Corten pilot binary behind an ingress on the marketplace port, with the API's internal capability", () => {
    expect(resolveBrowserE2eSystemTarget({ CHASE_SETS_BROWSER_E2E_SYSTEM: "corten-marketplace" })).toBe(
      browserE2eCortenMarketplaceTarget,
    );
    expect(isBrowserE2eTarget(browserE2eCortenMarketplaceTarget)).toBe(true);
    const processes = [
      { name: "platform-api", env: { PORT: "6182" }, port: 6182 },
      {
        name: "marketplace",
        env: {
          PORT: "6173",
          PLATFORM_API_URL: "http://localhost:6182",
          CHASE_SETS_INTERNAL_API_ORIGIN: "http://localhost:6182",
        },
        port: 6173,
      },
    ];
    const [api, marketplace] = applyDevTargetEnvOverrides(browserE2eCortenMarketplaceTarget, processes, {
      ci: true,
      environment: {},
      platform: "linux",
    });
    expect(api.env.PLATFORM_INTERNAL_AUTH_SECRET).toBe(marketplace.env.PLATFORM_INTERNAL_AUTH_SECRET);
    expect(api.env.PLATFORM_INTERNAL_AUTH_SECRET).toMatch(/\S/);
    expect(api.env.CHASE_SETS_TRUST_FORWARDED_HEADERS).toBe("true");
    expect(marketplace).toEqual({
      name: "marketplace",
      command: cortenMarketplaceBinaryPath({}, "linux"),
      args: [],
      env: expect.objectContaining({
        CHASE_SETS_INTERNAL_API_ORIGIN: "http://localhost:6182",
        MARKETPLACE_WEB_ORIGIN: "http://localhost:6173",
        HOST: "127.0.0.1",
        PORT: "6177",
        CHASE_SETS_MARKETPLACE_INDEXING: "off",
      }),
      port: 6177,
      publicPort: 6173,
    });
    expect(marketplace).not.toHaveProperty("workspace");
    expect(
      createBrowserE2eProductionIngressDefinitions([api, marketplace], {
        apiUrl: "http://localhost:6182",
        ingressScriptPath: "/repo/scripts/platform-compose-ingress.mjs",
      }),
    ).toEqual([
      {
        name: "marketplace-ingress",
        command: "node",
        args: [
          "/repo/scripts/platform-compose-ingress.mjs",
          "--port",
          "6173",
          "--label",
          "marketplace",
          "--web-target",
          "http://127.0.0.1:6177",
          "--api-target",
          "http://localhost:6182",
        ],
        env: {},
        port: 6173,
      },
    ]);
    expect(cortenMarketplaceBinaryPath({}, "linux")).toMatch(
      /deployables[\\/]corten-pilot[\\/]target[\\/]debug[\\/]corten-pilot-marketplace$/,
    );
    expect(cortenMarketplaceBinaryPath({ CORTEN_MARKETPLACE_BINARY: "/opt/pilot" }, "linux")).toBe("/opt/pilot");
    // Any other browser target leaves the marketplace as it is, and outside the browser targets the API keeps
    // its own default capability.
    const [, adminTargetMarketplace] = applyDevTargetEnvOverrides(browserE2eCortenAdminTarget, processes, { ci: true });
    expect(adminTargetMarketplace).toBe(processes[1]);
    const [devApi] = applyDevTargetEnvOverrides("platform-api", processes, { ci: true });
    expect(devApi.env).not.toHaveProperty("PLATFORM_INTERNAL_AUTH_SECRET");
  });

  it("recognizes the browser e2e boot targets", () => {
    expect(isBrowserE2eTarget(browserE2eCortenMarketplaceTarget)).toBe(true);
    expect(isBrowserE2eTarget(browserE2eCortenAdminTarget)).toBe(true);
    expect(isBrowserE2eTarget(browserE2eCortenPublicTarget)).toBe(true);
    // The TypeScript admin targets retired with admin-web.
    expect(isBrowserE2eTarget("browser-e2e")).toBe(false);
    expect(isBrowserE2eTarget("browser-e2e-production")).toBe(false);
    expect(isBrowserE2eTarget("public-web")).toBe(false);
  });

  it.each([browserE2eCortenAdminTarget, browserE2eCortenMarketplaceTarget, browserE2eCortenPublicTarget])(
    "acquires the script-battery slot for the %s dev target",
    (targetName) => {
      const acquisitions = [];
      const acquireSlot = (kind) => {
        acquisitions.push(kind);
        return true;
      };

      expect(acquireDevSystemHeavySlot("dev", targetName, acquireSlot)).toBe(true);
      expect(acquisitions).toEqual(["script-battery"]);
    },
  );

  it("does not acquire a slot for a non-browser dev target", () => {
    const acquisitions = [];

    expect(
      acquireDevSystemHeavySlot("dev", "public-web", (kind) => {
        acquisitions.push(kind);
        return true;
      }),
    ).toBe(false);
    expect(acquisitions).toEqual([]);
  });

  it("routes production web origins through the deployment-faithful ingress", () => {
    const definitions = [
      { name: "platform-api", port: 6182 },
      { name: "admin-web", port: 6178, publicPort: 6174 },
      { name: "marketplace", port: 6177, publicPort: 6173 },
    ];

    expect(
      createBrowserE2eProductionIngressDefinitions(definitions, {
        apiUrl: "http://localhost:6182",
        ingressScriptPath: "C:/repo/scripts/platform-compose-ingress.mjs",
      }),
    ).toEqual([
      {
        name: "admin-web-ingress",
        command: "node",
        args: [
          "C:/repo/scripts/platform-compose-ingress.mjs",
          "--port",
          "6174",
          "--label",
          "admin-web",
          "--web-target",
          "http://127.0.0.1:6178",
          "--api-target",
          "http://localhost:6182",
        ],
        env: {},
        port: 6174,
      },
      {
        name: "marketplace-ingress",
        command: "node",
        args: [
          "C:/repo/scripts/platform-compose-ingress.mjs",
          "--port",
          "6173",
          "--label",
          "marketplace",
          "--web-target",
          "http://127.0.0.1:6177",
          "--api-target",
          "http://localhost:6182",
        ],
        env: {},
        port: 6173,
      },
    ]);
  });

  it("fails before boot when the Corten admin lacks its internal API origin", () => {
    expect(() =>
      applyDevTargetEnvOverrides(browserE2eCortenAdminTarget, [
        { name: "admin-web", env: { PORT: "6174" }, port: 6174 },
      ]),
    ).toThrow(/admin-web requires PLATFORM_API_URL for the Corten admin/);
  });

  it("scrubs ambient database selectors and every Space credential from platform children", () => {
    const childEnvironment = buildPlatformChildEnvironment(
      {
        PATH: "C:\\tools",
        PGHOSTADDR: "203.0.113.42",
        DB_HOST: "remote.example",
        POSTGRES_DB: "hostile",
        DATABASE_URL: "postgresql://remote.example/hostile",
        POSTGRES_DEV_DATABASE_URL: "postgresql://remote.example/hostile",
        RELEASE_EVIDENCE_SPACES_ACCESS_ID: "release-access",
        RELEASE_EVIDENCE_SPACES_SECRET_KEY: "release-secret",
        SEED_PACKS_SPACES_ACCESS_ID: "snapshot-access",
        SEED_PACKS_SPACES_SECRET_KEY: "snapshot-secret",
        STRIPE_SECRET_KEY: "stripe-local",
      },
      {
        DATABASE_URL: "",
        POSTGRES_DEV_DATABASE_URL: "postgresql://localhost:6520/canonical",
      },
    );

    expect(childEnvironment).toEqual({
      PATH: "C:\\tools",
      STRIPE_SECRET_KEY: "stripe-local",
      DATABASE_URL: "",
      POSTGRES_DEV_DATABASE_URL: "postgresql://localhost:6520/canonical",
    });
    expect(
      buildPlatformChildEnvironment(
        { PATH: "C:\\tools", STRIPE_SECRET_KEY: "stripe-local" },
        { POSTGRES_DEV_DATABASE_URL: "postgresql://localhost:6520/canonical" },
        { minimalBase: true },
      ),
    ).toEqual({
      PATH: "C:\\tools",
      POSTGRES_DEV_DATABASE_URL: "postgresql://localhost:6520/canonical",
    });
  });

  it.each([
    ["@chase-sets/app-platform-api", true, "6520"],
    ["@chase-sets/app-platform-api", false, undefined],
    ["@chase-sets/app-platform-worker", true, undefined],
  ])("hands off only the canonical explicit replay port to %s (replay=%s)", (workspace, replay, expectedPort) => {
    const sandbox = resolveWorktreeSandbox({
      env: { CHASE_SETS_SANDBOX_ID: "synthetic-replay", CHASE_SETS_SANDBOX_BASE_PORT: "6500" },
      contextNames: ["catalog"],
    });
    const environment = buildPlatformBootstrapEnvironment(
      workspace,
      { POSTGRES_DEV_HOST_PORT: "9999", PGHOSTADDR: "203.0.113.42" },
      { ...buildSandboxEnv(sandbox), POSTGRES_DEV_HOST_PORT: "8888", POSTGRES_DB: "hostile" },
      { sandbox, disposableRepresentativeCatalogReplay: replay },
    );
    expect(environment.POSTGRES_DEV_HOST_PORT).toBe(expectedPort);
    expect(environment.DATABASE_URL_CATALOG).toBe(sandbox.contextDatabaseUrls.catalog);
    expect(environment).not.toHaveProperty("PGHOSTADDR");
    expect(environment).not.toHaveProperty("POSTGRES_DB");
  });

  it("threads representative refresh selectors set after process definitions were composed", () => {
    expect(
      applyCurrentPlatformBootstrapSelectors(
        {
          PLATFORM_DATA_PROFILES: "all",
          REPRESENTATIVE_CATALOG_PACK_SOURCE: "C:\\stale-pack-root",
          PORT: "6182",
        },
        {
          PLATFORM_DATA_PROFILES: "critical-bootstrap,catalog-integration-bootstrap,representative-catalog",
          REPRESENTATIVE_CATALOG_PACK_SOURCE: "C:\\lane-01\\accepted-packs",
          REPRESENTATIVE_CATALOG_REPLAY_EVIDENCE_OUT: "C:\\lane-01\\artifacts\\replay.json",
        },
      ),
    ).toEqual({
      PLATFORM_DATA_PROFILES: "critical-bootstrap,catalog-integration-bootstrap,representative-catalog",
      REPRESENTATIVE_CATALOG_PACK_SOURCE: "C:\\lane-01\\accepted-packs",
      REPRESENTATIVE_CATALOG_REPLAY_EVIDENCE_OUT: "C:\\lane-01\\artifacts\\replay.json",
      PORT: "6182",
    });
  });

  it("refuses an explicit non-local database selector instead of passing it to a platform child", () => {
    expect(() =>
      buildPlatformChildEnvironment(
        { PATH: "C:\\tools" },
        { DATABASE_URL_CATALOG: "postgresql://remote.example/catalog" },
      ),
    ).toThrow(/DATABASE_URL_CATALOG must be a local sandbox PostgreSQL URL/);
  });

  it("gives the snapshot command only its scoped object-storage credentials", () => {
    const childEnvironment = buildRepresentativeSnapshotCommandEnvironment(
      {
        PATH: "C:\\tools",
        PGHOSTADDR: "203.0.113.43",
        RELEASE_EVIDENCE_SPACES_ACCESS_ID: "release-access",
        RELEASE_EVIDENCE_SPACES_SECRET_KEY: "release-secret",
        SEED_PACKS_SPACES_ACCESS_ID: "snapshot-access",
        SEED_PACKS_SPACES_SECRET_KEY: "snapshot-secret",
        REPRESENTATIVE_CATALOG_PACK_MANIFEST_KEYS: "packs/one/manifest.json",
      },
      {
        CHASE_SETS_SANDBOX_ID: "lane-01",
        POSTGRES_DEV_DATABASE_URL: "postgresql://localhost:6520/canonical",
      },
    );

    expect(childEnvironment).toEqual({
      PATH: "C:\\tools",
      CHASE_SETS_SANDBOX_ID: "lane-01",
      REPRESENTATIVE_CATALOG_PACK_MANIFEST_KEYS: "packs/one/manifest.json",
      SEED_PACKS_SPACES_ACCESS_ID: "snapshot-access",
      SEED_PACKS_SPACES_SECRET_KEY: "snapshot-secret",
    });
    expect(childEnvironment).not.toHaveProperty("PGHOSTADDR");
    expect(childEnvironment).not.toHaveProperty("RELEASE_EVIDENCE_SPACES_ACCESS_ID");
    expect(childEnvironment).not.toHaveProperty("RELEASE_EVIDENCE_SPACES_SECRET_KEY");
  });
});

describe("native Discovery host in a development stack", () => {
  const ca = path.resolve("/synthetic/artifacts/dev-postgres/ca.crt");
  const binary = path.resolve("/synthetic/discovery-projections");
  const sandbox = {
    contextDatabaseUrls: {
      catalog: "postgresql://cs_x_catalog:cs_x_catalog@localhost:6400/cs_x_catalog",
      collections: "postgresql://cs_x_collections:cs_x_collections@localhost:6400/cs_x_collections",
      discovery: "postgresql://cs_x_discovery:cs_x_discovery@localhost:6400/cs_x_discovery",
      inventory: "postgresql://cs_x_inventory:cs_x_inventory@localhost:6400/cs_x_inventory",
      marketplace: "postgresql://cs_x_marketplace:cs_x_marketplace@localhost:6400/cs_x_marketplace",
      pricing: "postgresql://cs_x_pricing:cs_x_pricing@localhost:6400/cs_x_pricing",
      settlement: "postgresql://cs_x_settlement:cs_x_settlement@localhost:6400/cs_x_settlement",
    },
    controlDatabaseUrl: "postgresql://cs_x_control:cs_x_control@localhost:6400/cs_x_control",
  };

  it("always runs the native host, on every platform", () => {
    expect(resolveDevDiscoveryHost({}, "linux")).toEqual({ binary: discoveryHostBinaryPath({}, "linux") });
    // The retired TypeScript opt-out no longer selects anything.
    expect(resolveDevDiscoveryHost({ CHASE_SETS_DEV_DISCOVERY_HOST: "typescript" }, "win32")).toEqual({
      binary: discoveryHostBinaryPath({}, "win32"),
    });
    expect(path.isAbsolute(discoveryHostBinaryPath({}))).toBe(true);
    expect(discoveryHostBinaryPath({ WORKER_DISCOVERY_HOST_BINARY: binary })).toBe(binary);
    // Windows runs the same host on named pipes; Cargo names its build with .exe there.
    const windows = resolveDevDiscoveryHost({}, "win32");
    expect(path.basename(windows.binary)).toBe("discovery-projections.exe");
    expect(path.basename(discoveryHostBinaryPath({}, "linux"))).toBe("discovery-projections");
    expect(resolveDevDiscoveryHost({ WORKER_DISCOVERY_HOST_BINARY: binary }, "win32")).toEqual({ binary });
  });

  it("binds the worker's host to each owner over verified TLS with the sandbox CA", () => {
    const env = devDiscoveryHostWorkerEnv({ binary, ca, sandbox });
    expect(env).toMatchObject({
      WORKER_DISCOVERY_CATEGORY_HOST: "native",
      WORKER_DISCOVERY_SEARCH_HOST: "native",
      WORKER_DISCOVERY_PICKER_HOST: "native",
      WORKER_NATIVE_PROJECTION_GROUPS: "allocation",
      WORKER_NATIVE_JOBS:
        "marketplace.seller-availability-restore-sweep,marketplace.seller-away-window-start-sweep,marketplace.review-window-sweep,marketplace.review-opportunity-reminder-sweep,marketplace.review-opportunity-publication,marketplace.review-opportunity-backfill,settlement.spend-hold-sweep,settlement.seller-funds-release,settlement.account-linkage-closer,pricing.market-rollups-closer,pricing.repricing-drift-sweep,pricing.repricing-activity-digest,pricing.forecast-grading,pricing.market-estimates-closer,pricing.demand-curve-closer",
      WORKER_DISCOVERY_HOST_BINARY: binary,
      CHASE_SETS_DEV_POSTGRES_CA: ca,
    });
    for (const [name, database] of [
      ["BOOTSTRAP_DATABASE_URL_CATALOG", "cs_x_catalog"],
      ["BOOTSTRAP_DATABASE_URL_COLLECTIONS", "cs_x_collections"],
      ["BOOTSTRAP_DATABASE_URL_DISCOVERY", "cs_x_discovery"],
      ["BOOTSTRAP_DATABASE_URL_INVENTORY", "cs_x_inventory"],
      ["BOOTSTRAP_DATABASE_URL_MARKETPLACE", "cs_x_marketplace"],
      ["BOOTSTRAP_DATABASE_URL_PRICING", "cs_x_pricing"],
      ["BOOTSTRAP_DATABASE_URL_SETTLEMENT", "cs_x_settlement"],
      ["BOOTSTRAP_PLATFORM_CONTROL_DATABASE_URL", "cs_x_control"],
    ]) {
      const url = new URL(env[name]);
      expect([url.hostname, url.username, url.pathname]).toEqual(["localhost", database, `/${database}`]);
      expect([...url.searchParams]).toEqual([
        ["sslmode", "verify-full"],
        ["sslrootcert", ca],
        ["uselibpqcompat", "true"],
      ]);
    }
    expect(() =>
      devDiscoveryHostWorkerEnv({
        binary,
        ca,
        sandbox: { ...sandbox, controlDatabaseUrl: sandbox.controlDatabaseUrl.replace("localhost", "127.0.0.1") },
      }),
    ).toThrow("plain localhost");
    expect(() =>
      devDiscoveryHostWorkerEnv({
        binary,
        ca,
        sandbox: { ...sandbox, controlDatabaseUrl: `${sandbox.controlDatabaseUrl}?sslmode=disable` },
      }),
    ).toThrow("plain localhost");
    const { collections: _, ...withoutCollections } = sandbox.contextDatabaseUrls;
    expect(() =>
      devDiscoveryHostWorkerEnv({ binary, ca, sandbox: { ...sandbox, contextDatabaseUrls: withoutCollections } }),
    ).toThrow("no Catalog, Collections, Discovery, Inventory, Marketplace, Pricing or Settlement database");
    const { marketplace: ___, ...withoutMarketplace } = sandbox.contextDatabaseUrls;
    expect(() =>
      devDiscoveryHostWorkerEnv({ binary, ca, sandbox: { ...sandbox, contextDatabaseUrls: withoutMarketplace } }),
    ).toThrow("no Catalog, Collections, Discovery, Inventory, Marketplace, Pricing or Settlement database");
    const { inventory: __, ...withoutInventory } = sandbox.contextDatabaseUrls;
    expect(() =>
      devDiscoveryHostWorkerEnv({ binary, ca, sandbox: { ...sandbox, contextDatabaseUrls: withoutInventory } }),
    ).toThrow("no Catalog, Collections, Discovery, Inventory, Marketplace, Pricing or Settlement database");
    const { settlement: ____, ...withoutSettlement } = sandbox.contextDatabaseUrls;
    expect(() =>
      devDiscoveryHostWorkerEnv({ binary, ca, sandbox: { ...sandbox, contextDatabaseUrls: withoutSettlement } }),
    ).toThrow("no Catalog, Collections, Discovery, Inventory, Marketplace, Pricing or Settlement database");
    const { pricing: _____, ...withoutPricing } = sandbox.contextDatabaseUrls;
    expect(() =>
      devDiscoveryHostWorkerEnv({ binary, ca, sandbox: { ...sandbox, contextDatabaseUrls: withoutPricing } }),
    ).toThrow("no Catalog, Collections, Discovery, Inventory, Marketplace, Pricing or Settlement database");
    expect(() => devDiscoveryHostWorkerEnv({ binary: "discovery-projections", ca, sandbox })).toThrow("absolute");
    expect(() => devDiscoveryHostWorkerEnv({ binary, ca: "ca.crt", sandbox })).toThrow("absolute");
  });

  it("passes the host's explicit bindings and CA to the worker, never ambient ones", () => {
    const explicit = devDiscoveryHostWorkerEnv({ binary, ca, sandbox });
    const environment = buildPlatformChildEnvironment(
      {
        PATH: "local-path",
        CHASE_SETS_DEV_POSTGRES_CA: "/ambient/ca.crt",
        BOOTSTRAP_DATABASE_URL_CATALOG: "postgresql://ambient:ambient@db.invalid/catalog",
      },
      explicit,
    );
    expect(environment).toEqual({ PATH: "local-path", ...explicit });
    expect(buildPlatformChildEnvironment({ CHASE_SETS_DEV_POSTGRES_CA: ca }, {})).toEqual({});
    expect(buildPlatformChildEnvironment({}, { CHASE_SETS_DEV_POSTGRES_CA: "relative/ca.crt" })).toEqual({});
    expect(buildPlatformChildEnvironment({}, { CHASE_SETS_DEV_POSTGRES_CA: path.resolve("/etc/other.pem") })).toEqual(
      {},
    );
    expect(() =>
      buildPlatformChildEnvironment(
        {},
        { BOOTSTRAP_DATABASE_URL_CATALOG: "postgresql://cs_x_catalog:x@db.invalid/cs_x_catalog" },
      ),
    ).toThrow("must be a local sandbox PostgreSQL URL");
  });

  it("reads exactly one PEM certificate from the owned sandbox Postgres", () => {
    const pem = "-----BEGIN CERTIFICATE-----\nTUlJQg==\n-----END CERTIFICATE-----\n";
    const calls = [];
    const read = (stdout, status = 0) =>
      readSandboxPostgresCa({
        invocation: { command: "docker", args: ["compose", "-p", "owned"] },
        env: { PATH: "local-path", DATABASE_URL: "synthetic-database-url" },
        execute: (command, args, options) => {
          calls.push({ command, args, env: options.env });
          return { status, stdout };
        },
      });
    expect(read(pem)).toBe(pem);
    expect(calls[0]).toEqual({
      command: "docker",
      args: ["compose", "-p", "owned", "exec", "-T", "postgres", "cat", "/var/lib/postgresql/tls/ca.crt"],
      env: { PATH: "local-path" },
    });
    expect(read(pem.replaceAll("\n", "\r\n"))).toBe(pem);
    expect(() => read("", 1)).toThrow("Unable to read the sandbox Postgres CA");
    expect(() => read("-----BEGIN PRIVATE KEY-----\nTUlJQg==\n-----END PRIVATE KEY-----\n")).toThrow("single PEM");
    expect(() => read(`${pem}${pem}`)).toThrow("single PEM");
  });
});

import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import { GIT_LISTING_MAX_BUFFER } from "./lib/git-listing.mjs";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { classifyChanges } from "./change-scope.mjs";
import { repoRoot } from "./lib/repo.mjs";
import {
  ADMIN_DEPLOYED_API_SMOKE_PROBES,
  ADMIN_DEPLOYED_PAGE_SMOKE_ROWS,
  ADMIN_DEPLOYED_SIGNED_IN_READS,
  selectAdminDeployedApiSmokeProbes,
  selectAdminDeployedPageSmokeRows,
} from "./admin-shell-smoke-matrix.mjs";

const expectedCallerInventory = {
  ".github/workflows/platform-compose-boot-smoke.yml": { healthy: 1, no5xx: 0 },
  ".github/workflows/platform-ephemeral-verification.yml": { healthy: 1, no5xx: 0 },
  ".github/workflows/platform-pr.yml": { healthy: 1, no5xx: 0 },
  ".github/workflows/platform-staging-admin-smoke.yml": { healthy: 1, no5xx: 0 },
  ".github/workflows/platform-staging-rollback-drill.yml": { healthy: 2, no5xx: 0 },
  "scripts/live-hosts.mjs": { healthy: 1, no5xx: 0 },
  "scripts/staging-bootstrap-hook-drill.mjs": { healthy: 1, no5xx: 0 },
};

const servers = [];

function callerSourceFiles() {
  return execFileSync("git", ["ls-files", ".github/workflows/*.yml", "scripts/*.mjs"], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: GIT_LISTING_MAX_BUFFER,
  })
    .split(/\r?\n/)
    .filter((filePath) => filePath && !filePath.endsWith(".test.mjs"));
}

function occurrences(source, pattern) {
  return [...source.matchAll(pattern)].length;
}

function parseWorkflow(relativePath) {
  return parseYaml(readFileSync(path.join(repoRoot, relativePath), "utf8"));
}

function runSteps(document) {
  return Object.values(document.jobs ?? {})
    .flatMap((job) => job.steps ?? [])
    .filter((step) => typeof step.run === "string");
}

function runnerNo5xxCallers(relativePath, document) {
  return Object.entries(document.jobs ?? {}).flatMap(([jobName, job]) =>
    (job.steps ?? []).flatMap((step, stepIndex) =>
      typeof step.run === "string" && /pnpm run smoke:public-web-routes --[\s\S]*?--mode no-5xx/.test(step.run)
        ? [{ relativePath, jobName, job, step, stepIndex }]
        : [],
    ),
  );
}

function withChangedFileEnvironmentCleared(action) {
  const names = ["CHANGED_FILES", "CHANGED_FILES_JSON", "CHANGED_FILES_FILE"];
  const saved = new Map(names.map((name) => [name, process.env[name]]));
  for (const name of names) delete process.env[name];
  try {
    for (const name of names) expect(process.env[name], `${name} must be explicitly cleared`).toBeUndefined();
    return action();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

async function startCompositionServer({
  deliberatelyBroken = true,
  adminSignIn = false,
  refusedSignIns = 0,
  waitlistAnswer = null,
  hasRealtime = false,
} = {}) {
  const requests = [];
  const sockets = new Set();
  const server = createServer((request, response) => {
    const pathname = new URL(request.url, "http://route-smoke.test").pathname;
    requests.push(pathname);
    if (deliberatelyBroken && pathname === "/faq") {
      response.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
      response.end("<html><body>deliberately broken policy source</body></html>");
      return;
    }
    if (pathname === "/api/health/ready") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end('{"ready":true}');
      return;
    }
    if (hasRealtime && pathname === "/api/realtime/public/events") {
      // It stays open, as the real one does.
      response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
      response.write("event: heartbeat\ndata: {}\n\n");
      return;
    }
    if (waitlistAnswer && pathname === "/api/public-presence/waitlist") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify(waitlistAnswer));
      return;
    }
    if (adminSignIn && pathname === "/api/auth/password-sign-in") {
      const signIns = requests.filter((request) => request === pathname).length;
      if (signIns <= refusedSignIns) {
        // As Auth counts them: after five that failed it says 429, whoever asks.
        response.writeHead(signIns > 5 ? 429 : 401).end();
        return;
      }
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end('{"type":"session-started","sessionToken":"synthetic-session"}');
      return;
    }
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end("<html><body>healthy</body></html>");
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const fixture = {
    server,
    requests,
    sockets,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
  };
  servers.push(fixture);
  return fixture;
}

afterEach(async () => {
  for (const fixture of servers.splice(0)) {
    for (const socket of fixture.sockets) socket.destroy();
    if (fixture.server.listening) await new Promise((resolve) => fixture.server.close(resolve));
  }
});

// The CLI reads the sandbox settings, which starts one Node process per bounded context to evaluate its manifest. The
// manifests do not change between cases, so the first case evaluates them and later cases read what it printed.
const contextManifests = mkdtempSync(path.join(tmpdir(), "route-smoke-manifests-"));
afterAll(() => rmSync(contextManifests, { recursive: true, force: true }));
const reuseContextManifests = `
  import childProcess from "node:child_process";
  import { createHash } from "node:crypto";
  import { existsSync, readFileSync, writeFileSync } from "node:fs";
  import { syncBuiltinESMExports } from "node:module";
  const evaluate = childProcess.execFileSync;
  childProcess.execFileSync = (file, args, options) => {
    if (!args?.at(-1)?.endsWith("/context.source.mjs")) return evaluate(file, args, options);
    const name = createHash("sha256").update(args.join("\\n")).digest("hex");
    const saved = ${JSON.stringify(contextManifests)} + "/" + name;
    if (!existsSync(saved)) writeFileSync(saved, evaluate(file, args, options));
    return readFileSync(saved, "utf8");
  };
  syncBuiltinESMExports();
`;

function runPlatformSmoke(baseUrl, { env = {}, observer = "" } = {}) {
  const imports = [reuseContextManifests, observer]
    .filter(Boolean)
    .flatMap((source) => ["--import", `data:text/javascript,${encodeURIComponent(source)}`]);
  const child = spawn(process.execPath, [...imports, "./scripts/platform-smoke.mjs", baseUrl, baseUrl], {
    cwd: repoRoot,
    env: {
      ...process.env,
      NO_COLOR: "1",
      SMOKE_REQUIRE_ADMIN: "false",
      SMOKE_REQUIRE_FULFILLMENT_POSTAGE: "false",
      SMOKE_REQUIRE_LANDING: "true",
      SMOKE_REQUIRE_MARKETPLACE: "false",
      SMOKE_REQUIRE_NATIVE_MCP: "false",
      SMOKE_REQUIRE_SOCIAL_LOGIN: "false",
      SMOKE_WRITE_WAITLIST: "false",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`platform smoke composition exceeded 4500ms: ${stdout}\n${stderr}`));
    }, 4_500);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      const events = stdout
        .split(/\r?\n/)
        .filter((line) => line.startsWith("[admin-retry-observer]"))
        .map((line) => JSON.parse(line.slice("[admin-retry-observer]".length)));
      resolve({ code, signal, stdout, stderr, events });
    });
  });
}

const syntheticSessionToken = "synthetic-smoke-retry-session";
const authProbePath = "/api/auth/session";
const retryDiagnosticPattern = / attempt \d+\/\d+ failed for (https?:\/\/\S+): .*; retrying in 7ms\.$/;

function retryDiagnosticPaths(stderr) {
  return stderr
    .split(/\r?\n/)
    .filter((line) => line.includes("retrying in 7ms"))
    .map((line) => {
      const match = line.match(retryDiagnosticPattern);
      expect(match, `unclassified retry diagnostic: ${line}`).not.toBeNull();
      const url = new URL(match[1]);
      return url.pathname + url.search;
    });
}

async function startAdminRetryServer(overrides = {}) {
  const fixture = await startCompositionServer({ deliberatelyBroken: false });
  fixture.server.removeAllListeners("request");
  fixture.closedBodies = [];
  fixture.server.on("request", (request, response) => {
    const requestPath = request.url;
    fixture.requests.push({
      path: requestPath,
      method: request.method,
      accept: request.headers.accept,
      authorization: request.headers.authorization,
    });
    const attempt = fixture.requests.filter((entry) => entry.path === requestPath).length;
    const override = overrides[requestPath]?.(attempt);
    if (override?.transport === "network") {
      request.socket.destroy();
      return;
    }
    if (override?.transport === "timeout") return;
    let body;
    let contentType;
    const signedInRead = ADMIN_DEPLOYED_SIGNED_IN_READS.find((read) => read.path === requestPath);
    if (requestPath === "/api/auth/password-sign-in") {
      contentType = "application/json";
      body = JSON.stringify({ type: "session-started", sessionToken: syntheticSessionToken });
    } else if (signedInRead) {
      contentType = "application/json";
      body = JSON.stringify({ [signedInRead.answerKey]: [] });
    } else if (requestPath.startsWith("/api/")) {
      contentType = "application/json";
      body = "{}";
    } else {
      contentType = "text/html; charset=utf-8";
      body = `<html><body>Commercial Terms Active and scheduled terms Access Catalog Commerce Growth Support Platform Account menu ${ADMIN_DEPLOYED_PAGE_SMOKE_ROWS.flatMap((row) => row.expectedText).join(" ")}</body></html>`;
    }
    if (override && Object.hasOwn(override, "contentType")) contentType = override.contentType;
    response.writeHead(override?.status ?? signedInRead?.status ?? 200, override?.statusText ?? "Synthetic response", {
      ...(contentType ? { "Content-Type": contentType } : {}),
    });
    if (override?.incomplete) {
      response.on("close", () => fixture.closedBodies.push({ path: requestPath, attempt }));
      response.write(override.body ?? "synthetic incomplete stream");
    } else {
      response.end(override?.body ?? body);
    }
  });
  return fixture;
}

// Observe the real CLI's native fetch/cancel/timer boundaries without replacing its contract.
function adminRetryObserver({
  absentBody = false,
  cancellationFailure = false,
  unrelatedTimer = false,
  initializeFetch = true,
  coldFetchDeadline = false,
} = {}) {
  return `
    import { writeSync } from "node:fs";
    const send = (event) => writeSync(1, "[admin-retry-observer]" + JSON.stringify(event) + "\\n");
    let retryPath = null;
    const nativeWarn = console.warn;
    console.warn = (...args) => {
      nativeWarn(...args);
      const match = typeof args[0] === "string" && args[0].match(${retryDiagnosticPattern});
      if (match) {
        const url = new URL(match[1]);
        retryPath = url.pathname + url.search;
        // The CLI schedules its delay synchronously after warning, before yielding.
        queueMicrotask(() => { retryPath = null; });
      }
    };
    const nativeTimer = globalThis.setTimeout;
    let fetchDeadline;
    globalThis.setTimeout = (callback, milliseconds, ...args) => {
      if (milliseconds === 100) fetchDeadline = callback;
      if (milliseconds === 7) {
        send({ kind: retryPath === null ? "unlabeled-timer" : "retry-delay", path: retryPath });
        retryPath = null;
      }
      return nativeTimer(callback, milliseconds, ...args);
    };
    const nativeFetch = globalThis.fetch;
    let fetchInitialized = false;
    const initializedFetch = (input, init) => {
      if (!fetchInitialized) {
        fetchInitialized = true;
        if (${coldFetchDeadline}) {
          send({ kind: "fetch-initialization", timeoutArmed: Boolean(fetchDeadline) });
          // Force the deadline-before-dispatch ordering, not a wall-clock sleep.
          fetchDeadline?.();
        }
      }
      return nativeFetch(input, init);
    };
    let unrelatedTimerStarted = false;
    globalThis.fetch = async (input, init) => {
      const path = new URL(input).pathname + new URL(input).search;
      send({ kind: "fetch", path });
      if (${unrelatedTimer} && path === "${authProbePath}" && !unrelatedTimerStarted) {
        unrelatedTimerStarted = true;
        send({ kind: "unrelated-timer-start" });
        globalThis.setTimeout(() => send({ kind: "unrelated-timer-fired" }), 7);
      }
      let response = await initializedFetch(input, init);
      if (${absentBody} && path === "${authProbePath}") {
        await response.body?.cancel();
        response = new Response(null, { status: response.status, headers: response.headers });
        send({ kind: "absent-body", path });
      }
      if (response.body) {
        const body = response.body;
        const nativeCancel = body.cancel.bind(body);
        body.cancel = async (...args) => {
          send({ kind: "cancel-start", path });
          await nativeCancel(...args);
          send({ kind: "cancel-end", path });
          if (${cancellationFailure} && path === "${authProbePath}") throw new Error("synthetic-cleanup-secret");
        };
      }
      return response;
    };
    // Node initializes fetch lazily. Do that before the CLI arms its first deadline,
    // without a loopback request, retry, or change to the real 100 ms timeout.
    if (${initializeFetch}) {
      const response = await initializedFetch("data:text/plain,fixture-ready");
      await response.text();
    }
  `;
}

function runAdminRetrySmoke(
  fixture,
  { attempts = 3, topologyMode = "staging", postage = true, ...observerOptions } = {},
) {
  return runPlatformSmoke(fixture.baseUrl, {
    env: {
      PLATFORM_ADMIN_EMAIL: "admin@smoke-retry.test",
      PLATFORM_ADMIN_PASSWORD: "synthetic-smoke-retry-password",
      SMOKE_REQUIRE_ADMIN: "true",
      SMOKE_REQUIRE_LANDING: "false",
      SMOKE_REQUIRE_FULFILLMENT_POSTAGE: String(postage),
      SMOKE_ADMIN_TOPOLOGY: topologyMode,
      SMOKE_FETCH_ATTEMPTS: String(attempts),
      SMOKE_FETCH_RETRY_DELAY_MS: "7",
      SMOKE_FETCH_TIMEOUT_MS: "100",
      SMOKE_REQUIRE_ADMIN_GOOGLE_WORKSPACE_SSO: "false",
      SMOKE_REQUIRE_MARKETPLACE_ROOT: "false",
      SMOKE_REQUIRE_LEGACY_REDIRECT: "false",
    },
    observer: adminRetryObserver(observerOptions),
  });
}

function expectRetryCount(result, fixture, requestPath, count, succeeded) {
  expect(result.code, result.stderr).toBe(succeeded ? 0 : 1);
  expect(result.signal).toBeNull();
  expect(
    fixture.requests.filter((request) => request.path === requestPath),
    `${result.stderr}\nClassified events: ${JSON.stringify(result.events)}`,
  ).toHaveLength(count);
  expect(result.events.filter((event) => event.kind === "fetch" && event.path === requestPath)).toHaveLength(count);
  const delays = result.events.filter((event) => event.kind === "retry-delay");
  expect(
    delays.filter((event) => event.path === requestPath),
    `target retry delays: ${requestPath}`,
  ).toHaveLength(count - 1);
  const diagnosticPaths = retryDiagnosticPaths(result.stderr);
  expect(
    diagnosticPaths.filter((path) => path === requestPath),
    `target retry diagnostics: ${requestPath}`,
  ).toHaveLength(count - 1);
  expect(
    delays.map((event) => event.path),
    "all attributed delays match diagnostics",
  ).toEqual(diagnosticPaths);
  expect(result.stdout.includes("Platform smoke checks passed.")).toBe(succeeded);
}

function expectDiscriminatorObservation(result, expectedPaths) {
  const diagnosticPaths = retryDiagnosticPaths(result.stderr);
  const rootPaths = diagnosticPaths.filter((requestPath) => requestPath === "/");
  const expectedDelays = expectedPaths.map((requestPath) => ({ kind: "retry-delay", path: requestPath }));
  // Admin home runs first and can retry independently of the API probes under observation.
  expect(result.events.filter((event) => event.kind === "retry-delay")).toEqual([
    ...rootPaths.map((requestPath) => ({ kind: "retry-delay", path: requestPath })),
    ...expectedDelays,
  ]);
  expect(diagnosticPaths.filter((requestPath) => requestPath !== "/")).toEqual(expectedPaths);
  expect(result.events.filter((event) => event.kind === "fetch" && event.path === "/")).toHaveLength(
    rootPaths.length + 1,
  );
  expect(rootPaths.length).toBeLessThan(3);
  return expectedDelays;
}

describe("admin API retry", () => {
  it.each(["native timer", "other endpoint"])("admin API retry: observation discriminator - %s", async (source) => {
    const otherPath = "/api/health/ready";
    const fixture = await startAdminRetryServer({
      [authProbePath]: () => ({ transport: "timeout" }),
      [otherPath]: (attempt) => (source === "other endpoint" && attempt === 1 ? { status: 503 } : undefined),
    });
    const result = await runAdminRetrySmoke(fixture, { unrelatedTimer: source === "native timer" });
    expectRetryCount(result, fixture, authProbePath, 3, false);
    const unrelated = source === "native timer";
    expectDiscriminatorObservation(
      result,
      unrelated ? [authProbePath, authProbePath] : [otherPath, authProbePath, authProbePath],
    );
    expect(fixture.requests.filter((request) => request.path === otherPath)).toHaveLength(unrelated ? 1 : 2);
    expect(result.events.filter((event) => event.kind === "fetch" && event.path === otherPath)).toHaveLength(
      unrelated ? 1 : 2,
    );
    expect(result.events.filter((event) => event.kind === "unrelated-timer-fired")).toHaveLength(unrelated ? 1 : 0);
    if (unrelated) {
      const start = result.events.findIndex((event) => event.kind === "unrelated-timer-start");
      expect(result.events[start + 1]).toEqual({ kind: "unlabeled-timer", path: null });
    }
    expect(result.stderr).toContain("timed out after 100ms");
    expect(fixture.sockets.size).toBe(0);

    // Named pre-repair control: keep the CLI result fixed, restore only global counting.
    expect(() =>
      expect(result.events.filter((event) => ["retry-delay", "unlabeled-timer"].includes(event.kind))).toHaveLength(2),
    ).toThrow(/length of 2 but got/);

    for (const change of ["extra", "missing"]) {
      const events = [...result.events];
      const index = events.findIndex((event) => event.kind === "retry-delay" && event.path === authProbePath);
      events.splice(index, change === "extra" ? 0 : 1, ...(change === "extra" ? [events[index]] : []));
      expect(() => expectRetryCount({ ...result, events }, fixture, authProbePath, 3, false)).toThrow(
        /target retry delays/,
      );
      const lines = result.stderr.split("\n");
      const lineIndex = lines.findIndex(
        (line) => line.includes(`failed for ${fixture.baseUrl}${authProbePath}:`) && line.includes("retrying in 7ms"),
      );
      lines.splice(lineIndex, change === "extra" ? 0 : 1, ...(change === "extra" ? [lines[lineIndex]] : []));
      expect(() => expectRetryCount({ ...result, stderr: lines.join("\n") }, fixture, authProbePath, 3, false)).toThrow(
        /target retry diagnostics/,
      );
    }
  });

  it.each([false, true])(
    "admin API retry: observation discriminator - other endpoint with first root timeout=%s",
    async (rootTimeout) => {
      const otherPath = "/api/health/ready";
      const fixture = await startAdminRetryServer({
        "/": (attempt) => (rootTimeout && attempt === 1 ? { transport: "timeout" } : undefined),
        [otherPath]: (attempt) => (attempt === 1 ? { status: 503 } : undefined),
        [authProbePath]: () => ({ transport: "timeout" }),
      });
      const result = await runAdminRetrySmoke(fixture);
      expectRetryCount(result, fixture, authProbePath, 3, false);
      expect(fixture.requests.filter((request) => request.path === otherPath)).toHaveLength(2);
      expect(result.events.filter((event) => event.kind === "fetch" && event.path === otherPath)).toHaveLength(2);
      const expectedDelays = expectDiscriminatorObservation(result, [otherPath, authProbePath, authProbePath]);
      if (rootTimeout) {
        expect(result.stderr).toContain("admin home timed out after 100ms");
        expect(result.events.find((event) => event.kind === "retry-delay")).toEqual({
          kind: "retry-delay",
          path: "/",
        });
        expect(() =>
          expect(
            result.events.filter((event) => event.kind === "retry-delay"),
            "discriminator removal",
          ).toEqual(expectedDelays),
        ).toThrow(/discriminator removal/);
      }
      expect(fixture.sockets.size).toBe(0);
      console.info(
        "[root-retry-discriminator-proof]",
        JSON.stringify({
          rootTimeout,
          removalControl: rootTimeout ? "rejected by discriminator removal assertion" : "not exercised",
          code: result.code,
          signal: result.signal,
          events: result.events,
          diagnostics: result.stderr,
          requests: fixture.requests.map(({ path: requestPath, method }) => ({ path: requestPath, method })),
        }),
      );
    },
  );

  it("admin API retry: observation discriminator - non-target exhaustion remains a failure", async () => {
    const otherPath = "/api/health/ready";
    const fixture = await startAdminRetryServer({ [otherPath]: () => ({ transport: "timeout" }) });
    const result = await runAdminRetrySmoke(fixture);
    expectRetryCount(result, fixture, otherPath, 3, false);
    expect(result.stderr).toContain("platform API health through admin timed out after 100ms");
    expect(fixture.requests.some((request) => request.path === authProbePath)).toBe(false);
    expect(result.events.some((event) => event.path === authProbePath)).toBe(false);
    expect(fixture.sockets.size).toBe(0);
  });

  it.each([
    { name: "HTML 503", status: 503, contentType: "text/html", succeedsAt: 2 },
    { name: "missing type", status: 200, contentType: null, succeedsAt: 2 },
    { name: "wrong type on last attempt", status: 401, contentType: "text/plain", succeedsAt: 3 },
  ])("admin API retry: transient content — $name", async ({ status, contentType, succeedsAt }) => {
    const fixture = await startAdminRetryServer({
      [authProbePath]: (attempt) => (attempt < succeedsAt ? { status, contentType } : undefined),
    });
    const result = await runAdminRetrySmoke(fixture);
    expectRetryCount(result, fixture, authProbePath, succeedsAt, true);
  });

  it.each([1, 3])("admin API retry: exhaustion — N=%s", async (attempts) => {
    const fixture = await startAdminRetryServer({ [authProbePath]: () => ({ status: 503, contentType: "text/html" }) });
    const result = await runAdminRetrySmoke(fixture, { attempts });
    expectRetryCount(result, fixture, authProbePath, attempts, false);
    expect(result.stderr).toContain("SMOKE-PROBE-AUTH-SESSION /api/auth/session");
    expect(result.stderr).toContain("503 content-type mismatch");
  });

  it.each([false, true])("admin API retry: cold fetch deadline — initialized=%s", async (initializeFetch) => {
    const fixture = await startAdminRetryServer({ [authProbePath]: () => ({ status: 503, contentType: "text/html" }) });
    const result = await runAdminRetrySmoke(fixture, { attempts: 1, initializeFetch, coldFetchDeadline: true });
    if (initializeFetch) {
      expectRetryCount(result, fixture, authProbePath, 1, false);
      expect(result.stderr).toContain("SMOKE-PROBE-AUTH-SESSION /api/auth/session");
      expect(result.stderr).toContain("503 content-type mismatch");
    } else {
      expect(result.code).toBe(1);
      expect(result.signal).toBeNull();
      expect(result.stderr).toContain("admin home timed out after 100ms");
      expect(fixture.requests).toEqual([]);
      expect(result.events.filter((event) => event.kind === "fetch")).toEqual([{ kind: "fetch", path: "/" }]);
      expect(() => expectRetryCount(result, fixture, authProbePath, 1, false)).toThrow(/length of 1 but got/);
    }
    expect(result.events.filter((event) => event.kind === "fetch-initialization")).toEqual([
      { kind: "fetch-initialization", timeoutArmed: !initializeFetch },
    ]);
    expect(fixture.sockets.size).toBe(0);
    console.info(
      "[cold-fetch-deadline-proof]",
      JSON.stringify({
        initializeFetch,
        code: result.code,
        signal: result.signal,
        events: result.events,
        diagnostics: result.stderr,
        requests: fixture.requests.map(({ path: requestPath, method }) => ({ path: requestPath, method })),
      }),
    );
  });

  it.each([
    { topologyMode: "staging", postage: true, count: 15 },
    { topologyMode: "staging", postage: false, count: 14 },
    { topologyMode: "production-platform-disabled", postage: true, count: 6 },
    { topologyMode: "production-platform-disabled", postage: false, count: 6 },
  ])("admin API retry: matrix contract — $topologyMode postage=$postage", async ({ topologyMode, postage, count }) => {
    const fixture = await startAdminRetryServer();
    const result = await runAdminRetrySmoke(fixture, { topologyMode, postage });
    expect(result.code, result.stderr).toBe(0);
    const probes = selectAdminDeployedApiSmokeProbes({ topologyMode, requireFulfillmentPostage: postage });
    expect(probes).toHaveLength(count);
    const apiPaths = new Set(ADMIN_DEPLOYED_API_SMOKE_PROBES.map((probe) => probe.path));
    expect(fixture.requests.filter((request) => apiPaths.has(request.path))).toEqual(
      probes.map((probe) => ({
        path: probe.path,
        method: probe.method,
        accept: probe.accept,
        authorization: `Bearer ${syntheticSessionToken}`,
      })),
    );
    expect(
      result.events.filter((event) => event.kind === "retry-delay"),
      `${result.stderr}\nClassified events: ${JSON.stringify(result.events)}`,
    ).toEqual([]);
    const pagePaths = fixture.requests
      .filter((request) => !request.path.startsWith("/api/"))
      .map((request) => request.path);
    expect(pagePaths).toEqual([
      "/",
      "/commerce/terms/schedules",
      "/commerce/terms/agreements",
      ...selectAdminDeployedPageSmokeRows({ requireFulfillmentPostage: postage }).map((row) => row.path),
    ]);
    expect(result.events.filter((event) => event.kind === "cancel-start").map((event) => event.path)).toEqual(
      probes.map((probe) => probe.path),
    );
  });

  it.each([
    { probeIndex: 0, status: 503, contentType: "application/json; charset=utf-8", accepted: true },
    { probeIndex: 10, status: 503, contentType: "application/json", accepted: false },
    { probeIndex: 11, status: 503, contentType: "application/json", accepted: false },
    { probeIndex: 0, status: 500, contentType: "application/json", accepted: false },
    { probeIndex: 10, status: 200, contentType: "text/csv", accepted: true },
    { probeIndex: 11, status: 200, contentType: "text/event-stream", accepted: true },
    { probeIndex: 12, status: 404, contentType: "application/json", accepted: true },
    { probeIndex: 11, status: 404, contentType: "application/json", accepted: false },
    { probeIndex: 0, status: 200, contentType: "text/csv", accepted: false },
    { probeIndex: 10, status: 200, contentType: "text/event-stream", accepted: false },
    { probeIndex: 11, status: 200, contentType: "text/csv", accepted: false },
  ])(
    "admin API retry: matrix contract — row $probeIndex $status $contentType",
    async ({ probeIndex, status, contentType, accepted }) => {
      const probe = ADMIN_DEPLOYED_API_SMOKE_PROBES[probeIndex];
      const fixture = await startAdminRetryServer({ [probe.path]: () => ({ status, contentType }) });
      const result = await runAdminRetrySmoke(fixture);
      expectRetryCount(result, fixture, probe.path, accepted ? 1 : 3, accepted);
      if (!accepted) expect(result.stderr).toContain(`${probe.id} ${probe.path}`);
    },
  );

  it.each([
    { name: "recovery=true", recovers: true, rootTimeout: false },
    { name: "recovery=false", recovers: false, rootTimeout: false },
    { name: "recovery=true first root timeout=true", recovers: true, rootTimeout: true },
    { name: "recovery=false first root timeout=true", recovers: false, rootTimeout: true },
  ])("admin API retry: body disposal — incomplete rejected HTML $name", async ({ recovers, rootTimeout }) => {
    const streamPath = ADMIN_DEPLOYED_API_SMOKE_PROBES[11].path;
    const fixture = await startAdminRetryServer({
      "/": (attempt) => (rootTimeout && attempt === 1 ? { transport: "timeout" } : undefined),
      [authProbePath]: (attempt) =>
        recovers && attempt === 3 ? undefined : { status: 503, contentType: "text/html", incomplete: true },
      [streamPath]: () => ({ contentType: "text/event-stream", incomplete: true }),
    });
    const result = await runAdminRetrySmoke(fixture);
    expectRetryCount(result, fixture, authProbePath, 3, recovers);
    expectDiscriminatorObservation(result, [authProbePath, authProbePath]);
    const lifecycle = result.events.filter((event) => event.path === authProbePath).map((event) => event.kind);
    expect(lifecycle, `${result.stderr}\nClassified events: ${JSON.stringify(result.events)}`).toEqual([
      "fetch",
      "cancel-start",
      "cancel-end",
      "retry-delay",
      "fetch",
      "cancel-start",
      "cancel-end",
      "retry-delay",
      "fetch",
      "cancel-start",
      "cancel-end",
    ]);
    if (rootTimeout) {
      expect(result.stderr).toContain("admin home timed out after 100ms");
      const undiscriminatedLifecycle = result.events
        .filter((event) => event.path === authProbePath || event.kind === "retry-delay")
        .map((event) => event.kind);
      expect(() => expect(undiscriminatedLifecycle, "body lifecycle discriminator removal").toEqual(lifecycle)).toThrow(
        /body lifecycle discriminator removal/,
      );
    }
    expect(fixture.closedBodies.filter((entry) => entry.path === authProbePath)).toHaveLength(recovers ? 2 : 3);
    if (recovers) {
      const streamStart = result.events.findIndex((event) => event.path === streamPath);
      expect(result.events.slice(streamStart, streamStart + 4)).toEqual([
        { kind: "fetch", path: streamPath },
        { kind: "cancel-start", path: streamPath },
        { kind: "cancel-end", path: streamPath },
        { kind: "fetch", path: ADMIN_DEPLOYED_API_SMOKE_PROBES[12].path },
      ]);
      expect(fixture.closedBodies).toContainEqual({ path: streamPath, attempt: 1 });
    }
    expect(fixture.sockets.size).toBe(0);
    console.info(
      "[body-lifecycle-discriminator-proof]",
      JSON.stringify({
        recovers,
        rootTimeout,
        removalControl: rootTimeout ? "rejected by body lifecycle discriminator removal assertion" : "not exercised",
        code: result.code,
        signal: result.signal,
        events: result.events,
        diagnostics: result.stderr,
        requests: fixture.requests.map(({ path: requestPath, method }) => ({ path: requestPath, method })),
      }),
    );
  });

  it.each([true, false])("admin API retry: body disposal — absent body accepted=%s", async (accepted) => {
    const fixture = await startAdminRetryServer({
      [authProbePath]: () => ({ status: 503, contentType: accepted ? "application/json" : "text/html" }),
    });
    const result = await runAdminRetrySmoke(fixture, { absentBody: true });
    expectRetryCount(result, fixture, authProbePath, accepted ? 1 : 3, accepted);
    expect(result.events.filter((event) => event.kind === "absent-body")).toHaveLength(accepted ? 1 : 3);
  });

  it.each([
    { name: "wrong page type", contentType: "application/json", body: "{}", reason: "instead of HTML" },
    {
      name: "missing page text",
      contentType: "text/html",
      body: "<html></html>",
      reason: "did not include expected text",
    },
  ])("admin API retry: matrix contract — preserves $name failure", async ({ contentType, body, reason }) => {
    const pagePath = "/commerce/terms/schedules";
    const fixture = await startAdminRetryServer({ [pagePath]: () => ({ contentType, body }) });
    const result = await runAdminRetrySmoke(fixture);
    expectRetryCount(result, fixture, pagePath, 1, false);
    expect(result.stderr).toContain(reason);
    expect(fixture.requests.some((request) => request.path === authProbePath)).toBe(false);
    expect(result.events.some((event) => event.kind === "cancel-start" && event.path === pagePath)).toBe(false);
  });

  it("asks for every signed-in read as the signed-in admin, after the probes", async () => {
    const fixture = await startAdminRetryServer();
    const result = await runAdminRetrySmoke(fixture);
    expect(result.code, result.stderr).toBe(0);
    expect(fixture.requests.slice(-ADMIN_DEPLOYED_SIGNED_IN_READS.length)).toEqual(
      ADMIN_DEPLOYED_SIGNED_IN_READS.map((read) => ({
        path: read.path,
        method: "GET",
        accept: "application/json",
        authorization: `Bearer ${syntheticSessionToken}`,
      })),
    );
  });

  describe("when the platform admin belongs to more than one account", () => {
    const signInPath = "/api/auth/password-sign-in";
    const platformMembership = { accountId: "acc_platform", roleKey: "platform-admin", status: "active" };
    const sellerMembership = { accountId: "acc_seller", roleKey: "owner", status: "active" };
    const selectionRequired = (memberships) => ({
      body: JSON.stringify({ type: "account-selection-required", selectionToken: "synthetic-selection", memberships }),
    });

    it("signs in to the platform-admin account", async () => {
      const fixture = await startAdminRetryServer({
        [signInPath]: (attempt) =>
          attempt === 1 ? selectionRequired([sellerMembership, platformMembership]) : undefined,
      });
      const chosen = [];
      fixture.server.prependListener("request", (request) => {
        if (request.url !== signInPath) return;
        let body = "";
        request.on("data", (chunk) => (body += chunk));
        request.on("end", () => chosen.push(JSON.parse(body).accountId));
      });
      const result = await runAdminRetrySmoke(fixture);
      expect(result.code, result.stderr).toBe(0);
      expect(chosen).toEqual([undefined, "acc_platform"]);
      expect(fixture.requests.at(-1).authorization).toBe(`Bearer ${syntheticSessionToken}`);
    });

    it.each([
      { count: 0, memberships: [sellerMembership] },
      { count: 2, memberships: [platformMembership, { ...platformMembership, accountId: "acc_other" }] },
    ])("fails without choosing when $count memberships are platform-admin", async ({ count, memberships }) => {
      const fixture = await startAdminRetryServer({ [signInPath]: () => selectionRequired(memberships) });
      const result = await runAdminRetrySmoke(fixture);
      expectRetryCount(result, fixture, signInPath, 1, false);
      expect(result.stderr).toContain(`${count} memberships are platform-admin, expected exactly 1.`);
      expect(result.stderr).not.toContain("synthetic-selection");
    });

    it("fails when naming the account still starts no session", async () => {
      const fixture = await startAdminRetryServer({ [signInPath]: () => selectionRequired([platformMembership]) });
      const result = await runAdminRetrySmoke(fixture);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("admin sign-in did not return a session token.");
      expect(fixture.requests.filter((request) => request.path === signInPath)).toHaveLength(2);
    });
  });

  it("asks for no signed-in read where production has no marketplace platform", async () => {
    const fixture = await startAdminRetryServer();
    const result = await runAdminRetrySmoke(fixture, { topologyMode: "production-platform-disabled" });
    expect(result.code, result.stderr).toBe(0);
    const paths = new Set(fixture.requests.map((request) => request.path));
    expect(ADMIN_DEPLOYED_SIGNED_IN_READS.filter((read) => paths.has(read.path))).toEqual([]);
  });

  it.each(ADMIN_DEPLOYED_SIGNED_IN_READS)("fails when $path does not recognize the session", async ({ id, path }) => {
    const fixture = await startAdminRetryServer({ [path]: () => ({ status: 401, contentType: "application/json" }) });
    const result = await runAdminRetrySmoke(fixture);
    expectRetryCount(result, fixture, path, 3, false);
    expect(result.stderr).toContain(`${id} ${path}`);
  });

  it("fails when a signed-in read succeeds without its answer", async () => {
    const [{ id, path, answerKey }] = ADMIN_DEPLOYED_SIGNED_IN_READS;
    const fixture = await startAdminRetryServer({ [path]: () => ({ body: "null" }) });
    const result = await runAdminRetrySmoke(fixture);
    expectRetryCount(result, fixture, path, 1, false);
    expect(result.stderr).toContain(`${id} ${path} did not answer with '${answerKey}'.`);
  });

  it("admin API retry: body disposal — cancellation rejection cannot yield success", async () => {
    const fixture = await startAdminRetryServer({
      [authProbePath]: (attempt) =>
        attempt === 1 ? { status: 503, contentType: "text/html", incomplete: true } : undefined,
    });
    const result = await runAdminRetrySmoke(fixture, { cancellationFailure: true });
    expectRetryCount(result, fixture, authProbePath, 1, false);
    expect(result.stderr).toContain("503: response body cancellation failed");
    expect(result.stderr).not.toContain("synthetic-cleanup-secret");
    expect(fixture.sockets.size).toBe(0);
  });

  it.each([
    { transport: "network", recovers: true },
    { transport: "network", recovers: false },
    { transport: "timeout", recovers: true },
    { transport: "timeout", recovers: false },
  ])("admin API retry: transport failure — $transport recovery=$recovers", async ({ transport, recovers }) => {
    const fixture = await startAdminRetryServer({
      [authProbePath]: (attempt) => (recovers && attempt === 3 ? undefined : { transport }),
    });
    const result = await runAdminRetrySmoke(fixture);
    expectRetryCount(result, fixture, authProbePath, 3, recovers);
    expect(result.stderr).toContain("SMOKE-PROBE-AUTH-SESSION /api/auth/session");
    expect(result.stderr).toContain(transport === "timeout" ? "timed out after 100ms" : "fetch failed");
    expect(fixture.sockets.size).toBe(0);
  });

  it.each([200, 500, 503])("admin API retry: diagnostics — safe bounded rejection for %s", async (status) => {
    const secret = "synthetic-rejected-secret";
    const fixture = await startAdminRetryServer({
      [authProbePath]: () => ({ status, contentType: `text/${secret}`, statusText: secret, body: secret }),
    });
    const result = await runAdminRetrySmoke(fixture);
    expectRetryCount(result, fixture, authProbePath, 3, false);
    expect(result.stderr).toContain(`${status} ${status === 500 ? "unexpected status" : "content-type mismatch"}`);
    expect(result.stderr).toContain("SMOKE-PROBE-AUTH-SESSION /api/auth/session");
    for (const marker of [secret, syntheticSessionToken, "synthetic-smoke-retry-password"])
      expect(result.stdout + result.stderr).not.toContain(marker);
  });
});

describe("public route smoke workflow composition", () => {
  it("keeps the re-derived caller inventory complete with exact modes", () => {
    const discovered = {};
    for (const relativePath of callerSourceFiles()) {
      const source = readFileSync(path.join(repoRoot, relativePath), "utf8");
      const healthy =
        occurrences(source, /^\s*(?:run:\s*)?pnpm run smoke:platform(?:\s|$)/gm) +
        occurrences(source, /\[\s*"run"\s*,\s*"smoke:platform"\s*,/g);
      const no5xx = occurrences(source, /^\s*boot_smoke public-web(?:\s|$)/gm);
      if (healthy > 0 || no5xx > 0) discovered[relativePath] = { healthy, no5xx };
    }
    expect(discovered).toEqual(expectedCallerInventory);

    const platformSmoke = readFileSync(path.join(repoRoot, "scripts/platform-smoke.mjs"), "utf8");
    const readiness = platformSmoke.indexOf('await expectOk("platform API health through landing"');
    const routeWalk = platformSmoke.indexOf("await smokePublicWebRoutes({");
    expect(readiness).toBeGreaterThanOrEqual(0);
    expect(routeWalk).toBeGreaterThan(readiness);
    expect(platformSmoke.slice(routeWalk, routeWalk + 160)).toContain('mode: "healthy"');

    for (const relativePath of Object.keys(expectedCallerInventory).filter(
      (candidate) => expectedCallerInventory[candidate].no5xx > 0,
    )) {
      const source = readFileSync(path.join(repoRoot, relativePath), "utf8");
      expect(source).toContain("pnpm run smoke:public-web-routes");
      expect(source).toMatch(/--mode no-5xx/);
      expect(source.indexOf("pnpm run smoke:public-web-routes")).toBeGreaterThan(source.indexOf("curl --fail"));
    }
  });

  it("keeps no runner-side public-web boot or no-5xx caller now that the image carries no public-web", () => {
    const workflowFiles = callerSourceFiles().filter((relativePath) => relativePath.startsWith(".github/workflows/"));
    const callers = workflowFiles.flatMap((relativePath) =>
      runnerNo5xxCallers(relativePath, parseWorkflow(relativePath)),
    );
    expect(callers.map(({ relativePath, jobName }) => `${relativePath}:${jobName}`)).toEqual([]);
    for (const relativePath of workflowFiles) {
      const source = readFileSync(path.join(repoRoot, relativePath), "utf8");
      expect(source, relativePath).not.toMatch(/^\s*boot_smoke public-web(?:\s|$)/m);
    }
  });

  it("keeps every deployed caller enforcing and free of swallowed exits", () => {
    for (const [relativePath, counts] of Object.entries(expectedCallerInventory).filter(([filePath]) =>
      filePath.startsWith(".github/workflows/"),
    )) {
      const steps = runSteps(parseWorkflow(relativePath));
      const healthySteps = steps.filter((step) => /^\s*pnpm run smoke:platform(?:\s|$)/m.test(step.run));
      expect(healthySteps, relativePath).toHaveLength(counts.healthy);
      for (const step of healthySteps) {
        expect(step["continue-on-error"], relativePath).not.toBe(true);
        expect(step.run, relativePath).not.toMatch(/pnpm run smoke:platform[^\n]*(?:\|\|\s*true|;\s*exit\s+0)/);
      }
      const bootSteps = steps.filter((step) => /^\s*boot_smoke public-web(?:\s|$)/m.test(step.run));
      expect(bootSteps, relativePath).toHaveLength(counts.no5xx);
      for (const step of bootSteps) {
        expect(step["continue-on-error"], relativePath).not.toBe(true);
        expect(step.run).toContain("return 1");
        expect(step.run).not.toMatch(/pnpm run smoke:public-web-routes[^\n]*(?:\|\|\s*true|;\s*exit\s+0)/);
      }
    }

    const stagingDrill = readFileSync(path.join(repoRoot, "scripts/staging-bootstrap-hook-drill.mjs"), "utf8");
    expect(stagingDrill).toMatch(
      /\["run", "smoke:platform", "--", options\.landingUrl, options\.adminUrl, options\.marketplaceUrl\]/,
    );
    expect(stagingDrill).toMatch(/phase\.status = result\.exitCode === 0 \? "success" : "failure"/);
    expect(stagingDrill).toMatch(
      /const smokeFailures = Object\.values\(record\.phases\)\.filter\(\(phase\) => phase\?\.status === "failure"\)/,
    );
    expect(stagingDrill).toMatch(
      /record\.result = record\.errors\.length === 0 && smokeFailures\.length === 0 && rollbackOk \? "success" : "failure"/,
    );
    expect(stagingDrill).toContain("process.exitCode = passesDrillGate ? 0 : 1");
  });

  it("propagates a real checker exit 1 through platform smoke", async () => {
    const fixture = await startCompositionServer();
    const result = await runPlatformSmoke(fixture.baseUrl);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("[status-5xx] faq (/faq)");
    expect(result.stderr).not.toContain("deliberately broken policy source");
    expect(result.stdout).not.toContain("Platform smoke checks passed.");
  });

  it("makes a changed checker select the required Deploy Preview and Smoke path", () => {
    const scope = classifyChanges({ changedFiles: ["scripts/public-web-route-smoke.mjs"] });
    expect(scope.clusterPreviewRequired).toBe(true);
    expect(scope.localChecksRequired).toBe(true);
    expect(scope.composeSmokeRequired).toBe(false);

    const platformPr = parseWorkflow(".github/workflows/platform-pr.yml");
    const requiredStep = runSteps(platformPr).find((step) =>
      step.run.includes(
        `require_job "Deploy Preview and Smoke" "\${{ needs['preview-deploy-smoke'].result }}" "\${{ needs['change-scope'].outputs.preview_deploy_smoke_required }}"`,
      ),
    );
    expect(requiredStep).toBeDefined();
    expect(requiredStep.run).toContain(
      `require_job "Deploy Preview and Smoke" "\${{ needs['preview-deploy-smoke'].result }}" "\${{ needs['change-scope'].outputs.preview_deploy_smoke_required }}"`,
    );
    expect(requiredStep.run).not.toContain("preview_result=");
    expect(requiredStep.run).not.toContain("preview_required=");
  });

  it.each([
    {
      name: "unrelated script",
      changedFiles: ["scripts/unrelated-maintenance.mjs"],
      reached(scope) {
        return scope.localChecksRequired;
      },
    },
    {
      name: "non-platform workflow",
      changedFiles: [".github/workflows/public-docs-stale-review.yml"],
      reached(scope) {
        return scope.workflowLintRequired;
      },
    },
    {
      name: "documentation",
      changedFiles: ["docs/runbooks/unrelated.md"],
      reached(scope) {
        return scope.docsOnly;
      },
    },
  ])("does not select the route-smoke deploy path for $name", ({ changedFiles, reached }) => {
    withChangedFileEnvironmentCleared(() => {
      const scope = classifyChanges({ changedFiles });
      expect(reached(scope), "the intended negative-control branch was not reached").toBe(true);
      expect(scope.clusterPreviewRequired).toBe(false);
      expect(scope.composeSmokeRequired).toBe(false);
    });
  });
});

describe("platform smoke realtime", () => {
  const ofLanding = { PLATFORM_ADMIN_EMAIL: "", PLATFORM_ADMIN_PASSWORD: "", SMOKE_LANDING_WEB: "absent" };
  it.each([
    { hasRealtime: true, code: 0 },
    { hasRealtime: false, code: 1 },
  ])("ends with $code where a stream that tells an event is there: $hasRealtime", async ({ hasRealtime, code }) => {
    const fixture = await startCompositionServer({ hasRealtime });
    const result = await runPlatformSmoke(fixture.baseUrl, {
      env: {
        ...ofLanding,
        SMOKE_CHECK_ADMIN_SURFACE: "false",
        SMOKE_REQUIRE_REALTIME: "true",
        SMOKE_FETCH_ATTEMPTS: "1",
      },
    });

    expect(result.code, result.stderr).toBe(code);
    expect(fixture.requests).toEqual(["/api/health/ready", "/api/realtime/public/events"]);
    expect(result.stderr.includes("Realtime stream answered 200 text/html")).toBe(!hasRealtime);
  });
});

const landingWebOptOutWorkflows = [
  ".github/workflows/platform-compose-boot-smoke.yml",
  ".github/workflows/platform-ephemeral-verification.yml",
  ".github/workflows/platform-pr.yml",
];

// Only the landing host is in play: admin sign-in and the admin surface are off, so a request for "/" can only be
// the landing home page.
const landingOnlyEnv = {
  PLATFORM_ADMIN_EMAIL: "",
  PLATFORM_ADMIN_PASSWORD: "",
  SMOKE_CHECK_ADMIN_SURFACE: "false",
};

function smokeLandingWebValues(document) {
  return Object.values(document.jobs ?? {}).flatMap((job) => [
    ...(Object.hasOwn(job.env ?? {}, "SMOKE_LANDING_WEB") ? [job.env.SMOKE_LANDING_WEB] : []),
    ...(job.steps ?? []).flatMap((step) =>
      Object.hasOwn(step.env ?? {}, "SMOKE_LANDING_WEB") ? [step.env.SMOKE_LANDING_WEB] : [],
    ),
  ]);
}

describe("platform smoke landing web opt-out", () => {
  it("skips only the landing home page and the public route walk under SMOKE_LANDING_WEB=absent", async () => {
    const fixture = await startCompositionServer();
    const result = await runPlatformSmoke(fixture.baseUrl, {
      env: { ...landingOnlyEnv, SMOKE_LANDING_WEB: "absent" },
    });

    expect(result.code, result.stderr).toBe(0);
    expect(fixture.requests).toEqual(["/api/health/ready"]);
    expect(result.stderr).toContain(
      "Skipping the landing home page and the public route walk; SMOKE_LANDING_WEB is absent.",
    );
    expect(result.stdout).toContain("Platform smoke checks passed.");
  });

  it("still walks the landing home page and the public routes when SMOKE_LANDING_WEB is unset", async () => {
    const fixture = await startCompositionServer();
    const result = await runPlatformSmoke(fixture.baseUrl, { env: landingOnlyEnv });

    expect(result.code).toBe(1);
    expect(fixture.requests.slice(0, 2)).toEqual(["/", "/api/health/ready"]);
    expect(fixture.requests).toContain("/faq");
    expect(result.stderr).toContain("[status-5xx] faq (/faq)");
  });

  it("keeps the native MCP leg under SMOKE_LANDING_WEB=absent", async () => {
    const fixture = await startCompositionServer();
    const result = await runPlatformSmoke(fixture.baseUrl, {
      env: { ...landingOnlyEnv, SMOKE_LANDING_WEB: "absent", SMOKE_REQUIRE_NATIVE_MCP: "true" },
    });

    // The fixture answers /mcp with HTML, so the leg fails; the request proves it ran.
    expect(fixture.requests.slice(0, 2)).toEqual(["/api/health/ready", "/mcp"]);
    expect(fixture.requests).not.toContain("/");
    expect(fixture.requests).not.toContain("/faq");
    expect(result.stderr).not.toContain("[status-5xx]");
    expect(result.code).toBe(1);
  });

  it("keeps the waitlist leg under SMOKE_LANDING_WEB=absent", async () => {
    const fixture = await startCompositionServer();
    const result = await runPlatformSmoke(fixture.baseUrl, {
      env: { ...landingOnlyEnv, SMOKE_LANDING_WEB: "absent", SMOKE_WRITE_WAITLIST: "true" },
    });

    // The fixture returns no commit receipt, so the leg fails; the request proves it ran.
    expect(fixture.requests).toEqual(["/api/health/ready", "/api/public-presence/waitlist"]);
    expect(result.stderr).toContain("waitlist signup did not return");
    expect(result.code).toBe(1);
  });

  it.each([
    { status: "joined", code: 1 },
    { status: "already-joined", code: 0 },
  ])("ends with $code when a waitlist answer without a receipt says $status", async ({ status, code }) => {
    const fixture = await startCompositionServer({ waitlistAnswer: { id: "wls_smoke", version: 1, status } });
    const result = await runPlatformSmoke(fixture.baseUrl, {
      env: { ...landingOnlyEnv, SMOKE_LANDING_WEB: "absent", SMOKE_WRITE_WAITLIST: "true" },
    });

    expect(fixture.requests).toEqual(["/api/health/ready", "/api/public-presence/waitlist"]);
    expect(result.stderr.includes("waitlist signup did not return")).toBe(code === 1);
    expect(result.code, result.stderr).toBe(code);
  });

  it("refuses any other SMOKE_LANDING_WEB value before requesting anything", async () => {
    const fixture = await startCompositionServer();
    const result = await runPlatformSmoke(fixture.baseUrl, {
      env: { ...landingOnlyEnv, SMOKE_LANDING_WEB: "absnet" },
    });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('SMOKE_LANDING_WEB must be "absent" or unset, got "absnet".');
    expect(fixture.requests).toEqual([]);
  });

  it("is set to absent by exactly the preview and Compose Boot Smoke workflows", () => {
    const workflowFiles = callerSourceFiles().filter((relativePath) => relativePath.startsWith(".github/workflows/"));
    const setters = workflowFiles.filter((relativePath) =>
      readFileSync(path.join(repoRoot, relativePath), "utf8").includes("SMOKE_LANDING_WEB"),
    );
    expect(setters).toEqual(landingWebOptOutWorkflows);
    for (const relativePath of setters) {
      const values = smokeLandingWebValues(parseWorkflow(relativePath));
      expect(values.length, relativePath).toBeGreaterThan(0);
      expect(new Set(values), relativePath).toEqual(new Set(["absent"]));
    }

    // Staging and production smoke the real public app, so neither may opt out.
    for (const relativePath of [
      ".github/workflows/platform-production.yml",
      ".github/workflows/platform-staging-admin-smoke.yml",
      ".github/workflows/platform-staging-rollback-drill.yml",
    ]) {
      expect(readFileSync(path.join(repoRoot, relativePath), "utf8"), relativePath).not.toContain("SMOKE_LANDING_WEB");
    }
    const scriptReaders = callerSourceFiles().filter(
      (relativePath) =>
        relativePath.startsWith("scripts/") &&
        readFileSync(path.join(repoRoot, relativePath), "utf8").includes("SMOKE_LANDING_WEB"),
    );
    expect(scriptReaders).toEqual(["scripts/platform-smoke.mjs"]);
  });
});

// Only the admin host is in play: the landing smoke is off, so every request is to the admin origin.
const adminOnlyEnv = {
  PLATFORM_ADMIN_EMAIL: "",
  PLATFORM_ADMIN_PASSWORD: "",
  SMOKE_REQUIRE_LANDING: "false",
};
const signedInAdminEnv = {
  ...adminOnlyEnv,
  PLATFORM_ADMIN_EMAIL: "admin-smoke@chasesets.test",
  PLATFORM_ADMIN_PASSWORD: "synthetic-password",
  // The fixture fails the first API probe; one attempt keeps that failure inside the composition timeout.
  SMOKE_FETCH_ATTEMPTS: "1",
};

function smokeAdminWebValues(document) {
  return Object.values(document.jobs ?? {}).flatMap((job) => [
    ...(Object.hasOwn(job.env ?? {}, "SMOKE_ADMIN_WEB") ? [job.env.SMOKE_ADMIN_WEB] : []),
    ...(job.steps ?? []).flatMap((step) =>
      Object.hasOwn(step.env ?? {}, "SMOKE_ADMIN_WEB") ? [step.env.SMOKE_ADMIN_WEB] : [],
    ),
  ]);
}

describe("platform smoke admin web opt-out", () => {
  it("skips only the admin home under SMOKE_ADMIN_WEB=absent and keeps API health through the admin origin", async () => {
    const fixture = await startCompositionServer();
    const result = await runPlatformSmoke(fixture.baseUrl, { env: { ...adminOnlyEnv, SMOKE_ADMIN_WEB: "absent" } });

    expect(result.code, result.stderr).toBe(0);
    expect(fixture.requests).toEqual(["/api/health/ready"]);
    expect(result.stderr).toContain("Skipping the admin home and admin pages; SMOKE_ADMIN_WEB is absent.");
    expect(result.stdout).toContain("Platform smoke checks passed.");
  });

  it("still checks the admin home when SMOKE_ADMIN_WEB is unset", async () => {
    const fixture = await startCompositionServer();
    const result = await runPlatformSmoke(fixture.baseUrl, { env: adminOnlyEnv });

    expect(result.code, result.stderr).toBe(0);
    expect(fixture.requests).toEqual(["/", "/api/health/ready"]);
  });

  it("keeps the signed-in admin API probes and skips only the admin pages under SMOKE_ADMIN_WEB=absent", async () => {
    const fixture = await startCompositionServer({ adminSignIn: true });
    const result = await runPlatformSmoke(fixture.baseUrl, { env: { ...signedInAdminEnv, SMOKE_ADMIN_WEB: "absent" } });

    // The fixture answers the API probes with HTML, so the first probe fails; its request proves the probes ran.
    expect(result.code).toBe(1);
    expect(fixture.requests.slice(0, 2)).toEqual(["/api/health/ready", "/api/auth/password-sign-in"]);
    expect(fixture.requests.length).toBeGreaterThan(2);
    for (const request of fixture.requests) expect(request).toMatch(/^\/api\//);
  });

  it("signs in once the administrator is known, with no more tries than Auth counts", async () => {
    const env = { ...signedInAdminEnv, SMOKE_ADMIN_WEB: "absent", SMOKE_FETCH_ATTEMPTS: "24" };
    const signInsOf = (fixture) =>
      fixture.requests.filter((request) => request === "/api/auth/password-sign-in").length;
    const waitsOf = (result) =>
      [...result.stderr.matchAll(/password sign-in attempt \d\/5 failed .* retrying in (\d+)ms/gu)].map(
        ([, ms]) => +ms,
      );

    const known = await startCompositionServer({ adminSignIn: true, refusedSignIns: 4 });
    const late = await runPlatformSmoke(known.baseUrl, { env: { ...env, SMOKE_FETCH_RETRY_DELAY_MS: "5" } });
    expect(signInsOf(known)).toBe(5);
    expect(waitsOf(late)).toEqual([10, 20, 30, 50]);
    expect(known.requests.at(-1)).not.toBe("/api/auth/password-sign-in");

    const unknown = await startCompositionServer({ adminSignIn: true, refusedSignIns: 99 });
    const never = await runPlatformSmoke(unknown.baseUrl, { env: { ...env, SMOKE_FETCH_RETRY_DELAY_MS: "5" } });
    expect(never.code).toBe(1);
    expect(signInsOf(unknown)).toBe(5);
    expect(never.stderr).toContain("password sign-in failed for");
  });

  it("still requests the admin pages after sign-in when SMOKE_ADMIN_WEB is unset", async () => {
    const fixture = await startCompositionServer({ adminSignIn: true });
    const result = await runPlatformSmoke(fixture.baseUrl, { env: signedInAdminEnv });

    expect(result.code).toBe(1);
    expect(fixture.requests.slice(0, 3)).toEqual(["/", "/api/health/ready", "/api/auth/password-sign-in"]);
    expect(fixture.requests.slice(3).some((request) => !request.startsWith("/api/"))).toBe(true);
  });

  it("refuses any other SMOKE_ADMIN_WEB value before requesting anything", async () => {
    const fixture = await startCompositionServer();
    const result = await runPlatformSmoke(fixture.baseUrl, { env: { ...adminOnlyEnv, SMOKE_ADMIN_WEB: "absnet" } });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('SMOKE_ADMIN_WEB must be "absent" or unset, got "absnet".');
    expect(fixture.requests).toEqual([]);
  });

  it("is set to absent by exactly the preview and Compose Boot Smoke workflows", () => {
    const workflowFiles = callerSourceFiles().filter((relativePath) => relativePath.startsWith(".github/workflows/"));
    const setters = workflowFiles.filter((relativePath) =>
      readFileSync(path.join(repoRoot, relativePath), "utf8").includes("SMOKE_ADMIN_WEB"),
    );
    expect(setters).toEqual(landingWebOptOutWorkflows);
    for (const relativePath of setters) {
      const values = smokeAdminWebValues(parseWorkflow(relativePath));
      expect(values.length, relativePath).toBeGreaterThan(0);
      expect(new Set(values), relativePath).toEqual(new Set(["absent"]));
    }

    // Staging and production smoke the served Corten admin, so neither may opt out.
    for (const relativePath of [
      ".github/workflows/platform-production.yml",
      ".github/workflows/platform-staging-admin-smoke.yml",
      ".github/workflows/platform-staging-rollback-drill.yml",
    ]) {
      expect(readFileSync(path.join(repoRoot, relativePath), "utf8"), relativePath).not.toContain("SMOKE_ADMIN_WEB");
    }
    const scriptReaders = callerSourceFiles().filter(
      (relativePath) =>
        relativePath.startsWith("scripts/") &&
        readFileSync(path.join(repoRoot, relativePath), "utf8").includes("SMOKE_ADMIN_WEB"),
    );
    expect(scriptReaders).toEqual(["scripts/platform-smoke.mjs"]);
  });
});

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createKubernetesClient,
  main,
  parseDeploymentList,
  parseQuiesceOptions,
  runQuiescedBootstrap,
  spawnShellCommand,
} from "../infrastructure/helm/platform/scripts/bootstrap-quiesce.mjs";

const ownerKey = "chase-sets.com/quiesce-owner";
const pauseKey = "autoscaling.keda.sh/paused-replicas";
describe("the hook's ownership", () => {
  it("passes the full parsed CLI options to the Kubernetes client", async () => {
    const createClient = vi.fn(() => ({ synthetic: true }));
    const run = vi.fn(async (options) => {
      expect(options.kubernetes).toEqual({ synthetic: true });
      expect(options.spawnCommand).toBeInstanceOf(Function);
      return 0;
    });
    const setExitCode = vi.fn();
    await main({
      argv: ["node", "bootstrap-quiesce.mjs", "--", "true"],
      env: {
        CHASE_SETS_QUIESCE_MODE: "helm-hook",
        CHASE_SETS_QUIESCE_OWNER: "helm-hook:synthetic-pod",
        CHASE_SETS_QUIESCE_DEPLOYMENTS: "worker",
      },
      createClient,
      run,
      spawn: vi.fn(),
      log: vi.fn(),
      setExitCode,
    });
    expect(createClient).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: "helm-hook",
        owner: "helm-hook:synthetic-pod",
        deployments: ["worker"],
        command: ["true"],
      }),
    );
    expect(setExitCode).toHaveBeenCalledWith(0);
  });

  it.each([
    ["another mode", "scenario-seed", "scenario-seed:synthetic-job", "Unknown quiesce mode."],
    ["no owner", "helm-hook", undefined, "Helm hook requires a helm-hook:<pod> owner."],
    ["another's name", "helm-hook", "scenario-seed:synthetic-job", "Helm hook requires a helm-hook:<pod> owner."],
  ])("refuses %s before anything is paused", async (_label, mode, owner, message) => {
    const pauseScaledObject = vi.fn();
    const readScale = vi.fn();
    const spawn = vi.fn();
    await expect(
      main({
        argv: ["node", "bootstrap-quiesce.mjs", "--", "true"],
        env: {
          CHASE_SETS_QUIESCE_MODE: mode,
          CHASE_SETS_QUIESCE_OWNER: owner,
          CHASE_SETS_QUIESCE_DEPLOYMENTS: "worker",
        },
        createClient: () => ({ readScale, pauseScaledObject }),
        spawn,
        log: vi.fn(),
        setExitCode: vi.fn(),
      }),
    ).rejects.toThrow(message);
    for (const call of [readScale, pauseScaledObject, spawn]) expect(call).not.toHaveBeenCalled();
  });

  it("takes over a pause another owner left, and clears both annotations when it ends", async () => {
    const ownerKey = "chase-sets.com/quiesce-owner";
    const pauseKey = "autoscaling.keda.sh/paused-replicas";
    const annotations = { [ownerKey]: "helm-hook:earlier", [pauseKey]: "0" };
    const kubernetes = createKubernetesClient({
      namespace: "test",
      host: "synthetic.invalid",
      token: "synthetic",
      ca: "synthetic",
      request: async (method, path, body) => {
        if (method === "PATCH" && path.includes("/scaledobjects/"))
          Object.assign(annotations, body.metadata.annotations);
        if (path.includes("/pods?")) return { items: [] };
        return { spec: { replicas: 0, selector: { matchLabels: { app: "worker" } } }, status: {} };
      },
    });
    const result = await runQuiescedBootstrap({
      mode: "helm-hook",
      owner: "helm-hook:pod",
      deployments: ["worker"],
      command: ["true"],
      timeoutMs: 1000,
      pollIntervalMs: 1,
      kubernetes,
      log: vi.fn(),
      spawnCommand: async () => {
        expect(annotations).toEqual({ [ownerKey]: "helm-hook:pod", [pauseKey]: "0" });
        return 0;
      },
    });
    expect(result).toBe(0);
    expect(annotations).toEqual({ [ownerKey]: null, [pauseKey]: null });
  });
});

describe("Kubernetes replica wait diagnostics", () => {
  it("keeps replica timeout diagnostics bounded", async () => {
    vi.useFakeTimers();
    try {
      const request = vi
        .fn()
        .mockResolvedValue({ spec: { replicas: 9 }, status: { replicas: 9, availableReplicas: 9 } })
        .mockResolvedValueOnce({ spec: { replicas: 7 }, status: { replicas: 7, availableReplicas: 7 } })
        .mockResolvedValueOnce({ spec: { replicas: 0 }, status: { replicas: 2 } });
      const client = createKubernetesClient({
        request,
        namespace: "test",
        host: "synthetic.invalid",
        token: "synthetic",
        ca: "synthetic",
      });
      const result = client
        .waitForReplicas("worker", 0, { timeoutMs: 15, pollIntervalMs: 10 })
        .catch((error) => error.message);
      await vi.advanceTimersByTimeAsync(20);
      expect(await result).toBe(`Timed out waiting for worker to reach 0 replicas.`);
      expect(request.mock.calls).toEqual(
        Array.from({ length: 2 }, () => ["GET", "/apis/apps/v1/namespaces/test/deployments/worker"]),
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a first install's missing deployment", () => {
  async function requestHarness(responseDelayMs) {
    const https = await import("node:https");
    const { EventEmitter } = await import("node:events");
    const request = new EventEmitter();
    request.destroy = vi.fn((error) => {
      request.emit("error", error);
      request.emit("close");
    });
    const requestSpy = vi.spyOn(https.default, "request").mockImplementation((_options, respond) => {
      request.end = () => {
        setTimeout(() => {
          const response = new EventEmitter();
          response.statusCode = 404;
          respond(response);
          response.emit("end");
          request.emit("close");
        }, responseDelayMs);
      };
      return request;
    });
    const parsed = parseQuiesceOptions(["--", "true"], {
      CHASE_SETS_QUIESCE_MODE: "helm-hook",
      CHASE_SETS_QUIESCE_OWNER: "helm-hook:synthetic-pod",
      CHASE_SETS_QUIESCE_DEPLOYMENTS: "worker",
      CHASE_SETS_KUBERNETES_NAMESPACE: "synthetic",
    });
    const kubernetes = createKubernetesClient({
      ...parsed,
      host: "synthetic.invalid",
      token: "synthetic",
      ca: "synthetic",
    });
    const options = { ...parsed, kubernetes, log: vi.fn(), spawnCommand: vi.fn(async () => 0) };
    return { request, requestSpy, options };
  }

  it.each([
    ["T1 late", 2500],
    ["T2 prompt", 0],
  ])("synthetic %s helm-hook 404 skips the missing deployment and spawns", async (_label, responseDelayMs) => {
    vi.useFakeTimers();
    const h = await requestHarness(responseDelayMs);
    try {
      const result = runQuiescedBootstrap(h.options).catch((error) => error);
      await vi.advanceTimersByTimeAsync(responseDelayMs);
      expect(h.request.destroy).not.toHaveBeenCalled();
      expect(await result).toBe(0);
      expect(h.options.log).toHaveBeenCalledWith(
        "Skipping missing deployment worker; first install has no workers to quiesce.",
      );
      expect(h.options.spawnCommand).toHaveBeenCalledOnce();
      expect(h.requestSpy).toHaveBeenCalledOnce();
    } finally {
      h.requestSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});

// The deployed wrapper is POSIX-only. Linux hosted CI executes this real process-tree
// control; Windows still executes every synthetic protocol/request control above.
if (process.platform !== "win32") {
  describe("real command process group", () => {
    it("kills a real grandchild heartbeat on timeout", async () => {
      const directory = mkdtempSync(join(tmpdir(), "seed-group-"));
      const heartbeat = join(directory, "heartbeat");
      const childScript = join(directory, "child.cjs");
      const grandchildScript = join(directory, "grandchild.cjs");
      const pidFile = join(directory, "grandchild.pid");
      writeFileSync(
        grandchildScript,
        `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => fs.appendFileSync(${JSON.stringify(heartbeat)}, 'x'), 20);`,
      );
      writeFileSync(
        childScript,
        `require('node:child_process').spawn(process.execPath, [${JSON.stringify(grandchildScript)}], {stdio: 'ignore'}); setInterval(() => {}, 1000);`,
      );
      try {
        const running = spawnShellCommand([`'${process.execPath}'`, `'${childScript}'`], {
          timeoutMs: 5_000,
        });
        // Two Node processes start before the first heartbeat, which takes seconds on a busy runner.
        await vi.waitFor(() => expect(readFileSync(heartbeat, "utf8").length).toBeGreaterThan(1), { timeout: 30_000 });
        expect(await running).toBe(124);
        const stopped = readFileSync(heartbeat, "utf8");
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(readFileSync(heartbeat, "utf8")).toBe(stopped);
      } finally {
        // Also clean the deliberately surviving descendant in a shell-only-kill mutation run.
        if (existsSync(pidFile)) {
          try {
            process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
          } catch (error) {
            if (error.code !== "ESRCH") throw error;
          }
        }
        rmSync(directory, { recursive: true, force: true });
      }
    });
  });
}

describe("bootstrap quiesce wrapper", () => {
  it("parses target deployments and bootstrap command from env and argv", () => {
    expect(parseDeploymentList(" worker-a,worker-b ,, ")).toEqual(["worker-a", "worker-b"]);

    expect(
      parseQuiesceOptions(["--", "pnpm", "run", "bootstrap"], {
        CHASE_SETS_QUIESCE_DEPLOYMENTS: "platform-worker",
        CHASE_SETS_QUIESCE_TIMEOUT_SECONDS: "45",
        CHASE_SETS_BOOTSTRAP_COMMAND_TIMEOUT_SECONDS: "120",
        CHASE_SETS_QUIESCE_POLL_INTERVAL_MS: "250",
      }),
    ).toMatchObject({
      deployments: ["platform-worker"],
      command: ["pnpm", "run", "bootstrap"],
      timeoutMs: 45_000,
      commandTimeoutMs: 120_000,
      pollIntervalMs: 250,
      restoreOnFailure: true,
      restoreOnSuccess: false,
      ignoreMissingDeployments: true,
    });
  });

  it("pauses KEDA before scaling workers down and resumes it after successful bootstrap", async () => {
    const calls = [];
    const result = await runQuiescedBootstrap({
      deployments: ["release-platform-worker"],
      command: ["pnpm", "bootstrap"],
      timeoutMs: 1000,
      pollIntervalMs: 1,
      restoreOnFailure: true,
      log: async (message) => calls.push(["log", message]),
      kubernetes: fakeKubernetesClient(calls, { "release-platform-worker": 2 }),
      spawnCommand: async (command) => {
        calls.push(["spawn", command]);
        return 0;
      },
    });

    expect(result).toBe(0);
    expect(calls).toEqual([
      ["readScale", "release-platform-worker"],
      ["log", "Quiescing release-platform-worker before bootstrap."],
      ["pauseScaledObject", "release-platform-worker"],
      ["scale", "release-platform-worker", 0],
      ["wait", "release-platform-worker", 0],
      ["waitForNoPods", "release-platform-worker"],
      ["spawn", ["pnpm", "bootstrap"]],
      ["log", "Bootstrap completed; Helm may continue the rollout."],
      ["log", "Resuming KEDA autoscaling for release-platform-worker."],
      ["resumeScaledObject", "release-platform-worker"],
    ]);
  });

  it("resumes KEDA before failing the hook when bootstrap fails", async () => {
    const calls = [];
    const result = await runQuiescedBootstrap({
      deployments: ["release-platform-worker"],
      command: ["pnpm", "bootstrap"],
      timeoutMs: 1000,
      pollIntervalMs: 1,
      restoreOnFailure: true,
      log: async (message) => calls.push(["log", message]),
      kubernetes: fakeKubernetesClient(calls, { "release-platform-worker": 3 }),
      spawnCommand: async () => 17,
    });

    expect(result).toBe(17);
    expect(calls).toContainEqual(["scale", "release-platform-worker", 0]);
    expect(calls).not.toContainEqual(["scale", "release-platform-worker", 3]);
    expect(calls.at(-1)).toEqual(["resumeScaledObject", "release-platform-worker"]);
  });

  it("resumes KEDA when bootstrap times out", async () => {
    const calls = [];
    const result = await runQuiescedBootstrap({
      deployments: ["release-platform-worker"],
      command: ["pnpm", "bootstrap"],
      timeoutMs: 1000,
      commandTimeoutMs: 780_000,
      pollIntervalMs: 1,
      restoreOnFailure: true,
      log: async (message) => calls.push(["log", message]),
      kubernetes: fakeKubernetesClient(calls, { "release-platform-worker": 2 }),
      spawnCommand: async (command, options) => {
        calls.push(["spawn", command, options.timeoutMs]);
        return 124;
      },
    });

    expect(result).toBe(124);
    expect(calls).toContainEqual(["spawn", ["pnpm", "bootstrap"], 780_000]);
    expect(calls).toContainEqual(["log", "Bootstrap failed with exit code 124."]);
    expect(calls.at(-1)).toEqual(["resumeScaledObject", "release-platform-worker"]);
  });

  it("falls back to direct Deployment scaling and restoration without a ScaledObject", async () => {
    const calls = [];
    const result = await runQuiescedBootstrap({
      deployments: ["release-platform-worker"],
      command: ["pnpm", "bootstrap"],
      timeoutMs: 1000,
      pollIntervalMs: 1,
      restoreOnFailure: true,
      log: async (message) => calls.push(["log", message]),
      kubernetes: fakeKubernetesClient(calls, { "release-platform-worker": 2 }, { kedaManaged: false }),
      spawnCommand: async () => 17,
    });

    expect(result).toBe(17);
    expect(calls).toContainEqual(["pauseScaledObject", "release-platform-worker"]);
    expect(calls).toContainEqual([
      "log",
      "No ScaledObject found for release-platform-worker; scaling the Deployment directly.",
    ]);
    expect(calls).toContainEqual(["scale", "release-platform-worker", 0]);
    expect(calls).toContainEqual(["scale", "release-platform-worker", 2]);
    expect(calls.at(-1)).toEqual(["wait", "release-platform-worker", 2]);
    expect(calls).not.toContainEqual(["resumeScaledObject", "release-platform-worker"]);
  });

  it("restores a directly managed worker after a successful bootstrap", async () => {
    const calls = [];
    const result = await runQuiescedBootstrap({
      deployments: ["release-platform-worker"],
      command: ["pnpm", "bootstrap"],
      timeoutMs: 1000,
      pollIntervalMs: 1,
      restoreOnSuccess: true,
      log: async (message) => calls.push(["log", message]),
      kubernetes: fakeKubernetesClient(calls, { "release-platform-worker": 2 }, { kedaManaged: false }),
      spawnCommand: async () => 0,
    });

    expect(result).toBe(0);
    expect(calls).toContainEqual(["scale", "release-platform-worker", 0]);
    expect(calls).toContainEqual(["scale", "release-platform-worker", 2]);
    expect(calls).toContainEqual(["wait", "release-platform-worker", 2]);
  });

  it("skips missing deployments during first install", async () => {
    const calls = [];
    const result = await runQuiescedBootstrap({
      deployments: ["release-platform-worker"],
      command: ["pnpm", "bootstrap"],
      timeoutMs: 1000,
      pollIntervalMs: 1,
      restoreOnFailure: true,
      ignoreMissingDeployments: true,
      log: async (message) => calls.push(["log", message]),
      kubernetes: {
        async readScale(name) {
          calls.push(["readScale", name]);
          throw Object.assign(new Error("not found"), { statusCode: 404 });
        },
        async scaleDeployment(name, replicas) {
          calls.push(["scale", name, replicas]);
        },
        async waitForReplicas(name, replicas) {
          calls.push(["wait", name, replicas]);
        },
      },
      spawnCommand: async (command) => {
        calls.push(["spawn", command]);
        return 0;
      },
    });

    expect(result).toBe(0);
    expect(calls).toEqual([
      ["readScale", "release-platform-worker"],
      ["log", "Skipping missing deployment release-platform-worker; first install has no workers to quiesce."],
      ["spawn", ["pnpm", "bootstrap"]],
      ["log", "Bootstrap completed; Helm may continue the rollout."],
    ]);
  });

  it("tells the bootstrap only the deployments it confirmed have no pod left, without failing on the rest", async () => {
    const calls = [];
    const spawned = [];
    const podsGone = { "release-platform-worker": true, "release-slow-worker": false };
    const result = await runQuiescedBootstrap({
      deployments: [
        "release-platform-worker",
        "release-missing-worker",
        "release-slow-worker",
        "release-hidden-worker",
      ],
      command: ["pnpm", "bootstrap"],
      timeoutMs: 1000,
      pollIntervalMs: 1,
      restoreOnFailure: true,
      ignoreMissingDeployments: true,
      log: async (message) => calls.push(["log", message]),
      kubernetes: {
        ...fakeKubernetesClient(calls, {}),
        async readScale(name) {
          if (name === "release-missing-worker") throw Object.assign(new Error("not found"), { statusCode: 404 });
          return { specReplicas: 1 };
        },
        async waitForNoPods(name, waitOptions) {
          expect(waitOptions.timeoutMs).toBeLessThanOrEqual(1000);
          if (name === "release-hidden-worker") throw new Error("pods is forbidden");
          return podsGone[name];
        },
      },
      spawnCommand: async (command, spawnOptions) => {
        spawned.push(spawnOptions.env);
        return 0;
      },
    });

    expect(result).toBe(0);
    expect(spawned).toEqual([{ CHASE_SETS_QUIESCED_DEPLOYMENTS: "release-platform-worker,release-missing-worker" }]);
    expect(calls).toContainEqual([
      "log",
      "Pods of release-slow-worker may still be running; the bootstrap will not record a worker quiesce.",
    ]);
    expect(calls).toContainEqual(["log", "Could not list pods of release-hidden-worker: pods is forbidden"]);
  });

  it("confirms no pod is left, terminating pods included, by listing the Deployment's selector", async () => {
    const requests = [];
    let podLists = 0;
    const client = (podsFor) =>
      createKubernetesClient({
        namespace: "synthetic",
        host: "kubernetes.invalid",
        token: "synthetic-token",
        ca: "synthetic-ca",
        request: async (method, pathname) => {
          requests.push([method, pathname]);
          if (pathname.includes("/pods?")) {
            podLists += 1;
            return { items: podsFor(podLists) };
          }
          return {
            spec: { selector: { matchLabels: { "app.kubernetes.io/name": "platform-worker", tier: "worker" } } },
            status: { replicas: 0, availableReplicas: 0 },
          };
        },
      });
    const terminating = [{ metadata: { name: "release-platform-worker-terminating" } }];

    await expect(
      client((count) => (count < 3 ? terminating : [])).waitForNoPods("release-platform-worker", {
        timeoutMs: 1000,
        pollIntervalMs: 1,
      }),
    ).resolves.toBe(true);
    expect(podLists).toBe(3);
    expect(requests).toContainEqual([
      "GET",
      "/api/v1/namespaces/synthetic/pods?labelSelector=app.kubernetes.io%2Fname%3Dplatform-worker%2Ctier%3Dworker",
    ]);

    await expect(
      client(() => terminating).waitForNoPods("release-platform-worker", { timeoutMs: 5, pollIntervalMs: 1 }),
    ).resolves.toBe(false);

    const selectorless = createKubernetesClient({
      namespace: "synthetic",
      host: "kubernetes.invalid",
      token: "synthetic-token",
      ca: "synthetic-ca",
      request: async () => ({ spec: {}, status: { replicas: 0, availableReplicas: 0 } }),
    });
    await expect(
      selectorless.waitForNoPods("release-platform-worker", { timeoutMs: 1000, pollIntervalMs: 1 }),
    ).rejects.toThrow("cannot be confirmed terminated");
  });

  describe("finished pods", () => {
    const terminated = { state: { terminated: { exitCode: 137, reason: "ContainerStatusUnknown" } } };
    const running = { state: { running: { startedAt: "2027-01-01T22:32:49Z" } } };
    const evicted = {
      metadata: { name: "release-platform-worker-evicted" },
      spec: { containers: [{ name: "platform-worker" }] },
      status: { phase: "Failed", reason: "Evicted", containerStatuses: [terminated] },
    };
    const withStatus = (status) => ({ ...evicted, status: { ...evicted.status, ...status } });
    const withOther = (kind, status) => ({
      ...withStatus({ [`${kind}Statuses`]: status }),
      spec: { ...evicted.spec, [`${kind}s`]: [{ name: "other" }] },
    });
    const noPodsLeft = (pods) =>
      createKubernetesClient({
        namespace: "synthetic",
        host: "kubernetes.invalid",
        token: "synthetic-token",
        ca: "synthetic-ca",
        request: async (method, pathname) =>
          pathname.includes("/pods?")
            ? { items: pods }
            : { spec: { selector: { matchLabels: { tier: "worker" } } }, status: { replicas: 0 } },
      }).waitForNoPods("release-platform-worker", { timeoutMs: 0, pollIntervalMs: 1 });

    it.each([
      ["an evicted pod", evicted],
      ["a pod that succeeded", withStatus({ phase: "Succeeded" })],
      ["a pod whose init container ended too", withOther("initContainer", [terminated])],
    ])("does not wait for %s", async (_name, pod) => {
      await expect(noPodsLeft([pod])).resolves.toBe(true);
    });

    it.each([
      ["a failed pod with a running container", withStatus({ containerStatuses: [running] })],
      ["a succeeded pod with a running container", withStatus({ phase: "Succeeded", containerStatuses: [running] })],
      ["a failed pod with a waiting container", withStatus({ containerStatuses: [{ state: { waiting: {} } }] })],
      ["a failed pod with a running init container", withOther("initContainer", [running])],
      ["a failed pod that does not report its init container", withOther("initContainer", undefined)],
      ["a failed pod with a running debug container", withOther("ephemeralContainer", [running])],
      ["a failed pod that does not report its debug container", withOther("ephemeralContainer", [])],
      ["a failed pod whose container has no state", withStatus({ containerStatuses: [{}] })],
      ["a failed pod without container statuses", withStatus({ containerStatuses: undefined })],
      ["a failed pod with an empty list of container statuses", withStatus({ containerStatuses: [] })],
      [
        "a failed pod that reports one of two containers",
        { ...evicted, spec: { containers: [{ name: "platform-worker" }, { name: "other" }] } },
      ],
      ["a failed pod that is terminating", { ...evicted, metadata: { deletionTimestamp: "2027-01-02T00:26:00Z" } }],
      ["a running pod", withStatus({ phase: "Running", containerStatuses: [running] })],
      ["a running pod whose container ended", withStatus({ phase: "Running" })],
      ["a pending pod", withStatus({ phase: "Pending", containerStatuses: undefined })],
      ["a pod on a lost node", withStatus({ phase: "Unknown" })],
      ["a pod without a status", { ...evicted, status: undefined }],
      ["nothing readable", null],
    ])("still waits for %s", async (_name, pod) => {
      await expect(noPodsLeft([evicted, pod])).resolves.toBe(false);
    });
  });

  it("requires at least one deployment and a bootstrap command", async () => {
    await expect(
      runQuiescedBootstrap({
        deployments: [],
        command: ["pnpm"],
      }),
    ).rejects.toThrow("CHASE_SETS_QUIESCE_DEPLOYMENTS");

    await expect(
      runQuiescedBootstrap({
        deployments: ["worker"],
        command: [],
      }),
    ).rejects.toThrow("Bootstrap command is required");
  });
});

function fakeKubernetesClient(calls, replicasByDeployment, options = {}) {
  const kedaManaged = options.kedaManaged ?? true;

  return {
    async readScale(name) {
      calls.push(["readScale", name]);
      return { specReplicas: replicasByDeployment[name] ?? 0 };
    },
    async scaleDeployment(name, replicas) {
      calls.push(["scale", name, replicas]);
    },
    async pauseScaledObject(name) {
      calls.push(["pauseScaledObject", name]);
      return kedaManaged;
    },
    async resumeScaledObject(name) {
      calls.push(["resumeScaledObject", name]);
      return kedaManaged;
    },
    async waitForReplicas(name, replicas) {
      calls.push(["wait", name, replicas]);
    },
    async waitForNoPods(name) {
      calls.push(["waitForNoPods", name]);
      return true;
    },
  };
}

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
  changeSeedOwnership,
  spawnShellCommand,
  QUIESCE_PROTOCOL_VERSION,
} from "../infrastructure/helm/platform/scripts/bootstrap-quiesce.mjs";

const ownerKey = "chase-sets.com/quiesce-owner";
const pauseKey = "autoscaling.keda.sh/paused-replicas";
function ownershipHarness(annotations = {}) {
  let version = 1;
  const state = { metadata: { resourceVersion: String(version), annotations } };
  const calls = [];
  const take = (owner) => {
    state.metadata = { resourceVersion: String(++version), annotations: { [ownerKey]: owner, [pauseKey]: "0" } };
  };
  const kubernetes = {
    readScaledObject: vi.fn(async () => structuredClone(state)),
    patchScaledObject: vi.fn(async (_name, patch) => {
      if (patch.metadata.resourceVersion !== state.metadata.resourceVersion) {
        throw Object.assign(new Error("Conflict"), { statusCode: 409 });
      }
      calls.push(patch);
      state.metadata.resourceVersion = String(++version);
      for (const [key, value] of Object.entries(patch.metadata.annotations)) {
        if (value === null) delete state.metadata.annotations[key];
        else state.metadata.annotations[key] = value;
      }
    }),
    readScale: async () => ({ specReplicas: 3 }),
    scaleDeployment: vi.fn(async () => {}),
    waitForReplicas: async () => {},
    waitForNoPods: vi.fn(async () => true),
    pauseScaledObject: async (_name, owner) => {
      take(owner);
      return true;
    },
    resumeScaledObject: async () => {
      state.metadata.annotations = {};
      state.metadata.resourceVersion = String(++version);
    },
  };
  const log = vi.fn();
  const options = {
    mode: "scenario-seed",
    owner: "scenario-seed:synthetic-job",
    deployments: ["worker"],
    command: ["true"],
    timeoutMs: 1000,
    pollIntervalMs: 2000,
    kubernetes,
    log,
    spawnCommand: vi.fn(async () => 0),
  };
  return { state, calls, take, kubernetes, options, log };
}

describe("owner-fenced seed yield", () => {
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
        CHASE_SETS_QUIESCE_MODE: "scenario-seed",
        CHASE_SETS_QUIESCE_OWNER: "scenario-seed:synthetic-job",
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
        mode: "scenario-seed",
        owner: "scenario-seed:synthetic-job",
        deployments: ["worker"],
        command: ["true"],
      }),
    );
    expect(setExitCode).toHaveBeenCalledWith(0);
  });

  it("exports the capability marker and parses owner mode", () => {
    expect(QUIESCE_PROTOCOL_VERSION).toBe("owner-fenced-seed-yield/v1");
    expect(
      parseQuiesceOptions(["--", "true"], {
        CHASE_SETS_QUIESCE_MODE: "scenario-seed",
        CHASE_SETS_QUIESCE_OWNER: "scenario-seed:job",
      }),
    ).toMatchObject({ mode: "scenario-seed", owner: "scenario-seed:job" });
  });
  it.each([{ [pauseKey]: "0" }, { [ownerKey]: "helm-hook:pod" }, { [ownerKey]: "scenario-seed:stale" }])(
    "refuses any existing pause or owner before spawn: %j",
    async (annotations) => {
      const h = ownershipHarness(annotations);
      expect(await runQuiescedBootstrap(h.options)).toBe(75);
      expect(h.options.spawnCommand).not.toHaveBeenCalled();
      expect(h.calls).toEqual([]);
      expect(h.log).toHaveBeenCalledWith("scenario-seed result=refused");
    },
  );
  it.each([404, 403, 500])("refuses missing/unreadable carrier (%s)", async (statusCode) => {
    const h = ownershipHarness();
    h.kubernetes.readScaledObject.mockRejectedValue(Object.assign(new Error("unreadable"), { statusCode }));
    expect(await runQuiescedBootstrap(h.options)).toBe(75);
    expect(h.options.spawnCommand).not.toHaveBeenCalled();
  });
  it.each([0, 17, 124])("CAS-resumes normal seed completion with exit %s, never restoring replicas", async (code) => {
    const h = ownershipHarness();
    h.options.spawnCommand.mockResolvedValue(code);
    expect(await runQuiescedBootstrap(h.options)).toBe(code);
    expect(h.state.metadata.annotations).toEqual({});
    expect(h.calls).toHaveLength(2);
    expect(h.kubernetes.scaleDeployment).not.toHaveBeenCalled();
  });
  it.each(["gone", "remaining", "unreadable"])(
    "records a scenario-seed worker quiesce only after confirmed pod drain: %s",
    async (state) => {
      const h = ownershipHarness();
      if (state === "unreadable") h.kubernetes.waitForNoPods.mockRejectedValue(new Error("pod list unavailable"));
      else h.kubernetes.waitForNoPods.mockResolvedValue(state === "gone");
      expect(await runQuiescedBootstrap(h.options)).toBe(0);
      expect(h.kubernetes.waitForNoPods).toHaveBeenCalledWith(
        "worker",
        expect.objectContaining({ timeoutMs: expect.any(Number), pollIntervalMs: 2000 }),
      );
      expect(h.options.spawnCommand).toHaveBeenCalledWith(
        ["true"],
        expect.objectContaining({ env: { CHASE_SETS_QUIESCED_DEPLOYMENTS: state === "gone" ? "worker" : "" } }),
      );
      if (state !== "gone") {
        expect(h.log).toHaveBeenCalledWith(
          "Pods of worker may still be running; the bootstrap will not record a worker quiesce.",
        );
      }
    },
  );
  it("re-reads an acquisition conflict and never overwrites the arriving hook", async () => {
    const h = ownershipHarness();
    h.kubernetes.patchScaledObject.mockImplementationOnce(async () => {
      h.take("helm-hook:arrived");
      throw Object.assign(new Error("Conflict"), { statusCode: 409 });
    });
    expect(await runQuiescedBootstrap(h.options)).toBe(75);
    expect(h.options.spawnCommand).not.toHaveBeenCalled();
    expect(h.state.metadata.annotations[ownerKey]).toBe("helm-hook:arrived");
  });
  it("seed finally observes 409 then foreign owner and never resumes the hook", async () => {
    const h = ownershipHarness();
    h.options.spawnCommand.mockImplementation(async () => {
      h.kubernetes.patchScaledObject.mockImplementationOnce(async () => {
        h.take("helm-hook:arrived");
        throw Object.assign(new Error("Conflict"), { statusCode: 409 });
      });
      return 0;
    });
    expect(await runQuiescedBootstrap(h.options)).toBe(76);
    expect(h.state.metadata.annotations).toEqual({ [ownerKey]: "helm-hook:arrived", [pauseKey]: "0" });
    expect(h.calls).toHaveLength(1);
  });
  it("the CAS double rejects an unconditional resume mutant", async () => {
    const h = ownershipHarness({ [ownerKey]: "helm-hook:pod", [pauseKey]: "0" });
    await expect(
      h.kubernetes.patchScaledObject("worker", {
        metadata: { annotations: { [pauseKey]: null, [ownerKey]: null } },
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await changeSeedOwnership(h.kubernetes, "worker", "scenario-seed:job", "release")).toBe(false);
  });
  it("hook takes stale seed ownership unconditionally and clears both on exit", async () => {
    const h = ownershipHarness({ [ownerKey]: "scenario-seed:stale", [pauseKey]: "0" });
    await runQuiescedBootstrap({
      ...h.options,
      mode: "helm-hook",
      owner: "helm-hook:pod",
      spawnCommand: async () => {
        expect(h.state.metadata.annotations[ownerKey]).toBe("helm-hook:pod");
        return 0;
      },
    });
    expect(h.state.metadata.annotations).toEqual({});
    expect(h.kubernetes.readScaledObject).not.toHaveBeenCalled();
  });
  it.each(["hook", "unreadable", "stalled-request"])(
    "kills during %s within the bounded ownership window",
    async (loss) => {
      vi.useFakeTimers();
      const h = ownershipHarness();
      let started;
      let commandSignal;
      const ready = new Promise((resolve) => {
        started = resolve;
      });
      h.options.spawnCommand.mockImplementation(async (_command, { signal }) => {
        commandSignal = signal;
        started();
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        return 76;
      });
      try {
        const running = runQuiescedBootstrap(h.options);
        await ready;
        if (loss === "hook") h.take("helm-hook:pod");
        else
          h.kubernetes.readScaledObject.mockImplementation(async () => {
            if (loss === "stalled-request") await new Promise((resolve) => setTimeout(resolve, 2000));
            throw new Error("unreadable");
          });
        await vi.advanceTimersByTimeAsync(loss === "hook" ? 4000 : 6000);
        expect(commandSignal.aborted).toBe(true);
        // Killing meets the deadline even if the final bounded GET has not settled.
        await vi.advanceTimersByTimeAsync(2000);
        expect(await running).toBe(76);
        expect(h.calls).toHaveLength(1);
        expect(h.log).toHaveBeenCalledWith("scenario-seed result=preempted");
      } finally {
        vi.useRealTimers();
      }
    },
  );
  it("bounds real Kubernetes requests, including an unresponsive server, to two seconds", async () => {
    const https = await import("node:https");
    const { EventEmitter } = await import("node:events");
    const request = new EventEmitter();
    request.end = () => {};
    request.destroy = (error) => {
      request.emit("error", error);
      request.emit("close");
    };
    const spy = vi.spyOn(https.default, "request").mockReturnValue(request);
    vi.useFakeTimers();
    try {
      const client = createKubernetesClient({
        mode: "scenario-seed",
        host: "synthetic.invalid",
        namespace: "test",
        token: "synthetic",
        ca: "synthetic",
      });
      const result = expect(client.readScaledObject("worker")).rejects.toThrow("2000ms");
      await vi.advanceTimersByTimeAsync(2000);
      await result;
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe("Kubernetes replica wait diagnostics", () => {
  it.each([
    ["the worker is still desired", { generation: 12 }, { replicas: 1 }, { observedGeneration: 12 }],
    ["the scale-down is unobserved", { generation: 12 }, { replicas: 0 }, { observedGeneration: 11 }],
    ["the generation is missing", {}, { replicas: 0 }, {}],
    ["the desired count is missing", { generation: 12 }, {}, { observedGeneration: 12 }],
  ])("waits for current zero replicas when %s", async (_reason, metadata, spec, status) => {
    vi.useFakeTimers();
    try {
      const request = vi
        .fn()
        .mockResolvedValueOnce({ metadata, spec, status })
        .mockResolvedValue({ metadata: { generation: 13 }, spec: { replicas: 0 }, status: { observedGeneration: 13 } });
      const client = createKubernetesClient({
        mode: "scenario-seed",
        request,
        namespace: "test",
        host: "synthetic.invalid",
        token: "synthetic",
        ca: "synthetic",
      });

      const result = client.waitForReplicas("worker", 0, { timeoutMs: 20, pollIntervalMs: 10 });
      await vi.advanceTimersByTimeAsync(10);
      await expect(result).resolves.toBeUndefined();
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    [
      "scenario-seed",
      {
        metadata: { generation: 12 },
        spec: { replicas: 3 },
        status: { replicas: 2, availableReplicas: 1, observedGeneration: 12 },
      },
      " Last Deployment observation: desired=3, reported=2, available=1, generation=12, observedGeneration=12.",
    ],
    [
      "scenario-seed",
      {
        metadata: { generation: 12 },
        spec: { replicas: 0 },
        status: { replicas: 2, availableReplicas: 0, observedGeneration: 11 },
      },
      " Last Deployment observation: desired=0, reported=2, available=0, generation=12, observedGeneration=11.",
    ],
    [
      "scenario-seed",
      {
        metadata: { generation: -1, privateAnnotation: "never-log-deployment-data" },
        spec: { replicas: "never-log-deployment-data" },
        status: { replicas: 2, observedGeneration: Number.MAX_SAFE_INTEGER + 1 },
      },
      " Last Deployment observation: desired=unknown, reported=2, available=unknown, generation=unknown, observedGeneration=unknown.",
    ],
    ["helm-hook", { spec: { replicas: 0 }, status: { replicas: 2 } }, ""],
  ])("keeps %s replica timeout diagnostics bounded", async (mode, lastDeployment, suffix) => {
    vi.useFakeTimers();
    try {
      const request = vi
        .fn()
        .mockResolvedValue({ spec: { replicas: 9 }, status: { replicas: 9, availableReplicas: 9 } })
        .mockResolvedValueOnce({ spec: { replicas: 7 }, status: { replicas: 7, availableReplicas: 7 } })
        .mockResolvedValueOnce(lastDeployment);
      const client = createKubernetesClient({
        mode,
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
      expect(await result).toBe(`Timed out waiting for worker to reach 0 replicas.${suffix}`);
      expect(request.mock.calls).toEqual(
        Array.from({ length: 2 }, () => ["GET", "/apis/apps/v1/namespaces/test/deployments/worker"]),
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("scenario-seed drain deadline", () => {
  it.each([
    ["on time", 0, true],
    ["after the deadline", 6, false],
  ])("accepts a zero-replica observation that arrives %s only within the budget", async (_label, lateMs, accepted) => {
    vi.useFakeTimers();
    try {
      const drained = { metadata: { generation: 3 }, spec: { replicas: 0 }, status: { observedGeneration: 3 } };
      const request = vi
        .fn()
        .mockResolvedValueOnce({
          metadata: { generation: 3 },
          spec: { replicas: 1 },
          status: { replicas: 1, observedGeneration: 3 },
        })
        .mockImplementationOnce(() => new Promise((resolve) => setTimeout(() => resolve(drained), lateMs)));
      const client = createKubernetesClient({
        mode: "scenario-seed",
        request,
        namespace: "test",
        host: "synthetic.invalid",
        token: "synthetic",
        ca: "synthetic",
      });
      const result = client.waitForReplicas("worker", 0, { timeoutMs: 12, pollIntervalMs: 10 }).then(
        () => "ready",
        (error) => error.message,
      );
      await vi.advanceTimersByTimeAsync(30);
      expect(await result).toBe(
        accepted
          ? "ready"
          : "Timed out waiting for worker to reach 0 replicas. Last Deployment observation: desired=0, reported=unknown, available=unknown, generation=3, observedGeneration=3.",
      );
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("synthetic mode-specific Kubernetes request deadlines", () => {
  async function requestHarness(mode, responseDelayMs) {
    const https = await import("node:https");
    const { EventEmitter } = await import("node:events");
    const request = new EventEmitter();
    request.destroy = vi.fn((error) => {
      request.emit("error", error);
      request.emit("close");
    });
    const requestSpy = vi.spyOn(https.default, "request").mockImplementation((_options, respond) => {
      request.end = () => {
        if (responseDelayMs === undefined) return;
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
      CHASE_SETS_QUIESCE_MODE: mode,
      CHASE_SETS_QUIESCE_OWNER: `${mode}:synthetic-job`,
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
    const h = await requestHarness("helm-hook", responseDelayMs);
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

  it("synthetic T3 scenario-seed stalled request rejects at 2000ms and refuses before spawn", async () => {
    vi.useFakeTimers();
    const h = await requestHarness("scenario-seed");
    const read = vi.spyOn(h.options.kubernetes, "readScaledObject");
    try {
      const result = runQuiescedBootstrap(h.options);
      await vi.advanceTimersByTimeAsync(1999);
      expect(h.request.destroy).not.toHaveBeenCalled();
      expect(h.options.log).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(h.request.destroy).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ message: "Kubernetes request timed out after 2000ms." }),
      );
      await expect(read.mock.results[0].value).rejects.toThrow("2000ms");
      expect(await result).toBe(75);
      expect(h.options.log).toHaveBeenCalledWith("scenario-seed result=refused");
      expect(h.options.spawnCommand).not.toHaveBeenCalled();
      expect(h.requestSpy).toHaveBeenCalledOnce();
    } finally {
      read.mockRestore();
      h.requestSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});

// The deployed wrapper is POSIX-only. Linux hosted CI executes this real process-tree
// control; Windows still executes every synthetic protocol/request control above.
if (process.platform !== "win32") {
  describe("real command process group", () => {
    it.each(["yield", "timeout"])("kills a real grandchild heartbeat on %s", async (cause) => {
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
      const controller = new AbortController();
      try {
        const running = spawnShellCommand([`'${process.execPath}'`, `'${childScript}'`], {
          signal: controller.signal,
          // No limit on yield: the limit also kills the group, and would hide an abort that does not.
          timeoutMs: cause === "timeout" ? 5_000 : undefined,
        });
        // Two Node processes start before the first heartbeat, which takes seconds on a busy runner.
        await vi.waitFor(() => expect(readFileSync(heartbeat, "utf8").length).toBeGreaterThan(1), { timeout: 30_000 });
        if (cause === "yield") controller.abort();
        expect(await running).toBe(cause === "yield" ? 76 : 124);
        const stopped = readFileSync(heartbeat, "utf8");
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(readFileSync(heartbeat, "utf8")).toBe(stopped);
      } finally {
        controller.abort();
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

  it("restores a directly managed worker after a successful advisory Job", async () => {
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

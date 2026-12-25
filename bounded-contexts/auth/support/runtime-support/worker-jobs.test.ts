import type { WorkerHostRuntime } from "@chase-sets/platform-runtime/worker";
import { afterEach, describe, expect, it, vi } from "vitest";

const { senderOptions } = vi.hoisted(() => ({ senderOptions: vi.fn() }));

vi.mock("../ucp-support/agent-webhooks/agent-webhook-dispatcher", async (importOriginal) => {
  const original = await importOriginal<typeof import("../ucp-support/agent-webhooks/agent-webhook-dispatcher")>();
  return {
    ...original,
    createPinnedAgentWebhookSender: (options: Parameters<typeof original.createPinnedAgentWebhookSender>[0]) => {
      senderOptions(options);
      return original.createPinnedAgentWebhookSender(options);
    },
  };
});

import { createAgentWebhookDispatchRunners } from "./worker-jobs";

function runtimeWithAuth(): WorkerHostRuntime {
  const fail = () => {
    throw new Error("runner registration must not query the database");
  };
  return {
    mountedContexts: [{ contextName: "auth", services: {}, pool: { query: fail, connect: fail } }],
    services: {},
    projectionGroups: [],
    subscriptionRunners: [],
  } as unknown as WorkerHostRuntime;
}

describe("agent webhook dispatcher wiring", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    senderOptions.mockClear();
  });

  it.each([
    ["production", false],
    ["staging", false],
    ["preview", false],
    ["remote-dev", false],
    ["dev", true],
    ["local", true],
    ["test", true],
  ])("builds the %s sender with loopback callbacks allowed: %s", (environment, allowLoopback) => {
    vi.stubEnv("DEPLOYMENT_ENVIRONMENT", environment);

    const runners = createAgentWebhookDispatchRunners({ runtime: runtimeWithAuth(), config: { workerId: "worker_1" } });

    expect(runners.map((runner) => runner.name)).toEqual(["auth.agent-webhook-dispatcher"]);
    expect(senderOptions).toHaveBeenCalledTimes(1);
    expect(senderOptions).toHaveBeenCalledWith({ allowLoopback });
  });
});

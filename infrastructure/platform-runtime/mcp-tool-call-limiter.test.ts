import { describe, expect, it } from "vitest";
import {
  createMcpToolCallLimiterFromRealtime,
  MCP_PRINCIPAL_BUSY_REASON,
  MCP_TOOL_CALLS_BUSY_REASON,
} from "./mcp-tool-call-limiter";
import { createInMemoryRealtimeStreamLimiter } from "./realtime-stream-limiter";

describe("MCP tool call limiter", () => {
  it("caps concurrent tool calls per principal through the realtime limiter", async () => {
    const limiter = createMcpToolCallLimiterFromRealtime(createInMemoryRealtimeStreamLimiter(), {
      maxConcurrentToolCalls: 3,
      maxConcurrentToolCallsPerPrincipal: 1,
    });

    const first = await limiter.acquire({
      transport: "native-mcp",
      toolName: "inventory.list-import-sources",
      limitKind: "read",
      actorId: "user_1",
      accountId: "account_1",
    });
    const secondSamePrincipal = await limiter.acquire({
      transport: "native-mcp",
      toolName: "inventory.list-import-sources",
      limitKind: "read",
      actorId: "user_1",
      accountId: "account_1",
    });
    const differentPrincipal = await limiter.acquire({
      transport: "native-mcp",
      toolName: "inventory.list-import-sources",
      limitKind: "read",
      actorId: "user_2",
      accountId: "account_2",
    });

    expect(first.allowed).toBe(true);
    expect(secondSamePrincipal).toEqual({
      allowed: false,
      reason: "Too many MCP tool calls are already running for this principal.",
    });
    expect(differentPrincipal.allowed).toBe(true);

    if (first.allowed) {
      await first.lease.release();
    }

    const retried = await limiter.acquire({
      transport: "native-mcp",
      toolName: "inventory.list-import-sources",
      limitKind: "read",
      actorId: "user_1",
      accountId: "account_1",
    });
    expect(retried.allowed).toBe(true);
  });

  it("uses trusted client address for anonymous MCP principals", async () => {
    const limiter = createMcpToolCallLimiterFromRealtime(createInMemoryRealtimeStreamLimiter(), {
      maxConcurrentToolCalls: 3,
      maxConcurrentToolCallsPerPrincipal: 1,
    });

    const first = await limiter.acquire({
      transport: "ucp-mcp",
      toolName: "inventory.list-import-sources",
      limitKind: "read",
      clientAddress: "198.51.100.10",
    });
    const secondSameClient = await limiter.acquire({
      transport: "ucp-mcp",
      toolName: "inventory.list-import-sources",
      limitKind: "read",
      clientAddress: "198.51.100.10",
    });
    const differentClient = await limiter.acquire({
      transport: "ucp-mcp",
      toolName: "inventory.list-import-sources",
      limitKind: "read",
      clientAddress: "198.51.100.11",
    });

    expect(first.allowed).toBe(true);
    expect(secondSameClient).toEqual({
      allowed: false,
      reason: "Too many MCP tool calls are already running for this principal.",
    });
    expect(differentClient.allowed).toBe(true);
  });

  it("does not refuse tool calls because unrelated realtime streams are open", async () => {
    const streams = createInMemoryRealtimeStreamLimiter();
    for (let index = 0; index < 5; index += 1) {
      const stream = await streams.acquire({
        connectionKey: `sse:${index}`,
        maxActiveStreams: 1_000,
        maxActiveStreamsPerConnectionKey: 6,
      });
      expect(stream).not.toBeNull();
    }
    const limiter = createMcpToolCallLimiterFromRealtime(streams, {
      maxConcurrentToolCalls: 3,
      maxConcurrentToolCallsPerPrincipal: 2,
    });

    const call = await limiter.acquire({
      transport: "native-mcp",
      toolName: "catalog.get-scope-coverage",
      limitKind: "read",
      actorId: "user_1",
      accountId: "account_1",
    });

    expect(call.allowed).toBe(true);
  });

  it("caps all tool calls across principals and says which limit refused", async () => {
    const limiter = createMcpToolCallLimiterFromRealtime(createInMemoryRealtimeStreamLimiter(), {
      maxConcurrentToolCalls: 2,
      maxConcurrentToolCallsPerPrincipal: 1,
    });
    const call = (user: string) =>
      limiter.acquire({
        transport: "native-mcp",
        toolName: "catalog.get-scope-coverage",
        limitKind: "read",
        actorId: user,
        accountId: `account_${user}`,
      });

    const first = await call("user_1");
    expect(await call("user_1")).toEqual({ allowed: false, reason: MCP_PRINCIPAL_BUSY_REASON });
    // The principal refusal gave back its MCP-wide slot, so another principal still fits.
    const second = await call("user_2");
    expect(first.allowed && second.allowed).toBe(true);
    expect(await call("user_3")).toEqual({ allowed: false, reason: MCP_TOOL_CALLS_BUSY_REASON });

    if (second.allowed) await second.lease.release();
    expect((await call("user_3")).allowed).toBe(true);
  });

  it("releases its MCP-wide slot when the principal acquisition throws", async () => {
    const streams = createInMemoryRealtimeStreamLimiter();
    let calls = 0;
    const failingPrincipal = {
      acquire: async (request: Parameters<typeof streams.acquire>[0]) => {
        calls += 1;
        if (calls === 2) throw new Error("control database unavailable");
        return streams.acquire(request);
      },
    };
    const limiter = createMcpToolCallLimiterFromRealtime(failingPrincipal, {
      maxConcurrentToolCalls: 1,
      maxConcurrentToolCallsPerPrincipal: 1,
    });
    const request = {
      transport: "native-mcp",
      toolName: "catalog.get-scope-coverage",
      limitKind: "read",
      actorId: "user_1",
      accountId: "account_1",
    } as const;

    await expect(limiter.acquire(request)).rejects.toThrow("control database unavailable");
    expect((await limiter.acquire(request)).allowed).toBe(true);
  });
});

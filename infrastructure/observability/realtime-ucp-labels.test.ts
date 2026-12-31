import { metrics } from "@opentelemetry/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  recordRealtimeAuthorizationRejected,
  recordRealtimeBatchRead,
  recordRealtimeConnectionOpened,
  recordRealtimeMessageSent,
  recordRealtimeReadHub,
  recordRealtimeSyncRequired,
  recordRealtimeWakeWaitEnded,
  recordUcpIdempotencyConflict,
  recordUcpOperationCompleted,
  recordUcpSignedWriteRejected,
} from "./index";

type Labels = Record<string, unknown>;

describe("the labels of the realtime and UCP metrics", () => {
  let recorded: { name: string; labels: Labels }[];

  beforeEach(() => {
    recorded = [];
    const keep = (name: string) => (_value: number, labels?: Labels) => {
      if (labels) recorded.push({ name, labels });
    };
    vi.spyOn(metrics, "getMeter").mockReturnValue({
      createCounter: (name: string) => ({ add: keep(name) }),
      createHistogram: (name: string) => ({ record: keep(name) }),
      createUpDownCounter: (name: string) => ({ add: keep(name) }),
    } as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const labelsOf = (name: string) => recorded.filter((entry) => entry.name === name).map((entry) => entry.labels);
  const topics = (count: number) => Array.from({ length: count }, (_, index) => `account:${index}`);

  it("keep the values the code uses today", () => {
    recordRealtimeConnectionOpened({ storeNames: ["checkout", "ordering"], topics: topics(16) });
    recordRealtimeAuthorizationRejected({ reason: "resource-limit", topics: topics(3) });
    recordRealtimeBatchRead({
      messageCount: 4,
      expiredContextCount: 1,
      storeNames: ["checkout"],
      topicLags: [{ contextName: "platform-operations", topic: "account:acc_1:orders", lag: 2 }],
    });
    recordRealtimeMessageSent({ contextName: "platform-operations", eventKind: "projection.patch", payloadBytes: 10 });
    recordRealtimeSyncRequired({ reason: "cursor-expired", contexts: ["checkout"] });
    recordRealtimeWakeWaitEnded({ result: "wake" });
    recordRealtimeReadHub({ action: "coalesced", topics: topics(2) });
    recordUcpOperationCompleted({ transport: "mcp", operation: "complete_checkout", status: "requires_escalation" });
    recordUcpIdempotencyConflict({ transport: "rest", operation: "create_checkout" });

    expect(labelsOf("chase_sets_realtime_connections_total")).toEqual([{ store_count: 2, topic_count: 16 }]);
    expect(labelsOf("chase_sets_realtime_authorization_rejected_total")).toEqual([
      { reason: "resource-limit", topic_count: 3 },
    ]);
    expect(labelsOf("chase_sets_realtime_batch_messages")).toEqual([{ store_count: 1, expired_context_count: 1 }]);
    expect(labelsOf("chase_sets_realtime_topic_lag")).toEqual([
      { context: "platform-operations", topic_family: "account" },
    ]);
    expect(labelsOf("chase_sets_realtime_messages_total")).toEqual([
      { context: "platform-operations", event_kind: "projection.patch" },
    ]);
    expect(labelsOf("chase_sets_realtime_sync_required_total")).toEqual([
      { context: "checkout", reason: "cursor-expired" },
    ]);
    expect(labelsOf("chase_sets_realtime_wake_waits_total")).toEqual([{ result: "wake" }]);
    expect(labelsOf("chase_sets_realtime_read_hub_total")).toEqual([{ action: "coalesced", topic_count: 2 }]);
    expect(labelsOf("chase_sets_ucp_operations_total")).toEqual([
      { transport: "mcp", operation: "complete_checkout", status: "requires_escalation" },
    ]);
    expect(labelsOf("chase_sets_ucp_idempotency_total")).toEqual([
      { transport: "rest", operation: "create_checkout", result: "conflict" },
    ]);
  });

  it("stop a count that a caller chooses", () => {
    for (const count of [33, 500, 40_000]) {
      recordRealtimeAuthorizationRejected({ reason: "forbidden", topics: topics(count) });
      recordRealtimeConnectionOpened({ storeNames: topics(count), topics: topics(count) });
      recordRealtimeReadHub({ action: "started", topics: topics(count) });
      recordRealtimeBatchRead({ messageCount: 1, expiredContextCount: count, storeNames: topics(count) });
    }

    const counts = recorded.flatMap(({ labels }) =>
      ["topic_count", "store_count", "expired_context_count"].flatMap((label) =>
        label in labels ? [labels[label]] : [],
      ),
    );
    expect(counts).toHaveLength(18);
    expect(new Set(counts)).toEqual(new Set([32]));
  });

  it("are short and plain whatever text they are given", () => {
    const odd = `acc_1 "quoted"\n${"x".repeat(500)}`;
    recordRealtimeAuthorizationRejected({ reason: odd, topics: [] });
    recordRealtimeBatchRead({
      messageCount: 1,
      expiredContextCount: 0,
      storeNames: [],
      topicLags: [{ contextName: odd, topic: `${odd}:rest`, lag: 1 }],
    });
    recordRealtimeMessageSent({ contextName: odd, eventKind: odd, payloadBytes: 1 });
    recordRealtimeSyncRequired({ reason: odd, contexts: [odd], payloadBytes: 1 });
    recordRealtimeWakeWaitEnded({ result: odd });
    recordUcpOperationCompleted({ transport: odd, operation: odd, status: odd });
    recordUcpSignedWriteRejected({ transport: odd, operation: odd, reason: odd });

    const texts = recorded.flatMap(({ labels }) =>
      Object.values(labels).filter((value): value is string => typeof value === "string"),
    );
    expect(texts.length).toBeGreaterThan(12);
    for (const text of texts) {
      expect(text).toMatch(/^[a-zA-Z0-9_.-]{1,80}$/);
    }
  });
});

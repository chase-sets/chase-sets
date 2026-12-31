import { metrics } from "@opentelemetry/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLogger, loadObservabilityConfig } from "./index";

const DROPPED = "chase_sets_observability_log_export_dropped_total";

type Sent = Readonly<{ messages: readonly string[] }>;

describe("the export of log lines", () => {
  let dropped: Record<string, number>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    dropped = {};
    vi.spyOn(metrics, "getMeter").mockReturnValue({
      createCounter: (name: string) => ({
        add: (value: number, attributes?: { reason?: string }) => {
          if (name !== DROPPED) return;
          const reason = attributes?.reason ?? "none";
          dropped[reason] = (dropped[reason] ?? 0) + value;
        },
      }),
      createHistogram: () => ({ record: () => undefined }),
      createUpDownCounter: () => ({ add: () => undefined }),
    } as never);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const logger = (extra: Record<string, string> = {}) =>
    createLogger(
      loadObservabilityConfig({
        OTEL_SERVICE_NAME: "platform-api",
        DEPLOYMENT_ENVIRONMENT: "test",
        OTEL_EXPORTER_OTLP_ENDPOINT: "https://otel.example.test",
        ...extra,
      }),
    );

  /** The collector: `answer` says what each request gets. The requests it was sent are returned. */
  function collector(answer: (signal: AbortSignal) => Promise<Response>) {
    const requests: Sent[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init: { body: string; signal: AbortSignal }) => {
        const records = JSON.parse(init.body).resourceLogs[0].scopeLogs[0].logRecords as {
          body: { stringValue: string };
        }[];
        requests.push({ messages: records.map((record) => JSON.parse(record.body.stringValue).message as string) });
        return answer(init.signal);
      }),
    );
    return requests;
  }

  const accepts = async () => new Response(null, { status: 200 });
  /** Never answers; gives up only when the request is aborted. */
  const hangs = (signal: AbortSignal) =>
    new Promise<Response>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")));
    });

  it("sends the lines of one interval in one request, in order", async () => {
    const requests = collector(accepts);
    const log = logger();

    log.info("one");
    log.info("two", { token: "secret" });
    log.warn("three");
    expect(requests).toEqual([]);

    await vi.advanceTimersByTimeAsync(1_000);

    expect(requests).toEqual([{ messages: ["one", "two", "three"] }]);
    expect(dropped).toEqual({});
  });

  it("sends at once when as many lines wait as it may keep", async () => {
    const requests = collector(accepts);
    const log = logger({ LOG_EXPORT_QUEUE_SIZE: "2" });

    log.info("one");
    log.info("two");

    expect(requests).toEqual([{ messages: ["one", "two"] }]);
  });

  it("sends an error at once, with the lines that wait before it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const requests = collector(accepts);
    const log = logger();

    log.info("before");
    log.error("about to exit");
    expect(requests).toEqual([{ messages: ["before", "about to exit"] }]);

    log.info("after");
    expect(requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(requests[1]).toEqual({ messages: ["after"] });
  });

  it("writes a whole number too large for the log format's integers as a decimal", async () => {
    collector(accepts);

    logger().info("large", { small: 7, large: 1e21 });
    await vi.advanceTimersByTimeAsync(1_000);

    const body = JSON.parse(vi.mocked(fetch).mock.calls[0]?.[1]?.body as string);
    expect(body.resourceLogs[0].scopeLogs[0].logRecords[0].attributes).toEqual(
      expect.arrayContaining([
        { key: "small", value: { intValue: "7" } },
        { key: "large", value: { doubleValue: 1e21 } },
      ]),
    );
  });

  it("keeps a bounded number of lines while the collector hangs, and counts the rest", async () => {
    const requests = collector(hangs);
    const log = logger({ LOG_EXPORT_MAX_IN_FLIGHT: "2", LOG_EXPORT_QUEUE_SIZE: "10" });

    for (let line = 0; line < 1_000; line += 1) {
      log.info(`line ${line}`);
    }

    // Two requests of ten lines are under way and ten more lines wait.
    expect(requests).toHaveLength(2);
    expect(requests.flatMap((request) => request.messages)).toHaveLength(20);
    expect(dropped).toEqual({ queue_full: 970 });

    // A request is given up after a second. Its lines are counted, and the waiting ones are sent.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(dropped).toEqual({ queue_full: 970, failed: 20 });
    expect(requests).toHaveLength(3);
    expect(requests[2]?.messages).toHaveLength(10);
  });

  it("counts the lines of a request the collector refuses", async () => {
    const requests = collector(async () => new Response(null, { status: 429 }));
    const log = logger();

    log.info("one");
    log.info("two");
    await vi.advanceTimersByTimeAsync(1_000);

    expect(requests).toHaveLength(1);
    expect(dropped).toEqual({ rejected: 2 });
  });

  it("counts the lines of a request that cannot be made", async () => {
    collector(async () => {
      throw new TypeError("fetch failed");
    });
    const log = logger();

    log.info("one");
    await vi.advanceTimersByTimeAsync(1_000);

    expect(dropped).toEqual({ failed: 1 });
  });

  it("goes on sending after the collector is back", async () => {
    let up = false;
    const requests = collector(async () => new Response(null, { status: up ? 200 : 503 }));
    const log = logger();

    log.info("lost");
    await vi.advanceTimersByTimeAsync(1_000);
    up = true;
    log.info("kept");
    await vi.advanceTimersByTimeAsync(1_000);

    expect(requests).toEqual([{ messages: ["lost"] }, { messages: ["kept"] }]);
    expect(dropped).toEqual({ rejected: 1 });
  });

  it("sends what waits when the process is about to end with nothing else to do", async () => {
    const requests = collector(accepts);
    const log = logger();

    log.info("last words");
    process.emit("beforeExit", 0);
    await vi.advanceTimersByTimeAsync(0);

    expect(requests).toEqual([{ messages: ["last words"] }]);
    expect(process.listenerCount("beforeExit")).toBe(0);
  });
});

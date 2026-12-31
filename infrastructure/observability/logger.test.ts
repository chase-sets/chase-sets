import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLogger, loadObservabilityConfig, sanitizeLogFields } from "./index";

const made = vi.hoisted(() => ({ directories: [] as string[] }));
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return {
    ...actual,
    mkdirSync: ((...args: Parameters<typeof actual.mkdirSync>) => {
      made.directories.push(String(args[0]));
      return actual.mkdirSync(...args);
    }) as typeof actual.mkdirSync,
  };
});

const quiet = (extra: Record<string, string> = {}) =>
  createLogger(
    loadObservabilityConfig({
      OTEL_SERVICE_NAME: "test-service",
      DEPLOYMENT_ENVIRONMENT: "test",
      OBSERVABILITY_ENABLED: "false",
      ...extra,
    }),
  );

const written = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);

describe("a logger never fails its caller", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("writes a value that contains itself", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const order: Record<string, unknown> = { id: "ord_1", token: "secret" };
    order.lines = [{ order }];

    expect(() => quiet().error("Order failed.", { type: "test.cycle", order })).not.toThrow();

    expect(written(error)).toEqual([
      expect.objectContaining({
        message: "Order failed.",
        type: "test.cycle",
        order: { id: "ord_1", token: "[redacted]", lines: [{ order: "[circular]" }] },
      }),
    ]);
  });

  it("writes one value twice when it is only shared, not nested in itself", () => {
    const shared = { status: "ok", email: "buyer@example.com" };
    expect(sanitizeLogFields({ first: shared, second: [shared] })).toEqual({
      first: { status: "ok", email: "[redacted]" },
      second: [{ status: "ok", email: "[redacted]" }],
    });
  });

  it("cuts a value off that is nested very deeply", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    let deep: unknown = { password: "secret", leaf: true };
    for (let level = 0; level < 20_000; level += 1) {
      deep = level % 2 === 0 ? { inner: deep } : [deep];
    }

    expect(() => quiet().info("Deep.", { deep })).not.toThrow();

    const [line] = log.mock.calls[0] ?? [];
    expect(String(line)).toContain("[truncated]");
    expect(String(line)).not.toContain("secret");
    expect(String(line).length).toBeLessThan(2_000);
  });

  it("writes a number too large for JSON as text", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

    expect(() => quiet().info("Position.", { position: 9_007_199_254_740_993n })).not.toThrow();

    expect(written(log)).toEqual([expect.objectContaining({ message: "Position.", position: "9007199254740993" })]);
  });

  it("still writes the message when a field cannot be read", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const unreadable = {
      get value(): string {
        throw new Error("This field cannot be read.");
      },
    };

    expect(() => quiet().warn("Odd field.", { type: "test.unreadable", unreadable })).not.toThrow();

    expect(written(warn)).toEqual([
      expect.objectContaining({
        level: "warn",
        message: "Odd field.",
        service: "test-service",
        type: "observability.log_fields_unreadable",
      }),
    ]);
  });
});

describe("the log file", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("has its folder made once, and again only after a write failed", () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const root = mkdtempSync(join(tmpdir(), "observability-log-"));
    const folder = join(root, "logs");
    const file = join(folder, "service.log");
    const logger = quiet({ LOG_FILE_PATH: file });
    const makes = () => made.directories.filter((directory) => directory === folder).length;

    try {
      logger.info("one");
      logger.info("two");
      expect(makes()).toBe(1);
      expect(readFileSync(file, "utf8").trim().split("\n")).toHaveLength(2);

      rmSync(folder, { recursive: true });
      expect(() => logger.info("lost")).not.toThrow();
      logger.info("three");
      expect(makes()).toBe(2);
      expect(readFileSync(file, "utf8")).toContain('"message":"three"');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

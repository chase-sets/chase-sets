import { describe, expect, it, vi } from "vitest";
import net from "node:net";
import { createHash } from "node:crypto";
import { Duplex } from "node:stream";
import { listConsumedEventTypes } from "./worker-event-capability";
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import { createProjectionDependencyWaitError, type ContextProjectionGroup } from "@chase-sets/bounded-context-runtime";
import type { PlatformControlPlane, PlatformLease, ProjectionOperationRecord } from "./control-plane";
import { stoppedByWorker } from "./worker-stop";
import {
  categoryHostFingerprint,
  collectProjectionOperationRunners,
  collectWorkerRunners,
  createCategoryProjectionSocket,
  createProjectionSocket,
  HOST_CASCADE_BUDGET,
  hostCascadeBudget,
  hostProjectionName,
  type ProjectionDispatch,
  createDurableJobLaneRunners,
  createProjectionGroupWorkerRunner,
  createWorkerRunnerLeaseName,
  createWorkerRunnerLoop,
  DEFAULT_PROJECTION_TRANSACTION_IDLE_TIMEOUT_MS,
  ProjectionRunnerLeaseUnavailableError,
  tryRunWithRenewedLease,
  type WorkerHolderLifecycleEvent,
  type WorkerRuntimeObserver,
  type WorkerRunner,
} from "./worker";

describe("native projection transport", () => {
  const owner = "native-category-" + "a".repeat(32);
  const frame = `applied ${owner} 9007199254740993 9007199254740994 1\n`;
  const hostLine = "fingerprint v1 build=abc source=catalog\n";
  function socket(projection: "category" | "search" | "allocation" = "category", path = "/private/fixture.sock") {
    const writes: string[] = [];
    const peer = new Duplex({
      allowHalfOpen: true,
      read() {},
      write(chunk: Buffer, _encoding, done) {
        writes.push(chunk.toString());
        done();
      },
    });
    const connect = vi.spyOn(net, "createConnection").mockReturnValue(peer as net.Socket);
    const port =
      projection === "category" ? createCategoryProjectionSocket(path) : createProjectionSocket(path, projection);
    return { connect, peer, writes, port };
  }
  it("keeps a named pipe open after its frame, since a pipe cannot half-close", async () => {
    const { connect, peer, writes, port } = socket("search", "\\\\.\\pipe\\chase-sets-search-" + "0".repeat(32));
    try {
      const pass = port.run(hostLine, new AbortController().signal);
      expect(writes).toEqual(["search.run " + hostLine]);
      // Ending the write side would close the pipe before the receipt comes back.
      expect(peer.writableEnded).toBe(false);
      peer.push(frame.replace("native-category-", "native-search-"));
      peer.push(null);
      await expect(pass).resolves.toMatchObject({ kind: "applied", processed: 1 });
    } finally {
      connect.mockRestore();
    }
    // A port may name its endpoint at each connection.
    const live = socket("category", "/private/first.sock");
    try {
      let current = "/private/first.sock";
      const port = createCategoryProjectionSocket(() => current);
      current = "/private/second.sock";
      void port.probe("live", new AbortController().signal).catch(() => {});
      expect(live.connect).toHaveBeenLastCalledWith({ path: "/private/second.sock", allowHalfOpen: true });
    } finally {
      live.connect.mockRestore();
    }
    // A Unix socket still sends its frame and EOF.
    const unix = socket("search");
    try {
      void unix.port.probe("live", new AbortController().signal).catch(() => {});
      expect(unix.peer.writableEnded).toBe(true);
    } finally {
      unix.connect.mockRestore();
    }
  });
  it("writes one frame and EOF; waits for fragmented receipt and peer EOF without rounding", async () => {
    const { connect, peer, writes, port } = socket();
    try {
      const pass = port.run(hostLine, new AbortController().signal);
      // The run frame repeats the worker's expectation for the host to check.
      expect(writes).toEqual(["category.run " + hostLine]);
      expect(peer.writableEnded).toBe(true);
      peer.push(frame.slice(0, 10));
      peer.push(frame.slice(10));
      peer.push(null);
      expect(await pass).toEqual({
        kind: "applied",
        ownerId: owner,
        fencingToken: 9007199254740993n,
        checkpoint: 9007199254740994n,
        processed: 1,
      });
    } finally {
      connect.mockRestore();
    }
  });
  it.each([
    frame + frame,
    frame.slice(0, -1),
    frame.replace(" 1\n", " 101\n"),
    frame.replace("9007199254740993", "0"),
    frame.replace("9007199254740994", "9223372036854775808"),
    frame.replace(owner, owner.toUpperCase()),
    "ready\n",
    "x".repeat(129),
  ])("refuses malformed receipt %# without echoing it", async (bad) => {
    const { connect, peer, port } = socket();
    try {
      const pass = port.run(hostLine, new AbortController().signal);
      peer.push(bad);
      peer.push(null);
      await expect(pass).rejects.toThrow(/^Projection host unavailable or invalid reply\.$/u);
    } finally {
      connect.mockRestore();
    }
  });
  it.each(["category", "search", "allocation"] as const)(
    "sends the %s recovery frame and parses each step under its own owner",
    async (projection) => {
      const owner = `native-${projection}-${"a".repeat(32)}`;
      for (const [reply, expected] of [
        [`recovery ${owner} 7 current\n`, { kind: "recovery", ownerId: owner, fencingToken: 7n, step: "current" }],
        [`recovery ${owner} 7 reset\n`, { kind: "recovery", ownerId: owner, fencingToken: 7n, step: "reset" }],
        [
          `recovery ${owner} 9007199254740993 replayed 9007199254740994 12345\n`,
          {
            kind: "recovery",
            ownerId: owner,
            fencingToken: 9007199254740993n,
            step: "replayed",
            checkpoint: 9007199254740994n,
            processed: 12345,
          },
        ],
        [
          `recovery ${owner} 7 completed 40\n`,
          { kind: "recovery", ownerId: owner, fencingToken: 7n, step: "completed", checkpoint: 40n },
        ],
        ["contended\n", { kind: "contended" }],
        ["failed\n", { kind: "failed" }],
        ["overrun\n", { kind: "failed", overran: true }],
        ["waiting\n", { kind: "failed", waits: true }],
      ] as const) {
        const { connect, peer, writes, port } = socket(projection);
        try {
          const step = port.recover!(hostLine, new AbortController().signal);
          expect(writes).toEqual([`${projection}.recover ` + hostLine]);
          peer.push(reply);
          peer.push(null);
          expect(await step).toEqual(expected);
        } finally {
          connect.mockRestore();
        }
      }
    },
  );
  it.each(
    (["category", "search", "allocation"] as const).flatMap((projection) => {
      const owner = `native-${projection}-${"a".repeat(32)}`;
      const other = `native-${projection === "category" ? "search" : "category"}-${"a".repeat(32)}`;
      return [
        `recovery ${owner} 0 reset\n`,
        `recovery ${owner} 9223372036854775808 reset\n`,
        `recovery ${owner} 7 replayed 40\n`,
        `recovery ${owner} 7 completed\n`,
        `recovery ${owner} 7 completed 9223372036854775808\n`,
        `recovery ${owner} 7 reset 1\n`,
        // Another projection's owner is refused on this socket.
        `recovery ${other} 7 reset\n`,
        `applied ${owner} 7 40 1\n`,
        `recovery ${owner} 7 reset\n`.repeat(2),
      ].map((bad) => [projection, bad] as const);
    }),
  )("refuses malformed %s recovery reply %#", async (projection, bad) => {
    const { connect, peer, port } = socket(projection);
    try {
      const step = port.recover!(hostLine, new AbortController().signal);
      peer.push(bad);
      peer.push(null);
      await expect(step).rejects.toThrow(/^Projection host unavailable or invalid reply\.$/u);
    } finally {
      connect.mockRestore();
    }
  });
  it.each(["category", "search", "allocation"] as const)(
    "sends the %s rebuild verb only for a rebuild request",
    async (projection) => {
      const owner = `native-${projection}-${"a".repeat(32)}`;
      const { connect, peer, writes, port } = socket(projection);
      try {
        const step = port.recover!(hostLine, new AbortController().signal, "rebuild");
        expect(writes).toEqual([`${projection}.rebuild ` + hostLine]);
        peer.push(`recovery ${owner} 7 reset\n`);
        peer.push(null);
        expect(await step).toEqual({ kind: "recovery", ownerId: owner, fencingToken: 7n, step: "reset" });
      } finally {
        connect.mockRestore();
      }
      const unknown = socket(projection);
      try {
        await expect(unknown.port.recover!(hostLine, new AbortController().signal, "reset" as never)).rejects.toThrow(
          /^Projection host unavailable or invalid reply\.$/u,
        );
        expect(unknown.writes).toEqual([]);
      } finally {
        unknown.connect.mockRestore();
      }
    },
  );
  it.each(["category", "search", "allocation"] as const)(
    "sends the %s retry frame with the stream id as hex and parses each outcome",
    async (projection) => {
      const owner = `native-${projection}-${"a".repeat(32)}`;
      for (const [reply, expected] of [
        [
          `retry ${owner} 7 3 2 resolved\n`,
          { kind: "retry", ownerId: owner, fencingToken: 7n, inspected: 3, applied: 2, state: "resolved" },
        ],
        [
          `retry ${owner} 9007199254740993 0 0 already-resolved\n`,
          {
            kind: "retry",
            ownerId: owner,
            fencingToken: 9007199254740993n,
            inspected: 0,
            applied: 0,
            state: "already-resolved",
          },
        ],
        ...(["transient", "poison", "deferred", "cascade", "deadline"] as const).map(
          (reason) =>
            [
              `retry ${owner} 7 1 0 ${reason}\n`,
              {
                kind: "retry",
                ownerId: owner,
                fencingToken: 7n,
                inspected: 1,
                applied: 0,
                state: "still-blocked",
                reason,
              },
            ] as const,
        ),
        ["contended\n", { kind: "contended" }],
        ["failed\n", { kind: "failed" }],
        ["overrun\n", { kind: "failed", overran: true }],
      ] as const) {
        const { connect, peer, writes, port } = socket(projection);
        try {
          const retry = port.retry!(hostLine, new AbortController().signal, "catalog.item-\u00e9");
          expect(writes).toEqual([`${projection}.retry 636174616c6f672e6974656d2dc3a9 ` + hostLine]);
          peer.push(reply);
          peer.push(null);
          expect(await retry).toEqual(expected);
        } finally {
          connect.mockRestore();
        }
      }
    },
  );
  it.each([
    `retry native-category-${"a".repeat(32)} 0 1 1 resolved\n`,
    `retry native-category-${"a".repeat(32)} 7 1 2 resolved\n`,
    `retry native-category-${"a".repeat(32)} 7 1 1 already-resolved\n`,
    `retry native-category-${"a".repeat(32)} 7 9007199254740992 0 resolved\n`,
    `retry native-category-${"a".repeat(32)} 7 1 1 blocked\n`,
    `retry native-category-${"a".repeat(32)} 7 1 1\n`,
    `retry native-search-${"a".repeat(32)} 7 1 1 resolved\n`,
    `recovery native-category-${"a".repeat(32)} 7 reset\n`,
    `retry native-category-${"a".repeat(32)} 7 1 1 resolved\n`.repeat(2),
  ])("refuses malformed retry reply %#", async (bad) => {
    const { connect, peer, port } = socket();
    try {
      const retry = port.retry!(hostLine, new AbortController().signal, "catalog.item-7");
      peer.push(bad);
      peer.push(null);
      await expect(retry).rejects.toThrow(/^Projection host unavailable or invalid reply\.$/u);
    } finally {
      connect.mockRestore();
    }
  });
  it.each(["", "a\u0000b", "x".repeat(513), "\ud800", "\u00e9".repeat(257)])(
    "refuses stream id %# the host would not accept without connecting",
    async (streamId) => {
      const { connect, writes, port } = socket();
      try {
        await expect(port.retry!(hostLine, new AbortController().signal, streamId)).rejects.toThrow(
          /^Stream id is not one the projection host accepts\.$/u,
        );
        expect(writes).toEqual([]);
      } finally {
        connect.mockRestore();
      }
    },
  );
  it.each(["abort", "deadline"])("destroys a stalled connection on %s even with partial bytes", async (mode) => {
    vi.useFakeTimers();
    const { connect, peer, port } = socket();
    try {
      const controller = new AbortController();
      const rejected = expect(port.run(hostLine, controller.signal)).rejects.toThrow("unavailable");
      await vi.advanceTimersByTimeAsync(159999);
      peer.push("applied ");
      expect(peer.destroyed).toBe(false);
      if (mode === "abort") controller.abort();
      else await vi.advanceTimersByTimeAsync(1);
      await rejected;
      expect(peer.destroyed).toBe(true);
    } finally {
      connect.mockRestore();
      vi.useRealTimers();
    }
  });
  it("builds the same fingerprint line the native host attests and refuses unsafe names", () => {
    // Byte-for-byte the line pinned by the native host's fingerprint unit test.
    const expected =
      "fingerprint v1 build=0123abc source=catalog target=discovery " +
      "subscription=discovery.catalog-category-projection@2 " +
      "projection=discovery-category-projection@1 " +
      "checkpoint=discovery-category-projection:catalog:v2 " +
      "lease=projection-group:discovery.discovery-category-projection " +
      "events=catalog.catalog-item.archived,catalog.catalog-item.category-assigned," +
      "catalog.catalog-item.category-removed,catalog.catalog-item.created," +
      "catalog.catalog-item.published,catalog.catalog-item.retired,catalog.category.archived," +
      "catalog.category.created,catalog.category.deprecated,catalog.category.published," +
      "catalog.category.revised " +
      "catalog=catalog_db.catalog.catalog_role@localhost:5433 " +
      "discovery=discovery_db.discovery.discovery_role@localhost:5433 " +
      "control=control_db.control.control_role@localhost:5433\n";
    const binding = {
      sourceContextName: "catalog",
      targetContextName: "discovery",
      projectionName: "discovery-category-projection",
      checkpointKey: "discovery-category-projection:catalog:v2",
      subscriptionName: "discovery.catalog-category-projection",
      subscriptionVersion: 2,
      projectionRevision: 1,
      order: 10,
      eventTypes: [
        "catalog.category.created",
        "catalog.category.revised",
        "catalog.category.published",
        "catalog.category.deprecated",
        "catalog.category.archived",
        "catalog.catalog-item.created",
        "catalog.catalog-item.category-assigned",
        "catalog.catalog-item.category-removed",
        "catalog.catalog-item.published",
        "catalog.catalog-item.retired",
        "catalog.catalog-item.archived",
      ],
    };
    const named = (name: string) => ({
      database: name + "_db",
      schema: name,
      role: name + "_role",
      server: "localhost:5433",
    });
    const databases = { catalog: named("catalog"), discovery: named("discovery"), control: named("control") };
    expect(categoryHostFingerprint({ build: "0123abc", binding, databases })).toBe(expected);
    for (const build of ["", "a b", "x".repeat(65), "caf\u00e9"])
      expect(() => categoryHostFingerprint({ build, binding, databases })).toThrow("unavailable");
    for (const unsafe of ["pg_catalog", "Upper", "a.b", "", "x".repeat(64)])
      expect(() =>
        categoryHostFingerprint({
          build: "0123abc",
          binding,
          databases: { ...databases, control: { ...databases.control, schema: unsafe } },
        }),
      ).toThrow("unavailable");
    for (const server of [
      "",
      "localhost",
      "local host:5433",
      "localhost:",
      "localhost:5433\n",
      "x".repeat(254) + ":5433",
      "localhost:0",
      "localhost:05433",
      "localhost:65536",
      "LocalHost:5433",
      "[::1]:5433",
      "-db:5433",
    ])
      expect(() =>
        categoryHostFingerprint({
          build: "0123abc",
          binding,
          databases: { ...databases, catalog: { ...databases.catalog, server } },
        }),
      ).toThrow("unavailable");
    // The line never exceeds what either side reads.
    const long = {
      database: "d".repeat(63),
      schema: "s".repeat(63),
      role: "r".repeat(63),
      server: "h".repeat(253) + ":65535",
    };
    // Each part alone is valid; only the combined length is refused.
    expect(
      categoryHostFingerprint({
        build: "x".repeat(64),
        binding,
        databases: { catalog: long, discovery: long, control: long },
      }),
    ).toHaveLength(2045);
    expect(() =>
      categoryHostFingerprint({
        build: "0123abc",
        binding: {
          ...binding,
          eventTypes: Array.from({ length: 90 }, (_, i) => "catalog.event-" + "e".repeat(60) + i),
        },
        databases: { catalog: long, discovery: long, control: long },
      }),
    ).toThrow("unavailable");
  });
  it("names each projection's own source binding, and refuses one it was not configured with", () => {
    const named = (name: string) => ({
      database: name + "_db",
      schema: name,
      role: name + "_role",
      server: "localhost:5433",
    });
    const binding = {
      sourceContextName: "collections",
      targetContextName: "discovery",
      projectionName: "discovery-saved-list-picker-projection",
      checkpointKey: "discovery-saved-list-picker-projection:collections:v1",
      subscriptionName: "discovery.collections-saved-list-picker-projection",
      subscriptionVersion: 1,
      projectionRevision: 1,
      order: 6,
      eventTypes: ["collections.saved-list.line-added", "collections.saved-list.created"],
    };
    const databases = { discovery: named("discovery"), control: named("control") };
    // The same line the native host attests for its picker socket (see its host tests).
    expect(
      categoryHostFingerprint({
        build: "0123abc",
        binding,
        databases: { ...databases, collections: named("collections") },
      }),
    ).toBe(
      "fingerprint v1 build=0123abc source=collections target=discovery " +
        "subscription=discovery.collections-saved-list-picker-projection@1 " +
        "projection=discovery-saved-list-picker-projection@1 " +
        "checkpoint=discovery-saved-list-picker-projection:collections:v1 " +
        "lease=projection-group:discovery.discovery-saved-list-picker-projection " +
        "events=collections.saved-list.created,collections.saved-list.line-added " +
        "collections=collections_db.collections.collections_role@localhost:5433 " +
        "discovery=discovery_db.discovery.discovery_role@localhost:5433 " +
        "control=control_db.control.control_role@localhost:5433\n",
    );
    // A Catalog binding does not stand in for Collections, and no other source is hosted.
    expect(() =>
      categoryHostFingerprint({ build: "0123abc", binding, databases: { ...databases, catalog: named("catalog") } }),
    ).toThrow("unavailable");
    expect(() =>
      categoryHostFingerprint({
        build: "0123abc",
        binding: { ...binding, sourceContextName: "inventory" },
        databases: { ...databases, collections: named("collections") },
      }),
    ).toThrow("unavailable");
    // Discovery is a source for its own groups, named once, and for no other context's.
    const own = { ...binding, sourceContextName: "discovery" };
    expect(categoryHostFingerprint({ build: "0123abc", binding: own, databases })).toContain(
      ".line-added discovery=discovery_db.discovery.discovery_role@localhost:5433 control=control_db.",
    );
    expect(() =>
      categoryHostFingerprint({
        build: "0123abc",
        binding: { ...own, targetContextName: "catalog" },
        databases: { ...databases, catalog: named("catalog") },
      }),
    ).toThrow("unavailable");
    // Never control as a source, an inherited key, or a malformed name.
    for (const sourceContextName of ["control", "toString", "constructor", "Collections", "collections "]) {
      const all = { ...databases, collections: named("collections"), catalog: named("catalog") };
      expect(() =>
        categoryHostFingerprint({ build: "0123abc", binding: { ...binding, sourceContextName }, databases: all }),
      ).toThrow("unavailable");
    }
  });
  it("attests the search host's alias setting where the native host puts it", () => {
    const binding = {
      sourceContextName: "catalog",
      targetContextName: "discovery",
      projectionName: "discovery-search-item-projection",
      checkpointKey: "discovery-search-item-projection:catalog:v9",
      subscriptionName: "discovery.catalog-search-projection",
      subscriptionVersion: 9,
      projectionRevision: 2,
      order: 10,
      eventTypes: [
        "catalog.category.created",
        "catalog.category.revised",
        "catalog.category.published",
        "catalog.category.deprecated",
        "catalog.category.archived",
        "catalog.catalog-item.created",
        "catalog.catalog-item.blueprint-assigned",
        "catalog.catalog-item.field-value-set",
        "catalog.catalog-item.field-value-cleared",
        "catalog.catalog-item.category-assigned",
        "catalog.catalog-item.category-removed",
        "catalog.catalog-item.published",
        "catalog.catalog-item.metadata-revised",
        "catalog.catalog-item.display-identity-resolved",
        "catalog.catalog-item.aliases-resolved",
        "catalog.catalog-item.tags-set",
        "catalog.catalog-item.image-urls-set",
        "catalog.catalog-item.product-asset-sets-set",
        "catalog.catalog-item.image-fallback-set",
        "catalog.catalog-item.image-fallback-cleared",
        "catalog.catalog-item.retired",
        "catalog.catalog-item.archived",
        "catalog.blueprint.created",
        "catalog.blueprint.revised",
        "catalog.blueprint.dimensions-set",
        "catalog.field.created",
        "catalog.field.configured",
        "catalog.reference-record.created",
        "catalog.reference-record.revised",
        "catalog.reference-record.published",
        "catalog.reference-record.deprecated",
        "catalog.reference-record.archived",
        "catalog.dimension.created",
        "catalog.dimension.revised",
        "catalog.dimension.option-added",
        "catalog.dimension.option-revised",
        "catalog.dimension.options-reordered",
        "catalog.product-contents.resolved",
      ],
    };
    const named = (name: string) => ({
      database: name + "_db",
      schema: name,
      role: name + "_role",
      server: "localhost:5433",
    });
    const databases = { catalog: named("catalog"), discovery: named("discovery"), control: named("control") };
    const on = categoryHostFingerprint({ build: "0123abc", binding, databases, setting: "aliases=on" });
    // The prefix and suffix the native host's own fingerprint test pins for search.
    expect(
      on.startsWith(
        "fingerprint v1 build=0123abc source=catalog target=discovery " +
          "subscription=discovery.catalog-search-projection@9 " +
          "projection=discovery-search-item-projection@2 " +
          "checkpoint=discovery-search-item-projection:catalog:v9 " +
          "lease=projection-group:discovery.discovery-search-item-projection " +
          "events=catalog.blueprint.created,",
      ),
    ).toBe(true);
    expect(
      on.endsWith(
        ",catalog.reference-record.revised aliases=on " +
          "catalog=catalog_db.catalog.catalog_role@localhost:5433 " +
          "discovery=discovery_db.discovery.discovery_role@localhost:5433 " +
          "control=control_db.control.control_role@localhost:5433\n",
      ),
    ).toBe(true);
    expect(categoryHostFingerprint({ build: "0123abc", binding, databases, setting: "aliases=off" })).toBe(
      on.replace(" aliases=on ", " aliases=off "),
    );
    // Without a setting the line has no setting segment at all.
    expect(categoryHostFingerprint({ build: "0123abc", binding, databases })).toBe(on.replace(" aliases=on", ""));
    for (const setting of ["aliases=yes", "", "aliases=on catalog=x"])
      expect(() =>
        categoryHostFingerprint({ build: "0123abc", binding, databases, setting: setting as "aliases=on" }),
      ).toThrow("unavailable");
  });
  it("accepts the longest recovery reply of the longest group name the host registers", async () => {
    const name = "abcdefgh-jklmnop";
    expect(hostProjectionName(name)).toBe(true);
    expect(hostProjectionName(name + "q")).toBe(false);
    expect(() => createProjectionSocket("/private/fixture.sock", name + "q")).toThrow("unavailable");
    const ownerId = `native-${name}-` + "a".repeat(32);
    const max = "9223372036854775807";
    const longest = `recovery ${ownerId} ${max} replayed ${max} ${"9".repeat(9)}\n`;
    expect(longest.length).toBe(125);
    const writes: string[] = [];
    const peer = new Duplex({
      allowHalfOpen: true,
      read() {},
      write(chunk: Buffer, _encoding, done) {
        writes.push(chunk.toString());
        done();
      },
    });
    const connect = vi.spyOn(net, "createConnection").mockReturnValue(peer as net.Socket);
    try {
      const step = createProjectionSocket("/private/fixture.sock", name).recover!(
        hostLine,
        new AbortController().signal,
      );
      expect(writes).toEqual([`${name}.recover ` + hostLine]);
      peer.push(longest);
      peer.push(null);
      await expect(step).resolves.toMatchObject({ kind: "recovery", ownerId, step: "replayed" });
    } finally {
      connect.mockRestore();
    }
  });
  it("sends each socket only its own run verb and accepts only its own projection's receipt", async () => {
    const search = "native-search-" + "b".repeat(32);
    for (const [projection, ownerId, foreign] of [
      ["search", search, owner],
      ["category", owner, search],
    ] as const) {
      for (const [receipt, accepted] of [
        [ownerId, true],
        [foreign, false],
      ] as const) {
        const { connect, peer, writes } = socket();
        try {
          const pass = createProjectionSocket("/private/fixture.sock", projection).run(
            hostLine,
            new AbortController().signal,
          );
          expect(writes).toEqual([`${projection}.run ` + hostLine]);
          peer.push(`applied ${receipt} 2 3 1\n`);
          peer.push(null);
          if (accepted) await expect(pass).resolves.toMatchObject({ kind: "applied", ownerId });
          else await expect(pass).rejects.toThrow("unavailable");
        } finally {
          connect.mockRestore();
        }
      }
    }
  });
  it("bounds each receipt's processed count by a page plus that projection's cascade budget", async () => {
    expect(HOST_CASCADE_BUDGET).toEqual({ category: 0, search: 500, picker: 0 });
    // A registered shared group never cascades.
    expect(hostCascadeBudget("allocation")).toBe(0);
    const search = "native-search-" + "b".repeat(32);
    const picker = "native-picker-" + "c".repeat(32);
    const allocation = "native-allocation-" + "d".repeat(32);
    for (const [projection, ownerId, receipt, accepted] of [
      ["category", owner, "200 100", true],
      ["category", owner, "200 101", false],
      // Processed never exceeds the checkpoint for a group without cascades.
      ["category", owner, "3 4", false],
      ["search", search, "1000 600", true],
      ["search", search, "1000 601", false],
      // A first chunk may commit before any checkpoint exists.
      ["search", search, "0 500", true],
      ["search", search, "0 501", false],
      ["picker", picker, "200 100", true],
      ["picker", picker, "3 4", false],
      // Each socket's owner names its projection: another projection's receipt is refused.
      ["picker", search, "200 100", false],
      ["category", picker, "200 100", false],
      ["allocation", allocation, "200 100", true],
      ["allocation", allocation, "3 4", false],
      ["allocation", picker, "200 100", false],
      ["picker", allocation, "200 100", false],
    ] as const) {
      const { connect, peer } = socket();
      try {
        const pass = createProjectionSocket("/private/fixture.sock", projection).run(
          hostLine,
          new AbortController().signal,
        );
        peer.push(`applied ${ownerId} 2 ${receipt}\n`);
        peer.push(null);
        if (accepted)
          await expect(pass, receipt).resolves.toMatchObject({
            kind: "applied",
            processed: Number(receipt.split(" ")[1]),
          });
        else await expect(pass, receipt).rejects.toThrow("unavailable");
      } finally {
        connect.mockRestore();
      }
    }
  });
  it("bounds a shared group's receipt by the cascade budget its dispatcher passes", async () => {
    const detail = "native-item-detail-" + "e".repeat(32);
    for (const [budget, receipt, accepted] of [
      [500, "1000 600", true],
      [500, "1000 601", false],
      [500, "0 500", true],
      [500, "0 501", false],
      [0, "200 100", true],
      [0, "200 101", false],
      [899, "1000 999", true],
    ] as const) {
      const { connect, peer } = socket();
      try {
        const pass = createProjectionSocket("/private/fixture.sock", "item-detail", budget).run(
          hostLine,
          new AbortController().signal,
        );
        peer.push(`applied ${detail} 2 ${receipt}\n`);
        peer.push(null);
        if (accepted) await expect(pass, receipt).resolves.toMatchObject({ kind: "applied" });
        else await expect(pass, receipt).rejects.toThrow("unavailable");
      } finally {
        connect.mockRestore();
      }
    }
    for (const budget of [-1, 1.5, 900, Number.NaN])
      expect(() => createProjectionSocket("/private/fixture.sock", "item-detail", budget), String(budget)).toThrow(
        "unavailable",
      );
  });
  it("refuses to send a run frame that is not one fingerprint line", async () => {
    const { connect, writes, port } = socket();
    try {
      for (const bad of [
        "",
        "ready\n",
        hostLine.trimEnd(),
        hostLine + hostLine,
        "fingerprint v1 " + "x".repeat(8178) + "\n",
      ])
        await expect(port.run(bad, new AbortController().signal)).rejects.toThrow("unavailable");
      expect(writes).toEqual([]);
    } finally {
      connect.mockRestore();
    }
  });
  it("attests one fingerprint frame of up to 8192 bytes and refuses anything else", async () => {
    const line = "fingerprint v1 build=abc source=catalog " + "x".repeat(8192 - 41) + "\n";
    expect(line).toHaveLength(8192);
    const { connect, peer, writes, port } = socket();
    try {
      const attested = port.attest(new AbortController().signal);
      expect(writes).toEqual(["fingerprint\n"]);
      expect(peer.writableEnded).toBe(true);
      peer.push(line.slice(0, 500));
      peer.push(line.slice(500));
      peer.push(null);
      expect(await attested).toBe(line);
    } finally {
      connect.mockRestore();
    }
  });
  it.each([
    "fingerprint v1 build=abc source=catalog " + "x".repeat(8192 - 40) + "\n",
    "fingerprint v2 build=abc\n",
    "fingerprint v1 build=abc",
    "fingerprint v1 build=\u00e9\n",
    "fingerprint v1 build=abc\tsource=catalog\n",
    "fingerprint v1 build=abc\nfingerprint v1 build=abc\n",
    "fingerprint v1 \n".slice(0, 15),
    "refused\n",
    "ready\n",
  ])("refuses malformed fingerprint %# without echoing it", async (bad) => {
    const { connect, peer, port } = socket();
    try {
      const attested = port.attest(new AbortController().signal);
      peer.push(bad);
      peer.push(null);
      await expect(attested).rejects.toThrow(/^Projection host unavailable or invalid reply\.$/u);
    } finally {
      connect.mockRestore();
    }
  });
});

describe("projection dispatch selection", () => {
  it("gives a group only the native host can apply no polling runner, dispatched or not", () => {
    const hosted = {
      ...createProjectionGroup({ subscriptionRunners: [{ nativeHost: true }] }),
      projectionName: "hosted",
    };
    const polled = createProjectionGroup({});
    const runtime = { projectionGroups: [hosted, polled], subscriptionRunners: [] };
    expect(collectWorkerRunners(runtime as never).map((runner) => runner.name)).toEqual([
      `${polled.targetContextName}.${polled.projectionName}`,
      "projection-ledger-compaction",
      "projection-generation-retention",
    ]);
  });

  it.each(["rebuild-context", "rebuild-projection-group", "retry-blocked-stream"] as const)(
    "refuses %s after claim and before the first sibling mutation",
    async (operationKind) => {
      const projectionKey = "inventory-catalog-item-projection:catalog:v2";
      const operation = createClaimedOperationRecord({ operationKind, projectionKey, streamId: "item-1" });
      const subscription = {
        checkpointKey: projectionKey,
        projectionName: operation.projectionName,
        targetContextName: operation.contextName,
      };
      const reset = vi.fn();
      const group = createProjectionGroup({ subscriptionRunners: [subscription], reset });
      const sibling = { ...createProjectionGroup({ reset }), projectionName: "sibling" };
      const runtime = { projectionGroups: [sibling, group], subscriptionRunners: [subscription] };
      const dispatch = { group, binding: group, assertBound: vi.fn() } as unknown as ProjectionDispatch;
      expect(collectWorkerRunners(runtime as never, { dispatches: [dispatch] }).map((r) => r.name)).toEqual([
        "inventory.sibling",
        "projection-ledger-compaction",
        "projection-generation-retention",
      ]);
      expect(runtime.projectionGroups).toEqual([sibling, group]);
      const failProjectionOperation = vi.fn(async () => true);
      const acquireLease = vi.fn(async () => null);
      const clearCheckpointReadiness = vi.fn(async () => 0);
      const controlPlane = createAlwaysLeasedControlPlane({
        claimProjectionOperation: async () => operation,
        acquireLease,
        failProjectionOperation,
      });
      const [runner] = collectProjectionOperationRunners(runtime as never, {
        dispatches: [dispatch],
        controlPlane,
        workSignalStore: { clearCheckpointReadiness },
      });
      await expect(runner.runOnce()).rejects.toThrow("handback required");
      expect(failProjectionOperation).toHaveBeenCalledWith(expect.objectContaining({ retryable: false }));
      for (const call of [acquireLease, clearCheckpointReadiness, reset]) expect(call).not.toHaveBeenCalled();
    },
  );

  it("schedules neither of two dispatched groups and refuses an operation on either", async () => {
    const subscription = (projectionName: string) => ({
      checkpointKey: `${projectionName}:catalog:v1`,
      projectionName,
      targetContextName: "inventory",
    });
    const [first, second, third] = ["first", "second", "third"].map((name) => ({
      ...createProjectionGroup({ subscriptionRunners: [subscription(name)] }),
      projectionName: name,
    }));
    const runtime = {
      projectionGroups: [first!, second!, third!],
      subscriptionRunners: [first!, second!, third!].flatMap((group) => group.subscriptionRunners),
    };
    const dispatchOf = (group: typeof first) =>
      ({ group, binding: group, assertBound: vi.fn() }) as unknown as ProjectionDispatch;
    const dispatches = [dispatchOf(first), dispatchOf(second)];
    expect(collectWorkerRunners(runtime as never, { dispatches }).map((r) => r.name)).toEqual([
      "inventory.third",
      "projection-ledger-compaction",
      "projection-generation-retention",
    ]);
    for (const dispatch of dispatches) expect(dispatch.assertBound).toHaveBeenCalledWith(runtime.projectionGroups);
    // One group never goes to two dispatchers.
    expect(() => collectWorkerRunners(runtime as never, { dispatches: [dispatches[1]!, dispatchOf(second)] })).toThrow(
      "handback required",
    );
    // One group never reaches two dispatchers on the operations path either.
    expect(() =>
      collectProjectionOperationRunners(runtime as never, {
        dispatches: [dispatches[1]!, dispatchOf(second)],
        controlPlane: createAlwaysLeasedControlPlane(),
      }),
    ).toThrow("handback required");
    for (const [operationKind, projectionName, refused] of [
      ["rebuild-projection-group", "second", true],
      ["rebuild-projection-group", "third", false],
      // A context rebuild touches both dispatched groups and refuses once, before any reset.
      ["rebuild-context", "third", true],
      ["retry-blocked-stream", "second", true],
      ["retry-blocked-stream", "third", false],
    ] as const) {
      const operation = createClaimedOperationRecord({
        operationKind,
        projectionKey: `${projectionName}:catalog:v1`,
        streamId: "item-1",
      });
      const failProjectionOperation = vi.fn(async () => true);
      const recordProjectionOperationProgress = vi.fn(async () => true);
      const controlPlane = createAlwaysLeasedControlPlane({
        claimProjectionOperation: async () => ({ ...operation, contextName: "inventory", projectionName }),
        recordProjectionOperationProgress,
        failProjectionOperation,
      });
      const [runner] = collectProjectionOperationRunners(runtime as never, { dispatches, controlPlane });
      const error = await runner.runOnce().then(
        () => undefined,
        (reason: unknown) => reason,
      );
      // A dispatched group is refused before the operation records progress; an
      // undispatched one passes the guard as before.
      const label = `${operationKind} ${projectionName}`;
      expect(error instanceof Error && error.message.includes("handback required"), label).toBe(refused);
      expect(recordProjectionOperationProgress.mock.calls.length, label).toBe(refused ? 0 : 1);
    }
  });

  it("rebuilds a dispatched group on its host, retrying contention and finishing a started rebuild as a recovery", async () => {
    const subscription = (projectionName: string) => ({
      checkpointKey: `${projectionName}:catalog:v1`,
      projectionName,
      targetContextName: "inventory",
    });
    const [first, second] = ["first", "second"].map((name) => ({
      ...createProjectionGroup({ subscriptionRunners: [subscription(name)] }),
      projectionName: name,
    }));
    const runtime = {
      projectionGroups: [first!, second!],
      subscriptionRunners: [first!, second!].flatMap((group) => group.subscriptionRunners),
    };
    const dispatchOf = (group: typeof first, recoversNatively = true) =>
      ({
        group,
        binding: group,
        assertBound: vi.fn(),
        recoversNatively,
      }) as unknown as ProjectionDispatch;
    const native = dispatchOf(first);
    type Rebuild = NonNullable<Parameters<typeof collectProjectionOperationRunners>[1]["rebuildDispatch"]>;
    const run = async (
      dispatch: ProjectionDispatch,
      operationKind: "rebuild-projection-group" | "retry-blocked-stream",
      rebuildDispatch: Rebuild,
      leaseAcquireTimeoutMs = 60_000,
      state: "running" | "cancel_requested" = "running",
    ) => {
      const operation = createClaimedOperationRecord({
        operationKind,
        projectionKey: "first:catalog:v1",
        streamId: "item-1",
      });
      const completeProjectionOperation = vi.fn<PlatformControlPlane["completeProjectionOperation"]>(async () => true);
      const failProjectionOperation = vi.fn<PlatformControlPlane["failProjectionOperation"]>(async () => true);
      const acquireLease = vi.fn(async () => null);
      const controlPlane = createAlwaysLeasedControlPlane({
        claimProjectionOperation: vi
          .fn<PlatformControlPlane["claimProjectionOperation"]>()
          .mockResolvedValueOnce({ ...operation, contextName: "inventory", projectionName: "first" })
          .mockResolvedValue(null),
        recordProjectionOperationProgress: async () => true,
        getProjectionOperation: async () => ({ ...operation, state }),
        completeProjectionOperation,
        failProjectionOperation,
        acquireLease,
      });
      const [runner] = collectProjectionOperationRunners(runtime as never, {
        dispatches: [dispatch, dispatchOf(second)],
        rebuildDispatch,
        controlPlane,
        leaseAcquireTimeoutMs,
        leaseAcquireRetryIntervalMs: 1,
      });
      const error = await runner.runOnce().then(
        () => undefined,
        (reason: unknown) => reason,
      );
      return { error, completeProjectionOperation, failProjectionOperation, acquireLease };
    };
    // Contended before the rebuild starts: ask for it again. Once a step has
    // started it, later calls continue it as a recovery, never resetting it twice,
    // and contention no longer counts against the acquire timeout: other workers
    // may be replaying it.
    // The clock stands still until the rebuild starts, then jumps past the
    // acquire timeout, so the early contention cannot time out on a slow runner
    // and the later contention provably runs past the deadline.
    const requests: string[] = [];
    let clock = Date.now();
    const rebuild = (replies: ("contended" | "started" | "done")[]): Rebuild =>
      vi.fn(async (dispatch, _signal, request, progress) => {
        expect(dispatch).toBe(native);
        requests.push(request);
        const reply = replies.shift()!;
        if (reply === "started") {
          progress.started = true;
          clock += 60_000;
        }
        return reply === "done";
      });
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
    const done = await run(
      native,
      "rebuild-projection-group",
      rebuild(["contended", "started", "contended", "done"]),
      5,
    ).finally(() => now.mockRestore());
    expect(done.error).toBeUndefined();
    expect(requests).toEqual(["rebuild", "rebuild", "recover", "recover"]);
    expect(done.completeProjectionOperation).toHaveBeenCalledTimes(1);
    // The TypeScript path never takes the group lease for a dispatched group.
    expect(done.acquireLease).not.toHaveBeenCalled();
    // A lease that never frees before the rebuild starts requeues the operation,
    // as the TypeScript path does.
    const contended = await run(native, "rebuild-projection-group", async () => false, 5);
    expect(contended.error).toBeInstanceOf(ProjectionRunnerLeaseUnavailableError);
    expect(contended.failProjectionOperation).toHaveBeenCalledWith(expect.objectContaining({ retryable: true }));
    // A cancel stops it before the next call.
    const unused = vi.fn(async () => true);
    const cancelled = await run(native, "rebuild-projection-group", unused, 60_000, "cancel_requested");
    expect(cancelled.completeProjectionOperation).toHaveBeenCalledWith(
      expect.objectContaining({ result: expect.objectContaining({ state: "cancelled" }) }),
    );
    // No blocked-stream retry without its native counterpart wired, and no rebuild
    // on a host that does not recover the group.
    expect(String((await run(native, "retry-blocked-stream", unused)).error)).toContain("handback required");
    expect(String((await run(dispatchOf(first, false), "rebuild-projection-group", unused)).error)).toContain(
      "handback required",
    );
    expect(unused).not.toHaveBeenCalled();
  });

  it("retries a blocked stream of a dispatched group on its host, waiting out contention until the acquire timeout", async () => {
    const subscription = { checkpointKey: "first:catalog:v1", projectionName: "first", targetContextName: "inventory" };
    const first = { ...createProjectionGroup({ subscriptionRunners: [subscription] }), projectionName: "first" };
    const runtime = { projectionGroups: [first], subscriptionRunners: first.subscriptionRunners };
    const dispatchOf = (recoversNatively = true) =>
      ({ group: first, binding: first, assertBound: vi.fn(), recoversNatively }) as unknown as ProjectionDispatch;
    const native = dispatchOf();
    type Retry = NonNullable<Parameters<typeof collectProjectionOperationRunners>[1]["retryDispatch"]>;
    const run = async (
      dispatch: ProjectionDispatch,
      retryDispatch: Retry | undefined,
      leaseAcquireTimeoutMs = 60_000,
      state: "running" | "cancel_requested" = "running",
    ) => {
      const operation = createClaimedOperationRecord({
        operationKind: "retry-blocked-stream",
        projectionKey: "first:catalog:v1",
        streamId: "item-1",
      });
      const completeProjectionOperation = vi.fn<PlatformControlPlane["completeProjectionOperation"]>(async () => true);
      const failProjectionOperation = vi.fn<PlatformControlPlane["failProjectionOperation"]>(async () => true);
      const acquireLease = vi.fn(async () => null);
      const controlPlane = createAlwaysLeasedControlPlane({
        claimProjectionOperation: vi
          .fn<PlatformControlPlane["claimProjectionOperation"]>()
          .mockResolvedValueOnce({ ...operation, contextName: "inventory", projectionName: "first" })
          .mockResolvedValue(null),
        recordProjectionOperationProgress: async () => true,
        getProjectionOperation: async () => ({ ...operation, state }),
        completeProjectionOperation,
        failProjectionOperation,
        acquireLease,
      });
      const [runner] = collectProjectionOperationRunners(runtime as never, {
        dispatches: [dispatch],
        ...(retryDispatch ? { retryDispatch } : {}),
        controlPlane,
        leaseAcquireTimeoutMs,
        leaseAcquireRetryIntervalMs: 1,
      });
      const error = await runner.runOnce().then(
        () => undefined,
        (reason: unknown) => reason,
      );
      return { error, completeProjectionOperation, failProjectionOperation, acquireLease };
    };
    const replies = [false, false, true];
    const retry = vi.fn<Retry>(async (dispatch, _signal, streamId, progress) => {
      expect(dispatch).toBe(native);
      expect(streamId).toBe("item-1");
      expect(progress.started).toBe(false);
      return replies.shift()!;
    });
    const done = await run(native, retry);
    expect(done.error).toBeUndefined();
    expect(retry).toHaveBeenCalledTimes(3);
    expect(done.completeProjectionOperation).toHaveBeenCalledWith(
      expect.objectContaining({ result: { state: "completed" } }),
    );
    // The TypeScript path never takes the group lease for a dispatched group.
    expect(done.acquireLease).not.toHaveBeenCalled();
    // A lease that never frees requeues the operation, as the TypeScript path does.
    const contended = await run(native, async () => false, 5);
    expect(contended.error).toBeInstanceOf(ProjectionRunnerLeaseUnavailableError);
    expect(contended.failProjectionOperation).toHaveBeenCalledWith(expect.objectContaining({ retryable: true }));
    // Once a step has run, an unfinished retry (a cascade or the host's time
    // limit) and later contention keep going past the acquire timeout.
    let steps = 0;
    const continued = await run(
      native,
      async (_dispatch, _signal, _streamId, progress) => {
        steps++;
        if (steps === 1) progress.started = true;
        if (steps < 4) await new Promise((resolve) => setTimeout(resolve, 5));
        return steps === 4;
      },
      2,
    );
    expect(continued.error).toBeUndefined();
    expect(steps).toBe(4);
    expect(continued.completeProjectionOperation).toHaveBeenCalledWith(
      expect.objectContaining({ result: { state: "completed" } }),
    );
    // A cancel stops it before the next call; a host that does not recover the
    // group refuses it.
    const unused = vi.fn<Retry>(async () => true);
    const cancelled = await run(native, unused, 60_000, "cancel_requested");
    expect(cancelled.completeProjectionOperation).toHaveBeenCalledWith(
      expect.objectContaining({ result: expect.objectContaining({ state: "cancelled" }) }),
    );
    expect(String((await run(dispatchOf(false), unused)).error)).toContain("handback required");
    expect(unused).not.toHaveBeenCalled();
    // A failed host step fails the operation for its ordinary retry.
    const failed = await run(native, async () => {
      throw new Error("Native projection stream retry failed on its host.");
    });
    expect(String(failed.error)).toContain("failed on its host");
    expect(failed.completeProjectionOperation).not.toHaveBeenCalled();
  });

  it("keeps the unselected runner, timer, heartbeat, readiness and status trace byte-identical", async () => {
    vi.useFakeTimers();
    const socket = vi.spyOn(net, "createConnection");
    try {
      async function trace(options: { dispatches?: readonly ProjectionDispatch[] }) {
        vi.clearAllTimers();
        vi.setSystemTime(0);
        const calls: unknown[] = [];
        const record = (kind: string, value: unknown) => {
          calls.push([kind, value]);
        };
        const sub = {
          order: 1,
          eventTypes: ["catalog.b", "catalog.a"],
          checkpointKey: "item:catalog:v1",
          runOnce: async () => {
            record("pass", 1);
            return { processed: 1, lastGlobalPosition: "1" };
          },
        };
        const status = {
          ...createProjectionGroup().getStatus(),
          revisionStale: false,
          storedProjectionRevision: 2,
          subscriptions: [{ ...sub, lastGlobalPosition: "1" }],
        };
        const group = {
          ...createProjectionGroup({ subscriptionRunners: [sub] }),
          refreshStatus: async () => ({ ...status, subscriptions: [] }),
          getStatus: () => status,
        };
        const runtime = { projectionGroups: [group], subscriptionRunners: [sub] };
        const base = createAlwaysLeasedControlPlane();
        const controlPlane = createAlwaysLeasedControlPlane({
          acquireLease: async (input) => {
            record("lease", input);
            return base.acquireLease(input);
          },
          releaseLease: async (lease) => {
            record("release", lease);
          },
          recordRunnerStatus: async (input) => record("runner", input),
          recordProjectionStatusSnapshot: async (input) => record("snapshot", input),
          heartbeatWorker: async (input) => record("heartbeat", input),
        });
        const runners = collectWorkerRunners(runtime as never, {
          ...options,
          workSignalStore: {
            clearCheckpointReadiness: async () => 0,
            recordCheckpointReady: async (input) => {
              record("ready", input);
              return {} as never;
            },
          },
        });
        record(
          "names",
          runners.map((r) => r.name),
        );
        await controlPlane.heartbeatWorker({
          workerId: "worker-a",
          workerKind: "platform-worker",
          metadata: { consumedEventTypes: listConsumedEventTypes(runtime.subscriptionRunners) },
        });
        const loop = createWorkerRunnerLoop({
          runners: [runners[0]],
          workerId: "worker-a",
          controlPlane,
          pollIntervalMs: 1000,
          leaseTtlMs: 30000,
          leaseRenewIntervalMs: 10000,
          maxConcurrentRunners: 1,
        });
        loop.start();
        await vi.advanceTimersByTimeAsync(0);
        record("active", [loop.status(), vi.getTimerCount()]);
        await loop.stop();
        record("done", [loop.status(), vi.getTimerCount()]);
        expect(calls.map((row) => (row as string[])[0])).toEqual([
          "names",
          "heartbeat",
          "lease",
          "runner",
          "pass",
          "ready",
          "runner",
          "snapshot",
          "pass",
          "ready",
          "runner",
          "snapshot",
          "active",
          "release",
          "done",
        ]);
        return JSON.stringify(calls);
      }
      const ordinary = await trace({});
      expect(await trace({ dispatches: undefined })).toBe(ordinary);
      expect(await trace({ dispatches: [] })).toBe(ordinary);
      // Serialized by this fixture against the unmodified 7db2ead3 worker.
      expect(createHash("sha256").update(ordinary).digest("hex")).toBe(
        "41b5ba5d1d3977ab3132e55c729e2ef639d9a1f727a8cdb1cafdf843f95338b6",
      );
      expect(socket).not.toHaveBeenCalled();
    } finally {
      socket.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe("durable job lane runners", () => {
  it("creates stable platform runner names for same-job lanes", async () => {
    const seen: string[] = [];
    const runners = createDurableJobLaneRunners({
      workflowName: "catalog.source-observation-bulk-jobs",
      laneCount: 3,
      runLane: async (context) => {
        seen.push(`${context.laneIndex}:${context.laneName}:${context.laneCount}`);
        return { processed: context.laneIndex, lastGlobalPosition: "0" as never };
      },
    });

    await Promise.all(runners.map((runner) => runner.runOnce()));

    expect(runners.map((runner) => runner.name)).toEqual([
      "job:catalog.source-observation-bulk-jobs.lane-1",
      "job:catalog.source-observation-bulk-jobs.lane-2",
      "job:catalog.source-observation-bulk-jobs.lane-3",
    ]);
    expect(seen).toEqual([
      "1:job:catalog.source-observation-bulk-jobs.lane-1:3",
      "2:job:catalog.source-observation-bulk-jobs.lane-2:3",
      "3:job:catalog.source-observation-bulk-jobs.lane-3:3",
    ]);
  });
});

describe("projection-group lease renewal", () => {
  it("keeps the operation fence when a renewal reply arrives just before expiry", async () => {
    vi.useFakeTimers();
    try {
      const leaseName = "projection-group:synthetic.long-drain";
      const ttlMs = 200;
      const coordinator = createInMemoryLeaseCoordinator();
      const operation = coordinator.createControlPlane();
      const scheduled = coordinator.createControlPlane();
      const firstRenewalReply = holderTestGate();
      const finishDrain = holderTestGate();
      const acquireLease = vi.fn(operation.acquireLease);
      const releaseLease = vi.fn(operation.releaseLease);
      const renewLease = vi.fn(async (lease: PlatformLease, ttl: number) => {
        const isFirstRenewal = renewLease.mock.calls.length === 1;
        const renewed = await operation.renewLease(lease, ttl);
        if (isFirstRenewal) await firstRenewalReply.promise;
        return renewed;
      });
      const run = tryRunWithRenewedLease(
        { ...operation, acquireLease, renewLease, releaseLease },
        { leaseName, ownerId: "synthetic:projection-operations", ttlMs, renewIntervalMs: 50 },
        async (context) => {
          await finishDrain.promise;
          context.throwIfLeaseLost?.();
          return context.fencingToken;
        },
      );
      // Postgres renewed at t=50, but the caller sees that result just before t=200,
      // when the time confirmed by the acquisition runs out.
      await vi.advanceTimersByTimeAsync(197);
      expect(renewLease).toHaveBeenCalledTimes(1);
      firstRenewalReply.resolve();
      await vi.advanceTimersByTimeAsync(53);
      const scheduledInput = { leaseName, ownerId: "synthetic", ttlMs };
      const contended = await scheduled.acquireLease(scheduledInput);

      finishDrain.resolve();
      await expect(run).resolves.toEqual({ acquired: true, result: "1" });
      expect(contended).toBeNull();
      expect(acquireLease).toHaveBeenCalledTimes(1);
      expect(renewLease.mock.calls.map(([lease]) => lease.fencingToken)).toEqual(["1", "1", "1"]);
      expect(releaseLease).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ fencingToken: "1" }));
      await expect(scheduled.acquireLease(scheduledInput)).resolves.toMatchObject({ fencingToken: "2" });
      await vi.advanceTimersByTimeAsync(ttlMs);
      expect(renewLease).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops a leased run when a renewal gives no answer before the lease ends", async () => {
    vi.useFakeTimers();
    try {
      const lateReply = holderTestGate();
      const finish = holderTestGate();
      const renewLease = vi
        .fn<PlatformControlPlane["renewLease"]>()
        .mockImplementationOnce(() => new Promise((resolve) => setTimeout(() => resolve(true), 100)))
        .mockImplementation(() => lateReply.promise.then(() => true));
      let context: ProjectionRunContext | undefined;
      const run = tryRunWithRenewedLease(
        createAlwaysLeasedControlPlane({ renewLease }),
        { leaseName: "synthetic", ownerId: "worker-a", ttlMs: 200, renewIntervalMs: 50 },
        async (runContext) => {
          context = runContext;
          await finish.promise;
          runContext.throwIfLeaseLost?.();
        },
      );
      const lost = expect(run).rejects.toThrow("Lost lease 'synthetic'.");

      // The renewal sent at t=50 confirmed the lease until t=250, although its answer came at t=150.
      // The next one, sent at t=150, hangs.
      await vi.advanceTimersByTimeAsync(248);
      expect(context?.signal?.aborted).toBe(false);
      expect(() => context?.throwIfLeaseLost?.()).not.toThrow();
      await vi.advanceTimersByTimeAsync(2);
      expect(context?.signal?.aborted).toBe(true);
      // Its answer comes too late to give the lease back.
      lateReply.resolve();
      await vi.advanceTimersByTimeAsync(200);
      expect(() => context?.throwIfLeaseLost?.()).toThrow("Lost lease");
      expect(renewLease).toHaveBeenCalledTimes(2);
      finish.resolve();
      await lost;
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses further work once the lease ended while the process could run no timer", async () => {
    const lease = { leaseName: "synthetic", ownerId: "worker-a", ttlMs: 60_000, renewIntervalMs: 20_000 };
    const now = vi.spyOn(performance, "now");
    try {
      const run = tryRunWithRenewedLease(createAlwaysLeasedControlPlane(), lease, async (context) => {
        context.throwIfLeaseLost?.();
        const resumedAt = performance.now() + lease.ttlMs;
        now.mockReturnValue(resumedAt);
        context.throwIfLeaseLost?.();
      });
      await expect(run).rejects.toThrow("Lost lease 'synthetic'.");
    } finally {
      now.mockRestore();
    }
  });
});

describe("worker runner loop", () => {
  it("holder observation preserves worker lifecycle", async () => {
    vi.useFakeTimers();
    try {
      const runScenario = async (observer?: WorkerRuntimeObserver) => {
        const trace: string[] = [];
        const errors: string[] = [];
        const outcomes: Array<Parameters<PlatformControlPlane["recordRunnerStatus"]>[0]> = [];
        const sequences = [[1, 1, 0], [1, new Error("synthetic pass failure"), 0], [0]];
        const runners: WorkerRunner[] = sequences.map((sequence, runnerIndex) => {
          let pass = 0;
          return {
            name: `synthetic.runner-${runnerIndex}`,
            kind: runnerIndex === 2 ? "job" : "projection-group",
            runOnce: async () => {
              trace.push(`run:${runnerIndex}#${pass}`);
              const result = sequence[pass++] ?? 0;
              if (result instanceof Error) throw result;
              return { processed: result, lastGlobalPosition: "1" as never };
            },
          };
        });
        const controlPlane = createAlwaysLeasedControlPlane({
          acquireLease: async (input) => {
            trace.push(`acquire:${input.leaseName}`);
            return {
              leaseName: input.leaseName,
              ownerId: input.ownerId,
              fencingToken: "1",
              expiresAt: new Date(Date.now() + input.ttlMs).toISOString(),
            };
          },
          releaseLease: async (lease) => {
            trace.push(`release:${lease.leaseName}`);
          },
          recordRunnerStatus: async (status) => {
            outcomes.push(status);
          },
        });
        const loop = createWorkerRunnerLoop({
          workerId: "synthetic-worker",
          controlPlane,
          runners,
          maxConcurrentRunners: 1,
          leaseTtlMs: 60_000,
          leaseRenewIntervalMs: 60_000,
          pollIntervalMs: 1,
          failureBackoffBaseMs: 0,
          observer,
          onError: (error) => {
            errors.push(error instanceof Error ? error.message : String(error));
          },
        });
        loop.start();
        try {
          await vi.advanceTimersByTimeAsync(20);
        } finally {
          await loop.stop();
        }
        expect(trace).toEqual(expect.arrayContaining(["run:0#2", "run:1#2", "run:2#0"]));
        expect(outcomes).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ runnerName: "synthetic.runner-0", state: "caught-up", lastProcessed: 0 }),
            expect.objectContaining({
              runnerName: "synthetic.runner-1",
              state: "error",
              lastError: "synthetic pass failure",
            }),
            expect.objectContaining({ runnerName: "synthetic.runner-1", state: "caught-up", lastProcessed: 0 }),
          ]),
        );
        return { trace, errors, outcomes };
      };
      const baseline = await runScenario();
      const observations: WorkerHolderLifecycleEvent[] = [];
      const recording = await runScenario({
        holderLifecycle: (event) => {
          observations.push(event);
        },
      });
      const throwing = await runScenario({
        holderLifecycle: () => {
          throw new Error("synthetic observer failure");
        },
      });
      expect(observations.length).toBeGreaterThan(0);
      expect(recording).toEqual(baseline);
      expect(throwing.trace).toEqual(baseline.trace);
      expect(throwing.outcomes).toEqual(baseline.outcomes);
      expect(throwing.errors.filter((error) => error !== "synthetic observer failure")).toEqual(baseline.errors);
      expect(throwing.errors.filter((error) => error === "synthetic observer failure")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("observes projection-group holder intervals", async () => {
    const events: WorkerHolderLifecycleEvent[] = [];
    const runGate = holderTestGate();
    const statusGate = holderTestGate();
    const statusCalls: string[] = [];
    const names = ["synthetic.holder-a", "synthetic.holder-b"];
    const runners: WorkerRunner[] = names.map((name) => {
      let passes = 0;
      return {
        name,
        kind: "projection-group",
        runOnce: async (context) => {
          if (++passes === 1) await runGate.promise;
          else await holderTestAbort(context);
          return { processed: 1, lastGlobalPosition: "1" as never };
        },
      };
    });
    const loop = createWorkerRunnerLoop({
      workerId: "synthetic-worker",
      controlPlane: createAlwaysLeasedControlPlane({
        recordRunnerStatus: async (status) => {
          if (status.lastProcessed === 1) {
            statusCalls.push(status.runnerName);
            await statusGate.promise;
          }
        },
      }),
      runners,
      maxConcurrentRunners: 2,
      leaseTtlMs: 60_000,
      leaseRenewIntervalMs: 60_000,
      pollIntervalMs: 5,
      observer: {
        holderLifecycle: (event) => {
          events.push(event);
        },
      },
    });
    loop.start();
    try {
      await vi.waitFor(() => expect(events.filter((event) => event.phase === "run-start")).toHaveLength(2));
      for (const name of names) {
        expect(events.filter((event) => event.runnerName === name).map((event) => event.phase)).toEqual([
          "acquired",
          "pass-start",
          "run-start",
        ]);
      }
      runGate.resolve();
      await vi.waitFor(() => expect(statusCalls).toHaveLength(2));
      for (const name of names) {
        expect(events.filter((event) => event.runnerName === name).map((event) => event.phase)).toEqual([
          "acquired",
          "pass-start",
          "run-start",
          "run-end",
        ]);
      }
      statusGate.resolve();
      await vi.waitFor(() => expect(events.filter((event) => event.phase === "run-start")).toHaveLength(4));
      const acquired = events.filter((event) => event.phase === "acquired");
      expect(new Set(acquired.map((event) => event.leaseIntervalId))).toHaveLength(2);
      for (const acquisition of acquired) {
        const interval = events.filter((event) => event.leaseIntervalId === acquisition.leaseIntervalId);
        expect(interval.every((event) => event.runnerName === acquisition.runnerName)).toBe(true);
        expect(events.filter((event) => event.runnerName === acquisition.runnerName)).toEqual(interval);
        expect(interval).toMatchObject([
          { phase: "acquired" },
          { phase: "pass-start", passSeq: 1 },
          { phase: "run-start", passSeq: 1 },
          { phase: "run-end", passSeq: 1, outcome: "success" },
          { phase: "pass-end", passSeq: 1, outcome: "success", disposition: "retained", processed: 1 },
          { phase: "pass-start", passSeq: 2 },
          { phase: "run-start", passSeq: 2 },
        ]);
      }
    } finally {
      runGate.resolve();
      statusGate.resolve();
      await loop.stop();
    }
    for (const name of names) {
      expect(events.filter((event) => event.runnerName === name).slice(-3)).toMatchObject([
        { phase: "run-end", outcome: "cancelled" },
        { phase: "pass-end", outcome: "cancelled", disposition: "release-pending" },
        { phase: "released", reason: "stop" },
      ]);
    }
    expect(events.every((event) => Number.isFinite(Date.parse(event.timestamp)) && event.elapsedMs >= 0)).toBe(true);
  });

  it("observes idle yield and a fresh holder interval on reacquisition", async () => {
    const events: WorkerHolderLifecycleEvent[] = [];
    let passes = 0;
    const loop = createWorkerRunnerLoop({
      workerId: "synthetic-worker",
      controlPlane: createAlwaysLeasedControlPlane(),
      runners: [
        {
          name: "synthetic.holder-idle",
          kind: "projection-group",
          runOnce: async (context) => {
            if (++passes > 1) await holderTestAbort(context);
            return { processed: 0, lastGlobalPosition: "0" as never };
          },
        },
      ],
      maxConcurrentRunners: 1,
      leaseTtlMs: 60_000,
      leaseRenewIntervalMs: 60_000,
      pollIntervalMs: 5,
      observer: {
        holderLifecycle: (event) => {
          events.push(event);
        },
      },
    });
    loop.start();
    try {
      await vi.waitFor(() => expect(events.filter((event) => event.phase === "run-start")).toHaveLength(2));
      const [first, second] = events.filter((event) => event.phase === "acquired");
      expect(first).toBeDefined();
      expect(second).toBeDefined();
      expect(second?.leaseIntervalId).not.toBe(first?.leaseIntervalId);
      expect(events.filter((event) => event.leaseIntervalId === first?.leaseIntervalId)).toMatchObject([
        { phase: "acquired" },
        { phase: "pass-start", passSeq: 1 },
        { phase: "run-start", passSeq: 1 },
        { phase: "run-end", outcome: "success" },
        { phase: "pass-end", outcome: "success", disposition: "release-pending", processed: 0 },
        { phase: "released", reason: "idle" },
      ]);
      expect(events.slice(6)).toMatchObject([
        { phase: "acquired", leaseIntervalId: second?.leaseIntervalId },
        { phase: "pass-start", passSeq: 1, leaseIntervalId: second?.leaseIntervalId },
        { phase: "run-start", passSeq: 1, leaseIntervalId: second?.leaseIntervalId },
      ]);
    } finally {
      await loop.stop();
    }
  });

  it("observes renewal loss during a run and a new lease incarnation", async () => {
    const events: WorkerHolderLifecycleEvent[] = [];
    let renewals = 0;
    const loop = createWorkerRunnerLoop({
      workerId: "synthetic-worker",
      controlPlane: createAlwaysLeasedControlPlane({ renewLease: async () => ++renewals > 1 }),
      runners: [
        {
          name: "synthetic.holder-renewal-loss",
          kind: "projection-group",
          runOnce: async (context) => {
            await holderTestAbort(context);
            return { processed: 1, lastGlobalPosition: "1" as never };
          },
        },
      ],
      maxConcurrentRunners: 1,
      leaseTtlMs: 60_000,
      leaseRenewIntervalMs: 5,
      pollIntervalMs: 5,
      observer: {
        holderLifecycle: (event) => {
          events.push(event);
        },
      },
    });
    loop.start();
    try {
      await vi.waitFor(() => expect(events.filter((event) => event.phase === "run-start")).toHaveLength(2));
      const [first, second] = events.filter((event) => event.phase === "acquired");
      expect(first).toBeDefined();
      expect(second).toBeDefined();
      expect(second?.leaseIntervalId).not.toBe(first?.leaseIntervalId);
      expect(events.filter((event) => event.leaseIntervalId === first?.leaseIntervalId)).toMatchObject([
        { phase: "acquired" },
        { phase: "pass-start", passSeq: 1 },
        { phase: "run-start", passSeq: 1 },
        { phase: "lost", reason: "renewal-loss" },
        { phase: "run-end", outcome: "lease-lost" },
        { phase: "pass-end", outcome: "lease-lost", disposition: "lost" },
        { phase: "released", reason: "renewal-loss" },
      ]);
      expect(events.slice(7)).toMatchObject([
        { phase: "acquired", leaseIntervalId: second?.leaseIntervalId },
        { phase: "pass-start", passSeq: 1, leaseIntervalId: second?.leaseIntervalId },
        { phase: "run-start", passSeq: 1, leaseIntervalId: second?.leaseIntervalId },
      ]);
    } finally {
      await loop.stop();
    }
  });

  it("observes failed idle release without a false released boundary", async () => {
    const events: WorkerHolderLifecycleEvent[] = [];
    const failure = new Error("synthetic release failure");
    const onError = vi.fn();
    const loop = createWorkerRunnerLoop({
      workerId: "synthetic-worker",
      controlPlane: createAlwaysLeasedControlPlane({
        releaseLease: async () => {
          throw failure;
        },
      }),
      runners: [
        {
          name: "synthetic.holder-failed-release",
          kind: "projection-group",
          runOnce: async () => ({ processed: 0, lastGlobalPosition: "0" as never }),
        },
      ],
      maxConcurrentRunners: 1,
      leaseTtlMs: 60_000,
      leaseRenewIntervalMs: 60_000,
      pollIntervalMs: 60_000,
      observer: {
        holderLifecycle: (event) => {
          events.push(event);
        },
      },
      onError,
    });
    loop.start();
    try {
      await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(failure, expect.anything()));
      expect(events).toMatchObject([
        { phase: "acquired" },
        { phase: "pass-start", passSeq: 1 },
        { phase: "run-start", passSeq: 1 },
        { phase: "run-end", outcome: "success" },
        { phase: "pass-end", outcome: "success", disposition: "release-pending", processed: 0 },
        { phase: "release-failed", reason: "idle" },
      ]);
    } finally {
      await loop.stop();
    }
    expect(new Set(events.map((event) => event.leaseIntervalId))).toHaveLength(1);
    expect(events.some((event) => event.phase === "released")).toBe(false);
  });

  it("deduplicates stale-lease release while idle release is in flight", async () => {
    const events: WorkerHolderLifecycleEvent[] = [];
    const releaseGate = holderTestGate();
    const releaseLease = vi.fn(async () => releaseGate.promise);
    let passes = 0;
    const loop = createWorkerRunnerLoop({
      workerId: "synthetic-worker",
      controlPlane: createAlwaysLeasedControlPlane({ releaseLease }),
      runners: [
        {
          name: "synthetic.holder-stale",
          kind: "projection-group",
          runOnce: async (context) => {
            if (++passes > 1) await holderTestAbort(context);
            return { processed: 0, lastGlobalPosition: "0" as never };
          },
        },
      ],
      maxConcurrentRunners: 1,
      leaseTtlMs: 60_000,
      leaseRenewIntervalMs: 60_000,
      pollIntervalMs: 60_000,
      observer: {
        holderLifecycle: (event) => {
          events.push(event);
        },
      },
    });
    loop.start();
    try {
      await vi.waitFor(() => expect(releaseLease).toHaveBeenCalledTimes(1));
      expect(loop.status().activeRunnerCount).toBe(0);
      loop.nudge();
      await vi.waitFor(() => expect(loop.status().activeRunnerCount).toBe(1));
      expect(events.map((event) => event.phase)).toEqual([
        "acquired",
        "pass-start",
        "run-start",
        "run-end",
        "pass-end",
      ]);
      releaseGate.resolve();
      await vi.waitFor(() => expect(events.filter((event) => event.phase === "run-start")).toHaveLength(2));
      expect(releaseLease).toHaveBeenCalledTimes(1);
      const firstId = events[0]?.leaseIntervalId;
      expect(events.filter((event) => event.leaseIntervalId === firstId)).toMatchObject([
        { phase: "acquired" },
        { phase: "pass-start" },
        { phase: "run-start" },
        { phase: "run-end", outcome: "success" },
        { phase: "pass-end", disposition: "release-pending", processed: 0 },
        { phase: "released", reason: "idle" },
      ]);
    } finally {
      releaseGate.resolve();
      await loop.stop();
    }
    const terminals = events.filter(
      (event) =>
        event.leaseIntervalId === events[0]?.leaseIntervalId &&
        (event.phase === "released" || event.phase === "release-failed"),
    );
    expect(terminals).toHaveLength(1);
    expect(terminals[0]).toMatchObject({ phase: "released", reason: "idle" });
  });

  it("distinguishes retained and blocked synthetic holder intervals", async () => {
    const controls = new Map<string, WorkerHolderLifecycleEvent[]>();
    for (const mode of ["retained", "blocked"] as const) {
      const events: WorkerHolderLifecycleEvent[] = [];
      controls.set(mode, events);
      let passes = 0;
      const loop = createWorkerRunnerLoop({
        workerId: "synthetic-worker",
        controlPlane: createAlwaysLeasedControlPlane(),
        runners: [
          {
            name: `synthetic.holder-${mode}`,
            kind: "projection-group",
            runOnce: async (context) => {
              if (++passes > 1 || mode === "blocked") await holderTestAbort(context);
              return { processed: 1, lastGlobalPosition: "1" as never };
            },
          },
        ],
        maxConcurrentRunners: 1,
        leaseTtlMs: 60_000,
        leaseRenewIntervalMs: 60_000,
        pollIntervalMs: 60_000,
        observer: {
          holderLifecycle: (event) => {
            events.push(event);
          },
        },
      });
      loop.start();
      try {
        await vi.waitFor(() =>
          expect(events.filter((event) => event.phase === "run-start")).toHaveLength(mode === "retained" ? 2 : 1),
        );
        if (mode === "retained") {
          expect(events.map((event) => event.phase)).toEqual([
            "acquired",
            "pass-start",
            "run-start",
            "run-end",
            "pass-end",
            "pass-start",
            "run-start",
          ]);
          const end = events[4];
          const next = events[5];
          expect(end).toMatchObject({ phase: "pass-end", disposition: "retained", passSeq: 1 });
          expect(next).toMatchObject({ phase: "pass-start", passSeq: 2, leaseIntervalId: end?.leaseIntervalId });
          expect(next!.elapsedMs).toBeGreaterThan(end!.elapsedMs);
        } else {
          expect(events.map((event) => event.phase)).toEqual(["acquired", "pass-start", "run-start"]);
        }
      } finally {
        await loop.stop();
      }
      expect(events.slice(-3)).toMatchObject([
        { phase: "run-end", outcome: "cancelled" },
        { phase: "pass-end", outcome: "cancelled", disposition: "release-pending" },
        { phase: "released", reason: "stop" },
      ]);
      expect(events.filter((event) => event.phase === "pass-end" && event.outcome === "cancelled")).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ disposition: "retained" })]),
      );
    }
    expect(
      controls.get("retained")?.filter((event) => event.phase === "pass-end" && event.disposition === "retained"),
    ).toHaveLength(1);
    expect(
      controls.get("blocked")?.filter((event) => event.phase === "pass-end" && event.disposition === "retained"),
    ).toHaveLength(0);
  });

  it("keeps holder observation silent for non-projection runners", async () => {
    const holderLifecycle = vi.fn();
    const runOnce = vi.fn(async (context?: ProjectionRunContext) => {
      await holderTestAbort(context);
      return { processed: 0, lastGlobalPosition: "0" as never };
    });
    const loop = createWorkerRunnerLoop({
      workerId: "synthetic-worker",
      controlPlane: createAlwaysLeasedControlPlane(),
      runners: [{ name: "synthetic.job", kind: "job", runOnce }],
      maxConcurrentRunners: 1,
      leaseTtlMs: 60_000,
      leaseRenewIntervalMs: 60_000,
      pollIntervalMs: 60_000,
      observer: { holderLifecycle },
    });
    loop.start();
    try {
      await vi.waitFor(() => expect(runOnce).toHaveBeenCalledTimes(1));
    } finally {
      await loop.stop();
    }
    expect(holderLifecycle).not.toHaveBeenCalled();
  });

  it.each([
    ["the worker is asked to stop", true],
    ["the runner's lease is lost", false],
  ])("tells a runner whether %s", async (_case, stops) => {
    let first: AbortSignal | undefined;
    const loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane: createAlwaysLeasedControlPlane({ renewLease: async () => stops }),
      runners: [
        {
          name: "catalog.import",
          kind: "job",
          runOnce: async (context) => {
            const signal = context!.signal!;
            first ??= signal;
            await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
            return { processed: 0, lastGlobalPosition: "0" as never };
          },
        },
      ],
      maxConcurrentRunners: 1,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 5,
      pollIntervalMs: 5,
      onError: () => undefined,
    });

    loop.start();
    try {
      await vi.waitFor(() => expect(first).toBeDefined());
      if (!stops) await vi.waitFor(() => expect(first?.aborted).toBe(true));
    } finally {
      await loop.stop();
    }
    expect(first?.aborted).toBe(true);
    expect(stoppedByWorker(first)).toBe(stops);
  });

  it("retains a thrown projection-group pass through failure backoff", async () => {
    const events: Array<Record<string, unknown>> = [];
    const loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane: createAlwaysLeasedControlPlane(),
      runners: [
        {
          name: "catalog.listing",
          kind: "projection-group",
          runOnce: async (context) => {
            if (events.filter((event) => event.phase === "pass-end").length >= 2) {
              await new Promise<void>((resolve) =>
                context?.signal?.addEventListener("abort", () => resolve(), { once: true }),
              );
            }
            throw new Error("synthetic failure");
          },
        },
      ],
      maxConcurrentRunners: 1,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 100,
      pollIntervalMs: 5,
      failureBackoffBaseMs: 20,
      failureBackoffMaxMs: 20,
      observer: {
        holderLifecycle: (event) => events.push(event as unknown as Record<string, unknown>),
      },
      onError: () => undefined,
    });

    loop.start();
    try {
      await vi.waitFor(() => {
        expect(events.filter((event) => event.phase === "pass-end").length).toBeGreaterThanOrEqual(1);
      });
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ phase: "run-end", outcome: "error" }),
          expect.objectContaining({ phase: "pass-end", outcome: "error", disposition: "retained" }),
        ]),
      );
      expect(events.some((event) => event.phase === "released")).toBe(false);
      await vi.waitFor(() => {
        expect(events.filter((event) => event.phase === "pass-end").length).toBeGreaterThanOrEqual(2);
      });
      const acquired = events.find((event) => event.phase === "acquired");
      expect(
        events
          .filter((event) => event.phase === "pass-start")
          .every((event) => event.leaseIntervalId === acquired?.leaseIntervalId),
      ).toBe(true);
    } finally {
      await loop.stop();
    }
  });

  it("isolates a throwing holder callback and reports it once", async () => {
    const onError = vi.fn();
    const callback = vi.fn(() => {
      throw new Error("observer failure");
    });
    const loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane: createAlwaysLeasedControlPlane(),
      runners: [
        {
          name: "catalog.listing",
          kind: "projection-group",
          runOnce: async () => ({ processed: 0, lastGlobalPosition: "0" as never }),
        },
      ],
      maxConcurrentRunners: 1,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 100,
      pollIntervalMs: 5,
      observer: { holderLifecycle: callback },
      onError,
    });

    loop.start();
    try {
      await vi.waitFor(() => expect(callback).toHaveBeenCalled());
    } finally {
      await loop.stop();
    }
    expect(onError).toHaveBeenCalledTimes(1);
    expect(loop.status().stopped).toBe(true);
  });

  it("rotates through runners when concurrency is lower than the runner count", async () => {
    const calls: string[] = [];
    const controlPlane = createAlwaysLeasedControlPlane();
    const runners = Array.from({ length: 5 }, (_, index): WorkerRunner => {
      const name = `runner-${index + 1}`;
      return {
        name,
        kind: "projector",
        runOnce: async () => {
          calls.push(name);
          return { processed: 0, lastGlobalPosition: "0" as never };
        },
      };
    });
    const loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane,
      runners,
      maxConcurrentRunners: 2,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 100,
      pollIntervalMs: 5,
    });

    loop.start();
    try {
      await vi.waitFor(() => {
        expect(new Set(calls)).toEqual(new Set(runners.map((runner) => runner.name)));
      });
    } finally {
      await loop.stop();
    }
  });

  it("runs one bounded batch per scheduling turn so busy runners do not monopolize the loop", async () => {
    const calls: string[] = [];
    const statuses: Array<Readonly<{ runnerName: string; state: string; lastProcessed?: number }>> = [];
    const controlPlane = createAlwaysLeasedControlPlane({
      recordRunnerStatus: async (status) => {
        statuses.push(status);
      },
    });
    const busyRunner: WorkerRunner = {
      name: "busy-projector",
      kind: "projector",
      runOnce: async () => {
        calls.push("busy-projector");
        return { processed: 1, lastGlobalPosition: String(calls.length) as never };
      },
    };
    const readyRunner: WorkerRunner = {
      name: "ready-projector",
      kind: "projector",
      runOnce: async () => {
        calls.push("ready-projector");
        return { processed: 0, lastGlobalPosition: "0" as never };
      },
    };
    const loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane,
      runners: [busyRunner, readyRunner],
      maxConcurrentRunners: 1,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 100,
      pollIntervalMs: 5,
    });

    loop.start();
    try {
      await vi.waitFor(() => {
        expect(calls).toContain("ready-projector");
      });
    } finally {
      await loop.stop();
    }

    expect(calls[0]).toBe("busy-projector");
    expect(calls).toContain("ready-projector");
    expect(statuses).toContainEqual(
      expect.objectContaining({
        runnerName: "busy-projector",
        state: "running",
        lastProcessed: 1,
      }),
    );
    expect(statuses).toContainEqual(
      expect.objectContaining({
        runnerName: "ready-projector",
        state: "caught-up",
        lastProcessed: 0,
      }),
    );
  });

  it("holds an idle runner lease across passes and renews without reacquire or release churn", async () => {
    let acquireCalls = 0;
    let renewCalls = 0;
    let releaseCalls = 0;
    let runs = 0;
    const controlPlane = createAlwaysLeasedControlPlane({
      acquireLease: async (input) => {
        acquireCalls += 1;
        return {
          leaseName: input.leaseName,
          ownerId: input.ownerId,
          fencingToken: String(acquireCalls),
          expiresAt: new Date(Date.now() + input.ttlMs).toISOString(),
        };
      },
      renewLease: async () => {
        renewCalls += 1;
        return true;
      },
      releaseLease: async () => {
        releaseCalls += 1;
      },
    });
    // Non-projection-group runners (jobs, wake lanes) keep their leases across
    // idle passes — only projection-group leases yield on idle (#4730), since
    // wake runners and recovery operations contend for that exact lease.
    const runner: WorkerRunner = {
      name: "idle-job",
      kind: "job",
      runOnce: async () => {
        runs += 1;
        return { processed: 0, lastGlobalPosition: "0" as never };
      },
    };
    const loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane,
      runners: [runner],
      maxConcurrentRunners: 1,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 25,
      pollIntervalMs: 2,
    });

    loop.start();
    try {
      await vi.waitFor(() => {
        expect(runs).toBeGreaterThanOrEqual(3);
      });
      expect(acquireCalls).toBe(1);
      expect(releaseCalls).toBe(0);

      await vi.waitFor(() => {
        expect(renewCalls).toBeGreaterThanOrEqual(1);
      });
      expect(acquireCalls).toBe(1);
      expect(releaseCalls).toBe(0);
    } finally {
      await loop.stop();
    }

    expect(releaseCalls).toBe(1);
  });

  it("yields a degraded projection-group lease when idle so a blocked-stream retry operation can acquire it", async () => {
    // Regression for #4496: a caught-up projection-group runner that still has
    // parked blocked streams must release the shared `projection-group:<name>`
    // lease between idle passes so the queued blocked-stream retry operation
    // (which acquires that exact lease, frequently on another worker) can take
    // it and re-apply the parked poison. Before the fix the idle group runner
    // hoarded the lease and every retry operation failed with "Projection
    // runner lease ... is already active", so no projection-handler/config/
    // migration fix could ever bite.
    let acquireCalls = 0;
    let releaseCalls = 0;
    let runs = 0;
    const controlPlane = createAlwaysLeasedControlPlane({
      acquireLease: async (input) => {
        acquireCalls += 1;
        return {
          leaseName: input.leaseName,
          ownerId: input.ownerId,
          fencingToken: String(acquireCalls),
          expiresAt: new Date(Date.now() + input.ttlMs).toISOString(),
        };
      },
      renewLease: async () => true,
      releaseLease: async () => {
        releaseCalls += 1;
      },
    });
    const degradedGroupRunner: WorkerRunner = {
      name: "discovery.discovery-item-detail-projection",
      kind: "projection-group",
      // Caught up (nothing new to process) but still parking blocked streams.
      runOnce: async () => {
        runs += 1;
        return {
          processed: 0,
          lastGlobalPosition: "0" as never,
          state: "degraded",
          blockedStreams: 3,
          poisonEvents: 3,
        };
      },
    };
    const loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane,
      runners: [degradedGroupRunner],
      maxConcurrentRunners: 1,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 100,
      pollIntervalMs: 2,
    });

    loop.start();
    try {
      // Each idle-but-degraded pass releases the lease and re-acquires on the
      // next pass, so the queued retry operation gets a window to acquire it.
      await vi.waitFor(() => {
        expect(runs).toBeGreaterThanOrEqual(3);
        expect(releaseCalls).toBeGreaterThanOrEqual(2);
      });
      expect(acquireCalls).toBeGreaterThanOrEqual(3);
    } finally {
      await loop.stop();
    }
  });

  it("yields a healthy idle projection-group lease so wake runners on other workers can run the group", async () => {
    // Regression for #4730: the polling loop used to hold a caught-up group's
    // lease across idle passes ("never churned"). In multi-worker topology
    // that starved the wake fast path completely — a checkout hot wake intent
    // was observed claim/deferring "projection group lease was busy" every
    // second for 3+ minutes and finally completing `already-satisfied` only
    // after the holder's polling rotation advanced the checkpoint itself.
    // Read-after-write freshness must run at wake latency, not rotation
    // latency, so every idle pass releases the lease and re-acquires on the
    // next visit.
    let acquireCalls = 0;
    let releaseCalls = 0;
    let runs = 0;
    const controlPlane = createAlwaysLeasedControlPlane({
      acquireLease: async (input) => {
        acquireCalls += 1;
        return {
          leaseName: input.leaseName,
          ownerId: input.ownerId,
          fencingToken: String(acquireCalls),
          expiresAt: new Date(Date.now() + input.ttlMs).toISOString(),
        };
      },
      renewLease: async () => true,
      releaseLease: async () => {
        releaseCalls += 1;
      },
    });
    const healthyGroupRunner: WorkerRunner = {
      name: "checkout.checkout.session-projection",
      kind: "projection-group",
      runOnce: async () => {
        runs += 1;
        return { processed: 0, lastGlobalPosition: "0" as never, state: "caught-up", blockedStreams: 0 };
      },
    };
    const loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane,
      runners: [healthyGroupRunner],
      maxConcurrentRunners: 1,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 100,
      pollIntervalMs: 2,
    });

    loop.start();
    try {
      // Every idle pass releases the lease (a wake or recovery operation can
      // acquire it in the gap) and the next pass re-acquires.
      await vi.waitFor(() => {
        expect(runs).toBeGreaterThanOrEqual(3);
        expect(releaseCalls).toBeGreaterThanOrEqual(2);
      });
      expect(acquireCalls).toBeGreaterThanOrEqual(3);
    } finally {
      await loop.stop();
    }
  });

  it("hands off a productive projection-group lease when a matching hot wake is nudged", async () => {
    const events: WorkerHolderLifecycleEvent[] = [];
    const firstPass = holderTestGate();
    const releaseLease = vi.fn(async () => {});
    let runs = 0;
    const runner: WorkerRunner = {
      name: "auth.auth-identity-user-projection",
      kind: "projection-group",
      runOnce: async (context) => {
        runs += 1;
        if (runs === 1) {
          await firstPass.promise;
        } else {
          await holderTestAbort(context);
        }
        return { processed: 1, lastGlobalPosition: "1" as never, state: "running" };
      },
    };
    const loop = createWorkerRunnerLoop({
      workerId: "auth-worker",
      controlPlane: createAlwaysLeasedControlPlane({ releaseLease }),
      runners: [runner],
      maxConcurrentRunners: 1,
      leaseTtlMs: 30_000,
      leaseRenewIntervalMs: 10_000,
      pollIntervalMs: 1_000,
      observer: { holderLifecycle: (event) => events.push(event) },
    });

    loop.start();
    try {
      await vi.waitFor(() => expect(events.some((event) => event.phase === "run-start")).toBe(true));
      requestTestHotWake(loop, runner.name);
      firstPass.resolve();
      await vi.waitFor(() => expect(releaseLease).toHaveBeenCalledTimes(1));
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ phase: "pass-end", outcome: "success", disposition: "release-pending" }),
          expect.objectContaining({ phase: "released", reason: "idle" }),
        ]),
      );
      // The yielding loop must not reacquire before the deferred wake has a
      // terminal signal. The existing lease TTL is the liveness fallback.
      expect(runs).toBe(1);
      loop.completeProjectionWakeLeaseHandoff(runner.name, testHotWake);
      await vi.waitFor(() => expect(runs).toBeGreaterThan(1));
    } finally {
      await loop.stop();
    }
  });

  it("serves a pending hot wake before productive continuation reacquires the fenced lease", async () => {
    vi.useFakeTimers();
    const firstPass = holderTestGate();
    const leases = new Map<string, PlatformLease>();
    const events: WorkerHolderLifecycleEvent[] = [];
    let fence = 0;
    let runs = 0;
    const controlPlane = createAlwaysLeasedControlPlane({
      acquireLease: async (input) => {
        if (leases.has(input.leaseName)) return null;
        const lease = {
          leaseName: input.leaseName,
          ownerId: input.ownerId,
          fencingToken: String(++fence),
          expiresAt: new Date(Date.now() + input.ttlMs).toISOString(),
        };
        leases.set(input.leaseName, lease);
        return lease;
      },
      releaseLease: async (lease) => {
        if (leases.get(lease.leaseName)?.fencingToken === lease.fencingToken) leases.delete(lease.leaseName);
      },
    });
    const runner: WorkerRunner = {
      name: "auth.auth-identity-user-projection",
      kind: "projection-group",
      runOnce: async (context) => {
        runs += 1;
        if (runs === 1) await firstPass.promise;
        else await holderTestAbort(context);
        return { processed: 1, lastGlobalPosition: String(runs) as never, state: "running" };
      },
    };
    const leaseName = createWorkerRunnerLeaseName(runner);
    const loop = createWorkerRunnerLoop({
      workerId: "productive-auth-holder",
      controlPlane,
      runners: [runner],
      maxConcurrentRunners: 1,
      leaseTtlMs: 30_000,
      leaseRenewIntervalMs: 10_000,
      pollIntervalMs: 1_000,
      observer: { holderLifecycle: (event) => events.push(event) },
    });
    try {
      loop.start();
      await vi.advanceTimersByTimeAsync(1);
      expect(runs).toBe(1);
      const holder = leases.get(leaseName)!;
      requestTestHotWake(loop, runner.name);
      expect(await controlPlane.acquireLease({ leaseName, ownerId: "hot-api-wait", ttlMs: 30_000 })).toBeNull();
      expect(events.filter((event) => event.phase === "released")).toEqual([]);
      firstPass.resolve();
      await vi.advanceTimersByTimeAsync(1);
      expect(events).toContainEqual(expect.objectContaining({ phase: "released", reason: "idle" }));
      // Keep the post-handoff continuation pending beyond the real read budget.
      // Removing the reacquire guard enters run two instead of failing a fixture wait.
      await vi.advanceTimersByTimeAsync(2_500);
      expect(runs).toBe(1);
      const wake = await controlPlane.acquireLease({ leaseName, ownerId: "hot-api-wait", ttlMs: 30_000 });
      expect(wake).not.toBeNull();
      expect(BigInt(wake!.fencingToken)).toBeGreaterThan(BigInt(holder.fencingToken));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(runs).toBe(1);
      await controlPlane.releaseLease(wake!);
      loop.completeProjectionWakeLeaseHandoff(runner.name, testHotWake);
      await vi.advanceTimersByTimeAsync(1);
      expect(runs).toBe(2);
    } finally {
      firstPass.resolve();
      await loop.stop();
      vi.useRealTimers();
    }
  });

  it("does not park continuation when the hot wake completes before handoff release resolves", async () => {
    vi.useFakeTimers();
    const firstPass = holderTestGate();
    const release = holderTestGate();
    let runs = 0;
    const runner: WorkerRunner = {
      name: "auth.auth-identity-user-projection",
      kind: "projection-group",
      runOnce: async (context) => {
        runs += 1;
        if (runs === 1) await firstPass.promise;
        else if (runs > 2) await holderTestAbort(context);
        return { processed: 1, lastGlobalPosition: String(runs) as never, state: "running" };
      },
    };
    const releaseLease = vi.fn(async () => release.promise);
    const loop = createWorkerRunnerLoop({
      workerId: "auth-early-wake-completion",
      controlPlane: createAlwaysLeasedControlPlane({ releaseLease }),
      runners: [runner],
      maxConcurrentRunners: 1,
      leaseTtlMs: 30_000,
      leaseRenewIntervalMs: 10_000,
      pollIntervalMs: 1_000,
    });
    try {
      loop.start();
      await vi.advanceTimersByTimeAsync(1);
      requestTestHotWake(loop, runner.name);
      firstPass.resolve();
      await vi.advanceTimersByTimeAsync(1);
      expect(releaseLease).toHaveBeenCalledTimes(1);
      loop.completeProjectionWakeLeaseHandoff(runner.name, testHotWake);
      release.resolve();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(runs).toBe(3);
    } finally {
      firstPass.resolve();
      release.resolve();
      await loop.stop();
      vi.useRealTimers();
    }
  });

  it.each(["before miss", "after miss", "before delayed grant"] as const)(
    "reserves the shared lease when poller B sees the wake %s",
    async (arrival) => {
      vi.useFakeTimers();
      const firstPass = holderTestGate();
      const miss = holderTestGate();
      const leaseName = "projection-group:auth.auth-identity-user-projection";
      let held: PlatformLease | null = null;
      let fence = 0;
      let runsA = 0;
      let runsB = 0;
      const enteredAcquisition = vi.fn();
      const released: PlatformLease[] = [];
      const controlPlane = createAlwaysLeasedControlPlane({
        acquireLease: async (input) => {
          if (input.ownerId === "synthetic-poller-B") {
            enteredAcquisition();
            await miss.promise;
          }
          if (held) {
            return null;
          }
          held = {
            leaseName: input.leaseName,
            ownerId: input.ownerId,
            fencingToken: String(++fence),
            expiresAt: new Date(Date.now() + input.ttlMs).toISOString(),
          };
          return held;
        },
        releaseLease: async (lease) => {
          released.push(lease);
          if (held?.fencingToken === lease.fencingToken) held = null;
        },
      });
      const runnerName = "auth.auth-identity-user-projection";
      const createPoller = (id: string, runOnce: WorkerRunner["runOnce"]) =>
        createWorkerRunnerLoop({
          workerId: id,
          controlPlane,
          runners: [{ name: runnerName, kind: "projection-group", runOnce }],
          maxConcurrentRunners: 1,
          leaseTtlMs: 30_000,
          leaseRenewIntervalMs: 10_000,
          pollIntervalMs: 100,
        });
      const productive = { processed: 1, lastGlobalPosition: "1" as never, state: "running" as const };
      const pollerA = createPoller("synthetic-poller-A", async (context) => {
        if (++runsA === 1) await firstPass.promise;
        else await holderTestAbort(context);
        return productive;
      });
      const pollerB = createPoller("synthetic-poller-B", async (context) => {
        runsB += 1;
        await holderTestAbort(context);
        return productive;
      });
      const retryWake = () => controlPlane.acquireLease({ leaseName, ownerId: "synthetic-hot-wake", ttlMs: 30_000 });

      try {
        pollerA.start();
        await vi.advanceTimersByTimeAsync(1);
        pollerB.start();
        await vi.advanceTimersByTimeAsync(1);
        expect(enteredAcquisition).toHaveBeenCalledTimes(1);
        requestTestHotWake(pollerA, runnerName);
        if (arrival !== "after miss") requestTestHotWake(pollerB, runnerName);
        expect(await retryWake()).toBeNull();
        if (arrival === "before delayed grant") {
          firstPass.resolve();
          await vi.advanceTimersByTimeAsync(1);
          expect(released.map((lease) => lease.fencingToken)).toEqual(["1"]);
          miss.resolve();
        } else {
          miss.resolve();
          await vi.advanceTimersByTimeAsync(1);
          expect(pollerB.status().leaseMissCount).toBeGreaterThanOrEqual(1);
          if (arrival === "after miss") requestTestHotWake(pollerB, runnerName);
          firstPass.resolve();
        }
        await vi.advanceTimersByTimeAsync(101);
        const expectedPollerFences = arrival === "before delayed grant" ? ["1", "2"] : ["1"];
        expect({ runsA, runsB, released: released.map((lease) => lease.fencingToken) }).toEqual({
          runsA: 1,
          runsB: 0,
          released: expectedPollerFences,
        });
        const wake = await retryWake();
        expect(wake).toMatchObject({
          ownerId: "synthetic-hot-wake",
          fencingToken: String(expectedPollerFences.length + 1),
        });
        await controlPlane.releaseLease(wake!);
        // No terminal lifecycle callback on this replica: fall back at the TTL.
        await vi.advanceTimersByTimeAsync(30_001);
        expect(runsA + runsB).toBe(2);
      } finally {
        firstPass.resolve();
        miss.resolve();
        await Promise.all([pollerA.stop(), pollerB.stop()]);
        vi.useRealTimers();
      }
    },
  );

  it("ignores a stale hot-wake nudge when the projection group is not held", async () => {
    vi.useFakeTimers();
    const releaseLease = vi.fn(async () => {});
    let runs = 0;
    const runner: WorkerRunner = {
      name: "auth.auth-identity-user-projection",
      kind: "projection-group",
      runOnce: async () => {
        runs += 1;
        return { processed: 1, lastGlobalPosition: String(runs) as never, state: "running" };
      },
    };
    const loop = createWorkerRunnerLoop({
      workerId: "auth-worker-stale-nudge",
      controlPlane: createAlwaysLeasedControlPlane({ releaseLease }),
      runners: [runner],
      maxConcurrentRunners: 1,
      leaseTtlMs: 30_000,
      leaseRenewIntervalMs: 10_000,
      pollIntervalMs: 60_000,
    });

    try {
      loop.requestProjectionWakeLeaseHandoff(runner.name, testHotWake, Date.now() - 1);
      loop.start();
      await vi.waitFor(() => expect(runs).toBeGreaterThan(1));
      expect(releaseLease).not.toHaveBeenCalled();
    } finally {
      await loop.stop();
      vi.useRealTimers();
    }
  });

  it("clears a hot-wake request when a holder fails without releasing its lease", async () => {
    const runnerName = "auth.auth-identity-user-projection";
    let runs = 0;
    let releaseCalls = 0;
    const failureGate = holderTestGate();
    let failureEntered!: () => void;
    const failureStarted = new Promise<void>((resolve) => {
      failureEntered = resolve;
    });
    const runner: WorkerRunner = {
      name: runnerName,
      kind: "projection-group",
      runOnce: async (context) => {
        runs += 1;
        if (runs === 1) {
          failureEntered();
          await failureGate.promise;
          throw new Error("synthetic holder failure");
        }
        if (runs > 2) await holderTestAbort(context);
        return { processed: 1, lastGlobalPosition: "1" as never, state: "running" };
      },
    };
    const loop = createWorkerRunnerLoop({
      workerId: "auth-worker-failed-holder",
      controlPlane: createAlwaysLeasedControlPlane({
        releaseLease: async () => {
          releaseCalls += 1;
        },
      }),
      runners: [runner],
      maxConcurrentRunners: 1,
      leaseTtlMs: 30_000,
      leaseRenewIntervalMs: 10_000,
      pollIntervalMs: 20,
      failureBackoffBaseMs: 50,
      failureBackoffMaxMs: 50,
      onError: () => {},
    });

    loop.start();
    try {
      await failureStarted;
      requestTestHotWake(loop, runnerName);
      failureGate.resolve();
      await vi.waitFor(() => expect(runs, `releaseCalls=${releaseCalls}`).toBe(3), { timeout: 1_000 });
      expect(releaseCalls).toBe(0);
    } finally {
      await loop.stop();
    }
  });

  it("ignores hot-wake yield requests made after a holder has failed", async () => {
    vi.useFakeTimers();
    let runs = 0;
    const releaseLease = vi.fn(async () => {});
    const onError = vi.fn();
    const runner: WorkerRunner = {
      name: "auth.auth-identity-user-projection",
      kind: "projection-group",
      runOnce: async (context) => {
        runs += 1;
        if (runs === 1) throw new Error("synthetic completed holder failure");
        if (runs > 2) await holderTestAbort(context);
        return { processed: 1, lastGlobalPosition: String(runs) as never, state: "running" };
      },
    };
    const loop = createWorkerRunnerLoop({
      workerId: "auth-failed-before-wake",
      controlPlane: createAlwaysLeasedControlPlane({ releaseLease }),
      runners: [runner],
      maxConcurrentRunners: 1,
      leaseTtlMs: 30_000,
      leaseRenewIntervalMs: 10_000,
      pollIntervalMs: 100,
      failureBackoffBaseMs: 100,
      failureBackoffMaxMs: 100,
      onError,
    });
    try {
      loop.start();
      await vi.advanceTimersByTimeAsync(1);
      expect(onError).toHaveBeenCalledTimes(1);
      requestTestHotWake(loop, runner.name);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(releaseLease).not.toHaveBeenCalled();
      expect(runs).toBe(3);
    } finally {
      await loop.stop();
      vi.useRealTimers();
    }
  });

  it("keeps matching pending demand after an in-flight lease acquisition misses", async () => {
    vi.useFakeTimers();
    const runnerName = "auth.auth-identity-user-projection";
    let runs = 0;
    let acquireCalls = 0;
    let releaseCalls = 0;
    let resolveFirstAcquire!: () => void;
    const firstAcquire = new Promise<void>((resolve) => {
      resolveFirstAcquire = resolve;
    });
    const runner: WorkerRunner = {
      name: runnerName,
      kind: "projection-group",
      runOnce: async (context) => {
        runs += 1;
        if (runs > 1) await holderTestAbort(context);
        return { processed: 1, lastGlobalPosition: "1" as never, state: "running" };
      },
    };
    const loop = createWorkerRunnerLoop({
      workerId: "auth-worker-lease-miss",
      controlPlane: createAlwaysLeasedControlPlane({
        acquireLease: async (input) => {
          acquireCalls += 1;
          if (acquireCalls === 1) {
            await firstAcquire;
            return null;
          }
          return {
            leaseName: input.leaseName,
            ownerId: input.ownerId,
            fencingToken: String(acquireCalls),
            expiresAt: new Date(Date.now() + input.ttlMs).toISOString(),
          };
        },
        releaseLease: async () => {
          releaseCalls += 1;
        },
      }),
      runners: [runner],
      maxConcurrentRunners: 1,
      leaseTtlMs: 30_000,
      leaseRenewIntervalMs: 10_000,
      pollIntervalMs: 20,
    });

    loop.start();
    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(acquireCalls).toBe(1);
      requestTestHotWake(loop, runnerName);
      resolveFirstAcquire();
      await vi.advanceTimersByTimeAsync(100);
      expect(loop.status().leaseMissCount).toBe(1);
      expect(acquireCalls).toBe(1);
      loop.completeProjectionWakeLeaseHandoff(runnerName, testHotWake);
      await vi.advanceTimersByTimeAsync(1);
      expect(runs, `releaseCalls=${releaseCalls}`).toBe(2);
      expect(acquireCalls).toBe(2);
      expect(releaseCalls).toBe(0);
    } finally {
      resolveFirstAcquire();
      await loop.stop();
      vi.useRealTimers();
    }
  });

  it("busy-group-exact-receipt-read: selection of another group does not retain an inactive holder", async () => {
    vi.useFakeTimers();
    const leases = new Map<string, PlatformLease>();
    const order: string[] = [];
    const inactiveHolders: string[] = [];
    let fence = 0;
    const controlPlane = createAlwaysLeasedControlPlane({
      acquireLease: async (input) => {
        if (leases.has(input.leaseName)) return null;
        const lease = {
          leaseName: input.leaseName,
          ownerId: input.ownerId,
          fencingToken: String(++fence),
          expiresAt: new Date(Date.now() + input.ttlMs).toISOString(),
        };
        leases.set(lease.leaseName, lease);
        order.push(`acquire:${lease.leaseName}`);
        return lease;
      },
      releaseLease: async (lease) => {
        if (leases.get(lease.leaseName)?.fencingToken === lease.fencingToken) leases.delete(lease.leaseName);
        order.push(`release:${lease.leaseName}`);
      },
    });
    const backlog = [["target-1", "target-2"], ["competitor-1"]];
    const runners: WorkerRunner[] = backlog.map((events, index) => ({
      name: index === 0 ? "marketplace.receipt-target" : "inventory.competitor",
      kind: "projection-group",
      priority: () => events.length,
      runOnce: async () => {
        const event = events.shift();
        if (event) order.push(`apply:${event}`);
        return { processed: event ? 1 : 0, lastGlobalPosition: "0" as never };
      },
    }));
    const targetLeaseName = createWorkerRunnerLeaseName(runners[0]);
    const loop = createWorkerRunnerLoop({
      workerId: "receipt-poll",
      controlPlane,
      runners,
      maxConcurrentRunners: 1,
      leaseTtlMs: 30_000,
      leaseRenewIntervalMs: 10_000,
      pollIntervalMs: 1000,
      observer: {
        holderLifecycle: (event) => {
          if (event.phase === "pass-start" && event.runnerName === runners[1].name) {
            order.push("competitor-selected");
            const inactiveHolder = leases.get(targetLeaseName);
            if (inactiveHolder) inactiveHolders.push(inactiveHolder.ownerId);
          }
        },
      },
    });
    try {
      loop.start();
      await vi.advanceTimersByTimeAsync(1);
      expect(order.indexOf("apply:target-1")).toBeLessThan(order.indexOf("competitor-selected"));
      expect(order.indexOf("competitor-selected")).toBeLessThan(order.indexOf("apply:target-2"));
      expect(backlog).toEqual([[], []]);
      expect(inactiveHolders).toEqual([]);
    } finally {
      await loop.stop();
      vi.useRealTimers();
    }
  });

  it("releases a drained unselected holder for a contender, then resumes new work after polling and restart", async () => {
    vi.useFakeTimers();
    const leases = new Map<string, PlatformLease>();
    const events: WorkerHolderLifecycleEvent[] = [];
    let fence = 0;
    const controlPlane = createAlwaysLeasedControlPlane({
      acquireLease: async (input) => {
        if (leases.has(input.leaseName)) return null;
        const lease = {
          ...input,
          fencingToken: String(++fence),
          expiresAt: new Date(Date.now() + input.ttlMs).toISOString(),
        };
        leases.set(input.leaseName, lease);
        return lease;
      },
      releaseLease: async (lease) => {
        if (leases.get(lease.leaseName)?.fencingToken === lease.fencingToken) leases.delete(lease.leaseName);
      },
    });
    const pending = [1, 2, 2];
    let contender: PlatformLease | null | undefined;
    const runners: WorkerRunner[] = pending.map((_, index) => ({
      name: `handoff-${index}`,
      kind: "projection-group",
      priority: () => pending[index],
      runOnce: async () => {
        if (index === 2 && contender === undefined) {
          contender = await controlPlane.acquireLease({
            leaseName: "projection-group:handoff-0",
            ownerId: "wake",
            ttlMs: 30_000,
          });
          if (contender) await controlPlane.releaseLease(contender);
        }
        const processed = pending[index] > 0 ? 1 : 0;
        pending[index] -= processed;
        return { processed, lastGlobalPosition: "0" as never };
      },
    }));
    const options = {
      workerId: "poll",
      controlPlane,
      runners,
      maxConcurrentRunners: 2,
      leaseTtlMs: 30_000,
      leaseRenewIntervalMs: 10_000,
      pollIntervalMs: 1000,
      observer: { holderLifecycle: (event: WorkerHolderLifecycleEvent) => events.push(event) },
    };
    let loop = createWorkerRunnerLoop(options);
    try {
      loop.start();
      await vi.advanceTimersByTimeAsync(1);
      expect(contender).toBeDefined();
      expect(contender).not.toBeNull();
      const target = events.filter(
        (event) => event.runnerName === runners[0].name && !["run-start", "run-end"].includes(event.phase),
      );
      expect(target.slice(0, 4).map((event) => event.phase)).toEqual([
        "acquired",
        "pass-start",
        "pass-end",
        "released",
      ]);
      expect(target[2]).toMatchObject({ processed: 1, disposition: "retained", outcome: "success" });
      expect(target[3]).toMatchObject({ reason: "idle", leaseIntervalId: target[0].leaseIntervalId });
      expect(pending[0]).toBe(0);
      const laterContender = await controlPlane.acquireLease({
        leaseName: createWorkerRunnerLeaseName(runners[0]),
        ownerId: "wake",
        ttlMs: 30_000,
      });
      expect(laterContender).not.toBeNull();
      await controlPlane.releaseLease(laterContender!);
      const completed = events.filter((event) => event.runnerName === runners[0].name).length;
      await vi.advanceTimersByTimeAsync(500);
      expect(events.filter((event) => event.runnerName === runners[0].name)).toHaveLength(completed);
      pending[0] = 1;
      await vi.advanceTimersToNextTimerAsync();
      expect(pending[0]).toBe(0);
      await loop.stop();
      expect(leases.size).toBe(0);
      pending[0] = 1;
      loop = createWorkerRunnerLoop(options);
      loop.start();
      await vi.advanceTimersByTimeAsync(1);
      expect(pending[0]).toBe(0);
    } finally {
      await loop.stop();
      vi.useRealTimers();
    }
  });

  it("distinguishes release initiation from completion when a wake contends during drained-holder handoff", async () => {
    vi.useFakeTimers();
    const leases = new Map<string, PlatformLease>();
    const events: WorkerHolderLifecycleEvent[] = [];
    const contenders: Array<{ phase: string; acquired: boolean; released: boolean }> = [];
    const pending = [1, 2, 2];
    let fence = 0;
    let retainedPass: WorkerHolderLifecycleEvent | undefined;
    let checkedRelease = false;
    const contenderInput = { leaseName: "projection-group:handoff-0", ownerId: "wake", ttlMs: 30_000 };
    const controlPlane = createAlwaysLeasedControlPlane({
      acquireLease: async (input) => {
        if (leases.has(input.leaseName)) return null;
        const lease = {
          ...input,
          fencingToken: String(++fence),
          expiresAt: new Date(Date.now() + input.ttlMs).toISOString(),
        };
        leases.set(input.leaseName, lease);
        return lease;
      },
      releaseLease: async (lease) => {
        if (lease.leaseName === contenderInput.leaseName && !checkedRelease) {
          checkedRelease = true;
          // Exercise the database release's pending state, without delaying or pausing a runner.
          const contender = await controlPlane.acquireLease(contenderInput);
          contenders.push({
            phase: "release-pending",
            acquired: contender !== null,
            released: events.some(
              (event) => event.leaseIntervalId === retainedPass?.leaseIntervalId && event.phase === "released",
            ),
          });
        }
        if (leases.get(lease.leaseName)?.fencingToken === lease.fencingToken) leases.delete(lease.leaseName);
      },
    });
    const runners: WorkerRunner[] = pending.map((_, index) => ({
      name: `handoff-${index}`,
      kind: "projection-group",
      priority: () => pending[index],
      runOnce: async () => {
        const processed = pending[index] > 0 ? 1 : 0;
        pending[index] -= processed;
        return { processed, lastGlobalPosition: "0" as never };
      },
    }));
    const loop = createWorkerRunnerLoop({
      workerId: "poll",
      controlPlane,
      runners,
      maxConcurrentRunners: 2,
      leaseTtlMs: 30_000,
      leaseRenewIntervalMs: 10_000,
      pollIntervalMs: 1000,
      observer: {
        holderLifecycle: (event) => {
          events.push(event);
          if (event.runnerName === runners[0].name && event.phase === "pass-end" && !retainedPass) {
            retainedPass = event;
          }
        },
      },
    });
    try {
      loop.start();
      await vi.advanceTimersByTimeAsync(1);
      expect(retainedPass).toMatchObject({ disposition: "retained", processed: 1 });
      expect(contenders).toEqual([{ phase: "release-pending", acquired: false, released: false }]);
      const interval = events.filter((event) => event.leaseIntervalId === retainedPass!.leaseIntervalId);
      expect(interval.filter((event) => event.phase === "pass-start")).toHaveLength(1);
      expect(interval.at(-1)).toMatchObject({ phase: "released", reason: "idle" });
      const contender = await controlPlane.acquireLease(contenderInput);
      expect(contender).not.toBeNull();
      await controlPlane.releaseLease(contender!);
    } finally {
      await loop.stop();
      vi.useRealTimers();
    }
  });

  it("does not release a retained projection lease while a different runner shares its active pass", async () => {
    vi.useFakeTimers();
    const releaseLease = vi.fn(async () => {});
    const controlPlane = createAlwaysLeasedControlPlane({ releaseLease });
    let finishOperation!: () => void;
    const operation = new Promise<void>((resolve) => {
      finishOperation = resolve;
    });
    let targetBacklog = 1;
    let operationStarted = false;
    const target: WorkerRunner = {
      name: "shared-target",
      kind: "projection-group",
      priority: () => targetBacklog,
      runOnce: async () => {
        targetBacklog = 0;
        return { processed: 1, lastGlobalPosition: "1" as never };
      },
    };
    const loop = createWorkerRunnerLoop({
      workerId: "shared-poll",
      controlPlane,
      runners: [
        target,
        {
          name: "shared-operation",
          kind: "job",
          leaseName: createWorkerRunnerLeaseName(target),
          priority: () => 1,
          runOnce: async () => {
            operationStarted = true;
            await operation;
            return { processed: 0, lastGlobalPosition: "1" as never };
          },
        },
        {
          name: "competitor",
          kind: "projection-group",
          priority: () => 1,
          runOnce: async (context) => {
            await new Promise<void>((resolve) =>
              context?.signal?.addEventListener("abort", () => resolve(), { once: true }),
            );
            return { processed: 0, lastGlobalPosition: "0" as never };
          },
        },
      ],
      maxConcurrentRunners: 1,
      leaseTtlMs: 30_000,
      leaseRenewIntervalMs: 10_000,
      pollIntervalMs: 1000,
    });
    try {
      loop.start();
      await vi.advanceTimersByTimeAsync(1);
      expect(operationStarted).toBe(true);
      expect(releaseLease).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
      expect(releaseLease).not.toHaveBeenCalled();
      finishOperation();
      await vi.advanceTimersByTimeAsync(1000);
      expect(releaseLease).toHaveBeenCalledWith(
        expect.objectContaining({ leaseName: createWorkerRunnerLeaseName(target) }),
      );
    } finally {
      finishOperation();
      await loop.stop();
      vi.useRealTimers();
    }
  });

  it("keeps a failed continuation's lease through backoff after a productive retained pass", async () => {
    vi.useFakeTimers();
    const releaseLease = vi.fn(async () => {});
    const onError = vi.fn();
    let runs = 0;
    const loop = createWorkerRunnerLoop({
      workerId: "failed-continuation",
      controlPlane: createAlwaysLeasedControlPlane({ releaseLease }),
      runners: [
        {
          name: "target",
          kind: "projection-group",
          runOnce: async () => {
            if (++runs > 1) throw new Error("continuation failed");
            return { processed: 1, lastGlobalPosition: "1" as never };
          },
        },
      ],
      maxConcurrentRunners: 1,
      leaseTtlMs: 30_000,
      leaseRenewIntervalMs: 10_000,
      pollIntervalMs: 1000,
      failureBackoffBaseMs: 5000,
      onError,
    });
    try {
      loop.start();
      await vi.advanceTimersByTimeAsync(1);
      expect(runs).toBe(2);
      expect(onError).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(2000);
      expect(runs).toBe(2);
      expect(releaseLease).not.toHaveBeenCalled();
    } finally {
      await loop.stop();
      vi.useRealTimers();
    }
  });

  it("releases the lease while a pass that waits for another projection backs off", async () => {
    vi.useFakeTimers();
    const coordinator = createInMemoryLeaseCoordinator();
    const controlPlane = coordinator.createControlPlane();
    const seed = {
      leaseName: "projection-group:catalog.catalog-product-measure-resolution",
      ownerId: "seed",
      ttlMs: 30_000,
    };
    let runs = 0;
    const loop = createWorkerRunnerLoop({
      workerId: "waiting-reaction",
      controlPlane,
      runners: [
        {
          name: "catalog.catalog-product-measure-resolution",
          kind: "projection-group",
          runOnce: async () => {
            runs += 1;
            throw createProjectionDependencyWaitError(
              `catalog-item-projection has not applied evt_${runs} yet.`,
              `evt_${runs}`,
            );
          },
        },
      ],
      maxConcurrentRunners: 1,
      leaseTtlMs: 30_000,
      leaseRenewIntervalMs: 10_000,
      pollIntervalMs: 1000,
      failureBackoffBaseMs: 5000,
      onError: () => undefined,
    });
    try {
      loop.start();
      await vi.advanceTimersByTimeAsync(1);
      expect(runs).toBe(1);
      await vi.advanceTimersByTimeAsync(1000);
      const seedLease = await controlPlane.acquireLease(seed);
      expect(seedLease).not.toBeNull();
      expect(runs).toBe(1);

      await controlPlane.releaseLease(seedLease!);
      await vi.advanceTimersByTimeAsync(5000);
      expect(runs).toBe(2);
    } finally {
      await loop.stop();
      vi.useRealTimers();
    }
  });

  it.each([
    [true, [0, 5, 10, 15, 20]],
    [undefined, [0, 5, 15]],
  ])("backs off a pass that waits, no longer each time if its sources are independent (%s)", async (says, expected) => {
    vi.useFakeTimers({ now: 0 });
    const passes: number[] = [];
    const loop = createWorkerRunnerLoop({
      workerId: "waiting-reaction",
      controlPlane: createInMemoryLeaseCoordinator().createControlPlane(),
      runners: [
        {
          name: "channels.channel-listing-desired-state-reaction",
          kind: "projection-group",
          independentSources: says,
          runOnce: async () => {
            passes.push(Math.floor(Date.now() / 1_000));
            throw createProjectionDependencyWaitError("facts have not applied evt_1 yet.", "evt_1");
          },
        },
      ],
      maxConcurrentRunners: 1,
      leaseTtlMs: 30_000,
      leaseRenewIntervalMs: 10_000,
      pollIntervalMs: 100,
      failureBackoffBaseMs: 5_000,
      failureBackoffMaxMs: 30_000,
      onError: () => undefined,
    });
    try {
      loop.start();
      await vi.advanceTimersByTimeAsync(24_000);
      expect(passes).toEqual(expected);
    } finally {
      await loop.stop();
      vi.useRealTimers();
    }
  });

  it("keeps an actively draining projection-group lease held so backlog replay is never churned", async () => {
    // Busy passes (processed > 0) keep single lease ownership and reschedule
    // immediately — only IDLE passes yield (#4730). Backlog draining must not
    // pay an acquire/release round trip per batch.
    let acquireCalls = 0;
    let releaseCalls = 0;
    let runs = 0;
    const controlPlane = createAlwaysLeasedControlPlane({
      acquireLease: async (input) => {
        acquireCalls += 1;
        return {
          leaseName: input.leaseName,
          ownerId: input.ownerId,
          fencingToken: String(acquireCalls),
          expiresAt: new Date(Date.now() + input.ttlMs).toISOString(),
        };
      },
      renewLease: async () => true,
      releaseLease: async () => {
        releaseCalls += 1;
      },
    });
    const drainingGroupRunner: WorkerRunner = {
      name: "discovery.discovery-search-item-projection",
      kind: "projection-group",
      runOnce: async () => {
        runs += 1;
        return { processed: 25, lastGlobalPosition: String(runs * 25) as never, state: "running", blockedStreams: 0 };
      },
    };
    const loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane,
      runners: [drainingGroupRunner],
      maxConcurrentRunners: 1,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 100,
      pollIntervalMs: 2,
    });

    loop.start();
    try {
      await vi.waitFor(() => {
        expect(runs).toBeGreaterThanOrEqual(3);
      });
      expect(acquireCalls).toBe(1);
      expect(releaseCalls).toBe(0);
    } finally {
      await loop.stop();
    }

    expect(releaseCalls).toBe(1);
  });

  it("drops a held runner lease when a renewal gives no answer before the lease ends", async () => {
    vi.useFakeTimers();
    try {
      const contexts: ProjectionRunContext[] = [];
      const leaseRenewFailed = vi.fn();
      const loop = createWorkerRunnerLoop({
        workerId: "worker-a",
        controlPlane: createAlwaysLeasedControlPlane({
          renewLease: vi
            .fn<PlatformControlPlane["renewLease"]>()
            .mockResolvedValueOnce(true)
            .mockReturnValue(new Promise<never>(() => {})),
        }),
        runners: [
          {
            name: "hung-renewal-job",
            kind: "job",
            runOnce: async (context) => {
              contexts.push(context ?? {});
              await new Promise<void>((resolve) => {
                context?.signal?.addEventListener("abort", () => resolve(), { once: true });
              });
              return { processed: 0, lastGlobalPosition: "0" as never };
            },
          },
        ],
        maxConcurrentRunners: 1,
        leaseTtlMs: 1_000,
        leaseRenewIntervalMs: 300,
        pollIntervalMs: 50,
        observer: { leaseRenewFailed },
      });

      loop.start();
      // The renewal sent at t=300 confirmed the lease until t=1300. The next one hangs.
      await vi.advanceTimersByTimeAsync(1_298);
      expect(contexts).toHaveLength(1);
      expect(contexts[0]?.signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      expect(contexts[0]?.signal?.aborted).toBe(true);
      expect(leaseRenewFailed).toHaveBeenCalledTimes(1);
      // The worker takes the lease again, as after a refused renewal.
      expect(contexts).toHaveLength(2);
      await loop.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops a held runner lease after renewal failure and reacquires on the next eligible pass", async () => {
    let acquireCalls = 0;
    let renewCalls = 0;
    let releaseCalls = 0;
    const renewFailures: string[] = [];
    const fencingTokens: string[] = [];
    const controlPlane = createAlwaysLeasedControlPlane({
      acquireLease: async (input) => {
        acquireCalls += 1;
        return {
          leaseName: input.leaseName,
          ownerId: input.ownerId,
          fencingToken: String(acquireCalls),
          expiresAt: new Date(Date.now() + input.ttlMs).toISOString(),
        };
      },
      renewLease: async () => {
        renewCalls += 1;
        return renewCalls !== 1;
      },
      releaseLease: async () => {
        releaseCalls += 1;
      },
    });
    // kind "job": renewal-failure drop/reacquire semantics are loop-generic,
    // and a job lease is held across idle passes so the reacquire count stays
    // deterministic (projection-group leases yield on idle per #4730).
    const runner: WorkerRunner = {
      name: "renewal-sensitive-job",
      kind: "job",
      runOnce: async (context) => {
        fencingTokens.push(context?.fencingToken ?? "");
        if (fencingTokens.length === 1) {
          await vi.waitFor(() => {
            expect(context?.signal?.aborted).toBe(true);
          });
        }
        return { processed: 0, lastGlobalPosition: "0" as never };
      },
    };
    const loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane,
      runners: [runner],
      maxConcurrentRunners: 1,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 10,
      pollIntervalMs: 5,
      observer: {
        leaseRenewFailed: (event) => renewFailures.push(event.fencingToken ?? ""),
      },
    });

    loop.start();
    try {
      await vi.waitFor(() => {
        expect(fencingTokens.slice(0, 2)).toEqual(["1", "2"]);
      });
    } finally {
      await loop.stop();
    }

    expect(acquireCalls).toBe(2);
    expect(releaseCalls).toBeGreaterThanOrEqual(2);
    expect(renewFailures).toEqual(["1"]);
  });

  it("lets a second worker acquire after the first worker stops without double-running the runner", async () => {
    const coordinator = createInMemoryLeaseCoordinator();
    const firstControlPlane = coordinator.createControlPlane();
    const secondControlPlane = coordinator.createControlPlane();
    const activeOwners = new Set<string>();
    const runOwners: string[] = [];
    let doubleRunCount = 0;
    const firstRunner: WorkerRunner = {
      name: "catalog-shared-projection",
      kind: "projection-group",
      runOnce: async (context) => {
        runOwners.push(context?.ownerId ?? "");
        activeOwners.add(context?.ownerId ?? "");
        doubleRunCount = Math.max(doubleRunCount, activeOwners.size > 1 ? activeOwners.size : 0);
        await vi.waitFor(() => {
          expect(context?.signal?.aborted).toBe(true);
        });
        activeOwners.delete(context?.ownerId ?? "");
        return { processed: 0, lastGlobalPosition: "0" as never };
      },
    };
    const secondRunner: WorkerRunner = {
      name: firstRunner.name,
      kind: firstRunner.kind,
      runOnce: async (context) => {
        runOwners.push(context?.ownerId ?? "");
        activeOwners.add(context?.ownerId ?? "");
        doubleRunCount = Math.max(doubleRunCount, activeOwners.size > 1 ? activeOwners.size : 0);
        activeOwners.delete(context?.ownerId ?? "");
        return { processed: 0, lastGlobalPosition: "0" as never };
      },
    };
    const firstLoop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane: firstControlPlane,
      runners: [firstRunner],
      maxConcurrentRunners: 1,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 100,
      pollIntervalMs: 5,
    });
    const secondLoop = createWorkerRunnerLoop({
      workerId: "worker-b",
      controlPlane: secondControlPlane,
      runners: [secondRunner],
      maxConcurrentRunners: 1,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 100,
      pollIntervalMs: 5,
    });

    firstLoop.start();
    try {
      await vi.waitFor(() => {
        expect(runOwners).toEqual(["worker-a"]);
      });
      secondLoop.start();
      await vi.waitFor(() => {
        expect(secondLoop.status().leaseMissCount).toBeGreaterThan(0);
      });
      expect(runOwners).toEqual(["worker-a"]);

      await firstLoop.stop();
      await vi.waitFor(() => {
        expect(runOwners).toContain("worker-b");
      });
    } finally {
      await Promise.allSettled([firstLoop.stop(), secondLoop.stop()]);
    }

    expect(doubleRunCount).toBe(0);
    expect(runOwners).toContain("worker-a");
    expect(runOwners).toContain("worker-b");
  });

  it("reschedules immediately after productive runner completion without waiting for the poll timer", async () => {
    const calls: string[] = [];
    const controlPlane = createAlwaysLeasedControlPlane();
    const producer: WorkerRunner = {
      name: "producer-projection",
      kind: "projection-group",
      runOnce: async () => {
        calls.push("producer-projection");
        return { processed: 1, lastGlobalPosition: "1" as never };
      },
    };
    const follower: WorkerRunner = {
      name: "follower-projection",
      kind: "projection-group",
      runOnce: async () => {
        calls.push("follower-projection");
        return { processed: 0, lastGlobalPosition: "1" as never };
      },
    };
    const loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane,
      runners: [producer, follower],
      maxConcurrentRunners: 1,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 100,
      pollIntervalMs: 60_000,
    });

    loop.start();
    try {
      await vi.waitFor(
        () => {
          expect(calls).toEqual(["producer-projection", "follower-projection"]);
        },
        { timeout: 250 },
      );
    } finally {
      await loop.stop();
    }
  });

  it("does not reschedule caught-up runner completion before the next poll timer", async () => {
    const calls: string[] = [];
    const controlPlane = createAlwaysLeasedControlPlane();
    const runner: WorkerRunner = {
      name: "caught-up-projection",
      kind: "projection-group",
      runOnce: async () => {
        calls.push("caught-up-projection");
        return { processed: 0, lastGlobalPosition: "1" as never };
      },
    };
    const loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane,
      runners: [runner],
      maxConcurrentRunners: 1,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 100,
      pollIntervalMs: 60_000,
    });

    loop.start();
    try {
      await vi.waitFor(() => {
        expect(calls).toHaveLength(1);
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(calls).toHaveLength(1);
    } finally {
      await loop.stop();
    }
  });

  it("finishes a job's queued work without a poll wait behind each idle, failing or leased-away job", async () => {
    const calls: string[] = [];
    let remaining = 3;
    const leased = createAlwaysLeasedControlPlane();
    const controlPlane: PlatformControlPlane = {
      ...leased,
      acquireLease: async (input) =>
        input.leaseName === "job:held-elsewhere" ? null : await leased.acquireLease(input),
    };
    const job = (name: string, runOnce: () => number): WorkerRunner => ({
      name,
      kind: "job",
      runOnce: async () => {
        calls.push(name);
        return { processed: runOnce(), lastGlobalPosition: "0" as never };
      },
    });
    const loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane,
      runners: [
        job("busy", () => (remaining > 0 ? remaining-- && 1 : 0)),
        job("idle", () => 0),
        job("held-elsewhere", () => 0),
        job("failing", () => {
          throw new Error("failing job");
        }),
        job("last", () => 0),
      ],
      maxConcurrentRunners: 1,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 100,
      pollIntervalMs: 60_000,
      skipIdleWaitAfterWork: true,
    });

    loop.start();
    try {
      // After the third unit every job gets one more turn, then the loop waits for its poll. The
      // failing job is backing off by then, so its turn goes to the next job in the rotation.
      const sweep = ["busy", "idle", "last"];
      const expected = ["busy", "idle", "failing", "last", ...sweep, ...sweep, "busy", "idle"];
      await vi.waitFor(() => expect(calls).toEqual(expected), { timeout: 1_000 });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(calls).toEqual(expected);
    } finally {
      await loop.stop();
    }
  });

  it("keeps one idle job per poll when no job has work", async () => {
    const calls: string[] = [];
    const controlPlane = createAlwaysLeasedControlPlane();
    const runners = ["first", "second"].map(
      (name): WorkerRunner => ({
        name,
        kind: "job",
        runOnce: async () => {
          calls.push(name);
          return { processed: 0, lastGlobalPosition: "0" as never };
        },
      }),
    );
    const loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane,
      runners,
      maxConcurrentRunners: 1,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 100,
      pollIntervalMs: 60_000,
      skipIdleWaitAfterWork: true,
    });

    loop.start();
    try {
      await vi.waitFor(() => {
        expect(calls).toEqual(["first"]);
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(calls).toEqual(["first"]);
    } finally {
      await loop.stop();
    }
  });

  it("does not choose a runner before the time it names, however often it is nudged", async () => {
    vi.useFakeTimers();
    const calls: number[] = [];
    const startedAt = Date.now();
    let notBefore = 0;
    const loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane: createAlwaysLeasedControlPlane(),
      runners: [
        {
          name: "resting",
          kind: "job",
          notBefore: () => notBefore,
          runOnce: async () => {
            calls.push(Date.now() - startedAt);
            notBefore = Date.now() + 1_000;
            return { processed: 5, lastGlobalPosition: "0" as never };
          },
        },
      ],
      maxConcurrentRunners: 1,
      leaseTtlMs: 60_000,
      leaseRenewIntervalMs: 10_000,
      pollIntervalMs: 100,
    });
    loop.start();
    try {
      await vi.advanceTimersByTimeAsync(500);
      loop.nudge();
      await vi.advanceTimersByTimeAsync(400);
      expect(calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(300);
      expect(calls).toHaveLength(2);
      expect(calls[1]! - calls[0]!).toBeGreaterThanOrEqual(1_000);
    } finally {
      await loop.stop();
      vi.useRealTimers();
    }
  });

  describe("projection cleanup", () => {
    const TEN_MINUTES = 600_000;
    const cleanupLoop = (
      workerId: string,
      controlPlane: PlatformControlPlane,
      query: (sql: string) => Promise<Readonly<{ rows: readonly unknown[]; rowCount: number }>>,
    ) => {
      const subscription = { targetContextName: "inventory", checkpointKey: "synthetic-projection:catalog:v1" };
      const group = createProjectionGroup({ subscriptionRunners: [subscription] });
      const runners = collectWorkerRunners({
        mountedContexts: [{ contextName: "inventory", pool: { query } }],
        services: {},
        projectionGroups: [group],
        subscriptionRunners: [subscription],
      } as never).filter((runner) => runner.kind === "job");
      expect(runners.map((runner) => runner.name)).toEqual([
        "projection-ledger-compaction",
        "projection-generation-retention",
      ]);
      return createWorkerRunnerLoop({
        workerId,
        controlPlane,
        runners,
        maxConcurrentRunners: 1,
        leaseTtlMs: 30_000,
        leaseRenewIntervalMs: 10_000,
        pollIntervalMs: 1_000,
        onError: () => undefined,
      });
    };
    /** A database with a ledger and a retained generation to clean in every round. */
    const cleanupDatabase = () => {
      const rounds = { ledger: 0, generations: 0 };
      const query = vi.fn(async (sql: string) => {
        if (sql.includes("SELECT last_global_position"))
          return { rows: [{ last_global_position: "50000" }], rowCount: 1 };
        if (sql.includes("DELETE FROM event_subscription_applications")) rounds.ledger += 1;
        else if (sql.includes("previous_generation_retain_until <= now()")) rounds.generations += 1;
        else throw new Error("Unexpected synthetic statement.");
        return { rows: [], rowCount: 40_000 };
      });
      return { rounds, query };
    };

    it("runs at the start and every ten minutes, also when a round removed many rows", async () => {
      vi.useFakeTimers();
      const { rounds, query } = cleanupDatabase();
      const recordRunnerStatus = vi.fn(async () => undefined);
      const loop = cleanupLoop("worker-a", createAlwaysLeasedControlPlane({ recordRunnerStatus }), query);
      loop.start();
      try {
        await vi.advanceTimersByTimeAsync(5_000);
        expect(rounds).toEqual({ ledger: 1, generations: 1 });
        await vi.advanceTimersByTimeAsync(TEN_MINUTES - 10_000);
        expect(rounds).toEqual({ ledger: 1, generations: 1 });
        await vi.advanceTimersByTimeAsync(20_000);
        expect(rounds).toEqual({ ledger: 2, generations: 2 });
        expect(recordRunnerStatus).toHaveBeenCalledWith(
          expect.objectContaining({ runnerName: "projection-ledger-compaction", state: "caught-up", lastProcessed: 0 }),
        );
      } finally {
        await loop.stop();
        vi.useRealTimers();
      }
    });

    it("tries a failed round again without waiting for ten minutes", async () => {
      vi.useFakeTimers();
      const { rounds, query } = cleanupDatabase();
      query.mockRejectedValueOnce(new Error("synthetic database failure"));
      const loop = cleanupLoop("worker-a", createAlwaysLeasedControlPlane(), query);
      loop.start();
      try {
        await vi.advanceTimersByTimeAsync(60_000);
        expect(rounds).toEqual({ ledger: 1, generations: 1 });
      } finally {
        await loop.stop();
        vi.useRealTimers();
      }
    });

    it("runs in one of two workers, and in the other once the first has stopped", async () => {
      vi.useFakeTimers();
      const coordinator = createInMemoryLeaseCoordinator();
      const [first, second] = [cleanupDatabase(), cleanupDatabase()];
      const firstLoop = cleanupLoop("worker-a", coordinator.createControlPlane(), first.query);
      const secondLoop = cleanupLoop("worker-b", coordinator.createControlPlane(), second.query);
      firstLoop.start();
      try {
        await vi.advanceTimersByTimeAsync(5_000);
        secondLoop.start();
        await vi.advanceTimersByTimeAsync(TEN_MINUTES + 5_000);
        expect(first.rounds).toEqual({ ledger: 2, generations: 2 });
        expect(second.rounds).toEqual({ ledger: 0, generations: 0 });
        await firstLoop.stop();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(second.rounds).toEqual({ ledger: 1, generations: 1 });
      } finally {
        await Promise.allSettled([firstLoop.stop(), secondLoop.stop()]);
        vi.useRealTimers();
      }
    });
  });

  it("nudge schedules caught-up runners immediately without waiting for the poll timer", async () => {
    const calls: string[] = [];
    const controlPlane = createAlwaysLeasedControlPlane();
    const runner: WorkerRunner = {
      name: "wake-claim-runner",
      kind: "job",
      runOnce: async () => {
        calls.push("wake-claim-runner");
        return { processed: 0, lastGlobalPosition: "0" as never };
      },
    };
    const loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane,
      runners: [runner],
      maxConcurrentRunners: 1,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 100,
      pollIntervalMs: 60_000,
    });

    loop.start();
    try {
      await vi.waitFor(() => {
        expect(calls).toHaveLength(1);
      });
      loop.nudge();
      await vi.waitFor(
        () => {
          expect(calls).toHaveLength(2);
        },
        { timeout: 250 },
      );
    } finally {
      await loop.stop();
    }
  });

  it("reschedules immediately after a runner claims wake-lane work without completing it", async () => {
    const calls: string[] = [];
    const controlPlane = createAlwaysLeasedControlPlane();
    const wakeLane: WorkerRunner = {
      name: "projection-wake-scheduler.hot.lane-1",
      kind: "job",
      rescheduleOnCompletion: () => true,
      runOnce: async () => {
        calls.push("projection-wake-scheduler.hot.lane-1");
        return { processed: 0, lastGlobalPosition: "0" as never };
      },
    };
    const standardLane: WorkerRunner = {
      name: "projection-wake-scheduler.standard.lane-1",
      kind: "job",
      runOnce: async () => {
        calls.push("projection-wake-scheduler.standard.lane-1");
        return { processed: 0, lastGlobalPosition: "0" as never };
      },
    };
    const loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane,
      runners: [wakeLane, standardLane],
      maxConcurrentRunners: 1,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 100,
      pollIntervalMs: 60_000,
    });

    loop.start();
    try {
      await vi.waitFor(
        () => {
          expect(calls).toEqual(["projection-wake-scheduler.hot.lane-1", "projection-wake-scheduler.standard.lane-1"]);
        },
        { timeout: 250 },
      );
    } finally {
      await loop.stop();
    }
  });

  it("reports reschedule predicate failures without breaking the runner loop", async () => {
    const calls: string[] = [];
    const failures: string[] = [];
    const controlPlane = createAlwaysLeasedControlPlane();
    const predicateFailure: WorkerRunner = {
      name: "predicate-failure-projection",
      kind: "projection-group",
      rescheduleOnCompletion: () => {
        throw new Error("reschedule predicate failed");
      },
      runOnce: async () => {
        calls.push("predicate-failure-projection");
        return { processed: 0, lastGlobalPosition: "1" as never };
      },
    };
    const follower: WorkerRunner = {
      name: "follower-projection",
      kind: "projection-group",
      runOnce: async () => {
        calls.push("follower-projection");
        return { processed: 0, lastGlobalPosition: "1" as never };
      },
    };
    const loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane,
      runners: [predicateFailure, follower],
      maxConcurrentRunners: 1,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 100,
      pollIntervalMs: 5,
      onError: (_error, runner) => failures.push(runner.name),
    });

    loop.start();
    try {
      await vi.waitFor(() => {
        expect(calls).toContain("follower-projection");
      });
    } finally {
      await loop.stop();
    }

    expect(failures).toContain("predicate-failure-projection");
    expect(new Set(failures)).toEqual(new Set(["predicate-failure-projection"]));
  });

  it("prioritizes runners with outstanding backlog ahead of caught-up runners without duplicate same-runner execution", async () => {
    const calls: string[] = [];
    let releaseHighBacklogRunner: (() => void) | null = null;
    const highBacklogRunnerBlocked = new Promise<void>((resolve) => {
      releaseHighBacklogRunner = resolve;
    });
    const controlPlane = createAlwaysLeasedControlPlane();
    const caughtUpRunner: WorkerRunner = {
      name: "caught-up-projection",
      kind: "projection-group",
      priority: () => 0n,
      runOnce: async () => {
        calls.push("caught-up-projection");
        return { processed: 0, lastGlobalPosition: "1" as never };
      },
    };
    const highBacklogRunner: WorkerRunner = {
      name: "high-backlog-projection",
      kind: "projection-group",
      priority: () => 500n,
      runOnce: async () => {
        calls.push("high-backlog-projection");
        await highBacklogRunnerBlocked;
        return { processed: 1, lastGlobalPosition: "500" as never };
      },
    };
    const loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane,
      runners: [caughtUpRunner, highBacklogRunner],
      maxConcurrentRunners: 2,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 100,
      pollIntervalMs: 5,
    });

    loop.start();
    try {
      await vi.waitFor(() => {
        expect(calls).toContain("caught-up-projection");
      });
    } finally {
      (releaseHighBacklogRunner as (() => void) | null)?.();
      await loop.stop();
    }

    expect(calls[0]).toBe("high-backlog-projection");
    expect(calls.filter((call) => call === "high-backlog-projection")).toHaveLength(1);
  });

  it("refreshes an idle behind-group's cached priority so it is not starved behind always-positive backlog runners (#4763)", async () => {
    // Reproduces the staging starvation: two always-positive high-backlog
    // groups (the discovery cascade) saturate both slots, while a group that
    // fell behind WITHOUT running keeps a cached priority of 0 and is only ever
    // a fallback candidate — which never fires while positive runners exist.
    const calls: string[] = [];
    let idleRefreshCalls = 0;
    const controlPlane = createAlwaysLeasedControlPlane();
    const makeHotRunner = (name: string): WorkerRunner => ({
      name,
      kind: "projection-group",
      priority: () => 500n,
      runOnce: async () => {
        calls.push(name);
        // Busy passes reschedule immediately, keeping both slots hot.
        return { processed: 1, lastGlobalPosition: "500" as never };
      },
    });
    // Backlog accrued while idle: invisible to selection until refreshed.
    let idleCachedPriority = 0n;
    const idleBehindRunner: WorkerRunner = {
      name: "idle-behind-projection",
      kind: "projection-group",
      priority: () => idleCachedPriority,
      refreshPriority: async () => {
        idleRefreshCalls += 1;
        idleCachedPriority = 5n;
      },
      runOnce: async () => {
        calls.push("idle-behind-projection");
        idleCachedPriority = 0n;
        return { processed: 5, lastGlobalPosition: "5" as never };
      },
    };
    const loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane,
      runners: [makeHotRunner("hot-a-projection"), makeHotRunner("hot-b-projection"), idleBehindRunner],
      maxConcurrentRunners: 2,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 100,
      pollIntervalMs: 5,
      priorityRefreshIntervalMs: 10,
    });

    loop.start();
    try {
      await vi.waitFor(() => {
        expect(calls).toContain("idle-behind-projection");
      });
    } finally {
      await loop.stop();
    }

    expect(idleRefreshCalls).toBeGreaterThan(0);
    expect(calls).toContain("idle-behind-projection");
  });

  it("does not refresh idle runner priorities when the sweep is disabled (interval 0)", async () => {
    const calls: string[] = [];
    let idleRefreshCalls = 0;
    const controlPlane = createAlwaysLeasedControlPlane();
    const hotRunner: WorkerRunner = {
      name: "hot-projection",
      kind: "projection-group",
      priority: () => 500n,
      runOnce: async () => {
        calls.push("hot-projection");
        return { processed: 1, lastGlobalPosition: "500" as never };
      },
    };
    const idleRunner: WorkerRunner = {
      name: "idle-projection",
      kind: "projection-group",
      priority: () => 0n,
      refreshPriority: async () => {
        idleRefreshCalls += 1;
      },
      runOnce: async () => {
        calls.push("idle-projection");
        return { processed: 0, lastGlobalPosition: "0" as never };
      },
    };
    const loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane,
      runners: [hotRunner, idleRunner],
      maxConcurrentRunners: 1,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 100,
      pollIntervalMs: 5,
      // priorityRefreshIntervalMs omitted -> sweep disabled.
    });

    loop.start();
    try {
      await vi.waitFor(() => {
        expect(calls.filter((call) => call === "hot-projection").length).toBeGreaterThan(2);
      });
    } finally {
      await loop.stop();
    }

    expect(idleRefreshCalls).toBe(0);
  });

  it("temporarily backs off failing high-priority runners so other ready runners can make progress", async () => {
    const calls: string[] = [];
    const failed: string[] = [];
    const controlPlane = createAlwaysLeasedControlPlane();
    const failingBacklogRunner: WorkerRunner = {
      name: "failing-backlog-projection",
      kind: "projection-group",
      priority: () => 500n,
      runOnce: async () => {
        calls.push("failing-backlog-projection");
        throw new Error("stale lease fencing token");
      },
    };
    const readyRunner: WorkerRunner = {
      name: "source-observation-projection",
      kind: "projection-group",
      priority: () => 1n,
      runOnce: async () => {
        calls.push("source-observation-projection");
        return { processed: 1, lastGlobalPosition: "1" as never };
      },
    };
    const loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane,
      runners: [failingBacklogRunner, readyRunner],
      maxConcurrentRunners: 1,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 100,
      pollIntervalMs: 5,
      failureBackoffBaseMs: 50,
      failureBackoffMaxMs: 50,
      onError: (_error, runner) => failed.push(runner.name),
    });

    loop.start();
    try {
      await vi.waitFor(() => {
        expect(calls).toContain("source-observation-projection");
      });
    } finally {
      await loop.stop();
    }

    expect(calls[0]).toBe("failing-backlog-projection");
    expect(failed).toContain("failing-backlog-projection");
  });

  it("keeps a reserved slot available for reserved-capacity runners while shared runners saturate the loop", async () => {
    const reservedRuns: number[] = [];
    let activeSharedRuns = 0;
    let maxConcurrentSharedRuns = 0;
    let gatesOpen = false;
    const releaseGates: Array<() => void> = [];
    const controlPlane = createAlwaysLeasedControlPlane();
    const sharedRunners = Array.from({ length: 2 }, (_, index): WorkerRunner => {
      const name = `bulk-wake-lane-${index + 1}`;
      return {
        name,
        kind: "job",
        runOnce: async () => {
          activeSharedRuns += 1;
          maxConcurrentSharedRuns = Math.max(maxConcurrentSharedRuns, activeSharedRuns);
          if (!gatesOpen) {
            await new Promise<void>((resolve) => {
              releaseGates.push(resolve);
            });
          }
          activeSharedRuns -= 1;
          return { processed: 0, lastGlobalPosition: "0" as never };
        },
      };
    });
    const reservedRunner: WorkerRunner = {
      name: "hot-wake-lane",
      kind: "job",
      reservedCapacity: true,
      runOnce: async () => {
        reservedRuns.push(reservedRuns.length + 1);
        return { processed: 1, lastGlobalPosition: "1" as never };
      },
    };
    const loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane,
      runners: [...sharedRunners, reservedRunner],
      maxConcurrentRunners: 2,
      reservedRunnerSlots: 1,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 100,
      pollIntervalMs: 5,
    });

    loop.start();
    try {
      await vi.waitFor(() => {
        // The reserved runner keeps completing passes while a shared runner
        // holds the single shared slot for the whole window.
        expect(reservedRuns.length).toBeGreaterThanOrEqual(3);
      });
      expect(loop.status()).toMatchObject({ reservedRunnerSlots: 1 });
    } finally {
      gatesOpen = true;
      for (const release of releaseGates) {
        release();
      }
      await loop.stop();
    }

    // Shared runners never occupied the reserved slot.
    expect(maxConcurrentSharedRuns).toBe(1);
  });

  it("fills reserved slots before shared slots in a scheduling pass", async () => {
    const calls: string[] = [];
    let gatesOpen = false;
    const releaseGates: Array<() => void> = [];
    const controlPlane = createAlwaysLeasedControlPlane();
    const blockingRunner = (name: string, reservedCapacity?: boolean): WorkerRunner => ({
      name,
      kind: "job",
      reservedCapacity,
      runOnce: async () => {
        calls.push(name);
        if (!gatesOpen) {
          await new Promise<void>((resolve) => {
            releaseGates.push(resolve);
          });
        }
        return { processed: 0, lastGlobalPosition: "0" as never };
      },
    });
    const loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane,
      runners: [blockingRunner("standard-wake-lane"), blockingRunner("hot-wake-lane", true)],
      maxConcurrentRunners: 2,
      reservedRunnerSlots: 1,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 100,
      pollIntervalMs: 5,
    });

    loop.start();
    try {
      await vi.waitFor(() => {
        expect(calls.length).toBeGreaterThanOrEqual(2);
      });
    } finally {
      gatesOpen = true;
      for (const release of releaseGates) {
        release();
      }
      await loop.stop();
    }

    expect(calls[0]).toBe("hot-wake-lane");
    expect(calls[1]).toBe("standard-wake-lane");
  });

  it("clamps over-sized reservations so shared runners always keep one slot", async () => {
    const calls: string[] = [];
    const controlPlane = createAlwaysLeasedControlPlane();
    const quickRunner = (name: string, reservedCapacity?: boolean): WorkerRunner => ({
      name,
      kind: "job",
      reservedCapacity,
      runOnce: async () => {
        calls.push(name);
        return { processed: 0, lastGlobalPosition: "0" as never };
      },
    });
    const loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane,
      runners: [quickRunner("hot-wake-lane", true), quickRunner("bulk-wake-lane")],
      maxConcurrentRunners: 1,
      reservedRunnerSlots: 5,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 100,
      pollIntervalMs: 5,
    });

    loop.start();
    try {
      await vi.waitFor(() => {
        expect(calls).toContain("hot-wake-lane");
        expect(calls).toContain("bulk-wake-lane");
      });
    } finally {
      await loop.stop();
    }

    expect(loop.status()).toMatchObject({ reservedRunnerSlots: 0 });
  });

  it("aborts active runner contexts during stop and releases the lease without recording a runner error", async () => {
    const failures: string[] = [];
    const releasedLeases: string[] = [];
    const statuses: Array<Readonly<{ runnerName: string; state: string }>> = [];
    let markStarted: (() => void) | null = null;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const controlPlane = createAlwaysLeasedControlPlane({
      releaseLease: async (lease) => {
        releasedLeases.push(lease.leaseName);
      },
      recordRunnerStatus: async (status) => {
        statuses.push(status);
      },
    });
    const runner: WorkerRunner = {
      name: "catalog.source-observation-bulk-jobs",
      kind: "job",
      runOnce: async (context) => {
        markStarted?.();
        await vi.waitFor(() => {
          expect(context?.signal?.aborted).toBe(true);
        });
        context?.throwIfLeaseLost?.();
        return { processed: 0, lastGlobalPosition: "0" as never };
      },
    };
    const loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane,
      runners: [runner],
      maxConcurrentRunners: 1,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 100,
      pollIntervalMs: 5,
      onError: (_error, failedRunner) => failures.push(failedRunner.name),
    });

    loop.start();
    await started;
    await loop.stop();

    expect(failures).toEqual([]);
    expect(releasedLeases).toEqual(["job:catalog.source-observation-bulk-jobs"]);
    expect(statuses).toContainEqual(
      expect.objectContaining({
        runnerName: "catalog.source-observation-bulk-jobs",
        state: "running",
      }),
    );
    expect(statuses).not.toContainEqual(
      expect.objectContaining({
        runnerName: "catalog.source-observation-bulk-jobs",
        state: "error",
      }),
    );
  });

  it("records degraded when a projection runner reports blocked streams", async () => {
    const statuses: Array<Readonly<{ runnerName: string; state: string; lastError?: string | null }>> = [];
    const controlPlane = createAlwaysLeasedControlPlane({
      recordRunnerStatus: async (status) => {
        statuses.push(status);
      },
    });
    const runner: WorkerRunner = {
      name: "catalog-item-projection",
      kind: "projector",
      runOnce: async () => ({
        processed: 4,
        lastGlobalPosition: "4" as never,
        state: "degraded",
        blockedStreams: 1,
        poisonEvents: 1,
      }),
    };
    const loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane,
      runners: [runner],
      maxConcurrentRunners: 1,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 100,
      pollIntervalMs: 5,
    });

    loop.start();
    try {
      await vi.waitFor(() => {
        expect(statuses).toContainEqual(
          expect.objectContaining({
            runnerName: "catalog-item-projection",
            state: "degraded",
            lastError: "Projection has 1 blocked stream(s) and 1 poison event(s).",
          }),
        );
      });
    } finally {
      await loop.stop();
    }
  });

  it("records degraded reaction failures separately from projection lag", async () => {
    const statuses: Array<Readonly<{ runnerName: string; state: string; lastError?: string | null }>> = [];
    const controlPlane = createAlwaysLeasedControlPlane({
      recordRunnerStatus: async (status) => {
        statuses.push(status);
      },
    });
    const runner: WorkerRunner = {
      name: "ordering.inventory-reservation-outcomes",
      kind: "projection-group",
      projectionStatusSnapshot: () =>
        ({
          ...createProjectionGroup().getStatus(),
          handlerKind: "reaction",
          projectionName: "ordering-inventory-reservation-outcomes",
        }) as never,
      runOnce: async () => ({
        processed: 1,
        lastGlobalPosition: "4" as never,
        state: "degraded",
        blockedStreams: 1,
        poisonEvents: 1,
      }),
    };
    const loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane,
      runners: [runner],
      maxConcurrentRunners: 1,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 100,
      pollIntervalMs: 5,
    });

    loop.start();
    try {
      await vi.waitFor(() => {
        expect(statuses).toContainEqual(
          expect.objectContaining({
            runnerName: "ordering.inventory-reservation-outcomes",
            state: "degraded",
            lastError: "Reaction has 1 blocked stream(s) and 1 poison event(s).",
          }),
        );
      });
    } finally {
      await loop.stop();
    }
  });

  it("publishes projection group status snapshots after leased projection batches", async () => {
    const snapshots: Array<
      Readonly<{ projectionKey: string; runnerName: string; ownerId: string; status: Record<string, unknown> }>
    > = [];
    const controlPlane = createAlwaysLeasedControlPlane({
      recordProjectionStatusSnapshot: async (snapshot) => {
        snapshots.push(snapshot);
      },
    });
    const runner: WorkerRunner = {
      name: "inventory.inventory-catalog-item-projection",
      kind: "projection-group",
      projectionStatusSnapshot: () =>
        createProjectionGroup({
          refreshStatus: async () => ({ revisionStale: false }),
        }).getStatus() as never,
      runOnce: async () => ({
        processed: 1,
        lastGlobalPosition: "2" as never,
      }),
    };
    const loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane,
      runners: [runner],
      maxConcurrentRunners: 1,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 100,
      pollIntervalMs: 5,
    });

    loop.start();
    try {
      await vi.waitFor(() => {
        expect(snapshots.length).toBeGreaterThan(0);
      });
    } finally {
      await loop.stop();
    }

    expect(snapshots[0]).toMatchObject({
      projectionKey: "inventory.inventory-catalog-item-projection",
      runnerName: "inventory.inventory-catalog-item-projection",
      ownerId: "worker-a",
      status: {
        targetContextName: "inventory",
        projectionName: "inventory-catalog-item-projection",
      },
    });
  });

  it.each(["degraded", "caught-up"] as const)(
    "observes durable %s counts on idle passes, after restart and without snapshot-write heartbeat",
    async (state) => {
      const observed = vi.fn();
      const status = {
        ...createProjectionGroup().getStatus(),
        state,
        blockedStreamCount: state === "degraded" ? 1 : 0,
        poisonEventCount: state === "degraded" ? 2 : 0,
      } as ReturnType<ContextProjectionGroup["getStatus"]>;
      const snapshots = vi.fn(async () => undefined);
      const runner: WorkerRunner = {
        name: "synthetic-context.synthetic-projection",
        kind: "projection-group",
        projectionStatusSnapshot: () => status,
        runOnce: async () => ({ processed: 0, lastGlobalPosition: "0" as never, state }),
      };
      for (let restart = 0; restart < 2; restart += 1) {
        const before = observed.mock.calls.length;
        const loop = createWorkerRunnerLoop({
          workerId: "synthetic-worker",
          runners: [runner],
          controlPlane: createAlwaysLeasedControlPlane({ recordProjectionStatusSnapshot: snapshots }),
          maxConcurrentRunners: 1,
          leaseTtlMs: 1_000,
          leaseRenewIntervalMs: 100,
          pollIntervalMs: 5,
          statusHeartbeatIntervalMs: 60_000,
          observer: { projectionStatusObserved: observed },
        });
        loop.start();
        try {
          await vi.waitFor(() => expect(observed.mock.calls.length).toBeGreaterThanOrEqual(before + 3));
        } finally {
          await loop.stop();
        }
      }
      expect(observed.mock.calls.every(([snapshot]) => snapshot === status)).toBe(true);
      expect(observed.mock.calls.length).toBeGreaterThanOrEqual(6);
      expect(snapshots).toHaveBeenCalled();
    },
  );

  it("does not change projection outcomes when count publication throws", async () => {
    const statuses: unknown[] = [];
    const loop = createWorkerRunnerLoop({
      workerId: "synthetic-worker",
      controlPlane: createAlwaysLeasedControlPlane({
        recordRunnerStatus: async (status) => {
          statuses.push(status);
        },
      }),
      runners: [
        {
          name: "synthetic.projection",
          kind: "projection-group",
          projectionStatusSnapshot: () =>
            createProjectionGroup().getStatus() as ReturnType<ContextProjectionGroup["getStatus"]>,
          runOnce: async () => ({ processed: 0, lastGlobalPosition: "0" as never }),
        },
      ],
      maxConcurrentRunners: 1,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 100,
      pollIntervalMs: 5,
      observer: {
        projectionStatusObserved: () => {
          throw new Error("synthetic exporter unavailable");
        },
      },
    });
    loop.start();
    try {
      await vi.waitFor(() => expect(statuses).toContainEqual(expect.objectContaining({ state: "caught-up" })));
    } finally {
      await loop.stop();
    }
    expect(statuses).not.toContainEqual(expect.objectContaining({ state: "error" }));
  });

  it("skips unchanged idle runner status and projection snapshot writes before heartbeat", async () => {
    let runs = 0;
    const statuses: unknown[] = [];
    const snapshots: unknown[] = [];
    const controlPlane = createAlwaysLeasedControlPlane({
      recordRunnerStatus: async (status) => {
        statuses.push(status);
      },
      recordProjectionStatusSnapshot: async (snapshot) => {
        snapshots.push(snapshot);
      },
    });
    const runner: WorkerRunner = {
      name: "inventory.inventory-catalog-item-projection",
      kind: "projection-group",
      projectionStatusSnapshot: () =>
        createProjectionGroup({
          refreshStatus: async () => ({ revisionStale: false }),
        }).getStatus() as never,
      runOnce: async () => {
        runs += 1;
        return {
          processed: 0,
          lastGlobalPosition: "0" as never,
        };
      },
    };
    const loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane,
      runners: [runner],
      maxConcurrentRunners: 1,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 100,
      pollIntervalMs: 5,
      statusHeartbeatIntervalMs: 60_000,
    });

    loop.start();
    try {
      await vi.waitFor(() => {
        expect(runs).toBeGreaterThanOrEqual(3);
      });
    } finally {
      await loop.stop();
    }

    expect(statuses).toHaveLength(2);
    expect(statuses).toEqual([
      expect.objectContaining({ state: "running" }),
      expect.objectContaining({ state: "caught-up" }),
    ]);
    expect(snapshots).toHaveLength(1);
  });

  it("republishes unchanged idle runner status and projection snapshots on heartbeat", async () => {
    const statuses: unknown[] = [];
    const snapshots: unknown[] = [];
    const controlPlane = createAlwaysLeasedControlPlane({
      recordRunnerStatus: async (status) => {
        statuses.push(status);
      },
      recordProjectionStatusSnapshot: async (snapshot) => {
        snapshots.push(snapshot);
      },
    });
    const runner: WorkerRunner = {
      name: "inventory.inventory-catalog-item-projection",
      kind: "projection-group",
      projectionStatusSnapshot: () =>
        createProjectionGroup({
          refreshStatus: async () => ({ revisionStale: false }),
        }).getStatus() as never,
      runOnce: async () => ({
        processed: 0,
        lastGlobalPosition: "0" as never,
      }),
    };
    const loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane,
      runners: [runner],
      maxConcurrentRunners: 1,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 100,
      pollIntervalMs: 5,
      statusHeartbeatIntervalMs: 10,
    });

    loop.start();
    try {
      await vi.waitFor(() => {
        expect(statuses.length).toBeGreaterThan(2);
        expect(snapshots.length).toBeGreaterThan(1);
      });
    } finally {
      await loop.stop();
    }
  });

  it("does not publish projection snapshots for non-projection runners", async () => {
    const snapshots: unknown[] = [];
    const controlPlane = createAlwaysLeasedControlPlane({
      recordProjectionStatusSnapshot: async (snapshot) => {
        snapshots.push(snapshot);
      },
    });
    const runner: WorkerRunner = {
      name: "catalog.bulk-job",
      kind: "job",
      runOnce: async () => ({
        processed: 0,
        lastGlobalPosition: "0" as never,
      }),
    };
    const loop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane,
      runners: [runner],
      maxConcurrentRunners: 1,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 100,
      pollIntervalMs: 5,
    });

    loop.start();
    try {
      await vi.waitFor(() => {
        expect(loop.status().activeRunnerCount).toBe(0);
      });
    } finally {
      await loop.stop();
    }

    expect(snapshots).toEqual([]);
  });

  it("does not overwrite shared runner status when another worker holds the lease", async () => {
    const statuses: Array<Readonly<{ runnerName: string; state: string }>> = [];
    const controlPlane = createNeverLeasedControlPlane({
      recordRunnerStatus: async (status) => {
        statuses.push(status);
      },
    });
    const runner: WorkerRunner = {
      name: "catalog-item-projection",
      kind: "projection-group",
      runOnce: async () => {
        throw new Error("Lease misses must not run the runner.");
      },
    };
    const loop = createWorkerRunnerLoop({
      workerId: "worker-b",
      controlPlane,
      runners: [runner],
      maxConcurrentRunners: 1,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 100,
      pollIntervalMs: 5,
    });

    loop.start();
    try {
      await vi.waitFor(() => {
        expect(loop.status().leaseMissCount).toBeGreaterThan(0);
      });
    } finally {
      await loop.stop();
    }

    expect(statuses).toEqual([]);
  });

  it("collects projection group runners instead of raw subscription runners", () => {
    const subscriptionRunner = {
      targetContextName: "inventory",
      checkpointKey: "inventory-catalog-item-projection:catalog:v1",
      runOnce: async () => ({ processed: 0, lastGlobalPosition: "0" as never }),
    };
    const group = createProjectionGroup({
      subscriptionRunners: [subscriptionRunner],
    });

    const runners = collectWorkerRunners({
      mountedContexts: [],
      services: {},
      projectionGroups: [group],
      subscriptionRunners: [subscriptionRunner],
    } as never);

    expect(runners).toHaveLength(3);
    expect(runners[0]).toMatchObject({
      name: "inventory.inventory-catalog-item-projection",
      kind: "projection-group",
    });
  });

  it("passes default idle transaction timeouts into projection group runs", async () => {
    const idleTimeouts: Array<number | undefined> = [];
    const subscriptionRunner = {
      targetContextName: "inventory",
      checkpointKey: "inventory-catalog-item-projection:catalog:v1",
      runOnce: async (context?: ProjectionRunContext) => {
        idleTimeouts.push(context?.idleInTransactionSessionTimeoutMs);
        return { processed: 0, lastGlobalPosition: "0" as never };
      },
    };
    const group = createProjectionGroup({
      subscriptionRunners: [subscriptionRunner],
      refreshStatus: async () => ({
        revisionStale: false,
      }),
    });
    const [runner] = collectWorkerRunners({
      mountedContexts: [],
      services: {},
      projectors: [],
      projectionGroups: [group],
      subscriptionRunners: [subscriptionRunner],
    } as never);

    await expect(runner.runOnce()).resolves.toMatchObject({ processed: 0 });

    expect(idleTimeouts).toEqual([DEFAULT_PROJECTION_TRANSACTION_IDLE_TIMEOUT_MS]);
  });

  it("resets stale projection groups once and marks the revision after worker catch-up", async () => {
    const processedByRun = [1, 1, 0];
    const resets: string[] = [];
    let markedRevision = false;
    let rebuilding = false;
    const subscriptionRunner = {
      targetContextName: "inventory",
      checkpointKey: "inventory-catalog-item-projection:catalog:v1",
      reset: async () => {
        resets.push("subscription");
      },
      runOnce: async () => ({
        processed: processedByRun.shift() ?? 0,
        lastGlobalPosition: "2" as never,
      }),
    };
    const group = createProjectionGroup({
      subscriptionRunners: [subscriptionRunner],
      refreshStatus: async () => ({
        revisionStale: !markedRevision,
        rebuildingProjectionRevision: rebuilding ? 2 : undefined,
        revisionSyncToken: rebuilding ? { generation: "2", startedAt: "2026-01-01T00:00:00.000Z" } : null,
      }),
      markRevisionSynced: async () => {
        markedRevision = true;
      },
      reset: async () => {
        resets.push("group");
        rebuilding = true;
      },
    });
    const [runner] = collectWorkerRunners({
      mountedContexts: [],
      services: {},
      projectors: [],
      projectionGroups: [group],
      subscriptionRunners: [subscriptionRunner],
    } as never);

    await expect(runner.runOnce()).resolves.toMatchObject({ processed: 1 });
    await expect(runner.runOnce()).resolves.toMatchObject({ processed: 1 });
    await expect(runner.runOnce()).resolves.toMatchObject({ processed: 0 });

    expect(resets).toEqual(["group", "subscription"]);
    expect(markedRevision).toBe(true);
  });

  it.each([false, true])(
    "projection-group-recovery-marker resumes a durable stale rebuild after a drain error (restart=%s)",
    async (restart) => {
      const token = Object.freeze({ generation: "9007199254740993", startedAt: "2026-01-01T00:00:00.000Z" });
      const reset = vi.fn(async () => undefined);
      const markRevisionSynced = vi.fn(async () => undefined);
      const runOnce = vi
        .fn()
        .mockRejectedValueOnce(new Error("injected drain failure"))
        .mockResolvedValueOnce({ processed: 1, lastGlobalPosition: "1" })
        .mockResolvedValue({ processed: 0, lastGlobalPosition: "1" });
      const makeGroup = () =>
        createProjectionGroup({
          subscriptionRunners: [{ runOnce, reset: async () => undefined }],
          reset,
          markRevisionSynced,
          refreshStatus: async () => ({
            revisionStale: true,
            rebuildingProjectionRevision: 2,
            revisionSyncToken: token,
          }),
        });
      const makeWorker = () =>
        collectWorkerRunners({
          mountedContexts: [],
          services: {},
          projectionGroups: [makeGroup()],
          subscriptionRunners: [],
        } as never)[0];
      let worker = makeWorker();
      await expect(worker.runOnce()).rejects.toThrow("injected drain failure");
      if (restart) worker = makeWorker();
      await expect(worker.runOnce()).resolves.toMatchObject({ processed: 1 });
      expect(markRevisionSynced).not.toHaveBeenCalled();
      await expect(worker.runOnce()).resolves.toMatchObject({ processed: 0 });
      expect(reset).not.toHaveBeenCalled();
      expect(markRevisionSynced).toHaveBeenCalledExactlyOnceWith(token, expect.anything());
    },
  );

  it.each([
    { target: 1, token: { generation: "2", startedAt: "2026-01-01T00:00:00.000Z" } },
    { target: null, token: { generation: "2", startedAt: "2026-01-01T00:00:00.000Z" } },
    { target: 2, token: null },
    { target: 2, token: { activeGeneration: "2" } },
    { target: 1, token: { generation: "2", startedAt: "2026-01-01T00:00:00.000Z" }, revisionStale: false },
    { target: null, token: { generation: "2", startedAt: "2026-01-01T00:00:00.000Z" }, revisionStale: false },
  ])(
    "projection-group-revision-mismatch resets a non-resumable capture $target / $token",
    async ({ target, token, revisionStale = true }) => {
      const reset = vi.fn(async () => undefined);
      const group = createProjectionGroup({
        reset,
        refreshStatus: async () => ({
          revisionStale,
          rebuildingProjectionRevision: target,
          revisionSyncToken: token,
        }),
      });
      const [worker] = collectWorkerRunners({
        mountedContexts: [],
        services: {},
        projectionGroups: [group],
        subscriptionRunners: [],
      } as never);
      await worker.runOnce();
      expect(reset).toHaveBeenCalledTimes(1);
    },
  );

  it("projection-group-recovery-marker retains its captured token across busy and blocked passes", async () => {
    const passResults = [
      { processed: 1, blockedStreams: 0 },
      { processed: 0, blockedStreams: 1 },
      { processed: 0, blockedStreams: 0 },
    ];
    const capturedTokens = ["2", "3", "4"].map((generation) =>
      Object.freeze({ generation, startedAt: "2026-01-01T00:00:00.000Z" }),
    );
    const firstToken = capturedTokens[0];
    const completionContexts: Array<Parameters<ContextProjectionGroup["markRevisionSynced"]>[1]> = [];
    const markedTokens: Array<Parameters<ContextProjectionGroup["markRevisionSynced"]>[0]> = [];
    const subscriptionRunner = {
      targetContextName: "inventory",
      checkpointKey: "inventory-catalog-item-projection:catalog:v1",
      runOnce: async () => ({
        ...(passResults.shift() ?? { processed: 0, blockedStreams: 0 }),
        lastGlobalPosition: "2" as never,
      }),
    };
    const group = createProjectionGroup({
      subscriptionRunners: [subscriptionRunner],
      refreshStatus: async () => ({
        revisionStale: false,
        revisionSyncToken: capturedTokens.shift(),
      }),
      markRevisionSynced: async (expectedToken, context) => {
        markedTokens.push(expectedToken);
        completionContexts.push(context);
      },
    });
    const [runner] = collectWorkerRunners({
      mountedContexts: [],
      services: {},
      projectors: [],
      projectionGroups: [group],
      subscriptionRunners: [subscriptionRunner],
    } as never);

    await expect(runner.runOnce()).resolves.toMatchObject({ processed: 1, blockedStreams: 0 });
    await expect(runner.runOnce()).resolves.toMatchObject({ processed: 0, blockedStreams: 1 });
    expect(markedTokens).toEqual([]);
    const throwIfLeaseLost = () => undefined;
    await expect(runner.runOnce({ throwIfLeaseLost })).resolves.toMatchObject({ processed: 0, blockedStreams: 0 });

    expect(markedTokens).toEqual([firstToken]);
    expect(completionContexts).toEqual([expect.objectContaining({ throwIfLeaseLost })]);
    expect(markedTokens[0]).toBe(firstToken); // call-local identity survives later captures
    expect(markedTokens).not.toEqual([null]); // settle-without-token mutant
  });

  it("resets crash-truncated projection groups to checkpoint zero before replay", async () => {
    const resets: string[] = [];
    let recoveryRequired = true;
    const subscriptionRunner = {
      targetContextName: "inventory",
      checkpointKey: "inventory-catalog-item-projection:catalog:v1",
      refreshStatus: async () => ({ recoveryRequired }),
      reset: async () => {
        resets.push("subscription");
        recoveryRequired = false;
      },
      runOnce: async () => ({ processed: 1, lastGlobalPosition: "1" as never }),
    };
    const group = createProjectionGroup({
      subscriptionRunners: [subscriptionRunner],
      recoveryRequired: () => recoveryRequired,
      refreshStatus: async () => ({ revisionStale: false }),
      reset: async () => {
        resets.push("group");
      },
    });
    const [runner] = collectWorkerRunners({
      mountedContexts: [],
      services: {},
      projectors: [],
      projectionGroups: [group],
      subscriptionRunners: [subscriptionRunner],
    } as never);

    await expect(runner.runOnce()).resolves.toMatchObject({ processed: 1, lastGlobalPosition: "1" });
    await expect(runner.runOnce()).resolves.toMatchObject({ processed: 1, lastGlobalPosition: "1" });

    expect(resets).toEqual(["group", "subscription"]);
  });

  it.each([
    { members: [false, false], resets: 0 },
    { members: [true, false], resets: 1 },
    { members: [false, true], resets: 1 },
  ])("decides a recovery on the members reread for the run: $members", async ({ members, resets }) => {
    const reset = vi.fn(async () => undefined);
    const refreshes = members.map((recoveryRequired) => vi.fn(async () => ({ recoveryRequired })));
    const group = createProjectionGroup({
      subscriptionRunners: refreshes.map((refreshStatus, index) => ({
        subscriptionName: `inventory.source-${index}`,
        targetContextName: "inventory",
        sourceContextName: `source-${index}`,
        projectionName: "inventory-catalog-item-projection",
        subscriptionVersion: 1,
        checkpointKey: `inventory-catalog-item-projection:source-${index}:v1`,
        order: 10,
        refreshStatus,
        reset: async () => undefined,
        runOnce: async () => ({ processed: 0, lastGlobalPosition: "1" as never }),
      })),
      // The cached flag stays set, as when a refresh without the lease ends after the reread.
      recoveryRequired: () => true,
      refreshStatus: async () => ({ revisionStale: false }),
      reset,
    });
    const [worker] = collectWorkerRunners({
      mountedContexts: [],
      services: {},
      projectors: [],
      projectionGroups: [group],
      subscriptionRunners: [],
    } as never);

    await worker.runOnce();
    expect(refreshes.map((refresh) => refresh.mock.calls.length)).toEqual([1, 1]);
    expect(reset).toHaveBeenCalledTimes(resets);
  });

  it("does not reset a group when its lease is lost while the members are reread", async () => {
    let leaseLost = false;
    const reset = vi.fn(async () => undefined);
    const group = createProjectionGroup({
      subscriptionRunners: [
        {
          checkpointKey: "inventory-catalog-item-projection:catalog:v1",
          reset: async () => undefined,
          runOnce: async () => ({ processed: 0, lastGlobalPosition: "1" as never }),
          refreshStatus: async () => {
            leaseLost = true;
            return { recoveryRequired: true };
          },
        },
      ],
      recoveryRequired: () => true,
      refreshStatus: async () => ({ revisionStale: false }),
      reset,
    });
    const [worker] = collectWorkerRunners({
      mountedContexts: [],
      services: {},
      projectors: [],
      projectionGroups: [group],
      subscriptionRunners: [],
    } as never);

    await expect(
      worker.runOnce({
        throwIfLeaseLost: () => {
          if (leaseLost) throw new Error("lease lost");
        },
      }),
    ).rejects.toThrow("lease lost");
    expect(reset).not.toHaveBeenCalled();
  });

  it("runs same-order projection group subscriptions concurrently while preserving order barriers", async () => {
    const calls: string[] = [];
    let releaseSlowRunner: (() => void) | null = null;
    const slowRunnerBlocked = new Promise<void>((resolve) => {
      releaseSlowRunner = resolve;
    });
    const slowRunner = {
      subscriptionName: "inventory.catalog-item-projection",
      targetContextName: "inventory",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      checkpointKey: "inventory-catalog-item-projection:catalog:v1",
      order: 10,
      runOnce: async () => {
        calls.push("slow-start");
        await slowRunnerBlocked;
        calls.push("slow-end");
        return { processed: 1, lastGlobalPosition: "2" as never };
      },
    };
    const sameOrderRunner = {
      subscriptionName: "inventory.marketplace-item-projection",
      targetContextName: "inventory",
      sourceContextName: "marketplace",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      checkpointKey: "inventory-catalog-item-projection:marketplace:v1",
      order: 10,
      runOnce: async () => {
        calls.push("same-order");
        return { processed: 1, lastGlobalPosition: "3" as never };
      },
    };
    const laterRunner = {
      subscriptionName: "inventory.order-item-projection",
      targetContextName: "inventory",
      sourceContextName: "ordering",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      checkpointKey: "inventory-catalog-item-projection:ordering:v1",
      order: 20,
      runOnce: async () => {
        calls.push("later-order");
        return { processed: 1, lastGlobalPosition: "4" as never };
      },
    };
    const group = createProjectionGroup({
      subscriptionRunners: [slowRunner, sameOrderRunner, laterRunner],
      refreshStatus: async () => ({
        revisionStale: false,
      }),
    });
    const [runner] = collectWorkerRunners({
      mountedContexts: [],
      services: {},
      projectors: [],
      projectionGroups: [group],
      subscriptionRunners: [slowRunner, sameOrderRunner, laterRunner],
    } as never);

    const run = runner.runOnce();
    await vi.waitFor(() => {
      expect(calls).toContain("same-order");
    });
    expect(calls).not.toContain("later-order");
    (releaseSlowRunner as (() => void) | null)?.();
    await expect(run).resolves.toMatchObject({ processed: 3, lastGlobalPosition: "4" });
    expect(calls).toEqual(["slow-start", "same-order", "slow-end", "later-order"]);
  });

  it.each([0, 1])("keeps later subscription orders behind blocked streams (processed=%s)", async (processed) => {
    let blocked = true;
    const runOnce = vi.fn(async () => ({
      processed: blocked ? processed : 0,
      lastGlobalPosition: "2" as never,
      blockedStreams: blocked ? 1 : 0,
      poisonEvents: blocked ? 1 : 0,
    }));
    const peerRun = vi.fn(async () => ({ processed: 0, lastGlobalPosition: "3" as never }));
    const laterRun = vi.fn(async () => ({ processed: 0, lastGlobalPosition: "4" as never }));
    const subscriptions = [
      { order: 10, sourceContextName: "catalog", runOnce },
      { order: 10, sourceContextName: "marketplace", runOnce: peerRun },
      { order: 20, sourceContextName: "ordering", runOnce: laterRun },
    ];
    const token = { generation: "2", startedAt: "2026-01-01T00:00:00.000Z" };
    const reset = vi.fn(async () => undefined);
    const markRevisionSynced = vi.fn(async () => undefined);
    const makeWorker = () =>
      collectWorkerRunners({
        mountedContexts: [],
        services: {},
        subscriptionRunners: [],
        projectionGroups: [
          createProjectionGroup({
            subscriptionRunners: subscriptions,
            reset,
            markRevisionSynced,
            refreshStatus: async () => ({
              revisionStale: true,
              rebuildingProjectionRevision: 2,
              revisionSyncToken: token,
            }),
          }),
        ],
      } as never)[0];

    const worker = makeWorker();
    for (const runner of [worker, worker, makeWorker()]) {
      await expect(runner.runOnce()).resolves.toMatchObject({
        processed,
        blockedStreams: 1,
        poisonEvents: 1,
        state: "degraded",
        lastGlobalPosition: "3",
      });
    }
    expect(peerRun).toHaveBeenCalledTimes(3);
    expect(laterRun).not.toHaveBeenCalled();
    expect(markRevisionSynced).not.toHaveBeenCalled();
    expect(reset).not.toHaveBeenCalled();

    blocked = false;
    await expect(worker.runOnce()).resolves.toMatchObject({ processed: 0, blockedStreams: 0, state: "caught-up" });
    expect(laterRun).toHaveBeenCalledTimes(1);
    expect(markRevisionSynced).toHaveBeenCalledWith(token, expect.any(Object));
    expect(reset).not.toHaveBeenCalled();
  });

  describe("while one source's event waits for another projection", () => {
    // Four sources in the order of a reaction that decides from facts others write.
    function fourSources(independentSources?: boolean) {
      const calls: string[] = [];
      const subscriptions = ["marketplace", "catalog", "inventory", "channels"].map((sourceContextName, i) => {
        const state = { left: 1, blocked: 0, error: undefined as Error | undefined, running: false };
        let position = 0n;
        const status = () => ({
          checkpointKey: `reaction:${sourceContextName}:v1`,
          lastGlobalPosition: String(position),
          blockedStreamCount: state.blocked,
        });
        return {
          state,
          status,
          runner: {
            order: 60 + i,
            sourceContextName,
            checkpointKey: `reaction:${sourceContextName}:v1`,
            refreshStatus: async () => status(),
            runOnce: async () => {
              expect(subscriptions.some((other) => other.state.running)).toBe(false);
              state.running = true;
              await new Promise((resolve) => setImmediate(resolve));
              state.running = false;
              calls.push(sourceContextName);
              if (state.error) throw state.error;
              const processed = state.left;
              position += BigInt(processed);
              state.left = 0;
              return { processed, lastGlobalPosition: String(position) as never, blockedStreams: state.blocked };
            },
          },
        };
      });
      const markRevisionSynced = vi.fn(async () => undefined);
      const group = createProjectionGroup({
        independentSources,
        subscriptionRunners: subscriptions.map(({ runner }) => runner),
        markRevisionSynced,
        refreshStatus: async () => ({
          revisionStale: true,
          rebuildingProjectionRevision: 2,
          revisionSyncToken: { generation: "2", startedAt: "2026-01-01T00:00:00.000Z" },
        }),
      });
      const getStatus = group.getStatus;
      Object.assign(group, {
        getStatus: () => ({ ...getStatus(), subscriptions: subscriptions.map(({ status }) => status()) }),
      });
      const ready: string[][] = [];
      const worker = createProjectionGroupWorkerRunner(group as unknown as ContextProjectionGroup, {
        onCheckpointsAdvanced: async (status) => {
          ready.push(status.subscriptions.map((member) => String(member.lastGlobalPosition)));
        },
      });
      const [marketplace, catalog, inventory, channels] = subscriptions.map(({ state }) => state);
      return {
        calls,
        ready,
        worker,
        markRevisionSynced,
        states: { marketplace: marketplace!, catalog: catalog!, inventory: inventory!, channels: channels! },
      };
    }
    const wait = () => createProjectionDependencyWaitError("facts have not applied evt_1 yet.", "evt_1");

    it("applies independent sources one after the other, and does not call the group caught up", async () => {
      const f = fourSources(true);
      f.states.catalog.error = wait();
      await expect(f.worker.runOnce()).resolves.toMatchObject({ processed: 3, state: "running" });
      expect(f.calls).toEqual(["marketplace", "catalog", "inventory", "channels"]);
      expect(f.ready).toEqual([["1", "0", "1", "1"]]);
      // New events of a later source are applied by each pass that waits.
      for (const position of ["2", "3", "4"]) {
        f.states.inventory.left = 1;
        await expect(f.worker.runOnce()).resolves.toMatchObject({ processed: 1, state: "running" });
        expect(f.ready.at(-1)).toEqual(["1", "0", position, "1"]);
      }
      // With nothing else left the pass ends as the wait, which does not end a rebuild.
      await expect(f.worker.runOnce()).rejects.toBe(f.states.catalog.error);
      expect(f.markRevisionSynced).not.toHaveBeenCalled();

      f.states.catalog.error = undefined;
      await expect(f.worker.runOnce()).resolves.toMatchObject({ processed: 1, state: "running" });
      await expect(f.worker.runOnce()).resolves.toMatchObject({ processed: 0, state: "caught-up" });
      expect(f.markRevisionSynced).toHaveBeenCalledTimes(1);
    });

    it("ends the pass of independent sources at any other failure, before or after the one that waits", async () => {
      const f = fourSources(true);
      f.states.catalog.error = new Error("handler failed");
      await expect(f.worker.runOnce()).rejects.toThrow("handler failed");
      expect(f.calls).toEqual(["marketplace", "catalog"]);
      f.calls.length = 0;
      f.states.catalog.error = wait();
      f.states.inventory.error = new Error("handler failed");
      await expect(f.worker.runOnce()).rejects.toThrow("handler failed");
      expect(f.calls).toEqual(["marketplace", "catalog", "inventory"]);
    });

    it("goes on past a blocked stream only with independent sources, and does not end a rebuild", async () => {
      for (const waits of [false, true]) {
        const f = fourSources(true);
        f.states.catalog.blocked = 1;
        if (waits) f.states.catalog.error = wait();
        await expect(f.worker.runOnce()).resolves.toMatchObject({ state: "degraded", blockedStreams: 1 });
        expect(f.calls).toEqual(["marketplace", "catalog", "inventory", "channels"]);
        const idle = f.worker.runOnce();
        if (waits) await expect(idle).rejects.toBe(f.states.catalog.error);
        else await expect(idle).resolves.toMatchObject({ processed: 0, state: "degraded", blockedStreams: 1 });
        expect(f.markRevisionSynced).not.toHaveBeenCalled();
      }
      const ordered = fourSources();
      ordered.states.catalog.blocked = 1;
      await expect(ordered.worker.runOnce()).resolves.toMatchObject({ state: "degraded", blockedStreams: 1 });
      expect(ordered.calls).toEqual(["marketplace", "catalog"]);
    });

    it("ends the pass of every other group at the wait", async () => {
      const f = fourSources();
      f.states.catalog.error = wait();
      await expect(f.worker.runOnce()).rejects.toBe(f.states.catalog.error);
      expect(f.calls).toEqual(["marketplace", "catalog"]);
      expect(f.ready).toEqual([]);
    });
  });

  it("shares source-head cache across subscription runners in one projection group pass", async () => {
    let sourceHeadReads = 0;
    const readSourceHead = (context: ProjectionRunContext | undefined, sourceContextName: string) => {
      const cache = (
        context as
          | (ProjectionRunContext & {
              sourceHeadGlobalPositionCache?: Map<string, Promise<string>>;
            })
          | undefined
      )?.sourceHeadGlobalPositionCache;
      if (!cache) {
        sourceHeadReads += 1;
        return Promise.resolve("5");
      }

      let sourceHead = cache.get(sourceContextName);
      if (!sourceHead) {
        sourceHeadReads += 1;
        sourceHead = Promise.resolve("5");
        cache.set(sourceContextName, sourceHead);
      }

      return sourceHead;
    };
    const firstCatalogRunner = {
      subscriptionName: "inventory.catalog-a",
      targetContextName: "inventory",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      checkpointKey: "inventory-catalog-item-projection:catalog-a:v1",
      order: 10,
      runOnce: async (context?: ProjectionRunContext) => ({
        processed: 0,
        lastGlobalPosition: (await readSourceHead(context, "catalog")) as never,
      }),
    };
    const secondCatalogRunner = {
      ...firstCatalogRunner,
      subscriptionName: "inventory.catalog-b",
      checkpointKey: "inventory-catalog-item-projection:catalog-b:v1",
    };
    const marketplaceRunner = {
      ...firstCatalogRunner,
      subscriptionName: "inventory.marketplace",
      sourceContextName: "marketplace",
      checkpointKey: "inventory-catalog-item-projection:marketplace:v1",
      runOnce: async (context?: ProjectionRunContext) => ({
        processed: 0,
        lastGlobalPosition: (await readSourceHead(context, "marketplace")) as never,
      }),
    };
    const group = createProjectionGroup({
      subscriptionRunners: [firstCatalogRunner, secondCatalogRunner, marketplaceRunner],
      refreshStatus: async () => ({ revisionStale: false }),
    });
    const [runner] = collectWorkerRunners({
      mountedContexts: [],
      services: {},
      projectors: [],
      projectionGroups: [group],
      subscriptionRunners: [firstCatalogRunner, secondCatalogRunner, marketplaceRunner],
    } as never);

    await expect(runner.runOnce()).resolves.toMatchObject({ processed: 0, lastGlobalPosition: "5" });
    expect(sourceHeadReads).toBe(2);
  });

  it("routes a claimed blocked-stream retry through the exact runner under a renewed projection-group lease", async () => {
    const projectionKey = "inventory-catalog-item-projection:catalog:v1";
    const streamId = "catalog.item-cat_blocked";
    const operation = createClaimedOperationRecord({
      operationKind: "retry-blocked-stream",
      projectionKey,
      streamId,
    });
    const routeCalls: Array<Readonly<{ streamId: string; context?: ProjectionRunContext }>> = [];
    const acquiredLeases: Array<Readonly<{ leaseName: string; ownerId: string; metadata?: Record<string, unknown> }>> =
      [];
    const renewedLeases: string[] = [];
    let signalRenewedLease: (() => void) | undefined;
    const renewedLease = new Promise<void>((resolve) => {
      signalRenewedLease = resolve;
    });
    const runOnce = vi.fn(async () => ({ processed: 0, lastGlobalPosition: "0" as never }));
    const reset = vi.fn(async () => undefined);
    const retryBlockedStream = vi.fn(async (claimedStreamId: string, context?: ProjectionRunContext) => {
      await renewedLease;
      routeCalls.push({ streamId: claimedStreamId, context });
      return {
        projectionKey,
        streamId: claimedStreamId,
        state: "resolved" as const,
        inspectedEvents: 5,
        appliedEvents: 5,
        errorMessage: null,
      };
    });
    const decoyRetry = vi.fn(async () => {
      throw new Error("decoy runner must not receive the claimed operation");
    });
    const targetRunner = {
      targetContextName: "inventory",
      projectionName: "inventory-catalog-item-projection",
      checkpointKey: projectionKey,
      reset,
      runOnce,
      retryBlockedStream,
    };
    const decoyRunner = {
      ...targetRunner,
      checkpointKey: "inventory-catalog-item-projection:marketplace:v1",
      retryBlockedStream: decoyRetry,
    };
    const group = createProjectionGroup({ subscriptionRunners: [decoyRunner, targetRunner] });
    const controlPlane = createAlwaysLeasedControlPlane({
      acquireLease: async (input) => {
        acquiredLeases.push({ leaseName: input.leaseName, ownerId: input.ownerId, metadata: input.metadata });
        return {
          leaseName: input.leaseName,
          ownerId: input.ownerId,
          fencingToken: "projection-group-fence-7",
          expiresAt: new Date(Date.now() + input.ttlMs).toISOString(),
        };
      },
      renewLease: async (lease) => {
        renewedLeases.push(lease.leaseName);
        signalRenewedLease?.();
        return true;
      },
      claimProjectionOperation: async () => operation,
      recordProjectionOperationProgress: async () => true,
      getProjectionOperation: async () => operation,
      completeProjectionOperation: async () => true,
    });
    const [operationRunner] = collectProjectionOperationRunners(
      {
        mountedContexts: [],
        services: {},
        projectors: [],
        projectionGroups: [group],
        subscriptionRunners: [decoyRunner, targetRunner],
      } as never,
      { controlPlane, leaseRenewIntervalMs: 1, cancelPollIntervalMs: 50 },
    );

    await expect(operationRunner.runOnce({ ownerId: "worker-a" })).resolves.toMatchObject({ processed: 1 });

    expect(acquiredLeases).toContainEqual({
      leaseName: "projection-group:inventory.inventory-catalog-item-projection",
      ownerId: "worker-a:projection-operations",
      metadata: {
        operationId: operation.operationId,
        operationKind: "retry-blocked-stream",
        projectionKey,
        streamId,
      },
    });
    expect(renewedLeases).toContain("projection-group:inventory.inventory-catalog-item-projection");
    expect(retryBlockedStream).toHaveBeenCalledTimes(1);
    expect(routeCalls).toEqual([
      {
        streamId,
        context: expect.objectContaining({
          ownerId: "worker-a:projection-operations",
          fencingToken: "projection-group-fence-7",
          operationId: operation.operationId,
        }),
      },
    ]);
    expect(decoyRetry).not.toHaveBeenCalled();
    expect(runOnce).not.toHaveBeenCalled();
    expect(reset).not.toHaveBeenCalled();
  });

  it("cancels a running projection operation when the operation state requests cancellation", async () => {
    const completedResults: Array<Record<string, unknown> | undefined> = [];
    const subscriptionRunner = {
      targetContextName: "inventory",
      checkpointKey: "inventory-catalog-item-projection:catalog:v1",
      reset: async () => undefined,
      runOnce: async (context?: { signal?: AbortSignal; throwIfLeaseLost?: () => void }) => {
        await vi.waitFor(() => {
          expect(context?.signal?.aborted).toBe(true);
        });
        context?.throwIfLeaseLost?.();
        return { processed: 0, lastGlobalPosition: "0" as never };
      },
    };
    const group = createProjectionGroup({
      subscriptionRunners: [subscriptionRunner],
      refreshStatus: async () => ({ revisionStale: false }),
    });
    const controlPlane = createAlwaysLeasedControlPlane({
      claimProjectionOperation: async () => ({
        operationId: "projection-operation-1",
        operationKind: "rebuild-projection-group",
        state: "running",
        contextName: "inventory",
        projectionName: "inventory-catalog-item-projection",
        projectionKey: null,
        streamId: null,
        requestedByUserId: null,
        requestedByAccountId: null,
        claimOwnerId: "worker-a",
        claimFencingToken: "1",
        claimedUntil: new Date(Date.now() + 60_000).toISOString(),
        attemptCount: 1,
        nextEligibleAt: new Date(0).toISOString(),
        progress: {},
        result: null,
        error: null,
        requestedAt: new Date(0).toISOString(),
        startedAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
        completedAt: null,
      }),
      getProjectionOperation: async () => ({
        operationId: "projection-operation-1",
        operationKind: "rebuild-projection-group",
        state: "cancel_requested",
        contextName: "inventory",
        projectionName: "inventory-catalog-item-projection",
        projectionKey: null,
        streamId: null,
        requestedByUserId: null,
        requestedByAccountId: null,
        claimOwnerId: "worker-a",
        claimFencingToken: "1",
        claimedUntil: new Date(Date.now() + 60_000).toISOString(),
        attemptCount: 1,
        nextEligibleAt: new Date(0).toISOString(),
        progress: {},
        result: null,
        error: null,
        requestedAt: new Date(0).toISOString(),
        startedAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
        completedAt: null,
      }),
      completeProjectionOperation: async (input) => {
        completedResults.push(input.result);
        return true;
      },
    });
    const runners = collectProjectionOperationRunners(
      {
        mountedContexts: [],
        services: {},
        projectors: [],
        projectionGroups: [group],
        subscriptionRunners: [subscriptionRunner],
      } as never,
      {
        controlPlane,
        cancelPollIntervalMs: 1,
      },
    );
    const operationRunner = runners.find((runner) => runner.name === "projection-operations");

    await expect(operationRunner?.runOnce({ ownerId: "worker-a" })).resolves.toMatchObject({
      processed: 1,
      state: "degraded",
    });
    expect(completedResults).toContainEqual(
      expect.objectContaining({
        state: "cancelled",
      }),
    );
  });

  it("aborts a hung in-flight operation at its deadline and requeues it with backoff", async () => {
    // Regression for #4496 recovery 7 + #4611: a hung operation renewed its
    // claim forever, pinned the single operation executor, and the queue
    // backed up behind it (operationSummary running:1 since 19:05Z, queued
    // 33 -> 84; then two retry ops running 50+ min at attemptCount 0). The
    // execution deadline must abort the operation even while its claim renews,
    // and — because a timeout is a slow-but-progressing symptom, not poison —
    // requeue it with backoff so its charged attempt budget bounds it rather
    // than dead-lettering a transiently slow pass.
    const failures: Array<Record<string, unknown>> = [];
    const subscriptionRunner = {
      targetContextName: "inventory",
      checkpointKey: "inventory-catalog-item-projection:catalog:v1",
      reset: async () => undefined,
      // Hangs forever and ignores the abort signal.
      runOnce: () => new Promise<never>(() => {}),
    };
    const group = createProjectionGroup({
      subscriptionRunners: [subscriptionRunner],
      refreshStatus: async () => ({ revisionStale: false }),
    });
    const controlPlane = createAlwaysLeasedControlPlane({
      // attemptCount 1 of a default budget of 5: still retryable.
      claimProjectionOperation: async () => createClaimedOperationRecord(),
      recordProjectionOperationProgress: async () => true,
      getProjectionOperation: async () => createClaimedOperationRecord(),
      failProjectionOperation: async (input) => {
        failures.push(input as unknown as Record<string, unknown>);
        return true;
      },
    });
    const [operationRunner] = collectProjectionOperationRunners(
      {
        mountedContexts: [],
        services: {},
        projectors: [],
        projectionGroups: [group],
        subscriptionRunners: [subscriptionRunner],
      } as never,
      {
        controlPlane,
        rebuildOperationTimeoutMs: 25,
      },
    );

    await expect(operationRunner.runOnce({ ownerId: "worker-a" })).rejects.toThrow(/timed out after 25ms/);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      operationId: "projection-operation-1",
      retryable: true,
      error: expect.objectContaining({
        message: expect.stringContaining("timed out after 25ms"),
      }),
    });
  });

  it("dead-letters a hung operation once its retry attempts are exhausted", async () => {
    // The requeue path is attempt-bounded: a persistently hung operation that
    // has burned its budget times out terminally instead of retrying forever
    // (issue #4611).
    const failures: Array<Record<string, unknown>> = [];
    const subscriptionRunner = {
      targetContextName: "inventory",
      checkpointKey: "inventory-catalog-item-projection:catalog:v1",
      reset: async () => undefined,
      runOnce: () => new Promise<never>(() => {}),
    };
    const group = createProjectionGroup({
      subscriptionRunners: [subscriptionRunner],
      refreshStatus: async () => ({ revisionStale: false }),
    });
    const controlPlane = createAlwaysLeasedControlPlane({
      // Final attempt: attemptCount === maxAttempts, so no requeue.
      claimProjectionOperation: async () => createClaimedOperationRecord({ attemptCount: 3 }),
      recordProjectionOperationProgress: async () => true,
      getProjectionOperation: async () => createClaimedOperationRecord({ attemptCount: 3 }),
      failProjectionOperation: async (input) => {
        failures.push(input as unknown as Record<string, unknown>);
        return true;
      },
    });
    const [operationRunner] = collectProjectionOperationRunners(
      {
        mountedContexts: [],
        services: {},
        projectors: [],
        projectionGroups: [group],
        subscriptionRunners: [subscriptionRunner],
      } as never,
      {
        controlPlane,
        rebuildOperationTimeoutMs: 25,
        maxAttempts: 3,
      },
    );

    await expect(operationRunner.runOnce({ ownerId: "worker-a" })).rejects.toThrow(/timed out after 25ms/);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ retryable: false });
  });

  it("stops renewing the shared projection-group lease the instant an operation is aborted", async () => {
    // #4611 slot/lease isolation: a timed-out (or cancelled) operation must not
    // keep the `projection-group:<name>` lease alive while its leaked work
    // settles — otherwise the scheduled group runner is starved and staging
    // catch-up backs up. The upstream operation signal is chained into the held
    // lease so renewal ceases immediately rather than one poll interval later.
    let renewCount = 0;
    const subscriptionRunner = {
      targetContextName: "inventory",
      checkpointKey: "inventory-catalog-item-projection:catalog:v1",
      reset: async () => undefined,
      // Hangs forever ignoring abort, standing in for a leaked in-flight apply.
      runOnce: () => new Promise<never>(() => {}),
    };
    const group = createProjectionGroup({
      subscriptionRunners: [subscriptionRunner],
      refreshStatus: async () => ({ revisionStale: false }),
    });
    const controlPlane = createAlwaysLeasedControlPlane({
      renewLease: async () => {
        renewCount += 1;
        return true;
      },
      claimProjectionOperation: async () => createClaimedOperationRecord(),
      recordProjectionOperationProgress: async () => true,
      getProjectionOperation: async () => createClaimedOperationRecord(),
      failProjectionOperation: async () => true,
    });
    const [operationRunner] = collectProjectionOperationRunners(
      {
        mountedContexts: [],
        services: {},
        projectors: [],
        projectionGroups: [group],
        subscriptionRunners: [subscriptionRunner],
      } as never,
      {
        controlPlane,
        rebuildOperationTimeoutMs: 25,
        leaseRenewIntervalMs: 5,
        // A long cancel poll proves the lease stops renewing via the chained
        // signal, not the `shouldAbort` poll.
        cancelPollIntervalMs: 60_000,
      },
    );

    await expect(operationRunner.runOnce({ ownerId: "worker-a" })).rejects.toThrow(/timed out after 25ms/);
    const renewsAtAbort = renewCount;
    // Well past several renew intervals: the chained abort has frozen renewal,
    // so the lease now lapses by TTL and the scheduled group runner reacquires.
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(renewCount).toBe(renewsAtAbort);
  });

  it("interrupts an operation when a claim renewal gives no answer before the claim ends", async () => {
    vi.useFakeTimers();
    try {
      let runContext: ProjectionRunContext | undefined;
      const subscriptionRunner = {
        targetContextName: "inventory",
        checkpointKey: "inventory-catalog-item-projection:catalog:v1",
        reset: async () => undefined,
        runOnce: (context?: ProjectionRunContext) => {
          runContext = context;
          return new Promise<never>((_resolve, reject) => {
            context?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
        },
      };
      const group = createProjectionGroup({
        subscriptionRunners: [subscriptionRunner],
        refreshStatus: async () => ({ revisionStale: false }),
      });
      const failProjectionOperation = vi.fn(async () => true);
      const [operationRunner] = collectProjectionOperationRunners(
        {
          mountedContexts: [],
          services: {},
          projectors: [],
          projectionGroups: [group],
          subscriptionRunners: [subscriptionRunner],
        } as never,
        {
          controlPlane: createAlwaysLeasedControlPlane({
            claimProjectionOperation: async () => createClaimedOperationRecord(),
            recordProjectionOperationProgress: vi
              .fn<PlatformControlPlane["recordProjectionOperationProgress"]>()
              .mockResolvedValueOnce(true)
              .mockResolvedValueOnce(true)
              .mockReturnValue(new Promise<never>(() => {})),
            getProjectionOperation: async () => createClaimedOperationRecord(),
            failProjectionOperation,
          }),
          claimTtlMs: 9_000,
          leaseTtlMs: 60_000,
          leaseRenewIntervalMs: 3_000,
          rebuildOperationTimeoutMs: 600_000,
        },
      );

      const outcome = operationRunner.runOnce({ ownerId: "worker-a" }).then(
        () => "completed",
        () => "failed",
      );
      // The renewal sent at t=3000 confirmed the claim until t=12000. The next one hangs.
      await vi.advanceTimersByTimeAsync(11_998);
      expect(runContext?.signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      expect(runContext?.signal?.aborted).toBe(true);
      await expect(outcome).resolves.toBe("failed");
      expect(failProjectionOperation).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("isolates operations-loop slots from the projections loop so a stuck operation cannot starve catch-up", async () => {
    // #4611 AC3: the operations executor runs in its own runner group/loop with
    // independent slot accounting. A fully saturated operations loop (a hung
    // executor pinning its only slot) must not consume any of the projections
    // loop's concurrency — the two loops share a control plane but never a slot
    // budget, so projection-group catch-up keeps its full parallelism.
    const controlPlane = createAlwaysLeasedControlPlane();

    let releaseHungOperation: (() => void) | null = null;
    const hungOperationRunner: WorkerRunner = {
      name: "projection-operations",
      kind: "job",
      runOnce: async () =>
        new Promise<never>((_, reject) => {
          releaseHungOperation = () => reject(new Error("released"));
        }),
    };
    const operationsLoop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane,
      runners: [hungOperationRunner],
      maxConcurrentRunners: 1,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 100,
      pollIntervalMs: 5,
    });

    let concurrentProjectionRuns = 0;
    let maxConcurrentProjectionRuns = 0;
    const releaseProjectionGates: Array<() => void> = [];
    let projectionGatesOpen = false;
    const projectionRunner = (name: string): WorkerRunner => ({
      name,
      kind: "projection-group",
      runOnce: async () => {
        concurrentProjectionRuns += 1;
        maxConcurrentProjectionRuns = Math.max(maxConcurrentProjectionRuns, concurrentProjectionRuns);
        if (!projectionGatesOpen) {
          await new Promise<void>((resolve) => {
            releaseProjectionGates.push(resolve);
          });
        }
        concurrentProjectionRuns -= 1;
        return { processed: 0, lastGlobalPosition: "0" as never };
      },
    });
    const projectionsLoop = createWorkerRunnerLoop({
      workerId: "worker-a",
      controlPlane,
      runners: [projectionRunner("inventory.a"), projectionRunner("inventory.b")],
      maxConcurrentRunners: 2,
      leaseTtlMs: 1_000,
      leaseRenewIntervalMs: 100,
      pollIntervalMs: 5,
    });

    operationsLoop.start();
    projectionsLoop.start();
    try {
      await vi.waitFor(() => {
        // Both projection runners are in-flight at once even though the
        // operations loop's only slot is pinned by the hung executor.
        expect(maxConcurrentProjectionRuns).toBe(2);
      });
    } finally {
      projectionGatesOpen = true;
      for (const release of releaseProjectionGates) {
        release();
      }
      (releaseHungOperation as (() => void) | null)?.();
      await Promise.all([operationsLoop.stop(), projectionsLoop.stop()]);
    }

    expect(maxConcurrentProjectionRuns).toBe(2);
  });

  it("requeues an operation as retryable when the projection-group lease stays unavailable", async () => {
    const failures: Array<Record<string, unknown>> = [];
    const subscriptionRunner = {
      targetContextName: "inventory",
      checkpointKey: "inventory-catalog-item-projection:catalog:v1",
      reset: async () => undefined,
      runOnce: async () => ({ processed: 0, lastGlobalPosition: "0" as never }),
    };
    const group = createProjectionGroup({
      subscriptionRunners: [subscriptionRunner],
      refreshStatus: async () => ({ revisionStale: false }),
    });
    const controlPlane = createAlwaysLeasedControlPlane({
      // The projection-group lease is held elsewhere for the whole window.
      acquireLease: async () => null,
      claimProjectionOperation: async () => createClaimedOperationRecord({ attemptCount: 1 }),
      recordProjectionOperationProgress: async () => true,
      getProjectionOperation: async () => createClaimedOperationRecord({ attemptCount: 1 }),
      failProjectionOperation: async (input) => {
        failures.push(input as unknown as Record<string, unknown>);
        return true;
      },
    });
    const [operationRunner] = collectProjectionOperationRunners(
      {
        mountedContexts: [],
        services: {},
        projectors: [],
        projectionGroups: [group],
        subscriptionRunners: [subscriptionRunner],
      } as never,
      {
        controlPlane,
        leaseAcquireTimeoutMs: 0,
        maxAttempts: 5,
      },
    );

    await expect(operationRunner.runOnce({ ownerId: "worker-a" })).rejects.toThrow(/lease .* is already active/);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ retryable: true });
  });

  it("waits for a briefly-held projection-group lease instead of failing the operation", async () => {
    let acquireAttempts = 0;
    const completed: string[] = [];
    const subscriptionRunner = {
      targetContextName: "inventory",
      checkpointKey: "inventory-catalog-item-projection:catalog:v1",
      reset: async () => undefined,
      runOnce: async () => ({ processed: 0, lastGlobalPosition: "0" as never }),
    };
    const group = createProjectionGroup({
      subscriptionRunners: [subscriptionRunner],
      refreshStatus: async () => ({ revisionStale: false }),
    });
    const controlPlane = createAlwaysLeasedControlPlane({
      // The scheduled group runner yields the lease after two poll ticks.
      acquireLease: async (input) => {
        acquireAttempts += 1;
        if (acquireAttempts <= 2) {
          return null;
        }
        return {
          leaseName: input.leaseName,
          ownerId: input.ownerId,
          fencingToken: "1",
          expiresAt: new Date(Date.now() + input.ttlMs).toISOString(),
        };
      },
      claimProjectionOperation: async () => createClaimedOperationRecord(),
      recordProjectionOperationProgress: async () => true,
      getProjectionOperation: async () => createClaimedOperationRecord(),
      completeProjectionOperation: async (input) => {
        completed.push(input.operationId);
        return true;
      },
    });
    const [operationRunner] = collectProjectionOperationRunners(
      {
        mountedContexts: [],
        services: {},
        projectors: [],
        projectionGroups: [group],
        subscriptionRunners: [subscriptionRunner],
      } as never,
      {
        controlPlane,
        leaseAcquireTimeoutMs: 5_000,
        leaseAcquireRetryIntervalMs: 1,
      },
    );

    await expect(operationRunner.runOnce({ ownerId: "worker-a" })).resolves.toMatchObject({ processed: 1 });
    expect(acquireAttempts).toBeGreaterThanOrEqual(3);
    expect(completed).toEqual(["projection-operation-1"]);
  });

  it("throws the original operation error when the failure write loses the claim", async () => {
    // Regression for #4496: the masked claim-loss failure ("claim was lost
    // before the status update completed") replaced the real error and left
    // the operation pinned in `running` with no recorded failure.
    const subscriptionRunner = {
      targetContextName: "inventory",
      checkpointKey: "inventory-catalog-item-projection:catalog:v1",
      reset: async () => undefined,
      runOnce: async () => {
        throw new Error("projection apply exploded");
      },
    };
    const group = createProjectionGroup({
      subscriptionRunners: [subscriptionRunner],
      refreshStatus: async () => ({ revisionStale: false }),
    });
    const controlPlane = createAlwaysLeasedControlPlane({
      claimProjectionOperation: async () => createClaimedOperationRecord(),
      recordProjectionOperationProgress: async () => true,
      getProjectionOperation: async () => createClaimedOperationRecord(),
      failProjectionOperation: async () => false,
    });
    const [operationRunner] = collectProjectionOperationRunners(
      {
        mountedContexts: [],
        services: {},
        projectors: [],
        projectionGroups: [group],
        subscriptionRunners: [subscriptionRunner],
      } as never,
      {
        controlPlane,
      },
    );

    await expect(operationRunner.runOnce({ ownerId: "worker-a" })).rejects.toThrow("projection apply exploded");
  });

  describe("projection operations interrupted by something other than their own work", () => {
    type Failure = Parameters<PlatformControlPlane["failProjectionOperation"]>[0];

    function createContextRebuild(input: {
      attemptCount: number;
      firstGroupRun: (context?: ProjectionRunContext) => Promise<void>;
      controlPlane?: Partial<PlatformControlPlane>;
      leaseRenewIntervalMs?: number;
    }) {
      const failures: Failure[] = [];
      const completed: string[] = [];
      const touchedGroups: string[] = [];
      const createGroup = (projectionName: string, run: (context?: ProjectionRunContext) => Promise<void>) => ({
        ...createProjectionGroup({
          subscriptionRunners: [
            {
              targetContextName: "inventory",
              checkpointKey: `${projectionName}:catalog:v1`,
              reset: async () => undefined,
              runOnce: async (context?: ProjectionRunContext) => {
                touchedGroups.push(projectionName);
                await run(context);
                return { processed: 0, lastGlobalPosition: "0" as never };
              },
            },
          ],
          refreshStatus: async () => ({ revisionStale: false }),
        }),
        projectionName,
      });
      const operation = createClaimedOperationRecord({
        operationKind: "rebuild-context",
        projectionName: null,
        attemptCount: input.attemptCount,
      });
      let claimed = false;
      const controlPlane = createAlwaysLeasedControlPlane({
        claimProjectionOperation: async () => {
          if (claimed) return null;
          claimed = true;
          return operation;
        },
        recordProjectionOperationProgress: async () => true,
        getProjectionOperation: async () => operation,
        completeProjectionOperation: async ({ operationId }) => {
          completed.push(operationId);
          return true;
        },
        failProjectionOperation: async (failure) => {
          failures.push(failure);
          return true;
        },
        ...input.controlPlane,
      });
      const [runner] = collectProjectionOperationRunners(
        {
          mountedContexts: [],
          services: {},
          projectors: [],
          projectionGroups: [createGroup("group-a", input.firstGroupRun), createGroup("group-b", async () => {})],
          subscriptionRunners: [],
        } as never,
        { controlPlane, maxAttempts: 5, leaseRenewIntervalMs: input.leaseRenewIntervalMs },
      );
      return { runner, controlPlane, failures, completed, touchedGroups };
    }

    it("hands a context rebuild back without using an attempt when the worker stops between groups", async () => {
      let stopped: Promise<void> | undefined;
      const rebuild = createContextRebuild({
        // The last allowed attempt: a stop must not turn it into a permanent failure.
        attemptCount: 5,
        firstGroupRun: async () => {
          stopped = loop.stop();
        },
      });
      const loop = createWorkerRunnerLoop({
        workerId: "worker-a",
        controlPlane: rebuild.controlPlane,
        runners: [rebuild.runner],
        maxConcurrentRunners: 1,
        leaseTtlMs: 60_000,
        leaseRenewIntervalMs: 60_000,
        pollIntervalMs: 5,
      });

      loop.start();
      await vi.waitFor(() => expect(rebuild.failures).toHaveLength(1));
      await stopped;

      expect(rebuild.failures[0]).toMatchObject({ retryable: true, refundAttempt: true });
      expect(rebuild.touchedGroups).toEqual(["group-a"]);
      expect(rebuild.completed).toEqual([]);
    });

    const failWith = (error: Error) => ({
      firstGroupRun: async () => {
        throw error;
      },
    });
    const interruptions: ReadonlyArray<
      readonly [string, () => Omit<Parameters<typeof createContextRebuild>[0], "attemptCount">]
    > = [
      [
        "a dropped database connection",
        () => failWith(Object.assign(new Error("Connection terminated unexpectedly"), { code: "08006" })),
      ],
      [
        "a write fenced after another worker took the group lease",
        () => failWith(new Error("Projection transaction rejected stale lease fencing token.")),
      ],
      [
        "an aborted projection transaction",
        () => failWith(new DOMException("This operation was aborted", "AbortError")),
      ],
      [
        "a lost group lease",
        () => ({
          leaseRenewIntervalMs: 1,
          controlPlane: { renewLease: async () => false },
          firstGroupRun: async (context) => {
            await holderTestAbort(context);
            context?.throwIfLeaseLost?.();
          },
        }),
      ],
    ];

    it.each(interruptions)("retries %s, but only up to the attempt limit", async (_name, interruption) => {
      for (const [attemptCount, retryable] of [
        [1, true],
        [4, true],
        [5, false],
      ] as const) {
        const rebuild = createContextRebuild({ attemptCount, ...interruption() });

        await expect(rebuild.runner.runOnce({ ownerId: "worker-a" })).rejects.toThrow();

        expect(rebuild.failures).toHaveLength(1);
        expect(rebuild.failures[0]).toMatchObject({ retryable, refundAttempt: false });
        // Nothing after the interruption may run without the lease.
        expect(rebuild.touchedGroups).toEqual(["group-a"]);
        expect(rebuild.completed).toEqual([]);
      }
    });

    it("charges the attempt when the operation runner loses its own lease without a stop", async () => {
      const laneLease = new AbortController();
      const rebuild = createContextRebuild({ attemptCount: 1, firstGroupRun: async () => laneLease.abort() });

      await expect(rebuild.runner.runOnce({ ownerId: "worker-a", signal: laneLease.signal })).rejects.toThrow(
        /^Lost lease/,
      );

      expect(rebuild.failures).toEqual([expect.objectContaining({ retryable: true, refundAttempt: false })]);
      expect(rebuild.touchedGroups).toEqual(["group-a"]);
    });

    it("still fails a defect in the rebuild itself at once", async () => {
      const rebuild = createContextRebuild({
        attemptCount: 1,
        ...failWith(Object.assign(new Error("duplicate key value"), { code: "23505" })),
      });

      await expect(rebuild.runner.runOnce({ ownerId: "worker-a" })).rejects.toThrow("duplicate key value");

      expect(rebuild.failures).toEqual([expect.objectContaining({ retryable: false, refundAttempt: false })]);
      expect(rebuild.touchedGroups).toEqual(["group-a"]);
    });

    it("keeps the work's own result or error when releasing the lease fails", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const releaseLease = async () => {
          throw new Error("release connection dropped");
        };
        const lease = { leaseName: "synthetic", ownerId: "worker-a", ttlMs: 60_000, renewIntervalMs: 60_000 };
        const controlPlane = createAlwaysLeasedControlPlane({ releaseLease });

        await expect(tryRunWithRenewedLease(controlPlane, lease, async () => "done")).resolves.toMatchObject({
          acquired: true,
          result: "done",
        });
        await expect(
          tryRunWithRenewedLease(controlPlane, lease, async () => {
            throw new Error("the work failed");
          }),
        ).rejects.toThrow("the work failed");
        expect(warn).toHaveBeenCalledTimes(2);
        expect(warn).toHaveBeenLastCalledWith(
          expect.any(String),
          expect.objectContaining({
            type: "worker_lease.release_failed",
            leaseName: "synthetic",
            error: "release connection dropped",
          }),
        );

        const rebuild = createContextRebuild({
          attemptCount: 1,
          firstGroupRun: async () => {},
          controlPlane: { releaseLease },
        });
        await expect(rebuild.runner.runOnce({ ownerId: "worker-a" })).resolves.toMatchObject({ processed: 1 });
        expect(rebuild.touchedGroups).toEqual(["group-a", "group-b"]);
        expect(rebuild.completed).toEqual(["projection-operation-1"]);
        expect(rebuild.failures).toEqual([]);
      } finally {
        warn.mockRestore();
      }
    });
  });

  it("creates the configured number of projection operation runners with stable names", () => {
    const runners = collectProjectionOperationRunners(
      {
        mountedContexts: [],
        services: {},
        projectors: [],
        projectionGroups: [],
        subscriptionRunners: [],
      } as never,
      {
        controlPlane: createAlwaysLeasedControlPlane(),
        runnerCount: 3,
      },
    );

    expect(runners.map((runner) => runner.name)).toEqual([
      "projection-operations",
      "projection-operations-2",
      "projection-operations-3",
    ]);
  });
});

function createClaimedOperationRecord(overrides: Partial<ProjectionOperationRecord> = {}): ProjectionOperationRecord {
  return {
    operationId: "projection-operation-1",
    operationKind: "rebuild-projection-group",
    state: "running",
    contextName: "inventory",
    projectionName: "inventory-catalog-item-projection",
    projectionKey: null,
    streamId: null,
    requestedByUserId: null,
    requestedByAccountId: null,
    claimOwnerId: "worker-a",
    claimFencingToken: "1",
    claimedUntil: new Date(Date.now() + 60_000).toISOString(),
    attemptCount: 1,
    nextEligibleAt: new Date(0).toISOString(),
    progress: {},
    result: null,
    error: null,
    requestedAt: new Date(0).toISOString(),
    startedAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    completedAt: null,
    ...overrides,
  };
}

function createProjectionGroup(
  overrides: Readonly<{
    subscriptionRunners?: readonly unknown[];
    independentSources?: boolean;
    refreshStatus?: (
      ...args: Parameters<ContextProjectionGroup["refreshStatus"]>
    ) => Promise<
      Pick<
        Awaited<ReturnType<ContextProjectionGroup["refreshStatus"]>>,
        "revisionStale" | "revisionSyncToken" | "rebuildingProjectionRevision"
      >
    >;
    recoveryRequired?: () => boolean;
    markRevisionSynced?: ContextProjectionGroup["markRevisionSynced"];
    reset?: () => Promise<void>;
  }> = {},
) {
  return {
    projectionName: "inventory-catalog-item-projection",
    handlerKind: "projection",
    projectionRevision: 2,
    targetContextName: "inventory",
    sourceContextNames: ["catalog"],
    ownedTables: ["inventory_catalog_items"],
    requiredDuringBootstrap: true,
    projectors: [],
    subscriptionRunners: overrides.subscriptionRunners ?? [],
    independentSources: overrides.independentSources,
    reset: overrides.reset ?? (async () => undefined),
    getStatus: () => ({
      projectionName: "inventory-catalog-item-projection",
      handlerKind: "projection",
      projectionRevision: 2,
      storedProjectionRevision: 1,
      revisionStale: true,
      recoveryRequired: overrides.recoveryRequired?.() ?? false,
      targetContextName: "inventory",
      sourceContextNames: ["catalog"],
      ownedTables: ["inventory_catalog_items"],
      requiredDuringBootstrap: true,
      initialized: true,
      caughtUp: false,
      state: "idle",
      outstandingEventCount: "0",
      lastError: null,
      blockedStreamCount: 0,
      poisonEventCount: 0,
      updatedAt: new Date(0).toISOString(),
      subscriptions: [],
    }),
    refreshStatus:
      overrides.refreshStatus ??
      (async () => ({
        revisionStale: true,
      })),
    markRevisionSynced: overrides.markRevisionSynced ?? (async () => undefined),
  };
}

const testHotWake = { wakeIntentId: "synthetic-hot-wake", requiredPosition: 1n };

function requestTestHotWake(loop: ReturnType<typeof createWorkerRunnerLoop>, runnerName: string) {
  loop.requestProjectionWakeLeaseHandoff(runnerName, testHotWake, Date.now() + 60_000);
}

function holderTestGate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function holderTestAbort(context?: ProjectionRunContext): Promise<void> {
  return new Promise<void>((resolve) => {
    if (context?.signal?.aborted) resolve();
    else context?.signal?.addEventListener("abort", () => resolve(), { once: true });
  });
}

function createAlwaysLeasedControlPlane(overrides: Partial<PlatformControlPlane> = {}): PlatformControlPlane {
  return {
    bootstrap: async () => {},
    acquireLease:
      overrides.acquireLease ??
      (async (input) => ({
        leaseName: input.leaseName,
        ownerId: input.ownerId,
        fencingToken: "1",
        expiresAt: new Date(Date.now() + input.ttlMs).toISOString(),
      })),
    renewLease: overrides.renewLease ?? (async () => true),
    releaseLease: overrides.releaseLease ?? (async () => {}),
    heartbeatWorker: overrides.heartbeatWorker ?? (async () => {}),
    recordRunnerStatus: overrides.recordRunnerStatus ?? (async () => {}),
    recordProjectionStatusSnapshot: overrides.recordProjectionStatusSnapshot ?? (async () => {}),
    listProjectionStatusSnapshots: overrides.listProjectionStatusSnapshots ?? (async () => []),
    listWorkerHeartbeats: overrides.listWorkerHeartbeats ?? (async () => []),
    readWorkerHeartbeatHistory:
      overrides.readWorkerHeartbeatHistory ??
      (async () => ({
        snapshotAt: new Date().toISOString(),
        workers: [],
        summary: {
          activeOrStaleCount: 0,
          expiredTotalCount: 0,
          expiredWithinDiagnosticWindowCount: 0,
          expiredReturnedCount: 0,
          expiredTruncated: false,
          expiredDiagnosticLimit: 100,
          diagnosticWindowMs: 604_800_000,
        },
      })),
    listRunnerStatuses: overrides.listRunnerStatuses ?? (async () => []),
    listLeases: overrides.listLeases ?? (async () => []),
    enqueueProjectionOperation:
      overrides.enqueueProjectionOperation ??
      (async () => {
        throw new Error("not used");
      }),
    claimProjectionOperation: overrides.claimProjectionOperation ?? (async () => null),
    recordProjectionOperationProgress: overrides.recordProjectionOperationProgress ?? (async () => false),
    completeProjectionOperation: overrides.completeProjectionOperation ?? (async () => false),
    failProjectionOperation: overrides.failProjectionOperation ?? (async () => false),
    cancelProjectionOperation: overrides.cancelProjectionOperation ?? (async () => false),
    getProjectionOperation: overrides.getProjectionOperation ?? (async () => null),
    listProjectionOperations: overrides.listProjectionOperations ?? (async () => []),
    listProjectionOperationEvents: overrides.listProjectionOperationEvents ?? (async () => []),
    waitForProjectionOperationEvents: overrides.waitForProjectionOperationEvents ?? (async () => undefined),
    summarizeProjectionOperations:
      overrides.summarizeProjectionOperations ?? (async () => defaultProjectionOperationSummary()),
    claimScheduledRunner: overrides.claimScheduledRunner ?? (async () => true),
    recordScheduledRunnerCompleted: overrides.recordScheduledRunnerCompleted ?? (async () => {}),
    getProjectionWakeRelayCursor: overrides.getProjectionWakeRelayCursor ?? (async () => null),
    listProjectionWakeRelayCursors: overrides.listProjectionWakeRelayCursors ?? (async () => []),
    advanceProjectionWakeRelayCursor: overrides.advanceProjectionWakeRelayCursor ?? (async () => null),
  };
}

function createNeverLeasedControlPlane(
  overrides: Partial<Pick<PlatformControlPlane, "recordRunnerStatus">> = {},
): PlatformControlPlane {
  return {
    bootstrap: async () => {},
    acquireLease: async () => null,
    renewLease: async () => false,
    releaseLease: async () => {},
    heartbeatWorker: async () => {},
    recordRunnerStatus: overrides.recordRunnerStatus ?? (async () => {}),
    recordProjectionStatusSnapshot: async () => {},
    listProjectionStatusSnapshots: async () => [],
    listWorkerHeartbeats: async () => [],
    readWorkerHeartbeatHistory: async () => ({
      snapshotAt: new Date().toISOString(),
      workers: [],
      summary: {
        activeOrStaleCount: 0,
        expiredTotalCount: 0,
        expiredWithinDiagnosticWindowCount: 0,
        expiredReturnedCount: 0,
        expiredTruncated: false,
        expiredDiagnosticLimit: 100,
        diagnosticWindowMs: 604_800_000,
      },
    }),
    listRunnerStatuses: async () => [],
    listLeases: async () => [],
    enqueueProjectionOperation: async () => {
      throw new Error("not used");
    },
    claimProjectionOperation: async () => null,
    recordProjectionOperationProgress: async () => false,
    completeProjectionOperation: async () => false,
    failProjectionOperation: async () => false,
    cancelProjectionOperation: async () => false,
    getProjectionOperation: async () => null,
    listProjectionOperations: async () => [],
    listProjectionOperationEvents: async () => [],
    waitForProjectionOperationEvents: async () => undefined,
    summarizeProjectionOperations: async () => defaultProjectionOperationSummary(),
    claimScheduledRunner: async () => false,
    recordScheduledRunnerCompleted: async () => {},
    getProjectionWakeRelayCursor: async () => null,
    listProjectionWakeRelayCursors: async () => [],
    advanceProjectionWakeRelayCursor: async () => null,
  };
}

function createInMemoryLeaseCoordinator() {
  const leases = new Map<string, PlatformLease>();
  let nextFencingToken = 0n;

  const isActive = (lease: PlatformLease) => new Date(lease.expiresAt).getTime() > Date.now();
  const createControlPlane = (): PlatformControlPlane =>
    createAlwaysLeasedControlPlane({
      acquireLease: async (input) => {
        const current = leases.get(input.leaseName);
        if (current && isActive(current) && current.ownerId !== input.ownerId) {
          return null;
        }

        nextFencingToken += 1n;
        const lease: PlatformLease = {
          leaseName: input.leaseName,
          ownerId: input.ownerId,
          fencingToken: nextFencingToken.toString(),
          expiresAt: new Date(Date.now() + input.ttlMs).toISOString(),
        };
        leases.set(input.leaseName, lease);
        return lease;
      },
      renewLease: async (lease, ttlMs) => {
        const current = leases.get(lease.leaseName);
        if (
          !current ||
          current.ownerId !== lease.ownerId ||
          current.fencingToken !== lease.fencingToken ||
          !isActive(current)
        ) {
          return false;
        }

        leases.set(lease.leaseName, {
          ...current,
          expiresAt: new Date(Date.now() + ttlMs).toISOString(),
        });
        return true;
      },
      releaseLease: async (lease) => {
        const current = leases.get(lease.leaseName);
        if (current?.ownerId === lease.ownerId && current.fencingToken === lease.fencingToken) {
          leases.delete(lease.leaseName);
        }
      },
    });

  return { createControlPlane };
}

function defaultProjectionOperationSummary() {
  return {
    queuedCount: "0",
    runningCount: "0",
    failedCount: "0",
    cancelRequestedCount: "0",
    oldestQueuedAt: null,
    oldestRunningAt: null,
    averageDurationMs: null,
  };
}

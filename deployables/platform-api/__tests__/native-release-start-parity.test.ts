import { spawn } from "node:child_process";
import type { EventEmitter } from "node:events";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { bootstrapPlatformControlPlane, recordWorkerQuiesce } from "@chase-sets/platform-runtime/control-plane";
import {
  PLATFORM_WORKER_KIND,
  quiescedDeploymentsIncludePlatformWorker,
} from "@chase-sets/platform-runtime/worker-event-capability";
import { parityConfig } from "./native-parity/config";
import { createDatabases, sides, type Databases, type Side } from "./native-parity/databases";

const config = parityConfig();
const release = "chase-sets-platform-worker";

/** A claim's end, and when the work was begun and last written, in seconds from now. None is null. */
type Claim = Readonly<{ until?: number; started?: number; updated?: number }>;
type Operation = Readonly<{
  state: string;
  claim?: Claim;
  attempts?: number;
  error?: unknown;
  completed?: number;
}>;

/** One of each kind: what its worker had of it when that worker went. */
const operations: Readonly<Record<string, Operation>> = {
  "waits already": { state: "queued" },
  "is done": { state: "succeeded", claim: { until: -60 }, completed: -50 },
  "runs, and its claim holds": { state: "running", claim: { until: 600, started: -60 } },
  "runs without an end, since a moment ago": { state: "running", claim: { started: -300 } },
  "runs without an end, for too long": { state: "running", claim: { started: -900 } },
  "has no start, and was written long ago": { state: "running", claim: { updated: -900 } },
  "has no start, and was written just now": { state: "running", claim: { updated: -300 } },
  "lost for the first time": { state: "running", claim: { until: -1, started: -60 } },
  "lost for the fourth time": { state: "running", claim: { until: -1, started: -60 }, attempts: 3 },
  "lost very often": { state: "running", claim: { until: -1, started: -60 }, attempts: 40 },
  "lost after an error": {
    state: "running",
    claim: { until: -1, started: -60 },
    error: { message: "It broke – 15 €.", code: "before", more: [1, null] },
  },
  "was to be cancelled": { state: "cancel_requested", claim: { until: -1, started: -60 } },
  "was to be cancelled, and has an end": {
    state: "cancel_requested",
    claim: { until: -1, started: -60 },
    completed: -30,
  },
  "is to be cancelled by a worker that is there": { state: "cancel_requested", claim: { until: 600 } },
};

describe.skipIf(!config)("what a release does first, done by both", { timeout: 300_000 }, () => {
  const cleanups: (() => Promise<unknown>)[] = [];
  let databases: Databases;
  let addresses: Readonly<Record<string, string>>;
  const on = (side: Side) => databases.on(side, "control");

  beforeAll(async () => {
    if (!config) return;
    databases = await createDatabases(
      config,
      ["control"],
      {
        control: [
          "SELECT, UPDATE ON platform_projection_operations",
          "INSERT ON platform_projection_operation_events",
          "SELECT, INSERT, UPDATE ON platform_worker_quiesces",
        ],
      },
      async () => {},
    );
    cleanups.push(databases.close);
    const directory = await mkdtemp(join(tmpdir(), "native-release-start-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const certificates = await createCertificates(directory);
    const ca = join(directory, "native-release-start-ca.pem");
    await copyFile(certificates.caA, ca);
    const proxy = await startTlsProxy(certificates.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    cleanups.push(() => proxy.close());
    addresses = { ...databases.nativeUrls(proxy.port, ca), CHASE_SETS_DEV_POSTGRES_CA: ca };
  });
  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });
  beforeEach(async () => {
    for (const side of sides)
      await on(side).query("TRUNCATE platform_projection_operations, platform_worker_quiesces CASCADE");
  });

  async function command(settings: Readonly<Record<string, string>> = {}) {
    const child = spawn(config?.binary ?? "", ["release-start"], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: process.env.PATH, DEPLOYMENT_ENVIRONMENT: "test", ...addresses, ...settings },
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (chunk: Buffer) => {
        output += chunk.toString();
      });
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    expect(output).not.toMatch(/postgres(ql)?:|127\.0\.0\.1/u);
    return { isFine: code === 0, output };
  }

  async function seed(side: Side, id: string, operation: Operation, at = 0) {
    const { claim = {} } = operation;
    await on(side).query(
      `INSERT INTO platform_projection_operations (operation_id, operation_kind, state, context_name, projection_name,
          progress, claim_owner_id, claim_fencing_token, attempt_count, error, claimed_until, started_at, updated_at,
          completed_at, requested_at, next_eligible_at)
        SELECT $1, 'rebuild-projection-group', $2, 'catalog', 'a-projection', '{"message": "Seeded."}', 'worker-1', 7, $3,
          $4::jsonb, now() + $5 * interval '1 second', now() + $6 * interval '1 second',
          now() + COALESCE($7, 0) * interval '1 second', now() + $8 * interval '1 second',
          timestamptz '2026-11-01Z' + $9 * interval '1 second', timestamptz '2026-11-01Z'`,
      [
        id,
        operation.state,
        operation.attempts ?? 0,
        operation.error ? JSON.stringify(operation.error) : null,
        claim.until ?? null,
        claim.started ?? null,
        claim.updated ?? null,
        operation.completed ?? null,
        at,
      ],
    );
  }
  const seedAll = async () => {
    for (const side of sides)
      for (const [at, [id, operation]] of Object.entries(operations).entries()) await seed(side, id, operation, at);
  };

  /** What a side has stored. A moment of this run is told by whether it is there, and a wait by its length. */
  async function stored(side: Side) {
    const rows = await on(side).query(
      `SELECT operation_id, state, claim_owner_id, claim_fencing_token, claimed_until IS NULL AS unclaimed, attempt_count,
          event_sequence, error, progress, result, started_at IS NULL AS unstarted,
          CASE WHEN next_eligible_at > now() THEN EXTRACT(EPOCH FROM next_eligible_at - updated_at)::text END AS waits,
          updated_at > now() - interval '60 seconds' AS is_written,
          (completed_at > now() - interval '20 seconds') AS is_completed_now
        FROM platform_projection_operations ORDER BY operation_id`,
    );
    const events = await on(side).query<{ snapshot: Record<string, unknown> }>(
      "SELECT operation_id, sequence, event_name, snapshot FROM platform_projection_operation_events ORDER BY 1, 2",
    );
    return {
      rows: rows.rows,
      events: events.rows.map((event) => ({
        ...event,
        snapshot: Object.fromEntries(
          Object.entries(event.snapshot).map(([name, value]) => [
            name,
            /^(nextEligible|updated|started|completed)At$/u.test(name) && typeof value === "string"
              ? value.replace(/\d/gu, "0")
              : value,
          ]),
        ),
      })),
    };
  }
  /** Both have stored the same. Returns it. */
  async function same() {
    const native = await stored("native");
    expect(native).toEqual(await stored("typescript"));
    return native;
  }
  const said = (count: number) =>
    `[release-start] ${count} projection operations whose worker was gone wait again or are cancelled`;

  it("takes up what a worker that is gone had left, and nothing else", async () => {
    await seedAll();
    await bootstrapPlatformControlPlane(on("typescript"));
    const { isFine, output } = await command();
    expect(isFine, output).toBe(true);
    expect(output).toContain(said(8));
    const { rows, events } = await same();
    expect(events).toHaveLength(8);
    const byId = Object.fromEntries(rows.map((row) => [row["operation_id"], row]));
    expect(byId["lost for the first time"]).toMatchObject({ state: "queued", waits: "30.000000", attempt_count: 1 });
    expect(byId["lost for the fourth time"]).toMatchObject({ state: "queued", waits: "240.000000" });
    expect(byId["lost very often"]).toMatchObject({ state: "queued", waits: "600.000000" });
    expect(byId["was to be cancelled"]).toMatchObject({ state: "cancelled", is_completed_now: true });
    expect(byId["was to be cancelled, and has an end"]).toMatchObject({ is_completed_now: false });
    expect(byId["runs, and its claim holds"]).toMatchObject({ state: "running", claim_owner_id: "worker-1" });

    // Once more there is nothing to take up.
    await bootstrapPlatformControlPlane(on("typescript"));
    expect((await command()).output).toContain(said(0));
    expect(await same()).toEqual({ rows, events });
  });

  it("takes up more than one turn's worth, and tells each of them", async () => {
    const lost = operations["lost for the first time"]!;
    for (const side of sides)
      await Promise.all(Array.from({ length: 203 }, (_, n) => seed(side, `lost-${n}`, lost, n)));
    const heard: string[] = [];
    const client = await on("native").connect();
    const notices = client as unknown as EventEmitter;
    notices.on("notification", ({ payload }: Readonly<{ payload?: string }>) => heard.push(payload ?? ""));
    try {
      await client.query("LISTEN platform_projection_operation_events");
      await bootstrapPlatformControlPlane(on("typescript"));
      expect((await command()).output).toContain(said(203));
      await client.query("SELECT 1");
    } finally {
      notices.removeAllListeners("notification");
      await client.query("UNLISTEN *");
      client.release();
    }
    expect((await same()).events).toHaveLength(203);
    const told = heard.map((notice) => (JSON.parse(notice) as { payload: unknown }).payload);
    expect(new Set(told.map((payload) => JSON.stringify(payload))).size).toBe(203);
    expect(told).toContainEqual({ operationId: "lost-7", sequence: 1 });
  });

  it("waits for nobody who has one in hand, and takes that one up later", async () => {
    await seedAll();
    // Only here: the TypeScript makes its tables first, which waits for everybody.
    const client = await on("native").connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "SELECT 1 FROM platform_projection_operations WHERE operation_id = 'lost very often' FOR UPDATE",
      );
      expect((await command()).output).toContain(said(7));
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    expect((await command()).output).toContain(said(1));
    await bootstrapPlatformControlPlane(on("typescript"));
    await same();
  });

  it("stores no operation without the event that tells of it, and a further run does it", async () => {
    await seedAll();
    const native = on("native");
    const before = await stored("native");
    await native.query(
      `CREATE FUNCTION refuse_event() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'not now: %', NEW.operation_id; END $$`,
    );
    await native.query(
      `CREATE TRIGGER refuse_event BEFORE INSERT ON platform_projection_operation_events
        FOR EACH ROW EXECUTE FUNCTION refuse_event()`,
    );
    try {
      const { isFine, output } = await command({ CHASE_SETS_QUIESCED_DEPLOYMENTS: release });
      expect(isFine).toBe(false);
      expect(output).toContain("[release-start] failed");
      expect(output).not.toContain("not now");
    } finally {
      await native.query("DROP FUNCTION refuse_event() CASCADE");
    }
    expect(await stored("native")).toEqual(before);
    expect((await native.query("SELECT 1 FROM platform_worker_quiesces")).rows).toEqual([]);
    expect((await command()).isFine).toBe(true);
    await bootstrapPlatformControlPlane(on("typescript"));
    await same();
  });

  it("stores that the workers are gone only where that was said", async () => {
    const kinds = async (side: Side) =>
      (
        await on(side).query(
          "SELECT worker_kind, quiesced_at > now() - interval '30 seconds' AS is_now FROM platform_worker_quiesces",
        )
      ).rows;
    for (const gone of ["", " , ", "another-deployment", `${release}-2`, `x, ${release} `, PLATFORM_WORKER_KIND]) {
      for (const side of sides) await on(side).query("TRUNCATE platform_worker_quiesces");
      if (quiescedDeploymentsIncludePlatformWorker(gone))
        await recordWorkerQuiesce(on("typescript"), PLATFORM_WORKER_KIND);
      expect((await command({ CHASE_SETS_QUIESCED_DEPLOYMENTS: gone })).isFine).toBe(true);
      expect([gone, await kinds("native")]).toEqual([gone, await kinds("typescript")]);
    }
    // A later release moves the moment.
    await on("native").query("UPDATE platform_worker_quiesces SET quiesced_at = now() - interval '1 day'");
    await command({ CHASE_SETS_QUIESCED_DEPLOYMENTS: release });
    expect(await kinds("native")).toEqual([{ worker_kind: PLATFORM_WORKER_KIND, is_now: true }]);
    // And one that says nothing leaves it.
    await on("native").query("UPDATE platform_worker_quiesces SET quiesced_at = now() - interval '1 day'");
    await command();
    expect(await kinds("native")).toEqual([{ worker_kind: PLATFORM_WORKER_KIND, is_now: false }]);
  });
});

import { spawn } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { crc32 } from "node:zlib";
import { expect, it, vi } from "vitest";
import { bootstrapContextDatabase, createProjectionAwarePool } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import {
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import type { JsonObject } from "@chase-sets/primitives/json";
import type { EventId } from "@chase-sets/primitives/typed-ids";
import {
  createPostgresPlatformControlPlane,
  platformControlPlaneSchemaSql,
} from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as platformOperations } from "../../../index";
import { createSupportEvidenceCleanupHostPort } from "../../../support/runtime-support/support-evidence-cleanup-binding";
import {
  SUPPORT_EVIDENCE_ABANDONMENT_MS as DAY,
  SUPPORT_EVIDENCE_CLEANUP_PUT_GRACE_MS as GRACE,
  attachmentManifestReferences,
  attachmentOperationStreamId,
  createAttachmentManifest,
  type AttachmentManifest,
} from "../domain/attachment-operation";
import { SUPPORT_EVIDENCE_ATTACHMENT_CONTENT_TYPES as TYPES } from "../domain/attachment-policy";
import { decideSupportRequest, initialSupportRequestState } from "../domain/domain";
import { buildSupportEvidenceCleanupLocatorHandlers } from "../read-model/cleanup-locator";
import {
  SUPPORT_EVIDENCE_CLEANUP_BINDING_STREAM as RECEIPTS_STREAM,
  SUPPORT_EVIDENCE_CLEANUP_RUNNER as job,
  parseSupportEvidenceCleanupBinding,
  type SupportEvidenceCleanupRunResult,
} from "./attachment-cleanup";
import { attachmentStorageKey } from "./attachments";

const name = "support_evidence_cleanup_runner_parity";
const intervalMs = 300_000;
const contexts = ["target", "control"] as const;
type ContextName = (typeof contexts)[number];
const roles = contexts.map((context) => "evidence_cleanup_" + context);
const MINUTE = 60_000;
const SERVICE = "usr_support_evidence_cleanup";
const LOCATORS = "support_evidence_cleanup_locators";
const PLACES = "support_sweep_positions";

function configuration() {
  const url = process.env.SUPPORT_EVIDENCE_CLEANUP_RUNNER_URL,
    marker = process.env.SUPPORT_EVIDENCE_CLEANUP_RUNNER_MARKER,
    binary = process.env.SUPPORT_EVIDENCE_CLEANUP_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.SUPPORT_EVIDENCE_CLEANUP_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/support_evidence_cleanup_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/support_evidence_cleanup_runner_parity$/u.test(
      url,
    )
      ? URL.parse(url)
      : null;
  if (
    !u ||
    u.port === "5432" ||
    !marker ||
    !/^[a-f0-9]{64}$/u.test(marker) ||
    !binary ||
    !["16", "18"].includes(major) ||
    !isAbsolute(binary) ||
    /^[/\\]{2}/u.test(binary)
  )
    throw new Error("invalid support evidence cleanup runner fixture");
  return { url: u, marker, binary, major: Number(major) };
}

function schemaPool(raw: PgTransactionalPool, schema: string): PgTransactionalPool {
  const connect = async () => {
    const client = await raw.connect();
    try {
      await client.query("SELECT set_config('search_path', $1, false)", [schema + ", pg_catalog"]);
      return client;
    } catch (error) {
      client.release(error);
      throw error;
    }
  };
  return {
    connect,
    async query<Row>(sql: string, values?: readonly unknown[]) {
      const client = await connect();
      try {
        return await client.query<Row>(sql, values);
      } finally {
        client.release();
      }
    },
  };
}

/** A database that one of the two works, its control plane, and the bucket its files are in. */
type Side = Readonly<Record<ContextName, PgTransactionalPool>> &
  Readonly<{ bucket: string; store: ReturnType<typeof createPostgresEventStore> }>;

const schemasOf = (of: string) => contexts.map((context) => of + "_" + context);

async function setup(raw: PgTransactionalPool, marker: string, major: number) {
  const passwords = roles.map(() => randomBytes(32).toString("hex"));
  await withPgTransaction(raw, async (db) => {
    expect(
      (
        await db.query(
          `SELECT current_database()=$1 AND current_user=current_database() AND session_user=current_user AND d.datdba=r.oid AND r.rolsuper
        AND shobj_description(d.oid,'pg_database')=$2 AND current_setting('server_version_num')::int / 10000=$4
        AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname=ANY($3::text[]))
        AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('public','information_schema')) AS fresh
        FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()`,
          [name, "support-evidence-cleanup-runner-parity:" + marker, roles, major],
        )
      ).rows,
    ).toEqual([{ fresh: true }]);
    for (const schema of [...schemasOf("native"), ...schemasOf("incumbent")]) await db.query("CREATE SCHEMA " + schema);
    for (const [i, role] of roles.entries()) {
      const schema = schemasOf("native")[i]!;
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[i]}'`);
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET search_path TO ${schema},pg_catalog`);
      await db.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
    }
  });
  const side = (of: string): Side => {
    const [target, control] = schemasOf(of).map((schema) => schemaPool(raw, schema)) as [
      PgTransactionalPool,
      PgTransactionalPool,
    ];
    return { target, control, bucket: "evidence-" + of, store: createPostgresEventStore({ pool: target }) };
  };
  const [native, inc] = [side("native"), side("incumbent")];
  for (const { target, control } of [native, inc]) {
    // Platform Operations' whole deployed schema, its migrations included.
    await bootstrapContextDatabase(platformOperations, target);
    await control.query(platformControlPlaneSchemaSql);
  }
  // The job reads its list, appends to streams and keeps its place. It writes no projected row.
  await native.target.query(`GRANT SELECT ON ${LOCATORS} TO evidence_cleanup_target;
        GRANT SELECT,INSERT,UPDATE,DELETE ON ${PLACES} TO evidence_cleanup_target;
        GRANT SELECT,INSERT ON event_store_events TO evidence_cleanup_target;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO evidence_cleanup_target;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO evidence_cleanup_target`);
  await native.control
    .query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO evidence_cleanup_control;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO evidence_cleanup_control`);
  return { native, inc, passwords };
}

const all = async <Row = Record<string, unknown>>(db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Row>(sql, values)).rows;

// The bucket.

const credentials = { region: "test-1", keyId: "fixture-key", secret: randomBytes(24).toString("hex") };
const hash = (of: string | Buffer, algorithm = "sha256") => createHash(algorithm).update(of);

/** Whether a request is signed with the bucket's key and its body is whole, as S3 checks both. */
function authentic({ method, url, headers }: IncomingMessage, body: Buffer) {
  const { pathname, searchParams } = new URL(url!, "http://bucket");
  const said =
    /^AWS4-HMAC-SHA256 Credential=([^/]+)\/((\d{8})\/([^/]+)\/s3\/aws4_request), SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/u.exec(
      headers.authorization ?? "",
    );
  if (!said) return false;
  const [, keyId, scope, day, region, names, signature] = said as unknown as string[];
  const stamp = String(headers["x-amz-date"]);
  const at = Date.parse(stamp.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/u, "$1-$2-$3T$4:$5:$6Z"));
  const signed = names!.split(";");
  const lines = signed.map((name) => `${name}:${String(headers[name]).trim().replace(/ +/gu, " ")}\n`).join("");
  const query = [...searchParams].map((pair) => pair.map(encodeURIComponent).join("=")).sort();
  const payload = hash(body).digest("hex");
  const request = [method, pathname, query.join("&"), lines, names, payload].join("\n");
  const text = ["AWS4-HMAC-SHA256", stamp, scope, hash(request).digest("hex")].join("\n");
  const key = scope!
    .split("/")
    .reduce<
      string | Buffer
    >((key, part) => createHmac("sha256", key).update(part).digest(), "AWS4" + credentials.secret);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return (
    signature === createHmac("sha256", key).update(text).digest("hex") &&
    keyId === credentials.keyId &&
    region === credentials.region &&
    stamp.startsWith(day!) &&
    Math.abs(Date.now() - at) < 15 * MINUTE &&
    ["host", "x-amz-content-sha256", "x-amz-date"].every((name) => signed.includes(name)) &&
    headers["x-amz-content-sha256"] === payload &&
    // A deletion of several files has to say what its body adds up to, one way or the other.
    (method !== "POST" ||
      headers["content-md5"] === hash(body, "md5").digest("base64") ||
      headers["x-amz-checksum-crc32"] === crc.toString("base64"))
  );
}

/** What the bucket does with a request. */
type Answer =
  | "done"
  /** Says that it is, and does nothing. */
  | "pretended"
  | "hung up"
  | "silent"
  /** Done, once the fixture says so. */
  | "held"
  | Readonly<{ status: number; body: string }>
  /** What its report says of the files, of which it deletes those that it says are deleted. */
  | ((keys: readonly string[]) => string);
/** Its answers about a case's files, one after another and the last one for good. */
type Plan = Readonly<{ delete?: readonly Answer[]; read?: readonly Answer[] }>;

const XML = '<?xml version="1.0" encoding="UTF-8"?>\n';
const refusal = (status: number, code: string) => ({
  status,
  body: `${XML}<Error><Code>${code}</Code><Message>No.</Message></Error>`,
});
const gone = (key: string) => `<Deleted><Key>${key}</Key></Deleted>`;
const kept = (key: string, code: string) =>
  `<Error><Key>${key}</Key><Code>${code}</Code><Message>No.</Message></Error>`;

/** An S3 stand-in on this machine, with a bucket for each side. */
async function startStorage(names: readonly string[]) {
  const empty = () => ({
    files: new Map<string, Readonly<{ type: string; bytes: Buffer }>>(),
    plans: new Map<string, { delete: Answer[]; read: Answer[] }>(),
    asked: [] as string[],
  });
  const buckets = new Map(names.map((name) => [name, empty()]));
  /** What waits for the fixture. */
  const held: (() => void)[] = [];
  let unsigned = 0;
  const serve = (request: IncomingMessage, response: ServerResponse, body: Buffer) => {
    const xml = (status: number, body: string) =>
      response.writeHead(status, { "content-type": "application/xml" }).end(body);
    const { pathname, searchParams } = new URL(request.url!, "http://bucket");
    const [, name, key] = /^\/([a-z-]+)\/(.*)$/u.exec(pathname) ?? [];
    const bucket = buckets.get(name ?? "");
    const kind = request.method === "POST" && key === "" && searchParams.has("delete") ? "delete" : "read";
    if (!bucket || !authentic(request, body) || (kind === "read" && (request.method !== "GET" || !key))) {
      unsigned += 1;
      const { status, body } = refusal(403, "SignatureDoesNotMatch");
      return xml(status, body);
    }
    const keys =
      kind === "read" ? [key!] : [...body.toString("utf8").matchAll(/<Key>([^<]+)</gu)].map(([, key]) => key!);
    bucket.asked.push(kind);
    const plan = bucket.plans.get(keys[0]!.split("/")[1]!)?.[kind] ?? [];
    const answer = (plan.length > 1 ? plan.shift() : plan[0]) ?? "done";
    const reply = () => {
      if (answer === "silent") return;
      if (answer === "hung up") return request.socket.destroy();
      if (typeof answer === "object") return xml(answer.status, answer.body);
      if (kind === "delete") {
        const said = typeof answer === "function" ? answer(keys) : keys.map(gone).join("");
        if (answer !== "pretended")
          for (const [, key] of said.matchAll(/<Deleted><Key>([^<]+)</gu)) bucket.files.delete(key!);
        return xml(200, `${XML}<DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${said}</DeleteResult>`);
      }
      const file = bucket.files.get(key!);
      if (file) return response.writeHead(200, { "content-type": file.type }).end(file.bytes);
      return xml(404, refusal(404, "NoSuchKey").body);
    };
    if (answer === "held") held.push(reply);
    else reply();
  };
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => serve(request, response, Buffer.concat(chunks)));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  return {
    endpoint: "http://127.0.0.1:" + (server.address() as AddressInfo).port,
    bucket: (of: Side) => buckets.get(of.bucket)!,
    held,
    unsigned: () => unsigned,
    clear: () => names.forEach((name) => buckets.set(name, empty())),
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
type Storage = Awaited<ReturnType<typeof startStorage>>;

// The bindings.

const INSTANCE = '["support-deployment-instance/v1","test","release-a"]';
const SHA = "0123456789abcdef0123456789abcdef01234567";
type Declared = Readonly<{ raw?: string; environment?: string; instance?: string; implementation?: string }>;
const declared = (own: Record<string, unknown> = {}, scope: Declared = {}): Declared => ({
  raw: JSON.stringify({
    version: 1,
    environment: "test",
    deploymentInstance: INSTANCE,
    bindingId: "cleanup-a",
    revision: 1,
    active: true,
    ...own,
  }),
  environment: "test",
  instance: INSTANCE,
  implementation: SHA,
  ...scope,
});
const parsed = ({ raw, environment, instance, implementation }: Declared) =>
  parseSupportEvidenceCleanupBinding(raw, {
    environment: environment ?? "",
    deploymentInstance: instance,
    implementationSha: implementation,
  });

/** Declarations that a deployment may and may not act under, some of them written oddly. */
function declarations(): Declared[] {
  const written = (from: string, to: string) => ({ ...declared(), raw: declared().raw!.replace(from, to) });
  const instance = (...labels: string[]) => {
    const own = JSON.stringify(["support-deployment-instance/v1", ...labels]);
    return declared({ deploymentInstance: own }, { instance: own });
  };
  const own = declared().raw!;
  return [
    declared(),
    ...[2, 1.5, 0, -1, 2_147_483_647, 2_147_483_648, "1", null].map((revision) => declared({ revision })),
    ...["1.0", "1e0", "10e-1", "0.1e1", "1.0000000000000000001", "01", "+1", "1.", "-0", "1e400"].map((revision) =>
      written('"revision":1', '"revision":' + revision),
    ),
    ...["1.0", "1e0", "true", '"1"', "2", "0.9999999999999999999"].map((version) =>
      written('"version":1', '"version":' + version),
    ),
    ...["", "a", "-", "A", "a_b", "a b", "a".repeat(64), "a".repeat(65), "\u00e9", 1, null, ["a"]].map((bindingId) =>
      declared({ bindingId }),
    ),
    ...["cleanup-\\u0061", "cleanup-\\ud800", "cleanup-a\\u0000", "cleanup-a\\n"].map((id) => written("cleanup-a", id)),
    ...[false, "true", 1, 0, null].map((active) => declared({ active })),
    // The last of two members counts, wherever it stands.
    written('"active":true', '"active":true,"active":false'),
    written('"active":true', '"active":false,"active":true'),
    written('"active":true', '"active":true,"act\\u0069ve":false'),
    declared({ note: 1 }),
    declared({ __proto__: null, active: undefined }),
    written('"active"', '"__proto__"'),
    ...["", "{", "null", "[]", "1", '"a"', "[" + own + "]", own + ",", own + own, "\ufeff" + own].map((raw) =>
      declared({}, { raw }),
    ),
    declared({}, { raw: undefined }),
    ...[" ", "\t\r\n", "\u00a0", "\f"].map((space) => declared({}, { raw: space + own + space })),
    declared({}, { raw: own.padEnd(1024) }),
    declared({}, { raw: own.padEnd(1025) }),
    declared({}, { raw: "[".repeat(500) + "]".repeat(500) }),
    ...["dev", "local", "remote-dev", "preview", "staging", "production", "qa", ""].map((environment) =>
      declared({ environment }, { environment }),
    ),
    declared({}, { environment: "staging" }),
    declared({}, { environment: undefined }),
    declared({ environment: "staging" }),
    ...[
      ["a", "b"],
      ["0", "9-9"],
      ["a".repeat(63), "b"],
      ["a".repeat(64), "b"],
      ["-a", "b"],
      ["a-", "b"],
      ["", "b"],
    ].map((labels) => instance(...labels)),
    ...[["a"], ["a", "b", "c"], ["A", "b"], ["a.b", "c"], ["a", "\u00e9"]].map((labels) => instance(...labels)),
    ...["release-a", INSTANCE.replace(",", ", "), INSTANCE + " ", INSTANCE.replace("/v1", "/v2")].map((instance) =>
      declared({ deploymentInstance: instance }, { instance }),
    ),
    declared({}, { instance: undefined }),
    declared({}, { instance: INSTANCE.replace("release-a", "release-b") }),
    ...[undefined, "", SHA.slice(1), SHA + "0", SHA.toUpperCase(), "g".repeat(40)].map((implementation) =>
      declared({}, { implementation }),
    ),
    declared({}, { implementation: "f".repeat(40) }),
  ];
}

// The operations.

/** What a stream records, and how long ago it did. */
type Fact = readonly [type: string, data: object, ago: number];
/** An operation with a case of its own. */
type Case = Readonly<{
  /** How many files it is of, and how many of them are in the bucket. */
  files?: number;
  there?: number;
  staged?: number;
  /** What it records once it is staged, or nothing if it is not. */
  then?: ((manifest: AttachmentManifest) => readonly Fact[]) | null;
  /** What the case records of its evidence, or nothing if there is no case. */
  evidence?: ((references: readonly string[]) => readonly Fact[]) | null;
  /** Whom its events are recorded for, if not its owner. */
  account?: string;
  /** Listed as due, whatever it records: a list may be behind, or wrong. */
  listed?: true;
  plan?: Plan;
}>;

const put = (index: number, ago: number, outcome: "completed" | "failed" | "unknown" = "completed"): Fact[] => {
  const facts: Fact[] = [
    ["put-admitted", { index, attempt: 1 }, ago],
    ["put-settled", { index, attempt: 1, outcome }, ago],
    ["stored", { index }, ago],
  ];
  return facts.slice(0, { completed: 3, failed: 2, unknown: 1 }[outcome]);
};
const complete = ({ items }: AttachmentManifest, ago = 10 * MINUTE) => items.flatMap(({ index }) => put(index, ago));
const asked = (ago = MINUTE): Fact => ["cleanup-required", { reason: "human-request" }, ago];
const claimed = ({ manifestFingerprint }: AttachmentManifest, attempt = 1, ago = 0): Fact => [
  "cleanup-claimed",
  {
    attempt,
    manifestFingerprint,
    bindingId: "cleanup-a",
    bindingRevision: 1,
    claimedAt: "2026-12-20T10:00:00.000Z",
  },
  ago,
];
const reference = (manifest: AttachmentManifest, ago: number): Fact => [
  "reference-claimed",
  {
    evidenceId: "sev_1",
    attachments: attachmentManifestReferences(manifest),
    submittedAt: "2026-12-20T10:00:00.000Z",
  },
  ago,
];
const submitted = (attachments: unknown, ago = 5 * MINUTE): Fact => [
  "support.support-request.evidence-submitted",
  { evidence: { evidenceId: "sev_1", attachments } },
  ago,
];
/** Files that somebody has asked to be deleted. */
const due = (own: Case = {}): Case => ({ then: (manifest) => [...complete(manifest), asked()], ...own });

const numbered = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, n) => prefix + String(n + 1).padStart(String(count).length, "0"));
const each = (labels: readonly string[], to: (n: number) => Case) =>
  Object.fromEntries(labels.map((label, n) => [label, to(n)]));

/** When a pass ran. */
type Span = Readonly<{ from: number; to: number }>;

/** The case that a stream is about, if it is about one. */
const caseOf = (stream: string) => /sup_\w+?(?=-sao_|$)/u.exec(stream)?.[0] ?? "";
/** Every event of a side, without what differs between two passes over the same facts: what the clock said, what was made up and which case was worked first. */
async function eventsOf(db: PgQueryable, spans: readonly Span[]) {
  const rows = await all<{
    event_id: string;
    stream_id: string;
    by: string;
    at: number;
    payload: Record<string, unknown>;
  }>(
    db,
    `SELECT event_id,stream_id,stream_version::int AS version,tenant_id,stream_context_name,stream_category,event_type,payload,metadata,
        performed_by_user_id AS by,for_account_id,trace_id,span_id,parent_span_id,trace_state,occurred_at=recorded_at AS one_time,
        (extract(epoch FROM recorded_at)*1000)::float8 AS at
        FROM event_store_events ORDER BY global_position`,
  );
  const during = (time: number) => Number.isInteger(time) && spans.some(({ from, to }) => from <= time && time <= to);
  const seen = ([key, value]: [string, unknown]) => {
    const text = String(value);
    const time = ["at", "claimedAt"].includes(key) && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(text);
    if (time && during(Date.parse(text))) return [key, "run"];
    const id = ["attemptId", "correlationId"].includes(key);
    return [
      key,
      id && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(text) ? "own" : value,
    ];
  };
  const made: string[] = rows.flatMap(({ payload }) =>
    [payload.attemptId, payload.correlationId].filter(Boolean).map(String),
  );
  expect(new Set(made).size).toBe(made.length);
  rows.sort((a, b) => (caseOf(a.stream_id) < caseOf(b.stream_id) ? -1 : +(caseOf(a.stream_id) > caseOf(b.stream_id))));
  return rows.map(({ event_id, at, payload, ...event }) =>
    event_id.startsWith("evt_seed_")
      ? { ...event, event_id, at, payload }
      : {
          ...event,
          event_id: /^evt_[0-9A-HJKMNP-TV-Z]{26}$/u.test(event_id) ? "own" : event_id,
          at: during(at) ? "run" : at,
          payload: Object.fromEntries(Object.entries(payload).map(seen)),
        },
  );
}

/** Everything else of a side that the job could have touched. */
async function restOf({ target }: Side) {
  const tables = await all<{ name: string }>(
    target,
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' ORDER BY 1",
  );
  const counts = tables.map(({ name }) => `SELECT '${name}' AS name,count(*)::int AS count FROM "${name}"`);
  return {
    counts: await all(target, counts.join(" UNION ALL ")),
    heads: await all(
      target,
      `SELECT s.stream_id,s.current_version::int AS version,s.updated_at=e.recorded_at AS moved_with_event FROM event_store_streams s
        LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version ORDER BY 1`,
    ),
    listed: await all(
      target,
      `SELECT to_jsonb(l)-'last_activity_at' AS row,l.last_activity_at=e.recorded_at AS active_with_event FROM ${LOCATORS} l
        LEFT JOIN event_store_events e ON e.stream_id=l.operation_stream_id AND e.stream_version=l.stream_version ORDER BY l.operation_stream_id`,
    ),
    places: await all(target, `SELECT sweep_name,after_at::text AS after_at,after_id FROM ${PLACES}`),
  };
}

type ProbeInput = Readonly<{ interval?: number; binding?: Declared; declared?: readonly Declared[] }>;
type Pass = Readonly<{ receipt: Promise<string>; kill: () => void }>;

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: readonly string[],
  storage: Readonly<{ endpoint: string; bucket: string }>,
  work: (start: (input?: ProbeInput) => Pass) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "support-evidence-cleanup-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const urls = contexts.map((context, i) => {
        const u = new URL(config.url);
        u.username = roles[i]!;
        u.password = passwords[i]!;
        u.hostname = "localhost";
        u.port = String(proxy.port);
        u.search = new URLSearchParams({
          sslmode: "verify-full",
          uselibpqcompat: "true",
          sslrootcert: fixtureCaPath(dir),
        }).toString();
        return [context, u.href];
      });
      let started = 0;
      const start = ({ interval = intervalMs, binding = declared(), declared: only }: ProbeInput = {}): Pass => {
        const proc = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "ignore"],
          // As long as the worker's native host lets a pass take.
          timeout: 75_000,
          windowsHide: true,
        });
        let result = "";
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => {
          result += chunk;
          if (result.length > 16_384) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        proc.stdin.end(
          JSON.stringify(
            only
              ? { declared: only }
              : {
                  urls: Object.fromEntries(urls),
                  marker: config.marker,
                  interval,
                  binding,
                  storage: { ...credentials, ...storage },
                  // As every host names itself: another worker, not the one before.
                  owner: "cleanup-native-" + ++started,
                },
          ),
        );
        const receipt = done.then((ended) => {
          if (!ended) throw new Error("support evidence cleanup runner exited without receipt");
          const receipt: unknown = JSON.parse(result);
          if (typeof receipt !== "string") throw new Error("invalid runner receipt");
          return receipt;
        });
        return { receipt, kill: () => proc.kill("SIGKILL") };
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await start().receipt).toBe("pass refused: Session");
      await copyFile(cert.caA, fixtureCaPath(dir));
      await work(start);
    } finally {
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const config = configuration();
it.skipIf(!config)(
  "deletes unreferenced support evidence natively as the incumbent does, and never a file that a case names, through refusals, races, replaced bindings, crashes and handback",
  async () => {
    if (!config) throw new Error("missing support evidence cleanup fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const storage = await startStorage(["evidence-native", "evidence-incumbent"]);
    try {
      const { native, inc, passwords } = await setup(pools.admin, config.marker, config.major);
      const sides = [native, inc];
      const change = async (sql: string, values: readonly unknown[] = []) => {
        for (const { target } of sides) await target.query(sql, values);
      };
      const contextOf = (account: string) =>
        ({
          tenantId: "tnt_evidence",
          audit: { performedByUserId: "usr_party", forAccountId: account },
        }) as EventStoreContext;

      let seeds = 0;
      /** Facts that are stored alike on whichever side, ids and times included. */
      const seed = (streamId: string, facts: readonly Fact[], account = "acc_buyer") => {
        const now = Date.now();
        const ids = facts.map(() => `evt_seed_${++seeds}`);
        const times = facts.map(([, , ago]) => new Date(now - ago).toISOString());
        const events = facts.map(([eventType, data], n) => ({
          eventId: ids[n] as EventId,
          eventType,
          payload: data as JsonObject,
        }));
        return async ({ store }: Side, db: PgQueryable) => {
          if (events.length === 0) return;
          await store.appendToStreamInTransaction(db, {
            streamId,
            expectedVersion: "any",
            context: contextOf(account),
            events,
          });
          await db.query(
            "UPDATE event_store_events e SET recorded_at=t.at,occurred_at=t.at FROM unnest($1::text[],$2::timestamptz[]) t(id,at) WHERE e.event_id=t.id",
            [ids, times],
          );
          await db.query("UPDATE event_store_streams SET updated_at=$2 WHERE stream_id=$1", [streamId, times.at(-1)]);
        };
      };
      type Seeded = ReturnType<typeof seed>;
      const stored = async (...facts: Seeded[]) => {
        for (const side of sides)
          await withPgTransaction(side.target, async (db) => {
            for (const add of facts) await add(side, db);
          });
      };

      /** The operation that an id in a receipt stands for. */
      const known = new Map([["binding", "binding"]]);
      let operations = 0;
      let waiting: Record<
        string,
        Readonly<{ streamId: string; operationId: string; manifest: AttachmentManifest }>
      > = {};
      /** Kept throughout: the receipts of a binding outlast what a pass worked. */
      const spans: Span[] = [];
      const caseStream = (label: string) => "support.support-request-sup_" + label;
      const operationFacts = (facts: readonly Fact[]) =>
        facts.map(([type, data, ago]): Fact => ["support.attachment-operation." + type, data, ago]);
      const filesOf = (side: Side) => storage.bucket(side).files;

      /** Lists what is due, as the locator's projection does. */
      const project = async (labels = Object.keys(waiting)) => {
        for (const { target, store } of sides) {
          const handlers = buildSupportEvidenceCleanupLocatorHandlers(target, store);
          for (const label of labels) {
            const last = (await readCompleteStream(store, { streamId: waiting[label]!.streamId })).at(-1)!;
            await handlers[last.eventType]!(toTransportEvent(last));
          }
        }
      };
      let listings = 0;
      /** Lists an operation as due, whatever it records, and after those that were listed so before it. */
      const list = async (label: string) => {
        const { streamId, operationId } = waiting[label]!;
        await change(
          `INSERT INTO ${LOCATORS} (operation_stream_id,support_request_id,operation_id,state,stream_version,last_activity_at,eligible_at)
            VALUES ($1,$2,$3,'open',1,$4,$4) ON CONFLICT (operation_stream_id) DO UPDATE SET state='open',eligible_at=EXCLUDED.eligible_at`,
          [streamId, "sup_" + label, operationId, new Date(Date.now() - DAY + ++listings).toISOString()],
        );
      };
      /** What there is to be looked at, in place of what was. */
      const wait = async (cases: Record<string, Case>) => {
        for (const table of [LOCATORS, PLACES]) await change("DELETE FROM " + table);
        await change("DELETE FROM event_store_streams WHERE stream_id<>$1", [RECEIPTS_STREAM]);
        storage.clear();
        waiting = {};
        for (const [label, given] of Object.entries(cases)) {
          const {
            files = 2,
            there = files,
            staged = 2 * DAY,
            then = () => [],
            evidence = () => [],
            account,
            plan,
          } = given;
          const operationId = "sao_01ARZ3NDEKTSV4RRFF" + String(++operations).padStart(8, "0");
          known.set(operationId, label);
          const owner = {
            tenantId: "tnt_evidence",
            accountId: "acc_buyer",
            supportRequestId: "sup_" + label,
            operationId,
          };
          const bytes = Array.from({ length: files }, (_, n) => Buffer.from(label + n));
          const manifest = createAttachmentManifest({
            owner,
            profile: "support-evidence-raster/v1",
            encoderFingerprint: {
              profile: "support-evidence-raster/v1",
              sharp: "0.34.1",
              libvips: "8.16.1",
              platform: "linux",
              arch: "x64",
              libc: "glibc",
            },
            images: bytes.map((of, n) => ({
              canonicalSha256: hash(of).digest("hex"),
              contentType: TYPES[n % TYPES.length]!,
              byteSize: of.length,
            })),
          });
          const streamId = attachmentOperationStreamId(owner);
          waiting[label] = { streamId, operationId, manifest };
          const opened = decideSupportRequest(initialSupportRequestState, {
            type: "OpenSupportRequest",
            supportRequestId: owner.supportRequestId as never,
            orderId: "ord_1" as never,
            buyerAccountId: "acc_buyer" as never,
            sellerAccountId: "acc_seller" as never,
            openedByAccountId: "acc_buyer" as never,
            openedByRole: "buyer",
            flowType: "product-damaged",
            orderTotalAmount: "10.00",
            openedAt: "2026-12-01T10:00:00.000Z",
          }).map(({ type, data }): Fact => [type, data, 3 * DAY]);
          await stored(
            seed(caseStream(label), evidence ? [...opened, ...evidence(attachmentManifestReferences(manifest))] : []),
            seed(streamId, then ? operationFacts([["staged", manifest, staged], ...then(manifest)]) : [], account),
          );
          for (const side of sides) {
            const bucket = storage.bucket(side);
            for (const { index, attachmentId, canonicalSha256, contentType } of manifest.items.slice(0, there))
              bucket.files.set(
                attachmentStorageKey(owner.supportRequestId, attachmentId, canonicalSha256, contentType),
                {
                  type: contentType,
                  bytes: bytes[index]!,
                },
              );
            bucket.plans.set(owner.supportRequestId, {
              delete: [...(plan?.delete ?? [])],
              read: [...(plan?.read ?? [])],
            });
          }
        }
        const labels = Object.keys(cases);
        await project(labels.filter((label) => !cases[label]!.listed));
        for (const label of labels) if (cases[label]!.listed) await list(label);
      };

      const receipts: string[] = [];
      const note = (tag: string, ...receipt: string[]) => {
        receipts.push(tag + "=" + receipt.join(" | "));
        console.info(receipts.at(-1));
      };
      /** A native receipt with the names of the operations that failed. */
      const named = (receipt: string) => {
        const [pass, ...failed] = receipt.split(/ (?=\w+:)/u);
        const codes = new Map<string, string[]>();
        for (const [id, code] of failed.map((one) => one.split(":") as [string, string]))
          codes.set(code, [...(codes.get(code) ?? []), known.get(id) ?? "unknown"]);
        return [pass, ...[...codes].sort().map(([code, labels]) => `${code}: ${labels.join(" ")}`)].join(" | ");
      };
      /** What has become of the operations, and how many have. */
      const fates = async ({ target }: Side) => {
        const rows = await all<{ fate: string; count: number }>(
          target,
          `SELECT fate,count(*)::int AS count FROM (
              SELECT DISTINCT ON (stream_id) replace(event_type,'support.attachment-operation.','') AS fate FROM event_store_events
                WHERE stream_id LIKE 'support.attachment-operation-%' ORDER BY stream_id,stream_version DESC) last
            GROUP BY 1 ORDER BY 1`,
        );
        return rows.map(({ fate, count }) => `${count} ${fate}`).join(", ");
      };
      /** The files that are left, and how many deletions and reads the bucket was asked for since the last look. */
      const left = (...of: readonly Side[]) => {
        const said = of.map((side) => {
          const { files, asked } = storage.bucket(side);
          const requests = asked.splice(0);
          const count = (kind: string) => requests.filter((one) => one === kind).length;
          return `${files.size} left after ${count("delete")}+${count("read")}`;
        });
        return [...new Set(said)].join(" and ");
      };

      const timed = async <T>(pass: () => Promise<T>) => {
        const from = Date.now();
        try {
          return await pass();
        } finally {
          spans.push({ from, to: Date.now() });
        }
      };
      const leased = async <T>({ control }: Side, owner: string, work: () => Promise<T>) => {
        const result = await tryRunWithRenewedLease(
          createPostgresWorkerLeasePort(control),
          { leaseName: "job:" + job, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
          work,
        );
        if (!result.acquired) throw new Error("fixture could not acquire the lease");
        return result.result;
      };
      const parity = async (tag: string) => {
        const ours = await eventsOf(native.target, spans);
        expect(ours, tag).toEqual(await eventsOf(inc.target, spans));
        expect(await restOf(native), tag).toEqual(await restOf(inc));
        expect([...filesOf(native).keys()].sort(), tag).toEqual([...filesOf(inc).keys()].sort());
      };
      const scheduled = async () => {
        for (const { control } of sides) await control.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
      };

      /** The binding that both act under. */
      let current = declared();
      /** The incumbent's own job over a side, as its worker mounts it, and all that it counts. */
      const ts = async (side = inc, binding = current, { lease = true } = {}) => {
        const logger = { info: () => {}, warn: () => {}, error: () => {} };
        const ports = createSupportEvidenceCleanupHostPort(
          {
            deploymentEnvironment: "test",
            supportEvidenceCleanupBinding: parsed(binding),
            supportEvidenceStorage: {
              kind: "s3",
              bucket: side.bucket,
              region: credentials.region,
              publicBaseUrl: storage.endpoint,
              endpoint: storage.endpoint,
              accessKeyId: credentials.keyId,
              secretAccessKey: credentials.secret,
              forcePathStyle: true,
            },
          },
          logger,
        );
        const services = platformOperations.createServices(createProjectionAwarePool(side.target), ports);
        const cleanup = services.supportRequests.attachmentCleanup;
        const results: SupportEvidenceCleanupRunResult[] = [];
        const attachmentCleanup =
          cleanup.kind === "available"
            ? {
                ...cleanup,
                run: async () => {
                  const result = await cleanup.run();
                  results.push(result);
                  return result;
                },
              }
            : cleanup;
        const runners = platformOperations.workerJobFactories.createPlatformOperationsSupportEvidenceCleanupRunners({
          services: {
            "platform-operations": { ...services, supportRequests: { ...services.supportRequests, attachmentCleanup } },
          },
          config: { supportEvidenceCleanupIntervalMs: intervalMs },
          controlPlane: createPostgresPlatformControlPlane(side.control),
          logger,
        });
        if (runners.length === 0) return "not mounted";
        expect(runners.map(({ name, kind, leaseName }) => ({ name, kind, leaseName }))).toEqual([
          { name: job, kind: "job", leaseName: undefined },
        ]);
        const run = () => runners[0]!.runOnce({} as never);
        /** With all that it counts, and the names of the operations it had an error at. */
        const said = (ended: string) => {
          const counted = results.flatMap(({ erroredOperationIds, ...counts }) => [
            ...Object.entries(counts).filter(([, value]) => value),
            ...erroredOperationIds.map((id) => ["at", known.get(id) ?? "unknown"]),
          ]);
          return [ended, ...counted.map((pair) => pair.join(" "))].join(", ");
        };
        try {
          const { processed } = await timed(() => (lease ? leased(side, "cleanup-incumbent", run) : run()));
          return said("processed " + processed);
        } catch {
          return said("failed");
        }
      };

      await withProbe(config, passwords, { endpoint: storage.endpoint, bucket: native.bucket }, async (start) => {
        const probe = (input: ProbeInput = {}) => timed(() => start({ binding: current, ...input }).receipt);
        /** The native job and the incumbent's over the same facts and files. */
        const both = async (tag: string, binding = current) => {
          await scheduled();
          const ran = named(await probe({ binding }));
          const processed = await ts(inc, binding);
          note(tag, ran, processed, await fates(native), left(native, inc));
          await parity(tag);
        };
        /** One of them by itself. */
        const alone = async (tag: string, pass: () => Promise<string>, side = native) => {
          await scheduled();
          note(tag, named(await pass()), await fates(side), left(side));
        };

        // Who may delete anything at all.
        const written = declarations();
        const digests = written.map((of) => {
          const binding = parsed(of);
          return binding.kind === "denied" ? binding.diagnostic : binding.configDigest;
        });
        expect((await start({ declared: written }).receipt).split(" ")).toEqual(digests);
        const accepted = digests.filter((digest) => digest.startsWith("sha256:")).length;
        note("a-declared", `${accepted} of ${digests.length}`);
        await wait({ a_waits: due() });
        const inactive = declared({ active: false });
        note("a-denied", await probe({ binding: inactive }), await ts(inc, inactive), left(native, inc));

        // One worker runs the job at a time, at most once in its interval.
        note("a-contended", await leased(native, "another-worker", () => probe()), left(native));
        await wait({});
        await both("a-none");
        note("a-again", await probe(), await ts());
        note("a-shorter", await probe({ interval: 60_000 }));
        console.info("a: bindings and schedule");

        // What nobody names goes, however far it got.
        await wait({
          b_staged: { staged: DAY + MINUTE, there: 0 },
          b_partly: { then: () => put(0, DAY + MINUTE) },
          b_stored: { then: (manifest) => complete(manifest, DAY + MINUTE) },
          b_released: {
            then: (manifest) => [
              ...complete(manifest, DAY + 3 * MINUTE),
              reference(manifest, DAY + 2 * MINUTE),
              ["reference-claim-released", { evidenceId: "sev_1" }, DAY + MINUTE],
            ],
          },
          b_asked: due(),
          b_never_put: { then: () => [asked(0)], there: 0 },
          b_put_failed: {
            then: () => [...put(0, 10 * MINUTE, "failed"), ["cleanup-required", { reason: "put-failed" }, 9 * MINUTE]],
          },
          b_settled_late: {
            then: () => [
              ...put(0, 10 * MINUTE, "unknown"),
              asked(9 * MINUTE),
              ["put-settled", { index: 0, attempt: 1, outcome: "completed" }, 8 * MINUTE],
            ],
          },
          b_grace_over: { then: (manifest) => [...complete(manifest, GRACE + 1000), asked(0)] },
          b_cut_short: due({ then: (manifest) => [...complete(manifest), asked(), claimed(manifest)] }),
          b_tried: due({
            then: (manifest) => [
              ...complete(manifest),
              asked(),
              claimed(manifest),
              ["cleanup-failed", { attempt: 1, reason: "delete-failed" }, 0],
            ],
          }),
          b_five: due({ files: 5 }),
          b_no_case: due({ evidence: null }),
          b_other_evidence: due({
            evidence: ([first]) => [
              submitted([]),
              submitted([first!.replace(/:\w+$/u, ":gif"), first!.slice(1), first!.toUpperCase()]),
              ["support.support-request.test-barrier", { evidence: { attachments: [first] } }, 0],
            ],
          }),
        });
        for (const side of sides)
          filesOf(side).set("support-evidence/sup_b_asked/sea_other/0.jpg", {
            type: "image/jpeg",
            bytes: Buffer.from("0"),
          });
        await both("b-deleted");
        // The list is behind now, and nothing is deleted twice.
        await both("b-again");
        console.info("b: what goes");

        // What stays, although the list says that it is due.
        const listed = (own: Case): Case => ({ ...own, listed: true });
        const long = (length: number, references: readonly string[]): Fact[] => [
          ...Array.from({ length: length - 2 }, (): Fact => ["support.support-request.test-barrier", {}, 2 * DAY]),
          submitted(references),
        ];
        await wait({
          c_referenced: listed({
            then: (manifest) => [
              ...complete(manifest, 2 * DAY),
              reference(manifest, 2 * DAY),
              ["referenced", { evidenceId: "sev_1" }, 2 * DAY],
            ],
            evidence: (references) => [submitted(references, 2 * DAY)],
          }),
          c_being_referenced: listed({
            then: (manifest) => [...complete(manifest, 2 * DAY), reference(manifest, 2 * DAY)],
          }),
          c_on_its_way: listed({ then: () => put(0, 2 * DAY, "unknown") }),
          c_on_its_way_asked: listed({ then: () => [...put(0, 2 * DAY, "unknown"), asked(DAY)] }),
          c_yesterday: listed({ then: (manifest) => complete(manifest, DAY - 2 * MINUTE) }),
          c_just_staged: listed({ staged: MINUTE }),
          c_just_put: listed({ then: (manifest) => [...complete(manifest, GRACE - 2 * MINUTE), asked(0)] }),
          c_gone: listed({
            then: (manifest) => [
              ...complete(manifest),
              asked(),
              claimed(manifest),
              ["deleted-unreferenced", { attempt: 1 }, 0],
            ],
          }),
          c_named: due({ evidence: (references) => [submitted(references)] }),
          c_named_one: due({ evidence: ([, second]) => [submitted(["other", second]), submitted([])] }),
          c_named_500th: due({ evidence: (references) => long(500, references) }),
          c_named_501st: due({ evidence: (references) => long(501, references) }),
          c_abandoned_but_named: {
            then: (manifest) => complete(manifest, DAY + MINUTE),
            evidence: (references) => [submitted(references)],
          },
          c_case_unread: due({
            evidence: () => [["support.support-request.evidence-submitted", { evidence: "photo" }, 0]],
          }),
          c_list_unread: due({ evidence: () => [submitted([]), submitted([1])] }),
          c_named_and_unread: due({ evidence: (references) => [submitted(references), submitted(null)] }),
          c_unread: listed({ then: () => [["moved", {}, DAY]] }),
          c_claimed_wrongly: listed({ then: (manifest) => [...complete(manifest), asked(), claimed(manifest, 2)] }),
          c_unrecorded: listed({ then: null }),
          c_of_another: listed({ then: (manifest) => complete(manifest, 2 * DAY), account: "acc_seller" }),
        });
        await both("c-kept");
        // Asking again changes nothing.
        await both("c-again");
        console.info("c: what stays");

        // Whatever the bucket says, a file is gone only once it says that there is no such file.
        const slow = refusal(503, "SlowDown");
        const broken = refusal(500, "InternalError");
        await wait({
          d_denied: due({ plan: { delete: [refusal(403, "AccessDenied")] } }),
          d_no_bucket: due({ plan: { delete: [refusal(404, "NoSuchBucket")] } }),
          d_slow: due({ plan: { delete: [slow] } }),
          d_slow_once: due({ plan: { delete: [slow, "done"] } }),
          d_broken: due({ plan: { delete: [broken] } }),
          d_broken_twice: due({ plan: { delete: [broken, broken, "done"] } }),
          d_hung_up: due({ plan: { delete: ["hung up"] } }),
          d_hung_up_once: due({ plan: { delete: ["hung up", "done"] } }),
          d_file_denied: due({
            plan: { delete: [([first, ...others]) => kept(first!, "AccessDenied") + others.map(gone).join("")] },
          }),
          d_file_slow: due({ plan: { delete: [([first, second]) => gone(first!) + kept(second!, "SlowDown")] } }),
          d_file_broken: due({ plan: { delete: [(keys) => keys.map((key) => kept(key, "InternalError")).join("")] } }),
          d_file_unknown: due({
            plan: { delete: [(keys) => keys.map((key) => kept(key, "NoSuchKey")).join("")] },
            there: 0,
          }),
          d_file_forgotten: due({ plan: { delete: [([first]) => gone(first!)] } }),
          d_file_twice: due({
            plan: { delete: [(keys) => keys.map(gone).join("") + kept(keys[0]!, "AccessDenied")] },
          }),
          d_file_other: due({ plan: { delete: [([first, second]) => gone(first!) + gone(second! + "x")] } }),
          d_garbage: due({ plan: { delete: [{ status: 200, body: "nonsense" }] } }),
          d_empty: due({ plan: { delete: [{ status: 200, body: "" }] } }),
          d_error_taken: due({ plan: { delete: [{ ...broken, status: 200 }] } }),
          d_pretended: due({ plan: { delete: ["pretended"] } }),
          d_read_denied: due({ plan: { read: [refusal(403, "AccessDenied")] } }),
          d_read_no_bucket: due({ plan: { read: [refusal(404, "NoSuchBucket")] } }),
          d_read_broken: due({ plan: { read: [broken] } }),
          d_read_slow_once: due({ plan: { read: [slow, "done"] } }),
          d_read_hung_up: due({ plan: { read: ["hung up"] } }),
        });
        await both("d-answers");
        for (const side of sides) storage.bucket(side).plans.clear();
        await both("d-answers-mended");
        console.info("d: what the bucket says");

        const blocked = () =>
          vi.waitFor(
            async () => {
              const sql = "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'";
              expect(await all(pools.admin, sql)).not.toEqual([]);
            },
            { timeout: 10_000, interval: 10 },
          );
        /** Does `work` while a transaction adds facts, which it commits once the work waits for it. */
        const overtaken = async (side: Side, facts: readonly Seeded[], work: () => Promise<string>) => {
          const client = await side.target.connect();
          try {
            await client.query("BEGIN");
            for (const add of facts) await add(side, client);
            const pass = work();
            await blocked();
            await client.query("COMMIT");
            return await pass;
          } catch (error) {
            await client.query("ROLLBACK");
            throw error;
          } finally {
            client.release();
          }
        };
        const raced = async (tag: string, ...facts: Seeded[]) => {
          await scheduled();
          const ran = named(await overtaken(native, facts, () => probe()));
          const processed = await overtaken(inc, facts, () => ts());
          note(tag, ran, processed, await fates(native), left(native, inc));
          await parity(tag);
        };
        // A buyer submits files that have been abandoned while the job is about to say so.
        await wait({ e_submitted: { then: (manifest) => complete(manifest, DAY + MINUTE) } });
        const { streamId: submittedTo, manifest: submittedFiles } = waiting.e_submitted!;
        const [toOperation, toCase] = [
          seed(submittedTo, operationFacts([reference(submittedFiles, 0)])),
          seed(caseStream("e_submitted"), [submitted(attachmentManifestReferences(submittedFiles))]),
        ];
        await raced("e-submitted", toOperation, toCase);
        await both("e-submitted-after");
        // The case comes to name them after it was read, or while it is.
        await wait({ e_named: due() });
        const references = attachmentManifestReferences(waiting.e_named!.manifest);
        await raced("e-named", seed(caseStream("e_named"), [submitted(references)]));
        await both("e-named-after");
        // Another worker claims them first.
        await wait({ e_claimed: due() });
        const { streamId: claimedBy, manifest: claimedFiles } = waiting.e_claimed!;
        await raced("e-claimed", seed(claimedBy, operationFacts([claimed(claimedFiles)])));
        await both("e-claimed-after");
        // Whatever else the case records: the native job has read it before it claims.
        await wait({ e_unrelated: due() });
        const unrelated = [seed(caseStream("e_unrelated"), [["support.support-request.test-barrier", {}, 0]])];
        await alone("e-unrelated", () => overtaken(native, unrelated, () => probe()));
        await alone("e-unrelated-incumbent", () => overtaken(inc, unrelated, () => ts()), inc);
        // An operator replaces the binding.
        const receipt = (revision: number): Fact => {
          const { bindingId, configDigest, implementationSha } = parsed(declared({ revision })) as Record<
            string,
            unknown
          >;
          return [
            "support.evidence-cleanup-binding.recorded",
            { bindingId, revision, configDigest, implementationSha },
            0,
          ];
        };
        await wait({ e_replaced: due() });
        await raced("e-replaced", seed(RECEIPTS_STREAM, [receipt(2)]));
        await both("e-replaced-after");
        current = declared({ revision: 2 });
        await both("e-replaced-by");
        await wait({ e_replaced_first: due(), e_replaced_second: due() });
        const third = [seed(RECEIPTS_STREAM, [receipt(3)])];
        await alone("e-replaced-midway", () => overtaken(native, third, () => probe()));
        await alone("e-replaced-midway-incumbent", () => overtaken(inc, third, () => ts()), inc);
        console.info("e: races");

        await wait({ f_waits: due() });
        await both("f-older", declared());
        await both("f-same-revision", declared({ revision: 3, bindingId: "cleanup-b" }));
        await stored(
          seed(RECEIPTS_STREAM, [["support.evidence-cleanup-binding.recorded", { bindingId: "cleanup-a" }, 0]]),
        );
        current = declared({ revision: 4 });
        await both("f-unread");
        await change("DELETE FROM event_store_events WHERE stream_id=$1 AND stream_version=4", [RECEIPTS_STREAM]);
        await change(
          "UPDATE event_store_streams s SET current_version=3,updated_at=e.recorded_at FROM event_store_events e WHERE s.stream_id=$1 AND e.stream_id=s.stream_id AND e.stream_version=3",
          [RECEIPTS_STREAM],
        );
        await both("f-newer");
        console.info("f: bindings");

        /** Has the database refuse some events while `work` is done. */
        const refusing = async (events: string, work: () => Promise<void>) => {
          await change(
            "CREATE FUNCTION refuse_event() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture refusal'; END $$",
          );
          await change(
            `CREATE TRIGGER refuse_event BEFORE INSERT ON event_store_events FOR EACH ROW WHEN (${events}) EXECUTE FUNCTION refuse_event()`,
          );
          try {
            await work();
          } finally {
            await change("DROP TRIGGER refuse_event ON event_store_events");
            await change("DROP FUNCTION refuse_event()");
          }
        };
        const type = (kind: string) => `NEW.event_type='support.${kind}'`;
        await wait({ g_first: due(), g_second: due() });
        await refusing(type("evidence-access-attempt-recorded"), () => both("g-audit"));
        await wait({ g_abandoned: { then: (manifest) => complete(manifest, DAY + MINUTE) } });
        await refusing(type("attachment-operation.cleanup-required"), () => both("g-abandoned"));
        await wait({ g_claim: due() });
        await refusing(type("attachment-operation.cleanup-claimed"), () => both("g-claim"));
        // One operation's trouble is its own.
        await wait({ g_refused: due(), g_next: due() });
        await refusing(`NEW.stream_id='${waiting.g_refused!.streamId}'`, () => alone("g-refused", () => probe()));
        // The files are gone, and that they are cannot be recorded: the next pass finds out.
        const outcome = type("attachment-operation.deleted-unreferenced");
        await wait({ g_outcome: due() });
        await refusing(outcome, () => both("g-outcome"));
        await both("g-outcome-after");
        // Nothing more is begun in such a pass.
        await wait({ g_outcome: due(), g_not_begun: due() });
        await refusing(outcome, () => alone("g-outcome-first", () => probe()));
        await alone("g-outcome-rest", () => probe());
        // Then the list is at its end, and the first one comes up again.
        await alone("g-outcome-last", () => probe());
        // What is missing from a history may be what names the files.
        const gap = "DELETE FROM event_store_events WHERE stream_id=$1 AND stream_version=2";
        await wait({ g_gap: due() });
        await change(gap, [waiting.g_gap!.streamId]);
        await both("g-gap");
        await wait({ g_case_gap: due({ evidence: (references) => [submitted(references), submitted([])] }) });
        await change(gap, [caseStream("g_case_gap")]);
        await both("g-case-gap");
        console.info("g: a database that refuses");

        /** Does `work` once the bucket has a request that it keeps waiting. */
        const meanwhile = async <T>(pass: Promise<T>, work: (answer: () => void) => unknown) => {
          await vi.waitFor(() => expect(storage.held).toHaveLength(1), { timeout: 15_000, interval: 10 });
          await work(storage.held.splice(0)[0]!);
          return pass;
        };
        const heldOnce = { plan: { delete: ["held", "done"] } } as const;
        // Killed after the bucket has the request: the next worker claims them again, and finds them gone.
        await wait({ h_killed: due(heldOnce) });
        await scheduled();
        const pass = start({ binding: current });
        const killed = pass.receipt.catch(() => "killed");
        await timed(() =>
          meanwhile(killed, async (answer) => {
            pass.kill();
            await killed;
            answer();
          }),
        );
        note("h-killed", await killed, await fates(native), left(native));
        await native.control.query("DELETE FROM platform_control_leases");
        await alone("h-killed-incumbent-after", () => ts(native));
        // Without its lease: what is claimed is seen through and recorded, and nothing else is begun.
        await wait({ h_stolen: due(heldOnce), h_not_begun: due() });
        await alone("h-stolen", () =>
          meanwhile(probe(), async (answer) => {
            await native.control.query(
              "UPDATE platform_control_leases SET owner_id='thief',fencing_token=fencing_token+1,expires_at=now()+interval '1 hour'",
            );
            await new Promise((resolve) => setTimeout(resolve, 2_500));
            answer();
          }),
        );
        await native.control.query("DELETE FROM platform_control_leases");
        // Taken over by another worker, which records what became of them.
        await wait({ h_taken_over: due(heldOnce) });
        await alone("h-taken-over", () =>
          meanwhile(probe(), async (answer) => {
            await scheduled();
            note("h-incumbent-beside", await ts(native, current, { lease: false }), await fates(native));
            answer();
          }),
        );
        const outcomes = "SELECT 1 AS one FROM event_store_events WHERE event_type LIKE '%.deleted-unreferenced'";
        expect(await all(native.target, outcomes)).toHaveLength(1);
        // From the claim on, no case can come to name the files. Others it can.
        await wait({ h_too_late: due(heldOnce), h_in_time: { then: (manifest) => complete(manifest) } });
        const submit = (label: string) => {
          const { operationId, manifest } = waiting[label]!;
          const services = platformOperations.createServices(createProjectionAwarePool(native.target), {});
          return services.supportRequests.commandHandler({
            streamId: caseStream(label),
            context: contextOf("acc_buyer"),
            command: {
              type: "SubmitSupportEvidence",
              evidenceId: "sev_1",
              submittedByAccountId: "acc_buyer",
              submittedByRole: "buyer",
              evidenceType: "photo",
              summary: "Evidence",
              submittedAt: new Date().toISOString(),
              attachments: attachmentManifestReferences(manifest),
              attachmentOperationId: operationId,
            },
          } as never);
        };
        await alone("h-too-late", () =>
          meanwhile(probe(), async (answer) => {
            await expect(submit("h_too_late")).rejects.toThrow("attachment_reference_unknown");
            await submit("h_in_time");
            answer();
          }),
        );
        await list("h_in_time");
        await alone("h-in-time", () => probe());
        console.info("h: crash, lost lease and lost claim");

        // Fifty at a time, those that have been due the longest first.
        await wait(
          each(numbered("i_", 51), (n) =>
            due({ files: 1, then: (manifest) => [...complete(manifest, (10 + ((n * 7) % 51)) * MINUTE), asked()] }),
          ),
        );
        await both("i-fifty");
        await project();
        await both("i-rest");
        // So many that stay do not keep the one behind them from its turn, and then come up again.
        await wait({
          ...each(numbered("i_kept_", 50), () => due({ evidence: (references) => [submitted(references)] })),
          i_behind: { then: (manifest) => [...complete(manifest, 9 * MINUTE), asked()] },
        });
        await both("i-kept");
        await both("i-behind");
        await both("i-front");
        console.info("i: batches");

        // Either ends what the other began, and one of them runs in each interval.
        const failing = { plan: { delete: [broken] } } as const;
        await wait({ j_native_began: due(failing) });
        await alone("j-native-began", () => probe());
        storage.bucket(native).plans.clear();
        note("j-incumbent-waits", await ts(native));
        await alone("j-incumbent-ended", () => ts(native));
        await wait({ j_incumbent_began: due(failing) });
        await alone("j-incumbent-began", () => ts(native));
        storage.bucket(native).plans.clear();
        note("j-native-waits", await probe());
        await alone("j-native-ended", () => probe());
        console.info("j: handover and handback");

        // A bucket that never answers costs an operation ten seconds, and none is begun after a quarter of a minute.
        await wait(each(numbered("k_", 4), () => due({ plan: { delete: ["silent"] } })));
        await alone("k-silent", () => probe());
        // Those that were not reached come first the next time.
        await project();
        await alone("k-silent-again", () => probe());
        console.info("k: a silent bucket");

        expect(storage.unsigned()).toBe(0);
        expect(
          await all(
            native.control,
            "SELECT runner_name,interval_ms,last_completed_at>=last_started_at AS completed FROM platform_scheduled_runners",
          ),
        ).toEqual([{ runner_name: job, interval_ms: intervalMs, completed: true }]);
        expect(await all(native.control, "SELECT lease_name FROM platform_control_leases")).toEqual([]);
      });
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await storage.close();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

// What the native job read as listed, settled and deleted, and where it failed and why; what the incumbent
// counted; what each operation last records; and the files left after so many deletions and reads.
const RECEIPTS: string[] = [
  "a-declared=29 of 106",
  "a-denied=pass refused: Session | not mounted | 2 left after 0+0",
  "a-contended=contended | 2 left after 0+0",
  "a-none=ran 0 0 0 | processed 0 |  | 0 left after 0+0",
  "a-again=not due | processed 0",
  "a-shorter=not due",
  "b-deleted=ran 14 14 14 | processed 18, examined 14, abandoned 4, claimed 14, deleted 14 | 14 deleted-unreferenced | 1 left after 14+31",
  "b-again=ran 14 14 0 | processed 0, examined 14, invalid 14 | 14 deleted-unreferenced | 1 left after 0+0",
  "c-kept=ran 20 13 0 | case-unreadable: c_case_unread c_list_unread c_named_and_unread | operation-unreadable: c_unread c_claimed_wrongly c_unrecorded c_of_another | processed 1, examined 20, abandoned 1, retainedUnsettled 2, withinGrace 3, referenced 7, invalid 8 | 1 cleanup-claimed, 10 cleanup-required, 1 deleted-unreferenced, 1 moved, 1 put-admitted, 1 reference-claimed, 1 referenced, 1 staged, 2 stored | 40 left after 0+0",
  "c-again=ran 20 13 0 | case-unreadable: c_case_unread c_list_unread c_named_and_unread | operation-unreadable: c_unread c_claimed_wrongly c_unrecorded c_of_another | processed 0, examined 20, retainedUnsettled 2, withinGrace 3, referenced 7, invalid 8 | 1 cleanup-claimed, 10 cleanup-required, 1 deleted-unreferenced, 1 moved, 1 put-admitted, 1 reference-claimed, 1 referenced, 1 staged, 2 stored | 40 left after 0+0",
  "d-answers=ran 24 5 5 | confirm-access-denied: d_read_denied | confirm-provider-error: d_read_no_bucket d_read_broken | confirm-still-there: d_pretended | confirm-transport-failed: d_read_hung_up | delete-access-denied: d_denied d_file_denied | delete-invalid-response: d_file_forgotten d_file_twice d_file_other d_garbage d_empty | delete-provider-error: d_no_bucket d_broken d_file_broken d_error_taken | delete-throttled: d_slow d_file_slow | delete-transport-failed: d_hung_up | processed 24, examined 24, claimed 24, deleted 5, failed 19 | 19 cleanup-failed, 5 deleted-unreferenced | 24 left after 36+20 and 24 left after 36+29",
  "d-answers-mended=ran 24 24 19 | processed 19, examined 24, claimed 19, deleted 19, invalid 5 | 24 deleted-unreferenced | 0 left after 19+38",
  "e-submitted=ran 1 0 0 | processed 0, examined 1, conflicts 1 | 1 reference-claimed | 2 left after 0+0",
  "e-submitted-after=ran 1 1 0 | processed 0, examined 1, referenced 1 | 1 reference-claimed | 2 left after 0+0",
  "e-named=ran 1 1 0 | processed 0, examined 1, conflicts 1 | 1 cleanup-required | 2 left after 0+0",
  "e-named-after=ran 1 1 0 | processed 0, examined 1, referenced 1 | 1 cleanup-required | 2 left after 0+0",
  "e-claimed=ran 1 0 0 | processed 0, examined 1, conflicts 1 | 1 cleanup-claimed | 2 left after 0+0",
  "e-claimed-after=ran 1 1 1 | processed 1, examined 1, claimed 1, deleted 1 | 1 deleted-unreferenced | 0 left after 1+2",
  "e-unrelated=ran 1 1 1 | 1 deleted-unreferenced | 0 left after 1+2",
  "e-unrelated-incumbent=processed 0, examined 1, conflicts 1 | 1 cleanup-required | 2 left after 0+0",
  "e-replaced=ran 1 0 0 | binding-receipt-stale: binding | processed 0, examined 1, conflicts 1 | 1 cleanup-required | 2 left after 0+0",
  "e-replaced-after=ran 1 0 0 | binding-receipt-stale: binding | processed 0, denied binding_receipt_stale | 1 cleanup-required | 2 left after 0+0",
  "e-replaced-by=ran 1 1 1 | processed 1, examined 1, claimed 1, deleted 1 | 1 deleted-unreferenced | 0 left after 1+2",
  "e-replaced-midway=ran 2 0 0 | binding-receipt-stale: binding | 2 cleanup-required | 4 left after 0+0",
  "e-replaced-midway-incumbent=processed 0, examined 2, conflicts 2 | 2 cleanup-required | 4 left after 0+0",
  "f-older=ran 1 0 0 | binding-receipt-stale: binding | processed 0, denied binding_receipt_stale | 1 cleanup-required | 2 left after 0+0",
  "f-same-revision=ran 1 0 0 | binding-unavailable: binding | processed 0, denied binding_unavailable | 1 cleanup-required | 2 left after 0+0",
  "f-unread=ran 1 0 0 | binding-unavailable: binding | processed 0, denied binding_unavailable | 1 cleanup-required | 2 left after 0+0",
  "f-newer=ran 1 1 1 | processed 1, examined 1, claimed 1, deleted 1 | 1 deleted-unreferenced | 0 left after 1+2",
  "g-audit=ran 2 0 0 | audit-unavailable: g_first g_second | processed 0, examined 2, auditUnavailable 2 | 2 cleanup-required | 4 left after 0+0",
  "g-abandoned=ran 1 0 0 | record-refused: g_abandoned | failed, examined 1, errored 1, at g_abandoned | 1 stored | 2 left after 0+0",
  "g-claim=ran 1 0 0 | record-refused: g_claim | failed, examined 1, errored 1, at g_claim | 1 cleanup-required | 2 left after 0+0",
  "g-refused=ran 2 1 1 | record-refused: g_refused | 1 cleanup-required, 1 deleted-unreferenced | 2 left after 1+2",
  "g-outcome=ran 1 0 0 | not-recorded: g_outcome | failed, examined 1, errored 1, at g_outcome | 1 cleanup-claimed | 0 left after 1+2",
  "g-outcome-after=ran 1 1 1 | processed 1, examined 1, claimed 1, deleted 1 | 1 deleted-unreferenced | 0 left after 1+2",
  "g-outcome-first=ran 2 0 0 | not-recorded: g_outcome | 1 cleanup-claimed, 1 cleanup-required | 2 left after 1+2",
  "g-outcome-rest=ran 1 1 1 | 1 cleanup-claimed, 1 deleted-unreferenced | 0 left after 1+2",
  "g-outcome-last=ran 2 2 1 | 2 deleted-unreferenced | 0 left after 1+2",
  "g-gap=ran 1 0 0 | operation-unreadable: g_gap | failed, examined 1, errored 1, at g_gap | 1 cleanup-required | 2 left after 0+0",
  "g-case-gap=ran 1 0 0 | case-unreadable: g_case_gap | failed, examined 1, errored 1, at g_case_gap | 1 cleanup-required | 2 left after 0+0",
  "h-killed=killed | 1 cleanup-claimed | 0 left after 1+0",
  "h-killed-incumbent-after=processed 1, examined 1, claimed 1, deleted 1 | 1 deleted-unreferenced | 0 left after 1+2",
  "h-stolen=lease lost | 1 cleanup-required, 1 deleted-unreferenced | 2 left after 1+2",
  "h-incumbent-beside=processed 1, examined 1, claimed 1, deleted 1 | 1 deleted-unreferenced",
  "h-taken-over=ran 1 0 0 | 1 deleted-unreferenced | 0 left after 2+4",
  "h-too-late=ran 1 1 1 | 1 deleted-unreferenced, 1 referenced | 2 left after 1+2",
  "h-in-time=ran 2 2 0 | 1 deleted-unreferenced, 1 referenced | 2 left after 0+0",
  "i-fifty=ran 50 50 50 | processed 50, examined 50, claimed 50, deleted 50 | 1 cleanup-required, 50 deleted-unreferenced | 1 left after 50+50",
  "i-rest=ran 1 1 1 | processed 1, examined 1, claimed 1, deleted 1 | 51 deleted-unreferenced | 0 left after 1+1",
  "i-kept=ran 50 50 0 | processed 0, examined 50, referenced 50 | 51 cleanup-required | 102 left after 0+0",
  "i-behind=ran 1 1 1 | processed 1, examined 1, claimed 1, deleted 1 | 50 cleanup-required, 1 deleted-unreferenced | 100 left after 1+2",
  "i-front=ran 50 50 0 | processed 0, examined 50, referenced 50 | 50 cleanup-required, 1 deleted-unreferenced | 100 left after 0+0",
  "j-native-began=ran 1 0 0 | delete-provider-error: j_native_began | 1 cleanup-failed | 2 left after 3+0",
  "j-incumbent-waits=processed 0",
  "j-incumbent-ended=processed 1, examined 1, claimed 1, deleted 1 | 1 deleted-unreferenced | 0 left after 1+2",
  "j-incumbent-began=processed 1, examined 1, claimed 1, failed 1 | 1 cleanup-failed | 2 left after 3+0",
  "j-native-waits=not due",
  "j-native-ended=ran 1 1 1 | 1 deleted-unreferenced | 0 left after 1+2",
  "k-silent=ran 4 0 0 | delete-deadline-exceeded: k_1 k_2 | 2 cleanup-failed, 2 cleanup-required | 8 left after 4+0",
  "k-silent-again=ran 2 0 0 | delete-deadline-exceeded: k_3 k_4 | 4 cleanup-failed | 8 left after 4+0",
];

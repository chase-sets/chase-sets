import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";
import type { PgQueryable } from "@chase-sets/event-core-postgres";

const lookupSql = "8035fe279fdfd3958f013f2a414087e394741919dee6c17b6c72859b67a5362f";
const printingsSql = "811b684421ab2abbf0c9e027ba43e70d891a65ae17baacc63698672bcf0670df";
const referencesSql = "f87f1c69c73734bebe010da2fce9cc66b5b845914114f52d84f656a1c7ecaee9";
const sectionsSql = "2583679c4cbe15c38283413698c92cf898674a17f1057b3149bbee3b1b199054";
const listSql = "0aa2726f31e09644c33fb7dbe53362edb4fb17dac08f9744bfa31bd1f182204e";
const countSql = "0d6e2515e5a60d611e4409829bf2a1f7b08e2af7dbb8a5d4e52a5f0249d27ca4";
const marketSql = "5f4544c5b6ea6bb99afe8729d5a7945703370f6a3d0814634a2a04dcfd07bf83";
const database = "discovery_set_browse_parity";
const markerPattern = /^[a-f0-9]{64}$/u;

const localExecutable = (path: string) => isAbsolute(path) && !/^[\\/]{2}/u.test(path);

export function setBrowseParityTarget(raw?: string, marker?: string, binary?: string) {
  if (raw === undefined && marker === undefined && binary === undefined) return;
  if (!marker || !markerPattern.test(marker) || !binary || !localExecutable(binary)) {
    throw new Error("Expected a complete Set Browse opt-in with a local binary and fixture marker.");
  }
  const url = raw ? URL.parse(raw) : null;
  if (
    !url ||
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    url.hostname !== "127.0.0.1" ||
    !url.port ||
    url.port === "0" ||
    url.port === "5432" ||
    url.username !== database ||
    !markerPattern.test(url.password) ||
    url.pathname !== `/${database}` ||
    url.href.includes("?") ||
    url.href.includes("#")
  ) {
    throw new Error("Expected the dedicated loopback Set Browse fixture database and owner.");
  }
  return { url: url.href, marker, binary };
}

// Call within the same transaction that installs the fixture. No schema reset,
// database creation, or setup write precedes this identity and emptiness check.
export async function assertSetBrowseParityDatabase(db: PgQueryable, marker: string) {
  if (!markerPattern.test(marker)) throw new Error("Expected the Set Browse fixture marker.");
  const result = await db.query(
    `SELECT current_user::text = $1 AND session_user::text = $1
            AND pg_catalog.pg_get_userbyid(datdba) = $1
            AND pg_catalog.current_setting('server_version_num')::integer / 10000 = 18
            AND pg_catalog.shobj_description(oid, 'pg_database') = $2 AS identity
     FROM pg_catalog.pg_database WHERE datname = $1 AND datname = current_database()`,
    [database, `discovery-set-browse-parity:${marker}`],
  );
  if (!isDeepStrictEqual(result.rows, [{ identity: true }])) {
    throw new Error("Refused an unbound Set Browse fixture database.");
  }
  const fresh = await db.query(
    `SELECT pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtext($1)::bigint) AS locked,
            NOT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace
                        WHERE nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast', 'public')) AS namespaces,
            NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE relnamespace = 'public'::regnamespace) AS relations,
            NOT EXISTS (SELECT 1 FROM pg_catalog.pg_extension WHERE extname <> 'plpgsql') AS extensions`,
    [database],
  );
  if (!isDeepStrictEqual(fresh.rows, [{ locked: true, namespaces: true, relations: true, extensions: true }])) {
    throw new Error("Refused a claimed or nonempty Set Browse fixture database.");
  }
}

type Expectation = Readonly<{
  slug: string;
  match: Readonly<{
    referenceId: string;
    typeKey: "set" | "expansion";
    batches: readonly (readonly string[])[];
    visibleItemIds: readonly string[];
  }> | null;
}>;

type BrowseRequest = Readonly<{ method: "GET" | "HEAD"; path: string }>;
type BrowseReply = Readonly<{ status: number; contentType: string | null; location: string | null; body: string }>;
type ReadStep = Readonly<{ kind: string; digest: string; params: readonly unknown[] }>;

export function setBrowseParityReadSteps(expected: Expectation): readonly ReadStep[] {
  const steps: ReadStep[] = [{ kind: "lookup", digest: lookupSql, params: [expected.slug, ["set", "expansion"]] }];
  if (expected.match) {
    const { batches, typeKey, referenceId, visibleItemIds } = expected.match;
    steps.push({
      kind: "printings",
      digest: printingsSql,
      params: [[`${typeKey.length}:${typeKey}${referenceId.toLowerCase()}`]],
    });
    for (const ids of batches) {
      steps.push({ kind: "references", digest: referencesSql, params: [ids] });
    }
    steps.push({ kind: "sections", digest: sectionsSql, params: [referenceId, ["set", "expansion"]] });
    const filter = ["active", typeKey, [referenceId]];
    steps.push(
      { kind: "grid-list", digest: listSql, params: [...filter, 61] },
      { kind: "grid-count", digest: countSql, params: filter },
    );
    if (visibleItemIds.length) {
      steps.push({ kind: "grid-market", digest: marketSql, params: [visibleItemIds] });
    }
  }
  return steps;
}

export async function readSetBrowseParityStatement(db: PgQueryable, step: ReadStep, packet: Record<string, unknown>) {
  const { sql, kind, params } = packet;
  if (
    kind !== step.kind ||
    typeof sql !== "string" ||
    createHash("sha256").update(sql).digest("hex") !== step.digest ||
    !isDeepStrictEqual(params, step.params)
  ) {
    throw new Error("Refused unexpected set-browse parity SQL or bindings.");
  }
  // Execute only the Rust-emitted statement with the fixture's exact bindings.
  return (await db.query(sql, [...step.params])).rows;
}

export async function readRustBrowseSet(
  executable: string,
  db: PgQueryable,
  expected: Expectation,
  request: BrowseRequest,
): Promise<BrowseReply> {
  if (!localExecutable(executable)) throw new Error("Expected an absolute local set-browse parity executable path.");
  const steps = [...setBrowseParityReadSteps(expected)];

  const child = spawn(executable, { env: {}, stdio: ["pipe", "pipe", "ignore"], timeout: 10_000 });
  const closed = new Promise<number | null>((resolve) => {
    child.once("close", resolve);
    child.once("error", () => resolve(null));
  });
  child.stdin.on("error", () => {
    // The exit and final-response checks report a worker that closed its pipe early.
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let result: BrowseReply | undefined;
  try {
    child.stdin.write(JSON.stringify(request) + "\n");
    for await (const line of lines) {
      if (Buffer.byteLength(line) > 2 * 1024 * 1024) throw new Error("Oversize Set Browse fixture response.");
      const value: unknown = JSON.parse(line);
      if (result || !value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("Unexpected set-browse parity output.");
      }
      const packet = value as Record<string, unknown>;
      const step = steps.shift();
      if (step) {
        const rows = await readSetBrowseParityStatement(db, step, packet);
        child.stdin.write(JSON.stringify(rows) + "\n");
      } else if (packet.kind === "result") {
        const { status, contentType, location, body } = packet;
        if (
          typeof status !== "number" ||
          !Number.isInteger(status) ||
          status < 100 ||
          status > 599 ||
          (contentType !== null && typeof contentType !== "string") ||
          (location !== null && typeof location !== "string") ||
          typeof body !== "string"
        ) {
          throw new Error("Invalid Set Browse HTTP fixture response.");
        }
        result = { status, contentType, location, body };
        child.stdin.end();
      } else {
        throw new Error("Unexpected set-browse parity output.");
      }
    }
    if ((await closed) !== 0 || !result) throw new Error("The set-browse parity worker did not return an answer.");
    return result;
  } finally {
    lines.close();
    child.stdin.destroy();
    child.kill();
    await closed;
  }
}

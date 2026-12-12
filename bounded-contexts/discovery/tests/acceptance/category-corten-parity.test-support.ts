import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";
import type { PgQueryable } from "@chase-sets/event-core-postgres";

const database = "discovery_category_corten_parity";
const markerPattern = /^[a-f0-9]{64}$/u;

const localExecutable = (path: string) => isAbsolute(path) && !/^[\\/]{2}/u.test(path);

export function categoryCortenParityTarget(raw?: string, marker?: string, binary?: string) {
  if (raw === undefined && marker === undefined && binary === undefined) return;
  if (!marker || !markerPattern.test(marker) || !binary || !localExecutable(binary)) {
    throw new Error("Expected a complete category HTTP opt-in with a local binary and fixture marker.");
  }
  const url = raw ? URL.parse(raw) : null;
  if (
    !url ||
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !raw?.includes("@127.0.0.1:") ||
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
    throw new Error("Expected the dedicated loopback category HTTP fixture database and owner.");
  }
  return { url: url.href, marker, binary };
}

// Call within the same transaction that installs the fixture. No schema reset,
// database creation, or setup write precedes this identity and emptiness check.
export async function assertCategoryCortenParityDatabase(db: PgQueryable, marker: string) {
  if (!markerPattern.test(marker)) throw new Error("Expected the category HTTP fixture marker.");
  const result = await db.query(
    `SELECT current_user::text = $1 AND session_user::text = $1
            AND pg_catalog.pg_get_userbyid(datdba) = $1
            AND pg_catalog.current_setting('server_version_num')::integer / 10000 = 18
            AND pg_catalog.shobj_description(oid, 'pg_database') = $2 AS identity
     FROM pg_catalog.pg_database WHERE datname = $1 AND datname = current_database()`,
    [database, `discovery-category-corten-parity:${marker}`],
  );
  if (!isDeepStrictEqual(result.rows, [{ identity: true }])) {
    throw new Error("Refused an unbound category HTTP fixture database.");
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
    throw new Error("Refused a claimed or nonempty category HTTP fixture database.");
  }
}

export async function compareCategoryHttp(
  binary: string,
  db: PgQueryable,
  method: "GET" | "HEAD",
  path: string,
  params: readonly string[],
  detail: boolean,
  expected: unknown,
) {
  const digest = detail
    ? "1d5e411e64b86e82f007fba8b0849b2260e9e8295d85c33360c71bec61cf77ea"
    : params.length === 1
      ? "242139b0fe092d2e8cb609353dc3f32d185f40dd7cd097eb01c8ef5c1fa22d4c"
      : "bf2e5100e28cda97c6452f8b00923d50bf4d053f394c8db535310a19c9d2dba3";
  const child = spawn(binary, { env: {}, stdio: ["pipe", "pipe", "ignore"], timeout: 10_000 });
  const closed = new Promise<number | null>((resolve) => {
    child.once("close", resolve);
    child.once("error", () => resolve(null));
  });
  child.stdin.on("error", () => {
    /* Exit status and receipt are checked below. */
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let queried = false;
  let matched = false;
  try {
    child.stdin.write(JSON.stringify({ method, path, params, expected }) + "\n");
    for await (const line of lines) {
      const packet: unknown = JSON.parse(line);
      if (
        !queried &&
        packet &&
        typeof packet === "object" &&
        "kind" in packet &&
        packet.kind === "query" &&
        "sql" in packet &&
        typeof packet.sql === "string" &&
        createHash("sha256").update(packet.sql).digest("hex") === digest
      ) {
        const { rows } = await db.query(packet.sql, [...params]);
        child.stdin.end(JSON.stringify(rows) + "\n");
        queried = true;
      } else if (queried && !matched && isDeepStrictEqual(packet, { kind: "matched" })) {
        matched = true;
      } else throw new Error("Unexpected category parity frame.");
    }
    if ((await closed) !== 0 || !matched) throw new Error("Category HTTP comparison did not match.");
  } finally {
    lines.close();
    child.stdin.destroy();
    child.kill();
    await closed;
  }
}

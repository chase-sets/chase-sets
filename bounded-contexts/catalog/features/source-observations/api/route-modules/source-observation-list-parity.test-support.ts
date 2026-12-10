import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { listSourceObservations } from "../../read-model/queries";
import type { SourceObservationRouteServices } from "../route";
import { buildApp, viewOnlyActor } from "./route-test-harness";

export const listParityDatabase = "catalog_source_observation_list_parity";
const loopback = new RegExp(
  `^postgres(?:ql)?://${listParityDatabase}:[a-zA-Z0-9_-]+@127\\.0\\.0\\.1:[1-9][0-9]{0,4}/${listParityDatabase}$`,
  "u",
);

export function listParityBinary(value: string | undefined) {
  if (value !== undefined && (!isAbsolute(value) || /^[/\\]{2}/u.test(value))) {
    throw new Error("Catalog list parity requires a local, absolute path to the Rust probe.");
  }
  return value;
}

export function listParityConfig(raw?: string, marker?: string, executable?: string) {
  // The same executable may be selected for the provider-free test on its own.
  if (raw === undefined && marker === undefined) return undefined;
  const url = raw && raw.trim() === raw && loopback.test(raw) ? URL.parse(raw) : null;
  const binary = listParityBinary(executable);
  if (
    !url ||
    Number(url.port) > 65_535 ||
    url.port === "5432" ||
    !marker ||
    !/^[a-f0-9]{64}$/u.test(marker) ||
    !binary
  ) {
    throw new Error("Expected complete Catalog list parity opt-in for a marked nondefault IPv4 loopback database.");
  }
  return { url: url.href, marker, binary };
}

export async function assertListParityDatabase(db: PgQueryable, marker: string) {
  const result = await db.query(
    `SELECT current_user::text AS role,
            pg_catalog.current_setting('server_version_num')::integer / 10000 AS major,
            pg_catalog.shobj_description(oid, 'pg_database') = $2 AS marked,
            pg_catalog.pg_get_userbyid(datdba) = current_user AS owned,
            pg_catalog.to_regnamespace('catalog_source_observation_list_parity') IS NULL
              AND pg_catalog.to_regclass('public.catalog_source_observations') IS NULL AS empty
       FROM pg_catalog.pg_database
      WHERE datname = $1 AND datname = pg_catalog.current_database()`,
    [listParityDatabase, `catalog-source-observation-list-parity:${marker}`],
  );
  if (
    !isDeepStrictEqual(result.rows, [{ role: listParityDatabase, major: 18, marked: true, owned: true, empty: true }])
  ) {
    throw new Error("Catalog list parity refused an unbound or nonempty database.");
  }
}

export type ListRead = Readonly<{ sql: string; parameters: readonly unknown[] }>;
type ListReadPair = readonly [ListRead, ListRead];

export function mountedSourceObservationList(db: PgQueryable) {
  const services = { listSourceObservations: (input) => listSourceObservations(db, input) } satisfies Pick<
    SourceObservationRouteServices,
    "listSourceObservations"
  >;
  return buildApp(services as SourceObservationRouteServices, undefined, viewOnlyActor);
}

// The example starts at the read port, not at a Rust HTTP server.
export function listReadPortQuery(search: string) {
  const query = new URLSearchParams(search);
  const decoded: Record<string, string | number> = Object.create(null);
  for (const [key, value] of query) {
    if (!Object.hasOwn(decoded, key)) decoded[key] = key === "limit" || key === "offset" ? Number(value) : value;
  }
  return decoded;
}

export function observeListProbe(binary: string, input: unknown): unknown {
  try {
    const output = execFileSync(binary, [], {
      encoding: "utf8",
      env: {},
      input: JSON.stringify(input),
      maxBuffer: 128 * 1024,
      timeout: 5_000,
    });
    return JSON.parse(output);
  } catch {
    throw new Error("Catalog list probe did not return one valid bounded frame.");
  }
}

export function admitListReadPair(frame: unknown, incumbent: readonly ListRead[]): ListReadPair {
  const [count, page] = incumbent;
  if (
    incumbent.length !== 2 ||
    !count ||
    !page ||
    !count.sql.startsWith("SELECT COUNT(*) as count FROM catalog_source_observations ") ||
    !page.sql.includes("FROM catalog_source_observations") ||
    !page.sql.includes("ORDER BY observed_at DESC, observation_id ASC") ||
    !isDeepStrictEqual(frame, { statements: incumbent })
  ) {
    throw new Error("Catalog list parity refused a different statement or parameter binding.");
  }
  // Execute the trusted incumbent reads, never SQL or parameters from the child.
  return [count, page];
}

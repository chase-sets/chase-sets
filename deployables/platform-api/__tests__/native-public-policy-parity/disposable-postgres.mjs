import assert from "node:assert/strict";
import { home } from "./pipe.mjs";

export const ownerNames = ["commercial", "settlement", "operations"];
export const context = {
  commercial: "commercial-terms",
  settlement: "settlement",
  operations: "platform-operations",
};
export const seedOwner = "public_policy_fixture_owner";
export const reader = (owner) => `public_policy_${owner}_reader`;
export const database = (owner) => `public_policy_parity_${owner}`;
export const keysFor = (owner) => Object.keys(home).filter((key) => home[key] === owner);
export const start = "2026-12-01T00:00:00.000Z";
export const switchAt = "2026-12-03T00:00:00.000Z";
export const expiry = "2026-12-04T00:00:00.000Z";
const previous = "2026-11-01T00:00:00.000Z";
const edited = "2026-11-20T00:00:00.000Z";
const newer = "2026-11-21T00:00:00.000Z";
const hex = /^[a-f0-9]{64}$/u;

export function targets(env) {
  if (Object.keys(env).some((key) => /^PG[A-Z]/iu.test(key))) {
    throw new Error("Refused ambient PostgreSQL configuration.");
  }
  const result = ownerNames.map((owner) => {
    const key = `PUBLIC_POLICY_PARITY_${owner.toUpperCase()}`;
    const uri = env[`${key}_URL`];
    const nonce = env[`${key}_NONCE`];
    const format = new RegExp(
      `^postgresql://${reader(owner)}:([a-f0-9]{64})@127\\.0\\.0\\.1:([1-9][0-9]{3,4})/${database(owner)}$`,
      "u",
    );
    const match = typeof uri === "string" && format.exec(uri);
    if (!match || match[0] !== uri || typeof nonce !== "string" || nonce.length !== 64 || !hex.test(nonce)) {
      throw new Error("Refused unmarked loopback target.");
    }
    const [, password, portText] = match;
    const port = Number(portText);
    if (port <= 5432 || port > 65535) throw new Error("Refused non-ephemeral fixture port.");
    return { owner, uri, nonce, port, password, marker: `public-policy-parity:${owner}:${nonce}` };
  });
  if (
    new Set(result.map(({ port }) => port)).size !== 1 ||
    new Set(result.flatMap(({ nonce, password }) => [nonce, password])).size !== 6
  ) {
    throw new Error("Refused inconsistent fixture binding.");
  }
  return result.map(({ owner, uri, marker }) => ({ owner, uri, marker }));
}

export async function verifyReader(pool, { owner, marker }) {
  const { rows } = await pool.query(
    `SELECT current_database() AS database, current_user AS reader, session_user AS login,
       shobj_description(d.oid, 'pg_database') AS marker,
       current_setting('server_version_num')::int / 10000 AS major,
       current_setting('transaction_read_only') = 'on' AS read_only,
       r.rolcanlogin AND NOT (r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls)
         AND NOT EXISTS (SELECT 1 FROM pg_auth_members WHERE member = r.oid) AS ordinary_login,
       NOT has_schema_privilege('public', 'CREATE') AND NOT has_database_privilege(d.oid, 'TEMPORARY') AS no_create,
       to_regclass('platform_policy_documents') = to_regclass('public.platform_policy_documents') AS resolved,
       pg_get_userbyid(c.relowner) AS table_owner, pg_get_userbyid(d.datdba) AS database_owner,
       has_table_privilege(c.oid, 'SELECT') AS can_read,
       NOT has_table_privilege(c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
         AND NOT has_any_column_privilege(c.oid, 'INSERT,UPDATE,REFERENCES') AS no_writes,
       NOT has_table_privilege('public.platform_policy_document_history', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
         AND NOT has_any_column_privilege('public.platform_policy_document_history', 'SELECT,INSERT,UPDATE,REFERENCES') AS no_history,
       ARRAY(SELECT datname::text FROM pg_database
         WHERE datname = ANY($1::text[]) AND has_database_privilege(oid, 'CONNECT')
         ORDER BY datname) AS allowed
     FROM pg_database d, pg_roles r, pg_class c
     WHERE d.datname = current_database() AND r.rolname = current_user
       AND c.oid = 'public.platform_policy_documents'::regclass AND c.relkind = 'r'`,
    [ownerNames.map(database)],
  );
  const [row] = rows;
  if (
    rows.length !== 1 ||
    row.database !== database(owner) ||
    row.reader !== reader(owner) ||
    row.login !== reader(owner) ||
    row.marker !== marker ||
    row.major !== 18 ||
    row.table_owner !== seedOwner ||
    row.database_owner !== seedOwner ||
    !["read_only", "ordinary_login", "no_create", "resolved", "can_read", "no_writes", "no_history"].every(
      (key) => row[key] === true,
    ) ||
    !Array.isArray(row.allowed) ||
    row.allowed.length !== 1 ||
    row.allowed[0] !== database(owner)
  ) {
    throw new Error("Refused fixture reader identity or privileges.");
  }
}

export function seedRows(oracle, owner) {
  assert.deepEqual(oracle.home, home);
  assert.equal(oracle.at, start);
  const [configured] = oracle.cases.filter(
    (item) => item.name === "effective owner revisions, two futures and private fields",
  );
  assert.equal(configured?.status, 200);
  const rows = [];
  for (const key of keysFor(owner)) {
    const [currentRows, futureRows] = configured.rows[key];
    const current = currentRows.find((row) => row.effective_from === start && row.effective_until === switchAt);
    const upcoming = futureRows.find((row) => row.effective_from === expiry && row.effective_until === null);
    assert.ok(current && upcoming);
    const add = (tag, value, from, until, updated, status = "active", policyKey = key) =>
      rows.push({
        document_id: `${tag}:${key}`,
        policy_key: policyKey,
        context_name: context[owner],
        schema_summary: "disposable fixture",
        status,
        value,
        effective_from: from,
        effective_until: until,
        created_at: previous,
        updated_at: updated,
      });
    add("z-current", current.value, start, switchAt, edited);
    add("future", upcoming.value, switchAt, expiry, edited);
    add("a-tie", [], start, switchAt, edited);
    add("zz-older", [], start, switchAt, previous);
    add("previous", [], previous, start, edited);
    add("inactive", [], start, expiry, newer, "inactive");
    add("other", [], start, expiry, newer, "active", "fixture.not-public");
  }
  assert.ok(rows.length);
  return rows;
}

export function checkQueryRows(rows, key) {
  assert.deepEqual(
    rows.map(({ document_id }) => document_id),
    ["future", "z-current", "a-tie", "zz-older", "previous"].map((tag) => `${tag}:${key}`),
  );
  return rows;
}

export function checkBody(actual, oracle, at) {
  const defaults = oracle.cases.find(({ name }) => name === "compiled defaults across all seven owner keys").body;
  const revisions = oracle.cases.find(
    ({ name }) => name === "effective owner revisions, two futures and private fields",
  ).body;
  let values;
  if (at === start) {
    values = Object.fromEntries(
      Object.entries(revisions.values).map(([key, entry]) => [
        key,
        {
          ...entry,
          upcoming: [{ value: defaults.values[key].value, effectiveFrom: switchAt }],
        },
      ]),
    );
  } else {
    assert.ok(at === switchAt || at === expiry);
    const effectiveFrom = at === switchAt ? switchAt : null;
    values = Object.fromEntries(
      Object.entries(defaults.values).map(([key, entry]) => [key, { ...entry, effectiveFrom }]),
    );
  }
  assert.deepEqual(actual, { ...defaults, resolvedAt: at, values });
}

export function seedSql(platformSchema, oracle, owner) {
  assert.ok(ownerNames.includes(owner));
  const quote = (text) => "'" + text.replaceAll("'", "''") + "'";
  const rows = quote(JSON.stringify(seedRows(oracle, owner)));
  return `\\set ON_ERROR_STOP on
BEGIN;
SET LOCAL search_path = public, pg_catalog;
SET LOCAL standard_conforming_strings = on;
SELECT pg_catalog.set_config('policy_fixture.nonce', :'fixture_nonce', true) AS seed_marker
\\gset
DO $guard$
BEGIN
  IF current_database() <> '${database(owner)}' OR current_user <> '${seedOwner}'
     OR session_user <> '${seedOwner}'
     OR pg_catalog.current_setting('server_version_num')::int / 10000 <> 18
     OR pg_catalog.current_setting('policy_fixture.nonce') !~ '^[a-f0-9]{64}$'
     OR (SELECT pg_catalog.shobj_description(oid, 'pg_database') FROM pg_catalog.pg_database WHERE datname = current_database())
          IS DISTINCT FROM 'public-policy-parity:${owner}:' || pg_catalog.current_setting('policy_fixture.nonce')
     OR pg_catalog.to_regclass('public.platform_policy_documents') IS NOT NULL
     OR pg_catalog.to_regclass('public.platform_policy_document_history') IS NOT NULL THEN
    RAISE EXCEPTION 'disposable policy fixture seed refused';
  END IF;
END;
$guard$;
${platformSchema}
INSERT INTO public.platform_policy_documents
  (document_id, policy_key, context_name, schema_summary, status, value, effective_from, effective_until, created_at, updated_at)
SELECT document_id, policy_key, context_name, schema_summary, status, value, effective_from, effective_until, created_at, updated_at
FROM pg_catalog.jsonb_populate_recordset(NULL::public.platform_policy_documents, ${rows}::jsonb);
COMMIT;
`;
}

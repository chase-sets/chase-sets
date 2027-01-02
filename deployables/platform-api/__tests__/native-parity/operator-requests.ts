import { seedCatalogProviderIntegrationProfileVersions } from "@chase-sets/catalog/server";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import type { Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import { trap, type Caught } from "./collections-failures";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";
import { admin, anew, append, granted, held, make, own, stored, table, unknown } from "./operator-session";

type Row = Readonly<Record<string, unknown>>;
export type Grants = Readonly<Record<Side, string>>;
export type Request = Readonly<{ kind: string; requestId: string; productLineId: number }>;

export const requests = "catalog_set_name_requests";
export const records = "catalog_scope_records";
export const mappings = "catalog_provider_scope_mappings";
export const observed = "catalog_provider_scope_observations";
const versions = "catalog_provider_integration_profile_versions";
const forwarding = "CHASE_SETS_TRUST_FORWARDED_HEADERS";
export const unit = (form: string, game = "mtg") => `tcgplayer:${game}:${form}:source-observation-import`;
export const scopeOf = (name: string) => `csr_operator_${name}`;
const mappingId = "psm_operator_set";

/** Where the operators' pages are, as a proxy says it. */
export const behind = (host: string, scheme = "https") => ({ "x-forwarded-proto": scheme, "x-forwarded-host": host });
export const staging = behind("admin.staging.chasesets.com");

export const current = (
  grant: string | undefined,
  query = "?version=2",
  headers: Readonly<Record<string, string>> = staging,
): Ask => ({
  path: `${own}/observation-requests/current${query}`,
  headers: { ...headers, ...(grant === undefined ? {} : { authorization: `Bearer ${grant}` }) },
});

export const both = async ({ databases }: Bench, sql: string, context: "catalog" | "identity" = "catalog") => {
  for (const side of sides) await databases.on(side, context).query(sql);
};
export const add = async ({ databases }: Bench, name: string, rows: readonly Row[]) => {
  for (const side of sides) for (const row of rows) await insert(databases.on(side, "catalog"), name, row);
};

/** A host that was started again believes the proxy in front of it as the other one does. */
export const believe = (bench: Bench) => bench.restart({ [forwarding]: "true" });

/** Both hosts believe the proxy in front of them while `during` runs. */
export async function trusting(bench: Bench, during: () => Promise<void>) {
  const before = process.env[forwarding];
  try {
    process.env[forwarding] = "true";
    await believe(bench);
    await during();
  } finally {
    if (before === undefined) delete process.env[forwarding];
    else process.env[forwarding] = before;
    await bench.restart();
  }
}

/** The events of an account or a user, whom an operator's grant rests on besides the membership. */
const tell = async (
  { databases }: Bench,
  kind: "account" | "user",
  of: string,
  eventType: string,
  payload: Row = {},
) => {
  for (const side of sides)
    await createPostgresEventStore({ pool: databases.on(side, "identity") }).appendToStream({
      streamId: `identity.${kind}-${of}`,
      expectedVersion: "any",
      context: {
        tenantId: "tnt_identity",
        audit: { performedByUserId: id("usr", 9), forAccountId: accounts.platform },
      } as never,
      events: [{ eventType: `identity.${kind}.${eventType}`, payload: payload as never }],
    });
};

/** Everything that says what is asked of the extension and what came of it, and the grants. */
export async function kept(bench: Bench, name: string) {
  const { compare, databases } = bench;
  for (const [what, sql] of [
    ["requests", `SELECT to_jsonb(r)::text AS row FROM ${requests} r ORDER BY created_at, generation`],
    [
      "jobs",
      `SELECT to_jsonb(j)::text AS row FROM catalog_source_observation_integration_durable_jobs j
        ORDER BY created_at, job_kind`,
    ],
    [
      "events of jobs",
      `SELECT to_jsonb(e)::text AS row
        FROM catalog_source_observation_integration_job_events e
        JOIN catalog_source_observation_integration_durable_jobs j USING (job_id)
        ORDER BY j.created_at, j.job_kind, e.sequence`,
    ],
    ["scopes", "SELECT to_jsonb(s)::text AS row FROM catalog_scope_sync_state s ORDER BY scope_record_id, unit_key"],
    ["parts", "SELECT to_jsonb(p)::text AS row FROM catalog_sealed_request_parts p ORDER BY part_index, digest"],
  ] as const)
    await compare.rows(`${name}, ${what}`, (side) => databases.on(side, "catalog"), sql);
  await stored(bench, `${name}, grants`);
}

/** Asks for the sync of a scope, which makes a request for the extension. Either API behind the host does it. */
export const enqueue = ({ compare, at }: Bench, name: string, scope: Row) =>
  compare.same(
    `a sync of ${name}`,
    202,
    at("/source-observations/catalog-sync-scope/runs", admin, { method: "POST", body: { scope } }),
    { relayed: true },
  );
export const line = (name: "magic" | "pokemon") => ({
  productDomain: name,
  reference: { kind: "product-line", scopeRecordId: scopeOf(name) },
  providerParticipation: { requiredUnitKeys: [unit("single-card", name === "magic" ? "mtg" : "pokemon")] },
});
export const set = {
  productDomain: "magic",
  reference: { kind: "expansion", scopeRecordId: scopeOf("set") },
  providerParticipation: { requiredUnitKeys: [unit("sealed-product")] },
};

export const record = (name: string, domain: string, scope_kind: string): Row => ({
  scope_record_id: scopeOf(name),
  product_domain: domain,
  scope_kind,
  reference_type_key: scope_kind === "expansion" ? "set" : "game",
  reference_record_id: scopeOf(name),
  reference_record_key: scopeOf(name),
  name: `Operator ${name}`,
  lifecycle_status: "active",
});

/** A review of the mapping as its command stores it, and the row of the mapping as its projection then does. */
export async function review(bench: Bench, isProjected = true, mapping = mappingId) {
  const stream = `catalog.provider-scope-mapping-${mapping}`;
  for (const side of sides) {
    const db = bench.databases.on(side, "catalog");
    await createPostgresEventStore({ pool: db }).appendToStream({
      streamId: stream,
      expectedVersion: "any",
      context: {
        tenantId: "tnt_identity",
        audit: { performedByUserId: id("usr", 9), forAccountId: accounts.platform },
      } as never,
      events: [{ eventType: "catalog.provider-scope-mapping.accepted", payload: { reviewStatus: "accepted" } }],
    });
    if (isProjected)
      await db.query(
        `UPDATE ${mappings} SET updated_at = (SELECT max(recorded_at) FROM event_store_events WHERE stream_id = $1)
          WHERE mapping_id = $2`,
        [stream, mapping],
      );
  }
}

let isReady = false;
/** Whoever operates the platform by Identity's events, and what the Catalog has to ask the extension for. */
async function prepare(bench: Bench) {
  if (isReady) return;
  isReady = true;
  const account = accounts.platform;
  await tell(bench, "account", account, "created", {
    accountId: account,
    name: "House",
    accountType: "business",
    displayName: "House",
  });
  await tell(bench, "user", id("usr", 9), "created", {
    userId: id("usr", 9),
    displayName: "An Operator",
    givenName: "An",
    familyName: "Operator",
    primaryEmail: "operator@example.test",
  });
  for (const side of sides) await seedCatalogProviderIntegrationProfileVersions(bench.databases.on(side, "catalog"));
  await add(bench, records, [
    record("magic", "magic", "product-line"),
    record("pokemon", "pokemon", "product-line"),
    record("set", "magic", "expansion"),
  ]);
  await add(bench, mappings, [
    {
      mapping_id: mappingId,
      scope_record_id: scopeOf("set"),
      provider_key: "tcgplayer",
      unit_key: unit("sealed-product"),
      product_line_id: "1",
      set_name: "Operator Set",
      language_coordinates: { languageCode: "en" },
      confidence: "exact",
      review_status: "accepted",
      policy_version: "provider-scope-mapping-v1",
      proposed_at: "2026-03-02T03:04:05.678901Z",
      updated_at: "2026-03-02T03:04:05.678901Z",
    },
  ]);
  await add(bench, observed, [
    {
      provider_key: "tcgplayer",
      unit_key: unit("sealed-product"),
      scope_kind: "set",
      source_query_kind: "set-names",
      language_code: "en",
      external_id: "Operator Set",
      label: "O: Operator Set",
      parents: ["1"],
      metadata: {
        productLineId: "1",
        setNameId: "94",
        active: true,
        grantId: "g",
        cleanSetName: "Operator Set",
      },
      observation_hash: "h",
      scan_id: "s",
      scanned_at: "2026-03-02T03:04:05.678Z",
    },
  ]);
  await review(bench);
}

/** A grant of somebody who operates the platform. It may be paired anew as often as a minute allows. */
export async function paired(bench: Bench, name: string): Promise<Grants> {
  await anew(bench);
  await prepare(bench);
  await append(bench, 9, "granted", granted(9));
  return make(bench, name);
}

/** What both sides are to look at, and that it is this. */
async function asks(
  bench: Bench,
  name: string,
  grants: Grants,
  is: Partial<Record<"kind" | "productLineId", unknown>> | null,
  headers = staging,
) {
  const { native } = await bench.compare.same(name, 200, (side) => current(grants[side], "?version=2", headers));
  const { request } = native.status === 200 ? native.json<{ request: Request | null }>() : { request: undefined };
  const isIt =
    is === null
      ? request === null
      : request && Object.entries(is).every(([member, value]) => request[member as keyof Request] === value);
  bench.compare.note(name, isIt ? null : `is told ${request ? `${request.kind} ${request.productLineId}` : request}`);
  return request;
}

export const attemptOver = `UPDATE ${requests} SET attempt_until = clock_timestamp() - interval '1 second' WHERE closed_at IS NULL AND attempt_until IS NOT NULL`;
export const expired = `UPDATE ${requests} SET deadline = clock_timestamp() - interval '1 second' WHERE closed_at IS NULL AND deadline IS NOT NULL`;

/** Who may ask, from where, and in which version. */
export async function askers(bench: Bench) {
  const { compare } = bench;
  const grants = await paired(bench, "the grant of an extension that asks");
  await compare.same("without a proxy that is believed", 403, (side) => current(grants[side]));
  await compare.same("at the host's own address", 403, (side) => current(grants[side], "?version=2", {}));
  await trusting(bench, async () => {
    await compare.same("without a grant", 401, current(undefined));
    await compare.same("with a grant nobody made", 401, current(unknown()));
    await compare.same("with half a grant", 401, (side) => current(grants[side].slice(20)));
    for (const [query, status] of [
      ["", 503],
      ["?version=1", 503],
      ["?version=", 400],
      ["?version=3", 400],
      ["?version=02", 400],
      ["?version=2&version=2", 400],
      ["?version=1&version=1", 400],
      ["?Version=2", 503],
      ["?version=2&more=1", 200],
      ["?version=%32", 200],
    ] as const)
      await compare.same(`version by ${query}`, status, (side) => current(grants[side], query));
    for (const [name, headers, status] of [
      ["production", behind("admin.chasesets.com"), 200],
      ["staging with its port", behind("admin.staging.chasesets.com:443"), 403],
      ["staging in capitals", behind("ADMIN.staging.chasesets.com"), 200],
      // Names like this one are only ever reached under TLS.
      ["staging in plaintext", behind("admin.staging.chasesets.com", "http"), 200],
      ["another port", behind("admin.chasesets.com:8443"), 403],
      ["the shop", behind("chasesets.com"), 403],
      ["a name that ends alike", behind("evil-admin.chasesets.com"), 403],
    ] as const)
      await compare.same(`from ${name}`, status, (side) => current(grants[side], "?version=2", headers));
    // Each of them was a use of the grant, also the refused ones.
    await stored(bench, "the grants of those who asked");

    // A setting that only the other API can read leaves the question to it.
    await bench.restart({ [forwarding]: "true", CATALOG_INTEGRATION_WORKER_MODE: "sometimes" });
    await compare.same("a host that cannot tell what may be imported", 200, (side) => current(grants[side]), {
      relayed: true,
    });
  });
}

/** What is asked for, one after the other, until nobody answers it. */
export async function turns(bench: Bench) {
  const grants = await paired(bench, "the grant of an extension that is asked");
  await trusting(bench, async () => {
    await asks(bench, "nothing", grants, null);
    await enqueue(bench, "a game", line("magic"));
    await enqueue(bench, "another game", line("pokemon"));
    await asks(bench, "the first game", grants, { kind: "set-names", productLineId: 1 });
    await kept(bench, "once the first was asked for");
    await asks(bench, "nothing while there is time to answer", grants, null);
    await both(bench, attemptOver);
    await asks(bench, "nothing of it elsewhere", grants, null, behind("admin.chasesets.com"));
    await asks(bench, "the first game again", grants, { kind: "set-names", productLineId: 1 });
    await kept(bench, "once the first was asked for twice");
    await both(bench, attemptOver);
    await asks(bench, "the other game, once nobody answered", grants, { productLineId: 3 });
    await kept(bench, "once the first was given up");
    await both(bench, expired);
    await asks(bench, "nothing, once the other has expired too", grants, null);
    await kept(bench, "once both were given up");

    // The products of a set. Whoever began to answer and stopped is not asked again.
    await enqueue(bench, "a set", set);
    await asks(bench, "a set's products", grants, { kind: "sealed-products", productLineId: 1 });
    await both(
      bench,
      `INSERT INTO catalog_sealed_request_parts (request_id, part_index, digest, byte_count, product_ids, post)
        SELECT request_id, 0, 'd', 2, ARRAY[1], '{}' FROM ${requests} WHERE closed_at IS NULL`,
    );
    await both(bench, attemptOver);
    await asks(bench, "nothing, once half of an answer came", grants, null);
    await kept(bench, "once half of an answer came");

    // Somebody else has the turn to open and close requests: what is open is looked at all the same.
    await enqueue(bench, "a set that is answered in part", set);
    await asks(bench, "its products", grants, { kind: "sealed-products" });
    await both(
      bench,
      `INSERT INTO catalog_sealed_request_parts (request_id, part_index, digest, byte_count, product_ids, post)
        SELECT request_id, 0, 'e', 2, ARRAY[1], '{}' FROM ${requests} WHERE closed_at IS NULL`,
    );
    await both(bench, attemptOver);
    const clients = await Promise.all(sides.map((side) => bench.databases.on(side, "catalog").connect()));
    try {
      for (const client of clients) await client.query("SELECT pg_advisory_lock(84518452)");
      await asks(bench, "nothing, while somebody else has the turn", grants, null);
    } finally {
      for (const client of clients) {
        await client.query("SELECT pg_advisory_unlock(84518452)");
        client.release();
      }
    }
    await kept(bench, "once its parts were given up");
  });
}

/** Nothing is asked for that the Catalog does not want any more. */
export async function stale(bench: Bench) {
  const grants = await paired(bench, "the grant of an extension that comes late");
  const rename = (from: string, to: string) =>
    `UPDATE ${observed} SET label = '${to}' WHERE label = '${from}' AND provider_key = 'tcgplayer'`;
  const lifecycle = (name: string, status: string) =>
    `UPDATE ${records} SET lifecycle_status = '${status}' WHERE scope_record_id = '${scopeOf(name)}'`;
  const profile = (form: string, isActive: boolean) =>
    `UPDATE ${versions} SET active = ${isActive}
      WHERE provider_key = 'tcgplayer' AND ingestion_unit_key = '${unit(form)}' AND lifecycle = 'active'`;
  const reviewed = (status: string) =>
    `UPDATE ${mappings} SET review_status = '${status}' WHERE mapping_id = '${mappingId}'`;
  await trusting(bench, async () => {
    for (const [name, scope, change, back] of [
      ["a game that was retired", line("magic"), lifecycle("magic", "retired"), lifecycle("magic", "active")],
      ["a game without a profile", line("magic"), profile("single-card", false), profile("single-card", true)],
      [
        "a game that is another one's",
        line("magic"),
        `INSERT INTO ${mappings} (mapping_id, scope_record_id, provider_key, unit_key, product_line_id, confidence,
            review_status, policy_version, proposed_at, updated_at)
          VALUES ('psm_operator_line', '${scopeOf("magic")}', 'tcgplayer', '${unit("single-card")}', '3', 'exact',
            'accepted', 'provider-scope-mapping-v1', now(), now())`,
        `DELETE FROM ${mappings} WHERE mapping_id = 'psm_operator_line'`,
      ],
      ["a set that was retired", set, lifecycle("set", "retired"), lifecycle("set", "active")],
      ["a set whose mapping was rejected", set, reviewed("rejected"), reviewed("accepted")],
      ["a set that has another name", set, rename("O: Operator Set", "P"), rename("P", "O: Operator Set")],
      ["a set without a profile", set, profile("sealed-product", false), profile("sealed-product", true)],
    ] as const) {
      await enqueue(bench, name, scope);
      await both(bench, change);
      await asks(bench, name, grants, null);
      await both(bench, back);
      await kept(bench, name);
    }
    await enqueue(bench, "a set that was reviewed since", set);
    await review(bench);
    await asks(bench, "a set that was reviewed since", grants, null);
    await enqueue(bench, "a set whose review is not in its mapping yet", set);
    await review(bench, false);
    await asks(bench, "a set whose review is not in its mapping yet", grants, null);
    await review(bench);
    await enqueue(bench, "a set after all that", set);
    await asks(bench, "a set after all that", grants, { kind: "sealed-products" });
    await kept(bench, "after all that");
    await both(bench, expired);
    await asks(bench, "nothing left", grants, null);
  });
}

/** A grant counts for as long as who made it operates the platform. */
export async function owners(bench: Bench) {
  const { compare } = bench;
  let grants = await paired(bench, "the grant of an operator");
  const [user, account] = [id("usr", 9), accounts.platform];
  const renew = async (name: string) => {
    grants = await make(bench, name);
  };
  const lost = async (name: string) => {
    const ask = (side: Side) => current(grants[side]);
    await compare.same(name, 403, ask);
    await compare.same(`${name}, once more`, 401, ask);
    await stored(bench, `${name}, all grants`);
  };
  await trusting(bench, async () => {
    await asks(bench, "an operator", grants, null);
    await append(bench, 9, "role-changed", { roleKey: "owner" });
    await lost("one who has another role");
    await append(bench, 9, "role-changed", { roleKey: "platform-admin" });
    await renew("the grant of one who has the role again");
    await append(bench, 9, "revoked", {});
    await lost("one who was let go");
    await append(bench, 9, "reinstated", {});
    await renew("the grant of one who came back");
    await tell(bench, "user", user, "suspended");
    await lost("one who was suspended");
    await tell(bench, "user", user, "reactivated");
    await renew("the grant of one who was let in again");
    await tell(bench, "account", account, "suspended");
    await lost("one whose account was suspended");
    await tell(bench, "account", account, "reactivated");
    await renew("the grant of one whose account was opened again");
    await asks(bench, "an operator again", grants, null);

    const rename = (from: string, to: string) => both(bench, `ALTER TABLE ${from} RENAME TO ${to}`, "identity");
    await rename("event_store_events", "event_store_events_away");
    await compare.same("one who cannot be looked up", 503, (side) => current(grants[side]));
    await rename("event_store_events_away", "event_store_events");
    await asks(bench, "one who can be looked up again", grants, null);
    await both(bench, `UPDATE ${table} SET idle_expires_at = clock_timestamp() WHERE revoked_at IS NULL`);
    await compare.same("one who was away for too long", 401, (side) => current(grants[side]));
    const last = await paired(bench, "the grant after the one who was away");
    await held(bench, async () => {
      const began = Date.now();
      await compare.same("one whose grant was ended, without a turn", 401, (side) => current(grants[side]));
      await compare.same("one whose grant nobody made, without a turn", 401, current(unknown()));
      compare.note("how long these wait", Date.now() - began < 4_000 ? null : `${Date.now() - began} ms`);
      await compare.same("one whose turn does not come", 503, (side) => current(last[side]));
    });
    await stored(bench, "all grants of operators");
  });
}

/** What cannot be stored was not asked for, and one of many is asked. */
export async function losses(bench: Bench) {
  const { compare, databases } = bench;
  const grants = await paired(bench, "the grant of an extension whose turn fails");
  const given: Caught = { table: requests, on: `BEFORE UPDATE ON ${requests}`, when: "NEW.attempts > OLD.attempts" };
  const commit: Caught = {
    table: requests,
    kind: "CONSTRAINT",
    on: `AFTER UPDATE ON ${requests} DEFERRABLE INITIALLY DEFERRED`,
    when: "NEW.attempts > OLD.attempts",
  };
  await trusting(bench, async () => {
    await enqueue(bench, "a game whose request cannot be given", line("magic"));
    for (const [name, write] of [
      ["a request that cannot be written", given],
      ["a request whose commit fails", commit],
    ] as const) {
      const undo = await Promise.all(sides.map((side) => trap(databases.on(side, "catalog"), true, write)));
      await compare.same(name, 503, (side) => current(grants[side]));
      for (const drop of undo) await drop();
      await kept(bench, name);
    }
    const answers = await Promise.all([0, 1, 2, 3, 4, 5].map(() => compare.ask((side) => current(grants[side]))));
    for (const side of sides) {
      const asked = answers.map((one) => one[side]);
      const given = asked.filter(({ status, text }) => status === 200 && !text.includes('"request":null'));
      const others = asked.filter(({ status }) => status !== 200);
      compare.note(`many who ask at once, ${side}`, given.length === 1 ? null : `${given.length} were given it`);
      compare.note(`many who ask at once, ${side}`, others.length === 0 ? null : `${others.map((one) => one.status)}`);
    }
    await kept(bench, "once one of many was asked");
    await both(bench, expired);
    await asks(bench, "nothing after that", grants, null);
  });
  const log = bench.hosts.logs();
  for (const word of [
    "catalog.extension-child.failed",
    "deadline-expired",
    "recheck-refused",
    "sealed-parts-abandoned",
  ])
    compare.note("the log of requests without an answer", log.includes(word) ? null : `does not hold ${word}`);
}

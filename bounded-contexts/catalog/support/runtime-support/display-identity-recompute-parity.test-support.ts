import { expect, vi } from "vitest";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import { buildCatalogAliasCandidate, catalogAliasStreamId } from "../../features/alias-equivalence/domain/domain";
import {
  enqueueCatalogItemAliasRecomputeWork,
  enqueueReferenceRecordAliasRecomputeWork,
} from "../../features/alias-equivalence/read-model/alias-recompute";
import { enqueueCatalogItemDisplayIdentityRecomputeWork } from "../../features/catalog-items/read-model/display-identity-recompute";
import {
  all,
  others,
  until,
} from "../../features/source-observations/api/bulk-review-jobs-native-runner-parity.test-support";
import { eventsOf, type Copy, type Pass, type Start } from "./recompute-jobs-native-runner-parity.test-support";
import { createCatalogDisplayIdentityRecomputeRunners } from "./worker-jobs";

const SOURCES = [
  "catalog-item-projection",
  "catalog-field-projection",
  "catalog-display-template-projection",
  "catalog-alias-projection",
] as const;
const LEASE = "job:catalog.display-identity-recompute";
const QUEUES = [
  ["catalog_item_display_identity_recompute_work", "catalog_item_id"],
  ["catalog_item_alias_recompute_work", "catalog_item_id"],
  ["catalog_reference_record_alias_recompute_work", "reference_record_id"],
] as const;
type AliasTarget = "catalog-item" | "reference-record";

const english = (en: string) => ({ defaultLocale: "en", values: { en } });
const item = (id: string) => "catalog.item-" + id;
const created = (id: string, title: string, more: JsonObject = {}) =>
  [
    "catalog.catalog-item.created",
    { itemId: id, languageCode: "en", title: english(title), subtitle: null, description: english(""), ...more },
  ] as const;
const revised = (title: string, more: JsonObject = {}) =>
  [
    "catalog.catalog-item.metadata-revised",
    { languageCode: "en", title: english(title), subtitle: null, description: english(""), ...more },
  ] as const;
const valued = (fieldId: string, value: JsonObject[string]) =>
  ["catalog.catalog-item.field-value-set", { fieldId, value }] as const;
const template = (id: string, more: JsonObject) =>
  [
    [
      "catalog.display-template.created",
      {
        displayTemplateId: id,
        key: "key_" + id,
        name: english(id),
        description: english(""),
        target: { kind: "global" },
        priority: 0,
        titleTemplate: "{item.title}",
        subtitleTemplate: null,
        requiredFieldKeys: [],
        ...more,
      },
    ],
    ["catalog.display-template.published", {}],
  ] as const;
const record = (id: string, typeKey: string, name: string, relationships: JsonObject[] = []) =>
  [
    "catalog.reference-record.created",
    {
      referenceRecordId: id,
      typeKey,
      key: id,
      name: english(name),
      description: english(""),
      attributes: {},
      relationships,
    },
  ] as const;

/** What a pass leaves in a copy, without the ids and times it gives of its own. */
async function kept(db: PgQueryable, but: readonly string[] = []) {
  const rows: Record<string, unknown> = {};
  for (const [table] of QUEUES)
    rows[table] = await all(
      db,
      `SELECT (to_jsonb(w)-ARRAY['available_at','created_at','updated_at','completed_at','last_completed_at','source_recorded_at'])::text AS row,
          CASE WHEN status='pending' THEN round(extract(epoch FROM available_at-updated_at)/60)::int END AS waits,
          completed_at=updated_at AS ended_with_it,to_jsonb(w)->>'last_completed_at' IS NOT NULL AS has_ended
        FROM ${table} w ORDER BY 1`,
    );
  rows.identities = await all(
    db,
    `SELECT (to_jsonb(i)-ARRAY['resolved_at','last_published_at','updated_at'])::text AS row,last_published_at IS NOT NULL AS published,
        (SELECT c.updated_at=i.resolved_at FROM catalog_items c WHERE c.catalog_item_id=i.catalog_item_id) AS as_the_row
      FROM catalog_item_display_identities i WHERE catalog_item_id<>ALL($1::text[]) ORDER BY 1`,
    [but],
  );
  for (const table of ["catalog_admin_catalog_item_list_pages", "catalog_admin_catalog_item_detail_pages"])
    rows[table] = await all(
      db,
      `SELECT (to_jsonb(p)-ARRAY['created_at','updated_at','display_identity_resolved_at'])::text AS row,
          (SELECT c.updated_at=p.display_identity_resolved_at FROM catalog_items c WHERE c.catalog_item_id=p.catalog_item_id) AS as_the_row
        FROM ${table} p WHERE catalog_item_id<>ALL($1::text[]) ORDER BY 1`,
      [but],
    );
  for (const [table, id] of [
    ["catalog_item_resolved_aliases", "catalog_item_id"],
    ["catalog_reference_record_resolved_aliases", "reference_record_id"],
  ])
    rows[table!] = await all(
      db,
      `SELECT (to_jsonb(a)-ARRAY['resolved_at','updated_at'])::text AS row,resolved_at=updated_at AS stored_with_it
        FROM ${table} a WHERE ${id}<>ALL($1::text[]) ORDER BY 1`,
      [but],
    );
  rows.events = (await eventsOf(db, "catalog."))
    .filter((event) => /\.(?:aliases|display-identity)-resolved$/u.test(String(event.event_type)))
    .map((event) => ({
      ...event,
      payload: String(event.payload).replace(
        /"resolvedAt": ?"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z"/u,
        "<resolved at>",
      ),
    }));
  return rows;
}

/** What a target's stream says buyers see, in order. */
const published = async (db: PgQueryable, streamId: string) =>
  (await eventsOf(db, streamId))
    .filter((event) => event.stream_id === streamId)
    .flatMap((event) => {
      const payload = JSON.parse(String(event.payload)) as {
        title: string;
        subtitle: string | null;
        resolutionStatus: string;
        missingTokens?: readonly string[];
        aliasLanguageCode: string;
        aliases: readonly { aliasText: string; broad: boolean }[];
      };
      if (String(event.event_type).endsWith(".display-identity-resolved")) {
        const { title, subtitle, resolutionStatus = "unsaid", missingTokens = [] } = payload;
        return [[title, subtitle ?? "none", resolutionStatus, ...missingTokens].join("/")];
      }
      if (!String(event.event_type).endsWith(".aliases-resolved")) return [];
      const said = payload.aliases.map(({ aliasText, broad }) => aliasText + (broad ? "*" : ""));
      return [payload.aliasLanguageCode + ":" + said.join("+")];
    });

/** How a queue's row stands. */
async function standing(db: PgQueryable, id: string, queue = 0) {
  const [table, column] = QUEUES[queue]!;
  const [row] = await all(
    db,
    `SELECT status,attempts,last_error,to_jsonb(w)->>'postponements' AS postponements,
        CASE WHEN status='pending' THEN round(extract(epoch FROM available_at-updated_at)/60)::int END AS waits
      FROM ${table} w WHERE ${column}=$1`,
    [id],
  );
  if (!row) return "none";
  const parts = [row.status, "after " + row.attempts];
  if (Number(row.postponements) > 0) parts.push("postponed " + row.postponements);
  if (row.waits !== null) parts.push("waits " + row.waits);
  if (row.last_error !== null) parts.push(String(row.last_error));
  return parts.join(", ");
}

export async function displayIdentityRecomputes(
  start: Start,
  copies: Readonly<{ native: Copy; inc: Copy; control: PgTransactionalPool; raw: PgTransactionalPool }>,
  note: (label: string, line: string) => void,
) {
  const { native, inc, control, raw } = copies;
  const both = [native, inc] as const;
  const onBoth = async (sql: string, values: readonly unknown[] = []) => {
    for (const { db } of both) await db.query(sql, values);
  };
  const current = async (but?: string) => {
    for (const copy of both) await copy.sync(SOURCES.filter((source) => source !== but));
  };
  const appended = async (...append: Parameters<Copy["append"]>) => {
    for (const copy of both) await copy.append(...append);
  };
  /** What waits may be taken: also over what the passes themselves published. */
  const due = async () => {
    await current();
    for (const [table] of QUEUES) await onBoth(`UPDATE ${table} SET available_at=now() WHERE status='pending'`);
  };
  const queued = async (...ids: string[]) => {
    for (const { db } of both) await enqueueCatalogItemDisplayIdentityRecomputeWork(db, ids, "manual-backfill");
    await due();
  };
  const pass = (owner?: string): Pass => start({ job: "identities", ...(owner ? { owner } : {}) });

  /** The worker's own job over a copy: what it logged, and whether it threw. */
  const incumbent = async (copy: Copy) => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const [runner] = createCatalogDisplayIdentityRecomputeRunners({
      services: { catalog: copy.services },
      config: { catalogDisplayIdentityRecomputeEnabled: true },
      controlPlane: { claimScheduledRunner: async () => true, recordScheduledRunnerCompleted: async () => undefined },
      logger,
      runtime: { projectionGroups: copy.groups() },
    } as never);
    const threw = await runner!.runOnce().then(
      () => false,
      () => true,
    );
    type Counts = Record<
      "selected" | "processed" | "changed" | "missing" | "postponed" | "failed" | "newFailures",
      number
    >;
    const [, logged] = logger.info.mock.calls.at(-1) as [
      string,
      {
        health: { held: { reason: string } | null };
        result?: Counts & { itemAliases: Counts; referenceRecordAliases: Counts };
      },
    ];
    if (!logged.result) return `ran ${logged.health.held!.reason.split("; ").length} 0 0 failed 0`;
    const { itemAliases, referenceRecordAliases, ...items } = logged.result;
    const claimed = items.processed + items.missing + items.postponed + items.failed;
    const batches = [{ ...items, selected: claimed }, itemAliases, referenceRecordAliases];
    const of = (count: (batch: Counts) => number) => batches.reduce((sum, batch) => sum + count(batch), 0);
    const failures = of((batch) => batch.newFailures);
    expect(threw).toBe(failures > 0);
    return `ran ${of((b) => b.selected)} ${of((b) => b.processed + b.missing)} ${of((b) => b.changed)} failed ${failures}`;
  };
  const same = async (label: string, ...but: string[]) =>
    expect(await kept(native.db, but), label).toEqual(await kept(inc.db, but));
  /** One pass of each, which must do and leave the same but for the stored words of `but`. */
  const agreed = async (label: string, ...but: string[]) => {
    const ran = await pass().receipt();
    expect(ran, label).toBe(await incumbent(inc));
    note(label, ran);
    await same(label, ...but);
  };
  const told = new Map<string, number>();
  /** What the stream says since it was asked last. */
  const says = async (label: string, streamId: string) => {
    const all = await published(native.db, streamId);
    note(label, all.slice(told.get(streamId) ?? 0).join(", ") || "nothing new");
    told.set(streamId, all.length);
  };
  const stands = async (label: string, id: string, queue = 0) => note(label, await standing(native.db, id, queue));

  // a: the first words of items, and none again while they say the same.
  for (const [id, key] of [
    ["f_name", "card-name"],
    ["f_number", "card-number"],
    ["f_rarity", "rarity"],
    ["f_set", "expansion"],
  ] as const)
    await appended(
      "catalog.field-" + id,
      [
        "catalog.field.created",
        {
          fieldId: id,
          key,
          name: english(key),
          description: english(""),
          valueType: "string",
          behavior: { filterable: false, searchable: false, sortable: false },
        },
      ],
      ["catalog.field.activated", {}],
    );
  await appended("catalog.reference-record-ref_series", record("ref_series", "series", "Original"));
  await appended(
    "catalog.reference-record-ref_set",
    record("ref_set", "expansion", "Base Set", [{ relationshipType: "series", referenceId: "ref_series" }]),
  );
  await appended(
    "catalog.display-template-t_card",
    ...template("t_card", {
      target: { kind: "blueprint", id: "bp_card" },
      titleTemplate: "{field.card-name}[ {field.card-number}]",
      subtitleTemplate: "{reference.expansion.name}[ {field.rarity}]",
      requiredFieldKeys: ["card-name", "expansion"],
    }),
  );
  await appended(
    item("i_card"),
    created("i_card", "Imported words"),
    ["catalog.catalog-item.blueprint-assigned", { blueprintId: "bp_card" }],
    valued("f_name", " Charizard "),
    valued("f_number", 4),
    valued("f_set", { referenceId: "ref_set" }),
  );
  await appended(item("i_partly"), created("i_partly", "Partly known", { subtitle: english(" A subtitle ") }), [
    "catalog.catalog-item.blueprint-assigned",
    { blueprintId: "bp_card" },
  ]);
  await appended(item("i_plain"), created("i_plain", "Plain", { languageCode: "ja" }));
  await agreed("a-behind-all");
  await current();
  await agreed("a-nothing-queued");
  const first = ["i_card", "i_partly", "i_plain"];
  for (const { db } of both) await enqueueCatalogItemDisplayIdentityRecomputeWork(db, first, "catalog-item-changed");
  await agreed("a-not-due-yet");
  await due();
  await agreed("a-first");
  for (const id of first) await says("a-first-" + id, item(id));
  await stands("a-first-stands", "i_card");
  await queued(...first);
  await agreed("a-again");

  // b: what a buyer reads decides.
  await appended(item("i_card"), valued("f_other", "not shown"));
  await current();
  await queued("i_card");
  await agreed("b-other-inputs");
  await appended(item("i_card"), valued("f_rarity", "Rare Holo"));
  await appended(item("i_plain"), revised(" Plain \u00a0", { languageCode: "ja", subtitle: english("  ") }));
  await current();
  await queued("i_card", "i_plain");
  await agreed("b-other-words");
  await says("b-other-words-i_card", item("i_card"));
  await onBoth(
    "UPDATE catalog_item_display_identities SET last_published_display_identity_hash='other' WHERE catalog_item_id='i_card'",
  );
  await queued("i_card");
  await agreed("b-other-hash");
  await appended(item("i_plain"), [
    "catalog.catalog-item.display-identity-resolved",
    { catalogItemId: "i_plain", languageCode: "ja", title: "Of another", subtitle: null },
  ]);
  await current();
  await queued("i_plain");
  await agreed("b-other-public-words");
  await says("b-other-public-words-i_plain", item("i_plain"));

  // c: rows that are not as new as their stream, and items without one.
  const versioned = (id: string, by: number) =>
    onBoth("UPDATE catalog_items SET source_stream_version=source_stream_version+$2::int WHERE catalog_item_id=$1", [
      id,
      by,
    ]);
  await appended(item("i_plain"), revised("Plainer", { languageCode: "ja" }));
  await current();
  await versioned("i_plain", -1);
  await queued("i_plain");
  await agreed("c-behind");
  await stands("c-behind-stands", "i_plain");
  await onBoth(
    "UPDATE catalog_item_display_identity_recompute_work SET postponements=14,attempts=3,last_error='before' WHERE catalog_item_id='i_plain'",
  );
  await due();
  await agreed("c-behind-the-15th");
  await stands("c-behind-the-15th-stands", "i_plain");
  await due();
  await agreed("c-behind-too-often");
  await stands("c-behind-too-often-stands", "i_plain");
  await due();
  await agreed("c-behind-too-often-again");
  await versioned("i_plain", 1);
  await due();
  await agreed("c-caught-up");
  await stands("c-caught-up-stands", "i_plain");
  await appended(item("i_plain"), revised("Plainest", { languageCode: "ja" }));
  await current();
  await onBoth("UPDATE catalog_items SET source_stream_version=0,title='An old row' WHERE catalog_item_id='i_plain'");
  await queued("i_plain");
  // Its pages have a newer row, so what the pass did is taken back until they agree.
  note("c-pages-ahead", await pass().receipt());
  expect(await incumbent(inc)).toBe("ran 1 0 0 failed 1");
  await stands("c-pages-ahead-stands", "i_plain");
  expect(await standing(inc.db, "i_plain")).toBe(await standing(native.db, "i_plain"));
  await says("c-pages-ahead-says", item("i_plain"));
  for (const page of ["catalog_admin_catalog_item_list_pages", "catalog_admin_catalog_item_detail_pages"])
    await onBoth(`UPDATE ${page} SET source_stream_version=0 WHERE catalog_item_id='i_plain'`);
  await due();
  note("c-row-without-a-version", await pass().receipt());
  expect(await incumbent(inc)).toBe("ran 1 1 0 failed 0");
  await same("c-row-without-a-version");
  await says("c-says", item("i_plain"));
  await onBoth("INSERT INTO catalog_items (catalog_item_id,status,title) VALUES ('i_unmade','draft','Unmade')");
  await queued("i_unmade");
  await agreed("c-not-created", "i_unmade");
  await stands("c-not-created-stands", "i_unmade");
  await onBoth("DELETE FROM catalog_items WHERE catalog_item_id='i_unmade'");
  await onBoth(
    "ALTER TABLE catalog_item_display_identity_recompute_work DROP CONSTRAINT IF EXISTS catalog_item_display_identity_recompute_wo_catalog_item_id_fkey",
  );
  await queued("i_gone");
  await agreed("c-gone");

  // d: what a fact may not say, and how long a failure waits.
  await appended(item("i_odd"), created("i_odd", "Odd"));
  await current();
  const rowOf = (set: string) => onBoth(`UPDATE catalog_items SET ${set} WHERE catalog_item_id='i_odd'`);
  await rowOf("language_code='jp'");
  await queued("i_odd");
  for (const attempts of [0, 1, 7, 8, 5000]) {
    await onBoth("UPDATE catalog_item_display_identity_recompute_work SET attempts=$1 WHERE catalog_item_id='i_odd'", [
      attempts,
    ]);
    await due();
    await agreed("d-refused-" + attempts, "i_odd");
    await stands(`d-refused-${attempts}-stands`, "i_odd");
  }
  for (const [label, set] of [
    ["d-no-language", "language_code='not a language'"],
    ["d-no-title", "language_code='en',title='\u00a0'"],
    ["d-regional", "language_code='ZH-hant-tw',title='Odd'"],
  ] as const) {
    await rowOf(set);
    await queued("i_odd");
    await agreed(label, "i_odd");
    await stands(label + "-stands", "i_odd");
  }
  await says("d-says", item("i_odd"));

  // e: nothing is published while a projection is not current. The aliases wait too.
  await queued("i_card");
  for (const source of SOURCES) {
    await appended(item("other"), ["catalog.catalog-item.noted", { note: source }]);
    await current(source);
    await agreed("e-behind-" + source, "i_odd");
  }
  await current();
  await agreed("e-current", "i_odd");
  await onBoth("DELETE FROM catalog_item_display_identities WHERE catalog_item_id='i_odd'");
  await rowOf("language_code='en'");
  await queued("i_odd");
  await agreed("e-odd-anew");

  // f: claims of others.
  await queued("i_card", "i_plain");
  await onBoth(
    `UPDATE catalog_item_display_identity_recompute_work SET status='running',attempts=1,
        updated_at=now()-CASE catalog_item_id WHEN 'i_card' THEN interval '16 minutes' ELSE interval '14 minutes' END
      WHERE catalog_item_id IN ('i_card','i_plain')`,
  );
  await agreed("f-claimed");
  await stands("f-expired", "i_card");
  await stands("f-running", "i_plain");
  await onBoth(
    "UPDATE catalog_item_display_identity_recompute_work SET status='completed' WHERE catalog_item_id='i_plain'",
  );

  // g: aliases, of items and of Reference Records.
  const alias = async (kind: AliasTarget, targetId: string, aliasText: string, aliasLanguageCode = "fr") => {
    const candidate = buildCatalogAliasCandidate({
      target: { kind, targetId, targetKey: "name" },
      aliasText,
      aliasLanguageCode,
      aliasType: kind === "catalog-item" ? "official-equivalent" : "set-equivalent",
      confidence: "exact",
      reviewStatus: "auto-accepted",
      provenance: {
        providerKey: "tcgdex",
        observationId: "obs_1",
        sourceCategory: "provider-same-id-localized-endpoint",
        sourceProfileKey: "pokemon-tcg",
        sourceProfileVersion: "2026.06.03",
        mappingFingerprint: "fp-1",
      },
      evidence: {},
    });
    for (const { services } of both)
      await services.catalogAliases.catalogAliasCommandHandler({
        streamId: catalogAliasStreamId(candidate.aliasHash),
        command: { type: "ProposeCatalogAlias", candidate, actor: "system" },
        context: others,
      });
    return candidate.aliasHash;
  };
  const revoked = async (aliasHash: string) => {
    for (const { services } of both)
      await services.catalogAliases.catalogAliasCommandHandler({
        streamId: catalogAliasStreamId(aliasHash),
        command: { type: "RevokeCatalogAlias", actor: "usr_1", reason: "evidence changed" },
        context: others,
      });
  };
  const aliasesQueued = async (items: readonly string[], records: readonly string[] = []) => {
    await current();
    for (const { db } of both) {
      await enqueueCatalogItemAliasRecomputeWork(db, items, "repair");
      await enqueueReferenceRecordAliasRecomputeWork(db, records, "repair");
    }
  };
  const dracaufeu = await alias("catalog-item", "i_card", "Dracaufeu");
  await alias("catalog-item", "i_card", "Dracaufeu ex");
  await alias("catalog-item", "i_card", "Glurak", "de");
  await alias("catalog-item", "i_card", "\u5674\u706b\u9f8d", "zh-TW");
  await alias("catalog-item", "i_plain", "Dracaufeu");
  await alias("catalog-item", "i_plain", "Plain", "en");
  await alias("catalog-item", "i_partly", "Known in part", "en");
  const base = await alias("reference-record", "ref_set", "Set de base");
  await alias("reference-record", "ref_set", "\u57fa\u672c\u7cfb\u5217", "zh-TW");
  await current();
  await agreed("g-first");
  await says("g-first-i_card", item("i_card"));
  await says("g-first-i_plain", item("i_plain"));
  await says("g-first-ref_set", "catalog.reference-record-ref_set");
  await stands("g-first-stands", "i_card", 1);
  await aliasesQueued(["i_card", "i_plain"], ["ref_set"]);
  await agreed("g-again");
  await revoked(dracaufeu);
  await revoked(base);
  await current();
  await agreed("g-revoked");
  await says("g-revoked-i_card", item("i_card"));
  await says("g-revoked-ref_set", "catalog.reference-record-ref_set");
  // An English name of an item is part of its words.
  await queued("i_card", "i_plain", "i_partly");
  await agreed("g-named");
  await says("g-named-i_partly", item("i_partly"));
  await appended(item("i_removed"), created("i_removed", "Removed"));
  await alias("catalog-item", "i_removed", "Retir\u00e9");
  await appended(item("i_removed"), ["catalog.catalog-item.draft-removed", {}]);
  await appended("catalog.reference-record-ref_unmade", ["catalog.reference-record.archived", {}]);
  await alias("reference-record", "ref_unmade", "Sans d\u00e9but");
  await current();
  await aliasesQueued(["i_unknown"], ["ref_unknown"]);
  await agreed("g-without-a-target", "ref_unmade");
  await stands("g-without-a-target-stands", "ref_unmade", 2);
  await says("g-without-a-target-says", item("i_removed"));
  await onBoth("DELETE FROM catalog_reference_record_alias_recompute_work WHERE reference_record_id='ref_unmade'");
  await onBoth("DELETE FROM catalog_reference_record_resolved_aliases WHERE reference_record_id='ref_unmade'");
  const glurak = "catalog_item_id='i_card' AND normalized_alias_text='glurak'";
  const [named] = await all(native.db, `SELECT alias_hash FROM catalog_item_aliases WHERE ${glurak}`);
  for (const [label, to, back] of [
    ["g-no-text", "alias_text=' '", "alias_text='Glurak'"],
    ["g-no-hash", "alias_hash=' '", `alias_hash='${String(named!.alias_hash)}'`],
    ["g-no-language", "alias_language_code='jp'", "alias_language_code='de'"],
  ] as const) {
    await onBoth(`UPDATE catalog_item_aliases SET ${to} WHERE ${glurak}`);
    await aliasesQueued(["i_card"]);
    await agreed(label, "i_card");
    await stands(label + "-stands", "i_card", 1);
    await onBoth(`UPDATE catalog_item_aliases SET ${back} WHERE ${glurak}`);
    await due();
    await agreed(label + "-mended");
  }
  await onBoth(
    `UPDATE catalog_item_alias_recompute_work SET status='running',
        updated_at=now()-CASE catalog_item_id WHEN 'i_card' THEN interval '16 minutes' ELSE interval '14 minutes' END
      WHERE catalog_item_id IN ('i_card','i_plain')`,
  );
  await agreed("g-claimed");
  await onBoth("UPDATE catalog_item_alias_recompute_work SET status='completed'");

  // h: as many as a pass takes, and as long as it goes on.
  const gone = Array.from({ length: 53 }, (_, n) => "absent_" + String(n + 1).padStart(3, "0"));
  /** Passes over both until all of `gone` had a turn: fifty in one, unless its time was over. */
  const limited = async (label: string) => {
    for (const copy of both) {
      let [left, passes] = [gone.length, 0];
      for (; left > 0 && passes < 53; passes += 1) {
        const began = performance.now();
        const ran = copy === native ? await pass().receipt() : await incumbent(copy);
        const took = performance.now() - began;
        const claimed = Number(/^ran (\d+) \1 0 failed 0$/u.exec(ran)?.[1]);
        expect(claimed, `${label}: ${ran}`).toBeGreaterThan(0);
        if (took < 2_000) expect(claimed, label).toBe(Math.min(left, 50));
        else expect(claimed, label).toBeLessThanOrEqual(50);
        left -= claimed;
      }
      expect(passes, label).toBeGreaterThan(1);
      note(`${label}-${copy === native ? "native" : "incumbent"}`, `${left} left`);
    }
    await same(label);
  };
  await queued(...gone);
  await limited("h-limit");
  await aliasesQueued(gone);
  await limited("h-limit-of-aliases");
  const many = Array.from({ length: 16 }, (_, n) => "m_" + String(n + 1).padStart(3, "0"));
  for (const id of many) await appended(item(id), created(id, "Many " + id));
  await current();
  await onBoth(
    `CREATE FUNCTION slow() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.4); RETURN NEW; END $$`,
  );
  await onBoth(
    `CREATE TRIGGER slow BEFORE INSERT ON event_store_events FOR EACH ROW WHEN (NEW.event_type LIKE '%.display-identity-resolved') EXECUTE FUNCTION slow()`,
  );
  await queued(...many);
  for (const copy of both) {
    const ran = copy === native ? await pass().receipt() : await incumbent(copy);
    const [, claimed, ended, told] = /^ran (\d+) (\d+) (\d+) failed 0$/u.exec(ran)!;
    note(copy === native ? "h-time-native" : "h-time-incumbent", String(claimed === ended && ended === told));
    // How many fit in its time depends on the machine. It is never all of them.
    expect(Number(claimed)).toBeGreaterThan(1);
    expect(Number(claimed)).toBeLessThan(14);
  }
  await onBoth("DROP TRIGGER slow ON event_store_events; DROP FUNCTION slow()");
  // Each goes on with what the other left.
  await current();
  expect(await incumbent(native)).toMatch(/^ran (\d+) \1 \1 failed 0$/u);
  await current();
  expect(await pass().receipt()).toBe("ran 0 0 0 failed 0");
  await incumbent(inc);
  await same("h");

  // i: what others do while a target is worked out.
  const locked = () =>
    until("a waiting statement", async () => {
      const waiting = await raw.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock'");
      return waiting.rows.length > 0;
    });
  const run = (copy: Copy) => (copy === native ? pass().receipt() : incumbent(copy));
  /** A pass over a copy that waits for `lock`, and what is done before it goes on. */
  const during = async (copy: Copy, lock: string, then: (db: PgQueryable) => Promise<unknown>) => {
    const client = await copy.db.connect();
    try {
      await client.query("BEGIN");
      await client.query(lock);
      const running = run(copy);
      await locked();
      await then(client);
      await client.query("COMMIT");
      return await running;
    } finally {
      client.release();
    }
  };
  const moved = (streamId: string) => (db: PgQueryable) =>
    db.query(
      `WITH moved AS (UPDATE event_store_streams SET current_version=current_version+1 WHERE stream_id=$1 RETURNING current_version)
        INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,occurred_at,recorded_at,performed_by_user_id,for_account_id)
        SELECT 'evt_' || upper(substr(md5($1 || moved.current_version),1,26)),$1,moved.current_version,e.tenant_id,e.stream_context_name,e.stream_category,'catalog.catalog-item.tags-set','{"tags":["raced"]}',e.recorded_at,e.recorded_at,'usr_other','acc_other'
          FROM moved JOIN event_store_events e ON e.stream_id=$1 AND e.stream_version=moved.current_version-1`,
      [streamId],
    );
  const stream = `SELECT 1 FROM event_store_streams WHERE stream_id='${item("i_card")}' FOR UPDATE`;
  const raced = async (label: string, queue: number) => {
    const ran = await during(native, stream, moved(item("i_card")));
    expect(ran, label).toBe(await during(inc, stream, moved(item("i_card"))));
    note(label, ran);
    await stands(label + "-stands", "i_card", queue);
    await same(label, "i_card");
    await current();
    await due();
    await agreed(label + "-next");
    await says(label + "-says", item("i_card"));
  };
  await appended(item("i_card"), valued("f_number", 5));
  await current();
  await queued("i_card");
  await raced("i-moved", 0);
  await alias("catalog-item", "i_card", "Lizardon", "ja");
  await alias("reference-record", "ref_set", "Grundset", "de");
  await current();
  await raced("i-moved-aliases", 1);
  // Put back 15 times before, it fails and says so.
  await appended(item("i_card"), valued("f_number", 6));
  await current();
  await queued("i_card");
  await onBoth(
    "UPDATE catalog_item_display_identity_recompute_work SET postponements=15 WHERE catalog_item_id='i_card'",
  );
  note("i-moved-too-often", await during(native, stream, moved(item("i_card"))));
  expect(await during(inc, stream, moved(item("i_card")))).toBe("ran 1 0 0 failed 1");
  await stands("i-moved-too-often-stands", "i_card");
  expect(await standing(inc.db, "i_card")).toMatch(
    /^pending, after 1, postponed 15, waits 1, Postponed too many times: /u,
  );
  await onBoth(
    "UPDATE catalog_item_display_identity_recompute_work SET last_error=NULL WHERE catalog_item_id='i_card'",
  );
  await current();
  await due();
  await agreed("i-moved-too-often-next");
  // Queued again while it is worked out: whoever takes it next publishes.
  await appended(item("i_card"), valued("f_number", 7));
  await current();
  await queued("i_card");
  const again = (db: PgQueryable) => enqueueCatalogItemDisplayIdentityRecomputeWork(db, ["i_card"], "field-changed");
  for (const copy of both)
    note(
      copy === native ? "i-queued-again" : "i-queued-again-incumbent",
      await during(copy, "LOCK TABLE catalog_display_templates IN ACCESS EXCLUSIVE MODE", again),
    );
  await stands("i-queued-again-stands", "i_card");
  await says("i-queued-again-says", item("i_card"));
  await same("i-queued-again", "i_card");
  await due();
  await agreed("i-queued-again-next");
  await alias("catalog-item", "i_card", "Charizard f", "fi");
  await current();
  const aliasAgain = (db: PgQueryable) => enqueueCatalogItemAliasRecomputeWork(db, ["i_card"], "repair");
  for (const copy of both)
    note(
      copy === native ? "i-alias-queued-again" : "i-alias-queued-again-incumbent",
      await during(copy, "LOCK TABLE catalog_item_aliases IN ACCESS EXCLUSIVE MODE", aliasAgain),
    );
  await says("i-alias-queued-again-says", item("i_card"));
  await same("i-alias-queued-again");

  // j: a lost lease, a second worker and a killed one.
  let ending: Promise<string> | undefined;
  const stuck = async (number: number, then: (running: Pass) => Promise<void>) => {
    await appended(item("i_card"), valued("f_number", number));
    await current();
    await queued("i_card");
    const client = await native.db.connect();
    try {
      await client.query("BEGIN");
      await client.query(stream);
      const running = pass();
      await locked();
      await then(running);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  };
  const left = async (label: string) => {
    await until("the end of its session", async () => {
      const open = await raw.query("SELECT 1 FROM pg_stat_activity WHERE usename='recompute_target_writer'");
      return open.rows.length === 0;
    });
    await stands(label + "-stands", "i_card");
    await says(label + "-says", item("i_card"));
    await control.query("DELETE FROM platform_control_leases");
    note(label + "-too-early", await pass().receipt());
    await onBoth(
      "UPDATE catalog_item_display_identity_recompute_work SET updated_at=now()-interval '16 minutes' WHERE status='running'",
    );
  };
  await stuck(11, async (running) => {
    await control.query(
      "UPDATE platform_control_leases SET owner_id='another',fencing_token=fencing_token+1 WHERE lease_name=$1",
      [LEASE],
    );
    ending = running.receipt();
    await new Promise((resolve) => setTimeout(resolve, 6_000));
  });
  note("j-lease", await ending!);
  await left("j-lease");
  note("j-lease-next", await pass().receipt());
  await stuck(12, async (running) => {
    note("j-second", await pass("second-worker").receipt());
    ending = running.receipt();
  });
  note("j-first", await ending!);
  await stuck(13, async (running) => running.crash());
  await left("j-killed");
  note("j-killed-next-by-the-incumbent", await incumbent(native));
  await says("j-says", item("i_card"));
}

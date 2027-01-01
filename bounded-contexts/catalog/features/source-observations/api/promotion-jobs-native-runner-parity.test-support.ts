import { createRequire } from "node:module";
import sharp from "sharp";
import { expect, vi } from "vitest";
import { drainLocalProjectionHandlerSets } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import {
  createPostgresEventStore,
  createPostgresProjectionStore,
  ownerPredicateKey,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import type { CatalogRuntimeDeps } from "../../../support/authoring-support/runtime-support";
import { seedCatalogDatabase } from "../../../support/authoring-support/seed";
import type { CatalogItemId } from "../../../ids";
import type { LocalizedTextMap } from "../../../support/runtime-support/common";
import tcgdexCard from "./__fixtures__/tcgdex/normal.json";
import {
  all,
  counts,
  disturbances,
  drained,
  JOB_EVENTS,
  JOBS,
  jobs,
  lane,
  mirrored,
  others,
  roles,
  schemas,
  servicesOf,
  setup,
  startPictures,
  told,
  under,
  UNITS,
  units,
  withProbe,
  worked,
  type Answer,
  type configuration,
  type Pass,
  type ProbeInput,
} from "./bulk-review-jobs-native-runner-parity.test-support";
import { createCatalogIntegrationRolloutControlPolicyFromEnv } from "./governance/catalog-integration-rollout-controls";
import {
  createPostgresPromotionTargetExclusion,
  type PromotionTargetPlan,
} from "./promotion/promotion-target-exclusion";
import { sourceObservationTargetId } from "./promotion/promotion-target-identity";
import {
  normalizeCatalogProviderSourceObservation,
  type CatalogProviderSourceObservationInput,
} from "./promotion/provider-source-observation-normalizer";
import type { CatalogProviderExecutableMappingContract } from "./providers/provider-integration-mapping-contract";
import { scrydexLorcanaCardPrintSourceObservationMappingContract } from "./providers/scrydex/lorcana-executable-mapping-contract";
import { createSourceObservationRuntime } from "./runtime";
import {
  loadCatalogItemPromotionProfile,
  previewCatalogItemPromotionPlan,
  requireCatalogItemPromotionObservation,
  requireCatalogPromotionProfileVersion,
  requireSourceObservationMappingContract,
} from "./source-observation-promotion-execution";
import { sourceObservationStreamId } from "./source-observation-stream-identity";
import { reserveKeys, stepwisePromotionSession } from "../tests/stepwise-promotion-session";
import { tcgdexPokemonCardSourceObservationMappingContract } from "./tcgdex-executable-mapping-contract";

export const AT = "2026-10-11T00:00:00.000Z";
export const actor = { userId: "usr_other", accountId: "acc_other" };
export const english = (text: string): LocalizedTextMap => ({ defaultLocale: "en", values: { en: text } });
/** The libvips that sharp loads, which the native side makes its pictures with too. */
const library = () =>
  createRequire(createRequire(import.meta.url).resolve("sharp")).resolve(
    `@img/sharp-libvips-linux-${process.arch}/binary`,
  );
/** A picture that is not the one of any other tone. */
export const drawn = (tone: number, format: "jpeg" | "png" | "webp" = "png", width = 745, height = 1040) => {
  const pixels = Buffer.alloc(width * height * 3);
  for (let at = 0; at < pixels.length; at++) pixels[at] = (at * tone + (at >> 9)) % 251;
  return sharp(pixels, { raw: { width, height, channels: 3 } })
    .toFormat(format)
    .toBuffer();
};
export type Identity = Pick<CatalogProviderExecutableMappingContract, "providerKey" | "profileVersion" | "profileKey">;

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const madeAt = (ulid: string) => [...ulid.slice(0, 10)].reduce((ms, char) => ms * 32 + CROCKFORD.indexOf(char), 0);

/**
 * What both runtimes wrote since then, with every id and time they made themselves in the order it is first named.
 * `hashes` is for plans over records that the promotion itself makes, whose ids a plan's fingerprint covers.
 */
function canonical(since: number, hashes: boolean) {
  const named = new Map<string, string>();
  const name = (kind: string, made: string) => {
    const known = named.get(made) ?? `${kind}#${named.size}`;
    named.set(made, known);
    return known;
  };
  return <Row>(row: Row): Row =>
    JSON.parse(
      JSON.stringify(row)
        .replace(/([a-z]+)_([0-9A-HJKMNP-TV-Z]{26})/gu, (id, kind: string, ulid: string) =>
          madeAt(ulid) >= since ? name(kind, id) : id,
        )
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gu, (id) => name("uuid", id))
        .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/gu, (at) => (Date.parse(at) >= since ? "now" : at))
        .replace(/(sha256:)?[0-9a-f]{64}/gu, (hash) => (hashes ? name("sha256", hash) : hash)),
    ) as Row;
}

export const EVENTS = `SELECT stream_id,stream_version,event_type,payload,metadata,tenant_id,stream_context_name,stream_category,
    performed_by_user_id,for_account_id,trace_id,span_id,parent_span_id,trace_state,occurred_at=recorded_at AS one_time,
    event_id~'^evt_[0-9A-HJKMNP-TV-Z]{26}$' AS minted
  FROM event_store_events WHERE global_position>$1 ORDER BY global_position`;
const HEADS = `SELECT s.stream_id,s.current_version,s.updated_at=e.recorded_at AS moved_with_event FROM event_store_streams s
  LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version
  WHERE s.stream_id IN (SELECT stream_id FROM event_store_events WHERE global_position>$1) ORDER BY e.global_position`;
/** What an Item's change of category leaves, and in Marketplace of the requests that had reserved it. */
const owned = async (db: PgQueryable, marketplace: PgQueryable) => [
  await all(
    db,
    "SELECT reservation_id,owner_stream_id,status,release_status,released_at>created_at AS released FROM event_owner_stream_reservations ORDER BY 1",
  ),
  await all(
    db,
    "SELECT owner_stream_id,generation,status,affected_reservation_ids,updated_at>now()-interval '10 minutes' AS recent FROM event_owner_stream_invalidations ORDER BY 1",
  ),
  await all(
    marketplace,
    "SELECT request_id,status,binding,updated_at>created_at AS moved FROM event_request_terminals ORDER BY 1",
  ),
];
/** The other names that observations found, by what they are said to be of. */
const named = (db: PgQueryable) =>
  all(
    db,
    `SELECT to_jsonb(found)-'first_observed_at'-'updated_at' AS found,date_trunc('milliseconds',updated_at)=updated_at AS whole,
        to_char(first_observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS first_observed_at,
        to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated_at
      FROM catalog_source_observation_alias_candidates found ORDER BY alias_hash`,
  );
const COMPARED = [
  "event_store_events",
  "event_store_streams",
  "event_owner_stream_invalidations",
  "event_owner_stream_reservations",
  "catalog_source_observation_alias_candidates",
];

/** Where a lane has its jobs, and where its fixture has the native one's copy and the incumbent's. */
export const BULK = {
  name: lane,
  tables: { jobs: JOBS, events: JOB_EVENTS, units: UNITS },
  copies: [schemas[0], schemas[3]] as readonly [string, string],
  role: roles[0] as string,
};

type Fixture = NonNullable<ReturnType<typeof configuration>>;

/** Whose pictures each side asks for and keeps. */
export async function startSides() {
  const answers = new Map<string, Answer>();
  const [ofNative, ofIncumbent] = [await startPictures(answers), await startPictures(answers)];
  return { answers, ofNative, ofIncumbent };
}

/** What the cases of a kind of promotion are made of and gone through with, over what Catalog is seeded with. */
export async function made(
  config: Pick<Fixture, "maker">,
  raw: PgTransactionalPool,
  { native, control, terminals, inc, otherControl, otherTerminals }: Awaited<ReturnType<typeof setup>>,
  { answers, ofNative, ofIncumbent }: Awaited<ReturnType<typeof startSides>>,
  start: (input?: ProbeInput) => Pass,
  receipts: string[],
  { name: laneName, tables, copies, role, pending }: typeof BULK & { pending?: string } = BULK,
) {
  await seedCatalogDatabase(inc, undefined, { enabledDataProfiles: ["catalog-integration-bootstrap"] });
  const servicesUnder = (
    settings: Readonly<Record<string, string>> = {},
    catalogAssetStorage?: typeof ofIncumbent.storage,
  ) => under(settings, () => servicesOf(inc, { pricingPredicateConsumerPool: otherTerminals, catalogAssetStorage }));
  const services = servicesUnder();
  const picturing = servicesUnder({}, ofIncumbent.storage);
  const studio = ofNative.studio(config.maker, library());
  const { copy, elsewhere, plainly } = await mirrored(raw, inc, copies);
  /** Its rows as its own events leave them. */
  const project = () => drainLocalProjectionHandlerSets("catalog", inc, services.projectors);
  const store = createPostgresEventStore({ pool: inc });
  const version = async (identity: Identity) => {
    const found = (await services.providerIntegrationProfiles.listProfileVersions(identity.providerKey)).find(
      ({ profileKey, profileVersion }) =>
        profileKey === identity.profileKey && profileVersion === identity.profileVersion,
    );
    if (!found) throw new Error(`no seeded profile ${identity.providerKey}/${identity.profileKey}`);
    return found;
  };
  const keep = async (observation: CatalogProviderSourceObservationInput) => {
    await services.sourceObservations.commandHandler({
      streamId: sourceObservationStreamId(observation.observationId),
      command: { type: "RecordSourceObservation", ...observation },
      context: others,
    });
    await drainLocalProjectionHandlerSets("catalog", inc, services.sourceObservations.projectors);
    return observation.observationId;
  };
  const mapped = async (identity: Identity, payload: unknown) => {
    const { observation, diagnostics } = normalizeCatalogProviderSourceObservation({
      contract: requireSourceObservationMappingContract(await version(identity)),
      payload: payload as never,
      observedAt: AT,
    });
    if (diagnostics.length > 0 || !observation) throw new Error("a fixture card was not mapped");
    return keep(observation);
  };
  /** A Pokemon card of the checked-in fixture's set, without a picture. */
  const pokemon = (id: string, number: string, given: Record<string, unknown> = {}) =>
    mapped(tcgdexPokemonCardSourceObservationMappingContract, {
      ...tcgdexCard,
      card: { ...tcgdexCard.card, localId: number },
      mergeIdentity: { ...tcgdexCard.mergeIdentity, cardNumber: number },
      catalogHashMaterial: { ...tcgdexCard.catalogHashMaterial, id: `${tcgdexCard.mergeIdentity.setId}-${number}` },
      observationId: id,
      externalKey: id,
      sourceUrl: "https://fixture.invalid/" + id,
      externalCatalogItemReferences: [{ providerKey: "tcgplayer", externalKey: "product:synthetic-" + id }],
      ...given,
    });
  const lorcana = (number: number, tcgplayer: number | null, imageUrls?: readonly string[], code = "SYN24") =>
    mapped(scrydexLorcanaCardPrintSourceObservationMappingContract, {
      sourceUrl: "https://fixture.invalid/lorcana/" + number,
      card: {
        id: "synthetic-" + number,
        name: "Synthetic Lorcana Card " + number,
        number,
        printed_number: number + "/SYN",
        language: "English",
        language_code: "EN",
        rarity: "Common",
        ink_types: ["Amber"],
        tcgplayer_id: tcgplayer,
        ...(imageUrls && { imageUrls }),
        expansion: { id: code, code, name: code === "SYN24" ? "Synthetic Collection" : "Collection " + code },
      },
    });
  /** What a case calls what it is over. */
  const labels = new Map<string, string>();
  const called = (id: unknown) => labels.get(String(id)) ?? String(id);
  /**
   * The incumbent as a worker that dies right after it appended an event of one kind, right before it would, right
   * after it took hold of an Item, or after so many commands or the one of a type: an earlier release stored what each
   * did before the next one, and with none only the plan is there. `plan` is one that an earlier release made, which it goes by instead.
   */
  const interrupted = ({
    after,
    before,
    held = false,
    commands,
    plan,
  }: {
    after?: string;
    before?: string;
    held?: boolean;
    commands?: number | string;
    plan?: PromotionTargetPlan;
  }) => {
    const lost = () => new Error("Lost lease (fixture)");
    const has = (append: { events: readonly { eventType: string }[] }, type?: string) =>
      append.events.some(({ eventType }) => eventType === "catalog." + type);
    const eventStore = {
      ...store,
      async appendToStream(append: Parameters<typeof store.appendToStream>[0]) {
        if (has(append, before)) throw lost();
        const appended = await store.appendToStream(append);
        if (has(append, after)) throw lost();
        return appended;
      },
    } as typeof store;
    const exclusion = createPostgresPromotionTargetExclusion({ pool: inc, eventStore: store });
    const deps = {
      db: inc,
      eventStore,
      checkpointStore: createPostgresProjectionStore({ db: inc }),
      assetStorage: ofIncumbent.storage,
      promotionTargetExclusion: {
        ...exclusion,
        async acquire(request: Parameters<typeof exclusion.acquire>[0]) {
          const session = await reserveKeys(await exclusion.acquire(request), request.context);
          if (held) throw lost();
          const stopping = {
            ...session,
            preparePlan: (made: PromotionTargetPlan) => session.preparePlan(plan ?? made),
            async applyCommands(...[made, context]: Parameters<typeof session.applyCommands>) {
              const all = plan?.commands ?? made;
              if (commands === undefined) return session.applyCommands(all, context);
              const done = typeof commands === "number" ? commands : all.findIndex(({ type }) => type === commands) + 1;
              if (done) await session.applyCommands(all.slice(0, done), context);
              else if (commands) throw new Error("no such command was planned");
              throw lost();
            },
          };
          return stepwisePromotionSession(stopping, eventStore);
        },
      },
    } as unknown as CatalogRuntimeDeps;
    return createSourceObservationRuntime(
      deps,
      services.items,
      services.referenceData,
      services.providerIntegrationProfiles,
      createCatalogIntegrationRolloutControlPolicyFromEnv({}),
      undefined,
      { catalogAliasCommandHandler: services.catalogAliases.catalogAliasCommandHandler },
    );
  };
  /**
   * What the release before the host check planned for a new card: it names every address of the provider. The set of
   * the card has to be there.
   */
  const planOfBefore = async (observation: CatalogProviderSourceObservationInput): Promise<PromotionTargetPlan> => {
    const { observationId, providerKey, externalKey } = observation;
    const normalized = requireCatalogItemPromotionObservation(observation.normalized, providerKey);
    const providerProfileVersion = await requireCatalogPromotionProfileVersion(
      services.providerIntegrationProfiles,
      providerKey,
      normalized,
    );
    const { profile: providerProfile } = providerProfileVersion;
    const deps = { db: inc, eventStore: store, checkpointStore: createPostgresProjectionStore({ db: inc }) };
    const planned = await previewCatalogItemPromotionPlan({
      deps,
      catalogItemId: sourceObservationTargetId(observationId) as CatalogItemId,
      mode: "create",
      normalized,
      providerKey,
      externalKey,
      providerProfile,
      providerProfileVersion,
      catalogMapping: await loadCatalogItemPromotionProfile(deps, providerProfile),
      promoteAsDraft: false,
      picturePlan: "unchecked",
    });
    if (planned.status !== "planned") throw new Error(JSON.stringify(planned.diagnostics));
    return planned.plan;
  };
  /** How the units of a job ended, by the names its case gave them. */
  const outcomes = async (db: PgQueryable, job: string) =>
    (
      await all(
        db,
        `SELECT record FROM ${tables.jobs},jsonb_array_elements(result->'outcomes') WITH ORDINALITY AS listed(record,at) WHERE job_id=$1 ORDER BY at`,
        [job],
      )
    )
      .map(({ record }) => {
        const {
          candidateId,
          observationId,
          expansionId,
          status,
          appliedMode,
          reason,
          failureDiagnosticCode,
          diagnosticCode,
          disposition,
        } = record as Record<string, string | null | undefined>;
        const said = [status, appliedMode, failureDiagnosticCode ?? diagnosticCode, disposition, reason];
        return `${called(candidateId ?? observationId ?? expansionId)}: ${said.filter(Boolean).join(" ").replaceAll(job, "itself")}`;
      })
      .sort()
      .join("; ");
  const note = (tag: string, ...said: string[]) => receipts.push(`${tag}=${said.join(" | ")}`);
  /** A pass that does something is one that the worker would have asked for, where the lane says what it asks. */
  const probe = async (input?: ProbeInput) => {
    const waited = !pending || (await all(native, pending)).length > 0;
    const receipt = await start(input).receipt();
    if (/(?:^|; )ran [1-9]/u.test(receipt)) expect(waited, receipt).toBe(true);
    return receipt;
  };
  /** Both lanes over the same copy until they are idle, and that they left the same. */
  const both = async (
    tag: string,
    job: string,
    {
      settings = {},
      hashes = false,
      pictures = false,
      before,
      meanwhile,
      theirs: incumbents,
    }: {
      settings?: Record<string, string>;
      hashes?: boolean;
      /** Whether both can make pictures. */
      pictures?: boolean;
      /** What happens to the read models before either lane works. */
      before?: () => Promise<unknown>;
      /** What the native lane goes through instead, after which its units may have taken more attempts. */
      meanwhile?: () => Promise<string>;
      /** What the incumbent goes through instead. */
      theirs?: () => Promise<string>;
    } = {},
  ) => {
    await project();
    // What was interrupted before waits no longer.
    await lapse([inc]);
    await before?.();
    await copy();
    const stored = "SELECT COALESCE(max(global_position),0)::int AS at FROM event_store_events";
    const from = Number((await all(inc, stored))[0]!.at);
    const since = Date.now();
    counts.taken();
    const receipt = await (meanwhile?.() ?? worked(() => probe({ settings, ...(pictures && { pictures: studio }) })));
    const processed = await (incumbents?.() ?? incumbent(pictures ? picturing : servicesUnder(settings)));
    const [ours, theirs] = [canonical(since, hashes), canonical(since, hashes)];
    // A promotion that is begun again binds the keys of its target again, each time as the next generation.
    const counted = ({ stream_id }: Record<string, unknown>) =>
      !meanwhile || !String(stream_id).startsWith("catalog.promotion-target-");
    const appended = (await all(native, EVENTS, [from])).filter(counted).map(ours);
    note(tag, receipt, processed);
    const tried = (row: Record<string, unknown>) => (meanwhile ? { ...row, attempt_count: null } : row);
    const [said, says] = [await outcomes(native, job), await outcomes(inc, job)];
    note(tag + "-says", said, ...(said === says ? [] : [says]));
    console.info(receipts.slice(-2).join("\n"));
    expect(appended).toEqual((await all(inc, EVENTS, [from])).filter(counted).map(theirs));
    expect((await all(native, HEADS, [from])).filter(counted).map(ours)).toEqual(
      (await all(inc, HEADS, [from])).filter(counted).map(theirs),
    );
    const kept = async (db: PgQueryable) => [...(await jobs(db, tables.jobs)), ...(await units(db, tables.units))];
    expect((await kept(native)).map(tried).map(ours)).toEqual((await kept(inc)).map(tried).map(theirs));
    // Readers are told again that a job runs when it is taken up again.
    const heard = async (db: PgQueryable) =>
      (await told(db, tables.jobs, tables.events)).filter(({ ended }) => !meanwhile || ended);
    expect((await heard(native)).map(ours)).toEqual((await heard(inc)).map(theirs));
    expect(await owned(native, terminals)).toEqual(await owned(inc, otherTerminals));
    expect((await named(native)).map(ours)).toEqual((await named(inc)).map(theirs));
    const compared = [...Object.values(tables), ...COMPARED];
    expect(await elsewhere(native, compared)).toEqual(await elsewhere(inc, compared));
    expect(await all(control, "SELECT lease_name FROM platform_control_leases")).toEqual([]);
    // What was interrupted is counted each time it was given back, and the imports' lane counts nothing yet.
    const metrics = counts.taken();
    if (!meanwhile && !incumbents && laneName === lane) expect(metrics.ours, tag).toEqual(metrics.theirs);
    return appended;
  };

  const { asleep, working, ended, hinder, unhinder, against } = disturbances(raw, role, tables.units);
  const lapse = async (dbs: readonly PgQueryable[] = [native]) => {
    for (const db of dbs) {
      await db.query(
        `UPDATE ${tables.units} SET claimed_until=claimed_until-interval '10 minutes' WHERE state='running'`,
      );
      await db.query(`UPDATE ${tables.units} SET updated_at=updated_at-interval '10 minutes' WHERE state='queued'`);
    }
  };
  const at = (type: string, seconds: number) =>
    hinder(`IF NEW.event_type='catalog.${type}' THEN PERFORM pg_sleep(${seconds}); END IF`, [native]);
  const unitStates = async (db: PgQueryable, job: string) =>
    (await all(db, `SELECT unit_id,state,attempt_count FROM ${tables.units} WHERE job_id=$1`, [job]))
      .map(({ unit_id, state, attempt_count }) => `${called(unit_id)} ${state} ${attempt_count}`)
      .sort()
      .join(", ");
  /** The incumbent on its own side until its lane is idle. */
  const incumbent = (by = services) => drained(by, otherControl, { name: laneName });
  /** `both`, and that they asked for the same and kept the same. */
  const pictured = async (tag: string, job: string, options: Parameters<typeof both>[2] = {}) => {
    for (const side of [ofNative, ofIncumbent]) side.asks.length = 0;
    ofNative.objects.clear();
    for (const [key, object] of ofIncumbent.objects) ofNative.objects.set(key, object);
    const known = ofIncumbent.objects.size;
    await both(tag, job, { ...options, pictures: true });
    expect(ofNative.kept()).toEqual(ofIncumbent.kept());
    if (!options.meanwhile) expect(ofNative.asks).toEqual(ofIncumbent.asks);
    note(tag + "-kept", `${ofIncumbent.asks.length} asked, ${ofIncumbent.objects.size - known} kept`);
  };
  const answer = (host: string, name: string, given: Answer) => {
    const address = `https://${host}/${name}`;
    answers.set(address, given);
    return address;
  };
  const tcgdex = (name: string, given: Answer) => {
    answer("assets.tcgdex.net", name + "/high.webp", given);
    return { imageBaseUrl: "https://assets.tcgdex.net/" + name };
  };
  /** A promo card whose record names no picture, so that its address was worked out, unless it says one. */
  const promo = (name: string, number: string, given: Answer, image?: string) => ({
    ...tcgdex("en/me/mep/" + name, given),
    sourcePayload: { id: "mep-" + number, localId: number, ...(image && { image }) },
  });
  /** A card that TCGdex has no picture of, whose address is that of the file at pokemon-tcg-data. */
  const filed = (name: string, number: string, given: Answer) => ({
    imageBaseUrl: answer("images.pokemontcg.io", `synthetic/${name}.png`, given),
    sourcePayload: { id: "smp-" + number, localId: number },
  });
  const joined = "catalog.catalog-item.category-assigned";
  /**
   * An open repricing request of another context holds the category an Item was priced by. An Item that joins it
   * closes the request, and one that has no terminal yet is waited for. Gives what settles the request.
   */
  const reserve = async (itemId: string, label: string, outcome?: string) => {
    const categoryId = String(
      (
        await all(inc, "SELECT payload->>'categoryId' AS id FROM event_store_events WHERE event_type=$1 LIMIT 1", [
          joined,
        ])
      )[0]!.id,
    );
    const ownerStreamId = ownerPredicateKey("repricing-catalog-category", itemId, categoryId);
    const reservation = {
      reservationId: "res_" + label,
      operationId: "op_" + label,
      ownerStreamId,
      purpose: "repricing-catalog-category",
      resourceKey: ownerStreamId,
      consumer: { storeId: "marketplace", incarnation: "fixture", requestId: label },
      seal: { version: 0, storeIncarnation: "catalog-fixture" },
      target: { ownerStreamId },
      commandFingerprint: "print_" + label,
    };
    const { reservationId, operationId, purpose, target, commandFingerprint } = reservation;
    await inc.query(
      `INSERT INTO event_owner_stream_reservations (reservation_id,operation_id,owner_stream_id,purpose,resource_key,consumer_store_id,consumer_incarnation,request_id,seal_version,store_incarnation,target,command_fingerprint,status,created_at)
              VALUES ($1,$2,$3,$4,$3,'marketplace','fixture',$5,0,'catalog-fixture',$6::text::jsonb,$7,'OPEN',now()-interval '10 minutes')`,
      [reservationId, operationId, ownerStreamId, purpose, label, JSON.stringify(target), commandFingerprint],
    );
    const settled = async (status: string) => {
      const binding = {
        consumerStoreId: "marketplace",
        consumerIncarnation: "fixture",
        requestId: label,
        commandFingerprint,
        target,
        reservations: [reservation],
        preparationDeadline: "2026-12-02T10:01:00.000Z",
      };
      for (const db of [terminals, otherTerminals])
        await db.query(
          "INSERT INTO event_request_terminals (consumer_store_id,request_id,status,binding,created_at,updated_at) VALUES ('marketplace',$1,$2,$3::text::jsonb,now()-interval '10 minutes',now()-interval '10 minutes')",
          [label, status, JSON.stringify(binding)],
        );
    };
    if (outcome) await settled(outcome);
    return settled;
  };
  /** What an operator does to a version of a profile, on the incumbent's side unless it says otherwise. */
  const PROFILES = "catalog_provider_integration_profile_versions";
  const its = ({ providerKey, profileKey, profileVersion }: Identity) => [providerKey, profileKey, profileVersion];
  const current = "provider_key=$1 AND profile_key=$2 AND profile_version=$3";
  const withdraw = (identity: Identity, db: PgQueryable = inc) =>
    db.query(`UPDATE ${PROFILES} SET lifecycle='deprecated',active=false WHERE ${current}`, its(identity));
  /** Another version of it comes in its place. */
  const replace = async (identity: Identity) => {
    await withdraw(identity);
    await inc.query(
      `INSERT INTO ${PROFILES} SELECT (jsonb_populate_record(version,'{"profile_version":"synthetic-next","lifecycle":"active","active":true}')).*
      FROM ${PROFILES} version WHERE ${current}`,
      its(identity),
    );
  };
  /** As it was before either. */
  const restore = async (identity: Identity) => {
    await inc.query(`DELETE FROM ${PROFILES} WHERE profile_version='synthetic-next'`);
    await inc.query(`UPDATE ${PROFILES} SET lifecycle='active',active=true WHERE ${current}`, its(identity));
  };
  return {
    native,
    control,
    terminals,
    inc,
    otherControl,
    otherTerminals,
    answers,
    ofNative,
    ofIncumbent,
    servicesUnder,
    services,
    picturing,
    studio,
    copy,
    plainly,
    project,
    store,
    version,
    keep,
    mapped,
    pokemon,
    lorcana,
    labels,
    interrupted,
    planOfBefore,
    outcomes,
    note,
    start,
    probe,
    both,
    asleep,
    working,
    ended,
    hinder,
    unhinder,
    against,
    lapse,
    at,
    unitStates,
    incumbent,
    pictured,
    answer,
    tcgdex,
    promo,
    filed,
    withdraw,
    replace,
    restore,
    reserve,
  };
}
export type Bench = Awaited<ReturnType<typeof made>>;

/** Goes through the cases of a kind of promotion, and gives what became of each. */
export async function promoting(
  config: Fixture,
  work: (bench: Bench & Readonly<{ ask: () => void }>) => Promise<void>,
) {
  if (!config.maker) throw new Error("missing catalog bulk review jobs fixture");
  const pools = createMultiContextTestPools({ admin: config.url.href });
  const sides = await startSides();
  // Until pictures come, nothing here may ask a provider for one, and then only this machine is asked.
  const asks = globalThis.fetch;
  const asking = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no provider is asked"));
  try {
    const fixture = await setup(pools.admin, config.marker, config.major);
    const receipts: string[] = [];
    /** From now on both ask this machine for the pictures of providers. */
    const ask = () => {
      expect(asking).not.toHaveBeenCalled();
      asking.mockImplementation((url, init) => asks(sides.ofIncumbent.address(String(url)), init));
    };
    await withProbe(config, fixture.passwords, async (start) => {
      const bench = await made(config, pools.admin, fixture, sides, start, receipts);
      await work({ ...bench, ask });
    });
    console.info("receipts", JSON.stringify(receipts, null, 1));
    return receipts;
  } finally {
    asking.mockRestore();
    for (const side of [sides.ofNative, sides.ofIncumbent]) await side.close();
    await closeMultiContextTestPools(pools);
  }
}

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it } from "vitest";
import { bootstrapContextDatabase, createProjectionAwarePool } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import { catalogSeedIds } from "@chase-sets/catalog-seed";
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as inventory } from "../../../index";

const name = "inventory_channel_sku_rematch_parity";
const job = "inventory.channel-sku-rematch";
/** The incumbent's one lane. */
const lane = `job:${job}.lane-1`;
const intervalMs = 1_000;
/** When every seeded link was last written. */
const listedAt = "2026-12-20T00:00:00.000Z";
const roles = ["channel_sku_rematch_target_writer", "channel_sku_rematch_lease_writer"] as const;
const schemas = ["channel_sku_rematch_native", "channel_sku_rematch_control", "public", "incumbent_control"] as const;
// The incumbent looks for its Catalog mirror in the public schema by name.

function configuration() {
  const url = process.env.CHANNEL_SKU_REMATCH_RUNNER_URL,
    marker = process.env.CHANNEL_SKU_REMATCH_RUNNER_MARKER,
    binary = process.env.CHANNEL_SKU_REMATCH_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CHANNEL_SKU_REMATCH_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/inventory_channel_sku_rematch_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/inventory_channel_sku_rematch_parity$/u.test(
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
    throw new Error("invalid channel sku rematch runner fixture");
  return { url: u, marker, binary, major: Number(major) };
}

function schemaPool(raw: PgTransactionalPool, schema: (typeof schemas)[number]): PgTransactionalPool {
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
          [name, "inventory-channel-sku-rematch-parity:" + marker, roles, major],
        )
      ).rows,
    ).toEqual([{ fresh: true }]);
    for (const schema of schemas) if (schema !== "public") await db.query("CREATE SCHEMA " + schema);
    for (const [i, role] of roles.entries()) {
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[i]}'`);
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET search_path TO ${schemas[i]},pg_catalog`);
      await db.query(`GRANT USAGE ON SCHEMA ${schemas[i]} TO ${role}`);
    }
  });
  const [native, control, inc, otherControl] = schemas.map((schema) => schemaPool(raw, schema)) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  // Inventory's whole deployed schema, its migrations included.
  for (const target of [native, inc]) await bootstrapContextDatabase(inventory, target);
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  // FOR SHARE needs UPDATE on the statement and the item, though neither is changed.
  await native.query(`GRANT SELECT,UPDATE ON inventory_channel_sku_links,inventory_catalog_items TO channel_sku_rematch_target_writer;
        GRANT SELECT,INSERT,UPDATE ON inventory_channel_sku_form_assertions TO channel_sku_rematch_target_writer;
        GRANT SELECT ON inventory_catalog_external_product_references,inventory_catalog_external_catalog_item_references,inventory_items
          TO channel_sku_rematch_target_writer`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO channel_sku_rematch_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO channel_sku_rematch_lease_writer`);
  return { native, control, inc, otherControl, passwords };
}

/** The worker's own runner of the job over this target. */
function incumbent(target: PgTransactionalPool) {
  const runners = inventory.workerJobFactories.createInventoryChannelSkuRematchRunners({
    services: { inventory: inventory.createServices(createProjectionAwarePool(target), {}) },
  });
  expect(runners.map(({ name, kind, leaseName }) => ({ name, kind, leaseName }))).toEqual([
    { name: lane, kind: "job", leaseName: undefined },
  ]);
  return runners[0]!;
}

async function leased<T>(
  control: PgQueryable,
  leaseName: string,
  owner: string,
  work: (context: ProjectionRunContext) => Promise<T>,
) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire its lease");
  return result.result;
}

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;
/**
 * Every link and form statement, whole. A time the job wrote is compared by how it was formed: to the
 * millisecond, and with the next attempt as far from it as a claim leaves it.
 */
const kept = async (db: PgQueryable) => ({
  links: await all(
    db,
    `SELECT to_jsonb(link) - 'next_attempt_at' - 'updated_at' AS link,
        CASE WHEN updated_at = $1::timestamptz THEN next_attempt_at::text
          ELSE round(extract(epoch FROM next_attempt_at - updated_at) / 60)::text END AS next,
        updated_at = date_trunc('milliseconds', updated_at) AS whole
      FROM inventory_channel_sku_links AS link ORDER BY account_id, sku_id`,
    [listedAt],
  ),
  statements: await all(
    db,
    `SELECT to_jsonb(statement) - 'updated_at' AS statement, updated_at = date_trunc('milliseconds', updated_at) AS whole
      FROM inventory_channel_sku_form_assertions AS statement ORDER BY account_id`,
  ),
});
// The row count of every table: a sweep that wrote anywhere else would show.
async function counts(db: PgQueryable) {
  const tables = await all(
    db,
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' ORDER BY 1",
  );
  return all(
    db,
    tables
      .map(({ name }) => `SELECT '${String(name)}' AS name,count(*)::int AS count FROM "${String(name)}"`)
      .join(" UNION ALL "),
  );
}
type ProbeInput = { interval?: number };

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "channel-sku-rematch-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [target, control] = roles.map((role, i) => {
        const u = new URL(config.url);
        u.username = role;
        u.password = passwords[i]!;
        u.hostname = "localhost";
        u.port = String(proxy.port);
        u.search = new URLSearchParams({
          sslmode: "verify-full",
          uselibpqcompat: "true",
          sslrootcert: fixtureCaPath(dir),
        }).toString();
        return u.href;
      });
      const probe = async (input: ProbeInput = {}) => {
        const proc = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "ignore"],
          timeout: 55_000,
          windowsHide: true,
        });
        let result = "";
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => {
          result += chunk;
          if (result.length > 2048) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        proc.stdin.end(JSON.stringify({ target, control, marker: config.marker, interval: intervalMs, ...input }));
        if (!(await done)) throw new Error("channel sku rematch runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 2000) throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe()).toBe("pass refused");
      await copyFile(cert.caA, fixtureCaPath(dir));
      await work(probe);
    } finally {
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** A small seeded generator, so that a failing case can be run again. */
function generator(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const chance = (of: number) => next() < of;
  const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
  const some = <T>(from: readonly T[], of: number) => from.filter(() => chance(of));
  const shuffled = <T>(from: readonly T[]) =>
    from
      .map((value) => ({ value, at: next() }))
      .sort((left, right) => left.at - right.at)
      .map(({ value }) => value);
  return { chance, pick, some, shuffled };
}

const conditions = [
  ...["Near Mint", "Near Mint", "Near Mint", "NM", "near-mint", "Lightly Played", "LP", "Moderately Played", "Mint"],
  ...["Heavily Played", "DMG", "Pristine", "Sealed", "Unopened", "Played", "PSA 10"],
];
const printings = [
  ...["Normal", "Normal", "Holofoil", "Holofoil", "Foil", "Reverse Holofoil", "Standard", "Non-Foil", "1st Edition"],
  ...["Unlimited", "Limited", "Parallel Foil", "Cold Foil", "Alt Art", "Foil Etched", "Cosmos Holo", "Sealed"],
  ...["Unlimited Holofoil", "1st Edition Holofoil"],
];
const languages = ["English", "English", "English", "English", "EN", "Japanese", "Chinese (S)", "german", "Phyrexian"];
const variants = [
  ...[null, null, "Standard Set", "Standard Set", "Standard Set Foil", "Foil", "Etched Foil", "nonfoil", "1st Edition"],
  ...["Parallel Set - Reverse Foil", "Premium Parallel Set - Poke Ball", "Shadowless", "Character", ""],
];
/** How the Catalog key ends for a printing listed under another one's product. */
const sharedEndings = [":foil", ":1st-edition", ":reverse-holofoil"] as const;
const numbers = [
  ...["25", "025/165", "26", "TG05/TG30", "TG5", "GG05/GG70", "LOB-EN001", "LOB-001", "LOB-DE001", "MRD-EN001"],
  ...["SWSH050", "SM050", "0", "000", "Promo", "", "5a", "A-5-6", "É12", "12-E"],
];
const statements = [null, "unanswered", "all-raw", "some-graded", "raw-except-marked", "all-raw"] as const;
/** The printing each Card Variant proves, for a card whose schema has none to choose. */
const provenPrintings = {
  "Standard Set": "Normal",
  nonfoil: "Normal",
  "Standard Set Foil": "Holofoil",
  "Parallel Set - Reverse Foil": "Reverse Holofoil",
  "1st Edition": "1st Edition Holofoil",
  "Shadowless - Red Cheeks": "Unlimited",
  "Error - Red Cheeks (1st Edition)": "1st Edition",
  "Error - No Symbol": "Unlimited Holofoil",
  "Premium Parallel Set - Master Ball": "Holofoil",
  Foil: "Foil",
  "Etched Foil": "Foil",
} as const;

type Clauses = readonly Readonly<{ dimensionId: string; optionIds: readonly string[] }>[];
type Option = Readonly<{ optionId: string; code: string; label: string; appliesWhen?: Clauses }>;
type Dimension = Readonly<{
  dimensionId: string;
  dimensionName: string;
  required: boolean;
  appliesWhen: Clauses;
  allowedOptions: readonly Option[];
}>;
type Schema = Readonly<{
  canonicalDimensionOrder: readonly Readonly<{ dimensionId: string; dimensionName: string }>[];
  dimensions: readonly Dimension[];
}>;
type Item = Readonly<{
  catalog_item_id: string;
  language_code: string;
  status: string;
  product_schema: unknown;
  card_variant: string | null;
  card_number: string | null;
  blueprint_id?: string;
}>;
type Link = Readonly<{
  account_id: string;
  sku_id: string;
  listing: Readonly<Record<string, string>>;
  state: string;
  facts: unknown;
  ignored: boolean;
  seller_marked_slab: boolean;
  attempts: number;
  claim_generation: number;
  revision: number;
  next_attempt_at: string;
  /** What its seller answered about it before, which is kept when it is matched again. */
  seller_selection?: readonly Choice[];
}>;
type Choice = Readonly<{ dimensionId: string; optionId: string }>;
type Seed = Readonly<{
  items: readonly Item[];
  products: readonly Readonly<{ external_key: string; catalog_item_id: string; selected_options: unknown }>[];
  references: readonly Readonly<{ external_key: string; catalog_item_id: string }>[];
  statements: readonly Readonly<{ account_id: string; assertion: string | null }>[];
  stock: readonly Readonly<{
    item_id: string;
    account_id: string;
    catalog_item_id: string;
    graded: boolean;
    quantity: number;
  }>[];
  links: readonly Link[];
}>;

function dimension(
  dimensionId: string,
  dimensionName: string,
  codes: readonly string[],
  appliesWhen: Dimension["appliesWhen"] = [],
  required = true,
): Dimension {
  const allowedOptions = codes.map((code, at) => ({ optionId: `${dimensionId}-${at}-${code}`, code, label: code }));
  return { dimensionId, dimensionName, required, appliesWhen, allowedOptions };
}
function schemaOf(...dimensions: readonly Dimension[]): Schema {
  return {
    canonicalDimensionOrder: dimensions.map(({ dimensionId, dimensionName }) => ({ dimensionId, dimensionName })),
    dimensions,
  };
}

const link = (account: string, sku: string, facts: unknown, over: Partial<Link> = {}): Link => ({
  account_id: account,
  sku_id: sku,
  listing: { productLine: "Pokemon", setName: "Set", productName: "Card", number: "", condition: "Near Mint" },
  state: "matching",
  facts,
  ignored: false,
  seller_marked_slab: false,
  attempts: 0,
  claim_generation: 0,
  revision: 1,
  next_attempt_at: listedAt,
  ...over,
});
/** A printing that its seller confirmed. */
const confirmed = (printing: string): Choice => ({
  dimensionId: "channel-sku:printing",
  optionId: `printing:${printing.toLowerCase().replace(/[^a-z0-9]/gu, "")}`,
});
const factsOf = (sku: string, product: string, over: Readonly<Record<string, string>> = {}) => ({
  skuId: sku,
  productId: product,
  condition: "Near Mint",
  printing: "Normal",
  language: "English",
  ...over,
});

/**
 * Catalog Items, references, sellers and reopened links in every combination the resolution reads. Most of
 * those contradict each other, so that a SKU is held out early. In a `fitting` set the facts are mostly
 * those of a raw card the item has, and more SKUs get as far as their Product.
 */
function randomSeed(count: number, fitting = false): Seed {
  const { chance, pick, some, shuffled } = generator(fitting ? 13128 : 12490);
  const usually = (codes: readonly string[], of: number) => (fitting ? codes : some(codes, of));
  // The second set stands beside the first.
  const [prefix, firstSku, firstProduct] = fitting ? ["fit_", 10_001, 1001] : ["", 1, 1];
  const spelled = (code: string) =>
    chance(0.1) ? code.toUpperCase().replaceAll("-", " ") : chance(0.05) ? code.replaceAll("-", "_") : code;
  // One item in five has options that apply only with an option of another dimension, or of one it lacks.
  const guards = generator(fitting ? 14283 : 14282);
  const guarded = (dimensions: readonly Dimension[]) => {
    if (!guards.chance(0.2)) return dimensions;
    const waitsOn = (of: Dimension) => {
      const { dimensionId, allowedOptions } = guards.pick([
        ...dimensions.filter((other) => other !== of),
        dimension("dim_gone", "Gone", ["gone"]),
      ]);
      return [{ dimensionId, optionIds: guards.some(allowedOptions, 0.7).map(({ optionId }) => optionId) }];
    };
    return dimensions.map((of) => ({
      ...of,
      allowedOptions: of.allowedOptions.map((option) =>
        guards.chance(0.3) ? { ...option, appliesWhen: waitsOn(of) } : option,
      ),
    }));
  };
  const answers = generator(fitting ? 15378 : 15377);
  const answered = (printing: string, item: Item | undefined): readonly Choice[] => {
    const dimensions = (item?.product_schema as Schema | null | undefined)?.dimensions ?? [];
    const forms = answers.chance(0.08) ? dimensions.filter(({ dimensionId }) => dimensionId === "dim_form") : [];
    return [
      ...forms.map(({ dimensionId, allowedOptions }) => ({
        dimensionId,
        optionId: answers.pick(allowedOptions).optionId,
      })),
      ...(answers.chance(0.3) ? [confirmed(answers.chance(0.9) ? printing : answers.pick(printings))] : []),
    ];
  };
  const randomSchema = (): Schema => {
    const dimensions: Dimension[] = [];
    const form = chance(0.6)
      ? dimension(
          "dim_form",
          pick(["Form", "Product Form"]),
          fitting || chance(0.8)
            ? ["raw", "graded"]
            : pick([["raw"], ["graded"], ["unopened"], ["graded", "raw", "unopened"]]),
        )
      : undefined;
    if (form) dimensions.push(form);
    if (form && chance(0.03)) dimensions.push(dimension("dim_form_2", "Form", ["raw"]));
    const onlyFor = (code: string) => {
      const option = form?.allowedOptions.find((option) => option.code === code);
      return option && chance(0.9) ? [{ dimensionId: "dim_form", optionIds: [option.optionId] }] : [];
    };
    if (chance(0.92)) {
      const codes = ["pristine", "mint", "near-mint", "excellent", "good", "poor", "damaged"];
      dimensions.push(
        dimension(
          pick(["dim_condition", "condition"]),
          "Condition",
          (chance(0.7) ? codes : usually(codes, 0.6)).map(spelled),
          onlyFor("raw"),
          chance(0.95),
        ),
      );
    }
    if (chance(0.5)) {
      const codes = [
        "normal",
        "holofoil",
        "foil",
        "reverse-holofoil",
        "first-edition",
        "unlimited",
        "parallel",
        "cosmos-holo",
      ];
      for (const [id, called] of chance(0.15)
        ? ([
            ["dim_printing", "Printing"],
            ["dim_finish", "Finish"],
          ] as const)
        : [
            pick([
              ["dim_printing", "Printing"],
              ["dim_finish", "Finish"],
            ] as const),
          ])
        dimensions.push(
          dimension(id, called, usually(codes, 0.6).map(spelled), chance(0.15) ? onlyFor("raw") : [], chance(0.9)),
        );
    }
    if (chance(0.25))
      dimensions.push(
        dimension(
          "dim_language",
          "Language",
          fitting ? ["en", "ja", "de"] : some(["en", "ja", "english", "de", "zh-hans"], 0.7),
          [],
          chance(0.8),
        ),
      );
    if (chance(0.25))
      dimensions.push(dimension("dim_edition", "Edition", chance(0.8) ? ["first", "unlimited"] : [], [], chance(0.6)));
    if (form && chance(0.6))
      dimensions.push(dimension("dim_grade", "Grade", ["gem-mint-10", "mint-9"], onlyFor("graded")));
    const ordered = schemaOf(...(chance(0.3) ? shuffled(dimensions) : dimensions));
    const order = ordered.canonicalDimensionOrder.filter(() => chance(0.985));
    return {
      canonicalDimensionOrder: chance(0.03) ? [...order, { dimensionId: "dim_gone", dimensionName: "Gone" }] : order,
      dimensions: guarded(dimensions),
    };
  };
  const items: Item[] = Array.from({ length: 160 }, (_, at) => ({
    catalog_item_id: `${prefix}cat_${at}`,
    language_code: fitting ? pick(["en", " EN "]) : pick(["en", "en", "en", "en", "ja", "de", "zh-hans", " EN "]),
    status: chance(0.93) ? "active" : pick(["draft", "archived"]),
    product_schema: chance(0.08) ? null : randomSchema(),
    card_variant: fitting ? pick(Object.keys(provenPrintings)) : pick(variants),
    card_number: chance(0.4) ? null : pick(numbers),
  }));
  const seededStatements = statements.map((assertion, at) => ({ account_id: `acc_${at}`, assertion }));
  const references: { external_key: string; catalog_item_id: string }[] = [];
  const products: { external_key: string; catalog_item_id: string; selected_options: unknown }[] = [];
  for (let product = firstProduct; product < firstProduct + 200; product++) {
    if (fitting || chance(0.95))
      references.push({
        external_key: `product:${product}`,
        catalog_item_id: chance(0.02) ? "cat_missing" : pick(items).catalog_item_id,
      });
    for (const ending of sharedEndings)
      if (chance(fitting ? 0.05 : 0.3))
        references.push({
          external_key: `product:${product}${ending}`,
          catalog_item_id: chance(0.05) ? "cat_missing" : pick(items).catalog_item_id,
        });
  }
  const links = Array.from({ length: count }, (_, at) => {
    const sku = String(at + firstSku);
    const product = String(firstProduct + Math.floor(at / 8));
    const mapped = references.find(({ external_key }) => external_key === `product:${product}`)?.catalog_item_id;
    const item = items.find(({ catalog_item_id }) => catalog_item_id === mapped);
    const printed = (item?.product_schema as Schema | null | undefined)?.dimensions.some(({ dimensionName }) =>
      ["Printing", "Finish"].includes(dimensionName),
    );
    const proven = provenPrintings[item?.card_variant as keyof typeof provenPrintings];
    const facts = factsOf(
      sku,
      product,
      fitting && item && chance(0.95)
        ? {
            condition: pick(["Near Mint", "NM", "Lightly Played", "LP", "Moderately Played", "Mint", "HP", "DMG"]),
            printing: printed ? pick(["Normal", "Reverse Holofoil", "1st Edition", "Unlimited", "Holofoil"]) : proven,
          }
        : { condition: pick(conditions), printing: pick(printings), language: pick(languages) },
    );
    if (chance(fitting ? 0.6 : 0.3)) {
      const target = item && chance(fitting ? 0.98 : 0.9) ? item : pick(items);
      // What TCGplayer never reports, in a fitting set: the rest would mostly contradict the facts.
      const dimensions = ((target.product_schema as Schema | null)?.dimensions ?? []).filter(
        ({ dimensionId }) => !fitting || ["dim_edition", "dim_grade"].includes(dimensionId),
      );
      const chosen = some(dimensions, fitting ? 0.9 : 0.6).flatMap(({ dimensionId, allowedOptions }) =>
        allowedOptions.length > 0
          ? [{ dimensionId, optionId: chance(0.03) ? "opt_gone" : pick(allowedOptions).optionId }]
          : [],
      );
      if (chance(0.03)) chosen.push({ dimensionId: "dim_gone", optionId: "opt_gone" });
      if (chance(0.03)) chosen.push(...chosen.slice(0, 1));
      products.push({
        external_key: `sku:${sku}`,
        catalog_item_id: target.catalog_item_id,
        selected_options: chance(0.03) ? {} : chosen,
      });
    }
    const number = fitting && chance(0.95) ? (item?.card_number ?? "") : pick(numbers);
    const raw = seededStatements.filter(
      ({ assertion }) => assertion === "all-raw" || assertion === "raw-except-marked",
    );
    return link(
      pick(fitting && chance(0.8) ? raw : seededStatements).account_id,
      sku,
      chance(0.97)
        ? facts
        : pick<unknown>([
            { ...facts, skuId: "999999" },
            { ...facts, extra: "more" },
            { ...facts, condition: " NM" },
            { ...facts, printing: "" },
            [],
            "facts",
          ]),
      {
        listing: {
          productLine: "Pokemon",
          setName: "Set",
          productName: "Card",
          condition: "Near Mint",
          ...(chance(0.5) ? {} : { number }),
        },
        seller_marked_slab: chance(0.08),
        seller_selection: answered(facts.printing, item),
        attempts: Math.floor(at % 4),
        claim_generation: at % 7,
        revision: 1 + (at % 5),
        // Its own turn, so that both runtimes take the same batches.
        next_attempt_at: new Date(Date.parse(listedAt) + at * 1000).toISOString(),
      },
    );
  });
  const stock = Array.from({ length: fitting ? 60 : 150 }, (_, at) => ({
    item_id: `${prefix}itm_${at}`,
    account_id: pick(seededStatements).account_id,
    catalog_item_id: pick(items).catalog_item_id,
    graded: chance(0.7),
    quantity: chance(0.8) ? 1 : 0,
  }));
  return { items, products, references, statements: fitting ? [] : seededStatements.slice(1), stock, links };
}

async function plant(db: PgQueryable, seed: Partial<Seed>) {
  const rows = (list: readonly unknown[] = []) => [JSON.stringify(list)];
  await db.query(
    `INSERT INTO inventory_catalog_items (catalog_item_id, language_code, title, status, product_schema, card_variant, card_number, blueprint_id)
      SELECT catalog_item_id, language_code, 'Card', status, nullif(product_schema, 'null'::jsonb), card_variant, card_number, blueprint_id
      FROM jsonb_to_recordset($1::jsonb) AS item (catalog_item_id text, language_code text, status text, product_schema jsonb,
        card_variant text, card_number text, blueprint_id text)`,
    rows(seed.items),
  );
  await db.query(
    `INSERT INTO inventory_catalog_external_product_references (provider_key, external_key, catalog_item_id, selected_options)
      SELECT 'tcgplayer', external_key, catalog_item_id, selected_options
      FROM jsonb_to_recordset($1::jsonb) AS product (external_key text, catalog_item_id text, selected_options jsonb)`,
    rows(seed.products),
  );
  await db.query(
    `INSERT INTO inventory_catalog_external_catalog_item_references (provider_key, external_key, catalog_item_id)
      SELECT 'tcgplayer', external_key, catalog_item_id
      FROM jsonb_to_recordset($1::jsonb) AS reference (external_key text, catalog_item_id text)`,
    rows(seed.references),
  );
  await db.query(
    `INSERT INTO inventory_channel_sku_form_assertions (account_id, provider_key, assertion, asserted_at, asserted_by, updated_at)
      SELECT account_id, 'tcgplayer', nullif(assertion, 'unanswered'),
        CASE WHEN assertion <> 'unanswered' THEN '2026-12-14T18:00:00.123Z'::timestamptz END,
        CASE WHEN assertion <> 'unanswered' THEN 'usr_seller' END, now()
      FROM jsonb_to_recordset($1::jsonb) AS statement (account_id text, assertion text)`,
    rows(seed.statements),
  );
  await db.query(
    `INSERT INTO inventory_storage_locations (storage_location_id, account_id, name, ship_from_code)
      VALUES ('loc_1', 'acc_1', 'Shelf', 'US-NY') ON CONFLICT DO NOTHING`,
  );
  await db.query(
    `INSERT INTO inventory_items (item_id, account_id, catalog_catalog_item_id, product_id, graded_card, storage_location_id, total_quantity)
      SELECT item_id, account_id, catalog_item_id, catalog_item_id || '::', CASE WHEN graded THEN '{"grade":"10"}'::jsonb END, 'loc_1', quantity
      FROM jsonb_to_recordset($1::jsonb) AS stock (item_id text, account_id text, catalog_item_id text, graded boolean, quantity integer)`,
    rows(seed.stock),
  );
  await db.query(
    `INSERT INTO inventory_channel_sku_links (account_id, provider_key, sku_id, connection_id, evidence_digest, listing, state, reason,
        facts, seller_marked_slab, ignored, attempts, claim_generation, next_attempt_at, revision, updated_at, candidate_product_id, seller_selection)
      SELECT account_id, 'tcgplayer', sku_id, 'conn_1', repeat('a', 64), listing, state, CASE WHEN state = 'excluded' THEN 'not-in-catalog' END,
        nullif(facts, 'null'::jsonb), seller_marked_slab, ignored, attempts, claim_generation, next_attempt_at, revision, $2::timestamptz, '610001',
        coalesce(seller_selection, '[]'::jsonb)
      FROM jsonb_to_recordset($1::jsonb) AS link (account_id text, sku_id text, listing jsonb, state text, facts jsonb, seller_marked_slab boolean,
        ignored boolean, attempts integer, claim_generation bigint, next_attempt_at timestamptz, revision bigint, seller_selection jsonb)`,
    [JSON.stringify(seed.links ?? []), listedAt],
  );
}

const config = configuration();
it.skipIf(!config)(
  "matches reopened SKUs natively with the incumbent's links, forgotten facts, races, failures and handback",
  async () => {
    if (!config) throw new Error("missing channel sku rematch fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const { native, control, inc, otherControl, passwords } = await setup(pools.admin, config.marker, config.major);
      const onBoth = async (sql: string, values: readonly unknown[] = []) => {
        for (const db of [native, inc]) await db.query(sql, values);
      };
      const plantBoth = async (seed: Partial<Seed>) => {
        for (const db of [native, inc]) await plant(db, seed);
      };
      const ts = async (db = inc, c = otherControl) => {
        try {
          return await leased(c, "job:" + lane, "channel-sku-rematch-incumbent", async () => {
            const result = await incumbent(db).runOnce({} as never);
            return `processed ${result.processed}`;
          });
        } catch {
          return "failed";
        }
      };
      const parity = async () => {
        expect(await kept(native)).toEqual(await kept(inc));
        expect(await counts(native)).toEqual(await counts(inc));
      };
      const comeDue = async () => {
        await control.query(
          `UPDATE platform_scheduled_runners SET last_started_at=last_started_at-(next_run_at-now()),next_run_at=now()
            WHERE runner_name=$1 AND next_run_at>now()`,
          [job],
        );
      };
      const said: string[] = [];
      const note = (label: string, value: string) => said.push(`${label}=${value}`);
      const until = async (reached: () => Promise<boolean>) => {
        for (let tries = 0; !(await reached()); tries++) {
          if (tries > 400) throw new Error("the claim was never seen");
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      };
      await withProbe(config, passwords, async (run) => {
        const probe = async (input?: ProbeInput) => {
          await comeDue();
          return run(input);
        };
        const both = async (label: string) => {
          note(label, [await probe(), await ts()].join(" | "));
          await parity();
        };

        // The job's one lease, an empty table, and an interval claimed once.
        await leased(control, "job:" + job, "another-worker", async () => note("a-contended", await probe()));
        await both("a-empty");
        note("a-again", await run({ interval: 60_000 }).then(() => run({ interval: 60_000 })));

        // Every combination the resolution reads, a batch at a time.
        const matchAll = async (label: string, seed: Seed) => {
          await plantBoth(seed);
          let [claimed, processed, batches, unavailable] = [0, 0, 0, 0];
          const refused: string[] = [];
          for (;;) {
            const receipt = await probe();
            const done = /^ran (\d+) (\d+) (\d+)(.*)$/u.exec(receipt);
            if (!done) throw new Error(receipt.slice(0, 40));
            const theirs = await ts();
            const failures = done[4]!.split(" ").filter(Boolean);
            refused.push(...failures.filter((failure) => failure.endsWith(":match-refused")));
            unavailable += failures.filter((failure) => failure.endsWith(":match-unavailable")).length;
            expect(Number(done[2])).toBe(Number(done[1]) - failures.length);
            expect(theirs).toBe(failures.length > 0 ? "failed" : `processed ${done[1]}`);
            await parity();
            if (done[1] === "0") break;
            claimed += Number(done[1]);
            processed += Number(done[2]);
            batches += 1;
          }
          note(`${label}-random`, `${batches} batches ${claimed} claimed ${processed} written`);
          note(`${label}-failed`, `${refused.length} refused ${unavailable} unavailable`);
          // No question is without an answer, which a link would refuse.
          expect(refused).toEqual([]);
          const skus = [seed.links.map(({ sku_id }) => sku_id)];
          const outcomes = await all(
            inc,
            "SELECT state || coalesce(' ' || reason, '') AS outcome, count(*)::int AS count FROM inventory_channel_sku_links WHERE sku_id = ANY($1::text[]) GROUP BY 1 ORDER BY 1",
            skus,
          );
          note(
            `${label}-outcomes`,
            outcomes.map(({ outcome, count }) => `${String(outcome)} ${String(count)}`).join(", "),
          );
          const [forms] = await all(
            inc,
            "SELECT count(*) FILTER (WHERE form_evidence IS NOT NULL)::int || ' raw ' || count(raw_candidate)::int || ' raw if said' AS kept FROM inventory_channel_sku_links WHERE sku_id = ANY($1::text[])",
            skus,
          );
          note(`${label}-kept`, String(forms!.kept));
        };
        await matchAll("b", randomSeed(1600));
        await matchAll("bf", randomSeed(1600, true));

        // One card, for the cases that need a known answer.
        const plain = schemaOf(
          dimension("dim_form", "Form", ["raw", "graded"]),
          dimension("dim_condition", "Condition", ["near-mint"]),
        );
        await plantBoth({
          items: [
            {
              catalog_item_id: "cat_plain",
              language_code: "en",
              status: "active",
              product_schema: plain,
              card_variant: "Standard Set",
              card_number: "25",
            },
            {
              catalog_item_id: "cat_broken",
              language_code: "en",
              status: "active",
              product_schema: { dimensions: plain.dimensions },
              card_variant: "Standard Set",
              card_number: null,
            },
          ],
          references: [
            { external_key: "product:7001", catalog_item_id: "cat_plain" },
            { external_key: "product:7002", catalog_item_id: "cat_broken" },
          ],
          statements: [{ account_id: "acc_plain", assertion: "all-raw" }],
        });
        const reopened = (skus: readonly number[], over: Partial<Link> = {}, product = "7001") =>
          plantBoth({
            links: skus.map((sku, at) =>
              link("acc_plain", String(sku), factsOf(String(sku), product), {
                next_attempt_at: new Date(Date.parse(listedAt) + at * 1000).toISOString(),
                ...over,
              }),
            ),
          });

        // Only a due link with facts that the seller has not ignored is taken.
        await reopened([80001], { ignored: true });
        await reopened([80002], { next_attempt_at: "2099-01-01T00:00:00.000Z" });
        await reopened([80003], { facts: null });
        await reopened([80004], { state: "excluded" });
        await both("c-none");

        // A link another session holds is left for later; the others are matched.
        await reopened([80011, 80012, 80013]);
        const held = [await native.connect(), await inc.connect()];
        try {
          for (const client of held) {
            await client.query("BEGIN");
            await client.query("SELECT 1 FROM inventory_channel_sku_links WHERE sku_id='80012' FOR UPDATE");
          }
          await both("d-locked");
        } finally {
          for (const client of held) {
            await client.query("ROLLBACK");
            client.release();
          }
        }
        await both("d-released");

        // What changes after a claim: both wait for it, and what they write follows from it.
        const during = async (label: string, lock: string, change: string, sku: number, after?: string) => {
          await reopened([sku]);
          const clients = [await native.connect(), await inc.connect()];
          try {
            for (const client of clients) {
              await client.query("BEGIN");
              await client.query(lock);
            }
            const runs = Promise.all([probe(), ts()]);
            for (const [at, db] of [native, inc].entries()) {
              await until(
                async () =>
                  (
                    await all(db, "SELECT 1 FROM inventory_channel_sku_links WHERE sku_id=$1 AND claim_generation=1", [
                      String(sku),
                    ])
                  ).length === 1,
              );
              // Long enough for the claim's holder to have read what it reads without a lock.
              await new Promise((resolve) => setTimeout(resolve, 300));
              await clients[at]!.query(change);
              await clients[at]!.query("COMMIT");
              if (after) await db.query(after);
            }
            note(label, (await runs).join(" | "));
          } finally {
            for (const client of clients) {
              await client.query("ROLLBACK");
              client.release();
            }
          }
          await parity();
          const [row] = await all(
            native,
            "SELECT state || coalesce(' ' || reason, '') || coalesce(' ' || (form_evidence->>'assertion'), '') AS outcome FROM inventory_channel_sku_links WHERE sku_id=$1",
            [String(sku)],
          );
          note(`${label}-kept`, String(row!.outcome));
        };
        const holdStatement =
          "SELECT 1 FROM inventory_channel_sku_form_assertions WHERE account_id='acc_plain' FOR UPDATE";
        const holdItem = "SELECT 1 FROM inventory_catalog_items WHERE catalog_item_id='cat_plain' FOR UPDATE";
        await during(
          "e-statement",
          holdStatement,
          "UPDATE inventory_channel_sku_form_assertions SET assertion='raw-except-marked',revision=revision+1 WHERE account_id='acc_plain'",
          80021,
        );
        await during(
          "e-item",
          holdItem,
          "UPDATE inventory_catalog_items SET card_variant='Foil' WHERE catalog_item_id='cat_plain'",
          80022,
        );
        await onBoth(
          "UPDATE inventory_catalog_items SET card_variant='Standard Set' WHERE catalog_item_id='cat_plain'",
        );
        // A slab the seller stocks meanwhile makes a raw card a question again.
        await during(
          "e-graded",
          holdStatement,
          `INSERT INTO inventory_items (item_id, account_id, catalog_catalog_item_id, product_id, graded_card, storage_location_id, total_quantity)
            VALUES ('itm_slab', 'acc_plain', 'cat_plain', 'cat_plain::', '{"grade":"10"}', 'loc_1', 1)`,
          80025,
        );
        await onBoth("DELETE FROM inventory_items WHERE item_id='itm_slab'");
        await during(
          "e-listing",
          holdStatement,
          "UPDATE inventory_channel_sku_links SET revision=revision+1 WHERE sku_id='80023'",
          80023,
        );
        await during(
          "e-reclaimed",
          holdStatement,
          "UPDATE inventory_channel_sku_links SET claim_generation=claim_generation+1 WHERE sku_id='80024'",
          80024,
        );

        // An item neither can read keeps none of the others from being matched.
        await reopened([80031], {}, "7002");
        await reopened([80032, 80033]);
        await both("f-refused");

        // Held too long: only the native pass gives up, and the SKU is due again after its claim.
        await reopened([80041]);
        const [holder] = [await native.connect()];
        try {
          await holder!.query("BEGIN");
          await holder!.query(holdItem);
          note("g-item-held", await probe());
        } finally {
          await holder!.query("ROLLBACK");
          holder!.release();
        }
        note("g-waits", await probe());
        await onBoth(
          "UPDATE inventory_channel_sku_links SET next_attempt_at=$1,attempts=0,claim_generation=0 WHERE sku_id='80041'",
          ["2026-12-20T00:00:00.000Z"],
        );
        await both("g-released");

        await reopened([80051]);
        await onBoth("ALTER TABLE inventory_channel_sku_links RENAME COLUMN candidate_product_id TO candidate");
        note("h-refused", [await probe(), await ts()].join(" | "));
        await onBoth("ALTER TABLE inventory_channel_sku_links RENAME COLUMN candidate TO candidate_product_id");
        await both("h-mended");

        // During a handover both workers may run it at once: each SKU is claimed once.
        await reopened(Array.from({ length: 100 }, (_, at) => 81001 + at));
        const shared = await Promise.all([probe(), ts(native, control)]);
        const total = shared.reduce((sum, receipt) => sum + Number(/\d+/u.exec(receipt)?.[0] ?? 0), 0);
        note("i-both", `${shared.map((receipt) => receipt.split(" ")[0]).join(" and ")} ${total}`);
        note(
          "i-claims",
          String(
            (
              await all(
                native,
                "SELECT string_agg(DISTINCT state || ' ' || attempts || ' ' || revision, ',') AS claims FROM inventory_channel_sku_links WHERE sku_id::int BETWEEN 81001 AND 81100",
              )
            )[0]!.claims,
          ),
        );
        while ((await ts()) !== "processed 0");
        await parity();
        await reopened([82001, 82002]);
        note("j-handback", [await ts(native, control), await probe(), await ts()].join(" | "));
        await parity();

        // A card printed in one edition settles its SKU's printing, for a seller who said that their
        // listings are raw and for one who did not say yet.
        const { yugiohCardPrint, pokemonCardSingle } = catalogSeedIds.blueprints;
        const prints: readonly Readonly<{
          number: string;
          printing: string;
          listed?: string;
          variant?: string;
          blueprint?: string;
        }>[] = [
          { number: "MP18-EN131", printing: "1st Edition" },
          { number: "SDWA-EN041", printing: "1st Edition" },
          { number: "DB2-EN227", printing: "Unlimited" },
          { number: "CRMS-EN023", printing: "1st Edition" },
          { number: "SRL-100", printing: "Unlimited" },
          { number: "MP18-EN132", printing: "Unlimited" },
          { number: "MP18-EN133", printing: "1st Edition", blueprint: pokemonCardSingle },
          { number: "MRD-EN041", printing: "Unlimited", listed: "MRD-041" },
          { number: "CRMS-EN024", printing: "1st Edition", variant: "1st Edition" },
        ];
        const sellers = ["acc_plain", "acc_silent"];
        await plantBoth({
          items: prints.map(({ number, variant, blueprint }) => ({
            catalog_item_id: `cat_${number}`,
            language_code: "en",
            status: "active",
            product_schema: plain,
            card_variant: variant ?? null,
            card_number: number,
            blueprint_id: blueprint ?? yugiohCardPrint,
          })),
          references: prints.map(({ number }, at) => ({
            external_key: `product:${8001 + at}`,
            catalog_item_id: `cat_${number}`,
          })),
          links: sellers.flatMap((account, of) =>
            prints.map(({ number, printing, listed }, at) => {
              const sku = String(83001 + of * 100 + at);
              const facts = factsOf(sku, String(8001 + at), { printing });
              const made = link(account, sku, facts);
              return { ...made, listing: { ...made.listing, number: listed ?? number } };
            }),
          ),
        });
        await both("k-editions");
        for (const account of sellers) {
          const rows = await all(
            native,
            `SELECT facts->>'productId' AS product, state || coalesce(' ' || reason, '') ||
                CASE WHEN raw_candidate IS NOT NULL THEN ' ready' ELSE '' END AS outcome
              FROM inventory_channel_sku_links WHERE account_id = $1 AND sku_id::int > 83000 ORDER BY sku_id`,
            [account],
          );
          for (const { product, outcome } of rows)
            note(`k-${account} ${prints[Number(product) - 8001]!.number}`, String(outcome));
        }

        // Such a card settles nothing once its seller has another printing of it, and then the SKU is
        // asked about. TCGplayer's other names of an edition are the same printing.
        const tin = "cat_MP18-EN131";
        const tinSku = (account: string, sku: string, printing: string, number = "MP18-EN131") => {
          const made = link(account, sku, factsOf(sku, "8001", { printing }));
          return { ...made, listing: { ...made.listing, number } };
        };
        /** What a seller has of the card already. */
        const settledAs = {
          matched: "state='matched', product_id='cat_MP18-EN131::'",
          ignored: "state='matched', product_id='cat_MP18-EN131::', ignored=true",
          ready: `state='needs-you', reason='confirm-raw-listings', dimension_id='dim_form', question_options='["x"]',
            raw_candidate='{"productId":"cat_MP18-EN131::","selectedOptions":[]}'`,
          confirmed: `state='needs-you', reason='choose-condition', dimension_id='dim_condition', question_options='["x"]',
            seller_selection='[{"dimensionId":"channel-sku:printing","optionId":"printing:x"}]'`,
          moved: `state='needs-you', reason='choose-printing', dimension_id='channel-sku:printing', question_options='["x"]',
            seller_selection='[{"dimensionId":"channel-sku:printing","optionId":"printing:x"}]'`,
          asked: `state='needs-you', reason='choose-printing', dimension_id='channel-sku:printing', question_options='["x"]'`,
        } as const;
        const sellersOf = [
          ["matched", "Unlimited"],
          ["ignored", "Unlimited"],
          ["ready", "Unlimited"],
          ["confirmed", "Unlimited"],
          ["moved", "Unlimited"],
          ["asked", "Unlimited"],
          ["matched", "First Edition"],
          ["matched", "1st"],
          ["matched", "1st Edition Holofoil"],
        ] as const satisfies readonly (readonly [keyof typeof settledAs, string])[];
        const sellerOf = (at: number) => `acc_tin_${at}`;
        await plantBoth({
          statements: sellersOf.map((_, at) => ({ account_id: sellerOf(at), assertion: "all-raw" })),
          links: sellersOf.flatMap(([, printing], at) => [
            tinSku(sellerOf(at), String(84001 + at), printing),
            tinSku(sellerOf(at), String(84101 + at), "1st Edition"),
          ]),
        });
        for (const [at, [has]] of sellersOf.entries())
          await onBoth(
            `UPDATE inventory_channel_sku_links SET catalog_item_id='${tin}', ${settledAs[has]} WHERE sku_id='${84001 + at}'`,
          );
        const outcomeOf = async (sku: number) =>
          String(
            (
              await all(
                native,
                "SELECT state || coalesce(' ' || reason, '') || ' ' || question_options::text AS outcome FROM inventory_channel_sku_links WHERE sku_id=$1",
                [String(sku)],
              )
            )[0]!.outcome,
          );
        await both("l-settled");
        for (const [at, [has, printing]] of sellersOf.entries())
          note(`l-beside ${has} ${printing}`, await outcomeOf(84101 + at));

        // Whoever answers about the card's printing is waited for, and only for a SKU the card may settle.
        await plantBoth({
          statements: [{ account_id: "acc_tin", assertion: "all-raw" }],
          links: [tinSku("acc_tin", "84201", "Unlimited")],
        });
        await onBoth(
          `UPDATE inventory_channel_sku_links SET catalog_item_id='${tin}', ${settledAs.asked} WHERE sku_id='84201'`,
        );
        // Both sides are in one database here, so one answer holds the card for both of them.
        const answering = await native.connect();
        try {
          await answering.query("BEGIN");
          await answering.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
            `inventory.channel-sku-printing:acc_tin:${tin}`,
          ]);
          for (const schema of [schemas[0], schemas[2]])
            await answering.query(
              `UPDATE ${schema}.inventory_channel_sku_links
                SET ${settledAs.matched}, reason=NULL, dimension_id=NULL, question_options='[]' WHERE sku_id='84201'`,
            );
          await plantBoth({ links: [tinSku("acc_tin", "84203", "Unlimited")] });
          await both("l-waits-for-none");
          await plantBoth({ links: [tinSku("acc_tin", "84202", "1st Edition")] });
          const runs = Promise.all([probe(), ts()]);
          await until(
            async () =>
              (await all(native, "SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted")).length === 2,
          );
          await answering.query("COMMIT");
          note("l-waits", (await runs).join(" | "));
        } finally {
          await answering.query("ROLLBACK");
          answering.release();
        }
        await parity();
        note("l-waits-kept", await outcomeOf(84202));

        // What the seller answered is kept when a listing is matched again. A printing they confirmed is asked
        // about once more where the card went to another one meanwhile, and no other answer is.
        const answeredCases: readonly Readonly<{
          name: string;
          selection: readonly Choice[];
          said?: string;
          beside?: string;
          graded?: boolean;
          marked?: boolean;
          printing?: string;
        }>[] = [
          { name: "a printing", selection: [confirmed("Unlimited")] },
          { name: "a printing beside the same", selection: [confirmed("Unlimited")], beside: "Unlimited" },
          { name: "a printing beside another", selection: [confirmed("Unlimited")], beside: "1st Edition" },
          { name: "another printing than it has", selection: [confirmed("Limited")] },
          { name: "another printing beside one", selection: [confirmed("Limited")], beside: "1st Edition" },
          {
            name: "a printing and its form beside another",
            selection: [{ dimensionId: "dim_form", optionId: "dim_form-0-raw" }, confirmed("Unlimited")],
            beside: "1st Edition",
          },
          {
            name: "its form",
            selection: [{ dimensionId: "dim_form", optionId: "dim_form-0-raw" }],
            printing: "1st Edition",
          },
          { name: "a printing of a marked one", selection: [confirmed("Unlimited")], marked: true },
          {
            name: "a printing of a marked one beside another",
            selection: [confirmed("Unlimited")],
            marked: true,
            beside: "1st Edition",
          },
          { name: "a printing of a card kept graded", selection: [confirmed("Unlimited")], graded: true },
          {
            name: "a printing of such a card after the rest",
            selection: [confirmed("Unlimited")],
            graded: true,
            said: "raw-except-marked",
          },
          { name: "a printing before the form is said", selection: [confirmed("Unlimited")], said: "unanswered" },
          {
            name: "a printing before the form is said beside another",
            selection: [confirmed("Unlimited")],
            said: "unanswered",
            beside: "1st Edition",
          },
          {
            name: "an unusual printing beside another",
            selection: [confirmed("Cold Foil")],
            printing: "Cold Foil",
            beside: "1st Edition",
          },
          { name: "nothing of a card kept graded", selection: [], printing: "1st Edition", graded: true },
        ];
        const keeper = (at: number) => `acc_keep_${at}`;
        await plantBoth({
          statements: answeredCases.map(({ said = "all-raw" }, at) => ({ account_id: keeper(at), assertion: said })),
          stock: answeredCases.flatMap(({ graded = false }, at) =>
            graded
              ? [{ item_id: `itm_keep_${at}`, account_id: keeper(at), catalog_item_id: tin, graded, quantity: 1 }]
              : [],
          ),
          links: answeredCases.flatMap(({ selection, marked = false, beside, printing = "Unlimited" }, at) => [
            {
              ...tinSku(keeper(at), String(85001 + at), printing),
              seller_selection: selection,
              seller_marked_slab: marked,
            },
            ...(beside === undefined ? [] : [{ ...tinSku(keeper(at), String(85101 + at), beside), ignored: true }]),
          ]),
        });
        await onBoth(
          `UPDATE inventory_channel_sku_links SET catalog_item_id='${tin}', ${settledAs.ignored} WHERE sku_id::int BETWEEN 85101 AND 85199`,
        );
        await both("m-answered");
        const answersOf = async (sku: number) =>
          String(
            (
              await all(
                native,
                `SELECT state || coalesce(' ' || reason, '') || coalesce(' ' || (form_evidence->>'source'), '') ||
                    CASE WHEN raw_candidate IS NOT NULL THEN ' ready' ELSE '' END || ' with ' ||
                    coalesce((SELECT string_agg(entry->>'optionId', '+' ORDER BY at)
                      FROM jsonb_array_elements(seller_selection) WITH ORDINALITY AS said (entry, at)), 'nothing') AS outcome
                  FROM inventory_channel_sku_links WHERE sku_id=$1`,
                [String(sku)],
              )
            )[0]!.outcome,
          );
        for (const [at, { name }] of answeredCases.entries()) note(`m-${name}`, await answersOf(85001 + at));
        // Nothing is left to take back once it was asked about again.
        await onBoth(
          "UPDATE inventory_channel_sku_links SET state='matching', reason=NULL, dimension_id=NULL, question_options='[]', raw_candidate=NULL, next_attempt_at='2026-12-20' WHERE sku_id='85003'",
        );
        await both("m-once-more");
        note("m-once-more-kept", await answersOf(85003));
      });
      expect(said).toEqual(RECEIPTS);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  900_000,
);

// What the native pass claimed, wrote and matched, and what the incumbent processed.
const RECEIPTS = [
  "a-contended=contended",
  "a-empty=ran 0 0 0 | processed 0",
  "a-again=not due",
  "b-random=32 batches 1600 claimed 1600 written",
  "b-failed=0 refused 0 unavailable",
  "b-outcomes=excluded catalog-reference-conflict 437, excluded condition-not-in-catalog 464, excluded language-not-in-catalog 89, excluded not-in-catalog 132, excluded printing-not-in-catalog 336, matched 33, matching 50, needs-you choose-details 5, needs-you choose-form 5, needs-you choose-language 5, needs-you choose-printing 16, needs-you confirm-raw-listings 28",
  "b-kept=11 raw 11 raw if said",
  "bf-random=32 batches 1600 claimed 1600 written",
  "bf-failed=0 refused 0 unavailable",
  "bf-outcomes=excluded catalog-reference-conflict 103, excluded condition-not-in-catalog 281, excluded language-not-in-catalog 4, excluded not-in-catalog 211, excluded printing-not-in-catalog 50, matched 665, matching 38, needs-you choose-details 60, needs-you choose-form 60, needs-you choose-printing 68, needs-you confirm-raw-listings 60",
  "bf-kept=353 raw 40 raw if said",
  "c-none=ran 0 0 0 | processed 0",
  "d-locked=ran 2 2 2 | processed 2",
  "d-released=ran 1 1 1 | processed 1",
  "e-statement=ran 1 1 1 | processed 1",
  "e-statement-kept=matched raw-except-marked",
  "e-item=ran 1 1 0 | processed 1",
  "e-item-kept=excluded printing-not-in-catalog",
  "e-graded=ran 1 1 0 | processed 1",
  "e-graded-kept=needs-you choose-form",
  "e-listing=ran 1 0 0 | processed 1",
  "e-listing-kept=matching",
  "e-reclaimed=ran 1 0 0 | processed 1",
  "e-reclaimed-kept=matching",
  "f-refused=ran 3 2 2 80031:match-refused | failed",
  "g-item-held=ran 1 0 0 80041:match-unavailable",
  "g-waits=ran 0 0 0",
  "g-released=ran 1 1 1 | processed 1",
  "h-refused=database refused | failed",
  "h-mended=ran 1 1 1 | processed 1",
  "i-both=ran and processed 100",
  "i-claims=matched 1 2",
  "j-handback=processed 2 | ran 0 0 0 | processed 2",
  "k-editions=ran 18 18 4 | processed 18",
  "k-acc_plain MP18-EN131=matched",
  "k-acc_plain SDWA-EN041=matched",
  "k-acc_plain DB2-EN227=matched",
  "k-acc_plain CRMS-EN023=needs-you choose-printing",
  "k-acc_plain SRL-100=needs-you choose-printing",
  "k-acc_plain MP18-EN132=needs-you choose-printing",
  "k-acc_plain MP18-EN133=needs-you choose-printing",
  "k-acc_plain MRD-EN041=needs-you choose-printing",
  "k-acc_plain CRMS-EN024=matched",
  "k-acc_silent MP18-EN131=needs-you confirm-raw-listings",
  "k-acc_silent SDWA-EN041=needs-you confirm-raw-listings",
  "k-acc_silent DB2-EN227=needs-you confirm-raw-listings",
  "k-acc_silent CRMS-EN023=needs-you confirm-raw-listings",
  "k-acc_silent SRL-100=needs-you confirm-raw-listings",
  "k-acc_silent MP18-EN132=needs-you confirm-raw-listings",
  "k-acc_silent MP18-EN133=needs-you confirm-raw-listings",
  "k-acc_silent MRD-EN041=needs-you confirm-raw-listings",
  "k-acc_silent CRMS-EN024=needs-you confirm-raw-listings ready",
  "l-settled=ran 9 9 4 | processed 9",
  'l-beside matched Unlimited=needs-you choose-printing ["printing:1stedition"]',
  'l-beside ignored Unlimited=needs-you choose-printing ["printing:1stedition"]',
  'l-beside ready Unlimited=needs-you choose-printing ["printing:1stedition"]',
  'l-beside confirmed Unlimited=needs-you choose-printing ["printing:1stedition"]',
  "l-beside moved Unlimited=matched []",
  "l-beside asked Unlimited=matched []",
  "l-beside matched First Edition=matched []",
  "l-beside matched 1st=matched []",
  'l-beside matched 1st Edition Holofoil=needs-you choose-printing ["printing:1stedition"]',
  "l-waits-for-none=ran 1 1 0 | processed 1",
  "l-waits=ran 1 1 0 | processed 1",
  'l-waits-kept=needs-you choose-printing ["printing:1stedition"]',
  "m-answered=ran 15 15 5 | processed 15",
  "m-a printing=matched seller-confirmed-raw with printing:unlimited",
  "m-a printing beside the same=matched seller-confirmed-raw with printing:unlimited",
  "m-a printing beside another=needs-you choose-printing with nothing",
  "m-another printing than it has=needs-you choose-printing with printing:limited",
  "m-another printing beside one=needs-you choose-printing with nothing",
  "m-a printing and its form beside another=needs-you choose-printing with dim_form-0-raw",
  "m-its form=matched seller-answer with dim_form-0-raw",
  "m-a printing of a marked one=needs-you choose-form with printing:unlimited",
  "m-a printing of a marked one beside another=needs-you choose-form with nothing",
  "m-a printing of a card kept graded=matched seller-confirmed-raw with printing:unlimited",
  "m-a printing of such a card after the rest=needs-you choose-form with printing:unlimited",
  "m-a printing before the form is said=needs-you confirm-raw-listings ready with printing:unlimited",
  "m-a printing before the form is said beside another=needs-you confirm-raw-listings with nothing",
  "m-an unusual printing beside another=needs-you choose-printing with nothing",
  "m-nothing of a card kept graded=matched seller-confirmed-raw with nothing",
  "m-once-more=ran 1 1 0 | processed 1",
  "m-once-more-kept=needs-you choose-printing with nothing",
];

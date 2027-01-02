import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { expect } from "vitest";
import {
  createProjectionAwarePool,
  createSubscriptionRunner,
  resolveModuleProjectionGroups,
} from "@chase-sets/bounded-context-runtime";
import type { ProjectorHandler } from "@chase-sets/event-core/projector";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { coerceLocalizedTextMap, resolveLocalizedTextMap } from "@chase-sets/localization";
import { module as discovery } from "../../../index";
import { createMarketplaceSlug } from "../../../support/runtime-support/slugs";
import { nativeHostReferenceSubscription } from "../../search/tests/native-host-reference-test-support";

export const name = "category_projection_parity";
export const identity = "discovery-category-projection";
export const key = identity + ":catalog:v2";
export const schemas = ["category_events", "category_incumbent", "category_native", "category_clean"] as const;

export const parent = "category_parent",
  child = "category_child",
  item = "item_fixture";
export const category = (id: string) => "catalog.category-" + id;
export const itemStream = "catalog.item-" + item;
export const fields = (name: string, parentCategoryId: string | null) => ({
  key: name,
  name: { defaultLocale: "en", values: { en: name } },
  description: "fixture-description",
  parentCategoryId,
  displayOrder: 3,
});

export function schemaPool(
  raw: PgTransactionalPool,
  schema: (typeof schemas)[number] | "category_control" | "incumbent_control",
): PgTransactionalPool {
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

export async function data(db: NonNullable<NonNullable<Parameters<ProjectorHandler>[1]>["db"]>) {
  return {
    categories: (await db.query("SELECT * FROM discovery_category_catalog_categories ORDER BY category_id")).rows,
    items: (await db.query("SELECT * FROM discovery_category_catalog_items ORDER BY catalog_item_id")).rows,
    output: (await db.query("SELECT * FROM discovery_categories ORDER BY category_id")).rows,
    redirects: (await db.query("SELECT * FROM discovery_slug_redirects WHERE entity_kind='category' ORDER BY slug"))
      .rows,
  };
}
export async function untouched(db: PgQueryable) {
  expect((await db.query("SELECT * FROM discovery_slug_redirects WHERE entity_kind <> 'category'")).rows).toEqual([
    {
      entity_kind: "item",
      slug: "retained",
      entity_id: item,
      target_slug: "original",
      updated_at: new Date("2020-01-01T00:00:00Z"),
    },
  ]);
}

export function configure(url?: string, marker?: string, binary?: string) {
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const parsed =
    url &&
    /^postgresql:\/\/category_projection_parity:[a-f0-9]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/category_projection_parity$/u.test(
      url,
    )
      ? URL.parse(url)
      : null;
  if (
    !parsed ||
    parsed.port === "5432" ||
    !marker ||
    !/^[a-f0-9]{64}$/u.test(marker) ||
    !binary ||
    !isAbsolute(binary) ||
    /^[/\\]{2}/u.test(binary)
  ) {
    throw new Error("Expected complete literal loopback category fixture settings.");
  }
  return { url: parsed, marker: "category-projection-parity:" + marker, binary };
}

// Admit only the fixed mutation/refresh set. The executable has no DB connection
// or credentials and cannot extend the dictionary with values from its output.
const signatures = new Map<string, number>([
  ["49ec93d4fea37ffebf5c26b08648edf6007f4fc0cca2e3cedd4322dded6f1059", 8],
  ["f537391307be714aed4cb28ff4eb514c02c5a14d36a7ce5a459ca5fa3d3580e9", 8],
  ["ba3d13ae8e26be5d0cc3cc564bc521f21c22b04009322fe9a878dfa28d33258a", 3],
  ["dee2e0387c037832402a343b63208426bbcaaa99c1a8ce97c671bd886302b4de", 2],
  ["96b2ddc583384ded86dc930da9d6f37c3e17ba4ba7e9793c18e02ced3d6ce93a", 3],
  ["bb74990f5b08c40e68fe945db7a3daf7eb13799c6d6a7a90c3be61ba92cdf67b", 3],
  ["53398d762a043627b011b9eb854b2e5790b09ead64c06cb54eb22acc4485fa0d", 3],
  ["19bd884f84e0d3d19bf7629a051e0272860bc421bf6a0b189540590864f04dba", 1],
  ["a4df803cc0e00d3d94c6e8f4d8bd68d1b9ab0089c2ca4285e274d8881c37defd", 1],
  ["3f278ba3b8bc6fc3a454ca434dc245a12e831181bb170ed95ecfa54561f3111c", 2],
  ["e94133c0810c257af402633fd1f943130b1e5335efe298e7242d1209d12ae8e6", 2],
  ["729d1c7910b9426472f9c54859cd6507c59370118dcc08474d1b3dac49689176", 2],
]);

function payloadFields(payload: unknown): Record<string, unknown> {
  if (typeof payload !== "object" || payload === null) throw new Error("category fixture payload is not an object");
  const entries: [string, unknown][] = Object.entries(payload);
  return Object.fromEntries(entries);
}

export function nativeStatements(binary: string, event: Parameters<ProjectorHandler>[0]) {
  const data = payloadFields(event.data);
  const id = event.streamId.replace(/^catalog\.(?:category|item)-/u, "");
  const name = resolveLocalizedTextMap(coerceLocalizedTextMap(data.name));
  const slots = [
    id,
    event.timing.recordedAt,
    data.categoryId,
    data.itemId,
    data.key,
    name,
    resolveLocalizedTextMap(coerceLocalizedTextMap(data.description)),
    data.parentCategoryId ?? null,
    data.displayOrder,
    createMarketplaceSlug([name], typeof data.categoryId === "string" ? data.categoryId : id),
    "active",
    "deprecated",
    "archived",
  ].filter((v) => v !== undefined);
  const frames: unknown = JSON.parse(
    execFileSync(binary, [], {
      input: JSON.stringify({ event, slots }),
      encoding: "utf8",
      env: {},
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 5000,
      maxBuffer: 32768,
    }),
  );
  if (!Array.isArray(frames) || frames.length < 1 || frames.length > 2)
    throw new Error("Invalid category statement count.");
  return (frames as unknown[]).map((frame) => {
    if (
      !frame ||
      typeof frame !== "object" ||
      Object.keys(frame).length !== 2 ||
      !("sql" in frame) ||
      typeof frame.sql !== "string" ||
      !("slots" in frame) ||
      !Array.isArray(frame.slots)
    )
      throw new Error("Invalid category statement.");
    const digest = createHash("sha256").update(frame.sql.replace(/\s+/gu, " ").trim()).digest("hex");
    if (
      signatures.get(digest) !== frame.slots.length ||
      !frame.slots.every((n) => Number.isSafeInteger(n) && n >= 0 && n < slots.length)
    ) {
      throw new Error("Category statement or binds refused.");
    }
    return { sql: frame.sql, values: frame.slots.map((n: number) => slots[n]) };
  });
}

export function fixtureRunner(target: PgTransactionalPool, source: PgTransactionalPool, apply?: ProjectorHandler) {
  const db = createProjectionAwarePool(target);
  const services = discovery.createServices(db, {});
  const matches = discovery.buildSubscriptions!(services).filter(
    (s) => s.projectionName === identity && s.sourceContextName === "catalog",
  );
  expect(matches).toHaveLength(1);
  // Only the native host applies this group; the runner applies the incumbent reference handlers.
  const subscription = nativeHostReferenceSubscription(matches[0]!, db);
  const runner = createSubscriptionRunner(
    "discovery",
    target,
    source,
    apply
      ? {
          ...subscription,
          handlers: Object.fromEntries(Object.keys(subscription.handlers).map((type) => [type, apply])),
        }
      : subscription,
  );
  expect(runner).toMatchObject({
    checkpointKey: key,
    subscriptionVersion: 2,
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  const groups = discovery.buildProjectionGroups(services).filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "discovery",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...discovery,
          eventSubscriptions: discovery.eventSubscriptions?.filter((s) => s.projectionName === identity),
          buildProjectionGroups: () => groups,
        },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "replay-only", projectionRevision: 1 });
  return { runner, group: group! };
}

import { createHash } from "node:crypto";
import type { JsonObject } from "@chase-sets/primitives/json";
import { everyCaller, type Bench } from "./bench";
import { id } from "./callers";
import { bothAtOnce, changing } from "./catalog-changes";
import { told, unreadable } from "./catalog-decisions";
import { item, words } from "./catalog-fixtures";

type Key = Readonly<{ level: "item" | "product"; providerKey: string; externalKey: string }>;
type Told = readonly [kind: string, payload: JsonObject];
type Binding = Readonly<{ to?: string; version?: 1 | 2; execution?: JsonObject; since?: readonly Told[] }>;

export const detach = (itemId: string) => `/items/${itemId}/detach-promotion-target-references`;
export const made = (n: number) => id("cat", 960 + n);
export const card = (externalKey: string, providerKey = "tcgplayer"): Key => ({
  level: "item",
  providerKey,
  externalKey,
});
export const sku = (externalKey: string, providerKey = "tcgplayer"): Key => ({
  level: "product",
  providerKey,
  externalKey,
});

/** An item that has these keys, as its events say. */
export const holding = (bench: Bench, itemId: string, keys: readonly Key[], since: readonly Told[] = []) =>
  told(bench, `catalog.item-${itemId}`, [
    [
      "catalog.catalog-item.created",
      {
        itemId,
        languageCode: "en",
        title: { defaultLocale: "en", values: { en: "Taken from" } },
        subtitle: null,
        description: { defaultLocale: "en", values: { en: words } },
      },
    ],
    ...keys.map(({ level, providerKey, externalKey }): Told => {
      const pair = { providerKey, externalKey };
      return level === "item"
        ? ["catalog.catalog-item.external-catalog-item-reference-linked", pair]
        : ["catalog.catalog-item.external-product-reference-linked", { ...pair, selectedOptions: [] }];
    }),
    ...since,
  ]);

/** Imports count the key as the item's: `promotionTargetBindingStream`, which a key of version 1 has as it was written. */
export function counted(
  bench: Bench,
  key: Key,
  itemId: string,
  { to, version = 2, execution, since = [] }: Binding = {},
) {
  const identity = JSON.stringify([key.level, key.providerKey, key.externalKey]);
  const stream = `catalog.promotion-target-${createHash("sha256").update(identity).digest("hex")}`;
  const bound = { version, key, targetId: to ?? itemId, operationId: "parity", generation: 1 };
  return told(bench, stream, [
    ["catalog.promotion-target.bound", execution ? { ...bound, execution } : bound],
    ...since,
  ]);
}

const taking = (bench: Bench) => {
  const change = changing(bench);
  return (name: string, status: number, itemId: string, references: unknown, more?: Parameters<typeof change>[4]) =>
    change(name, status, ["POST", detach(itemId)], { references }, more);
};

export async function callers(bench: Bench) {
  await everyCaller(bench, "catalog.manage", [["POST", detach(item.missing), 400]]);
}

/** What the caller sent is judged before anything is read. */
export async function asked(bench: Bench) {
  const change = changing(bench);
  const take = taking(bench);
  await change("an id that is none", 400, ["POST", detach("item_1")], { references: [] });
  for (const body of [
    "",
    "{",
    "null",
    "[]",
    '"references"',
    {},
    { references: null },
    { references: { 0: card("a") } },
  ])
    await change(`the body ${JSON.stringify(body)}`, 400, ["POST", detach(item.kept)], body);
  for (const [name, one] of Object.entries({
    null: null,
    "a text": "item",
    "a member": { level: "member", observationId: "obs_1" },
    "another level": { ...card("a"), level: "set" },
    "no provider": { level: "item", externalKey: "a" },
    "an empty provider": card("a", ""),
    "an empty key": card(""),
    "a number": { ...card("a"), externalKey: 7 },
    "something more": { ...card("a"), more: true },
    "a long key": card("a".repeat(2049)),
  }))
    await take(`a key that is ${name}`, 400, item.kept, [card("b"), one]);
  await take("a key of 2,048 characters", 200, item.kept, [card("\u{1f0cf}".repeat(2048))]);
  await take("51 keys", 400, item.kept, Array(51).fill(card("a")));
  await take("50 keys", 200, item.kept, Array(50).fill(card("a")));
  await take("no key", 200, item.kept, []);
  await take("no key of an item that is not there", 400, item.missing, []);
  // The first of these fails over where the key is brought into its one form.
  await unreadable(bench, "a key of blanks", detach(item.kept), { references: [card(" \u00a0")] });
  await unreadable(bench, "a key with a NUL", detach(item.kept), { references: [card("a\u0000")] });
}

/** What an item has and what imports count as its own may differ. Each is taken where it is. */
export async function taken(bench: Bench) {
  const take = taking(bench);
  const [both, had, only, other] = [card("product:1"), sku("sku:1"), card("product:2"), sku("sku:2")];
  await holding(bench, made(1), [both, had, other]);
  await counted(bench, both, made(1));
  await counted(bench, only, made(1));
  const spelled = { ...both, providerKey: " TCGplayer ", externalKey: "PRODUCT:1" };
  await take("each in its own way", 200, made(1), [only, had, spelled, both, card("nobody")]);
  await take("the same again", 200, made(1), [only, had, both]);
  await take("what is left, at the other door", 200, made(1), [other], { door: "back" });

  // An older claim is where the key is as its provider wrote it.
  const old = card(" Product:3 ", "TCGplayer");
  await holding(bench, made(2), [card("product:3")]);
  await counted(bench, old, made(2), { version: 1 });
  await take("one of an older claim", 200, made(2), [old]);
  await take("one of an older claim again", 200, made(2), [card("product:3")]);

  const link = { providerKey: "tcgplayer", externalKey: "product:4" };
  const batch = [{ eventType: "catalog.catalog-item.external-catalog-item-reference-linked", payload: link }];
  const execution = { planFingerprint: "a".repeat(64), baselineVersion: 1, batches: [batch, []] };
  await holding(bench, made(3), [card("product:4")]);
  await counted(bench, card("product:4"), made(3), { execution });
  await take("one that an import has written", 200, made(3), [card("product:4")]);

  // One that was released before has its next claim on the same stream.
  const again = card("product:5");
  const by = { version: 2, key: again, operationId: "parity" };
  await holding(bench, made(4), [again]);
  await counted(bench, again, made(4), {
    to: made(1),
    since: [
      ["catalog.promotion-target.released", { ...by, previousTargetId: made(1), generation: 2, reason: "parity" }],
      ["catalog.promotion-target.bound", { ...by, targetId: made(4), generation: 3 }],
    ],
  });
  await take("one that another item had", 200, made(4), [again]);

  // An item that has ended is still counted, and it can no longer be changed.
  await holding(bench, made(5), [], [["catalog.catalog-item.archived", {}]]);
  await counted(bench, card("product:6"), made(5));
  await take("one of an item that has ended", 200, made(5), [card("product:6")]);
}

const saying = (bench: Bench, name: string, cardNumber: string, key: Key) =>
  told(bench, `catalog.source-observation-obs_detach_${name}`, [
    [
      "catalog.source-observation.recorded",
      {
        observationId: `obs_detach_${name}`,
        syncRunId: null,
        providerKey: "tcgdex",
        externalKey: `detach-${name}`,
        sourceUrl: "https://provider.example/cards",
        languageCode: "en",
        sourceRecordHash: "h",
        sourceUpdatedAt: null,
        observedAt: "2026-01-02T03:04:05.678Z",
        sourceProfileKey: "cards",
        sourceProfileVersion: "v1",
        sourceMappingFingerprint: "f",
        normalized: {
          kind: "card",
          name: `Detach ${name}`,
          cardNumber,
          setId: "detach",
          setName: "Detach",
          mergeIdentity: { cardNumber, languageCode: "en", productForm: "card" },
          externalCatalogItemReferences: [{ providerKey: key.providerKey, externalKey: key.externalKey }],
        },
        sourcePayload: { id: name },
      },
    ],
  ]);

/** One card carries the key, or two do and it says nothing of either. */
export async function shared(bench: Bench) {
  const take = taking(bench);
  const [one, two] = [card("product:10"), card("product:11")];
  await saying(bench, "a", "1", one);
  await holding(bench, made(10), [one]);
  await counted(bench, one, made(10));
  await take("one that a provider gives to a card", 200, made(10), [one]);

  await saying(bench, "b", "2", two);
  await saying(bench, "c", "3", { ...two, externalKey: "PRODUCT:11" });
  await holding(bench, made(11), [two]);
  await holding(bench, made(12), [two]);
  await counted(bench, two, made(11));
  await take("one that a provider gives to two, from the other item", 400, made(12), [two]);
  await take("one that a provider gives to two", 200, made(11), [two]);
  await take("one that a provider gives to two, once nobody is counted", 200, made(12), [two]);
}

/** Nothing at all is taken while one of the keys is in use elsewhere, or an import has not ended. */
export async function kept(bench: Bench) {
  const take = taking(bench);
  const [free, elsewhere, begun] = [card("product:20"), card("product:21"), card("product:22")];
  await holding(bench, made(20), [free, elsewhere, begun]);
  await holding(bench, made(21), []);
  await counted(bench, free, made(20));
  await counted(bench, elsewhere, made(21));
  const batches = [[{ eventType: "catalog.catalog-item.published", payload: { blueprintId: "bpr_1" } }]];
  const execution = { planFingerprint: "b".repeat(64), baselineVersion: 4, batches };
  await counted(bench, begun, made(20), { execution });
  await take("one that is another item's", 400, made(20), [free, elsewhere]);
  await take("one that an import is writing", 400, made(20), [free, begun]);
  await take("both, and the first is told", 400, made(20), [begun, elsewhere]);
  await take("keys of an item that is not there", 400, item.missing, [free]);

  await holding(bench, made(22), [card("product:23")], [["catalog.catalog-item.archived", {}]]);
  await take("one that an item had when it ended", 400, made(22), [card("product:23")]);
}

/** What a promotion cannot read, it does not decide about. Nothing applies these histories any more. */
export async function unread(bench: Bench) {
  const take = taking(bench);
  await holding(bench, made(23), [card("product:24")], [["catalog.catalog-item.created", { itemId: made(23) }]]);
  await take("one of an item with a broken history", 500, made(23), [card("product:24")]);
  await holding(bench, made(24), [card("product:25")]);
  await counted(bench, card("product:25"), made(24), {
    since: [["catalog.promotion-target.other", { version: 2 }]],
  });
  await take("one that is counted by something unknown", 500, made(24), [card("product:25")]);
}

/** Whoever comes later is told to look again, whichever stream moved. */
export async function overtaken(bench: Bench) {
  const key = card("product:30");
  await holding(bench, made(30), [key]);
  await counted(bench, key, made(30));
  const ask = bench.at(detach(made(30)), "platform admin", { method: "POST", body: { references: [key] } });
  await bothAtOnce(bench, `catalog.item-${made(30)}`, ask);
}

const tables = {
  events: "SELECT to_jsonb(row)::text AS row FROM event_store_events row ORDER BY global_position",
  // Two keys may be written in either order.
  "payloads as they are written": "SELECT payload::text AS row FROM event_store_events ORDER BY global_position",
  streams: "SELECT to_jsonb(row)::text AS row FROM event_store_streams row ORDER BY stream_id",
};

/** Every event, and an item's page once the workers have applied them. */
export async function stored(bench: Bench) {
  const { compare, databases, fixture, hosts, at } = bench;
  await bench.sync();
  for (const [name, sql] of Object.entries(tables)) {
    const rows = await compare.rows(name, (side) => databases.on(side, "catalog"), sql);
    compare.note(`${name} at all`, rows > 0 ? null : "none");
  }
  // The other routes of the Catalog are not named here, so the native host relays this one.
  await compare.same("an item after it all", 200, at(`/items/${made(1)}`, "platform admin"), { relayed: true });
  const logs = hosts.logs();
  for (const secret of fixture.secrets)
    compare.note("the logs", logs.includes(secret) ? `hold ${secret.slice(0, 12)}` : null);
}

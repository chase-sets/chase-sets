import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  NATIVE_SHARED_GROUPS,
  sharedGroupFurtherContexts,
  type NativeSharedGroupName,
} from "../src/native-shared-groups";
import { nativeRunners } from "./native-group-runners";

const ROOT = resolve(import.meta.dirname, "../../..");

/**
 * Groups whose source names a table of a context they open no session on: they use a part of a
 * crate that reads it for somebody else, or the word means something else there.
 */
const NAMED_ONLY: Readonly<Partial<Record<NativeSharedGroupName, readonly string[]>>> = {
  "account-page": ["inventory_holds"],
  "cancel-refund": [
    "settlement_marketplace_label_postage",
    "settlement_marketplace_label_postage_activation",
    "settlement_order_fulfillment_sources",
  ],
  "channel-sold": ["commercial_terms_account_pages"],
  "dispute-holds": [
    "marketplace_seller_metrics_payment_disputes",
    "ordering_order_payment_disputes",
    "support_payment_dispute_sources",
  ],
  "dispute-orders": [
    "fulfillment_payment_dispute_holds",
    "marketplace_seller_metrics_payment_disputes",
    "support_payment_dispute_sources",
  ],
  "dispute-submit": [
    "settlement_marketplace_label_postage",
    "settlement_marketplace_label_postage_activation",
    "settlement_order_fulfillment_sources",
    "settlement_wallet_spend_holds",
  ],
  "dispute-support": [
    "fulfillment_payment_dispute_holds",
    "marketplace_seller_metrics_payment_disputes",
    "ordering_order_payment_disputes",
  ],
  "funding-source": ["payments_wallet_funding_creation_reservations", "payments_wallet_funding_pages"],
  "listing-page": ["inventory_holds"],
  "metrics-disputes": [
    "fulfillment_payment_dispute_holds",
    "ordering_order_payment_disputes",
    "support_payment_dispute_sources",
  ],
  "metrics-orders": [
    "fulfillment_payment_dispute_holds",
    "ordering_order_payment_disputes",
    "support_payment_dispute_sources",
  ],
  "metrics-ships": [
    "fulfillment_payment_dispute_holds",
    "ordering_order_payment_disputes",
    "support_payment_dispute_sources",
  ],
  "metrics-support": [
    "fulfillment_payment_dispute_holds",
    "ordering_order_payment_disputes",
    "support_payment_dispute_sources",
  ],
  offer: ["inventory_holds"],
  "offer-accept": ["catalog_items"],
  "offer-batch-end": ["catalog_items"],
  // Read on the session of its source, Payments. The Payments API and its job write it, no group does.
  "payment-source": ["payments_wallet_funding_creation_reservations"],
  "sold-quantity": ["commercial_terms_account_pages"],
  "support-refund": [
    "settlement_marketplace_label_postage",
    "settlement_marketplace_label_postage_activation",
    "settlement_order_fulfillment_sources",
  ],
  wallets: ["payments_wallet_funding_creation_reservations"],
};

/**
 * Groups that put the name of a table into a statement while they run. Whoever adds one checks
 * by hand that each such table is in a context the group binds.
 */
const ASSEMBLED = ["account-closure"];

/** The tables that code outside its tests creates below a directory. */
function tablesBelow(directory: string, tables = new Set<string>()): ReadonlySet<string> {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (/\.test\.|test-support|^node_modules$/u.test(entry.name)) continue;
    if (entry.isDirectory()) tablesBelow(path, tables);
    else if (/\.(ts|sql)$/u.test(entry.name))
      for (const [, table] of readFileSync(path, "utf8").matchAll(
        /CREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?"?([a-z][a-z0-9]*_[a-z0-9_]+)/gu,
      ))
        tables.add(table!);
  }
  return tables;
}

describe("the tables the native groups read and write", () => {
  const runners = nativeRunners();
  const names = Object.keys(NATIVE_SHARED_GROUPS) as NativeSharedGroupName[];

  // Two groups pass at the same time only when the contexts they bind for their rows differ.
  // One that read another context's rows without binding it could so run beside their writer.
  it("are in the contexts each group binds for them", () => {
    // Each context has its own of these.
    const shared = tablesBelow(join(ROOT, "infrastructure"));
    const contexts = readdirSync(join(ROOT, "bounded-contexts"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map(({ name }) => ({ name, tables: tablesBelow(join(ROOT, "bounded-contexts", name)) }));
    const others = new Set(contexts.flatMap(({ tables }) => [...tables]).filter((table) => !shared.has(table)));
    const named = new Map<string, readonly string[]>();
    const namedIn = (file: string, source: string) => {
      const known = named.get(file);
      if (known) return known;
      const tables = [...new Set(source.match(/[a-z][a-z0-9]*_[a-z0-9_]+/gu))].filter((word) => others.has(word));
      named.set(file, tables);
      return tables;
    };
    const unbound: Record<string, readonly string[]> = {};
    for (const name of names) {
      const bound = new Set<string>([
        NATIVE_SHARED_GROUPS[name].targetContextName,
        ...sharedGroupFurtherContexts(name),
      ]);
      const words = [...runners.get(name)!.files].flatMap(([file, source]) => namedIn(file, source));
      const known = new Set(contexts.filter((context) => bound.has(context.name)).flatMap(({ tables }) => [...tables]));
      const found = words.filter((table) => !known.has(table));
      if (found.length > 0) unbound[name] = [...new Set(found)].sort();
    }
    expect(unbound).toEqual(NAMED_ONLY);
    // Both reach another context's rows, so the search above finds what there is.
    expect(contexts.find(({ name }) => name === "commercial-terms")!.tables).toContain(
      "commercial_terms_account_pages",
    );
    expect(runners.get("listing-stock")!.files.size).toBeGreaterThan(1);
  });

  it("are named in the source, but for the groups checked by hand", () => {
    const assembled = [...runners]
      .filter(([, { files }]) =>
        [...files.values()].some((source) =>
          /(?<!DISTINCT\s)\b(?:FROM|JOIN|INTO|UPDATE|TABLE|ONLY)\s+(?:ONLY\s+)?(?:"\s*\+|\{)/u.test(source),
        ),
      )
      .map(([name]) => name);
    expect(assembled).toEqual(ASSEMBLED);
  });

  it("covers every group of the host", () => {
    expect([...runners.keys()].filter((name) => !names.includes(name as NativeSharedGroupName))).toEqual([
      "category",
      "search",
      "picker",
    ]);
    expect(names.filter((name) => !runners.has(name))).toEqual([]);
  });
});

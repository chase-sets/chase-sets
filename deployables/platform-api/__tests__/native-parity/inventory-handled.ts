import { readFileSync } from "node:fs";
import type { PlatformApiContextName } from "../../src/config";
import type { Bench } from "./bench";
import { waitLogged } from "./checkout-changes";
import { readable } from "./compare";
import { parityConfig } from "./config";
import { sides, type Side } from "./databases";
import { after, append, applied, type Subscribed } from "./freshness";
import { some } from "./inventory-changes";
import { items } from "./inventory-fixtures";
import { all, single } from "./inventory-reads";
import { addStock } from "./inventory-receipts";

type Runner = Readonly<{
  projectionName: string;
  sourceContextName: PlatformApiContextName;
  subscriptionVersion: number;
  eventTypes: readonly string[];
  streamPrefixes: readonly string[] | "<undefined>";
}>;

/** What a read that waited too long is answered: the projections that were still behind. */
type Refusal = Readonly<{ error: Readonly<{ pending: readonly Pick<Runner, "projectionName">[] }> }>;

// Inventory's own contract says what is expected. The list the native host reads is under test.
const { runners } = JSON.parse(
  readFileSync(
    new URL("../../../../bounded-contexts/inventory/tests/worker-graph.contract.json", import.meta.url),
    "utf8",
  ),
) as Readonly<{ runners: readonly Runner[] }>;

/** Some types of each source: handled by one projection, by several, and by the workflows. */
const samples: Readonly<Partial<Record<PlatformApiContextName, readonly string[]>>> = {
  inventory: [
    "inventory.item.adjusted",
    "inventory.item.stock-authority-claimed",
    "inventory.hold.placed",
    "inventory.storage-location.updated",
    "inventory.receipt.cost-corrected",
  ],
  catalog: ["catalog.catalog-item.published", "catalog.dimension.option-revised"],
  ordering: ["ordering.order.created", "ordering.order.cancelled"],
  fulfillment: ["fulfillment.shipment.created", "fulfillment.return-shipment.facility-intake-completed.v1"],
  marketplace: ["marketplace.listing.published", "marketplace.listing.withdrawn"],
};

const of = ({ projectionName, subscriptionVersion }: Runner): Subscribed => [projectionName, subscriptionVersion];

/** With the setting on, a read waits for the events its projections select, and for no others. */
export async function handledEvents(bench: Bench) {
  const { compare } = bench;
  const sources = [...new Set(runners.map(({ sourceContextName }) => sourceContextName))];
  compare.note("the sources", [...sources].sort().join() === Object.keys(samples).sort().join() ? null : "are others");

  /** Every read of `source` up to `position`: held by exactly these projections, or answered. */
  const read = async (
    when: string,
    source: PlatformApiContextName,
    position: number,
    behind: Readonly<Record<Side, readonly Runner[]>>,
  ) => {
    // The other reads are made of what follows Inventory alone.
    const paths = source === "inventory" ? [all, ...Object.keys(some)] : [all];
    const told = await Promise.all(paths.map((path) => compare.ask(after(bench, path, { [source]: position }))));
    for (const [index, path] of paths.entries()) {
      const name = `${path} ${when}`;
      const answers = told[index]!;
      for (const side of sides) {
        const { status } = answers[side];
        const names = (these: readonly Pick<Runner, "projectionName">[]) =>
          these.map(({ projectionName }) => projectionName).sort();
        const expected = names(behind[side]).filter((projection) => some[path]?.includes(projection) ?? true);
        const held = status === 503 ? names(answers[side].json<Refusal>().error.pending) : [];
        const isRight = status === (expected.length > 0 ? 503 : 200) && held.join() === expected.join();
        compare.note(
          name,
          isRight ? null : `${side} answered ${status}, held by [${held.join()}] and not by [${expected.join()}]`,
        );
      }
      const { typescript, native } = answers;
      // By different rules they name different positions.
      if (typescript.status === native.status && (typescript.status === 200 || source === "inventory"))
        compare.note(name, compare.twins.difference(readable(typescript.text), readable(native.text)));
    }
  };

  const noted = (source: string) => `${source}.parity.noted`;
  const own = (source: string) => runners.filter(({ sourceContextName }) => sourceContextName === source);
  /** The native host has the address of the stores it changes. Of the others it still waits for the checkpoint. */
  const expected = (source: string, handling: readonly Runner[]) => ({
    typescript: handling,
    native: source === "inventory" || source === "marketplace" ? handling : own(source),
  });

  // The same reads of an event nobody handles wait without the setting and are answered with it.
  await bench.waitForHandledEvents(false);
  await bench.firstRun();
  const idle = new Map<PlatformApiContextName, number>();
  for (const source of sources) {
    const start = await append(bench, source, `${source}.handled-start`, [noted(source)]);
    await applied(bench, "inventory", source, start, own(source).map(of));
    const position = await append(bench, source, `${source}.handled-idle`, [noted(source)]);
    idle.set(source, position);
    await read(`by the checkpoint of ${source}`, source, position, {
      typescript: own(source),
      native: own(source),
    });
  }
  await bench.waitForHandledEvents(true);
  for (const [source, position] of idle)
    await read(`after an event of ${source} nobody handles`, source, position, expected(source, []));
  const logged = await waitLogged(bench, () => compare.ask(after(bench, all, { inventory: idle.get("inventory")! })));
  const skipped = Number(/skipped=(\d+)/u.exec(logged)?.[1]);
  compare.note("the waits the native host skipped", skipped === own("inventory").length ? null : logged);

  for (const source of sources) {
    for (const [n, type] of (samples[source] ?? []).entries()) {
      const handling = own(source).filter(({ eventTypes }) => eventTypes.includes(type));
      compare.note(type, handling.length > 0 ? null : "is handled by nobody");
      const position = await append(bench, source, `${source}.handled-${n}`, [type, noted(source), noted(source)]);
      await read(`before ${type} is applied`, source, position, expected(source, handling));
      await applied(bench, "inventory", source, position - 2, handling.map(of));
      await read(`once ${type} is applied`, source, position, expected(source, []));
      await applied(bench, "inventory", source, position, own(source).map(of));
    }
  }

  // The projections of Inventory select streams too.
  const type = "inventory.item.adjusted";
  const stream = "parity.handled-elsewhere";
  const selecting = own("inventory").filter(
    ({ eventTypes, streamPrefixes }) =>
      eventTypes.includes(type) &&
      (streamPrefixes === "<undefined>" || streamPrefixes.some((prefix) => stream.startsWith(prefix))),
  );
  const elsewhere = await append(bench, "inventory", stream, [type]);
  await read("after a handled type on another stream", "inventory", elsewhere, expected("inventory", selecting));
  await applied(bench, "inventory", "inventory", elsewhere, own("inventory").map(of));

  // A real change, which the projections themselves apply.
  const path = single(items.alike);
  const total = async (name: string, status: number, position: number) => {
    const answers = await compare.ask(after(bench, path, { inventory: position }));
    for (const side of sides)
      compare.note(
        name,
        answers[side].status === status ? null : `${side} answered ${answers[side].status}, not ${status}`,
      );
    return sides.map((side) => /"total_quantity":(\d+)/u.exec(answers[side].text)?.[1]).join(" and ");
  };
  const before = await total("an item before a change", 200, elsewhere);
  const [there, here] = await Promise.all(
    sides.map((side) => addStock(bench.databases.on(side, "inventory"), items.alike, 2, 4)),
  );
  compare.note("where the change is", there === here ? null : `${there} is ${here}`);
  await total("an item whose change is not applied", 503, there!);
  await bench.sync();
  const told = `${before} is then ${await total("an item whose change is applied", 200, there!)}`;
  compare.note("the stock of the item", told === "3 and 3 is then 7 and 7" ? null : told);

  // As the run was asked for, which is how a host that is restarted later starts too.
  await bench.waitForHandledEvents(parityConfig()!.handledEvents);
}

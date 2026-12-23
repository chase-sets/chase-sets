import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { collectRetentionSweepTargets } from "@chase-sets/platform-runtime/retention-sweep";
import type { WorkerHostRuntime } from "@chase-sets/platform-runtime/worker";
import { workerContextRegistry } from "../src/context-registry";
import { NATIVE_JOBS, nativeJobFurtherContexts } from "../src/native-jobs";

const HOUR_MS = 3_600_000;
const source = readFileSync(new URL("../native/src/projections/retention.rs", import.meta.url), "utf8");
const flat = (sql: string) => sql.replace(/\s+/gu, " ").trim();

/** The body of one of the table's constants. */
function constant(name: string) {
  const body = new RegExp(`^(?:pub )?const ${name}: [^=]+= &?\\[?([\\s\\S]*?)(?:^\\]|\\));$`, "mu").exec(source)?.[1];
  if (body === undefined) throw new Error(`retention.rs declares no ${name}.`);
  return body;
}
const strings = (body: string) => [...body.matchAll(/"([^"]*)"/gu)].map((match) => match[1]!);

type Sweep = Readonly<{
  name: string;
  tableName: string;
  predicateSql: string;
  orderBySql: string;
  intervalMs: number;
  batchLimit: number;
}>;

/** Each `sweep(name, table, predicate, order, hours, batch)` in a constant, with the context a tuple gives it. */
function sweeps(body: string): readonly Readonly<{ contextName?: string; sweep: Sweep }>[] {
  const text = '"([^"]*)",\\s*';
  const call = new RegExp(`(?:\\(\\s*${text})?sweep\\(\\s*${text.repeat(4)}(\\d+),\\s*(\\d+),?\\s*(?:\\)|$)`, "gu");
  const found = [...body.matchAll(call)].map(([, contextName, name, tableName, predicate, order, hours, batch]) => ({
    ...(contextName === undefined ? {} : { contextName }),
    sweep: {
      name: name!,
      tableName: tableName!,
      predicateSql: flat(predicate!),
      orderBySql: flat(order!),
      intervalMs: Number(hours) * HOUR_MS,
      batchLimit: Number(batch),
    },
  }));
  expect(found).toHaveLength(body.split("sweep(").length - 1);
  return found;
}

describe("the native host's retention sweeps", () => {
  const targets = collectRetentionSweepTargets(
    {
      mountedContexts: workerContextRegistry.map(({ contextName, module }) => ({ contextName, module, pool: {} })),
    } as unknown as WorkerHostRuntime,
    {} as never,
  );
  const declared = new Set(targets.map(({ contextName }) => contextName));

  it("delete what each context's module, its event store, its outbox and the control plane declare", () => {
    const own = sweeps(constant("OWN"));
    const eventStores = strings(constant("EVENT_STORES"));
    const outboxes = strings(constant("OUTBOXES"));
    const shared = sweeps(constant("EVENT_STORE")).map(({ sweep }) => sweep);
    const outbox = sweeps("sweep(" + constant("OUTBOX").replace(/^sweep\(/u, "")).map(({ sweep }) => sweep);
    expect([shared.length, outbox.length]).toEqual([2, 1]);

    const contexts = ["catalog", ...strings(constant("FURTHER")), "platform-control"];
    const native = contexts.map((context) => [
      context,
      [
        ...own.filter(({ contextName }) => contextName === context).map(({ sweep }) => sweep),
        ...(eventStores.includes(context) ? shared : []),
        ...(outboxes.includes(context) ? outbox : []),
      ],
    ]);
    const incumbent = [...declared].map((context) => [
      context,
      targets
        .filter(({ contextName }) => contextName === context)
        .map(({ sweep }) => ({
          ...sweep,
          predicateSql: flat(sweep.predicateSql),
          orderBySql: flat(sweep.orderBySql),
        })),
    ]);
    expect(Object.fromEntries(native)).toEqual(Object.fromEntries(incumbent));
    // Nothing is listed for a context the table does not name.
    for (const context of [...own.map(({ contextName }) => contextName), ...eventStores, ...outboxes])
      expect(contexts).toContain(context);
  });

  it("are bound to every context that declares any", () => {
    const further = strings(constant("FURTHER"));
    expect(nativeJobFurtherContexts("retention-sweeps")).toEqual(further);
    expect([NATIVE_JOBS["retention-sweeps"].targetContextName, ...further].sort()).toEqual(
      [...declared].filter((context) => context !== "platform-control").sort(),
    );
  });
});

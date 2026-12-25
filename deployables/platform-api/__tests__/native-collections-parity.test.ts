import { afterAll, beforeAll, describe, it } from "vitest";
import type { Bench } from "./native-parity/collections-bench";
import { parityConfig } from "./native-parity/config";

const config = parityConfig();
const long = 300_000;

/**
 * Sends the same requests to the TypeScript API and to the native host, on two copies of the same
 * databases, and compares the answers and then everything stored. The README of the Collections
 * crate says how to run it.
 */
describe.skipIf(!config)("the native host answers for Collections", () => {
  let bench: Bench | undefined;
  beforeAll(async () => {
    bench = await (await import("./native-parity/collections-bench")).openBench(config!);
  }, long);
  afterAll(async () => {
    await bench?.close();
  }, long);

  const phase = (name: string, load: () => Promise<(bench: Bench) => Promise<void>>) =>
    it(
      name,
      async () => {
        await (
          await load()
        )(bench!);
        bench!.compare.settle();
      },
      long,
    );

  phase("every caller on every route", async () => (await import("./native-parity/collections-reads")).callers);
  phase("reads", async () => (await import("./native-parity/collections-reads")).reads);
  phase("additions", async () => (await import("./native-parity/collections-additions")).additions);
  phase("what a guest keeps", async () => (await import("./native-parity/collections-guests")).guestLists);
  phase("reads after a write", async () => (await import("./native-parity/collections-guests")).readAfterWrite);
  phase("recovery", async () => (await import("./native-parity/collections-recovery")).recovery);
  phase("a crash and a caller who leaves", async () => (await import("./native-parity/collections-failures")).failures);
  phase("relayed requests", async () => (await import("./native-parity/collections-failures")).relayed);
  phase("everything stored", async () => (await import("./native-parity/collections-failures")).stored);
  phase("many at once", async () => (await import("./native-parity/collections-failures")).races);
});

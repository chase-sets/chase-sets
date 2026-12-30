import { afterAll, beforeAll, describe, it } from "vitest";
import type { Bench, Subject } from "./bench";
import { parityConfig } from "./config";

const long = 300_000;

/**
 * Sends the same requests to the TypeScript API and to the native host, on two copies of the same
 * databases, and compares the answers and then everything stored. The README of the context's native
 * crate says how to run it. Unless it was asked for, neither host is loaded.
 */
export function describeParity(
  name: string,
  subject: () => Promise<Subject>,
  phases: Readonly<Record<string, () => Promise<(bench: Bench) => Promise<void>>>>,
) {
  const config = parityConfig();
  describe.skipIf(!config)(name, () => {
    let bench: Bench | undefined;
    beforeAll(async () => {
      bench = await (await import("./bench")).openBench(config!, await subject());
    }, long);
    afterAll(async () => {
      if (config?.handledEvents) console.info(`${name}, reads that did not wait:`, bench?.compare.early);
      await bench?.close();
    }, long);
    for (const [phase, load] of Object.entries(phases))
      it(
        phase,
        async () => {
          await (
            await load()
          )(bench!);
          bench!.compare.settle();
        },
        long,
      );
  });
}

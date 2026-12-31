import { afterAll, beforeAll, describe, it } from "vitest";
import type { Bench, Subject } from "./bench";
import { parityConfig } from "./config";

const long = 300_000;

/**
 * Sends the same requests to the TypeScript API and to the native host, on two copies of the same
 * databases, and compares the answers and then everything stored. The README of the context's native
 * crate says how to run it. Unless it was asked for, neither host is loaded.
 *
 * Both hosts are given `settings`. Some of the TypeScript API's are read as its modules load, so those are in
 * the environment before anything is.
 */
export function describeParity(
  name: string,
  subject: () => Promise<Subject>,
  phases: Readonly<Record<string, () => Promise<(bench: Bench) => Promise<void>>>>,
  settings: Readonly<Record<string, string>> = {},
) {
  const config = parityConfig();
  describe.skipIf(!config)(name, () => {
    let bench: Bench | undefined;
    beforeAll(async () => {
      Object.assign(process.env, settings);
      bench = await (await import("./bench")).openBench(config!, await subject(), settings);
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

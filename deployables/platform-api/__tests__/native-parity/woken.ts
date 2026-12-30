import type { EventEmitter } from "node:events";
import type { PgPoolClient } from "@chase-sets/event-core-postgres";
import type { PlatformApiContextName } from "../../src/config";
import type { Bench } from "./bench";
import { sides, type Side } from "./databases";

/** What the workers are woken with while something runs, on each side. */
export type Woken = (bench: Bench, during: () => Promise<void>) => Promise<Record<Side, string[]>>;

/**
 * Listens beside the workers of a context. `listen` is the spec's: only a spec may listen, and the repository
 * keeps an exact list of what else does.
 */
export const woken =
  (context: PlatformApiContextName, listen: (client: PgPoolClient) => Promise<unknown>): Woken =>
  async ({ databases }, during) => {
    const heard: Record<Side, string[]> = { typescript: [], native: [] };
    const clients = await Promise.all(sides.map((side) => databases.on(side, context).connect()));
    try {
      for (const [index, client] of clients.entries()) {
        (client as unknown as EventEmitter).on("notification", ({ payload }: Readonly<{ payload?: string }>) =>
          heard[sides[index]!].push(payload ?? ""),
        );
        await listen(client);
      }
      await during();
      // A client is told with the answer to what it asks next.
      for (const client of clients) await client.query("SELECT 1");
    } finally {
      // A connection that listens is not used for anything else.
      for (const client of clients) client.release(true);
    }
    return heard;
  };

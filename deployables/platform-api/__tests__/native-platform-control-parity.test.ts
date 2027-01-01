import type { EventEmitter } from "node:events";
import type { Side } from "./native-parity/databases";
import type { Woken } from "./native-parity/platform-control-routes";
import { describeParity } from "./native-parity/spec";

const routes = () => import("./native-parity/platform-control-routes");
const status = () => import("./native-parity/platform-control-status");
const events = () => import("./native-parity/platform-control-events");

// Listens beside whoever follows an operation. Only a spec may: the repository keeps an exact list of what else listens.
const woken: Woken = async ({ databases }, during) => {
  const { sides } = await import("./native-parity/databases");
  const heard: Record<Side, string[]> = { typescript: [], native: [] };
  const clients = await Promise.all(sides.map((side) => databases.on(side, "platform-operations").connect()));
  try {
    for (const [index, client] of clients.entries()) {
      (client as unknown as EventEmitter).on("notification", ({ payload }: Readonly<{ payload?: string }>) =>
        heard[sides[index]!].push(payload ?? ""),
      );
      await client.query("LISTEN platform_projection_operation_events");
    }
    await during();
    // A client is told with the answer to what it asks next.
    for (const client of clients) await client.query("SELECT 1");
  } finally {
    for (const client of clients) {
      (client as unknown as EventEmitter).removeAllListeners("notification");
      await client.query("UNLISTEN *");
      client.release();
    }
  }
  return heard;
};

describeParity(
  "the native host answers what operators ask of the projections",
  async () => (await import("./native-parity/platform-control-subject")).platformControl,
  {
    // First, while no host has read the databases.
    "what a host knows before it reads": async () => (await status()).unread,
    "how far the projections are": async () => (await status()).refreshes,
    "how far a projection is with a source": async () => (await status()).checkpoints,
    "what the projections are stuck at": async () => (await status()).stuckStreams,
    "what a host says of itself": async () => (await status()).health,
    "what the workers said": async () => (await status()).snapshots,
    "every caller of the state": async () => (await status()).statusCallers,
    "every caller on every route": async () => (await routes()).callers,
    operations: async () => (await routes()).reads,
    "an operation that is followed": async () => (await events()).followed,
    "work that is asked for": async () => (await routes()).asking,
    "work that is called off": async () => (await routes()).cancelling(woken),
    "the state of the wakes": async () => (await routes()).wakes,
    "many at once": async () => (await routes()).races,
    "a host that dies": async () => (await routes()).failures,
  },
);

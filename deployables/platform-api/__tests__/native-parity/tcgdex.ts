import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Side } from "./databases";

/** Whom both hosts ask. */
const provider = "https://api.tcgdex.net";

/** What is answered of a set. No status means that nothing is answered at all. */
export type Reply = Readonly<{ status?: number; text?: string; after?: number }>;

export type Tcgdex = Readonly<{
  /** Where the native host asks. */
  address: string;
  /** What is told of each set from now on, by its id. Of any other there is nothing. */
  answer: (replies: Readonly<Record<string, Reply>>) => void;
  /** What was asked since the last time, in the order of the alphabet. */
  asked: (side: Side) => readonly string[];
  close: () => Promise<void>;
}>;

/** What TCGdex says of a set, with what is to be another way. */
export const set = (setId: string, more: Readonly<Record<string, unknown>> = {}): Reply => ({
  status: 200,
  text: JSON.stringify({
    id: setId,
    name: `Set ${setId}`,
    serie: { id: "sv", name: "Scarlet & Violet" },
    abbreviation: { official: `T-${setId}` },
    releaseDate: "2024-03-22",
    cardCount: { total: 7, official: 5 },
    cards: [],
    ...more,
  }),
});

/**
 * Stands in for TCGdex on this machine, for each side under a path of its own. Nobody asks TCGdex itself while it
 * does: whatever the TypeScript API asks there comes here.
 */
export async function startTcgdex(): Promise<Tcgdex> {
  const asked = new Map<string, string[]>();
  let replies: Readonly<Record<string, Reply>> = {};
  const server = createServer((request, response) => {
    const [, side = "", ...path] = (request.url ?? "").split("/");
    asked.set(side, [...(asked.get(side) ?? []), `${request.method} ${path.join("/")}`]);
    const setId = decodeURIComponent(path.at(-1) ?? "");
    const { status, text = "{}", after = 0 } = replies[setId] ?? { status: 404 };
    setTimeout(() => {
      if (status === undefined) response.destroy();
      else response.writeHead(status, { "content-type": "application/json" }).end(text);
    }, after).unref();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const address = (side: Side) => `http://127.0.0.1:${port}/${side}`;
  const { fetch } = globalThis;
  globalThis.fetch = async (input, init) => {
    const { origin, host, pathname, search } = new URL(input instanceof Request ? input.url : input);
    if (origin !== provider) return fetch(input, init);
    if (input instanceof Request) throw new Error("TCGdex is asked by its address.");
    return fetch(`${address("typescript")}/${host}${pathname}${search}`, init);
  };
  return {
    address: address("native"),
    answer: (next) => {
      replies = next;
    },
    asked: (side) => {
      const since = asked.get(side) ?? [];
      asked.delete(side);
      return since.sort();
    },
    close: async () => {
      globalThis.fetch = fetch;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

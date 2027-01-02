import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Side } from "./databases";

/** What both hosts send. They are nobody's. */
export const scrydexKey = "scrydex-parity-key";
export const scrydexTeam = "scrydex-parity-team";
export type Asked = Readonly<{ path: string; accept: string | undefined; hasKey: boolean; hasTeam: boolean }>;
/** No status means that nothing is answered at all. */
export type Reply = Readonly<{
  status?: number;
  headers?: Readonly<Record<string, string>>;
  text: string;
  /** How long it takes. Without it, late enough for others to ask meanwhile. */
  after?: number;
}>;

/** What answers for a provider on this machine. */
export type StandIn = Readonly<{
  /** Where the native host asks. */
  address: string;
  /** What everybody is answered from now on, whatever is asked or by what is asked. */
  answer: (reply: Reply | ((path: string) => Reply)) => void;
  /** What was asked since the last time. */
  asked: (side: Side) => readonly Asked[];
  close: () => Promise<void>;
}>;
export type Scrydex = StandIn;

/** Stands in for Scrydex, whose account the native host asks for below `account/v1`. */
export const startScrydex = () => standIn(["api.scrydex.com"], "", "/account/v1");

/** Who is asked for lists and sets, and costs nothing. */
const freeHosts = [
  "api.tcgdex.net",
  "mtgjson.com",
  "lorcanajson.org",
  "api.lorcast.com",
  "api.scryfall.com",
  "db.ygoprodeck.com",
  "raw.githubusercontent.com",
];

/** Stands in for the providers that cost nothing. What is asked of one begins with its name on both sides. */
export const startFreeProviders = () => standIn(freeHosts, "/<host>");

/**
 * Stands in for providers on this machine, for each side under a path of its own. Nobody asks the providers
 * themselves while it does: whatever the TypeScript API asks there comes here, below `place`, in which `<host>` is
 * who was asked. The native host is sent to `below`.
 */
async function standIn(hosts: readonly string[], place: string, below = ""): Promise<StandIn> {
  const asked = new Map<string, Asked[]>();
  let reply: Reply | ((path: string) => Reply) = { status: 500, text: "{}" };
  const server = createServer((request, response) => {
    const [, side = "", ...path] = (request.url ?? "").split("/");
    const { accept, "x-api-key": key, "x-team-id": team } = request.headers;
    const one = { path: path.join("/"), accept, hasKey: key === scrydexKey, hasTeam: team === scrydexTeam };
    asked.set(side, [...(asked.get(side) ?? []), one]);
    const { status, headers, text, after = 150 } = typeof reply === "function" ? reply(one.path) : reply;
    setTimeout(() => {
      if (status === undefined) response.destroy();
      else response.writeHead(status, { "content-type": "application/json", ...headers }).end(text);
    }, after).unref();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const address = (side: Side) => `http://127.0.0.1:${port}/${side}`;
  const { fetch } = globalThis;
  globalThis.fetch = async (input, init) => {
    const { host, pathname, search } = new URL(input instanceof Request ? input.url : input);
    if (!hosts.includes(host)) return fetch(input, init);
    if (input instanceof Request) throw new Error("A provider is asked by its address.");
    return fetch(`${address("typescript")}${place.replace("<host>", host)}${pathname}${search}`, init);
  };
  return {
    address: `${address("native")}${below}`,
    answer: (next) => {
      reply = next;
    },
    asked: (side) => {
      const since = asked.get(side) ?? [];
      asked.delete(side);
      return since;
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

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/** The key both hosts send, and that of the TypeScript API behind the native one. They are nobody's. */
export const voyageKey = "voyage-parity-key";
export const voyageKeyBehind = `${voyageKey}-behind`;
/** How long both hosts wait for what words mean. Longer than usual, for a machine that has much to do. */
export const embeddingWaitMs = 2_000;
/** Whom the TypeScript API asks. */
const provider = "https://api.voyageai.com";

/** Who asks: the TypeScript API alone, the native host, or the TypeScript API behind it. */
export type Asker = "typescript" | "native" | "behind";
export type Asked = Readonly<{ body: string; type: string | undefined; authorization: string | undefined }>;

export type Voyage = Readonly<{
  /** Where the native host asks. */
  address: string;
  /** What was asked since the last time. */
  asked: (asker: Asker) => readonly Asked[];
  close: () => Promise<void>;
}>;

const dimensions = 1_024;
const vector = (...first: readonly number[]) => [...first, ...new Array<number>(dimensions - first.length).fill(0)];
const told = (...embeddings: readonly unknown[]) =>
  JSON.stringify({
    object: "list",
    data: embeddings.map((embedding, index) => ({ object: "embedding", embedding, index })),
    model: "voyage-4-lite",
    usage: { total_tokens: 3 },
  });

type Reply = Readonly<{ status?: number; headers?: Readonly<Record<string, string>>; text: string; afterMs?: number }>;

/** What is answered for a search that begins with one of these words. Any other means the same as Pikachu. */
export const replies: Readonly<Record<string, Reply>> = {
  zzslow: { text: told(vector(1)), afterMs: embeddingWaitMs + 1_500 },
  zzrefused: { status: 401, text: "{}" },
  zzlimited: { status: 429, headers: { "retry-after": "1" }, text: "{}" },
  zzdown: { status: 503, text: "no" },
  zzshort: { text: told([1, 0]) },
  zzmany: { text: told(vector(1), vector(1)) },
  zznone: { text: told() },
  zzzero: { text: told(vector()) },
  zzwords: { text: told(vector(1).map(String)) },
  zzgarbled: { text: '{"data": [' },
  zzlate: { text: told(vector(1)), afterMs: 300 },
  // Only its direction counts.
  zzlong: { text: told(vector(3)) },
  zzfar: { text: told(vector(-1)) },
};

/** Stands in for Voyage on this machine, for each host under a path of its own. */
export async function startVoyage(): Promise<Voyage> {
  const asked = new Map<string, Asked[]>();
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const { authorization, "content-type": type } = request.headers;
      const path = request.url ?? "";
      asked.set(path, [...(asked.get(path) ?? []), { body, type, authorization }]);
      const [text = ""] = (JSON.parse(body) as Readonly<{ input: readonly string[] }>).input;
      const reply = replies[text.split(" ")[0] ?? ""] ?? { text: told(vector(1)) };
      const answer = () =>
        response
          .writeHead(reply.status ?? 200, { "content-type": "application/json", ...reply.headers })
          .end(reply.text);
      // It is answered in its own time, whether or not anyone still waits.
      setTimeout(answer, reply.afterMs ?? 0).unref();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const address = (asker: Asker) => `http://127.0.0.1:${port}/${asker}`;
  // The TypeScript API asks one address only. Whatever it asks there comes here.
  const { fetch } = globalThis;
  globalThis.fetch = async (input, init) => {
    const { origin } = new URL(input instanceof Request ? input.url : input);
    if (origin !== provider) return fetch(input, init);
    const key = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "");
    if (key !== voyageKey && key !== voyageKeyBehind) throw new Error("Nobody asks Voyage here.");
    return fetch(address(key === voyageKey ? "typescript" : "behind"), init);
  };
  return {
    address: address("native"),
    asked: (asker) => {
      const since = asked.get(`/${asker}`) ?? [];
      asked.delete(`/${asker}`);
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

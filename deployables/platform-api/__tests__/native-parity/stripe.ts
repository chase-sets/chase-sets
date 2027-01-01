import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Twins } from "./compare";
import { sides, type Side } from "./databases";

/** The keys both hosts are given. Nobody ever gave them out, and they are sent to this machine only. */
export const keys = {
  secret: "sk_test_parity",
  publishable: "pk_test_parity",
  webhook: "whsec_parity",
  webhookBefore: "whsec_parity_before",
} as const;

/** What Stripe says to one request. */
export type Reply = Readonly<{
  /** 200 unless it is said. */
  status?: number;
  /** Text goes as it is, anything else as JSON. */
  body?: unknown;
  /** What it says besides, such as the name it gives the request. */
  headers?: Readonly<Record<string, string>>;
  /** Milliseconds until it is said. */
  after?: number;
  /** The connection ends halfway through the body, or before anything is said. */
  ends?: "early" | "unsaid";
}>;

/** One answer for everything, or what is said to a request for a path with this body. */
type Always = Reply | ((path: string, body: string, side: Side) => Reply);

type Asked = Readonly<{ method: string; path: string; headers: readonly string[]; body: string }>;

/** What a client says of itself, of its connection and of its own trace. All else has to be the same. */
const ofTheClient = new Set([
  "accept",
  "accept-encoding",
  "accept-language",
  "connection",
  "host",
  "sec-fetch-mode",
  "traceparent",
  "tracestate",
  "user-agent",
]);

async function standIn(side: Side) {
  const asked: Asked[] = [];
  let next: Reply[] = [];
  let always: Always | undefined;
  const say = (response: ServerResponse, { status = 200, body = "", headers = {}, ends }: Reply) => {
    if (ends === "unsaid") return response.destroy();
    const text = typeof body === "string" ? body : JSON.stringify(body);
    const more = ends === "early" ? 10 : 0;
    response.writeHead(status, {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(text) + more),
      ...headers,
    });
    if (more === 0) return response.end(text);
    return response.write(text, () => response.destroy());
  };
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const headers: string[] = [];
      for (let at = 0; at < request.rawHeaders.length; at += 2) {
        const name = request.rawHeaders[at]!.toLowerCase();
        if (!ofTheClient.has(name)) headers.push(`${name}: ${request.rawHeaders[at + 1]}`);
      }
      const [path, body] = [request.url ?? "", Buffer.concat(chunks).toString("latin1")];
      asked.push({ method: request.method ?? "", path, headers: headers.sort(), body });
      const usual = typeof always === "function" ? always(path, body, side) : always;
      const reply = next.shift() ?? usual ?? { ends: "unsaid" };
      if (reply.after === undefined) say(response, reply);
      else setTimeout(() => say(response, reply), reply.after);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    asked,
    answers: (replies: readonly Reply[], then?: Always) => {
      asked.length = 0;
      next = [...replies];
      always = then;
    },
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

type Alike = Readonly<{
  /** Knows the ids that each side minted for itself. */
  twins?: Twins;
  /** Whether they may ask in any order, as of several things at once. */
  isUnordered?: boolean;
}>;

export type StripeStandIns = Readonly<{
  urls: Readonly<Record<Side, string>>;
  /** What tells the native host of its account. */
  settings: Readonly<Record<string, string>>;
  /** What each side is told, in this order, and what it is told after that. Forgets what was asked before. */
  answers: (replies: readonly Reply[], then?: Always) => void;
  /** What each side asked since then. */
  asked: () => Readonly<Record<Side, readonly Asked[]>>;
  /** Where the two sides asked something else, or not so many times. */
  difference: (times?: number, alike?: Alike) => string | null;
  close: () => Promise<void>;
}>;

/** Without its length, which would be the first difference of all. */
const unmeasured = (request: string) => request.replace(/content-length: \d+/u, "content-length");

/** Stands in for Stripe on this machine, for each side alone, and keeps every request to the byte. */
export async function startStripe(): Promise<StripeStandIns> {
  const [typescript, native] = await Promise.all(sides.map(standIn));
  const both = { typescript: typescript!, native: native! };
  const asked = () => ({ typescript: both.typescript.asked, native: both.native.asked });
  return {
    urls: { typescript: both.typescript.url, native: both.native.url },
    settings: {
      NATIVE_STRIPE_SECRET_KEY: keys.secret,
      NATIVE_STRIPE_API_BASE_URL: both.native.url,
      STRIPE_PUBLISHABLE_KEY: keys.publishable,
      STRIPE_WEBHOOK_SECRET: keys.webhook,
      STRIPE_WEBHOOK_SECRET_PREVIOUS: keys.webhookBefore,
      STRIPE_CONNECT_WEBHOOK_SECRET: keys.webhook,
      STRIPE_CONNECT_WEBHOOK_SECRET_PREVIOUS: keys.webhookBefore,
    },
    answers: (replies, then) => {
      for (const side of sides) both[side].answers(replies, then);
    },
    asked,
    difference: (times, { twins, isUnordered = false } = {}) => {
      const [one, other] = sides.map((side) => {
        const all = asked()[side].map((request) => {
          const text = JSON.stringify(request);
            // An id behind an escaped colon, slash, comma or equals sign looks like the end of a longer word.
            return twins ? text.replaceAll(/%(?:2C|2F|3A|3D)/gu, "$& ") : text;
        });
        return isUnordered ? all.sort() : all;
      }) as [string[], string[]];
      if (one.length !== other.length || (times !== undefined && one.length !== times))
        return `asked Stripe ${one.length} and ${other.length} times${times === undefined ? "" : `, not ${times}`}`;
      const at = one.findIndex((request, n) =>
        twins ? twins.difference(request, other[n]!) !== null : request !== other[n],
      );
      if (at < 0) return null;
      const what = twins ? ` (${twins.difference(unmeasured(one[at]!), unmeasured(other[at]!))})` : "";
      return `asked Stripe${what} ${one[at]} and ${other[at]}`;
    },
    close: async () => {
      for (const side of sides) await both[side].close();
    },
  };
}

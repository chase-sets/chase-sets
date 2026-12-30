import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";

/** What eBay says to one request. */
export type EbayAnswer = Readonly<{
  /** 200 unless it says so. */
  status?: number;
  headers?: Readonly<Record<string, string>>;
  /** A text or bytes go out as they are and anything else as JSON. Without it the answer has no body. */
  gives?: unknown;
}>;
/** What a script has for one request. What it leaves out is as the route says. */
export type EbayReply = EbayAnswer &
  Readonly<{
    /** Ends the connection instead of answering. */
    hangsUp?: true;
    /** Happens before eBay answers. */
    first?: () => Promise<unknown>;
  }>;
/** Something eBay can be asked: what a script calls the request, and what eBay says to it. Undefined for any other. */
export type EbayRoute<Key extends string = string> = (
  request: Readonly<{ method: string; url: URL; headers: IncomingHttpHeaders; body: string }>,
) => readonly [key: Key, answer: EbayAnswer] | undefined;
/** A request as it came, to be compared whole. `about` is its method and address. */
export type EbayAsked = Readonly<{ about: string; headers: IncomingHttpHeaders; body: string }>;
/** The seller who signs in next, the refresh token that eBay gives for them, and how long its two tokens last. */
export type EbaySignIn = Readonly<{
  subject: string;
  refresh: string;
  accessSeconds?: number;
  refreshSeconds?: number;
}>;

/** What a client adds to a request by itself, Node's `fetch` more of it than the native one. */
const added = ["host", "connection", "user-agent", "accept-encoding", "sec-fetch-mode", "pragma", "cache-control"];
const given = (headers: IncomingHttpHeaders): IncomingHttpHeaders =>
  Object.fromEntries(
    Object.entries(headers).filter(([name, value]) => !added.includes(name) && value !== "*" && value !== "*/*"),
  );

/** What eBay says to a call for a seller that names no language it knows. Node's own is "*". */
const languageRefused: EbayAnswer = {
  status: 400,
  gives: { errors: [{ errorId: 25709, message: "Invalid value for header Accept-Language." }] },
};

/**
 * Stands in for eBay on this machine. The first of `routes` that knows a request says what eBay answers to it, but for
 * what the script has instead, and the request is kept. A seller who signs in or out is answered, and that is not kept.
 */
export async function startEbayStandIn<Key extends string>(...routes: readonly EbayRoute<Key>[]) {
  type Script = Readonly<Partial<Record<Key, readonly EbayReply[]>>>;
  const send = globalThis.fetch;
  const asked: EbayAsked[] = [];
  const unknown: string[] = [];
  let script: Readonly<Record<string, readonly EbayReply[] | undefined>> = {};
  let left = new Map<string, EbayReply[]>();
  let seller: EbaySignIn | undefined;
  let aside = false;
  const rewind = () => {
    left = new Map(Object.entries(script).map(([key, replies = []]) => [key, [...replies]]));
  };
  const signs = (about: string, body: string): EbayAnswer | undefined => {
    if (about === "POST /identity/v1/oauth2/token/revoke") return { gives: {} };
    if (!seller) return undefined;
    const { subject, refresh, accessSeconds = 7200, refreshSeconds = 47_304_000 } = seller;
    if (about === "GET /commerce/identity/v1/user/") return { gives: { userId: subject } };
    const kind = new URLSearchParams(body).get("grant_type");
    if (about !== "POST /identity/v1/oauth2/token" || kind !== "authorization_code") return undefined;
    return {
      gives: {
        access_token: "access-for-" + refresh,
        expires_in: accessSeconds,
        refresh_token: refresh,
        refresh_token_expires_in: refreshSeconds,
        token_type: "User Access Token",
      },
    };
  };
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const say = ({ status = 200, headers, gives }: EbayAnswer) => {
        response.writeHead(status, {
          ...(gives === undefined ? {} : { "content-type": "application/json" }),
          ...headers,
        });
        const whole = gives === undefined || typeof gives === "string" || gives instanceof Uint8Array;
        response.end(whole ? gives : JSON.stringify(gives));
      };
      const { method = "", url: address = "", headers } = request;
      const [about, body] = [`${method} ${address}`, Buffer.concat(chunks).toString("utf8")];
      const url = new URL(address, "http://127.0.0.1");
      const taken = routes.reduce<ReturnType<EbayRoute<Key>>>(
        (taken, route) => taken ?? route({ method, url, headers, body }),
        undefined,
      );
      if (!taken) {
        const answer = signs(about, body);
        if (!answer) unknown.push(about);
        return say(answer ?? { status: 501 });
      }
      const [key, usual] = taken;
      const refused = url.pathname.startsWith("/sell/") && headers["accept-language"] !== "en-US";
      if (aside) return say(refused ? languageRefused : usual);
      asked.push({ about, headers: given(headers), body });
      if (refused) return say(languageRefused);
      const reply: EbayReply = { ...usual, ...left.get(key)?.shift() };
      const { first, hangsUp, ...answer } = reply;
      void (async () => {
        await first?.();
        if (hangsUp) response.destroy();
        else say(answer);
      })();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    /** `fetch` for whoever knows eBay by its own addresses. All of them are the stand-in's, and nothing else is reached. */
    fetch: (async (input, init) => {
      const path = /^https:\/\/(?:api|apiz|graphqlapi)\.(?:sandbox\.)?ebay\.com(\/.*)$/u.exec(String(input))?.[1];
      if (path) return send(base + path, init);
      unknown.push(String(input));
      throw new Error("unexpected request");
    }) satisfies typeof fetch,
    grants: (next: EbaySignIn) => {
      seller = next;
    },
    /** Replies by what their request is called, each list in the order they are asked for. */
    says: (next: Script) => {
      script = next;
      rewind();
    },
    /** What was asked since the last look. The script starts over. */
    asked: () => {
      if (unknown.length) throw new Error("no route knows " + unknown.join(", "));
      rewind();
      return asked.splice(0);
    },
    /** Something for which eBay is asked too, but which is not looked at. The script has no part in it. */
    aside: async <T>(work: () => Promise<T>) => {
      aside = true;
      try {
        return await work();
      } finally {
        aside = false;
      }
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

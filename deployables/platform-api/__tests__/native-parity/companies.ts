import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

type Company = "google" | "facebook";
/** What each company knows us by. Nobody is sent to one, and nothing here is a secret of anybody. */
export const companies = {
  google: { clientId: "parity-client", clientSecret: "offline" },
  facebook: { clientId: "parity-page", clientSecret: "offline-too" },
} as const satisfies Record<Company, unknown>;

/** What a company says of whoever comes back with a code, which holds it. */
export type Said = Readonly<{
  profile?: unknown;
  /** Of the workspace, as only the signed token says it. */
  workspace?: unknown;
  /** The answers in place of the usual ones, and the statuses. */
  token?: unknown;
  statuses?: readonly [token: number, profile: number];
}>;
const packed = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
export const codeOf = (said: Said) => packed(said);

const tokens: Readonly<Record<string, Company>> = {
  "oauth2.googleapis.com/token": "google",
  "graph.facebook.com/v20.0/oauth/access_token": "facebook",
};
const profiles: Readonly<Record<string, Company>> = {
  "openidconnect.googleapis.com/v1/userinfo": "google",
  "graph.facebook.com/me?fields=id,name,email,first_name,last_name": "facebook",
};
export const isOfACompany = (host: string) =>
  [...Object.keys(tokens), ...Object.keys(profiles)].some((address) => address.startsWith(`${host}/`));

type Asked = Readonly<{ method: string; authorization: string | null; type: string | null; body: string }>;
type Told = Readonly<{ status: number; body: string }>;
const refused: Told = { status: 400, body: '{"error":"invalid_request"}' };
const text = (body: unknown) => (typeof body === "string" ? body : JSON.stringify(body));

/** The company answers only what is asked as it wants it, from us and for the address the browser came back to. */
export function askACompany(address: string, { method, authorization, type, body }: Asked): Told {
  const read = (code: string): Said | null => {
    try {
      return JSON.parse(Buffer.from(code, "base64url").toString("utf8")) as Said;
    } catch {
      return null;
    }
  };
  const asked = tokens[address];
  if (asked) {
    const form = Object.fromEntries(new URLSearchParams(body));
    const { client_id, client_secret, code = "", grant_type, redirect_uri = "", ...more } = form;
    const { clientId, clientSecret } = companies[asked];
    const back = new RegExp(`^https?://[a-z.]+/api/auth/social/${asked}/callback$`, "u");
    const said = read(code);
    const isAsWanted =
      method === "POST" &&
      type?.startsWith("application/x-www-form-urlencoded") === true &&
      client_id === clientId &&
      client_secret === clientSecret &&
      grant_type === "authorization_code" &&
      back.test(redirect_uri) &&
      Object.keys(more).length === 0;
    if (!isAsWanted || said === null) return refused;
    const { workspace, token, statuses } = said;
    const shown = workspace === undefined ? {} : { id_token: `x.${packed({ hd: workspace })}.y` };
    return { status: statuses?.[0] ?? 200, body: text(token ?? { access_token: `${asked}.${code}`, ...shown }) };
  }
  const shown = authorization?.startsWith("Bearer ") ? authorization.slice(7).split(".") : [];
  const said = profiles[address] === shown[0] && method === "GET" ? read(shown[1] ?? "") : null;
  return said === null ? refused : { status: said.statuses?.[1] ?? 200, body: text(said.profile ?? {}) };
}

/** Stands in for both, for the native host: what goes to a company goes to a path that begins with its name. */
export async function startCompanies() {
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const { authorization = null, "content-type": type = null } = request.headers;
      const body = Buffer.concat(chunks).toString("utf8");
      const asked = { method: request.method ?? "", authorization, type, body };
      const told = askACompany((request.url ?? "").slice(1), asked);
      response.writeHead(told.status, { "content-type": "application/json" }).end(told.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

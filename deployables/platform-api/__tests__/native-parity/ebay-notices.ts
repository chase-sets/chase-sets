import { createECDH, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  parseChannelCredentialKeyring,
  parseEbayAccountDeletionConfiguration,
  parseEbayApplicationKeyAuthorityConfiguration,
  parseEbayOAuthConfiguration,
} from "@chase-sets/channels/server";
import type { Side } from "./databases";
import { sellerTokens, signingIn } from "./ebay-grants";
import { shelved, type Told } from "./ebay-shelf";

/** What eBay has of us in a test. Nothing here is a secret of anybody, and eBay itself is never asked. */
const application = { id: "parity-application", secret: "parity-application-secret", ruName: "parity-runame" };
export const proof = "parity_verification_token_0123456789";
export const endpoint = "https://parity.example/api/channels-webhooks/ebay/account-deletion";
const accessToken = "parity-access-token";

const filled = (byte: number) => Buffer.alloc(32, byte).toString("base64");
/** The root key, which only fingerprints are made with, and two that seal. */
export const keyringOf = (activeKeyId: string, names = ["ebay-subject-root-v1", "old", "new"]) =>
  JSON.stringify({
    activeKeyId,
    keys: names.map((keyId) => ({
      keyId,
      keyBase64: filled(["ebay-subject-root-v1", "old", "new"].indexOf(keyId) + 1),
    })),
  });

export type EbaySettings = Readonly<Record<string, string>>;
/** The settings of both hosts, unless a test takes some away. */
export const ebaySettings = {
  EBAY_ACCOUNT_DELETION_ENDPOINT: endpoint,
  EBAY_ACCOUNT_DELETION_VERIFICATION_TOKEN: proof,
  EBAY_APPLICATION_CLIENT_ID: application.id,
  EBAY_APPLICATION_CLIENT_SECRET: application.secret,
  CHANNELS_CREDENTIAL_KEYRING_JSON: keyringOf("old"),
  EBAY_OAUTH_RUNAME: application.ruName,
  EBAY_LISTING_LABELS_ENABLED: "true",
  EBAY_LISTING_STOCK_ENABLED: "true",
  EBAY_LISTING_PHOTOS_ENABLED: "true",
} as const satisfies EbaySettings;

/** As `config.ts` reads them where it is not production. */
export const ebayPorts = (settings: EbaySettings) => ({
  channelCredentialKeyring: parseChannelCredentialKeyring(settings.CHANNELS_CREDENTIAL_KEYRING_JSON),
  ebayAccountDeletionConfiguration: parseEbayAccountDeletionConfiguration(
    settings.EBAY_ACCOUNT_DELETION_ENDPOINT,
    settings.EBAY_ACCOUNT_DELETION_VERIFICATION_TOKEN,
    parseEbayApplicationKeyAuthorityConfiguration(
      settings.EBAY_APPLICATION_CLIENT_ID,
      settings.EBAY_APPLICATION_CLIENT_SECRET,
      "sandbox",
    ),
  ),
  ebayOAuthConfiguration: parseEbayOAuthConfiguration(
    "sandbox",
    settings.EBAY_APPLICATION_CLIENT_ID,
    settings.EBAY_APPLICATION_CLIENT_SECRET,
    settings.EBAY_OAUTH_RUNAME,
  ),
  ebayListingLabelsEnabled: settings.EBAY_LISTING_LABELS_ENABLED === "true",
  ebayListingStockEnabled: settings.EBAY_LISTING_STOCK_ENABLED === "true",
  ebayListingPhotosEnabled: settings.EBAY_LISTING_PHOTOS_ENABLED === "true",
});
export type EbayPorts = ReturnType<typeof ebayPorts>;

/** A key that is the same in every run. */
function keyOf(number: number, curve: "P-256" | "P-384" = "P-256") {
  const ec = createECDH(curve === "P-256" ? "prime256v1" : "secp384r1");
  const size = curve === "P-256" ? 32 : 48;
  const d = Buffer.alloc(size);
  d[size - 1] = number;
  ec.setPrivateKey(d);
  const point = ec.getPublicKey();
  const [x, y] = [point.subarray(1, size + 1), point.subarray(size + 1)];
  const jwk = {
    kty: "EC",
    crv: curve,
    d: d.toString("base64url"),
    x: x.toString("base64url"),
    y: y.toString("base64url"),
  };
  const privateKey = createPrivateKey({ format: "jwk", key: jwk });
  return { privateKey, pem: createPublicKey(privateKey).export({ format: "pem", type: "spki" }).toString() };
}
const own = keyOf(1);
const other = keyOf(2);
const longer = keyOf(3, "P-384");

const key = (more: Readonly<Record<string, unknown>> = {}) => ({
  body: { algorithm: "ECDSA", digest: "SHA1", key: own.pem, ...more },
});
/** What eBay answers for each name of a key. One that is not here is like `own`. */
const keys: Readonly<Record<string, Told>> = {
  "in-one-line": key({ key: own.pem.replaceAll("\n", "") }),
  bare: key({ key: own.pem.replaceAll(/-----[A-Z ]+-----|\n/gu, ""), algorithm: "ec" }),
  sha256: key({ digest: "SHA-256" }),
  "of-another": key({ key: other.pem }),
  longer: key({ key: longer.pem }),
  missing: { status: 404, body: { errors: [] } },
  unreadable: { status: 400, body: { errors: [] } },
  forbidden: { status: 403, body: { errors: [] } },
  broken: { status: 500, body: "broken" },
  moved: { status: 302, body: key().body },
  "not-modified": { status: 304 },
  words: { body: "no json" },
  "a-list": { body: [] },
  null: { body: "null" },
  large: key({ more: "a".repeat(70_000) }),
  rsa: key({ algorithm: "RSA" }),
  sha512: key({ digest: "SHA512" }),
  "no-key": key({ key: null }),
  "no-base64": key({ key: "*" }),
  "no-spki": key({ key: "AAAA" }),
  slow: { ...key(), after: 5_500 },
};

type Ebay = Readonly<{
  url: string;
  /** How often each thing was asked for. */
  asked: Map<string, number>;
  /** What is said in place of a token, until it is taken away again. */
  say: (token: Told | undefined) => void;
}>;
/** Says which side asks, since the TypeScript API's requests all come this way. */
const incumbent = "x-parity-incumbent";

let started: Promise<Ebay> | undefined;

/**
 * Stands in for eBay, for both hosts: the TypeScript API's requests to eBay end here, and the native host is told to
 * ask here. It ends with the process.
 */
export function startEbay(): Promise<Ebay> {
  started ??= start();
  return started;
}

async function start(): Promise<Ebay> {
  const asked = new Map<string, number>();
  let said: Told | undefined;
  const basic = `Basic ${Buffer.from(`${application.id}:${application.secret}`).toString("base64")}`;
  const form = "grant_type=client_credentials&scope=https%3A%2F%2Fapi.ebay.com%2Foauth%2Fapi_scope";
  const answer = (method: string, path: string, authorization: string, type: string, body: string): Told => {
    if (path === "/identity/v1/oauth2/token") {
      const isRight = method === "POST" && authorization === basic && body === form;
      if (!isRight || type !== "application/x-www-form-urlencoded") return { status: 401, body: {} };
      return said ?? { body: { access_token: accessToken, expires_in: 7_200, token_type: "Application Access Token" } };
    }
    const name = /^\/commerce\/notification\/v1\/public_key\/([^/?]+)$/u.exec(path)?.[1];
    if (method !== "GET" || !name || authorization !== `Bearer ${accessToken}`) return { status: 401, body: {} };
    return keys[decodeURIComponent(name)] ?? key();
  };
  const answered = async (request: IncomingMessage, response: ServerResponse, chunks: readonly Buffer[]) => {
    const path = request.url ?? "";
    asked.set(path, (asked.get(path) ?? 0) + 1);
    const { authorization = "", "content-type": type = "", "accept-language": language } = request.headers;
    const sent = Buffer.concat(chunks).toString("utf8");
    const side: Side = request.headers[incumbent] ? "typescript" : "native";
    // The one API's fetch names every language where it is told of none, and the other names none.
    const named = language === "*" ? undefined : language;
    const said = [named, request.headers["content-language"], type].join();
    const isSeller = authorization.startsWith(`Bearer ${sellerTokens.access}`);
    const told =
      (await signingIn(side, request.method ?? "", path, authorization, said, sent)) ??
      (isSeller ? await shelved(side, request.method ?? "", path, said, sent) : undefined) ??
      (language === "en-US"
        ? answer(request.method ?? "", path, authorization, type, sent)
        : { status: 400, body: { errors: [{ errorId: 25709 }] } });
    const { status = 200, body = "", after = 0 } = told;
    setTimeout(() => {
      response.writeHead(status, { "content-type": "application/json", ...(status === 302 && { location: "/" }) });
      response.end(typeof body === "string" ? body : JSON.stringify(body));
    }, after);
  };
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      answered(request, response, chunks).catch((error: unknown) => response.destroy(error as Error));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  server.unref();
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const outside = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const wanted = new URL(input instanceof Request ? input.url : input);
    if (!wanted.hostname.endsWith(".ebay.com")) return outside(input, init);
    const headers = new Headers(init?.headers);
    headers.set(incumbent, "1");
    return outside(`${url}${wanted.pathname}${wanted.search}`, { ...init, headers });
  };
  return { url, asked, say: (token) => void (said = token) };
}

/** `x-ebay-signature` of this text, by the key of that name. */
export function signedByEbay(text: string, kid = "own", more: Readonly<Record<string, unknown>> = {}) {
  const { privateKey } = kid === "longer" ? longer : own;
  const digest = kid === "sha256" ? "SHA256" : "SHA1";
  const signature = sign(digest, Buffer.from(text), privateKey).toString("base64");
  return Buffer.from(JSON.stringify({ alg: "ECDSA", digest, kid, signature, ...more })).toString("base64");
}

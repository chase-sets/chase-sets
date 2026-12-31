import { createHash, generateKeyPairSync, sign } from "node:crypto";
import type { Ask } from "./compare";
import { publicHost } from "./hosts";

/** What platforms of agents sign with, made for each run. */
const pairs = {
  p256: { alg: "ES256", ...generateKeyPairSync("ec", { namedCurve: "P-256" }) },
  p384: { alg: "ES384", ...generateKeyPairSync("ec", { namedCurve: "P-384" }) },
  p521: { alg: "ES512", ...generateKeyPairSync("ec", { namedCurve: "P-521" }) },
  ed25519: { alg: "EdDSA", ...generateKeyPairSync("ed25519") },
  rsa: { alg: "RS256", ...generateKeyPairSync("rsa", { modulusLength: 2048 }) },
} as const;
export type Signer = keyof typeof pairs;

/** The public half, as a platform's profile tells it. */
export const publicKey = (signer: Signer) => ({
  ...pairs[signer].publicKey.export({ format: "jwk" }),
  kid: signer,
  alg: pairs[signer].alg,
  use: "sig",
});

type Headers = Readonly<Record<string, string>>;
/** How a request is signed, where that is not as it should be. */
export type Signing = Readonly<{
  by?: Signer;
  /** The name the key goes by. */
  as?: string;
  /** In seconds, or whatever stands there instead. Nothing is said of it where it is null. */
  created?: number | string | null;
  covers?: readonly string[];
  /** What it covers beside what it has to. */
  more?: readonly string[];
  /** The body it says it has. */
  body?: string;
  /** The label the signature stands under. */
  under?: string;
  /** What is sent instead of what was signed. */
  after?: Headers;
  without?: readonly string[];
  sentTo?: string;
}>;

const digestOf = (text: string) => createHash("sha256").update(text).digest("base64");
export const now = () => Math.floor(Date.now() / 1_000);

/** The request as a platform sends it that signs what it asks. */
export function signed({ method = "POST", path, headers = {}, body }: Ask, key: string | null, how: Signing = {}): Ask {
  const { by = "p256", as = by, created = now(), more = [], under = "sig1", after = {}, without = [] } = how;
  const text = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
  const all: Headers = {
    ...headers,
    "content-digest": `sha-256=:${digestOf(how.body ?? text)}:`,
    ...(key === null ? {} : { "idempotency-key": key }),
  };
  const keyed = key === null ? [] : ["idempotency-key"];
  const covers = [...(how.covers ?? ["@method", "@path", "content-digest", ...keyed]), ...more];
  const names = covers.map((name) => `"${name}"`).join(" ");
  const params = `(${names})${created === null ? "" : `;created=${created}`};keyid="${as}"`;
  const query = path.indexOf("?");
  const parts: Headers = {
    "@method": method,
    "@path": query < 0 ? path : path.slice(0, query),
    "@query": query < 0 ? "" : path.slice(query),
    "@authority": publicHost,
  };
  const lines = covers.map((name) => `"${name}": ${parts[name] ?? all[name]}`);
  const base = [...lines, `"@signature-params": ${params}`].join("\n");
  const signature = sign(by === "ed25519" ? null : "sha256", Buffer.from(base), pairs[by].privateKey);
  const told: Headers = {
    ...all,
    "signature-input": `sig1=${params}`,
    signature: `${under}=:${signature.toString("base64")}:`,
    ...after,
  };
  return {
    method,
    path: how.sentTo ?? path,
    headers: Object.fromEntries(Object.entries(told).filter(([name]) => !without.includes(name))),
    ...(body === undefined ? {} : { body: text }),
  };
}

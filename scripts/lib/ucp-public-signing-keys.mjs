// The public halves of the keys this business signs with, for the API's native host, which is never given the
// private one. They are worked out where a release writes the runtime Secret, as the TypeScript API works them out
// when it starts (`publicUcpBusinessSigningKeys` in infrastructure/platform-runtime/ucp.ts).
import { createPrivateKey, createPublicKey } from "node:crypto";

export const publicSigningKeysName = "UCP_BUSINESS_SIGNING_PUBLIC_JWKS";

// All that a public key of each type may say. The native host refuses a key that says anything else.
const publicMembers = { EC: ["kty", "crv", "x", "y", "kid", "alg", "use"] };
// Each algorithm, the curve it signs on and the length of a coordinate in base64url.
const curves = {
  ES256: { crv: "P-256", length: 43 },
  ES384: { crv: "P-384", length: 64 },
  ES512: { crv: "P-521", length: 88 },
};

// A reason never holds a part of what was given, nor the error that Node had with it.
function refused(reason) {
  return new Error(`${reason} The Kubernetes Secret was not changed.`);
}

function jsonIn(env, name) {
  const text = env[name]?.trim();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw refused(`${name} must contain valid JSON.`);
  }
}

/** An id in printable ASCII, which every reader takes for the same text and nobody for an empty one. */
const isId = (kid) => typeof kid === "string" && /^[\x20-\x7e]+$/.test(kid) && kid.trim() !== "";

function isPublicKey(key) {
  if (key === null || typeof key !== "object" || Array.isArray(key)) return false;
  const members = Object.hasOwn(publicMembers, key.kty) ? publicMembers[key.kty] : [];
  if (!Object.keys(key).every((member) => members.includes(member))) return false;
  const [alg, curve] = Object.entries(curves).find(([, { crv }]) => crv === key.crv) ?? [];
  if (!curve) return false;
  const isCoordinate = (value) => typeof value === "string" && value.length === curve.length && /^[\w-]+$/.test(value);
  if (!isCoordinate(key.x) || !isCoordinate(key.y)) return false;
  if (!isId(key.kid)) return false;
  if (![undefined, alg].includes(key.alg) || ![undefined, "sig"].includes(key.use)) return false;
  try {
    return createPublicKey({ key, format: "jwk" }).type === "public";
  } catch {
    return false;
  }
}

/**
 * The value of UCP_BUSINESS_SIGNING_PUBLIC_JWKS for a release with these settings: a JSON array, the current key
 * first, and empty where the business signs with none.
 */
export function publicSigningKeys(env) {
  const names = {
    privateKey: "UCP_BUSINESS_SIGNING_PRIVATE_JWK",
    kid: "UCP_BUSINESS_SIGNING_KEY_ID",
    alg: "UCP_BUSINESS_SIGNING_ALG",
    previous: "UCP_BUSINESS_SIGNING_PREVIOUS_PUBLIC_JWKS",
  };
  const given = jsonIn(env, names.privateKey);
  const kid = env[names.kid]?.trim();
  if (!given && !kid) return "[]";
  if (!given || !kid) throw refused(`${names.privateKey} and ${names.kid} must be configured together.`);
  if (!isId(kid)) throw refused(`${names.kid} must be printable ASCII.`);
  const alg = env[names.alg]?.trim() || "ES256";
  if (!Object.hasOwn(curves, alg)) throw refused(`${names.alg} must be ES256, ES384, or ES512.`);

  let half;
  let secret;
  try {
    const privateKey = createPrivateKey({ key: given, format: "jwk" });
    half = createPublicKey(privateKey).export({ format: "jwk" });
    // Node reads the private number in more than one way of writing it.
    secret = [given.d, privateKey.export({ format: "jwk" }).d];
  } catch {
    throw refused(`${names.privateKey} is not a private key that ${alg} signs with.`);
  }
  // Member by member, so that nothing is told that nobody decided on.
  const { kty, x, y, crv } = half;
  const current = { kty, x, y, crv, kid, alg, use: "sig" };
  if (!isPublicKey(current)) throw refused(`${names.privateKey} is not a private key that ${alg} signs with.`);

  const previous = jsonIn(env, names.previous) ?? [];
  if (!Array.isArray(previous) || !previous.every(isPublicKey)) {
    throw refused(`${names.previous} must be a JSON array of public EC keys, each with an id and nothing private.`);
  }

  // What is stored is what gets read, so that is looked at once more, and for the private number itself.
  const text = JSON.stringify([current, ...previous]);
  if (!JSON.parse(text).every(isPublicKey) || secret.some((number) => text.includes(number))) {
    throw refused(`${publicSigningKeysName} would hold more than public keys.`);
  }
  return text;
}

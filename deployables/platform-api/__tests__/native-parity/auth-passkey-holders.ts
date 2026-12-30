import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { person } from "./auth-who-signs-in";
import { id, insert } from "./callers";
import { publicHost } from "./hosts";

/** Who has a passkey and what it counted up to. One has an RSA key and counts nothing. */
const holders = {
  "with a passkey": 7,
  "with a passkey, in several": 3,
  "with one that does not count": "RSA",
  "with a passkey, suspended": 0,
  "with a passkey, proven since": 1,
  "loses the passkey": 1,
  "loses the passkey, with several": 1,
  "crash passkey event": 4,
  "crash passkey token": 4,
  "race of passkeys": 1,
} as const;
export type Holder = keyof typeof holders;
const names = Object.keys(holders) as Holder[];

type Passkey = Readonly<{ external: string; secret: KeyObject; key: string }>;
const bytes = (text: string | undefined) => Buffer.from(text!, "base64url");
const hex = (text: string) => Buffer.from(text, "hex");

/** The public key as COSE writes it, which is what the browser gave when the passkey was made. */
function made(isRsa: boolean): Passkey {
  const { publicKey, privateKey } = isRsa
    ? generateKeyPairSync("rsa", { modulusLength: 2_048 })
    : generateKeyPairSync("ec", { namedCurve: "P-256" });
  const { n, e, x, y } = publicKey.export({ format: "jwk" });
  const cose = isRsa
    ? [hex("a401030339010020590100"), bytes(n), hex("2143"), bytes(e)]
    : [hex("a5010203262001215820"), bytes(x), hex("225820"), bytes(y)];
  return {
    external: randomBytes(24).toString("base64url"),
    secret: privateKey,
    key: Buffer.concat(cose).toString("base64url"),
  };
}
export const passkey = Object.fromEntries(names.map((name) => [name, made(holders[name] === "RSA")])) as Readonly<
  Record<Holder, Passkey>
>;

/** None of it may be logged. */
export const ofPasskeys = Object.values(passkey).flatMap(({ external, key }) => [external, key]);

export async function seedPasskeys(db: PgQueryable) {
  for (const [n, name] of names.entries()) {
    const count = holders[name];
    await insert(db, "identity_passkey_credentials", {
      credential_id: id("crd", 400 + n),
      user_id: person[name].user,
      external_credential_id: passkey[name].external,
      label: "",
      public_key: passkey[name].key,
      sign_count: count === "RSA" ? 0 : count,
    });
  }
}

export const flag = { verified: 4, synced: 8, backedUp: 16, extensions: 128 } as const;
/** Somebody was there, and it was who the passkey belongs to. */
export const usual = 1 | flag.verified;

export type Members = Readonly<Record<string, unknown>>;
/** What a passkey is made to say. An honest one chooses its count and its flags. */
export type Said = Readonly<{
  count: number;
  flags?: number;
  /** What follows the count. */
  rest?: string;
  host?: string;
  client?: Members;
  /** What stands before what the browser says. */
  before?: string;
  /** Whose key signs. */
  by?: Holder;
}>;

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest();

/** The answer of a browser whose passkey was asked to sign `challenge`. */
export function used(
  holder: Holder,
  challenge: string,
  { count, flags = usual, rest = "", host = publicHost, client = {}, before = "", by = holder }: Said,
) {
  const asked = { type: "webauthn.get", challenge, origin: `http://${publicHost}`, crossOrigin: false };
  const said = Buffer.from(before + JSON.stringify({ ...asked, ...client }));
  const counted = Buffer.alloc(5);
  counted.writeUInt8(flags);
  counted.writeUInt32BE(count, 1);
  const authenticator = Buffer.concat([sha256(host), counted, hex(rest)]);
  const signature = sign("sha256", Buffer.concat([authenticator, sha256(said)]), passkey[by].secret);
  return {
    id: passkey[holder].external,
    rawId: passkey[holder].external,
    type: "public-key",
    clientExtensionResults: {},
    authenticatorAttachment: "platform",
    response: {
      clientDataJSON: said.toString("base64url"),
      authenticatorData: authenticator.toString("base64url"),
      signature: signature.toString("base64url"),
      userHandle: Buffer.from(person[holder].user).toString("base64url"),
    },
  };
}

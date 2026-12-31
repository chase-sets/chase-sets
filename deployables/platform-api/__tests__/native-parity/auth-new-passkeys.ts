import { generateKeyPairSync, randomBytes } from "node:crypto";
import { admitted, founders } from "./auth-links";
import { identityEvent, made, person, recorded, updating, type Loss } from "./auth-codes";
import { asks, did, signedOutBeneath, somebody, type By, type Did } from "./auth-password-change";
import {
  born,
  cbor,
  flag,
  newPasskey,
  signed,
  usual,
  type Making,
  type Members,
  type Passkey,
} from "./auth-passkey-holders";
import { has } from "./auth-passkey-removal";
import { of, told, type AskedOf } from "./auth-passkeys";
import { password as passwordOf } from "./auth-reads";
import {
  committing,
  elsewhere,
  inserted,
  isIssued,
  keeping,
  lettingIn,
  post,
  refused,
  session,
} from "./auth-signing-in";
import { atOnce, type Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import { strike, trap } from "./collections-failures";
import type { Ask, Door } from "./compare";
import { sides, type Side } from "./databases";
import { publicHost } from "./hosts";
import { ago, day } from "./times";

const path = "/passkeys/register";
const purpose = "passkey-register";
const doors = ["front", "back"] as const satisfies readonly Door[];
const code = (text: string) => `"code":"${text}"`;
const over = code("passkey_challenge_expired");
const recent = code("recent_sign_in_required");
const own = code("session_required");
const first = "Sign in before adding a passkey to an existing account.";
const failed = `"error"`;
const label = "Parity key";
const adds = { addToSignedInUser: true } as const;
const [enabled, attached] = ["auth-method-enabled", "passkey-registered"] as const;

/** None of it may be logged. */
const secrets: string[] = [];
export const fresh = (isRsa = false) => {
  const passkey = newPasskey(isRsa);
  secrets.push(passkey.external, passkey.key);
  return passkey;
};

/** Asks at either host in turn, so that each uses what the other one gave. */
let turn = 0;
export async function asked(bench: Bench, name: string, email?: string, more: object = {}): Promise<AskedOf> {
  const door = doors[(turn += 1) % 2]!;
  const body = post(bench, "/passkeys/challenge", { purpose, email, ...more });
  return of(await bench.compare.same(`asking for ${name}`, 200, body, { door, told }));
}

type Sent = ReturnType<typeof born>;
/** How a request differs from what the page sends. */
type More = Readonly<{ by?: By; making?: Making; sent?: (sent: Sent) => unknown; body?: object }>;
/** What the page sends once the browser has made the passkey. */
export const makes =
  (bench: Bench, passkey: Passkey, asked: AskedOf, { by = "nobody", making, sent = (as) => as, body }: More = {}) =>
  (side: Side): Ask => {
    const { challengeId, challenge } = asked(side);
    const webauthnResponse = sent(born(passkey, challenge, making));
    const { external: externalCredentialId } = passkey;
    return asks(bench, path, by, { challengeId, challenge, label, externalCredentialId, webauthnResponse, ...body });
  };
export const anew = async (bench: Bench, name: string, passkey: Passkey, more: More = {}) =>
  makes(bench, passkey, await asked(bench, name), { ...more, body: { ...adds, ...more.body } });

export async function added(bench: Bench, name: string, ask: (side: Side) => Ask, door: Door = "front") {
  const { native } = await bench.compare.same(name, 201, ask, { door });
  bench.compare.note(name, native.text.includes(`"authResult":null`) ? null : `is ${native.text.slice(0, 200)}`);
}

export async function adding(bench: Bench) {
  const { compare } = bench;
  for (const [n, door] of doors.entries()) {
    const who = await person(bench, { address: true, others: 1, reached: [true, false] });
    const [one, other] = [fresh(), fresh(true)];
    const ask = await anew(bench, `a passkey, ${door}`, one, { by: who });
    await added(bench, `a passkey, ${door}`, ask, door);
    for (const at of doors) await refused(bench, `a passkey again, ${door}, ${at}`, 401, over, ask, at);
    await has(bench, `a passkey, ${door}`, who, 1);
    await did(bench, `a passkey, ${door}`, who, [2, 0, 2]);
    await recorded(bench, `a passkey, ${door}`, who.user, [enabled, attached]);
    // Nothing of theirs ends.
    const others = { headers: who.others[0]! };
    await compare.same(`a passkey, ${door}, others`, 200, bench.at(passwordOf, "nobody", others));
    await added(bench, `another one, ${door}`, await anew(bench, `another one, ${door}`, other, { by: who }), door);
    await has(bench, `another one, ${door}`, who, 2);
    await did(bench, `another one, ${door}`, who, [4, 0, 3]);
    // What one host stored lets them in at the other.
    for (const [m, passkey] of [one, other].entries()) {
      const name = `signing in with one from the ${door}, ${m}`;
      const purpose = "passkey-sign-in";
      const asking = await asked(bench, name, who.email, { purpose });
      const signing = (side: Side) => {
        const { challengeId, challenge } = asking(side);
        const webauthnResponse = signed(passkey, who.user, challenge, { count: 1 });
        const externalCredentialId = passkey.external;
        return post(bench, "/passkeys/sign-in", { challengeId, challenge, externalCredentialId, webauthnResponse });
      };
      await session(bench, name, signing, accounts.owner, doors[1 - n]!);
    }
  }

  const one = await somebody(bench, {});
  const ways: readonly (readonly [name: string, more: More, isRsa?: true])[] = [
    ["one that signs for itself", { making: { signs: -7 } }],
    ["one with RSA that signs for itself", { making: { signs: -257 } }, true],
    ["one that is synced", { making: { flags: usual | flag.made | flag.synced } }],
    ["one that is backed up", { making: { flags: usual | flag.made | flag.synced | flag.backedUp } }],
    // {"a": true}
    ["one with more to say", { making: { flags: usual | flag.made | flag.extensions, rest: "a16161f5" } }],
    ["one that counts already", { making: { count: 2 ** 31 - 1 } }],
    ["an answer as text", { sent: (sent) => JSON.stringify(sent) }],
    ["one that is not named", { body: { externalCredentialId: undefined } }],
    ["one named by an empty text", { body: { externalCredentialId: "" } }],
    ["one named by a number", { body: { externalCredentialId: 7 } }],
    ["one without a label", { body: { label: undefined } }],
    ["one with a number for a label", { body: { label: 7 } }],
    ["one with a list for a label", { body: { label: ["a", null, 1] } }],
    ["one for themselves by name", { body: { userId: one.user } }],
    ["one for nobody by name", { body: { userId: "" } }],
    ["one for a number", { body: { userId: 7 } }],
    ["one that says how it was reached", { making: { client: { tokenBinding: { status: "not-supported" } } } }],
    ["one that says nothing of a page within another", { making: { client: { crossOrigin: undefined } } }],
  ];
  for (const [n, [name, more, isRsa]] of ways.entries())
    await added(bench, name, await anew(bench, name, fresh(isRsa), { by: one, ...more }), doors[n % 2]);
  // The address that was typed says nothing about whoever is signed in.
  for (const [name, email] of [
    ["asked for with another address", "nobody-signs-in@example.test"],
    ["asked for with their address", one.email],
  ] as const)
    await added(bench, name, makes(bench, fresh(), await asked(bench, name, email), { by: one, body: adds }));
  const quiet = "from a page that does not say so";
  const passkey = fresh();
  const asking = await asked(bench, quiet);
  await added(bench, quiet, (side) => {
    const { challengeId, challenge } = asking(side);
    const body = { challengeId, challenge, ...adds, webauthnResponse: born(passkey, challenge) };
    return bench.at(path, "nobody", { method: "POST", body, headers: { ...elsewhere(), ...one.headers } });
  });
  await has(bench, "all of them", one, ways.length + 3);
}

/** What becomes of it when it is not added, and what is stored all the same. */
export async function refusedAdding(bench: Bench) {
  const { compare, databases } = bench;
  const who = await somebody(bench, {});
  const passkey = fresh();
  const waits = await asked(bench, "one that waits");
  const late = await somebody(bench, { isLate: true });
  const waiting = (more: More) => makes(bench, passkey, waits, { ...more, body: { ...adds, ...more.body } });
  // None of these uses up what was asked for.
  for (const door of doors) {
    await refused(bench, `late, ${door}`, 403, recent, waiting({ by: late }), door);
    await refused(bench, `by nobody, ${door}`, 409, first, waiting({}), door);
  }
  for (const by of ["checkout guest", "agent"] as const satisfies readonly CallerName[])
    await refused(bench, `by the ${by}`, 403, own, waiting({ by }));
  await refused(bench, "by an ended sign-in", 409, first, waiting({ by: "expired session" }));
  for (const [name, body] of [
    ["another challenge", { challenge: "another" }],
    ["another id", { challengeId: id("cmd", 999) }],
    ["no id", { challengeId: null }],
  ] as const)
    await refused(bench, `${name} is named`, 401, over, waiting({ by: who, body }));
  await did(bench, "late", late, [0, 0, 0]);
  await has(bench, "nothing yet", who, 0);
  await added(bench, "the one that waited", waiting({ by: who }));

  for (const [name, body] of [
    ["nothing", {}],
    ["a list", []],
    ["a text", '"x"'],
    ["a number", "7"],
    ["numbers", { challengeId: 7, challenge: 7 }],
    ["one that is added in words", { addToSignedInUser: "true" }],
  ] as const)
    await refused(bench, `${name} is sent`, 401, over, asks(bench, path, who, body));
  for (const [name, body] of [
    ["no JSON", "{"],
    ["an empty body", ""],
    ["null", "null"],
    ["what no table holds", { ...adds, challenge: "a\u0000" }],
  ] as const)
    await refused(bench, `${name} is sent`, 500, failed, asks(bench, path, who, body));
  const long = asks(bench, path, who, { ...adds, more: "x".repeat(65_536) });
  const { text } = await compare.alone("too much is sent", "native", long, "front", 413);
  compare.note("too much is sent", text.includes(code("payload_too_large")) ? null : "says otherwise");

  const signIn = await asked(bench, "one to sign in", undefined, { purpose: "passkey-sign-in" });
  await refused(bench, "one to sign in", 401, over, makes(bench, fresh(), signIn, { by: who, body: adds }));
  const past = "UPDATE identity_auth_challenges SET expires_at = '2026-12-01' WHERE challenge_id = $1";
  const old = await asked(bench, "one that ran out");
  for (const side of sides) await databases.on(side, "auth").query(past, [old(side).challengeId]);
  await refused(bench, "one that ran out", 401, over, makes(bench, fresh(), old, { by: who, body: adds }));

  const theirs = "Passkeys can only be linked to your user.";
  const other = await anew(bench, "for somebody else", fresh(), { by: who, body: { userId: late.user } });
  await refused(bench, "for somebody else", 403, theirs, other);
  await refused(bench, "for somebody else, again", 401, over, other);
  await did(bench, "what was refused", who, [1, 0, 2]);

  // Identity is told first, so it knows of these.
  const proven = await somebody(bench, { proven: ago(-day), others: 1 });
  for (const [n, door] of doors.entries()) {
    const name = `proven since, ${door}`;
    await refused(bench, name, 403, recent, await anew(bench, name, fresh(), { by: proven }), door);
    await did(bench, name, proven, [0, 0, 2 + n]);
  }
  await has(bench, "proven since", proven, 0);
  const ends = await somebody(bench, { others: 1 });
  const gone = "signed out meanwhile";
  await signedOutBeneath(bench, gone, ends, await anew(bench, gone, fresh(), { by: ends }), undefined, [0, 0, 2]);
  await has(bench, gone, { ...ends, headers: ends.others[0]! }, 0);
  const unknown = await somebody(bench, { known: "not at all" });
  const stranger = "somebody Identity does not know";
  await refused(bench, stranger, 500, failed, await anew(bench, stranger, fresh(), { by: unknown }));
  await did(bench, stranger, unknown, [0, 0, 0]);
  const twice = await somebody(bench, {});
  for (const [name, by, told] of [
    ["one that somebody has", twice, 2],
    ["one they have", who, 3],
  ] as const) {
    await refused(bench, name, 500, failed, await anew(bench, name, passkey, { by }));
    await did(bench, name, by, [by === who ? 1 : 0, 0, told]);
  }
  await has(bench, "one that somebody has", twice, 0);
  await has(bench, "one they have", who, 1);
}

const text = (value: string) => Buffer.from(value).toString("base64url");
const changed = (change: Members) => (sent: Sent) => ({ ...sent, response: { ...sent.response, ...change } });
type Copy = readonly [name: string, making?: Making, sent?: (sent: Sent) => unknown];
/** For each check some that are wrong in what it looks at and in nothing else. */
const copies: readonly Copy[] = [
  ["no answer", {}, () => undefined],
  ["null", {}, () => null],
  ["a list", {}, (sent) => [sent]],
  ["a number", {}, () => 7],
  ["a text that is no JSON", {}, () => "{"],
  ["another id", {}, (sent) => ({ ...sent, id: text("another"), rawId: text("another") })],
  ["no id", {}, (sent) => ({ ...sent, id: undefined })],
  ["another raw id", {}, (sent) => ({ ...sent, rawId: text("another") })],
  ["another kind", {}, (sent) => ({ ...sent, type: "password" })],
  ["nothing made", {}, (sent) => ({ ...sent, response: undefined })],
  ["no client", {}, changed({ clientDataJSON: undefined })],
  ["a client that is no JSON", {}, changed({ clientDataJSON: text("{") })],
  ["another ceremony", { client: { type: "webauthn.get" } }],
  ["no ceremony", { client: { type: undefined } }],
  ["another challenge", { client: { challenge: text("another") } }],
  ["another site", { client: { origin: "http://elsewhere.example.test" } }],
  ["our site with TLS", { client: { origin: `https://${publicHost}` } }],
  ["a page within another", { client: { crossOrigin: true } }],
  ["a page within one of ours", { client: { topOrigin: `http://${publicHost}` } }],
  ["a page that may be within another", { client: { crossOrigin: null } }],
  ["a mark before what the browser says", { before: "\u{feff}" }],
  ["a binding that is a text", { client: { tokenBinding: "present" } }],
  ["a binding written as at a sign-in", { client: { tokenBinding: { status: "notSupported" } } }],
  ["nothing of the passkey", {}, changed({ attestationObject: undefined })],
  ["a passkey that is no object", {}, changed({ attestationObject: text("x") })],
  ["an object that says nothing", {}, changed({ attestationObject: cbor.map({}).toString("base64url") })],
  ["another host", { host: "test" }],
  ["nobody there", { flags: flag.verified | flag.made }],
  ["nobody verified", { flags: flag.present | flag.made }],
  ["one that was not made", { flags: usual }],
  ["one that is backed up and cannot be", { flags: usual | flag.made | flag.backedUp }],
  ["more than it says it has", { rest: "a16161f5" }],
  ["less than it says it has", { flags: usual | flag.made | flag.extensions }],
  ["a key that says nothing", { key: "oA" }],
  ["a format nobody knows", { format: "other" }],
  ["a format without what it takes", { format: "fido-u2f" }],
  ["nothing said, with a statement", { statement: { alg: cbor.number(-7) } }],
  ["no signature of its own", { format: "packed" }],
  ["a signature that is none", { signs: -7, statement: { sig: cbor.bytes(Buffer.from("none")) } }],
  ["certificates that are none", { signs: -7, statement: { x5c: cbor.list([cbor.bytes(Buffer.from("none"))]) } }],
  // Signed as it was made, and changed on its way.
  [
    "one that was changed",
    { signs: -7 },
    (sent) => {
      const client = Buffer.from(sent.response.clientDataJSON, "base64url").toString();
      return changed({ clientDataJSON: text(client.replace("{", `{"more":1,`)) })(sent);
    },
  ],
];

/** The public key of a kind that no page of ours asks for. */
const ed25519 = () => {
  const { x } = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" });
  const key = Buffer.concat([Buffer.from("a4010103272006215820", "hex"), Buffer.from(x!, "base64url")]);
  return key.toString("base64url");
};
/** The same x with a y that is not its. */
const offCurve = ({ key }: Passkey) => {
  const bytes = Buffer.from(key, "base64url");
  bytes.writeUInt8(bytes.at(-1)! ^ 1, bytes.length - 1);
  return bytes.toString("base64url");
};
const long = { ...fresh(), external: randomBytes(1_024).toString("base64url") };
secrets.push(long.external);
const pointless = fresh();
type Stricter = readonly [...Copy, more?: Readonly<{ of?: Passkey; label?: unknown }>];
/** What the native host refuses before anybody is told, and the other side may take or fail at. */
const stricter: readonly Stricter[] = [
  ["one that counts too high", { count: 2 ** 31 }],
  ["one with a point that is on no curve", { key: offCurve(pointless) }, undefined, { of: pointless }],
  ["one with a long id", {}, undefined, { of: long }],
  ["one with a label that no table holds", {}, undefined, { label: "a\u0000" }],
  ["one with a list of them", {}, undefined, { label: ["a\u0000"] }],
  ["one with a label that is no text", {}, undefined, { label: { toString: 1 } }],
  ["one of another kind", { key: ed25519() }],
  ["one that was made with another id", { ownId: text("another") }],
  ["one that names another kind than its own", { signs: -257 }],
  ["one with something after it", { after: "00" }],
  [
    "one that is written with padding",
    {},
    (sent) => {
      const { attestationObject } = sent.response;
      return changed({ attestationObject: `${attestationObject}=` })(sent);
    },
  ],
];

/** Each is refused in the same words, stores nothing, and has used up what it was asked to sign. */
export async function unfitMakings(bench: Bench) {
  const { compare } = bench;
  const who = await somebody(bench, {});
  const passkey = fresh();
  // The native host judges each of them. What is behind it judges a few, which shows that it is asked the same.
  for (const [n, [name, making, sent]] of copies.entries())
    for (const door of n % 8 === 0 ? doors : (["front"] as const)) {
      const asking = await asked(bench, name);
      const more = { by: who, body: adds };
      const wrong = makes(bench, passkey, asking, { ...more, making, sent });
      await refused(bench, `${name}, ${door}`, 401, over, wrong, door);
      await refused(bench, `${name}, put right`, 401, over, makes(bench, passkey, asking, more));
    }
  for (const [name, making, sent, { of: its = passkey, label: called = label } = {}] of stricter) {
    const asking = await asked(bench, name);
    const more = { by: who, body: { ...adds, label: called } };
    const { text } = await compare.alone(
      name,
      "native",
      makes(bench, its, asking, { ...more, making, sent })("native"),
      "front",
      401,
    );
    compare.note(name, text.includes(over) ? null : `is ${text.slice(0, 200)}`);
    // The other side uses up its own.
    const nothing = makes(bench, passkey, asking, { ...more, sent: () => null });
    await compare.alone(name, "typescript", nothing("typescript"), "front", 401);
  }
  await has(bench, "what is refused", who, 0);
  await did(bench, "what is refused", who, [0, 0, 0]);
  await added(bench, "right after all that", await anew(bench, "right after all that", passkey, { by: who }));
}

let newcomers = 0;
/** An address nobody has yet. */
const nobodys = () => `keyed-${(newcomers += 1)}@example.test`;
const registers = async (bench: Bench, name: string, email: string | undefined, more: More = {}) =>
  makes(bench, fresh(), await asked(bench, name, email), more);

/** Both register them, and let them in. */
export async function begun(bench: Bench, name: string, ask: (side: Side) => Ask, door: Door = "front") {
  const answers = await bench.compare.same(name, 201, ask, { door, ...lettingIn });
  for (const side of sides) {
    const { text } = answers[side];
    const isIn = text.includes(`"type":"session-started"`) && isIssued(text);
    bench.compare.note(name, isIn ? null : `gives something else on ${side}`);
  }
}

export async function registering(bench: Bench) {
  const uninvited = code("registration_admission_required");
  const taken = code("email_already_taken");
  const alone = nobodys();
  const unasked = await registers(bench, "somebody who was not asked in", alone);
  await refused(bench, "somebody who was not asked in", 403, uninvited, unasked);
  await refused(bench, "somebody who was not asked in, again", 401, over, unasked);
  await made(bench, "somebody who was not asked in", alone, 0);
  const waited = nobodys();
  await admitted(bench, waited, 99);
  await begun(bench, "somebody the waitlist let in", await registers(bench, "somebody the waitlist let in", waited));
  await made(bench, "somebody the waitlist let in", waited, 3);
  await founders(bench, "somebody the waitlist let in", waited, 1);

  await bench.admit({ mode: "open" });
  for (const [name, more, door] of [
    ["somebody new with a passkey", {}, "front"],
    ["somebody new with a passkey, behind", {}, "back"],
    ["with a passkey and a name", { body: { displayName: "  Parity Keyholder\u00a0" } }, "front"],
    ["with a passkey and an empty name", { body: { displayName: " " } }, "back"],
    ["with a passkey and a number for a name", { body: { displayName: 7 } }, "front"],
    ["with a passkey for a user they name", { body: { userId: id("usr", 1) } }, "front"],
    // Whoever is signed in gets nothing by it.
    ["with a passkey, by the owner", { by: "owner" }, "front"],
    ["with a passkey, by a guest", { by: "checkout guest" }, "back"],
    ["with a passkey, by an agent", { by: "agent" }, "front"],
  ] as const satisfies readonly (readonly [string, More, Door])[]) {
    const email = nobodys();
    await begun(bench, name, await registers(bench, name, ` ${email.toUpperCase()}`, more), door);
    await made(bench, name, email, 3);
    await founders(bench, name, email, 0);
    // Auth has not read of them yet, and Identity knows them.
    for (const at of doors)
      await refused(bench, `${name}, again, ${at}`, 409, taken, await registers(bench, `${name}, again`, email), at);
    await made(bench, `${name}, again`, email, 3);
  }
  for (const [name, displayName, status, refusal] of [
    ["a name with a control character", "Parity\u0007Bell", 400, code("text_control_character")],
    ["a name that somebody has", " parity\u3000 KEYHOLDER ", 409, code("display_name_already_taken")],
  ] as const)
    for (const door of doors) {
      const email = nobodys();
      await refused(bench, name, status, refusal, await registers(bench, name, email, { body: { displayName } }), door);
      await made(bench, name, email, 0);
    }
  // Whoever has the address signs in first.
  const known = await somebody(bench, { others: 1 });
  for (const by of ["nobody", known] as const)
    await refused(
      bench,
      "somebody Auth knows",
      409,
      first,
      await registers(bench, "somebody Auth knows", known.email, { by }),
    );
  await did(bench, "somebody Auth knows", known, [0, 0, 0]);
  await has(bench, "somebody Auth knows", known, 0);
  const nobody = "Passkey registration requires a user.";
  for (const [name, email] of [
    ["without an address", undefined],
    ["with an empty address", " "],
  ] as const)
    await refused(bench, name, 400, nobody, await registers(bench, name, email));
  await bench.admit();
}

const credentials = "identity_passkey_credentials";
const usedUp = updating("identity_auth_challenges", "NEW.consumed_at IS NOT NULL");
const known = identityEvent(`user.${attached}`);
const claimed = identityEvent("registration-operation.claimed");
const mirrored = keeping("auth_identity_accounts");

/** The host dies where the other side fails, with as much left on both. */
export async function lose(bench: Bench, [name, context, dies, isStored, fails]: Loss, ask: (side: Side) => Ask) {
  const undo = fails && (await trap(bench.databases.on("typescript", context), true, fails));
  const other = ask("typescript");
  await bench.compare.alone(`${name}, on the other side`, "typescript", other, "front", fails ? 500 : 201);
  await undo?.();
  await strike(bench, context, name, ask("native"), dies, isStored);
}

/** The host dies at each step. What was asked for is used up, and the next one goes on. */
export async function lostMakings(bench: Bench) {
  const [kept, sent] = [keeping(credentials), keeping("notification_outbox")];
  for (const [loss, left, then] of [
    [
      ["before what was asked for is used up", "auth", usedUp, false, usedUp],
      [0, 0, 0],
      [1, 0, 2],
    ],
    [
      ["before Identity knows of the passkey", "identity", known, false, known],
      [0, 0, 1],
      [1, 0, 2],
    ],
    [
      ["before the passkey is stored", "auth", kept, false, kept],
      [0, 0, 2],
      [1, 0, 3],
    ],
    [
      ["before the email about it is kept", "auth", sent, false, sent],
      [0, 0, 2],
      [1, 0, 3],
    ],
    [
      ["before it is said that it was added", "auth", committing(kept), true, null],
      [1, 0, 2],
      [2, 0, 3],
    ],
  ] as const satisfies readonly (readonly [Loss, Did, Did])[]) {
    const [name, , dies, isStored] = loss;
    const who = await somebody(bench, {});
    const ask = await anew(bench, name, fresh(), { by: who });
    await lose(bench, loss, ask);
    await did(bench, `${name}, lost`, who, left);
    const isOpen = dies === usedUp;
    if (!isOpen) await refused(bench, `${name}, again`, 401, over, ask);
    const next = isOpen ? ask : await anew(bench, `${name}, the next one`, fresh(), { by: who });
    await added(bench, `${name}, the next one`, next);
    await did(bench, `${name}, the next one`, who, then);
    await has(bench, `${name}, the next one`, who, isStored ? 2 : 1);
  }

  for (const [loss, left] of [
    [["before somebody new with a passkey is stored", "identity", claimed, false, claimed], 0],
    [["before Auth knows of them by a passkey", "auth", mirrored, false, mirrored], 3],
    [["before the passkey of somebody new is stored", "auth", kept, false, kept], 3],
    [["before they are signed in the first time by a passkey", "auth", inserted, false, inserted], 3],
  ] as const satisfies readonly (readonly [Loss, number])[]) {
    // A host that died starts as it was set up at first.
    await bench.admit({ mode: "open" });
    const [name] = loss;
    const email = nobodys();
    await lose(bench, loss, await registers(bench, name, email));
    await made(bench, name, email, left);
    await bench.admit({ mode: "open" });
    const next = await registers(bench, `${name}, the next one`, email);
    if (left === 0) await begun(bench, `${name}, the next one`, next);
    // They are somebody already, and get in by a link.
    else await refused(bench, `${name}, the next one`, 409, code("email_already_taken"), next);
    await made(bench, `${name}, the next one`, email, 3);
  }
  await bench.admit();
}

/** Nothing of a new passkey is in what the native host tells others. */
export async function storedMakings({ compare, hosts }: Bench) {
  for (const [name, text] of [
    ["the logs", hosts.logs()],
    ["what was exported", hosts.exported()],
  ] as const)
    for (const secret of [...secrets, label, "A passkey was added", "Keyholder"])
      compare.note(name, text.includes(secret) ? "hold something of a new passkey" : null);
  // Which check refused is told by its name.
  const lines = hosts.logs().split("\n");
  const refusals = lines.filter((line) => line.includes("auth.passkey.refused") && line.includes("webauthn.create"));
  for (const check of ["Challenge", "UserPresence", "PublicKey", "Counter", "Label"])
    compare.note("the logs", refusals.some((line) => line.includes(check)) ? null : `say nothing of ${check}`);
}

/** Many at once, half of them at either host. */
export async function rushOfMakings(bench: Bench) {
  const { compare } = bench;
  const one = await somebody(bench, {});
  const ask = (await anew(bench, "one new passkey, many times", fresh(), { by: one }))("native");
  const same = await atOnce(bench, "one new passkey, many times", [201, 401], Array<Ask>(8).fill(ask));
  const stored = same.filter(({ status }) => status === 201).length;
  compare.note("one new passkey, many times", stored === 1 ? null : `is added ${stored} times`);
  await did(bench, "one new passkey, many times", one, [1, 0, 2]);

  // It has one owner, whoever asks.
  const passkey = fresh();
  const wanting: Ask[] = [];
  for (let n = 0; n < 4; n += 1) {
    const by = await somebody(bench, {});
    wanting.push((await anew(bench, "a passkey many want", passkey, { by }))("native"));
  }
  const owners = await atOnce(bench, "a passkey many want", [201, 500], wanting);
  const had = owners.filter(({ status }) => status === 201).length;
  compare.note("a passkey many want", had === 1 ? null : `has ${had} owners`);

  await bench.admit({ mode: "open" });
  const email = nobodys();
  const joining: Ask[] = [];
  for (let n = 0; n < 4; n += 1) joining.push((await registers(bench, "one address, many passkeys", email))("native"));
  const joined = await atOnce(bench, "one address, many passkeys", [201, 409, 500], joining);
  const letIn = joined.filter(({ status }) => status === 201).length;
  compare.note("one address, many passkeys", letIn < 2 ? null : `lets in ${letIn}`);
  await made(bench, "one address, many passkeys", email, 3);
  await bench.admit();
}

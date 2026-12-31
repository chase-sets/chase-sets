import { createHmac } from "node:crypto";
import type { Bench } from "./bench";
import type { CallerName } from "./callers";
import type { Ask } from "./compare";
import { asks } from "./settlement-stripe";
import { keys } from "./stripe";
import { hour } from "./times";

type Row = Readonly<Record<string, unknown>>;

/** When Stripe tells of something. */
export const lately = Math.floor((Date.now() - hour) / 1_000);

const written = (body: unknown) => (typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
const now = () => Math.floor(Date.now() / 1_000);
const signed = (body: unknown, secret: string = keys.webhook, at: string | number = now()) =>
  createHmac("sha256", secret).update(`${at}.`).update(written(body)).digest("hex");
const header = (body: unknown, secret?: string, at: string | number = now()) =>
  `t=${at},v1=${signed(body, secret, at)}`;

/** A delivery, signed as Stripe would unless it is said how. */
export type Deliver = (body: unknown, signature?: string | null) => Ask;
export const deliveriesTo =
  (path: string): Deliver =>
  (body, signature = header(body)) => {
    const headers: Record<string, string> = {};
    if (signature !== null) headers["stripe-signature"] = signature;
    return { method: "POST", path, headers, body };
  };

let events = 0;
/** One event of Stripe's, under a name of its own. */
export const event = (type: string, object: unknown, change: Row = {}): Row => ({
  id: `evt_told_${(events += 1)}`,
  object: "event",
  type,
  created: lately,
  data: { object },
  ...change,
});

/** How a delivery ends. Most of them are how a failure is called. */
export type Outcome =
  | "taken"
  | "ignored"
  | "inbox-conflict"
  | "unknown-event"
  | "schema-mismatch"
  | "handler-failure"
  /** Nor will it ever be, so Stripe is not to send it again. */
  | "never"
  | "signature-invalid";
export const statusOf = (outcome: Outcome) =>
  outcome === "handler-failure" || outcome === "signature-invalid" ? 400 : 200;

export function outcomeOf(text: string): string {
  const { ignored, failure_class, error } = JSON.parse(text) as Readonly<{
    ignored?: boolean;
    failure_class?: string;
    error?: Readonly<{ failure_class: string }>;
  }>;
  if (failure_class === "handler-failure") return "never";
  return error?.failure_class ?? failure_class ?? (ignored ? "ignored" : "taken");
}

/**
 * Who sent a delivery is known by how it is signed and by nothing else. `unheld` is what the native host tells of JSON
 * that it cannot hold: a failure has it sent again, and a route that leaves it to TypeScript tells the same.
 */
export async function signaturesOf(bench: Bench, delivery: Deliver, unheld: Outcome) {
  const { compare, fixture } = bench;
  const unknown = event("charge.failed", {});
  const says = async (name: string, outcome: Outcome, ask: Ask) => {
    const { native } = await asks(bench, name, statusOf(outcome), ask, []);
    const is = outcomeOf(native.text);
    compare.note(name, is === outcome ? null : `is ${is}, not ${outcome}`);
  };
  for (const name of Object.keys(fixture.callers) as CallerName[]) {
    const ask = delivery(unknown);
    const { headers } = fixture.callers[name];
    await says(`signed, by ${name}`, "unknown-event", { ...ask, headers: { ...headers, ...ask.headers } });
    await says(`not signed, by ${name}`, "signature-invalid", { ...delivery(unknown, null), headers });
  }

  const at = now();
  const right = signed(unknown, keys.webhook, at);
  for (const [name, signature] of [
    ["the secret before", header(unknown, keys.webhookBefore)],
    ["two signatures, the second right", `t=${at},v1=${"0".repeat(64)},v1=${right}`],
    ["another scheme beside it", `t=${at},v0=${"0".repeat(64)},v1=${right}`],
    ["spaces", ` t=${at} , v1=${right} `],
    ["capitals", `t=${at},v1=${right.toUpperCase()}`],
    ["another order", `v1=${right},t=${at}`],
    ["four minutes ago", header(unknown, keys.webhook, at - 240)],
    ["in four minutes", header(unknown, keys.webhook, at + 240)],
  ] as const)
    await says(name, "unknown-event", delivery(unknown, signature));
  for (const [name, signature] of [
    ["an empty header", ""],
    ["a header that is none", "parity"],
    ["no time", `v1=${right}`],
    ["an empty time", `t=,v1=${right}`],
    ["a time that is none", header(unknown, keys.webhook, "soon")],
    ["no signature", `t=${at}`],
    ["an empty signature", `t=${at},v1=`],
    ["another scheme alone", `t=${at},v0=${right}`],
    ["half a signature", `t=${at},v1=${right.slice(0, 32)}`],
    ["a signature that is no number", `t=${at},v1=${"z".repeat(64)}`],
    ["a longer signature", `t=${at},v1=${right}00`],
    ["another time", `t=${at + 1},v1=${right}`],
    ["six minutes ago", header(unknown, keys.webhook, at - 360)],
    ["in six minutes", header(unknown, keys.webhook, at + 360)],
    ["another secret", header(unknown, "whsec_else")],
    ["the key of the account", header(unknown, keys.secret)],
    ["the signature of something else", header({ ...unknown, id: "evt_else" })],
  ] as const)
    await says(name, "signature-invalid", delivery(unknown, signature));

  for (const [name, body] of [
    ["no body", ""],
    ["half a body", '{"id":"evt_1"'],
    ["null", "null"],
    ["a list", "[]"],
    ["a word", '"evt_1"'],
    ["an object without a name", { type: "payout.paid" }],
    ["a name that is none", { id: 5, type: "payout.paid" }],
    ["no kind", { id: "evt_1" }],
    ["a kind that is none", { id: "evt_1", type: ["payout.paid"] }],
  ] as const)
    await says(`a body that is ${name}`, "schema-mismatch", delivery(body));
  // It is signed as Stripe wrote it, and read as text.
  const text = JSON.stringify(unknown);
  await says("a mark before the body", "unknown-event", delivery(`\u{feff}${text}`, header(text)));
  const broken = Buffer.concat([
    Buffer.from(text.slice(0, -1)),
    Buffer.from(',"x":"'),
    Buffer.from([0xff, 0x22, 0x7d]),
  ]);
  await says("bytes that are no text", "signature-invalid", delivery(broken));
  await says("bytes that are no text, as they are read", "unknown-event", delivery(broken, header(broken.toString())));
  const long = event("charge.failed", { x: "x".repeat(300_000) });
  await says("a long body", "unknown-event", delivery(long));
  for (const [name, x] of [
    ["half a character", '"\\ud83d"'],
    ["a number that is too large", "1e999"],
    ["lists in lists", `${"[".repeat(200)}${"]".repeat(200)}`],
  ] as const) {
    const ask = delivery(`${text.slice(0, -1)},"x":${x}}`);
    const told = await compare.alone(name, "native", ask, "front", statusOf(unheld));
    const known = await compare.alone(name, "typescript", ask, "front", 200);
    const outcomes = [outcomeOf(told.text), outcomeOf(known.text)].join(" and ");
    compare.note(name, outcomes === `${unheld} and unknown-event` ? null : `is ${outcomes}`);
  }
}

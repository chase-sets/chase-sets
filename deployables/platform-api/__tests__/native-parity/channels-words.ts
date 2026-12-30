import { createHash } from "node:crypto";
import type { Bench } from "./bench";
import { id } from "./callers";
import { nativeHeaders, type Ask } from "./compare";
import { sides } from "./databases";
import { ago } from "./times";

export type Row = Readonly<Record<string, unknown>>;

/** A title nobody escapes by accident. */
export const words = "Glurak: “Rúnir” 🐉 <b>&amp;</b> \\ \"\t'";

/** Where a connection's credential is kept. No answer and no log names it. */
export const credential = "parity-vault-entry";

/** The connections there are pages of, by what is special about each. */
export const connections = {
  selling: 1,
  ebay: 2,
  setup: 3,
  gone: 4,
  resting: 5,
  quiet: 6,
  ofStranger: 7,
  ofRecovery: 8,
  elsewhere: 9,
} as const;

export const named = (connection: number) => id("chn", connection);
export const listing = (n: number) => id("lst", n);
/** A listing's own id on a channel. */
export const onChannel = (n: number) => id("chl", n);

/** A time so long before the run, as what is only kept to the millisecond has it. */
export const toMillisecond = (milliseconds: number) => ago(milliseconds).replace("456Z", "Z");

/** An order's own number on a channel. */
export const number = (n: number) => `24A8E7B2-${String(n).padStart(6, "0")}`;

/** What a channel, or Chase Sets, had of a listing, as a comparison keeps it. */
export const print = (of: string) => createHash("sha256").update(of).digest("hex");

/**
 * Neither side says why it has no answer. Whether that may be kept each says its own way: the TypeScript
 * as `kept`, where a route of it says so before it reads, and the native host as of any failure.
 */
export async function failsAlike({ compare }: Bench, name: string, ask: Ask, kept?: string) {
  for (const side of sides) {
    const { headers } = await compare.alone(name, side, ask, "front", 500);
    const right = side === "native" ? nativeHeaders["cache-control"] : kept;
    const said = headers["cache-control"];
    compare.note(`${name}, whether ${side} lets it be kept`, said === right ? null : `${said}, not ${right}`);
  }
}

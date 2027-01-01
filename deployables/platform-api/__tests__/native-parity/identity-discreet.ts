import { createHash } from "node:crypto";
import type { Bench } from "./bench";
import { readable, type Answer, type Ask } from "./compare";

/** What says who somebody is or how they are reached. */
const personal = /(?:^|_)(?:name|email|contact_methods)$/u;

/** An answer to compare, with a digest in place of what is personal, so that no failure prints it. */
export function faceless(text: string): string {
  const hide = (key: string, value: unknown) =>
    personal.test(key) && value !== null && !(Array.isArray(value) && value.length === 0)
      ? `hidden ${createHash("sha256").update(JSON.stringify(value)).digest("base64url").slice(0, 12)}`
      : value;
  try {
    return JSON.stringify(JSON.parse(readable(text), hide));
  } catch {
    return text;
  }
}

/** What both sides tell of people, compared without printing it. Null when either answers another status. */
export async function discreet({ compare }: Bench, title: string, status: number, ask: Ask): Promise<Answer | null> {
  const { typescript, native } = await compare.ask(ask);
  if (typescript.status !== status || native.status !== status) {
    compare.note(title, `answered ${typescript.status} and ${native.status}, not ${status}`);
    return null;
  }
  return (await compare.same(title, status, ask, { told: (answer) => faceless(answer.text) })).native;
}

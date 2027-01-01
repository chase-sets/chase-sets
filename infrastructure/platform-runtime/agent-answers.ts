import type { MiddlewareHandler } from "hono";
import type { ResolvedActor } from "@chase-sets/auth-context";

/** A client secret lets whoever holds it act on a provider's payment, setup or session as the person it was made for. */
const secretField = /client_?secret$/i;
const secretValue = /\b(?:pi|seti|src|cs|accs)_(?:[A-Za-z0-9]+_)*secret_[A-Za-z0-9_%-]+/;
const secretValues = new RegExp(secretValue, "g");
const secretParameter = /client_?secret(?:=|%3d)/i;
const address = /https?:\/\/[^\s"'<>]+/gi;
/** Where the payment provider goes on with a payment. The buyer gets there from the payment's page on Chase Sets. */
const paymentStepField = /^(?:processor_?redirect_?url|payment_?authentication_?url)$/i;
const mention = /client_?secret|_secret_|redirect_?url|authentication_?url|buyer_?action/i;

const isAddress = (text: string) => /^https?:\/\/\S+$/i.test(text);
const holdsSecret = (text: string) => secretValue.test(text) || secretParameter.test(text);

function clean(value: unknown): unknown {
  if (typeof value === "string") return isAddress(value) && holdsSecret(value) ? null : cleanText(value);
  if (Array.isArray(value)) return value.map(clean);
  if (value === null || typeof value !== "object") return value;
  // Saving a payment method is no payment: its hosted page is the agent's to pass on.
  const isSetup = "setup_reference_id" in value;
  return Object.fromEntries(Object.entries(value).map(([field, held]) => [field, cleanField(field, held, isSetup)]));
}

function cleanField(field: string, held: unknown, isSetup: boolean): unknown {
  if (typeof held === "string" && (secretField.test(field) || (paymentStepField.test(field) && !isSetup))) return null;
  const cleaned = clean(held);
  const isBuyerAction = /^buyer_?action$/i.test(field) && cleaned !== null && typeof cleaned === "object";
  return isBuyerAction && "url" in cleaned ? { ...cleaned, url: null } : cleaned;
}

/** An MCP answer holds its result a second time, as JSON in a text. */
function cleanText(text: string): string {
  if (!mention.test(text)) return text;
  if (/^\s*[[{]/.test(text)) {
    try {
      return JSON.stringify(clean(JSON.parse(text)));
    } catch {
      // Not JSON after all.
    }
  }
  // An address with a part cut out would still look usable, so it goes as a whole.
  return text
    .replace(address, (found) => (holdsSecret(found) ? "[removed]" : found))
    .replace(secretValues, "[removed]");
}

/**
 * The JSON of an agent's answer without provider client secrets and without the provider's own addresses for a payment
 * that waits for its buyer. Every field stays, with null for what was taken out.
 */
export function stringifyAgentAnswer(answer: unknown): string {
  return cleanText(JSON.stringify(answer) ?? "null");
}

/**
 * Applies `stringifyAgentAnswer` to every JSON answer an agent gets: all of /mcp and /ucp, whoever asks there, and
 * any other route once its actor is an agent. A person's browser still gets what its payment form needs. Mount it
 * once for the whole host, before every route, so that a new route or a stored answer is covered as well.
 */
export function createAgentAnswerMiddleware(): MiddlewareHandler<{
  Variables: { actor?: Pick<ResolvedActor, "agentGrant"> | null };
}> {
  return async (c, next) => {
    await next();
    if (!/^\/(?:mcp|ucp)(?:\/|$)/.test(c.req.path) && !c.get("actor")?.agentGrant) return;
    if (!/^application\/(?:[\w.-]+\+)?json\b/i.test(c.res.headers.get("content-type") ?? "")) return;
    const text = await c.res.clone().text();
    const cleaned = cleanText(text);
    if (cleaned === text) return;
    const { status } = c.res;
    const headers = new Headers(c.res.headers);
    headers.delete("content-length");
    c.res = undefined;
    c.res = new Response(cleaned, { status, headers });
  };
}

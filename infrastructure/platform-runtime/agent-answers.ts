import type { MiddlewareHandler } from "hono";
import type { ResolvedActor } from "@chase-sets/auth-context";

/** A client secret lets whoever holds it act on a provider's payment, setup or session as the person it was made for. */
const secretField = /client_?secret$/i;
const secretValue = /\b(?:pi|seti|cs|accs)_(?:[A-Za-z0-9]+_)*secret_[A-Za-z0-9_%-]+/g;
const secretMention = /client_?secret|_secret_/i;

function clean(value: unknown): unknown {
  if (typeof value === "string") return cleanText(value);
  if (Array.isArray(value)) return value.map(clean);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([field, held]) => [
      field,
      typeof held === "string" && secretField.test(field) ? null : clean(held),
    ]),
  );
}

/** An MCP answer holds its result a second time, as JSON in a text. */
function cleanText(text: string): string {
  if (!secretMention.test(text)) return text;
  if (/^\s*[[{]/.test(text)) {
    try {
      return JSON.stringify(clean(JSON.parse(text)));
    } catch {
      // Not JSON after all.
    }
  }
  return text.replace(secretValue, "[removed]");
}

/** The JSON of an agent's answer without provider client secrets. Every field stays, with null for a secret. */
export function stringifyAgentAnswer(answer: unknown): string {
  return cleanText(JSON.stringify(answer) ?? "null");
}

/**
 * Removes provider client secrets from every JSON answer an agent gets: all of /mcp and /ucp, whoever asks there, and
 * any other route once its actor is an agent. A person's browser still gets the secret its payment form needs. Mount it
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

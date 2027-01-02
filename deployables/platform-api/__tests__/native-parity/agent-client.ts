import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { sameKept } from "./agent-call-logs";
import { say } from "./agent-calls";
import type { Bench } from "./bench";
import { accounts } from "./callers";
import { count, expected as found } from "./checkout-cart-changes";
import { toAdd } from "./checkout-cart-fixtures";
import { nativeHeaders } from "./compare";
import { sides, type Side } from "./databases";

type Row = Readonly<Record<string, unknown>>;

const owner = accounts.owner;
/** The native host writes it on each answer of its own, and on none that it relays. */
const policy = "content-security-policy";
const cart = { accountId: owner };
/** Tells this client's line from those of the other cases. */
const sellerPreferenceId = "slr_client";
const key = (n: number) => `11111111-0000-4000-8000-${String(n).padStart(12, "0")}`;
const sure = (confirmationText: string) => ({ ...cart, confirmed: true, confirmationText });

/**
 * A client as agents use one, of the protocol's own library, which looks at each answer's form and at what a tool
 * tells by the tool's schema. It asks one side, in the name of the owner, and everything it asks is counted.
 */
async function connected({ compare, fixture }: Bench, side: Side) {
  const strangers: string[] = [];
  const client = new Client({ name: "chase-sets-parity", version: "0.0.0" });
  const { path, headers } = say("", null, fixture.callers.owner.headers);
  const transport = new StreamableHTTPClientTransport(new URL(path, "https://platform-api.test"), {
    fetch: async (_address, init) => {
      const method = init?.method ?? "GET";
      const answer = await compare.alone("a client", side, {
        path,
        method,
        headers: { ...Object.fromEntries(new Headers(init?.headers)), ...headers },
        ...(typeof init?.body === "string" ? { body: init.body } : {}),
      });
      const isOwn = answer.headers[policy] === nativeHeaders[policy];
      if (method === "POST" && !isOwn) strangers.push(String(init?.body));
      const isEmpty = [202, 204, 304].includes(answer.status);
      return new Response(isEmpty ? null : answer.text, { status: answer.status, headers: answer.headers });
    },
  });
  await client.connect(transport);
  return { client, strangers };
}

/** A client reads the tools, and adds, changes and removes a line, each change told twice under its key. */
export async function journey(bench: Bench) {
  const { compare, sync } = bench;
  const ofCart = `stream_id = 'checkout.cart-${owner}'`;
  const before = await count(bench, ofCart);
  const told = {} as Record<Side, readonly string[]>;
  for (const side of sides) {
    const { client, strangers } = await connected(bench, side);
    const call = async (name: string, given: Row) => {
      const answer = await client.callTool({ name, arguments: given });
      if (answer.isError) compare.note(`${name} by a client of ${side}`, JSON.stringify(answer.content).slice(0, 300));
      return (answer.structuredContent ?? {}) as Row;
    };
    const twice = async (name: string, given: Row) => {
      const [first, second] = [await call(name, given), await call(name, given)];
      found(bench, `${name} told twice by ${side}`, second.id, first.id);
      return first;
    };
    try {
      const tools: string[] = [];
      for (let cursor: string | undefined, more = true; more; more = cursor !== undefined) {
        const page = await client.listTools(cursor === undefined ? {} : { cursor });
        tools.push(...page.tools.map((tool) => tool.name));
        cursor = page.nextCursor;
      }
      const added = await twice("checkout.add-cart-line", {
        ...sure("Add Cart Line."),
        ...toAdd,
        sellerPreferenceId,
        idempotencyKey: key(1),
      });
      const line = { cartLineId: added.id };
      const more = { ...sure("Update Cart Line."), ...line, quantity: 2, idempotencyKey: key(2) };
      const updated = await twice("checkout.update-cart-line", more);
      await sync();
      const lines = (await call("checkout.get-cart", cart)).items;
      const shown = Array.isArray(lines) && JSON.stringify(lines).includes(String(added.id));
      const removed = await twice("checkout.remove-cart-line", {
        ...sure("Remove Cart Line."),
        ...line,
        idempotencyKey: key(3),
      });
      told[side] = [...tools, ...[added, updated, removed].map(({ status }) => String(status)), `shown ${shown}`];
    } finally {
      await client.close();
    }
    // The native host answers all a client asks, and sends its word that it is ready on.
    const sent = strangers.map((body) => (JSON.parse(body) as { method: string }).method).join(" ");
    if (side === "native") found(bench, "what another host was asked", sent, "notifications/initialized");
  }
  await sync();
  found(bench, "what both clients were told", told.native.join(" "), told.typescript.join(" "));
  found(bench, "what a client was told last", told.native.slice(-4).join(" "), "added updated removed shown true");
  found(bench, "the events of a client", (await count(bench, ofCart)) - before, 3);
  await sameKept(bench, "what was kept of a client", 7);
}

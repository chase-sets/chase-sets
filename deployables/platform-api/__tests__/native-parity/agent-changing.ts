import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import { call, expected, same, told, wrong } from "./agent-calls";
import type { Bench } from "./bench";
import { id } from "./callers";
import type { Answer, Ask, Door } from "./compare";
import { sides, type Side } from "./databases";
import { events } from "./identity-attempts";
import { context } from "./user-history";

export type Row = Readonly<Record<string, unknown>>;
type Headers = Readonly<Record<string, string>>;
/** What is given, which may be another thing on each side. */
export type Given = Row | ((side: Side) => Row);
/** Which version and status come of a change, and how many events it stores. */
export type Done = Readonly<{ version: number; status: string; stored?: number }>;

export const doors = ["front", "back"] as const satisfies readonly Door[];
export const internal = "Internal server error.";
export const unknown =
  "The outcome of the call with this idempotency key is unknown. Look up whether it took effect. The key will not run it again.";
export const inProgress = "A matching MCP tool call is already in progress. Retry later.";

/** The owner operates the platform once the stream of their membership says so. */
export const operator = ({ fixture }: Bench) => fixture.callers.owner.headers;
export const content = (answer: Answer) =>
  answer.json<Readonly<{ result?: Readonly<{ structuredContent?: Row }> }>>().result?.structuredContent;
export const found = ({ compare }: Bench, name: string, is: unknown, wanted: unknown) =>
  compare.note(name, is === wanted ? null : `is ${String(is)}, not ${String(wanted)}`);

export async function granted({ databases }: Bench, n: number, roleKey: string, accountId: string, person = n) {
  const membershipId = id("mbr", n);
  for (const side of sides)
    await createPostgresEventStore({ pool: databases.on(side, "identity") }).appendToStream({
      streamId: `identity.membership-${membershipId}`,
      expectedVersion: "any",
      context: context(id("usr", 9)),
      events: [
        {
          eventType: "identity.membership.granted",
          payload: { membershipId, userId: id("usr", person), accountId, roleKey },
        },
      ],
    });
  return membershipId;
}

/** Asks for changes of one context, whose sentence each has to be confirmed with. `read` is what is compared. */
export function changes<Change extends string>(
  owner: Parameters<typeof events>[2],
  sentences: Readonly<Record<Change, string>>,
  read: (answer: Answer) => string = told,
) {
  let asked = 0;
  /** One change under a key of its own. */
  const asks = (tool: Change, given: Given, headers: Headers) => {
    const own = { idempotencyKey: `changed ${(asked += 1)}`, confirmed: true, confirmationText: sentences[tool] };
    return (side: Side): Ask => call(tool, { ...own, ...(typeof given === "function" ? given(side) : given) }, headers);
  };
  /** Compares two answers without printing more than `read` does. */
  const alike = ({ compare }: Bench, name: string, status: number, ask: (side: Side) => Ask, door: Door = "front") =>
    same(compare, name, status, ask, { told: read, door });
  /**
   * Asks for a change, and again at the other host. `wanted` is what comes of it, the words it is refused in, or null
   * for a refusal in whatever words both have. The second answer is the first, and nothing more is stored.
   */
  async function change(bench: Bench, name: string, tool: Change, given: Given, wanted: Done | string | null) {
    const door = doors[asked % 2]!;
    const ask = asks(tool, given, operator(bench));
    const before = await events(bench, "native", owner);
    const answers = await alike(bench, name, 200, ask, door);
    const stored = (await events(bench, "native", owner)) - before;
    if (wanted === null) bench.compare.note(name, wrong(answers) === null ? "is not refused" : null);
    else expected(bench, name, answers, typeof wanted === "string" ? wanted : null);
    if (wanted === null || typeof wanted === "string") {
      found(bench, `${name}: its events`, stored, 0);
      if (wrong(answers)?.startsWith(internal)) bench.compare.note(name, "failed");
    } else {
      const { version, status } = content(answers.native) ?? {};
      found(bench, name, `${String(version)} ${String(status)}`, `${wanted.version} ${wanted.status}`);
      found(bench, `${name}: its events`, stored, wanted.stored ?? 1);
    }
    const again = await alike(bench, `${name}, again`, 200, ask, door === "front" ? "back" : "front");
    found(bench, `${name}, again: its words`, wrong(again), wrong(answers));
    found(bench, `${name}, again: its events`, (await events(bench, "native", owner)) - before, stored);
    return answers;
  }
  return { asks, alike, change };
}

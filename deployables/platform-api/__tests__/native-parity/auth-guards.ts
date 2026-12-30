import { PLATFORM_INTERNAL_AUTH_HEADER, resolvePlatformInternalAuthSecret } from "@chase-sets/platform-runtime/http";
import { elsewhere } from "./auth-signing-in";
import type { Bench } from "./bench";
import { id, type CallerName } from "./callers";
import type { Ask, Door } from "./compare";
import { sides } from "./databases";
import { publicHost } from "./hosts";

type Headers = Readonly<Record<string, string>>;
/** A route, and what is sent to it. Everything is asked for from an address of its own. */
type Guarded = Readonly<{ path: string; method?: "GET" | "POST"; body?: unknown }>;

const asking = (bench: Bench, by: CallerName, { path, method = "POST", body = {} }: Guarded, headers: Headers): Ask =>
  bench.at(path, by, { method, ...(method === "POST" ? { body } : {}), headers: { ...elsewhere(), ...headers } });

/** What only our own services may ask for, by the header they send. The middleware looks at it first. */
const ofOurOwnServices: readonly Guarded[] = [
  { path: "/guest-checkout/contact", method: "GET" },
  { path: "/guest-checkout/contact" },
  { path: "/guest-checkout/claim-context" },
  { path: "/guest-checkout/claim-link/request" },
  { path: "/guest-checkout/claim-with-magic-link" },
  { path: "/guest-checkout/claim-with-continuation" },
  { path: "/guest-checkout/claim-with-passkey" },
];
const internal = resolvePlatformInternalAuthSecret();
const notOurOwn: Readonly<Record<string, Headers>> = {
  "without the header": {},
  "with an empty header": { [PLATFORM_INTERNAL_AUTH_HEADER]: "" },
  "with another secret": { [PLATFORM_INTERNAL_AUTH_HEADER]: "x".repeat(internal.length) },
  "with the start of the secret": { [PLATFORM_INTERNAL_AUTH_HEADER]: internal.slice(0, -1) },
  "with the secret as a bearer": { authorization: `Bearer ${internal}` },
};

/** What changes how somebody signs in, and is taken from a page of ours alone. The route looks at it first. */
const ofOurOwnPages: readonly (Guarded & Readonly<{ mayNameNone?: true; isNative?: true }>)[] = [
  { path: "/password", isNative: true },
  { path: "/password/confirm", isNative: true },
  { path: `/passkeys/${id("pky", 1)}/remove`, isNative: true },
  // Told of another site it refuses, and takes a request that names none.
  { path: "/passkeys/register", body: { addToSignedInUser: true }, mayNameNone: true, isNative: true },
];
/** The hosts are asked without TLS here, so that is where a page of theirs is. */
const page = `http://${publicHost}`;
const notOurPage: Readonly<Record<string, Headers>> = {
  "without an origin": {},
  "from nowhere": { origin: "null" },
  "from another site": { origin: "https://elsewhere.example" },
  "from our host by another scheme": { origin: `https://${publicHost}` },
  "from our page by another site": { origin: page, "sec-fetch-site": "cross-site" },
};

type Relay = Readonly<{ relayed?: boolean; door?: Door }>;
const relay: Relay = { relayed: true };

/** Both sides refuse in the guard's words. */
async function refused(bench: Bench, name: string, status: number, words: string, ask: Ask, own: Relay = relay) {
  const { typescript, native } = await bench.compare.same(name, status, ask, own);
  for (const { text } of [typescript, native]) bench.compare.note(name, text.includes(words) ? null : "says otherwise");
}

/** With what the guard asks for there is another answer, so it was the guard that refused. */
async function letIn(bench: Bench, name: string, words: string, ask: Ask) {
  const answers = await bench.compare.ask(ask);
  for (const side of sides) bench.compare.note(name, answers[side].text.includes(words) ? `${side} refuses it` : null);
  const statuses = new Set(sides.map((side) => answers[side].status));
  bench.compare.note(name, statuses.size === 1 ? null : "is answered in two ways");
}

/**
 * Every route behind a guard of its own, called without what the guard asks for. The guard may be in the
 * platform API's middleware, where the route's own file does not show it.
 */
export async function guarded(bench: Bench) {
  const { compare } = bench;
  const unknown = `"code":"authentication_required"`;
  for (const route of ofOurOwnServices) {
    const name = `${route.method ?? "POST"} ${route.path}`;
    for (const [how, headers] of Object.entries(notOurOwn))
      for (const by of ["nobody", "checkout guest", "owner"] as const) {
        // One header names one caller.
        if ("authorization" in headers && by !== "nobody") continue;
        await refused(bench, `${name} ${how}, by ${by}`, 401, unknown, asking(bench, by, route, headers), {});
      }
    const ours = { [PLATFORM_INTERNAL_AUTH_HEADER]: internal };
    await letIn(bench, `${name} by our own service`, unknown, asking(bench, "checkout guest", route, ours));
  }

  const crossSite = `"code":"cross_site_request"`;
  // What names another host than the one it asks is refused by the native host itself, in words of its own.
  const byTheHost = `"code":"forbidden"`;
  for (const { mayNameNone, isNative, ...route } of ofOurOwnPages) {
    for (const [how, headers] of Object.entries(notOurPage)) {
      if (mayNameNone && !("origin" in headers)) continue;
      for (const by of ["owner", "checkout guest", "agent"] as const) {
        const name = `${route.path} ${how}, by ${by}`;
        const ask = asking(bench, by, route, headers);
        if (!isNative) await refused(bench, name, 403, crossSite, ask);
        else {
          const isHost =
            ["null", "https://elsewhere.example"].includes(headers.origin ?? "") || "sec-fetch-site" in headers;
          if (isHost) {
            const own = await compare.alone(name, "native", ask, "front", 403);
            compare.note(name, own.text.includes(byTheHost) ? null : "says otherwise");
          }
          await refused(bench, name, 403, crossSite, ask, isHost ? { door: "back" } : {});
        }
      }
    }
    if (isNative && !mayNameNone)
      await refused(
        bench,
        `${route.path} from nowhere, by nobody`,
        401,
        unknown,
        asking(bench, "nobody", route, {}),
        {},
      );
    // A guest has no sign-in of their own, so nothing is changed behind the guard.
    const own = { origin: page, "sec-fetch-site": "same-origin" };
    await letIn(bench, `${route.path} from our page`, crossSite, asking(bench, "checkout guest", route, own));
  }

  // What was sent to somebody, or given to them once, is what lets them in.
  const token = "magic_nobody_was_sent";
  const invitationId = "ivt_nobody";
  // The other side also takes one without an attempt.
  const unnamed = { path: "/invitations/accept", body: { attemptId: "1", invitationId } };
  const isNative = new Set<string>([
    "/invitations/inspect",
    "/invitations/acceptance-link/request",
    "/invitations/accept",
    "/invitations/acceptance-status",
    "/phone-code/consume",
    "/magic-link/consume",
    "/passkeys/register",
    "/register",
  ]);
  for (const [name, status, words, by, route] of [
    ["a link without its token", 401, `"error"`, "nobody", { path: "/magic-link/consume" }],
    ["a link nobody was sent", 401, `"error"`, "nobody", { path: "/magic-link/consume", body: { token } }],
    [
      "a code nobody was sent",
      401,
      `"error"`,
      "nobody",
      { path: "/phone-code/consume", body: { tokenId: "cmd_nobody", phone: "+15550100177", code: "000000" } },
    ],
    ["a new passkey nobody asked for", 401, "passkey_challenge_expired", "nobody", { path: "/passkeys/register" }],
    ["adding a passkey, by nobody", 409, `"error"`, "nobody", ofOurOwnPages[3]!],
    ["an invitation without a token", 400, "invitation_attempt_invalid", "nobody", unnamed],
    ["looking at no invitation", 200, `"unavailable"`, "nobody", { path: "/invitations/inspect" }],
    [
      "looking at an invitation nobody has",
      200,
      `"unavailable"`,
      "nobody",
      { path: "/invitations/inspect", body: { invitationId, token } },
    ],
    [
      "a link to an invitation nobody has",
      404,
      `"error"`,
      "nobody",
      { path: "/invitations/acceptance-link/request", body: { invitationId } },
    ],
    [
      "what became of an invitation, by nobody",
      200,
      `"ambiguous"`,
      "nobody",
      { path: "/invitations/acceptance-status" },
    ],
    ["what became of no invitation", 200, `"ambiguous"`, "owner", { path: "/invitations/acceptance-status" }],
    [
      "registering with a password that is too short",
      400,
      "password_too_short",
      "nobody",
      { path: "/register", body: { password: "x" } },
    ],
    ["a persona where there is no staging site", 404, "404 Not Found", "nobody", { path: "/staging-persona-sign-in" }],
  ] as const satisfies readonly (readonly [string, number, string, CallerName, Guarded])[])
    await refused(bench, name, status, words, asking(bench, by, route, {}), isNative.has(route.path) ? {} : relay);

  // A company sends people back with the state they left with, and nobody without one gets further.
  for (const [name, status, path] of [
    ["coming back without a state", 302, "/social/google/callback"],
    ["coming back with a state nobody has", 302, "/social/google/callback?state=social_nobody&code=x"],
    ["coming back from a company nobody set up", 302, "/social/facebook/callback?state=social_nobody&code=x"],
    ["linking a login, by nobody", 302, "/social/google/start?journey=link"],
    ["a login for the admin site without a workspace", 404, "/admin/social/google/start"],
    ["the same for its new pages", 404, "/admin/pilot/social/google/start"],
    ["the same by the old address", 404, "/social/google/start?journey=admin"],
  ] as const)
    await compare.same(name, status, asking(bench, "nobody", { path, method: "GET" }, {}), relay);
}

import type { Fixture } from "./bench";
import { id, insert, seedCallers } from "./callers";
import type { ContextUrls } from "./databases";
import { noteEvents } from "./freshness";
import { composeTypeScriptApi } from "./hosts";
import { ago, day, hour, minute } from "./times";

export type Row = Readonly<Record<string, unknown>>;

/** How many events Identity has, which the mail of the waitlist follows. */
export const noted = 1;
/** What people wrote, which no log may hold. */
export const theirWords = "Très bien 🐉 'really' \\ \"quietly\"";

const roles = ["buy", "sell", "both"] as const;
const games = ["pokemon", "magic-the-gathering", "yu-gi-oh", "disney-lorcana", "one-piece-card-game"] as const;
const sizes = ["under_100", "100_to_500", "500_to_2000", "2000_plus"] as const;
export const everyone = 120;
export const person = (n: number) => `wls_${n.toString(36).padStart(4, "0")}`;
export const address = (n: number) => `person-${n}@example.test`;

/** One a minute, in the order of their numbers. */
export const signup = (n: number, change: Row = {}): Row => ({
  signup_id: person(n),
  email: address(n),
  role: roles[n % 3],
  interests: n % 4 === 0 ? [] : n % 4 === 1 ? ["sealed", "singles"] : ["singles"],
  email_consent_accepted_at: ago(9 * day - n * minute),
  marketing_consent_accepted_at: n % 2 === 0 ? ago(9 * day - n * minute) : null,
  page_path: "/",
  referrer: n % 5 === 0 ? `https://example.test/?q=${theirWords}` : null,
  utm_source: n % 6 === 0 ? null : `source-${n % 7}`,
  utm_medium: n % 6 < 2 ? null : `medium-${n % 2}`,
  utm_campaign: n % 11 === 0 ? null : "Spring",
  utm_content: n % 13 === 0 ? theirWords : null,
  games: n % 3 === 0 || n % 8 === 0 ? [] : games.slice(n % 4, (n % 4) + 1 + (n % 2)),
  has_store_link: n % 7 === 0,
  store_url: n % 7 === 0 ? `https://shop.example.test/${n}` : null,
  inventory_size: n % 3 === 0 || n % 10 === 0 ? null : sizes[n % 4],
  admitted_wave: n % 20 === 0 ? 1 + ((n / 20) % 3) : null,
  submitted_at: ago(9 * day - n * minute),
  updated_at: ago(8 * day - ((n * 7) % 50) * hour),
  ...change,
});

/** They signed up within one millisecond, and stand by their ids. */
export const together = ["wls_9", "wls_a", "wls_a1", "wls_b"] as const;
const of = (one: string, change: Row = {}): Row =>
  signup(1, { signup_id: one, email: `${one}@example.test`, ...change });
const moment = ago(6 * day).slice(0, -4);
/** Someone in the middle of the line, who brings two others and what a release check signed up with. */
export const host = person(60);
/** Someone who brings more than count. */
export const crowd = person(110);

const signupRows: readonly Row[] = [
  ...Array.from({ length: everyone }, (_, n) => signup(n + 1)),
  // The one whose id comes last was the first of them, by less than a millisecond.
  ...together.map((one, n) => of(one, { submitted_at: `${moment}${900 - n * 100}Z`, referred_by_signup_id: host })),
  ...Array.from({ length: 12 }, (_, n) =>
    of(`wls_crowd${n}`, { referred_by_signup_id: crowd, submitted_at: ago(day) }),
  ),
  // Two of one time, and one whose time is written with fewer digits.
  ...["wls_same1", "wls_same2"].map((one) => of(one, { updated_at: ago(hour) })),
  of("wls_whole", { updated_at: "2026-12-01T10:00:00Z" }),
  of("wls_half", { updated_at: "2026-12-01T10:00:00.5Z" }),
  of("wls_some", {
    updated_at: "2026-12-01T10:00:00.050000Z",
    role: "buy",
    interests: { odd: [1.5, null] },
    games: '"none"',
  }),
  of("wls_odd", {
    email: "o_dd%\\person@example.test",
    role: "collector",
    interests: ['a"b', "é"],
    page_path: "/é?a=1&b=2",
    inventory_size: "unheard_of",
    referred_by_signup_id: "wls_nobody",
  }),
  of("wls_shouting", { email: "Shouting@Example.Test", role: "both", games: [...games, "another"] }),
];
/** What a release check signs up with, which nobody counts. */
export const checks = ["ops+release-1@chasesets.com", "ops+@chasesets.test"] as const;
const checkRows: readonly Row[] = [
  of("wls_check1", { email: checks[0], referred_by_signup_id: host, role: "sell" }),
  of("wls_check2", { email: checks[1], referred_by_signup_id: "wls_check1" }),
];
/** They only look like it. */
const likeChecks = ["ops-1@chasesets.com", "ops+1@chasesets.org", "OPS+1@chasesets.com", "xops+1@chasesets.com"];
export const people: readonly Row[] = [
  ...signupRows,
  ...likeChecks.map((email, n) => of(`wls_like${n}`, { email, referred_by_signup_id: "wls_check1" })),
];

const message = (one: string, change: Row = {}): Row => ({
  id: one,
  title: `Title of ${one}`,
  created_at: ago(9 * day),
  updated_at: ago(2 * day),
  ...change,
});
export const odd = "pbm 1/é";
const messageRows: readonly Row[] = [
  message(odd, { title: theirWords, description: "", href: "/é?a=1", link_label: theirWords, tone: "warning" }),
  message("pbm_first", { display_order: -5, updated_at: ago(3 * day) }),
  message("pbm_newer", { display_order: -5, updated_at: ago(day), tone: "success" }),
  ...["pbm_b", "pbm_B", "pbm_a", "pbm_ä"].map((one) => message(one, { display_order: 7 })),
  message("pbm_begun", { starts_at: ago(minute), ends_at: ago(-day) }),
  message("pbm_begins", { starts_at: ago(-day) }),
  message("pbm_ended", { ends_at: ago(minute) }),
  message("pbm_ends", { ends_at: "2099-01-01T00:00:00.9999Z" }),
  message("pbm_long_ago", { starts_at: "0100-06-01T00:00:00Z", ends_at: "9999-12-31T23:59:59.999Z" }),
  message("pbm_off", { is_active: false, display_order: 2_147_483_647 }),
  message("pbm_whole", { display_order: 8, updated_at: "2026-12-01T10:00:00Z" }),
  message("pbm_half", { display_order: 8, updated_at: "2026-12-01T10:00:00.5Z" }),
];
/** Those a visitor sees, but for the order. */
export const shown = messageRows.length - 3;
export const all = messageRows.length;

export const policy = "public-presence.beta-waves";
/** What the emails of a wave need before anybody is let in. */
export const emailPolicy = "public-presence.waitlist-emails";
export const documents = {
  usual: id("pol", 1),
  before: id("pol", 2),
  next: id("pol", 3),
  other: id("pol", 4),
  emails: id("pol", 5),
} as const;
const wave = (waveNumber: unknown, opensAt: unknown, inviteCount: unknown, rolloutExposurePercent: unknown) => ({
  waveNumber,
  opensAt,
  inviteCount,
  rolloutExposurePercent,
});
export const launch = {
  waves: [
    wave(1, "2026-07-31T00:00:00.000Z", 100, 10),
    wave(2, "2026-08-07T00:00:00.000Z", 250, 25),
    wave(3, "2026-08-14T00:00:00.000Z", 500, 50),
  ],
  publicLaunchAt: "2026-09-01T00:00:00.000Z",
  operationsGates: {
    maxCheckoutFailureRatePercent: 2,
    requireNearRealTimeProjections: true,
    requireSupportWithinSoloOperatorCapacity: true,
  },
};
/** The one in force, written in every way it may be. */
export const inForce = {
  ...launch,
  more: theirWords,
  waves: [
    { ...launch.waves[0], waveNumber: "1", inviteCount: "0x10" },
    { ...launch.waves[1], inviteCount: [7], rolloutExposurePercent: " 10 " },
    { ...launch.waves[2], inviteCount: 100_000, more: true },
  ],
  operationsGates: { ...launch.operationsGates, maxCheckoutFailureRatePercent: "0.5" },
};
const document = (documentId: string, value: unknown, change: Row = {}): Row => ({
  document_id: documentId,
  policy_key: policy,
  context_name: "public-presence",
  schema_summary: "{ waves }",
  status: "active",
  value,
  effective_from: ago(10 * day),
  effective_until: null,
  created_at: ago(20 * day),
  updated_at: ago(5 * day),
  ...change,
});
const documentRows: readonly Row[] = [
  document(documents.usual, inForce, { effective_until: ago(-day) }),
  document(documents.before, [], { effective_from: ago(11 * day) }),
  document(documents.next, [], { effective_from: ago(-day) }),
  document(documents.other, [], { effective_from: ago(day), policy_key: "public-presence.parity" }),
  document(documents.emails, { postalAddress: "1 Example Street\nTestville" }, { policy_key: emailPolicy }),
];

export async function seedPublicPresence(urls: ContextUrls): Promise<Fixture> {
  const { pools, close } = composeTypeScriptApi(urls);
  try {
    const { callers, tokens } = await seedCallers(pools.auth!, pools.identity!);
    const db = pools["public-presence"]!;
    for (const [table, rows] of [
      ["public_presence_waitlist_signups", [...people, ...checkRows]],
      ["public_presence_promo_bar_messages", messageRows],
      ["platform_policy_documents", documentRows],
    ] as const)
      for (const row of rows) await insert(db, table, row);
    await noteEvents(pools.identity!, "identity", noted);
    await noteEvents(db, "public-presence", 2);
    return { callers, secrets: [...tokens, theirWords] };
  } finally {
    await close();
  }
}

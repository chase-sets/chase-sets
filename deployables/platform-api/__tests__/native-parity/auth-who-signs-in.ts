import { createHash, randomBytes, scryptSync } from "node:crypto";
import { resolveRolePermissions } from "@chase-sets/auth-context";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { accounts, id, insert } from "./callers";
import { ago, day, hour, minute } from "./times";

type Row = Readonly<Record<string, unknown>>;
type Stored = "as now" | "at a lower cost" | "as a digest" | "in no way anybody reads";
type Person = Readonly<{
  user: number;
  /** The accounts they are in, the one that changed last first. */
  in: readonly (readonly [account: string, role: string, change?: Row])[];
  stored?: Stored;
  /** Of the person themselves. None of it where Auth has no row of them. */
  row?: Row | null;
  /** Of their password. */
  secret?: Row;
  /** When they first proved an address, and whether that ended what was there before. */
  proof?: Readonly<{ proven_at: string; ended_earlier: boolean }>;
}>;

const one = [[accounts.owner, "manager"]] as const;
const two = [
  [accounts.stranger, "viewer"],
  [accounts.owner, "owner"],
  // Neither of these is one to choose.
  [accounts.suspended, "owner"],
  [accounts.recovery, "owner", { status: "removed" }],
] as const;
/** Before anybody signs in, and after everybody has. */
const [past, yetToCome] = [ago(day), ago(-day)];

/** Who signs in, by name. */
const defined = {
  plain: { user: 40, in: one },
  several: { user: 41, in: two },
  "in several roles": {
    user: 42,
    in: [
      [accounts.platform, "platform-admin"],
      [accounts.owner, "fulfillment"],
      [accounts.stranger, "guest-buyer"],
    ],
  },
  suspended: { user: 43, in: one, row: { status: "suspended" } },
  "without a row": { user: 44, in: one, row: null },
  "without an account": { user: 45, in: [] },
  "without a password": { user: 46, in: one },
  "set aside": { user: 47, in: one, secret: { set_aside_at: past } },
  "set aside and suspended": { user: 48, in: one, row: { status: "suspended" }, secret: { set_aside_at: past } },
  digest: { user: 49, in: one, stored: "as a digest" },
  cheaper: { user: 50, in: two, stored: "at a lower cost" },
  unreadable: { user: 51, in: one, stored: "in no way anybody reads" },
  "proven before": { user: 52, in: one, proof: { proven_at: past, ended_earlier: true } },
  "proven since": { user: 53, in: one, proof: { proven_at: yetToCome, ended_earlier: true } },
  "proven since, with several": { user: 54, in: two, proof: { proven_at: yetToCome, ended_earlier: true } },
  "proven since, ending nothing": { user: 55, in: one, proof: { proven_at: yetToCome, ended_earlier: false } },
  "in a later generation": { user: 56, in: one },
  "tries often": { user: 57, in: one },
  "changes to another": { user: 58, in: one },
  "changes to another, with several": { user: 59, in: two },
  "changes to the same": { user: 60, in: one },
  "sets aside meanwhile": { user: 61, in: one },
  staff: {
    user: 62,
    in: [
      [accounts.platform, "platform-admin"],
      [accounts.owner, "owner"],
      [accounts.stranger, "viewer"],
    ],
  },
  "staff who left": { user: 63, in: [[accounts.platform, "platform-admin"]], row: { status: "suspended" } },
  "crash event": { user: 64, in: one },
  "crash commit": { user: 65, in: one },
  "crash token": { user: 66, in: one },
  "crash choice": { user: 67, in: two },
  "race of one": { user: 68, in: one },
  "race of tries": { user: 69, in: one },
  "race of generations": { user: 70, in: one },
  "race of choices": { user: 71, in: two },
  "with a passkey": { user: 72, in: one },
  "with a passkey, in several": { user: 73, in: two },
  "with one that does not count": { user: 74, in: one },
  "with a passkey, suspended": { user: 75, in: one, row: { status: "suspended" } },
  "with a passkey, proven since": { user: 76, in: one, proof: { proven_at: yetToCome, ended_earlier: true } },
  "loses the passkey": { user: 77, in: one },
  "loses the passkey, with several": { user: 78, in: two },
  "crash passkey event": { user: 79, in: one },
  "crash passkey token": { user: 80, in: one },
  "race of passkeys": { user: 81, in: one },
  "chooses too late": { user: 130, in: two },
} as const satisfies Readonly<Record<string, Person>>;
export type Name = keyof typeof defined;

const people = Object.entries(defined) as [Name, Person][];
/** What each signs in with. Nobody has it and nothing is reached at it. */
export const person = Object.fromEntries(
  people.map(([name, { user }]) => [
    name,
    {
      user: id("usr", user),
      email: `signs-in-${user}@example.test`,
      password: name === "digest" ? "4".repeat(16) : `Kept ${randomBytes(12).toString("base64url")} \u00e9`,
    },
  ]),
) as Readonly<Record<Name, Readonly<{ user: string; email: string; password: string }>>>;

const digest = (secret: string) => createHash("sha256").update(secret).digest("hex");
/** A password as the TypeScript keeps it, at this cost. */
export function kept(password: string, N = 32_768) {
  const salt = randomBytes(16);
  const derived = scryptSync(password, salt, 64, { N, r: 8, p: 1, maxmem: 128 * N * 8 * 2 + 1_048_576 });
  return `scrypt$N=${N},r=8,p=1$${salt.toString("base64")}$${derived.toString("base64")}`;
}
const hashes: Readonly<Record<Stored, (password: string) => string>> = {
  "as now": (password) => kept(password),
  "at a lower cost": (password) => kept(password, 1_024),
  "as a digest": digest,
  "in no way anybody reads": () => "scrypt$N=17,r=8,p=1$AAAA$AAAA",
};

/** Where a sign-in for the admin site leads, as the TypeScript keeps it. */
const page = (returnTo: string, policy: string, surface: "web" | "pilot" | "legacy") => ({ returnTo, policy, surface });

type Choice = Readonly<{ of: Name; method?: string; page?: unknown; row?: Row }>;
/** Sign-ins that wait for their account. */
const waiting = {
  "for either": { of: "several" },
  "for one that is named": { of: "several", method: "sms-code" },
  "in a way nobody knows": { of: "several", method: "phone_code" },
  "for none that is theirs": { of: "several" },
  "for neither": { of: "several" },
  "run out": { of: "several", row: { expires_at: past } },
  "used up": { of: "several", row: { consumed_at: past } },
  "of many roles": { of: "in several roles", method: "magic-link" },
  "of a suspended person": { of: "suspended" },
  "of a person without a row": { of: "without a row" },
  "of nobody's": { of: "without an account" },
  "from before a proof": { of: "proven since, with several", row: { created_at: past } },
  "for the web": { of: "staff", method: "google", page: page("/catalog?view=1#top", "catalog", "web") },
  "for the pilot": { of: "staff", method: "google", page: page("/access/accounts/x", "root", "pilot") },
  "for a page of old": { of: "staff", method: "google", page: page("/support/requests/x", "legacy", "legacy") },
  "for a page and no account": { of: "staff", method: "google", page: page("/catalog", "catalog", "web") },
  "for a page not open to it": { of: "staff", method: "google", page: page("/", "root", "web") },
  "for a page by a password": { of: "staff", method: "password", page: page("/", "root", "web") },
  "for a page of another policy": { of: "staff", method: "google", page: page("/catalog", "root", "web") },
  "for no page": { of: "staff", method: "google", page: { returnTo: "//elsewhere.example.test" } },
  "for a page, and left": { of: "staff who left", method: "google", page: page("/", "root", "pilot") },
  "for a page open to nobody there": { of: "several", method: "google", page: page("/platform", "projections", "web") },
  "once it is lost": { of: "crash choice" },
  "once its sign-in is lost": { of: "crash choice" },
  "once its answer is lost": { of: "crash choice" },
  "ends meanwhile": { of: "chooses too late" },
  "asked for by many": { of: "race of choices" },
} as const satisfies Readonly<Record<string, Choice>>;
export type Waits = keyof typeof waiting;
const choices = Object.entries(waiting) as [Waits, Choice][];
export const token = Object.fromEntries(
  choices.map(([name]) => [name, `acct_${randomBytes(18).toString("hex")}`]),
) as Readonly<Record<Waits, string>>;

/** None of it may be logged. */
export const kepts = [
  ...Object.values(person).flatMap(({ email, password }) => [email, password]),
  ...Object.values(token),
];

export async function seedWhoSignIn(db: PgQueryable) {
  let members = 400;
  for (const [name, own] of people) {
    const { user, email, password } = person[name];
    if (own.row !== null) {
      await insert(db, "auth_identity_users", {
        user_id: user,
        display_name: `Signs In ${own.user}`,
        given_name: "Signs",
        family_name: "In",
        primary_email: email,
        status: "active",
        contact_methods: [{ type: "email", value: email, verifiedAt: "2026-12-01T00:00:00.000Z" }],
        social_login_links: [],
        ...own.row,
      });
    }
    await insert(db, "auth_identity_user_emails", {
      email,
      user_id: user,
      contact_method_id: id("ctm", own.user),
      is_verified: true,
    });
    for (const [n, [account_id, role_key, change]] of own.in.entries())
      await insert(db, "auth_identity_user_memberships", {
        membership_id: id("mbr", (members += 1)),
        user_id: user,
        account_id,
        role_key,
        role_permissions: resolveRolePermissions(role_key as Parameters<typeof resolveRolePermissions>[0]),
        status: "active",
        updated_at: ago(n * hour + day),
        ...change,
      });
    if (name !== "without a password")
      await insert(db, "identity_password_credentials", {
        credential_id: id("pwd", own.user),
        user_id: user,
        secret_hash: hashes[own.stored ?? "as now"](password),
        ...own.secret,
      });
    if (own.proof) await insert(db, "auth_first_contact_proofs", { user_id: user, ...own.proof });
  }
  for (const [n, [name, { of, method = "password", page: admin_destination = null, row }]] of choices.entries())
    await insert(db, "identity_account_selection_tokens", {
      token_id: id("cmd", 400 + n),
      user_id: person[of].user,
      authentication_method: method,
      token_hash: digest(token[name]),
      expires_at: ago(-hour),
      admin_destination,
      created_at: ago(minute),
      ...row,
    });
}

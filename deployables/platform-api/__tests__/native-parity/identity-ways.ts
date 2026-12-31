import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import { atOnce, type Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";
import { align, blocking, waiting } from "./identity-attempts";
import { does, same } from "./identity-commands";
import { users } from "./identity-members";
import { context, happened, off, on, stream, system, type Step } from "./user-history";

const staff: CallerName = "platform admin";
/** Who signs in as a stranger. */
const stranger = id("usr", 3);
const password: Step = ["password-credential-attached", { credentialId: id("pwd", 1) }];
const passkey: Step = ["passkey-registered", { credentialId: id("crd", 1) }];
const login: Step = [
  "social-login-linked",
  {
    providerName: "google",
    providerSubject: "subject-1",
    email: "ways@example.test",
    linkedAt: "2026-12-01T00:00:00.000Z",
  },
];
const phone: Step = [
  "contact-method-added",
  { contactMethodId: id("ctm", 500), contactMethodType: "phone", value: "+15550100145" },
];
const proven = (contactMethodId: string): Step => [
  "contact-method-verified",
  { contactMethodId, verifiedAt: "2026-12-01T00:00:00.000Z" },
];

const made = (person: string, isProven: boolean): Step => {
  const value = `${person.toLowerCase()}@example.test`;
  return [
    "created",
    {
      userId: person,
      displayName: "Ways",
      givenName: "",
      familyName: "",
      primaryEmail: value,
      primaryContactMethod: {
        contactMethodId: id("ctm", 501),
        type: "email",
        value,
        verifiedAt: isProven ? "2026-12-01T00:00:00.000Z" : null,
      },
    },
  ];
};

const ways = (person: string) => `${users}/${person}/auth-methods`;
const add = (bench: Bench, person: string, authMethod: string, caller: CallerName = staff) =>
  does(bench, ways(person), { authMethod }, caller);
const drop = (bench: Bench, person: string, way: string, caller: CallerName = staff) =>
  does(bench, `${ways(person)}/${way}`, undefined, caller, "DELETE");
const active = (version: number, stored: number) => ({ version, is: "active", stored });

/** What staff switches off for administrators, who keep one way in, and for everybody else. */
export async function switchedOff(bench: Bench) {
  const another = id("usr", 9);
  let n = 500;
  /** Tries it on somebody new. `stored` is how many events it takes, or none when it is refused. */
  const tried = async (
    name: string,
    way: string,
    stored: number | "refused",
    steps: readonly Step[],
    { isProven = true, role = "platform-admin", status = "active" } = {},
  ) => {
    const person = id("usr", (n += 1));
    const before = await happened(bench, person, [made(person, isProven), ...steps]);
    for (const side of sides)
      await insert(bench.databases.on(side, "identity"), "identity_memberships", {
        membership_id: id("mbr", n),
        user_id: person,
        account_id: accounts.platform,
        role_key: role,
        status,
        updated_at: "2026-12-01T00:00:00Z",
      });
    const door = n % 2 ? "front" : "back";
    const is = stored === "refused" ? {} : active(before + stored, stored);
    await same(bench, name, stored === "refused" ? 409 : 200, drop(bench, person, way), is, door);
    return { person, version: before + (stored === "refused" ? 0 : stored) };
  };
  const mail = "magic-link";
  await tried("the only address of an administrator", mail, "refused", []);
  await tried("the only address of a former administrator", mail, 2, [], { status: "revoked" });
  await tried("the only address of an owner", mail, 2, [], { role: "owner" });
  await tried("a way of an administrator who has none", "password", "refused", [on("password")], { isProven: false });
  await tried("a way that was never begun", "password", 2, []);
  await tried("a way that was begun", "password", 1, [on("password"), password]);
  await tried("an address beside a password", mail, 2, [on("password"), password]);
  await tried("an address beside a password nobody set", mail, "refused", [on("password")]);
  await tried("an address beside a password that is not in use", mail, "refused", [password]);
  await tried("a password beside an address nobody proved", "password", "refused", [on("password"), password], {
    isProven: false,
  });
  await tried("an address beside a passkey", mail, 2, [on("passkey"), passkey]);
  await tried("an address beside a passkey that is gone", mail, "refused", [
    on("passkey"),
    passkey,
    off("passkey", system),
    on("passkey"),
  ]);
  await tried("an address beside a passkey added since", mail, 2, [
    on("passkey"),
    passkey,
    off("passkey", system),
    on("passkey"),
    passkey,
  ]);
  await tried("an address beside passkeys that are off", mail, "refused", [
    on("passkey"),
    passkey,
    off("passkey", another),
    passkey,
  ]);
  await tried("a passkey when the last one is gone", "passkey", 2, [on("passkey"), passkey, off("passkey", system)]);
  await tried("an address beside a login", mail, 2, [login]);
  await tried("an address beside a login that is off", mail, "refused", [
    on("social-login"),
    login,
    off("social-login", another),
  ]);
  await tried("an address beside a phone nobody proved", mail, "refused", [on("sms-code"), phone]);
  await tried("an address beside a phone", mail, 2, [on("sms-code"), phone, proven(id("ctm", 500))]);
  await tried("an address beside a phone that takes no codes", mail, "refused", [phone, proven(id("ctm", 500))]);
  await tried("a way that staff switched off before", mail, 0, [on(mail), off(mail, another)]);
  await tried("a way they switched off themselves, beside another", mail, 2, [
    on("password"),
    password,
    on(mail),
    off(mail),
  ]);
  await tried("a way they switched off themselves, without another", mail, "refused", [on(mail), off(mail)]);

  const { person, version } = await tried("a password staff turns on again", "password", 1, [on("password"), password]);
  await same(bench, "a password, again off", 200, drop(bench, person, "password"), active(version, 0));
  await same(bench, "a password staff turned on", 200, add(bench, person, "password"), active(version + 1, 1));
  await same(bench, "a password that is on", 200, add(bench, person, "password"), active(version + 1, 0), "back");
}

/** What somebody may undo is what they switched off themselves, and they keep a way in. */
export async function ownWays(bench: Bench) {
  const { compare, databases } = bench;
  const own: CallerName = "stranger";
  const [mail, code] = ["magic-link", "sms-code"];
  let version = await happened(bench, stranger, []);
  const asks = async (name: string, status: number, ask: Ask, stored = 0) => {
    version += stored;
    const is = status === 200 ? active(version, stored) : {};
    await same(bench, name, status, ask, is, version % 2 ? "front" : "back");
  };
  const adds = (way: string, caller: CallerName = own) => add(bench, stranger, way, caller);
  const drops = (way: string, caller: CallerName = own) => drop(bench, stranger, way, caller);

  await asks("their own way, while they have none", 409, drops(mail));
  version = await happened(bench, stranger, [on("password"), password, phone, proven(id("ctm", 500))]);
  await asks("their only way", 409, drops("password"));
  await asks("codes to their phone", 200, adds(code), 1);
  await asks("their password, beside codes", 200, drops("password"), 1);
  await asks("their password, off already", 200, drops("password"));
  await asks("codes, without a password", 409, drops(code));
  await asks("their password, on again", 200, adds("password"), 1);
  await asks("their password, on already", 200, adds("password"));
  await asks("codes, by staff", 200, drops(code, staff), 1);
  await asks("codes that staff switched off", 403, adds(code));
  await asks("codes that are off, once more", 200, drops(code));
  await asks("codes that staff switched off, still", 403, adds(code));
  await asks("a password without codes", 409, drops("password"));
  await asks("codes, by staff again", 200, adds(code, staff), 1);
  await asks("codes, by themselves", 200, drops(code), 1);
  await asks("codes they switched off, by staff on top", 200, drops(code, staff), 2);
  await asks("codes that staff switched off on top", 403, adds(code));

  /** Another writer is first, whose event the request did not see. */
  const overtaken = async (
    name: string,
    status: number,
    stored: number,
    [type, payload, by = stranger]: Step,
    ask: Ask,
  ) => {
    const before = version;
    const first = (client: PgPoolClient, side: Side) =>
      createPostgresEventStore({ pool: databases.on(side, "identity") }).appendToStreamsInTransaction(client, [
        {
          streamId: stream(stranger),
          expectedVersion: before,
          context: context(by),
          events: [{ eventType: `identity.user.${type}`, payload }],
        },
      ]);
    await blocking(bench, first, async (release) => {
      const asked = compare.same(name, status, ask);
      await waiting(bench);
      await release();
      await asked;
    });
    await align(bench);
    version = await happened(bench, stranger, []);
    compare.note(name, version === before + 1 + stored ? null : `left ${version - before} events`);
  };
  const renamed: Step = ["profile-updated", { displayName: "Ways", givenName: "", familyName: "" }];
  await overtaken("a way added after somebody else", 200, 1, renamed, adds("passkey"));
  await overtaken("a way dropped after somebody else", 200, 1, renamed, drops("passkey"));
  await overtaken("a way staff adds after somebody else", 409, 0, renamed, adds("passkey", staff));
  await overtaken("a way staff switched off meanwhile", 403, 0, off("passkey", id("usr", 9)), adds("passkey"));
}

/** Whoever drops both of the ways they have at once keeps one of them. */
export async function lastWays(bench: Bench) {
  for (let n = 0; n < 6; n += 1) {
    await happened(bench, stranger, [on("password"), on("sms-code")]);
    const answers = await atOnce(
      bench,
      "both ways at once",
      [200, 409],
      ["password", "sms-code"].map((way) => drop(bench, stranger, way, "stranger")),
    );
    const said = answers.map(({ status, text }) => (text.includes("last_sign_in_method") ? "last" : status));
    const isOne = said.includes(200) && said.includes("last");
    bench.compare.note("both ways at once", isOne ? null : `answered ${said.join(" and ")}`);
  }
}

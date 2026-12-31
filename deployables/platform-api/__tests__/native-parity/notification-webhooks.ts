import { atOnce, type Bench } from "./bench";
import type { Caught } from "./collections-failures";
import type { Answer, Ask } from "./compare";
import { sides } from "./databases";
import { publicHost } from "./hosts";
import { strike } from "./pricing-writes";
import { files, region, signedByTwilio, startSns, topicSetting, twilioToken } from "./webhook-providers";

const email = "/api/notifications/provider/email/webhooks";
const messaging = "/api/notifications/provider/mobile-messaging/webhooks";
const forwarding = "CHASE_SETS_TRUST_FORWARDED_HEADERS";

type Fields = Readonly<Record<string, unknown>>;
const emailTables = "notification_email_provider_events";
const messageTables = "notification_mobile_message_provider_events";

const topic = "arn:aws:sns:us-east-1:000000000000:parity";

async function notified(message: unknown, more: Fields = {}, version: "1" | "2" = "2", after: Fields = {}) {
  const envelope = {
    Type: "Notification",
    MessageId: "a5a5-1",
    TopicArn: topic,
    Message: typeof message === "string" ? message : JSON.stringify(message),
    Timestamp: "2026-12-30T11:00:01.000Z",
    SignatureVersion: version,
    SigningCertURL: `${region}/${files.own}`,
    UnsubscribeURL: `${region}/?Action=Unsubscribe`,
    ...more,
  };
  const Signature = (await startSns()).sign(envelope, version);
  // As SNS sends it: a text that holds JSON.
  const headers = { "content-type": "text/plain; charset=UTF-8" };
  return { path: email, headers, body: JSON.stringify({ ...envelope, Signature, ...after }) } satisfies Ask;
}

const event = (messageId: unknown, eventType: unknown = "Bounce", mail: Fields = {}) => ({
  eventType,
  mail: { timestamp: "2026-12-30T11:00:00.000Z", destination: ["buyer@parity.test"], messageId, ...mail },
});

export async function emails({ compare }: Bench) {
  let n = 0;
  const mail = () => `mail-${++n}`;
  for (const version of ["1", "2"] as const)
    for (const kind of ["Delivery", "Bounce", "Complaint"]) {
      const ask = await notified(event(mail(), kind), {}, version);
      await compare.same(`a ${kind} signed with version ${version}`, 200, ask);
      await compare.same(`the same ${kind} again`, 200, ask);
      await compare.same(`the same ${kind} at the other host`, 200, ask, { door: "back" });
    }
  const said: readonly (readonly [name: string, message: unknown, more?: Fields])[] = [
    ["a subject", event(mail()), { Subject: "Amazon SES Email Event Notification" }],
    ["a subject that is null", event(mail()), { Subject: null }],
    [
      "words of many languages",
      event(`${mail()} \u00e9 \u732b \ud83d\ude00 \u2028`, "Bounce", { destination: ["\u00fc@parity.test"] }),
    ],
    ["spaces around the id", event(` \u00a0${mail()}\n`)],
    ["no recipients", event(mail(), "Bounce", { destination: undefined })],
    ["recipients that are a text", event(mail(), "Bounce", { destination: "buyer@parity.test" })],
    ["recipients of all kinds", event(mail(), "Bounce", { destination: ["a\u0000b", 1, null, {}, ["c"], ""] })],
    ["no time", event(mail(), "Bounce", { timestamp: undefined })],
    ["a time that is null", event(mail(), "Bounce", { timestamp: null })],
    ["a time in another zone", event(mail(), "Bounce", { timestamp: "2026-12-30 11:00:00.1234567+05:30" })],
    ["a time in words", event(mail(), "Bounce", { timestamp: "epoch" })],
    ["a time in a list", event(mail(), "Bounce", { timestamp: ["2026-12-30T11:00:00Z"] })],
    ["a time that is none", event(mail(), "Bounce", { timestamp: "soon" })],
    ["a time that is a number", event(mail(), "Bounce", { timestamp: 1e21 })],
    ["a time that is an object", event(mail(), "Bounce", { timestamp: { toString: 1 } })],
    ["a time of its own", { ...event(mail()), bounce: { timestamp: "2026-12-30T11:00:05.5Z" } }],
    ["a time of its own that is none", { ...event(mail()), bounce: { timestamp: "soon" } }],
    ["a time of its own that is a number", { ...event(mail()), bounce: { timestamp: 5 } }],
    ["the time of another kind", { ...event(mail(), "Delivery"), bounce: { timestamp: "2026-12-30T11:00:05Z" } }],
    [
      "a time of its own alone",
      { ...event(mail(), "Complaint", { timestamp: null }), complaint: { timestamp: "2026-12-30T11:00:05Z" } },
    ],
    ["details that are a text", { ...event(mail()), bounce: "2026-12-30T11:00:05Z" }],
    ["another certificate's address", event(mail()), { SigningCertURL: `${region}/${files.renewed}` }],
    ["the address in China", event(mail()), { SigningCertURL: `https://sns.cn-north-1.amazonaws.com.cn/${files.own}` }],
    ["an event we do not keep", event(mail(), "Open")],
    ["another case", event(mail(), "bounce")],
    ["a kind that is a list", event(mail(), ["Bounce"])],
    ["no id", event(undefined)],
    ["an empty id", event("  ")],
    ["an id that is a number", event(5)],
    ["no mail", { eventType: "Bounce" }],
    ["a mail that is null", { eventType: "Bounce", mail: null }],
    ["a list", "[]"],
  ];
  for (const [name, message, more] of said)
    await compare.same(`an event with ${name}`, 200, await notified(message, more));
  for (const [name, message] of [
    ["null", "null"],
    ["a number", "1"],
    ["a text", '"Bounce"'],
    ["words", "Successfully validated SNS topic for Amazon SES event publishing."],
    ["half of it", '{"eventType":'],
  ] as const)
    await compare.same(`an event with ${name}`, 400, await notified(message));
  await compare.same("an event with an id PostgreSQL cannot keep", 500, await notified(event("a\u0000b")));
}

export async function strangers({ compare }: Bench) {
  const good = event("mail-stranger");
  const cases: readonly (readonly [name: string, more: Fields, after?: Fields])[] = [
    ["another key", { SigningCertURL: `${region}/${files.other}` }],
    ["another message", {}, { Message: JSON.stringify(event("mail-forged")) }],
    ["another id", {}, { MessageId: "b" }],
    ["another topic", {}, { TopicArn: "arn:aws:sns:us-east-1:1:other" }],
    ["another time", {}, { Timestamp: "2026-12-30T11:00:02.000Z" }],
    ["a subject nobody signed", {}, { Subject: "a" }],
    ["another type", {}, { Type: "SubscriptionConfirmation" }],
    ["another version", {}, { SignatureVersion: "1" }],
    ["a version nobody knows", {}, { SignatureVersion: "3" }],
    ["a version that is a number", {}, { SignatureVersion: 2 }],
    ["a signature of something else", {}, { Signature: Buffer.from("signature").toString("base64") }],
    ["a signature that is no base64", {}, { Signature: "*" }],
    ["no signature", {}, { Signature: undefined }],
    ["no type", {}, { Type: undefined }],
    ["no message", {}, { Message: undefined }],
    ["an empty message", {}, { Message: "" }],
    ["an empty subject", { Subject: "" }],
    ["no id", {}, { MessageId: undefined }],
    ["no topic", {}, { TopicArn: null }],
    ["no certificate", {}, { SigningCertURL: undefined }],
    ["an empty certificate", {}, { SigningCertURL: "" }],
    ...[
      `http://sns.us-east-1.amazonaws.com/${files.own}`,
      `${region}/${files.own}.txt`,
      `${region}/?a=${files.own}`,
      `${region}.parity.test/${files.own}`,
      `${region}@parity.test/${files.own}`,
      `https://parity.test/${files.own}?sns.us-east-1.amazonaws.com`,
      `https://s3.us-east-1.amazonaws.com/${files.own}`,
      `https://sns.amazonaws.com/${files.own}`,
      `https://SNS.us-east-1.amazonaws.com/${files.own}`,
      `https://sns.us-east.amazonaws.com/${files.own}`,
      `${region}:443/${files.own}`,
      `${region}:8443/${files.own}`,
      `https://a@sns.us-east-1.amazonaws.com/${files.own}`,
      `${region}/${files.own}?a=b`,
      `${region}/${files.own}#a`,
      `${region}/a/${files.own}`,
      `${region}/own.pem`,
    ].map((address) => [`a certificate at ${address}`, { SigningCertURL: address }] as const),
  ];
  for (const [name, more, after] of cases) await compare.same(name, 400, await notified(good, more, "2", after));
  await compare.same("an address that is none", 400, await notified(good, { SigningCertURL: files.own }));
  for (const [name, body] of [
    ["nothing", ""],
    ["half of it", '{"Type":'],
    ["null", "null"],
  ] as const)
    await compare.same(name, 400, { path: email, body });
  for (const [name, body] of [
    ["a list", "[]"],
    ["an event without its envelope", good],
  ] as const)
    await compare.same(name, 400, { path: email, body });
  // A certificate is alone in its file.
  const beside = await notified(good, { SigningCertURL: `${region}/${files.beside}` });
  await compare.alone("a certificate with words beside it", "native", beside, "front", 500);
}

const asking = (token: string, more: Fields = {}, after: Fields = {}) =>
  notified(
    "You have chosen to subscribe to the topic.",
    {
      Type: "SubscriptionConfirmation",
      Token: token,
      SubscribeURL: `${region}/?Action=ConfirmSubscription&TopicArn=a&Token=${token}`,
      ...more,
    },
    "2",
    after,
  );

export async function subscriptions({ compare }: Bench) {
  const { asked } = await startSns();
  const confirmed = (token: string) => asked.get(`confirm ${token}`) ?? 0;
  await compare.same("a subscription", 200, await asking("first"));
  compare.note(
    "a subscription",
    confirmed("first") === 2 ? null : `was confirmed ${confirmed("first")} times by two hosts`,
  );
  for (const [name, more, after] of [
    ["a token nobody signed", {}, { Token: "other" }],
    ["no token", {}, { Token: undefined }],
    ["no address", { SubscribeURL: undefined }, {}],
    ["another host", { SubscribeURL: "https://parity.test/?Action=ConfirmSubscription&Token=forged" }, {}],
    ["another action", { SubscribeURL: `${region}/?Action=DeleteTopic&Token=forged` }, {}],
    ["two actions", { SubscribeURL: `${region}/?Action=DeleteTopic&Action=ConfirmSubscription&Token=forged` }, {}],
    [
      "an action twice",
      { SubscribeURL: `${region}/?Action=ConfirmSubscription&Action=ConfirmSubscription&Token=forged` },
      {},
    ],
    ["a fragment", { SubscribeURL: `${region}/?Action=ConfirmSubscription&Token=forged#a` }, {}],
    ["a path", { SubscribeURL: `${region}/a?Action=ConfirmSubscription&Token=forged` }, {}],
    ["no action", { SubscribeURL: `${region}/?Token=forged` }, {}],
    ["plaintext", { SubscribeURL: "http://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&Token=forged" }, {}],
  ] as const)
    await compare.same(`a subscription with ${name}`, 400, await asking("forged", more, after));
  compare.note("a subscription that is not", confirmed("forged") === 0 ? null : "was confirmed");
  await compare.same("a subscription SNS refuses", 500, await asking("refused"));
  // It says that it ended, in words that are no event.
  const ended = { Type: "UnsubscribeConfirmation" };
  await compare.same("the end of one", 400, await asking("first", ended));
  compare.note("the end of one", confirmed("first") === 2 ? null : "was taken for its beginning");
}

/** Once a topic is set, only it is heard, and nobody is asked for anything on another's word. */
export async function topics({ compare, hosts, restart }: Bench) {
  const { asked } = await startSns();
  const before = process.env[topicSetting];
  const other = "arn:aws:sns:us-east-1:000000000000:other";
  try {
    process.env[topicSetting] = topic;
    await restart({ [topicSetting]: topic });
    await compare.same("the topic that is set", 200, await notified(event("mail-topic")));
    await compare.same("a subscription to it", 200, await asking("topic"));
    const certificates = () => asked.get(`/${files.renewed}`) ?? 0;
    const had = certificates();
    const from = { SigningCertURL: `${region}/${files.renewed}` };
    for (const [name, TopicArn] of [
      ["another topic", other],
      ["the topic in another case", topic.toUpperCase()],
      ["a topic that begins like it", `${topic}s`],
      ["a topic that is no address", "parity"],
      ["an empty topic", ""],
      ["no topic", undefined],
      ["topics in a list", [topic]],
    ] as const) {
      const told = await notified(event("mail-of-another"), { ...from, TopicArn });
      await compare.same(name, 400, told);
      await compare.same(`a subscription to ${name}`, 400, await asking("of-another", { ...from, TopicArn }));
    }
    compare.note("another topic", certificates() === had ? null : "had its certificate asked for");
    compare.note("another topic", asked.has("confirm of-another") ? "was confirmed" : null);
    const refusals = hosts.logs().split("was refused").length - 1;
    compare.note("other topics", refusals === 1 ? null : `are told to the log ${refusals} times`);
  } finally {
    if (before === undefined) delete process.env[topicSetting];
    else process.env[topicSetting] = before;
    await restart();
  }
}

/** What fails on our side or at SNS is to be told again. */
export async function ours(bench: Bench) {
  const { compare, databases } = bench;
  const own = (name: string, ask: Ask) => compare.same(name, 500, ask);
  for (const file of ["broken", "busy", "missing", "words"] as const)
    await own(file, await notified(event("mail-ours"), { SigningCertURL: `${region}/${files[file]}` }));
  await own("a confirmation that fails", await asking("broken"));

  const renamed = async (from: string, to: string) => {
    for (const side of sides) await databases.on(side, "notifications").query(`ALTER TABLE ${from} RENAME TO ${to}`);
  };
  const ask = await notified(event("mail-later"));
  await renamed(emailTables, "away");
  await own("a database that fails", ask);
  await renamed("away", emailTables);
  await compare.same("the event, told again", 200, ask);
}

const origin = `http://${publicHost}`;

function sent(form: Readonly<Record<string, string>>, query = "", headers: Readonly<Record<string, string>> = {}): Ask {
  return {
    path: `${messaging}${query}`,
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-twilio-signature": signedByTwilio(`${origin}${messaging}${query}`, form),
      ...headers,
    },
    body: new URLSearchParams(form).toString(),
  };
}

export async function messages({ compare }: Bench) {
  let n = 0;
  const sid = () => `SM${++n}`;
  const forms: readonly (readonly [name: string, form: Readonly<Record<string, string>>])[] = [
    ["queued", { MessageSid: sid(), MessageStatus: "queued" }],
    ["delivered", { MessageSid: sid(), MessageStatus: " delivered ", To: "+15550001", From: "+15550002" }],
    ["failed", { MessageSid: sid(), MessageStatus: "failed", ErrorCode: "30003", ErrorMessage: "Unreachable" }],
    ["with the old names", { SmsSid: sid(), SmsStatus: "sent" }],
    ["with old and new names", { SmsSid: "old", SmsStatus: "sent", MessageSid: sid(), MessageStatus: "read" }],
    ["with an empty new name", { SmsSid: "old", MessageSid: "" }],
    ["with an empty status", { MessageSid: sid(), MessageStatus: "", SmsStatus: "sent" }],
    ["received", { MessageSid: sid(), Body: " Hello \u00e9 \u732b \ud83d\ude00\n", From: "+15550001", NumMedia: "0" }],
    ["received without words", { MessageSid: sid(), Body: " " }],
    ["with a time", { MessageSid: sid(), MessageStatus: "sent", Timestamp: "2026-12-30T10:00:00Z" }],
    ["without an id", { MessageStatus: "sent" }],
    ["of nothing", {}],
    [
      "with names of all kinds",
      { MessageSid: sid(), "\uff5e": "1", "\ud83d\ude00": "2", a: "3", B: "4", "a b": "&=+%" },
    ],
  ];
  for (const [name, form] of forms) {
    await compare.same(`a message ${name}`, 200, sent(form));
    await compare.same(`a message ${name}, again`, 200, sent(form, "?deliveryId=another"));
  }
  const form = { MessageSid: sid(), MessageStatus: "sent" };
  const ask = sent(form);
  const other = (more: Partial<Ask>) => ({ ...ask, ...more });
  const encoded = String(ask.body);
  await compare.same("a name twice", 200, other({ body: `MessageStatus=queued&${encoded}` }));
  await compare.same("a question mark first", 200, other({ body: `?${encoded}` }));
  await compare.same("a mark of the byte order", 200, other({ body: `\ufeff${encoded}` }));
  for (const [name, wrong] of [
    ["another body", other({ body: `${encoded}&a=b` })],
    ["another order of a name twice", other({ body: `${encoded}&MessageStatus=queued` })],
    ["another address", other({ path: `${messaging}?a=b` })],
    ["another signature", { ...ask, headers: { "x-twilio-signature": signedByTwilio("a", form) } }],
    ["a signature of another length", { ...ask, headers: { "x-twilio-signature": "a" } }],
    ["an empty signature", { ...ask, headers: { "x-twilio-signature": " " } }],
    ["no signature", { path: messaging, body: encoded }],
  ] as const)
    await compare.same(`a message with ${name}`, 400, wrong);
  for (const [name, own] of [
    ["a time that is none", { ...form, MessageStatus: "undelivered", Timestamp: "soon" }],
    ["an id PostgreSQL cannot keep", { MessageSid: "a\u0000b" }],
  ] as const)
    await compare.same(`a message with ${name}`, 500, sent(own));
}

export async function addresses({ compare, restart }: Bench) {
  let n = 0;
  const form = () => ({ MessageSid: `AD${++n}`, MessageStatus: "sent" });
  const signed = (address: string, query: string, headers: Readonly<Record<string, string>> = {}) => {
    const own = form();
    return { ...sent(own, query), headers: { ...headers, "x-twilio-signature": signedByTwilio(address, own) } };
  };
  for (const query of ["?deliveryId=dlv_1", "?deliveryId=a+b%20c&deliveryId=d", "?a=%27b&deliveryId=%20", "?=x&&y"])
    await compare.same(query, 200, signed(`${origin}${messaging}${query}`, query));
  // `new URL()` writes these another way than they were sent.
  for (const [query, written] of [
    ["?", ""],
    ["?deliveryId='a'|{c}", "?deliveryId=%27a%27|{c}"],
  ] as const)
    await compare.same(`${query} is ${written}`, 200, signed(`${origin}${messaging}${written}`, query));

  const before = process.env[forwarding];
  const behind = { "x-forwarded-proto": "https", "x-forwarded-host": "Shop.Example, inner.test" };
  try {
    for (const setting of ["false", "true"]) {
      process.env[forwarding] = setting;
      await restart({ [forwarding]: setting });
      const isTrusted = setting === "true";
      for (const [address, isRight] of [
        [origin, !isTrusted],
        ["https://shop.example", isTrusted],
        ["https://Shop.Example", false],
        ["http://shop.example", false],
      ] as const)
        await compare.same(
          `${address} behind a proxy, trusted: ${setting}`,
          isRight ? 200 : 400,
          signed(`${address}${messaging}`, "", behind),
        );
    }
  } finally {
    if (before === undefined) delete process.env[forwarding];
    else process.env[forwarding] = before;
    await restart();
  }
}

const statuses = (answers: readonly Answer[]) =>
  answers.map(({ text }) => (JSON.parse(text) as { status: string }).status);

export async function repeated(bench: Bench) {
  const { compare } = bench;
  for (const [name, ask] of [
    ["an email's event", await notified(event("mail-repeated"))],
    ["a message's event", sent({ MessageSid: "SMrepeated", MessageStatus: "sent" })],
  ] as const) {
    const told = statuses(
      await atOnce(
        bench,
        name,
        [200],
        Array.from({ length: 12 }, () => ask),
      ),
    );
    const recorded = told.filter((status) => status === "recorded").length;
    compare.note(name, recorded === 1 ? null : `was recorded ${recorded} times`);
    // The other side is told as often as the rows are to be the same.
    await compare.alone(name, "typescript", ask, "front", 200);
  }
}

export async function struck(bench: Bench) {
  const { compare, databases } = bench;
  const writing = (table: string): Caught => ({ table, on: `BEFORE INSERT ON ${table}`, when: "true" });
  const committing = (table: string): Caught => ({
    table,
    on: `AFTER INSERT ON ${table} DEFERRABLE INITIALLY DEFERRED`,
    when: "true",
    kind: "CONSTRAINT",
  });
  for (const [index, [table, ask]] of (
    [
      [emailTables, async (n: number) => notified(event(`mail-struck-${n}`))],
      [messageTables, async (n: number) => sent({ MessageSid: `SMstruck${n}`, MessageStatus: "sent" })],
    ] as const
  ).entries())
    for (const [n, isStored] of [false, true].entries()) {
      const told = await ask(n);
      const name = `${isStored ? "after" : "before"} the write to ${table}`;
      await strike(bench, name, told, isStored ? committing(table) : writing(table), isStored, "notifications");
      const again = await compare.alone(`${name}, again`, "native", told, "front", 200);
      const status = isStored ? "duplicate" : "recorded";
      compare.note(name, statuses([again])[0] === status ? null : `is told as ${again.text}`);
      await compare.alone(`${name}, TypeScript`, "typescript", told, "front", 200);
      const { rows } = await databases
        .on("native", "notifications")
        .query(`SELECT FROM ${table} WHERE provider_object_reference = $1`, [
          index === 0 ? `mail-struck-${n}` : `SMstruck${n}`,
        ]);
      compare.note(name, rows.length === 1 ? null : `left ${rows.length} rows`);
    }
}

export async function silent({ compare, restart }: Bench) {
  const ask = sent({ MessageSid: "SMsilent", MessageStatus: "sent" });
  for (const provider of ["", "noop"]) {
    await restart({ MOBILE_MESSAGING_PROVIDER: provider });
    for (const told of [ask, { path: messaging, body: "a" }]) {
      const { text } = await compare.alone(`without Twilio: ${provider}`, "native", told, "front", 200);
      compare.note("without Twilio", text === '{"status":"ignored"}' ? null : `it answers ${text}`);
    }
  }
  await restart();
}

export async function relayed({ compare }: Bench) {
  const relay = { relayed: true };
  for (const path of [email, messaging]) {
    for (const method of ["GET", "PUT", "DELETE"])
      await compare.same(`${method} ${path}`, 404, { method, path }, relay);
    await compare.same(`${path}/`, 404, { path: `${path}/`, body: {} }, relay);
  }
  await compare.alone("a body that is too large", "native", { path: email, body: "a".repeat(1_100_000) }, "front", 413);
}

export async function stored({ compare, databases }: Bench) {
  for (const table of [emailTables, messageTables]) {
    const rows = await compare.rows(
      table,
      (side) => databases.on(side, "notifications"),
      `SELECT to_jsonb(told)::text AS row FROM ${table} AS told
        ORDER BY provider_object_reference COLLATE "C", event_kind${table === messageTables ? ", status" : ""}`,
    );
    compare.note(table, rows > 10 ? null : `has only ${rows} rows`);
  }
}

export async function logs({ compare, fixture, hosts }: Bench) {
  const said = hosts.logs() + hosts.exported();
  for (const [name, text] of [
    ["the token of Twilio", twilioToken],
    ["an address", "@parity.test"],
    ["a phone number", "+1555000"],
    ["a certificate's address", files.own],
    ["an id", "mail-ours"],
    ...fixture.secrets.map((secret) => ["a caller's token", secret] as const),
  ] as const)
    compare.note("the logs", said.includes(text) ? `hold ${name}` : null);
}

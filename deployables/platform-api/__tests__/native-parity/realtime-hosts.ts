import type { Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import { sides } from "./databases";
import { must, nobodyIsLeft } from "./job-streams";
import {
  accountPath,
  attention,
  follow,
  line,
  news,
  onBoth,
  pause,
  publicPath,
  tell,
  upsert,
} from "./realtime-patches";
import { taken, until, watch } from "./streams";

/** A stream outlives a database that does not answer, and goes on where it was. */
export async function unanswered(bench: Bench) {
  const { compare, at, native } = bench;
  const topic = "listing:unanswered";
  const ask = at(publicPath(topic), "nobody");
  await tell(bench, "discovery", [topic], [upsert(1)]);
  for (const table of ["realtime_projection_topic_heads", "realtime_projection_outbox"])
    await follow(bench, `without ${table}`, ask, 3, async () => {
      await tell(bench, "discovery", [topic], [upsert(2)]);
      await pause(1_500);
      await onBoth(bench, "discovery", `ALTER TABLE ${table} RENAME TO put_away`);
      await pause(3_000);
      if (table === "realtime_projection_outbox") await compare.same("a page that begins then", 500, ask);
      await onBoth(bench, "discovery", `ALTER TABLE put_away RENAME TO ${table}`);
      await tell(bench, "discovery", [topic], [upsert(3)]);
    });
  const said = native().log().split("Realtime patches could not be read").length - 1;
  must(bench, "how often it says so", said > 0 && said < 4, `${said} times`);
  await nobodyIsLeft(bench);
}

/** Streams are counted together on every host, by account or by address. */
export async function counted(bench: Bench) {
  const { compare, at, databases, ports } = bench;
  const path = publicPath("public:market");
  const by = (headers: Readonly<Record<string, string>>, caller: CallerName = "nobody") =>
    at(path, caller, { headers });
  const near = "203.0.113.7";
  for (const [name, key, ask] of [
    ["an account's", `account:${accounts.owner}`, by({ "x-forwarded-for": near }, "owner")],
    ["an address's", `anonymous:${near}`, by({ "x-forwarded-for": `198.51.100.1, ${near}, 10.0.0.3` })],
    ["a proxy's", "anonymous:203.0.113.8", by({ "x-real-ip": "203.0.113.8" })],
    ["nobody's", "anonymous:unknown", by({})],
  ] as const) {
    const { typescript, native } = ports();
    const doors = [typescript.front, native.front, native.back];
    const open = await Promise.all([0, 1, 2, 3, 4, 5].map((n) => watch(doors[n % 3]!, ask)));
    const statuses = open.map(({ status }) => status).join();
    must(bench, `${name} six streams`, statuses === "200,200,200,200,200,200", statuses);
    const places = await taken(bench, key);
    must(bench, `${name} places`, places === 6, `${places} of ${key}`);
    await compare.same(`${name} seventh stream`, 429, ask);
    await follow(bench, `a stream beside ${name}`, by({ "x-forwarded-for": "203.0.113.99" }), 1);
    open.forEach(({ leave }) => leave());
    await nobodyIsLeft(bench);
  }
  const control = databases.control();
  await control.query("ALTER TABLE platform_realtime_stream_leases RENAME TO put_away");
  await compare.same("streams nobody can count", 503, by({}));
  await control.query("ALTER TABLE put_away RENAME TO platform_realtime_stream_leases");
}

/** A page whose host is replaced connects again and has missed nothing. */
export async function released(bench: Bench) {
  const topic = "listing:release";
  const ask = bench.at(publicPath(topic), "nobody");
  const first = await watch(bench.ports().native.front, ask);
  must(bench, "before the release", await until(() => news(first).length === 1));
  await tell(bench, "discovery", [topic], [upsert(1)]);
  must(bench, "what came before it", await until(() => news(first).length === 2));
  await bench.restart();
  const over = await first.over;
  must(bench, "the end at the release", over === "ended", over);
  await tell(bench, "discovery", [topic], [upsert(2)]);
  const last = { "last-event-id": line(news(first).at(-1)!, "id") };
  const second = await watch(bench.ports().native.front, { ...ask, headers: { ...ask.headers, ...last } });
  must(bench, "what came meanwhile", await until(() => news(second).length === 2), `${news(second).length} events`);
  const text = second.text();
  must(bench, "nothing twice", text.includes('"lst_2"') && !text.includes('"lst_1"'));
  second.leave();
  await nobodyIsLeft(bench);
}

/** Who may no longer see an account's page is told no more within a minute. What is public goes on. */
export async function signedOut(bench: Bench) {
  const { at, compare, databases, ports } = bench;
  const auth = databases.on("native", "auth");
  const role = (name: string) =>
    auth.query("UPDATE auth_identity_user_memberships SET role_key = $2 WHERE user_id = $1", [id("usr", 7), name]);
  const open = async (path: string, caller: CallerName) => {
    const stream = await watch(ports().native.front, at(path, caller));
    must(bench, `the stream of ${caller}`, stream.status === 200, `is ${stream.status}`);
    return stream;
  };
  const listings = accountPath("listings");
  const refused = await open(listings, "manager");
  const stays = await open(publicPath("public:market"), "manager");
  const owner = await open(listings, "owner");
  await role("checkout-only");
  await compare.alone("a manager who may no longer", "native", at(listings, "manager"), "front", 403);
  const began = Date.now();
  const over = await refused.over;
  const took = Date.now() - began;
  must(bench, "its end", over === "ended" && took < 63_000, `${over} after ${took} ms`);
  await pause(5_000);
  await tell(bench, "discovery", ["public:market"], [upsert(7)]);
  await tell(bench, "marketplace", [`account:${accounts.owner}:listings`], [upsert(8)]);
  must(bench, "the public one goes on", await until(() => stays.text().includes('"lst_7"')));
  must(bench, "the owner's goes on", await until(() => owner.text().includes('"lst_8"')));
  await role("manager");
  stays.leave();
  owner.leave();
  await nobodyIsLeft(bench);
}

/** What whoever runs the platform is told of the streams of a host. */
export async function toldOf(bench: Bench) {
  const { compare } = bench;
  const ask = { path: "/internal/realtime/status" };
  const open = await watch(bench.ports().native.front, bench.at(publicPath("public:market"), "nobody"));
  type Status = Readonly<{ activeConnectionCount: number; stores: readonly Readonly<{ contextName: string }>[] }>;
  const answers = await compare.ask(ask);
  const [typescript, native] = sides.map((side) => {
    const { activeConnectionCount, stores } = answers[side].json<Status>();
    const named = [...stores].sort((a, b) => a.contextName.localeCompare(b.contextName));
    return { activeConnectionCount, stores: named };
  });
  compare.note(
    "the stores",
    compare.twins.difference(JSON.stringify(typescript!.stores), JSON.stringify(native!.stores)),
  );
  must(bench, "how many stores", native!.stores.length === 5, `${native!.stores.length}`);
  must(bench, "an open stream", native!.activeConnectionCount === 1, `${native!.activeConnectionCount}`);
  open.leave();
  await nobodyIsLeft(bench);
  const isOver = async () => {
    const { text } = await compare.alone("no stream", "native", ask, "front", 200);
    return (JSON.parse(text) as Status).activeConnectionCount === 0;
  };
  must(bench, "a stream that is over", await until(isOver));
}

/** What this host cannot tell whole, it leaves to the TypeScript API whole. */
export async function relayed(bench: Bench) {
  const topic = "item:relayed";
  const open = async (name: string, isOwn: boolean, path: string, by: CallerName = "nobody") => {
    const stream = await watch(bench.ports().native.front, bench.at(path, by));
    must(bench, `${name}: open`, stream.status === 200 && (await until(() => news(stream).length === 1)));
    // An answer that was only relayed has no header of this host's.
    const has = "content-security-policy" in stream.headers;
    must(bench, name, has === isOwn, has ? "is answered here" : "is relayed");
    return stream;
  };
  await bench.restart({ PLATFORM_API_NATIVE_CONTEXTS: "realtime,discovery" });
  const one = await open("a topic of a context it has", true, publicPath("listing:relayed"));
  const both = await open("one of these it does not have", false, publicPath(topic, "listing:relayed"));
  const catalog = await open("another of those", false, publicPath("catalog:admin:fields"), "platform admin");
  const staff = await open("what every host reads", true, publicPath(attention), "platform admin");
  await tell(bench, "discovery", ["listing:relayed"], [upsert(1)]);
  await tell(bench, "pricing", [topic], [upsert(2)]);
  const isWhole = () => both.text().includes('"lst_1"') && both.text().includes('"lst_2"');
  must(bench, "a relayed stream", await until(isWhole));
  must(bench, "a stream beside it", await until(() => one.text().includes('"lst_1"')));
  [one, both, catalog, staff].forEach(({ leave }) => leave());
  await nobodyIsLeft(bench);
  // Without the platform's own database the host does not start where a context needs it, as Marketplace does.
  for (const [setting, value] of [
    ["REALTIME_CURSOR_SIGNING_SECRET", "parity-secret"],
    ["PLATFORM_CONTROL_DATABASE_URL", ""],
  ] as const) {
    // Marketplace's routes need that database, so the host answers for one context only.
    await bench.restart({ PLATFORM_API_NATIVE_CONTEXTS: "realtime,discovery", [setting]: value });
    const stream = await open(`with ${setting}`, false, publicPath("listing:relayed"));
    stream.leave();
    await nobodyIsLeft(bench);
  }
  await bench.restart();
}

/** What the TypeScript API counts of its streams is counted here too, without whose they were. */
export async function signals(bench: Bench) {
  const { hosts } = bench;
  const names = [
    "connections_total",
    "active_connections",
    "stream_duration_ms",
    "authorization_rejected_total",
    "batch_messages",
    "messages_total",
    "payload_bytes",
    "sync_required_total",
    "topic_lag",
  ].map((name) => `chase_sets_realtime_${name}`);
  await until(() => names.every((name) => hosts.exported().includes(name)));
  for (const name of names) must(bench, name, hosts.exported().includes(name));
  for (const type of ["authorization.rejected", "connection.opened", "connection.closed", "sync.required"])
    must(bench, type, hosts.logs().includes(`realtime.${type}`));
}

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createEasyPostPostageLabelProvider, createEasyPostPostageWebhookGateway } from "@chase-sets/easypost-postage";

/** What the hosts sign in to the stand-in with. No log holds it. */
export const carrierKey = "parity-carrier-account";
/** What its reports are signed with. No log holds it either. */
export const reportSecret = "parity-carrier-reports";

/**
 * What the carrier is asked to do: name its rates for a parcel, sell a label at one of them, say how one stands, take
 * it back, or say whether mail can be delivered to an address.
 */
export type Act = "rate" | "buy" | "look" | "refund" | "address";
/** The mode of the account it is asked with, and what it says of all it sells. */
export type Mode = "test" | "production";
type Reply = Readonly<{
  status?: number;
  body?: unknown;
  /** Changes what it says when nothing goes wrong. */
  more?: Readonly<Record<string, unknown>>;
  hangsUp?: true;
  /** What it waits for before it answers. */
  first?: () => Promise<void>;
}>;
/** A reply may depend on the parcel. */
export type Script = Readonly<Partial<Record<Act, Reply | ((sent: Parcel) => Reply | undefined)>>>;
export type Asked = Readonly<{ act: string; about: string; body: unknown }>;
/** A file that it keeps, as it sends it. */
export type Kept = Readonly<{
  bytes: Buffer;
  status?: number;
  /** Does not say how long it is. */
  isOpen?: true;
  hangsUp?: true;
}>;
/** Where EasyPost keeps its files, which the stand-in does too. */
export const keptAt = (name: string) => `https://easypost-files.s3.us-west-2.amazonaws.com/files/${name}`;
export type Carrier = Awaited<ReturnType<typeof startCarrier>>;

type Address = Readonly<{ name?: string; street1?: string }>;
type Parcel = Readonly<{
  shipment?: Readonly<{ reference?: string; to_address?: Address; from_address?: Address }>;
  insurance?: string;
  rate?: Readonly<{ id?: string }>;
  address?: Readonly<Record<string, unknown>>;
}>;

/** What it knows to do, by the method and what its address names. */
const acts: ReadonlyMap<string, Act> = new Map([
  ["POST all", "rate"],
  ["GET one", "look"],
  ["POST buy", "buy"],
  ["POST refund", "refund"],
  ["POST address", "address"],
]);
const service = (name: string, rate: string) => ({
  id: `rate_${name}`,
  carrier: "USPS",
  service: name,
  rate,
  currency: "USD",
});
const services = [
  { ...service("GroundAdvantage", "0.01"), id: "rate_other", carrier: "UPS" },
  service("GroundAdvantage", "4.63"),
  service("First", "1.01"),
  service("Priority", "9.10"),
];

/** The number that a name ends with. */
const numberOf = (address?: Address) => /\d+$/u.exec(address?.name ?? "")?.[0];

/**
 * Stands in for EasyPost on this machine. It sells whatever it is asked for unless its script says otherwise, and
 * calls a parcel by the number its recipient's name ends with, or its sender's, so both sides get the same names. Like EasyPost it
 * sells a shipment once, and tells what it sold, and how its refund stands, when it is asked for the shipment.
 */
export async function startCarrier(mode: Mode, isLive = false) {
  const asked: Asked[] = [];
  const strangers: string[] = [];
  const times = new Map<string, number>();
  /** What each shipment was called by whoever made it, and what was sold for it. */
  const references = new Map<string, string>();
  const sales = new Map<string, Readonly<Record<string, unknown>>>();
  const paid = new Set<string>();
  /** How the refund stands that each shipment was asked for. */
  const refunds = new Map<string, unknown>();
  const twice: string[] = [];
  let files: Readonly<Record<string, Kept>> = {};
  let script: Script = {};
  const usual = (act: Act, about: string, sent: Parcel | null) => {
    if (act === "address")
      return { ...sent?.address, mode, verifications: { delivery: { success: true, errors: [] } } };
    if (act === "rate") return { id: about, mode, rates: services };
    if (act === "look") {
      const refund_status = refunds.get(about) ?? null;
      return { id: about, mode, rates: services, ...sales.get(about), refund_status };
    }
    if (act === "refund") return { id: about, mode, refund_status: "submitted" };
    return {
      id: about,
      mode,
      tracking_code: about.replace("eps_", "9400"),
      postage_label: { id: about.replace("eps_", "pl_"), label_pdf_url: `https://labels.example.test/${about}.pdf` },
      selected_rate: services.find(({ id }) => id === sent?.rate?.id) ?? services[1],
      tracker: { public_url: `https://track.easypost.com/${about}` },
      insurance: sent?.insurance ?? null,
    };
  };
  const server = createServer((request, response) => {
    void (async () => {
      const file = /^\/files\/([^/]+)$/u.exec(request.url ?? "")?.[1];
      if (file !== undefined) {
        asked.push({ act: "file", about: file, body: null });
        // Its files are anybody's who has the address, so the key is no business of theirs.
        if (request.headers.authorization !== undefined) strangers.push(`${request.url}`);
        const { bytes = Buffer.alloc(0), status = bytes.length ? 200 : 404, isOpen, hangsUp } = files[file] ?? {};
        response.writeHead(status, isOpen ? {} : { "content-length": String(bytes.length) });
        if (!hangsUp) return void response.end(bytes);
        return void response.write(bytes.subarray(0, bytes.length / 2), () => response.destroy());
      }
      let text = "";
      for await (const chunk of request.setEncoding("utf8")) text += String(chunk);
      const body = text ? (JSON.parse(text) as Parcel) : null;
      const path = /^\/v2\/shipments(?:\/([^/]+)(?:\/(buy|refund))?)?$/u.exec(request.url ?? "");
      const [, id, last = id === undefined ? "all" : "one"] = path ?? [];
      const isAddress = request.url === "/v2/addresses";
      const authorization = `Basic ${Buffer.from(`${carrierKey}:`).toString("base64")}`;
      if (request.headers.authorization !== authorization) strangers.push(`${request.url}`);
      const act = ((path || isAddress) && acts.get(`${request.method} ${isAddress ? "address" : last}`)) || null;
      let about = id ?? "";
      if (act === "rate") {
        const { to_address: to, from_address: from } = body?.shipment ?? {};
        const parcel = numberOf(to) ?? numberOf(from) ?? "nobody";
        const time = (times.get(parcel) ?? 0) + 1;
        times.set(parcel, time);
        about = `eps_${parcel}_${time}`;
        if (body?.shipment?.reference) references.set(about, body.shipment.reference);
      }
      asked.push({ act: act ?? `${request.method} ${request.url}`, about, body });
      if (act === null) return void response.writeHead(404, { "content-type": "application/json" }).end("{}");
      const given = script[act];
      const reply = typeof given === "function" ? given(body ?? {}) : given;
      await reply?.first?.();
      const says = reply?.body === undefined ? { ...usual(act, about, body), ...reply?.more } : reply.body;
      if (act === "buy") {
        const reference = references.get(about) ?? about;
        if (sales.has(about) || paid.has(reference)) twice.push(about);
        // An answer that is lost was a sale all the same.
        if ((reply?.status ?? 200) < 300) {
          sales.set(about, says as Readonly<Record<string, unknown>>);
          paid.add(reference);
        }
      }
      if (act === "refund" && (reply?.status ?? 200) < 300)
        refunds.set(about, (says as Readonly<{ refund_status?: unknown }>).refund_status);
      if (reply?.hangsUp) return void response.destroy();
      response.writeHead(reply?.status ?? 200, { "content-type": "application/json" });
      response.end(typeof says === "string" ? says : JSON.stringify(says));
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v2`;
  return {
    /** What a native host is told of it. */
    settings: {
      EASYPOST_API_KEY: carrierKey,
      EASYPOST_MODE: mode,
      EASYPOST_API_BASE_URL: base,
      EASYPOST_WEBHOOK_SECRET: reportSecret,
      ...(isLive ? { CHASE_SETS_LIVE_CHANNEL_LABELS_ENABLED: "true" } : {}),
    },
    /** The TypeScript API's way to it, and what it takes from it. */
    ports: () => ({
      postageLabelProvider: createEasyPostPostageLabelProvider({
        apiKey: carrierKey,
        apiBaseUrl: base,
        mode,
        liveShipments: isLive,
        fetch: (input, init) =>
          fetch(String(input).replace(/^https:\/\/easypost-files\.s3[^/]*/u, new URL(base).origin), init),
      }),
      postageWebhookGateway: createEasyPostPostageWebhookGateway({ webhookSecret: reportSecret }),
    }),
    says: (next: Script = {}) => void (script = next),
    /** The files it keeps from now on, by their names. */
    keeps: (next: Readonly<Record<string, Kept>>) => void (files = next),
    /** What it was asked since the last look. */
    asked: () => asked.splice(0),
    /** What it was asked without its key. */
    strangers,
    /** The shipments that were to be sold when they, or others for the same label, had been. */
    twice,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createEasyPostPostageLabelProvider, createEasyPostPostageWebhookGateway } from "@chase-sets/easypost-postage";

/** What the hosts sign in to the stand-in with. No log holds it. */
export const carrierKey = "parity-carrier-account";
/** What its reports are signed with. No log holds it either. */
export const reportSecret = "parity-carrier-reports";

/** What the carrier is asked to do: name its rates for a parcel, sell a label at one of them, say how one stands, or take it back. */
export type Act = "rate" | "buy" | "look" | "refund";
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
export type Carrier = Awaited<ReturnType<typeof startCarrier>>;

type Parcel = Readonly<{
  shipment?: Readonly<{ to_address?: Readonly<{ name?: string; street1?: string }> }>;
  insurance?: string;
}>;

/** What its address names. A request without a name is for rates. */
const named = ["buy", "refund"] as const;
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

/**
 * Stands in for EasyPost on this machine. It sells whatever it is asked for unless its script says otherwise, and
 * calls a parcel by the number its recipient's name ends with, so both sides get the same names.
 */
export async function startCarrier(mode: Mode, isLive = false) {
  const asked: Asked[] = [];
  const strangers: string[] = [];
  const times = new Map<string, number>();
  let script: Script = {};
  const usual = (act: Act, about: string, sent: Parcel | null) => {
    if (act === "rate") return { id: about, mode, rates: services };
    if (act === "look") return { id: about, mode, refund_status: null };
    if (act === "refund") return { id: about, mode, refund_status: "submitted" };
    return {
      id: about,
      mode,
      tracking_code: about.replace("eps_", "9400"),
      postage_label: { id: about.replace("eps_", "pl_"), label_pdf_url: `https://labels.example.test/${about}.pdf` },
      selected_rate: services[1],
      tracker: { public_url: `https://track.easypost.com/${about}` },
      insurance: sent?.insurance ?? null,
    };
  };
  const server = createServer((request, response) => {
    void (async () => {
      let text = "";
      for await (const chunk of request.setEncoding("utf8")) text += String(chunk);
      const body = text ? (JSON.parse(text) as Parcel) : null;
      const [, id, last] = /^\/v2\/shipments(?:\/([^/]+)(?:\/(buy|refund))?)?$/u.exec(request.url ?? "") ?? [];
      const isKnown = request.method === "POST" && request.url?.startsWith("/v2/shipments") === true;
      const authorization = `Basic ${Buffer.from(`${carrierKey}:`).toString("base64")}`;
      if (request.headers.authorization !== authorization) strangers.push(`${request.url}`);
      const looks = request.method === "GET" && id !== undefined && last === undefined;
      const act = looks ? "look" : isKnown ? (named.find((one) => one === last) ?? "rate") : null;
      let about = id ?? "";
      if (act === "rate") {
        const parcel = /\d+$/u.exec(body?.shipment?.to_address?.name ?? "")?.[0] ?? "nobody";
        const time = (times.get(parcel) ?? 0) + 1;
        times.set(parcel, time);
        about = `eps_${parcel}_${time}`;
      }
      asked.push({ act: act ?? `${request.method} ${request.url}`, about, body });
      if (act === null) return void response.writeHead(404, { "content-type": "application/json" }).end("{}");
      const given = script[act];
      const reply = typeof given === "function" ? given(body ?? {}) : given;
      await reply?.first?.();
      if (reply?.hangsUp) return void response.destroy();
      const says = reply?.body === undefined ? { ...usual(act, about, body), ...reply?.more } : reply.body;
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
      }),
      postageWebhookGateway: createEasyPostPostageWebhookGateway({ webhookSecret: reportSecret }),
    }),
    says: (next: Script = {}) => void (script = next),
    /** What it was asked since the last look. */
    asked: () => asked.splice(0),
    /** What it was asked without its key. */
    strangers,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

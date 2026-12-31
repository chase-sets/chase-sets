import { execFile } from "node:child_process";
import { createHmac, createSign, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createSesEmailWebhookGateway } from "@chase-sets/ses-email";

/** What both hosts are told Twilio signs with, made for each run. */
export const twilioToken = randomBytes(16).toString("hex");

/** The setting that names the one topic emails are told of from. */
export const topicSetting = "SES_EVENT_TOPIC_ARN";
const byTopic = new Map<string, ReturnType<typeof createSesEmailWebhookGateway>>();

/** The TypeScript API's, which reads the topic for each request, so that a test can set another. */
export const emailWebhooks: ReturnType<typeof createSesEmailWebhookGateway> = {
  processEmailWebhook(input) {
    const topicArn = process.env[topicSetting] ?? "";
    const gateway = byTopic.get(topicArn) ?? createSesEmailWebhookGateway({ topicArn });
    byTopic.set(topicArn, gateway);
    return gateway.processEmailWebhook(input);
  },
};

type Envelope = Readonly<Record<string, unknown>>;
type Sns = Readonly<{
  url: string;
  /** How often each path was asked for. */
  asked: Map<string, number>;
  sign: (envelope: Envelope, version: "1" | "2") => string;
}>;

let started: Promise<Sns> | undefined;

/** Where SNS says its certificates are. Nothing there is ever asked. */
export const region = "https://sns.us-east-1.amazonaws.com";
const names = ["own", "renewed", "other", "words", "beside", "missing", "broken", "busy"] as const;
/** The file each certificate is in, named as SNS names them. */
export const files = Object.fromEntries(
  names.map((name, n) => [name, `SimpleNotificationService-${String(n).repeat(32)}.pem`]),
) as Readonly<Record<(typeof names)[number], string>>;

/**
 * Stands in for Amazon SNS, for both hosts: the TypeScript API's requests to an address of SNS end here, and the
 * native host is told to ask here. It ends with the process.
 */
export function startSns(): Promise<Sns> {
  started ??= start();
  return started;
}

async function start(): Promise<Sns> {
  const dir = await mkdtemp(join(tmpdir(), "sns-stand-in-"));
  const make = async (name: string) => {
    const [key, certificate] = [join(dir, `${name}.key`), join(dir, `${name}.pem`)];
    const args = ["-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", certificate, "-subj", `/CN=${name}`];
    await promisify(execFile)("openssl", ["req", "-x509", "-days", "1", ...args]);
    return { key: await readFile(key, "utf8"), certificate: await readFile(certificate, "utf8") };
  };
  const [own, other] = await Promise.all([make("sns.test"), make("other.test")]);
  await rm(dir, { recursive: true, force: true });
  const held: Readonly<Record<string, readonly [status: number, body: string]>> = {
    [`/${files.own}`]: [200, own.certificate],
    [`/${files.renewed}`]: [200, own.certificate],
    [`/${files.beside}`]: [200, `Some words before it.\n${own.certificate}`],
    [`/${files.other}`]: [200, other.certificate],
    [`/${files.words}`]: [200, "no certificate"],
    [`/${files.missing}`]: [404, "nothing"],
    [`/${files.broken}`]: [500, "broken"],
    [`/${files.busy}`]: [429, "later"],
  };
  const asked = new Map<string, number>();
  const server = createServer((request, response) => {
    const { pathname, searchParams } = new URL(request.url!, "http://sns.test");
    const name = pathname === "/" ? `confirm ${searchParams.get("Token")}` : pathname;
    asked.set(name, (asked.get(name) ?? 0) + 1);
    const confirms = searchParams.get("Token") === "refused" ? 403 : searchParams.get("Token") === "broken" ? 503 : 200;
    const [status, body] = held[pathname] ?? [confirms, "<ConfirmSubscriptionResponse/>"];
    response.writeHead(status).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  server.unref();
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const outside = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const wanted = new URL(input instanceof Request ? input.url : input);
    if (!wanted.hostname.startsWith("sns.")) return outside(input, init);
    return outside(`${url}${wanted.pathname}${wanted.search}`, init);
  };
  const fields = {
    Notification: ["Message", "MessageId", "Subject", "Timestamp", "TopicArn", "Type"],
    others: ["Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type"],
  };
  return {
    url,
    asked,
    sign: (envelope, version) => {
      const signer = createSign(version === "1" ? "RSA-SHA1" : "RSA-SHA256");
      for (const field of envelope.Type === "Notification" ? fields.Notification : fields.others)
        if (typeof envelope[field] === "string") signer.update(`${field}\n${envelope[field]}\n`);
      return signer.sign(own.key, "base64");
    },
  };
}

/** `X-Twilio-Signature`, as Twilio describes it. */
export function signedByTwilio(address: string, form: Readonly<Record<string, string>>) {
  const named = Object.keys(form).sort();
  const text = address + named.map((name) => name + form[name]).join("");
  return createHmac("sha1", twilioToken).update(text).digest("base64");
}

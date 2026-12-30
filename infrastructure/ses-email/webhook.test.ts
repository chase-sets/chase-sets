import { createSign, generateKeyPairSync } from "node:crypto";
import { ProviderWebhookError } from "@chase-sets/http/provider-errors";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSesEmailWebhookGateway, parseSesNotificationEvent } from ".";

const topic = "arn:aws:sns:us-east-2:123456789012:ses-transactional";
const otherTopic = "arn:aws:sns:us-east-2:210987654321:ses-transactional";
const certificateUrl = "https://sns.us-east-2.amazonaws.com/SimpleNotificationService-1.pem";
const subscribeUrl = "https://sns.us-east-2.amazonaws.com/?Action=ConfirmSubscription&Token=token_1";

function keyPair() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { privateKey, certificate: publicKey.export({ format: "pem", type: "spki" }).toString() };
}
const keys = keyPair();

function signed(fields: Readonly<Record<string, string>> = {}, privateKey = keys.privateKey) {
  const envelope: Record<string, string> = {
    Type: "Notification",
    Message: sesEvent("Bounce", { feedbackId: "feedback_1", timestamp: "2026-05-09T00:00:05.000Z" }),
    MessageId: "sns_1",
    Timestamp: "2026-05-09T00:00:06.000Z",
    TopicArn: topic,
    SignatureVersion: "2",
    SigningCertURL: certificateUrl,
    ...fields,
  };
  const names =
    envelope.Type === "Notification"
      ? ["Message", "MessageId", "Timestamp", "TopicArn", "Type"]
      : ["Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type"];
  const signer = createSign("RSA-SHA256").update(names.map((name) => `${name}\n${envelope[name]}\n`).join(""));
  return JSON.stringify({ ...envelope, Signature: signer.end().sign(privateKey, "base64") });
}

function subscription(fields: Readonly<Record<string, string>> = {}) {
  return signed({
    Type: "SubscriptionConfirmation",
    Message: "Confirm the subscription.",
    SubscribeURL: subscribeUrl,
    Token: "token_1",
    ...fields,
  });
}

function sesEvent(eventType: "Delivery" | "Bounce" | "Complaint", details?: Readonly<Record<string, unknown>>) {
  return JSON.stringify({
    eventType,
    mail: { messageId: "ses_1", timestamp: "2026-05-09T00:00:00.000Z", destination: ["buyer@example.com"] },
    ...(details ? { [eventType.toLowerCase()]: details } : {}),
  });
}

/** What the gateway made of one body: the event, or the error it ended with. */
async function outcome(gateway: ReturnType<typeof createSesEmailWebhookGateway>, rawBody: string) {
  try {
    return await gateway.processEmailWebhook({ rawBody });
  } catch (error) {
    return error;
  }
}

function expectRefused(error: unknown) {
  expect(error).toBeInstanceOf(ProviderWebhookError);
  expect((error as ProviderWebhookError).retryable).toBe(false);
}

describe("the topic an email notice comes from", () => {
  it.each([
    ["a notice", signed({ TopicArn: otherTopic })],
    ["a subscription", subscription({ TopicArn: otherTopic })],
  ])("refuses %s from a topic other than the configured one before asking AWS anything", async (_name, rawBody) => {
    const fetchCertificate = vi.fn(async () => keys.certificate);
    const confirmSubscription = vi.fn(async () => undefined);
    const onTopic = vi.fn();
    const gateway = createSesEmailWebhookGateway({ topicArn: topic, fetchCertificate, confirmSubscription, onTopic });

    expectRefused(await outcome(gateway, rawBody));

    expect(fetchCertificate).not.toHaveBeenCalled();
    expect(confirmSubscription).not.toHaveBeenCalled();
    expect(onTopic).toHaveBeenCalledWith({ outcome: "refused", topicArn: otherTopic });
  });

  it("accepts notices and confirms a subscription from the configured topic", async () => {
    const confirmSubscription = vi.fn(async () => undefined);
    const onTopic = vi.fn();
    const gateway = createSesEmailWebhookGateway({
      topicArn: topic,
      fetchCertificate: async () => keys.certificate,
      confirmSubscription,
      onTopic,
    });

    expect(await outcome(gateway, signed())).toMatchObject({ eventKind: "bounce", providerMessageId: "ses_1" });
    expect(await outcome(gateway, subscription())).toBeNull();
    expect(confirmSubscription).toHaveBeenCalledWith(subscribeUrl);
    expect(onTopic).not.toHaveBeenCalled();
  });

  it("names each topic once while none is configured, and only after its signature was checked", async () => {
    const onTopic = vi.fn();
    const gateway = createSesEmailWebhookGateway({ fetchCertificate: async () => keys.certificate, onTopic });

    expectRefused(await outcome(gateway, signed({}, keyPair().privateKey)));
    expect(onTopic).not.toHaveBeenCalled();

    expect(await outcome(gateway, signed())).toMatchObject({ eventKind: "bounce" });
    expect(await outcome(gateway, signed({ MessageId: "sns_2" }))).toMatchObject({ eventKind: "bounce" });
    expect(onTopic.mock.calls).toEqual([[{ outcome: "unconfigured", topicArn: topic }]]);
  });

  it("reports refused topics at most once an hour", async () => {
    const onTopic = vi.fn();
    let time = Date.parse("2026-05-09T00:00:00.000Z");
    const gateway = createSesEmailWebhookGateway({ topicArn: topic, onTopic, now: () => new Date(time) });

    await outcome(gateway, signed({ TopicArn: otherTopic }));
    await outcome(gateway, signed({ TopicArn: `${otherTopic}-2` }));
    expect(onTopic).toHaveBeenCalledTimes(1);

    time += 60 * 60 * 1000;
    await outcome(gateway, signed({ TopicArn: "not a topic\nat all" }));
    expect(onTopic).toHaveBeenLastCalledWith({ outcome: "refused", topicArn: null });
  });
});

describe("an email notice that cannot be used", () => {
  it.each([
    ["nothing", ""],
    ["broken JSON", '{"Type":'],
    ["null", "null"],
    ["an unsigned event", sesEvent("Bounce")],
    ["a wrong signature", signed({}, keyPair().privateKey)],
    ["an unknown signature version", signed({ SignatureVersion: "3" })],
    ["no address for the certificate", signed({ SigningCertURL: "certificate.pem" })],
    ["another host", signed({ SigningCertURL: "https://example.com/SimpleNotificationService-1.pem" })],
    [
      "a host that only starts the same",
      signed({ SigningCertURL: "https://sns.us-east-2.amazonaws.com.example/SimpleNotificationService-1.pem" }),
    ],
    ["a port", signed({ SigningCertURL: "https://sns.us-east-2.amazonaws.com:8443/SimpleNotificationService-1.pem" })],
    [
      "a user in the address",
      signed({ SigningCertURL: "https://user@sns.us-east-2.amazonaws.com/SimpleNotificationService-1.pem" }),
    ],
    [
      "a query in the address",
      signed({ SigningCertURL: "https://sns.us-east-2.amazonaws.com/SimpleNotificationService-1.pem?b=c" }),
    ],
    ["a message that is not JSON", signed({ Message: "Hello" })],
    ["a message that is null", signed({ Message: "null" })],
    ["a subscription elsewhere", subscription({ SubscribeURL: "https://example.com/?Action=ConfirmSubscription" })],
    ["a subscription without an address", subscription({ SubscribeURL: "confirm" })],
  ])("is refused for good: %s", async (_name, rawBody) => {
    const confirmSubscription = vi.fn(async () => undefined);
    const gateway = createSesEmailWebhookGateway({
      fetchCertificate: async () => keys.certificate,
      confirmSubscription,
    });

    expectRefused(await outcome(gateway, rawBody));
    expect(confirmSubscription).not.toHaveBeenCalled();
  });

  it("is left to be sent again when the certificate or the confirmation could not be reached", async () => {
    const unreachable = new Error("connect ETIMEDOUT");
    const failing = async () => {
      throw unreachable;
    };

    expect(await outcome(createSesEmailWebhookGateway({ fetchCertificate: failing }), signed())).toBe(unreachable);
    const gateway = createSesEmailWebhookGateway({
      fetchCertificate: async () => keys.certificate,
      confirmSubscription: failing,
    });
    expect(await outcome(gateway, subscription())).toBe(unreachable);
  });
});

describe("the certificate an email notice was signed with", () => {
  afterEach(() => vi.unstubAllGlobals());

  function stubFetch(answer: () => Response) {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => answer());
    vi.stubGlobal("fetch", fetch);
    return fetch;
  }

  it("is fetched once a day, with a time limit and without following redirects", async () => {
    const fetch = stubFetch(() => new Response(keys.certificate));
    let time = Date.parse("2026-05-09T00:00:00.000Z");
    const gateway = createSesEmailWebhookGateway({ now: () => new Date(time) });

    await outcome(gateway, signed());
    expect(await outcome(gateway, signed({ MessageId: "sns_2" }))).toMatchObject({ eventKind: "bounce" });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[0]).toBe(certificateUrl);
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({ redirect: "error", signal: expect.any(AbortSignal) });

    time += 24 * 60 * 60 * 1000;
    await outcome(gateway, signed({ MessageId: "sns_3" }));
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("is asked for once by notices that arrive together", async () => {
    const fetch = stubFetch(() => new Response(keys.certificate));
    const gateway = createSesEmailWebhookGateway();
    const outcomes = await Promise.all([signed(), signed(), signed()].map((notice) => outcome(gateway, notice)));
    expect(outcomes).toEqual([1, 2, 3].map(() => expect.objectContaining({ eventKind: "bounce" })));
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("is fetched from four addresses at a time, and the notices beyond them are to be sent again", async () => {
    const answers: ((certificate: string) => void)[] = [];
    const fetchCertificate = vi.fn(() => new Promise<string>((resolve) => answers.push(resolve)));
    const gateway = createSesEmailWebhookGateway({ fetchCertificate });
    const notice = (file: number) => signed({ SigningCertURL: certificateUrl.replace("-1.pem", `-${file}.pem`) });
    const waiting = [1, 2, 3, 4].map((file) => outcome(gateway, notice(file)));

    const refused = await outcome(gateway, notice(5));
    expect(refused).toBeInstanceOf(Error);
    expect(refused).not.toBeInstanceOf(ProviderWebhookError);
    expect(fetchCertificate).toHaveBeenCalledTimes(4);

    answers.forEach((answer) => answer(keys.certificate));
    await Promise.all(waiting);
    const later = outcome(gateway, notice(5));
    answers[4]!(keys.certificate);
    expect(await later).toMatchObject({ eventKind: "bounce" });
  });

  it("is not kept when it did not verify the notice", async () => {
    const answers = [keyPair().certificate, keys.certificate];
    const fetch = stubFetch(() => new Response(answers.shift()));
    const gateway = createSesEmailWebhookGateway();

    expectRefused(await outcome(gateway, signed()));
    expect(await outcome(gateway, signed())).toMatchObject({ eventKind: "bounce" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["an error answer", () => new Response("no", { status: 503 })],
    ["more than a certificate holds", () => new Response(`${keys.certificate}${" ".repeat(64 * 1024)}`)],
  ])("is asked for again later after %s", async (_name, answer) => {
    stubFetch(answer);
    const error = await outcome(createSesEmailWebhookGateway(), signed());
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ProviderWebhookError);
  });

  it("gives a subscription confirmation the same limits", async () => {
    const fetch = stubFetch(() => new Response("ok"));
    const gateway = createSesEmailWebhookGateway({ fetchCertificate: async () => keys.certificate });
    expect(await outcome(gateway, subscription())).toBeNull();
    expect(fetch).toHaveBeenCalledWith(
      subscribeUrl,
      expect.objectContaining({ redirect: "error", signal: expect.any(AbortSignal) }),
    );
  });
});

describe("when an email event happened", () => {
  it.each(["Delivery", "Bounce", "Complaint"] as const)("is the time of the %s itself", (eventType) => {
    const parsed = parseSesNotificationEvent(sesEvent(eventType, { timestamp: "2026-05-09T00:00:05.000Z" }));
    expect(parsed?.occurredAt).toBe("2026-05-09T00:00:05.000Z");
  });

  it.each([undefined, { timestamp: "soon" }, { timestamp: 5 }])(
    "is the time the email was sent when the event says %j",
    (details) => {
      expect(parseSesNotificationEvent(sesEvent("Bounce", details))?.occurredAt).toBe("2026-05-09T00:00:00.000Z");
    },
  );

  it("keeps two bounces of one email apart and one bounce sent twice together", async () => {
    const gateway = createSesEmailWebhookGateway({ fetchCertificate: async () => keys.certificate });
    const bounce = (timestamp: string) => signed({ Message: sesEvent("Bounce", { timestamp }) });
    const id = async (rawBody: string) =>
      ((await outcome(gateway, rawBody)) as { providerEventId: string }).providerEventId;

    const first = await id(bounce("2026-05-09T00:00:05.000Z"));
    expect(first).toBe("amazon-ses:ses_1:bounce:2026-05-09T00:00:05.000Z");
    expect(await id(bounce("2026-05-09T00:00:05.000Z"))).toBe(first);
    expect(await id(bounce("2026-05-09T00:00:09.000Z"))).not.toBe(first);
  });
});

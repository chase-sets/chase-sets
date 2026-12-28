import { createHmac, timingSafeEqual } from "node:crypto";
import { ProviderAdapterError, ProviderWebhookError } from "@chase-sets/http/provider-errors";
import { moneyToCents } from "@chase-sets/primitives/money";

/** The `Authorization` header of a request made with the account's secret key. */
export function stripeAuthorization(secretKey: string) {
  return `Basic ${Buffer.from(`${secretKey}:`).toString("base64")}`;
}

export function moneyToMinorUnits(amount: string) {
  return Number(moneyToCents(amount));
}

/**
 * Whether Stripe answered that a write was not made. A conflict (409) and a rate limit (429) leave that open, as does
 * every request without an answer.
 */
export function isDefinitiveStripeFailure(error: unknown) {
  return (
    error instanceof ProviderAdapterError &&
    error.providerStatus !== undefined &&
    error.providerStatus >= 400 &&
    error.providerStatus < 500 &&
    error.providerStatus !== 409 &&
    error.providerStatus !== 429
  );
}

/**
 * The event of a webhook delivery, once its signature is verified. Each adapter names the event shape it reads; only
 * the id and the type are checked here.
 */
export function readStripeWebhookEvent<Event>(
  delivery: Readonly<{ rawBody: string; signatureHeader: string | null }>,
  webhookSecrets: readonly string[],
  toleranceSeconds: number,
): Event {
  try {
    verifyStripeSignature(delivery.rawBody, delivery.signatureHeader, webhookSecrets, toleranceSeconds);
  } catch (error) {
    throw new ProviderWebhookError(
      "signature-invalid",
      error instanceof Error ? error.message : "Stripe webhook signature verification failed.",
      null,
      null,
      true,
      error,
    );
  }
  return parseStripeWebhookEnvelope(delivery.rawBody) as Event;
}

/** When the event happened: seconds since 1970 or a date, and now if it carries neither. */
export function stripeEventOccurredAt(event: Readonly<{ created?: number | string }>) {
  const created = event.created;
  const timestamp =
    typeof created === "number"
      ? created * 1000
      : typeof created === "string" && /^\d+$/.test(created.trim())
        ? Number.parseInt(created.trim(), 10) * 1000
        : typeof created === "string"
          ? Date.parse(created)
          : Date.now();

  return new Date(Number.isFinite(timestamp) ? timestamp : Date.now()).toISOString();
}

function parseStripeSignature(signatureHeader: string | null) {
  if (!signatureHeader) {
    throw new Error("Stripe-Signature header is required.");
  }

  const parts = signatureHeader.split(",");
  const timestamp = parts
    .find((part) => part.trim().startsWith("t="))
    ?.split("=")[1]
    ?.trim();
  // Stripe sends one v1 signature per active secret while a webhook secret is rotated.
  const signatures = parts
    .filter((part) => part.trim().startsWith("v1="))
    .map((part) => part.split("=")[1]?.trim())
    .filter((signature): signature is string => Boolean(signature));

  if (!timestamp || signatures.length === 0) {
    throw new Error("Stripe webhook signature is malformed.");
  }

  return { timestamp, signatures };
}

function verifyStripeSignature(
  rawBody: string,
  signatureHeader: string | null,
  webhookSecrets: readonly string[],
  toleranceSeconds: number,
) {
  const parsed = parseStripeSignature(signatureHeader);
  const timestampSeconds = Number.parseInt(parsed.timestamp, 10);
  if (!Number.isFinite(timestampSeconds)) {
    throw new Error("Stripe webhook signature timestamp is malformed.");
  }
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - timestampSeconds) > toleranceSeconds) {
    throw new Error("Stripe webhook signature timestamp is outside tolerance.");
  }

  const payload = `${parsed.timestamp}.${rawBody}`;
  let verified = false;
  for (const webhookSecret of webhookSecrets) {
    const expectedBuffer = Buffer.from(createHmac("sha256", webhookSecret).update(payload).digest("hex"), "hex");
    for (const signature of parsed.signatures) {
      const receivedBuffer = Buffer.from(signature, "hex");
      verified =
        (expectedBuffer.length === receivedBuffer.length && timingSafeEqual(expectedBuffer, receivedBuffer)) ||
        verified;
    }
  }

  if (!verified) {
    throw new Error("Stripe webhook signature verification failed.");
  }
}

function parseStripeWebhookEnvelope(rawBody: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch (error) {
    throw new ProviderWebhookError(
      "schema-mismatch",
      "Stripe webhook payload is not valid JSON.",
      null,
      null,
      false,
      error,
    );
  }

  if (
    !parsed ||
    typeof parsed !== "object" ||
    typeof (parsed as { id?: unknown }).id !== "string" ||
    typeof (parsed as { type?: unknown }).type !== "string"
  ) {
    throw new ProviderWebhookError(
      "schema-mismatch",
      "Stripe webhook envelope is missing its id or type.",
      null,
      null,
      false,
    );
  }

  return parsed;
}

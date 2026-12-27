import { EVENT_STORE_MAX_PAYLOAD_BYTES } from "@chase-sets/event-core-postgres";

const KEPT_METHODS_MAX_BYTES = 48 * 1024;

type CheckoutAffordancesPayload<Method> = Readonly<{
  accountId: string;
  savedCheckoutInstruments: readonly Method[];
  publishedAt: string;
}>;

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

/**
 * The payloads of the `payments.checkout-affordances-published` events that publish `methods`, in
 * the order to append them in one append. A list that fits in one event is one payload.
 *
 * Otherwise every payload starts with the same kept methods: the ones that are not removed, in the
 * given order, up to 48 KiB. Readers replace an account's methods with each event's list, so the kept
 * methods stay in place throughout. Each of the other methods is in exactly one payload, so a reader
 * that follows single methods sees every removal. A payload passes the event limit only when it holds
 * a single method that does so by itself, which the event store refuses.
 */
export function checkoutAffordancePayloads<Method extends Readonly<{ readiness: string }>>(
  accountId: string,
  methods: readonly Method[],
  publishedAt: string,
): readonly CheckoutAffordancesPayload<Method>[] {
  const payload = (savedCheckoutInstruments: readonly Method[]) => ({
    accountId,
    savedCheckoutInstruments,
    publishedAt,
  });
  const whole = payload(methods);
  if (jsonBytes(whole) <= EVENT_STORE_MAX_PAYLOAD_BYTES) return [whole];

  const available = EVENT_STORE_MAX_PAYLOAD_BYTES - jsonBytes(payload([]));
  // Each method is counted with the comma that separates it from the next one.
  const sized = methods.map((method) => ({ method, bytes: jsonBytes(method) + 1 }));
  // Whatever is kept leaves room for the largest of the other methods.
  const largest = sized.reduce((bytes, entry) => Math.max(bytes, entry.bytes), 0);
  const keptLimit = Math.min(KEPT_METHODS_MAX_BYTES, available - largest);

  const kept: Method[] = [];
  const others: typeof sized = [];
  let keptBytes = 0;
  for (const entry of sized) {
    if (entry.method.readiness !== "removed" && keptBytes + entry.bytes <= keptLimit) {
      kept.push(entry.method);
      keptBytes += entry.bytes;
    } else others.push(entry);
  }

  const parts: Method[][] = [];
  let partBytes = Number.POSITIVE_INFINITY;
  for (const entry of others) {
    if (partBytes + entry.bytes > available) {
      parts.push([]);
      partBytes = keptBytes;
    }
    parts.at(-1)!.push(entry.method);
    partBytes += entry.bytes;
  }
  return parts.map((part) => payload([...kept, ...part]));
}

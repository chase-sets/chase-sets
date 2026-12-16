import { connectorInboundKinds, type ConnectorInboundKind } from "./transport";
import { sellerMarketEvidenceRequestRetentionSeconds } from "./seller-market-evidence";

const DAY_SECONDS = 86_400;

/**
 * Seller market evidence is not a connector inbound payload: it is answered
 * against a Chase Sets request and published as a reduced event. Every place it or its
 * seller link lives is declared here with how long it may stay.
 * - "window": swept that many elapsed seconds after `clock`, and deleted at once on
 *   disconnect and account closure.
 * - "until-erasure": deleted on disconnect and account closure.
 * - "erasure-record": kept so an erased seller is never linked again; holds no evidence.
 *   The seller account lock row holds only the account ID until closure adds its time.
 * - "until-published": a queued withdrawal holding only the pseudonym. The worker pass that
 *   appends its withdrawn event deletes it in the same transaction, within about a minute.
 * - "permanent-pseudonymous": the event ledger. Only `fields` may persist, and none of
 *   them identifies an account, connection, user or TCGplayer seller.
 */
export const sellerMarketEvidenceDataClasses = Object.freeze([
  Object.freeze({
    store: "channel_seller_market_evidence_requests",
    retention: "window",
    clock: "expires_at",
    windowSeconds: sellerMarketEvidenceRequestRetentionSeconds,
  }),
  Object.freeze({ store: "channel_seller_market_evidence_subjects", retention: "until-erasure" }),
  Object.freeze({ store: "channel_tcgplayer_seller_bindings", retention: "until-erasure" }),
  Object.freeze({ store: "channel_tcgplayer_seller_binding_accounts", retention: "erasure-record" }),
  Object.freeze({ store: "channel_seller_market_evidence_pending_withdrawals", retention: "until-published" }),
  Object.freeze({
    store: "event:channels.seller-market-evidence.admitted",
    retention: "permanent-pseudonymous",
    fields: Object.freeze([
      "requestId",
      "subject",
      "providerKey",
      "currencyCode",
      "issuedAt",
      "capturedAt",
      "products",
    ] as const),
  }),
  Object.freeze({
    store: "event:channels.seller-market-evidence.withdrawn",
    retention: "permanent-pseudonymous",
    fields: Object.freeze(["subject", "reason", "withdrawnAt"] as const),
  }),
] as const);

// Elapsed seconds after server admission. Never calendar days: a day-valued
// interval follows the session time zone across DST.
export const connectorInboundRetentionWindowSeconds = Object.freeze({
  "inventory-snapshot": 7 * DAY_SECONDS,
  "order-observation": 90 * DAY_SECONDS,
});
export type ConnectorInboundRetentionClass = keyof typeof connectorInboundRetentionWindowSeconds;
export type ConnectorInboundKindRetention = Readonly<{
  inboundKind: ConnectorInboundKind;
  retentionClass: ConnectorInboundRetentionClass;
}>;
export type ResolvedConnectorInboundRetentionClass = Readonly<{
  retentionClass: ConnectorInboundRetentionClass;
  windowSeconds: number;
  inboundKinds: readonly ConnectorInboundKind[];
}>;

export const connectorInboundKindRetention: readonly ConnectorInboundKindRetention[] = Object.freeze([
  Object.freeze({ inboundKind: "export", retentionClass: "inventory-snapshot" }),
  Object.freeze({ inboundKind: "order", retentionClass: "order-observation" }),
  Object.freeze({ inboundKind: "channel-order-fulfillment-observation/v1", retentionClass: "order-observation" }),
]);

export class ConnectorInboundRetentionRegistryError extends Error {
  constructor(
    readonly code: "invalid-registration" | "unknown-kind" | "unknown-class" | "duplicate-kind" | "missing-kind",
  ) {
    super(`connector-inbound-retention-${code}`);
  }
}

/** Exactly one known class for every admitted kind; anything else refuses before a sweep or write exists. */
export function resolveConnectorInboundRetentionClasses(
  registrations: readonly unknown[],
): readonly ResolvedConnectorInboundRetentionClass[] {
  const classByKind = new Map<ConnectorInboundKind, ConnectorInboundRetentionClass>();
  for (const registration of registrations) {
    if (!registration || typeof registration !== "object" || Array.isArray(registration))
      refuse("invalid-registration");
    const keys = Object.keys(registration).sort();
    if (keys.join(",") !== "inboundKind,retentionClass") refuse("invalid-registration");
    const { inboundKind, retentionClass } = registration as Record<string, unknown>;
    if (!connectorInboundKinds.some((kind) => kind === inboundKind)) refuse("unknown-kind");
    if (typeof retentionClass !== "string" || !Object.hasOwn(connectorInboundRetentionWindowSeconds, retentionClass))
      refuse("unknown-class");
    const kind = inboundKind as ConnectorInboundKind;
    if (classByKind.has(kind)) refuse("duplicate-kind");
    classByKind.set(kind, retentionClass as ConnectorInboundRetentionClass);
  }
  if (connectorInboundKinds.some((kind) => !classByKind.has(kind))) refuse("missing-kind");
  const classes = Object.keys(connectorInboundRetentionWindowSeconds) as ConnectorInboundRetentionClass[];
  return classes.flatMap((retentionClass) => {
    const inboundKinds = connectorInboundKinds.filter((kind) => classByKind.get(kind) === retentionClass);
    return inboundKinds.length === 0
      ? []
      : [{ retentionClass, windowSeconds: connectorInboundRetentionWindowSeconds[retentionClass], inboundKinds }];
  });
}

export const connectorInboundRetentionClasses = Object.freeze(
  Object.fromEntries(
    resolveConnectorInboundRetentionClasses(connectorInboundKindRetention).flatMap(
      ({ retentionClass, windowSeconds, inboundKinds }) =>
        inboundKinds.map((kind) => [kind, Object.freeze({ retentionClass, windowSeconds })]),
    ),
  ) as Record<
    ConnectorInboundKind,
    Readonly<{ retentionClass: ConnectorInboundRetentionClass; windowSeconds: number }>
  >,
);

function refuse(code: ConnectorInboundRetentionRegistryError["code"]): never {
  throw new ConnectorInboundRetentionRegistryError(code);
}

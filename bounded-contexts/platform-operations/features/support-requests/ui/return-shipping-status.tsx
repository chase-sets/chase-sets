import { formatMoney, t } from "@chase-sets/localization";
import { Badge, LinkText, Stack, Text } from "@chase-sets/design-system";
import type { CustomerSupportRequestListItem } from "./contracts";
import type { CustomerRemedyRole } from "./customer-remedy-status";
import { ReturnEndingStatus, returnEndingTitle } from "./return-ending-status";

/** No label is on its way, so nobody pays for one: it failed, or the return ended before it had one. */
function closedWithoutLabel(labelStatus: string, status: string) {
  return labelStatus === "failed" || (labelStatus === "pending" && (status === "cancelled" || status === "expired"));
}

function statusPresentation(labelStatus: string, status: string) {
  if (closedWithoutLabel(labelStatus, status)) {
    return { tone: "neutral" as const, label: t("support.features.supportRequests.ui.returnShipping.closed") };
  }
  if (labelStatus === "voided") {
    return { tone: "neutral" as const, label: t("support.features.supportRequests.ui.returnShipping.voided") };
  }
  if (labelStatus === "ready") {
    return {
      tone: status === "delivered" ? ("success" as const) : ("info" as const),
      label:
        status === "delivered"
          ? t("support.features.supportRequests.ui.returnShipping.delivered")
          : t("support.features.supportRequests.ui.returnShipping.ready"),
    };
  }
  return { tone: "neutral" as const, label: t("support.features.supportRequests.ui.returnShipping.pending") };
}

export function ReturnShippingStatus({
  request,
  role,
}: Readonly<{
  request: Pick<CustomerSupportRequestListItem, "order_id" | "return_shipping" | "returnEnding">;
  role: CustomerRemedyRole;
}>) {
  const shipping = request.return_shipping;
  if (!shipping) return null;
  if (request.returnEnding) {
    return (
      <Stack gap={1}>
        <Badge tone="warning">{returnEndingTitle(request.returnEnding)}</Badge>
        <ReturnEndingStatus request={request} role={role} />
      </Stack>
    );
  }
  const presentation = statusPresentation(shipping.label_status, shipping.status);
  const amount =
    shipping.postage_amount_cents === null
      ? null
      : formatMoney((shipping.postage_amount_cents / 100).toFixed(2), shipping.postage_currency ?? "USD");
  const payer =
    shipping.cost_payer === "buyer"
      ? t("support.features.supportRequests.ui.returnShipping.buyerPays", { amount: amount ?? "" })
      : t("support.features.supportRequests.ui.returnShipping.sellerPays", { amount: amount ?? "" });

  return (
    <Stack gap={1}>
      <Text size="sm" weight="semibold">
        {t("support.features.supportRequests.ui.returnShipping.title")}
      </Text>
      <Badge tone={presentation.tone}>{presentation.label}</Badge>
      {role === "buyer" && shipping.label_status === "ready" && shipping.label_document_url ? (
        <LinkText href={shipping.label_document_url}>
          {t("support.features.supportRequests.ui.returnShipping.openLabel")}
        </LinkText>
      ) : null}
      {shipping.tracking_identifier ? (
        <Text size="sm">
          {t("support.features.supportRequests.ui.returnShipping.tracking", {
            tracking: shipping.tracking_identifier,
          })}
        </Text>
      ) : null}
      {closedWithoutLabel(shipping.label_status, shipping.status) ? null : (
        <Text size="sm" tone="secondary">
          {payer}
        </Text>
      )}
    </Stack>
  );
}

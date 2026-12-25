import { LinkText, Stack, Text } from "@chase-sets/design-system";
import { t } from "@chase-sets/localization";
import type { SupportReturnEnding, SupportReturnEndingNextStep } from "../domain/return-ending";
import type { CustomerSupportRequestListItem } from "./contracts";
import type { CustomerRemedyRole } from "./customer-remedy-status";
import { formatSupportDateTime } from "./support-request-presentation";

export function returnEndingTitle({ reason }: SupportReturnEnding) {
  return reason === "label-failed"
    ? t("support.features.supportRequests.ui.returnEnding.title.labelFailed")
    : t("support.features.supportRequests.ui.returnEnding.title");
}

function reasonCopy({ reason, shipByDeadlineAt }: SupportReturnEnding, role: CustomerRemedyRole) {
  const date = formatSupportDateTime(shipByDeadlineAt);
  switch (reason) {
    case "label-failed":
      return role === "buyer"
        ? t("support.features.supportRequests.ui.returnEnding.buyer.labelFailed")
        : t("support.features.supportRequests.ui.returnEnding.seller.labelFailed");
    case "no-label":
      return role === "buyer"
        ? t("support.features.supportRequests.ui.returnEnding.buyer.noLabel")
        : t("support.features.supportRequests.ui.returnEnding.seller.noLabel");
    case "not-shipped":
      return role === "buyer"
        ? t("support.features.supportRequests.ui.returnEnding.buyer.notShipped", { date })
        : t("support.features.supportRequests.ui.returnEnding.seller.notShipped", { date });
    case "cancelled":
      return role === "buyer"
        ? t("support.features.supportRequests.ui.returnEnding.buyer.cancelled")
        : t("support.features.supportRequests.ui.returnEnding.seller.cancelled");
  }
}

function nextStepCopy(next: SupportReturnEndingNextStep, orderId: string) {
  const report = (flowType: string) => `/account/support?${new URLSearchParams({ orderId, flow: flowType })}`;
  switch (next.kind) {
    case "wait-for-support":
      return { text: t("support.features.supportRequests.ui.returnEnding.next.wait"), link: null };
    case "newer-request":
      return {
        text: t("support.features.supportRequests.ui.returnEnding.next.newer"),
        link: {
          href: `/account/support/${next.supportRequestId}`,
          label: t("support.features.supportRequests.ui.returnEnding.next.newer.link", {
            reference: next.displayReference,
          }),
        },
      };
    case "report-again":
      return {
        text: next.reportBy
          ? t("support.features.supportRequests.ui.returnEnding.next.reportUntil", {
              date: formatSupportDateTime(next.reportBy),
            })
          : t("support.features.supportRequests.ui.returnEnding.next.report"),
        link: {
          href: report(next.flowType),
          label: t("support.features.supportRequests.ui.returnEnding.next.report.link"),
        },
      };
    case "ask-support":
      return {
        text: t("support.features.supportRequests.ui.returnEnding.next.askSupport"),
        link: {
          href: report(next.flowType),
          label: t("support.features.supportRequests.ui.returnEnding.next.askSupport.link"),
        },
      };
  }
}

/** Why the return ended, and the one thing its reader can still do. */
export function ReturnEndingStatus({
  request,
  role,
}: Readonly<{ request: Pick<CustomerSupportRequestListItem, "order_id" | "returnEnding">; role: CustomerRemedyRole }>) {
  const ending = request.returnEnding;
  if (!ending) return null;
  const next = ending.nextStep ? nextStepCopy(ending.nextStep, request.order_id) : null;
  return (
    <Stack gap={1}>
      <Text size="sm">{reasonCopy(ending, role)}</Text>
      {role === "buyer" ? (
        <Text size="sm">{t("support.features.supportRequests.ui.returnEnding.buyer.refundNotSent")}</Text>
      ) : null}
      <Text size="sm" weight="semibold">
        {next?.text ?? t("support.features.supportRequests.ui.customerRemedyStatus.nextAction.none")}
      </Text>
      {next?.link ? <LinkText href={next.link.href}>{next.link.label}</LinkText> : null}
    </Stack>
  );
}

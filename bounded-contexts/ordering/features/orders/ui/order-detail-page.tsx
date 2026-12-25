import { formatDateTime, formatMoney, t } from "@chase-sets/localization";
import { trySignedMoneyToCents } from "@chase-sets/primitives/money";
import {
  AddressBlock,
  AlertDialog,
  Form,
  Badge,
  OrderProtectionModule,
  Button,
  CheckoutLayout,
  Divider,
  Grid,
  HiddenInput,
  ImageGallery,
  LinkText,
  LinkButton,
  MarketplaceNotice,
  Page,
  PageHeader,
  PageSection,
  PriceBreakdown,
  ProductOptions,
  SecurePaymentIndicator,
  Stack,
  Surface,
  Text,
  productOptionsFromSummary,
} from "@chase-sets/design-system";
import { useRef, type ReactNode } from "react";
import type { PurchaseDetail, SaleDetail } from "./contracts";
import { OrderMoneyTimeline } from "./order-money-timeline";
import { inventoryHoldStatusWords, orderStatusWords, shippingOptionWords } from "./order-words";

function destinationLines(order: PurchaseDetail | SaleDetail) {
  const address = order.shipping_destination_snapshot;
  return [
    address.name,
    address.company,
    address.line1,
    address.line2,
    `${address.city}, ${address.state} ${address.postalCode}`,
    address.country,
  ].filter((line): line is string => Boolean(line));
}

function isPendingStatus(status: string) {
  return status === "pending-payment" || status === "pending-reservation";
}

function canSelfServiceCancel(order: PurchaseDetail | SaleDetail) {
  if (order.cancellation_unavailable_reason === "payment-unresolved") {
    return false;
  }

  return Boolean(order.self_service_cancellation_available) || isPendingStatus(order.status);
}

/**
 * Whether this actor may cancel: `allowed` holds the cancel permission,
 * `verify-email` has it withheld until their email is verified, and
 * `unavailable` holds no cancel authority at all.
 */
export type OrderCancelAuthority = "allowed" | "verify-email" | "unavailable";

function statusTone(status: string) {
  switch (status) {
    case "cancelled":
      return "danger";
    case "ready-for-fulfillment":
      return "success";
    default:
      return "accent";
  }
}

/** What a paid order says when it cannot be cancelled here. */
function closedWindowCopy(reason: string | null) {
  switch (reason) {
    case "fulfillment-pending":
      return "ordering.features.orders.ui.orderDetailPage.cancellation.window.fulfillment.pending";
    case "fulfillment-started":
      return "ordering.features.orders.ui.orderDetailPage.cancellation.window.fulfillment.started";
    case "shipment-cancelled":
      return "ordering.features.orders.ui.orderDetailPage.cancellation.window.shipment.cancelled";
    default:
      return null;
  }
}

function formatSourceType(sourceType: string) {
  switch (sourceType) {
    case "buy-now":
      return "Buy now";
    case "cart":
      return "Cart checkout";
    case "offer-acceptance":
      return "Accepted offer";
    default:
      return sourceType
        .split("-")
        .filter(Boolean)
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join(" ");
  }
}

export function OrderingOrderDetailPage({
  role,
  backHref,
  paymentHref,
  supportHref,
  fulfillmentHref,
  order,
  errorMessage,
  cancelAuthority = "allowed",
  paymentAuthority = "allowed",
  verifyEmailHref = null,
  verifyEmailToPayHref = null,
  supplementarySection,
  supplementarySectionTitle = t("ordering.features.orders.ui.orderDetailPage.next.steps"),
}: {
  role: "buyer" | "seller";
  backHref: string;
  paymentHref?: string | null;
  supportHref?: string | null;
  fulfillmentHref?: string | null;
  order: PurchaseDetail | SaleDetail;
  errorMessage?: string | null;
  cancelAuthority?: OrderCancelAuthority;
  /** Pay now needs the same authority as cancel; see `OrderCancelAuthority`. */
  paymentAuthority?: OrderCancelAuthority;
  verifyEmailHref?: string | null;
  verifyEmailToPayHref?: string | null;
  supplementarySection?: ReactNode;
  supplementarySectionTitle?: string;
}) {
  const counterpartLabel =
    role === "buyer"
      ? (order.seller_display_name ?? order.seller_account_id)
      : (order.buyer_display_name ?? order.buyer_account_id);
  const payable = order.status === "pending-payment" && Boolean(paymentHref);
  const canPay = payable && paymentAuthority === "allowed";
  const showVerifyEmailToPay = payable && paymentAuthority === "verify-email" && Boolean(verifyEmailToPayHref);
  const paymentAuthorityUnavailable = payable && paymentAuthority === "unavailable";
  const deliverySummary = role === "buyer" && "delivery_summary" in order ? order.delivery_summary : undefined;
  const fullyDelivered = Boolean(
    deliverySummary &&
    deliverySummary.shipment_count > 0 &&
    deliverySummary.delivered_count === deliverySummary.shipment_count,
  );
  const cancellable = !fullyDelivered && canSelfServiceCancel(order);
  const canCancel = cancellable && cancelAuthority === "allowed";
  const verifyEmailToCancel = cancellable && cancelAuthority === "verify-email" && Boolean(verifyEmailHref);
  // One verified email unlocks both, so a purchase that can be paid for or
  // cancelled shows one notice.
  const showVerifyEmailToCancel = verifyEmailToCancel && !showVerifyEmailToPay;
  const paymentUnresolved = order.cancellation_unavailable_reason === "payment-unresolved";
  const sellerCancellationIntentRef = useRef<HTMLInputElement>(null);
  const projectionLabel =
    role === "buyer"
      ? t("ordering.features.orders.ui.orderDetailPage.purchase")
      : t("ordering.features.orders.ui.orderDetailPage.sale");
  const cancelIntent = role === "buyer" ? "cancel-purchase" : "cancel-sale";
  const sourceReference = order.source_reference_id?.trim() || order.order_id;
  const canViewFulfillment =
    Boolean(fulfillmentHref) && order.status !== "pending-payment" && order.status !== "pending-reservation";
  const paymentDeadlineAt = order.status === "pending-payment" ? order.payment_deadline_at : null;
  const closedWindow = closedWindowCopy(order.cancellation_unavailable_reason);
  const cancellationWindowStatus =
    !fullyDelivered && order.status === "ready-for-fulfillment"
      ? order.self_service_cancellation_available
        ? t("ordering.features.orders.ui.orderDetailPage.cancellation.window.open", {
            projectionLabel: projectionLabel.toLowerCase(),
          })
        : closedWindow
          ? t(closedWindow, { projectionLabel: projectionLabel.toLowerCase() })
          : null
      : null;
  const moneyTimeline = order.money_timeline ?? {
    refunds: [],
    support_cases: [],
    refunded_amount: "0.00",
    currency_code: "USD",
  };
  const hasMoneyTimeline =
    moneyTimeline.refunds.length > 0 ||
    moneyTimeline.support_cases.some((supportCase) => supportCase.active_hold) ||
    (trySignedMoneyToCents(moneyTimeline.refunded_amount) ?? 0n) > 0n;
  const supportLabel =
    order.cancellation_unavailable_reason === "fulfillment-started" ||
    order.cancellation_unavailable_reason === "shipment-cancelled"
      ? t("ordering.features.orders.ui.orderDetailPage.ask.to.cancel")
      : t("ordering.features.orders.ui.orderDetailPage.open.support");
  const statusLine = {
    label: t("ordering.features.orders.ui.orderDetailPage.status"),
    value: (
      <Badge tone={fullyDelivered ? "success" : statusTone(order.status)}>
        {fullyDelivered ? t("ordering.features.orders.ui.orderDetailPage.delivered") : orderStatusWords(order.status)}
      </Badge>
    ),
  };
  const itemSubtotalLine = {
    label: t("ordering.features.orders.ui.orderDetailPage.item.subtotal"),
    value: formatMoney(order.item_subtotal_amount, "USD"),
  };
  // Role-scoped money lines: buyers see what they paid (subtotal/shipping/tax/total).
  // Sellers see their own economics (fee/net/payout). Neither role ever sees the
  // other side's numbers rendered from this list.
  const priceBreakdownLines =
    role === "buyer"
      ? [
          statusLine,
          ...(fullyDelivered && deliverySummary?.latest_delivered_at
            ? [
                {
                  label: t("ordering.features.orders.ui.orderDetailPage.delivered.at"),
                  value: formatDateTime(deliverySummary.latest_delivered_at),
                },
              ]
            : []),
          itemSubtotalLine,
          {
            label: t("ordering.features.orders.ui.orderDetailPage.shipping"),
            value: formatMoney(order.shipping_charge_amount, "USD"),
          },
          {
            label: t("ordering.features.orders.ui.orderDetailPage.tax"),
            value: formatMoney(order.sales_tax_amount, "USD"),
          },
        ]
      : [
          statusLine,
          itemSubtotalLine,
          {
            label: t("ordering.features.orders.ui.orderDetailPage.shipping.allowance"),
            value: formatMoney(order.shipping_allowance_amount, "USD"),
          },
          {
            label: t("ordering.features.orders.ui.orderDetailPage.order.protection"),
            value: formatMoney(order.protection_amount ?? "0.00", "USD"),
          },
          {
            label: t("ordering.features.orders.ui.orderDetailPage.marketplace.fee"),
            value: formatMoney(order.marketplace_sales_fee_amount, "USD"),
          },
          {
            label: t("ordering.features.orders.ui.orderDetailPage.seller.item.net"),
            value: formatMoney(order.seller_item_net_amount, "USD"),
          },
          {
            label: t("ordering.features.orders.ui.orderDetailPage.seller.payout"),
            value: formatMoney(order.seller_payout_amount, "USD"),
          },
        ];

  return (
    <Page>
      <PageHeader
        eyebrow={
          role === "buyer"
            ? t("ordering.features.orders.ui.orderDetailPage.buyer")
            : t("ordering.features.orders.ui.orderDetailPage.seller")
        }
        title={t("ordering.features.orders.ui.orderDetailPage.order.title", {
          projectionLabel,
          orderReference: order.display_reference,
        })}
        description={t(
          role === "buyer"
            ? "ordering.features.orders.ui.orderDetailPage.counterparty.seller"
            : "ordering.features.orders.ui.orderDetailPage.counterparty.buyer",
          { counterparty: counterpartLabel },
        )}
        actions={
          <LinkButton href={backHref} tone="secondary">
            {t("ordering.features.orders.ui.orderDetailPage.back")}
          </LinkButton>
        }
      />

      {errorMessage ? (
        <MarketplaceNotice
          tone="danger"
          title={t("ordering.features.orders.ui.orderDetailPage.projection.issue", {
            projectionLabel,
          })}
          description={errorMessage}
        />
      ) : null}

      <CheckoutLayout
        summaryLabel="Order summary"
        summary={
          <Stack gap={4}>
            <PriceBreakdown
              lines={priceBreakdownLines}
              total={formatMoney(order.total_amount, "USD")}
              totalLabel={t("ordering.features.orders.ui.orderDetailPage.summary.title", {
                projectionLabel,
              })}
              reassurance={
                <SecurePaymentIndicator label={t("ordering.features.orders.ui.orderDetailPage.secure.payment")} />
              }
            />
            <OrderProtectionModule
              title={
                role === "buyer"
                  ? t("ordering.features.orders.ui.orderDetailPage.buyer.protection")
                  : t("ordering.features.orders.ui.orderDetailPage.seller.protection")
              }
              items={[
                {
                  title: t("ordering.features.orders.ui.orderDetailPage.protection.included"),
                  description: (
                    <>
                      {t("ordering.features.orders.ui.orderDetailPage.protection.included.description")}{" "}
                      <LinkText href="/help/buying/order-protection">
                        {t("ordering.features.orders.ui.orderDetailPage.protection.terms.link")}
                      </LinkText>
                    </>
                  ),
                },
                {
                  title: t("ordering.features.orders.ui.orderDetailPage.resolved.terms"),
                  description: order.terms_schedule_id
                    ? "Seller terms were locked when this order was created."
                    : t("ordering.features.orders.ui.orderDetailPage.no.schedule.snapshot"),
                },
                {
                  title: t("ordering.features.orders.ui.orderDetailPage.shipping.preference"),
                  description: shippingOptionWords(order.shipping_option),
                },
                {
                  title: t("ordering.features.orders.ui.orderDetailPage.payment.state"),
                  description: paymentDeadlineAt
                    ? t("ordering.features.orders.ui.orderDetailPage.payment.deadline.description", {
                        deadline: formatDateTime(paymentDeadlineAt),
                      })
                    : orderStatusWords(order.status),
                },
              ]}
            />
          </Stack>
        }
      >
        <Stack gap={4}>
          <Surface elevation="elevated" glow>
            <Stack gap={4}>
              <Grid columns={{ base: 1, md: 4 }} gap={3}>
                <Stack gap={1}>
                  <Text size="sm" tone="secondary">
                    {t("ordering.features.orders.ui.orderDetailPage.source")}
                  </Text>
                  <Text weight="semibold">{formatSourceType(order.source_type)}</Text>
                </Stack>
                <Stack gap={1}>
                  <Text size="sm" tone="secondary">
                    {t("ordering.features.orders.ui.orderDetailPage.support.reference")}
                  </Text>
                  <Text weight="semibold" wrap="anywhere">
                    {sourceReference}
                  </Text>
                </Stack>
                <Stack gap={1}>
                  <Text size="sm" tone="secondary">
                    {role === "buyer"
                      ? t("ordering.features.orders.ui.orderDetailPage.seller")
                      : t("ordering.features.orders.ui.orderDetailPage.buyer")}
                  </Text>
                  <Text weight="semibold">{counterpartLabel}</Text>
                </Stack>
                <Stack gap={1}>
                  <Text size="sm" tone="secondary">
                    {t("ordering.features.orders.ui.orderDetailPage.terms.resolved")}
                  </Text>
                  <Text>{formatDateTime(order.terms_resolved_at)}</Text>
                </Stack>
              </Grid>
              <Divider />
              {paymentDeadlineAt ? (
                <MarketplaceNotice
                  tone="info"
                  title={t("ordering.features.orders.ui.orderDetailPage.payment.deadline.title")}
                  description={t("ordering.features.orders.ui.orderDetailPage.payment.deadline.description", {
                    deadline: formatDateTime(paymentDeadlineAt),
                  })}
                />
              ) : null}
              {cancellationWindowStatus ? <MarketplaceNotice tone="info" title={cancellationWindowStatus} /> : null}
              {paymentUnresolved ? (
                <MarketplaceNotice
                  tone="warning"
                  title={t("ordering.features.orders.ui.orderDetailPage.payment.unresolved.title")}
                  description={t("ordering.features.orders.ui.orderDetailPage.payment.unresolved.description", {
                    projectionLabel: projectionLabel.toLowerCase(),
                  })}
                />
              ) : null}
              {showVerifyEmailToPay ? (
                <MarketplaceNotice
                  tone="info"
                  title={t(
                    verifyEmailToCancel
                      ? "ordering.features.orders.ui.orderDetailPage.verify.email.to.pay.or.cancel.title"
                      : "ordering.features.orders.ui.orderDetailPage.verify.email.to.pay.title",
                    { projectionLabel: projectionLabel.toLowerCase() },
                  )}
                  description={t("ordering.features.orders.ui.orderDetailPage.verify.email.to.pay.description")}
                  action={
                    <LinkButton href={verifyEmailToPayHref!} leadingIcon="message" tone="secondary">
                      {t("ordering.features.orders.ui.orderDetailPage.verify.email")}
                    </LinkButton>
                  }
                />
              ) : null}
              {paymentAuthorityUnavailable ? (
                <MarketplaceNotice
                  tone="info"
                  title={t("ordering.features.orders.ui.orderDetailPage.payment.authority.unavailable")}
                />
              ) : null}
              {showVerifyEmailToCancel ? (
                <MarketplaceNotice
                  tone="info"
                  title={t("ordering.features.orders.ui.orderDetailPage.verify.email.to.cancel.title", {
                    projectionLabel: projectionLabel.toLowerCase(),
                  })}
                  description={t("ordering.features.orders.ui.orderDetailPage.verify.email.to.cancel.description")}
                  action={
                    <LinkButton href={verifyEmailHref!} leadingIcon="message" tone="secondary">
                      {t("ordering.features.orders.ui.orderDetailPage.verify.email")}
                    </LinkButton>
                  }
                />
              ) : null}
              <Stack gap={3} direction={{ base: "column", sm: "row" }}>
                {canPay ? (
                  <LinkButton href={paymentHref!}>
                    {t("ordering.features.orders.ui.orderDetailPage.pay.now")}
                  </LinkButton>
                ) : null}
                {supportHref && !(fullyDelivered && order.cancellation_unavailable_reason === "fulfillment-started") ? (
                  <LinkButton href={supportHref} tone="secondary">
                    {supportLabel}
                  </LinkButton>
                ) : null}
                {canViewFulfillment ? (
                  <LinkButton href={fulfillmentHref!} tone="secondary">
                    {t("ordering.features.orders.ui.orderDetailPage.view.fulfillment")}
                  </LinkButton>
                ) : null}
                {canCancel ? (
                  <Form spacing="none" method="post">
                    {role === "seller" ? (
                      <>
                        <HiddenInput ref={sellerCancellationIntentRef} name="intent" value="cancel-sale" />
                        <AlertDialog
                          title={t("ordering.features.orders.ui.orderDetailPage.cancel.sale.confirm.title")}
                          description={t("ordering.features.orders.ui.orderDetailPage.cancel.sale.confirm.description")}
                          confirmLabel={t("ordering.features.orders.ui.orderDetailPage.cancel.sale.confirm.confirm")}
                          cancelLabel={t("ordering.features.orders.ui.orderDetailPage.cancel.sale.confirm.cancel")}
                          tone="danger"
                          onConfirm={() => sellerCancellationIntentRef.current?.form?.requestSubmit()}
                          trigger={
                            <Button type="button" tone="danger">
                              {t("ordering.features.orders.ui.orderDetailPage.cancel.projection", {
                                projectionLabel: projectionLabel.toLowerCase(),
                              })}
                            </Button>
                          }
                        />
                      </>
                    ) : (
                      <Button type="submit" name="intent" value={cancelIntent} tone="danger">
                        {t("ordering.features.orders.ui.orderDetailPage.cancel.projection", {
                          projectionLabel: projectionLabel.toLowerCase(),
                        })}
                      </Button>
                    )}
                  </Form>
                ) : null}
              </Stack>
            </Stack>
          </Surface>

          <AddressBlock
            aria-label={t("ordering.features.orders.ui.orderDetailPage.shipping.destination")}
            title={t("ordering.features.orders.ui.orderDetailPage.shipping.destination")}
            lines={destinationLines(order)}
          />

          {supplementarySection ? (
            <PageSection title={supplementarySectionTitle}>{supplementarySection}</PageSection>
          ) : null}

          {hasMoneyTimeline ? (
            <PageSection title={t("ordering.features.orders.ui.moneyTimeline.title")}>
              <OrderMoneyTimeline role={role} order={order} supportBaseHref={supportHref} />
            </PageSection>
          ) : null}

          <PageSection title={t("ordering.features.orders.ui.orderDetailPage.lines")}>
            <Stack gap={3}>
              {order.lines.map((line) => (
                <Surface key={line.line_id} elevation="outlined">
                  <Stack gap={4}>
                    {role === "buyer" && line.listing_evidence_gallery?.length ? (
                      <Stack gap={2}>
                        <Text weight="semibold">
                          {t("ordering.features.orders.ui.orderDetailPage.seller.evidence.at.acceptance")}
                        </Text>
                        <ImageGallery
                          images={line.listing_evidence_gallery.flatMap((image) => {
                            const asset =
                              image.assets.find((candidate) => candidate.role === "catalog-detail") ??
                              image.assets.find((candidate) => candidate.role === "search-card") ??
                              image.assets[0];
                            return asset
                              ? [{ src: asset.publicUrl, alt: image.altText ?? `${line.item_title} evidence` }]
                              : [];
                          })}
                          aspectRatio="3/4"
                          thumbnailPlacement="left"
                          maxHeightClassName="max-w-[min(100%,14rem)] [--gallery-max-height:18rem]"
                        />
                        <Text size="sm" tone="secondary">
                          {t("ordering.features.orders.ui.orderDetailPage.seller.evidence.at.acceptance.description")}
                        </Text>
                      </Stack>
                    ) : null}
                    <Grid columns={{ base: 1, md: 3 }} gap={3}>
                      <Stack gap={1}>
                        <Text weight="semibold">{line.item_title}</Text>
                        {line.item_subtitle ? (
                          <Text tone="secondary" size="sm">
                            {line.item_subtitle}
                          </Text>
                        ) : null}
                        <ProductOptions
                          options={productOptionsFromSummary(
                            line.product_summary ?? t("ordering.features.orders.ui.orderDetailPage.standard"),
                          )}
                          variant="chips"
                        />
                      </Stack>
                      <Stack gap={1}>
                        <Text size="sm" tone="secondary">
                          {t("ordering.features.orders.ui.orderDetailPage.quantity")}
                        </Text>
                        <Text weight="semibold">{line.quantity}</Text>
                      </Stack>
                      <Stack gap={1}>
                        <Text size="sm" tone="secondary">
                          {t("ordering.features.orders.ui.orderDetailPage.line.total")}
                        </Text>
                        <Text weight="semibold">
                          {line.quantity} x {formatMoney(line.unit_price_amount, "USD")} ={" "}
                          {formatMoney(line.line_total_amount, "USD")}
                        </Text>
                      </Stack>
                    </Grid>
                  </Stack>
                </Surface>
              ))}
            </Stack>
          </PageSection>

          {role === "seller" ? (
            <PageSection title={t("ordering.features.orders.ui.orderDetailPage.inventory.holds")}>
              <Stack gap={3}>
                {order.inventory_holds.map((hold) => (
                  <Surface key={hold.hold_id} elevation="tinted">
                    <Grid columns={{ base: 1, md: 3 }} gap={3}>
                      <Stack gap={1}>
                        <Text weight="semibold">{t("ordering.features.orders.ui.orderDetailPage.reserved.item")}</Text>
                        <Text size="sm" tone="secondary">
                          {t("ordering.features.orders.ui.orderDetailPage.inventory.is.reserved")}
                        </Text>
                      </Stack>
                      <Stack gap={1}>
                        <Text size="sm" tone="secondary">
                          {t("ordering.features.orders.ui.orderDetailPage.quantity.2")}
                        </Text>
                        <Text>{hold.quantity}</Text>
                      </Stack>
                      <Stack gap={1}>
                        <Text size="sm" tone="secondary">
                          {t("ordering.features.orders.ui.orderDetailPage.status.2")}
                        </Text>
                        <Badge tone="accent">{inventoryHoldStatusWords(hold.status)}</Badge>
                      </Stack>
                    </Grid>
                  </Surface>
                ))}
              </Stack>
            </PageSection>
          ) : null}
        </Stack>
      </CheckoutLayout>
    </Page>
  );
}

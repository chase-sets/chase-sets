import { formatBpsPercent, formatDateTime, formatMoney, t } from "@chase-sets/localization";
import {
  HiddenInput,
  AccountReputationSummary,
  Badge,
  Button,
  OrderProtectionModule,
  Card,
  Inline,
  KeyValueList,
  LinkButton,
  MarketplaceNotice,
  MarketplaceStatusTimeline,
  Page,
  PageHeader,
  PageSection,
  PriceBreakdown,
  ProductOptions,
  Stack,
  StickyCtaBar,
  Text,
  productOptionsFromSummary,
} from "@chase-sets/design-system";
import { RouterForm as Form } from "@chase-sets/design-system/react-router";
import type { InventoryOfferMatchListItem, OfferMatchDetail } from "./contracts";
import { InventoryOfferMatchAction } from "./inventory-offer-match-action";
import { useOfferMatchDeclineAttemptIds } from "./offer-match-decline-attempt-provider";
import { OfferMatchSellListSnapshotFields } from "./offer-match-sell-list-snapshot-fields";
import { formatPriceGap } from "./price-gap";
import { submittedOfferStatusLabel } from "./submitted-offer-lifecycle";
import type { MarketplaceListingTermsPreview } from "../../listings/ui/contracts";

function statusTone(status: string) {
  switch (status) {
    case "submitted":
      return "accent";
    default:
      return "neutral";
  }
}

function termsSourceLabel(terms: MarketplaceListingTermsPreview) {
  return terms.agreement_id ? "Seller terms" : t("marketplace.features.offers.ui.offerMatchDetailPage.standard.terms");
}

/** Inventory Matches have no Listing to accept against; the seller lists the item first. */
function InventoryOfferMatchDetailPage({
  offer,
  errorMessage,
}: {
  offer: InventoryOfferMatchListItem;
  errorMessage?: string | null | undefined;
}) {
  return (
    <Page>
      <PageHeader
        eyebrow={t("marketplace.features.offers.ui.offerMatchDetailPage.offer.match")}
        title={offer.item_title}
        description={t("marketplace.features.offers.ui.matchSource.list.before.responding")}
        actions={
          <LinkButton href="/account/offers/matches" tone="secondary">
            {t("marketplace.features.offers.ui.offerMatchDetailPage.back.to.offer.matches")}
          </LinkButton>
        }
      />

      {errorMessage ? (
        <MarketplaceNotice
          tone="danger"
          title={t("marketplace.features.offers.ui.offerMatchDetailPage.offer.match.overview")}
          description={errorMessage}
        />
      ) : null}

      {offer.managed_status ? (
        <MarketplaceNotice
          tone="warning"
          title={t("marketplace.features.offers.ui.offerMatchDetailPage.offer.match.overview")}
          description={t(`marketplace.marketFollowing.seller.${offer.managed_status}`)}
        />
      ) : null}

      <PageSection title={t("marketplace.features.offers.ui.offerMatchDetailPage.offer.match.overview")}>
        <Card elevation="elevated">
          <Stack gap={4}>
            <Stack gap={2}>
              <Inline>
                <Badge tone={statusTone(offer.status)}>{submittedOfferStatusLabel(offer.status)}</Badge>
                <Badge tone="neutral">{t("marketplace.features.offers.ui.matchSource.from.inventory")}</Badge>
              </Inline>
              <Text size="lg" weight="semibold">
                {formatMoney(offer.price_amount, offer.price_currency_code!)}
              </Text>
              <Text weight="semibold">{offer.item_title}</Text>
              {offer.item_subtitle ? <Text tone="secondary">{offer.item_subtitle}</Text> : null}
              {offer.product_summary ? (
                <ProductOptions options={productOptionsFromSummary(offer.product_summary)} variant="chips" />
              ) : null}
            </Stack>
            <KeyValueList
              density="compact"
              variant="plain"
              items={[
                {
                  key: t("marketplace.features.offers.ui.offerMatchDetailPage.buyer"),
                  value: (
                    <AccountReputationSummary
                      accountName={offer.buyer_display_name ?? offer.buyer_account_id}
                      averageRating={offer.buyer_average_rating}
                      reviewCount={offer.buyer_review_count ?? 0}
                      ratingLabel={t("marketplace.features.offers.ui.offerMatchDetailPage.buyer.reputation")}
                    />
                  ),
                },
                {
                  key: t("marketplace.features.offers.ui.offerMatchDetailPage.quantity.requested"),
                  value: offer.quantity_requested,
                },
                {
                  key: t("marketplace.features.offers.ui.offerMatchDetailPage.active.supply.available"),
                  value: offer.inventory_available_quantity,
                },
              ]}
            />
            <Inline gap={2}>
              <InventoryOfferMatchAction offer={offer} />
            </Inline>
          </Stack>
        </Card>
      </PageSection>
    </Page>
  );
}

export function MarketplaceOfferMatchDetailPage({
  offer,
  acceptanceTerms,
  canAccept = false,
  actionDisabled = false,
  errorMessage,
}: {
  offer: OfferMatchDetail;
  acceptanceTerms?: MarketplaceListingTermsPreview | null;
  canAccept?: boolean;
  actionDisabled?: boolean;
  errorMessage?: string | null;
}) {
  const declineAttemptIdFor = useOfferMatchDeclineAttemptIds();
  if (offer.fill_source === "inventory") {
    return <InventoryOfferMatchDetailPage offer={offer} errorMessage={errorMessage} />;
  }
  const declineAttemptId = declineAttemptIdFor(offer);
  const canAcceptSubmitted = canAccept && offer.status === "submitted";
  const fulfillmentLabel = offer.can_fulfill
    ? t("marketplace.features.offers.ui.offerMatchDetailPage.can.fulfill")
    : offer.seller_listing_availability_status === "unavailable"
      ? t("marketplace.features.offers.ui.offerMatchDetailPage.listings.unavailable")
      : t("marketplace.features.offers.ui.offerMatchDetailPage.needs.supply");
  const acceptOfferAction = canAcceptSubmitted ? (
    <Form spacing="none" method="post" action="/account/sell-list">
      <HiddenInput type="hidden" name="intent" value="add-selected-offer" />
      <OfferMatchSellListSnapshotFields offer={offer} />
      <Button type="submit" disabled={actionDisabled || !offer.can_fulfill}>
        {t("marketplace.features.offers.ui.offerMatchDetailPage.accept.offer.match")}
      </Button>
    </Form>
  ) : null;
  const addToSellListAction = canAcceptSubmitted ? (
    <Form spacing="none" method="post" action="/account/sell-list">
      <HiddenInput type="hidden" name="intent" value="add-selected-offer" />
      <OfferMatchSellListSnapshotFields offer={offer} />
      <Button type="submit" tone="secondary" disabled={actionDisabled}>
        {t("marketplace.features.offers.ui.offerMatchDetailPage.add.to.sell.list")}
      </Button>
    </Form>
  ) : null;
  const declineAction = canAcceptSubmitted ? (
    <Form spacing="none" method="post">
      <HiddenInput type="hidden" name="intent" value="decline-offer" />
      <HiddenInput type="hidden" name="attemptId" value={declineAttemptId} />
      <Button type="submit" tone="secondary" disabled={actionDisabled || !offer.can_fulfill}>
        {t("marketplace.features.offers.ui.offerMatchDetailPage.decline")}
      </Button>
    </Form>
  ) : null;
  return (
    <Page>
      <PageHeader
        eyebrow={t("marketplace.features.offers.ui.offerMatchDetailPage.offer.match")}
        title={offer.item_title}
        description={t("marketplace.features.offers.ui.offerMatchDetailPage.review.an.offer.match.that.matches")}
        actions={
          <LinkButton href="/account/offers/matches" tone="secondary">
            {t("marketplace.features.offers.ui.offerMatchDetailPage.back.to.offer.matches")}
          </LinkButton>
        }
      />

      {errorMessage ? (
        <MarketplaceNotice
          tone="danger"
          title={t("marketplace.features.offers.ui.offerMatchDetailPage.offer.match.overview")}
          description={errorMessage}
        />
      ) : null}

      {offer.managed_status ? (
        <MarketplaceNotice
          tone="warning"
          title={t("marketplace.features.offers.ui.offerMatchDetailPage.offer.match.overview")}
          description={t(`marketplace.marketFollowing.seller.${offer.managed_status}`)}
        />
      ) : null}

      {offer.seller_listing_availability_status === "unavailable" ? (
        <MarketplaceNotice
          tone="warning"
          title={t("marketplace.features.offers.ui.offerMatchDetailPage.listings.unavailable")}
          description={t("marketplace.features.offers.ui.offerMatchDetailPage.turn.listings.on.before.accepting")}
        />
      ) : null}

      <PageSection title={t("marketplace.features.offers.ui.offerMatchDetailPage.offer.match.overview")}>
        <Stack gap={4}>
          <Card elevation="elevated">
            <Stack gap={4}>
              <Stack gap={2}>
                <Inline>
                  <Badge tone={statusTone(offer.status)}>{submittedOfferStatusLabel(offer.status)}</Badge>
                  <Badge tone={offer.can_fulfill ? "success" : "warning"}>{fulfillmentLabel}</Badge>
                </Inline>
                <Text size="lg" weight="semibold">
                  {formatMoney(offer.price_amount, offer.price_currency_code!)}
                </Text>
                <Text tone="secondary">
                  {t("marketplace.features.offers.ui.offerMatchDetailPage.offer.is.percentage.of.ask", {
                    percentage: formatBpsPercent(offer.offer_to_listing_price_bps),
                    gap: formatPriceGap(offer.offer_price_gap_amount),
                  })}
                </Text>
                <Text weight="semibold">{offer.item_title}</Text>
                {offer.item_subtitle ? <Text tone="secondary">{offer.item_subtitle}</Text> : null}
                {offer.product_summary ? (
                  <ProductOptions options={productOptionsFromSummary(offer.product_summary)} variant="chips" />
                ) : null}
              </Stack>
              <KeyValueList
                density="compact"
                variant="plain"
                items={[
                  {
                    key: t("marketplace.features.offers.ui.offerMatchDetailPage.buyer"),
                    value: (
                      <AccountReputationSummary
                        accountName={offer.buyer_display_name ?? offer.buyer_account_id}
                        averageRating={offer.buyer_average_rating}
                        reviewCount={offer.buyer_review_count ?? 0}
                        ratingLabel={t("marketplace.features.offers.ui.offerMatchDetailPage.buyer.reputation")}
                      />
                    ),
                  },
                  {
                    key: t("marketplace.features.offers.ui.offerMatchDetailPage.listing.price"),
                    value: formatMoney(offer.listing_price_amount, offer.listing_price_currency_code),
                  },
                  {
                    key: t("marketplace.features.offers.ui.offerMatchDetailPage.offer.vs.ask"),
                    value: formatBpsPercent(offer.offer_to_listing_price_bps),
                  },
                  {
                    key: t("marketplace.features.offers.ui.offerMatchDetailPage.ask.gap"),
                    value: formatPriceGap(offer.offer_price_gap_amount),
                  },
                  {
                    key: t("marketplace.features.offers.ui.offerMatchDetailPage.quantity.requested"),
                    value: offer.quantity_requested,
                  },
                  {
                    key: t("marketplace.features.offers.ui.offerMatchDetailPage.active.supply.available"),
                    value: offer.seller_available_quantity,
                  },
                ]}
              />
              {acceptOfferAction || addToSellListAction || declineAction ? (
                <Inline gap={2}>
                  {acceptOfferAction}
                  {addToSellListAction}
                  {declineAction}
                </Inline>
              ) : null}
            </Stack>
          </Card>

          {acceptanceTerms ? (
            <PriceBreakdown
              lines={[
                {
                  label: t("marketplace.features.offers.ui.offerMatchDetailPage.offer.price"),
                  value: formatMoney(offer.price_amount, offer.price_currency_code!),
                },
                {
                  label: t("marketplace.features.offers.ui.offerMatchDetailPage.listing.price"),
                  value: formatMoney(offer.listing_price_amount, offer.listing_price_currency_code),
                },
                {
                  label: t("marketplace.features.offers.ui.offerMatchDetailPage.marketplace.fee"),
                  value: formatMoney(acceptanceTerms.marketplace_sales_fee_unit_amount, "USD"),
                },
                {
                  label: t("marketplace.features.offers.ui.offerMatchDetailPage.shipping.allowance.rate"),
                  value: formatBpsPercent(acceptanceTerms.shipping_allowance_percentage_bps),
                },
                {
                  label: t("marketplace.features.offers.ui.offerMatchDetailPage.terms.source"),
                  value: termsSourceLabel(acceptanceTerms),
                },
              ]}
              total={formatMoney(acceptanceTerms.seller_net_unit_amount, "USD")}
              totalLabel={t("marketplace.features.offers.ui.offerMatchDetailPage.seller.net")}
            />
          ) : null}

          <OrderProtectionModule
            title={t("marketplace.features.offers.ui.offerMatchDetailPage.seller.shipping.allowance")}
            items={[
              {
                title: t("marketplace.features.offers.ui.offerMatchDetailPage.seller.shipping.allowance"),
                description: acceptanceTerms
                  ? t(
                      "marketplace.features.offers.ui.offerMatchDetailPage.accepting.this.offer.earns.percentage.toward.shipping",
                      {
                        percentage: formatBpsPercent(acceptanceTerms.shipping_allowance_percentage_bps),
                      },
                    )
                  : t("marketplace.features.offers.ui.offerMatchDetailPage.standard.terms"),
              },
              {
                title: t("marketplace.features.offers.ui.offerMatchDetailPage.can.fulfill"),
                description: offer.can_fulfill
                  ? t("marketplace.features.offers.ui.offerMatchDetailPage.can.fulfill")
                  : t("marketplace.features.offers.ui.offerMatchDetailPage.needs.supply"),
              },
              {
                title: t("marketplace.features.offers.ui.offerMatchDetailPage.payout.title"),
                description: acceptanceTerms
                  ? t("marketplace.features.offers.ui.offerMatchDetailPage.quote.time", {
                      time: formatDateTime(acceptanceTerms.resolved_at),
                    })
                  : t("marketplace.features.offers.ui.offerMatchDetailPage.standard.terms"),
              },
            ]}
          />

          <MarketplaceStatusTimeline
            steps={[
              {
                label: submittedOfferStatusLabel(offer.status),
                description: t(
                  "marketplace.features.offers.ui.offerMatchDetailPage.review.an.offer.match.that.matches",
                ),
                status: offer.status === "accepted" ? "complete" : "current",
              },
              {
                label: offer.can_fulfill
                  ? t("marketplace.features.offers.ui.offerMatchDetailPage.can.fulfill")
                  : t("marketplace.features.offers.ui.offerMatchDetailPage.needs.supply"),
                description:
                  t("marketplace.features.offers.ui.offerMatchDetailPage.active.supply.available") +
                  offer.seller_available_quantity,
                status: offer.can_fulfill ? "complete" : "issue",
              },
              {
                label: t("marketplace.features.offers.ui.offerMatchDetailPage.accept.offer.match"),
                description:
                  offer.status === "accepted"
                    ? t("marketplace.features.offers.ui.offerMatchDetailPage.this.offer.match.has.already.been")
                    : offer.can_fulfill
                      ? t("marketplace.features.offers.ui.offerMatchDetailPage.accept.this.match.to.create.the.sale")
                      : t(
                          "marketplace.features.offers.ui.offerMatchDetailPage.add.enough.available.supply.before.accepting",
                        ),
                status: offer.status === "accepted" ? "complete" : "upcoming",
              },
            ]}
          />
        </Stack>
      </PageSection>

      {acceptOfferAction ? (
        <StickyCtaBar
          total={formatMoney(offer.price_amount, offer.price_currency_code!)}
          context={
            offer.can_fulfill
              ? t("marketplace.features.offers.ui.offerMatchDetailPage.can.fulfill")
              : t("marketplace.features.offers.ui.offerMatchDetailPage.needs.supply")
          }
          primaryAction={acceptOfferAction}
          secondaryAction={addToSellListAction}
        />
      ) : null}
    </Page>
  );
}

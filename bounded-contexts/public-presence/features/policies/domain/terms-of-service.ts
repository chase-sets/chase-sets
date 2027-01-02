import { paymentChargeTimingAndCaptureProductTruthRefs } from "./canonical-claims";
import {
  evaluatePublicPolicyPublicationReadiness,
  type PublicPolicyArtifact,
  type PublicPolicyPublicationReadiness,
} from "./policy-artifact";

export const requiredTermsOfServiceSubjectIds = [
  "agreement-and-incorporated-policies",
  "eligibility-and-accounts",
  "marketplace-role",
  "listings-offers-and-contract-formation",
  "selling",
  "prices-fees-and-taxes",
  "payments-and-limited-payments-agent",
  "shipping-and-delivery",
  "order-problems-returns-and-refunds",
  "wallet-and-payouts",
  "electronic-agents-and-automated-access",
  "conduct-rules",
  "user-content-and-reviews",
  "service-and-brands",
  "copyright-and-infringement",
  "suspension-closure-and-holds",
  "closing-your-account",
  "service-changes-and-third-parties",
  "disclaimers",
  "liability-limits",
  "claims-caused-by-your-actions",
  "user-vs-user-dispute-release",
  "dispute-resolution-with-platform",
  "governing-law-and-forum",
  "changes-notice-and-acceptance",
  "notices-and-electronic-communications",
  "general-terms",
  "california-residents",
  "contact",
] as const;

export type TermsOfServiceSubjectId = (typeof requiredTermsOfServiceSubjectIds)[number];

export type TermsOfServicePolicyArtifact = PublicPolicyArtifact<"terms-of-service", TermsOfServiceSubjectId>;

/**
 * The owner-approved text from Todd's rewritten legal package, word for word. It replaces v2's twenty-two subjects
 * with the package's twenty-nine numbered sections; terms-of-service.test.ts records where each earlier subject went.
 *
 * `owner-approved` is Todd's go-ahead before general availability. No lawyer has reviewed the text, and each section's
 * open questions list what counsel still has to confirm and what the product does not do yet.
 */
export const termsOfServicePolicyArtifact: TermsOfServicePolicyArtifact = {
  metadata: {
    policyKey: "terms-of-service",
    version: "v3",
    locale: "en",
    href: "/terms",
    publicationStatus: "published",
    effectiveAt: "2027-01-03T06:00:00.000Z",
    counselApprovalReference: null,
    ownerApprovalReference: "todd-ruling-4388-6115402920",
    rolloutJurisdictionsOrProductLimits: ["Orders shipped within the United States, before general availability."],
    launchRequired: true,
  },
  title: "Chase Sets Terms of Service",
  description: `These Terms are a contract between you and Chase Sets Limited. They explain how buying, selling and getting paid on Chase Sets work, what we are responsible for, and what you are responsible for. Three points deserve special attention:

- **We are a marketplace.** When you buy an item, you buy it from the seller, not from Chase Sets (section 3).
- **Our liability is limited.** Sections 19 and 20 say what we do not promise and how much we can owe you.
- **ARBITRATION AND CLASS ACTION WAIVER. SECTION 23 REQUIRES MOST DISPUTES WITH US TO BE DECIDED BY INDIVIDUAL ARBITRATION OR IN SMALL CLAIMS COURT, NOT BY A JURY OR IN A CLASS ACTION. YOU CAN OPT OUT WITHIN 30 DAYS.**`,
  textFormat: "numbered-clauses",
  sections: [
    {
      id: "agreement-and-incorporated-policies",
      title: "About these Terms",
      draftText: `**Who the contract is with.** "Chase Sets", "we" and "us" mean Chase Sets Limited, registered in Wichita, Kansas. "You" means the person using Chase Sets. If you use it for a business or other organization, "you" also means that organization.

**When these Terms apply.** You agree to these Terms when you accept them to create an account, when you accept them later on a Chase Sets page that asks you to, or, if you buy as a guest, when you accept them at checkout. They cover our website, marketplace, developer interfaces and support.

**Other documents that apply.** The [fee schedule](https://chasesets.com/sales-fees) is part of these Terms. So are these Help Center articles, where they apply to what you do: Order protection, Refunds and returns, Getting paid, Shipping requirements, Condition and photo standards, When you cannot fulfill an order, Prohibited and restricted items, Community guidelines and enforcement, and Intellectual property and DMCA. The version in effect when an order is placed applies to that order.

**Documents that apply later.** The Payments Terms, Seller Agreement, Agent Connector Terms and Authenticity Service Terms become part of this contract only when they are in effect and you have accepted them. The Founders Offer Terms apply only once they are in effect and only to that offer. A document marked as a draft or as under review is not part of this contract.

**If documents conflict.** The more specific document applies to its own subject. Sections 19 to 24 of these Terms always apply to warranties, liability and disputes.

**Privacy.** Our [Privacy Policy](https://chasesets.com/privacy) describes how we handle personal information. It is a notice to you, not part of this contract.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote:
          "Say who the contract is with, how it is accepted, which documents are part of it and which apply later.",
        decisionRefs: [5004, 4388],
        productTruthRefs: [
          "contracts/public-docs/policy-corpus.ts#public-policy-keys",
          "bounded-contexts/public-presence/features/policies/domain/policy-registry.ts#public-policy-registry",
          "contracts/public-docs/generated/help-article-policy-citations.ts",
          "bounded-contexts/identity/features/consents/domain/terms-of-service-policy.ts#terms-of-service-active-version-policy",
          "bounded-contexts/identity/features/consents/read-model/terms-acceptance.ts#acceptance-status-subject",
        ],
        openQuestions: [
          "The owner approved this text before general availability (#4388). No lawyer has reviewed it: how the contract is accepted, which documents it includes and which one wins a conflict need counsel's confirmation.",
          "Registration sends the consent as not affirmed and guest checkout has no acceptance step (#6119), so these Terms cannot bind anyone until that is built.",
          "The article list names nine Help Articles without links; counsel should confirm that naming them is enough to make the version at the time of an order part of the contract.",
        ],
        assumptions: [
          {
            assertion:
              "The public policy corpus registry is the closed set of legal documents Chase Sets can incorporate by href without inventing an unpublished page.",
            evidenceRef: "contracts/public-docs/policy-corpus.ts#public-policy-keys",
          },
        ],
      },
    },
    {
      id: "eligibility-and-accounts",
      title: "Who can use Chase Sets",
      draftText: `**Age and authority.** You must be at least 18 and old enough to make a binding contract where you live. If you act for a business or other organization, you must have authority to bind it.

**Where we operate.** We support orders shipped within the United States. Checkout tells you if we cannot deliver to an address.

**Not for children.** Chase Sets is a service for adults. Children may not use it.

**Your information.** Give accurate information, keep it current, and do not create an account to get around a restriction we placed on you or someone else. We may use invitations or a waitlist, and we may decline or delay an account.

**Keeping your account safe.** Protect your passwords, passkeys, codes and keys, and [tell us](https://chasesets.com/contact) promptly if you think someone else has used your account. You are responsible for what you do in the account, for what the people you add to it do within the access you gave them, and for software agents as described in section 11. You are not responsible for unauthorized use that happens because of our failure or after you have told us about it. Any legal protection you have against unauthorized payments still applies.

**Legal restrictions.** You may not use Chase Sets if United States law, including sanctions law, prohibits us from dealing with you.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote:
          "State who may use Chase Sets, the accuracy and security duties, and how far an account holder answers for others.",
        decisionRefs: [4388],
        productTruthRefs: [
          "bounded-contexts/auth/features/registration/ui/register-page.tsx#registration-details; bounded-contexts/auth/features/registration/ui/register-page.tsx#registration-form-and-identity-fields; bounded-contexts/auth/features/registration/ui/register-page.tsx#registration-method-branches",
          "bounded-contexts/auth/support/api-support/registration-gates.ts#default-registration-admission-config; bounded-contexts/auth/support/api-support/registration-gates.ts#waitlist-failure",
          "bounded-contexts/identity/features/api-keys/domain/domain.ts",
        ],
        openQuestions: [
          "No date of birth or age confirmation is collected at registration. Being 18 rests on the user's own word, not on a check.",
          "The owner approved this text before general availability (#4388). No lawyer has reviewed it: the limit of a holder's responsibility for members, software agents and unauthorized use needs counsel's confirmation.",
        ],
        assumptions: [
          {
            assertion: "No age or date-of-birth field exists in the registration form or API today.",
            evidenceRef:
              "bounded-contexts/auth/features/registration/ui/register-page.tsx#registration-details; bounded-contexts/auth/features/registration/ui/register-page.tsx#registration-form-and-identity-fields; bounded-contexts/auth/features/registration/ui/register-page.tsx#registration-method-branches; bounded-contexts/auth/support/api-support/register-routes.ts#register-registration-routes",
          },
          {
            assertion: "Registration may be gated by invitation, waitlist, or disposable-email screening.",
            evidenceRef:
              "bounded-contexts/auth/support/api-support/registration-gates.ts#default-registration-admission-config; bounded-contexts/auth/support/api-support/registration-gates.ts#waitlist-failure",
          },
        ],
        canonicalClaims: [
          { claimId: "authorized-agent-principal-responsibility-and-liability-boundary", productTruthRefs: [] },
        ],
      },
    },
    {
      id: "marketplace-role",
      title: "Our role",
      draftText: `**We run the marketplace.** Sellers decide what to sell and at what price. The seller is responsible for the item, its description and its lawful sale. We do not own the items, and we are not a party to the sale contract between the buyer and the seller.

**What we do take responsibility for.** We are responsible for our own services: running the marketplace, handling payments as described in section 7, and carrying out Order Protection and support decisions as described in section 9.

**What we do not check.** We do not inspect or authenticate items, unless you use an authentication service that we offer under its own terms. We review some listings and act on reports, but we do not approve every listing.

**Prices and market information.** Market prices, estimates, forecasts and suggested prices are information to help you decide. They are not appraisals, investment advice or promises about what an item is worth or will sell for.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote:
          "Keep Chase Sets outside the sale contract and say what it does and does not take responsibility for.",
        decisionRefs: [4388],
        productTruthRefs: [
          "infrastructure/stripe-payments/index.ts#platform-held-charge",
          "infrastructure/stripe-connect/index.ts#connected-account-transfer",
          "bounded-contexts/payments/GLOSSARY.md#marketplace-checkout-fee",
          "bounded-contexts/public-presence/features/policies/domain/seller-agreement.ts#fees-and-deductions",
        ],
        openQuestions: [
          "The owner approved this text before general availability (#4388). No lawyer has reviewed it: the description of Chase Sets' role and the effect of Order Protection on it need counsel's confirmation.",
          "No authentication service is offered yet. The exception for one applies only once its own terms are in effect.",
        ],
        assumptions: [
          {
            assertion:
              "Buyer payment requests use the Chase Sets platform Stripe account (platform-held); seller proceeds move only later via a separate platform-to-connected-account transfer and on-demand payout, not a Stripe Connect destination charge.",
            evidenceRef:
              "infrastructure/stripe-payments/index.ts#platform-held-charge; infrastructure/stripe-connect/index.ts#connected-account-transfer",
          },
        ],
      },
    },
    {
      id: "listings-offers-and-contract-formation",
      title: "Listings, offers and orders",
      draftText: `**When a sale becomes binding.** A sale contract between the buyer and the seller forms when we record the order. That happens after the buyer completes checkout or a seller accepts the buyer's offer. It can happen before the payment has gone through.

**Offers.** An open offer is a promise to buy at the offered price if a seller accepts it. You can pause or withdraw your offer until it is accepted. If you choose to let an offer's price follow the market, you agree to buy at the price the offer has when it is accepted, and that price is never above the limit you set. When a seller accepts an offer, we record the order and the sale contract forms.

**Paying on time.** The buyer must pay by the deadline shown on the order. We may cancel an order that has not been paid by then.

**Canceling.** Either side can cancel an order until the seller starts packing it, except while a payment is being confirmed or the shipment is being set up. We may ask you to verify your email first. If a paid order is canceled this way, the buyer gets back the full payment for that order, including its share of the payment fee. Once packing has started, ask through a support request. If the shipment was canceled but the order is still open, contact support to cancel the order.

**If the seller ships late.** The seller must ship within the time promised, or within 30 days if no time was promised. If that will not happen, the buyer can choose to wait or to cancel for a full refund, including the payment fee. The buyer can cancel for this reason until the item ships, even after packing has started.

**When we can cancel.** We may cancel an order, and refund the buyer in full, if the payment appears fraudulent, the listing or price is clearly wrong because of a technical error, or the sale would break the law or these Terms. We tell both sides.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote: "Say when a sale binds, how offers work, and who can cancel an order and when.",
        decisionRefs: [4388],
        productTruthRefs: [
          "bounded-contexts/marketplace/features/offers/domain/domain.ts#offer-status; bounded-contexts/marketplace/features/offers/domain/domain.ts#offer-accepted-event; bounded-contexts/marketplace/features/offers/domain/domain.ts#only-submitted-offers-accepted",
          "bounded-contexts/ordering/features/orders/domain/domain.ts#mark-ready-for-fulfillment-command; bounded-contexts/ordering/features/orders/domain/domain.ts#order-pending-payment-recorded-event",
          "bounded-contexts/ordering/README.md#ordering-commercial-commitment; bounded-contexts/ordering/README.md#inventory-holds-on-order-commit",
        ],
        openQuestions: [
          "The buyer's right to cancel a late order after packing has started has no self-service step; support has to carry it out.",
          "A Market-Following Offer Target (bounded-contexts/pricing/GLOSSARY.md#market-following-offer-target) sets an offer's price from the Market Price, never above the buyer's limit. Counsel should confirm that the offer clause describes it sufficiently.",
        ],
        assumptions: [
          {
            assertion: "Ordering's Order, recorded before pending payment and capture, is the buyer-seller commitment.",
            evidenceRef:
              "bounded-contexts/ordering/GLOSSARY.md#order-definition; bounded-contexts/ordering/README.md#ordering-commercial-commitment",
          },
          {
            assertion: "Buyers retain a limited self-service purchase-cancellation window before shipment.",
            evidenceRef: "bounded-contexts/ordering/GLOSSARY.md#self-service-purchase-cancellation",
          },
        ],
      },
    },
    {
      id: "selling",
      title: "Selling",
      draftText: `**What you promise about each item.** For every item you list, you promise that:

- you own it, or the owner has authorized you to sell it, and you have it in hand;
- it is genuine and is the exact catalog product, printing and condition or grade you listed;
- your photos show the actual item where photos are required, and your description is accurate; and
- selling it is lawful, and it is not stolen, counterfeit, recalled or infringing.

**What you must do.** Complete the sales you make. Keep your listed quantities accurate. Buy postage and ship as the Shipping requirements describe, pack the item safely, and answer support requests on time. If you cannot fill an order, cancel it or tell us promptly.

**Buyer information.** Use a buyer's name, address and other details only to fill and support that order. Do not use them for marketing, keep them longer than you need, or share them except to complete the order or follow the law.

**Keep sales on Chase Sets.** Do not use Chase Sets to find a buyer or seller and then complete that sale elsewhere to avoid fees or protections. Selling the same item on other marketplaces is allowed.

**Seller information the law requires.** Federal law requires online marketplaces to collect and verify information about high-volume sellers, and to show some of it to buyers. If this applies to you, you must give us accurate information and confirm it at least once a year. If something is missing, we tell you and give you the time the law allows. If it is still missing after that, we must suspend your sales until you provide it.

**Your own business.** You sell for yourself. You are not our employee, partner or franchisee. You are responsible for following the laws that apply to your sales, including consumer protection law.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote: "State what a seller promises about each item and the duties that follow from a sale.",
        decisionRefs: [4388],
        productTruthRefs: ["bounded-contexts/public-presence/features/policies/domain/seller-agreement.ts"],
        openQuestions: [
          "The checks for high-volume sellers that federal law requires are not built (#5901 to #5905). The text states the legal duty, not a shipped feature.",
        ],
        assumptions: [],
      },
    },
    {
      id: "prices-fees-and-taxes",
      title: "Prices, fees and taxes",
      draftText: `**What a buyer pays.** Before you confirm a payment, we show the total: the items, shipping, sales tax and the payment fee, if the way you pay has one.

**Payment fee.** The payment fee is a marketplace fee that we charge once for each payment. The regular fee is the one for paying by card, which is a percentage plus a fixed amount. The percentage applies to the full amount we charge, including the fee itself, and we round the fee up to the next cent. Everyone gets a discount for paying in a way that costs less: a bank account lowers the fee, and Chase Sets balance removes it. We show the regular fee and the discounts before you choose how to pay. The rates are in the [fee schedule](https://chasesets.com/sales-fees), and your order shows the amount. If your balance covers only part of an order, the fee applies to the part you pay another way.

**When we refund the payment fee.** If a whole order is canceled, or refunded in full because of a problem with it, the refund includes that order's share of the payment fee. A partial refund does not include it. Neither does a return because you changed your mind, even if you return everything.

**Sales fee.** Sellers pay a sales fee on each item sold. We work it out for each item, not for the whole order, round it up to the next cent and stop at a maximum for each item. We show it before you publish a listing. The fee terms are locked for the units you list at that time, and later changes to the schedule do not affect those units.

**Shipping allowance and Order Protection.** Part of each sale goes toward Order Protection and shipping, as the fee schedule describes. The seller's allowance pays for Order Protection first and shipping second. The buyer pays any shipping cost that the allowance does not cover, and sees it before paying.

**Payout fee.** We take a payout fee from each payout you ask for. We show it before you confirm the payout.

**Fee changes.** A fee change never applies to an order already placed or to units already locked. Section 25 says how much notice we give before we raise a fee.

**Taxes.** Where the law makes us responsible for collecting sales tax on a marketplace sale, we calculate it, collect it from the buyer and pay it to the state. Sellers are responsible for their own income taxes and for any other taxes and filings the law requires of them. Where the law requires it, we or our payment provider report seller payments to tax authorities and give sellers the required forms.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote:
          "Explain the payment fee and its discounts, the sales fee, the shipping allowance, the payout fee and taxes without copying a rate.",
        decisionRefs: [4388],
        productTruthRefs: [
          "bounded-contexts/commercial-terms/features/marketplace-sales-fee/domain/policy.ts",
          "bounded-contexts/commercial-terms/features/checkout-processing-fee/domain/policy.ts",
          "bounded-contexts/platform-operations/features/support-requests/domain/order-refund.ts",
        ],
        openQuestions: [
          "Counsel should confirm that one payment fee with discounts for cheaper ways to pay is not a card surcharge in any state served.",
          "No tax-form mechanism is built (#6049), and the marketplace-facilitator position has not been confirmed for each state.",
        ],
        assumptions: [],
      },
    },
    {
      id: "payments-and-limited-payments-agent",
      title: "Payments, and our role as the seller's payment agent",
      draftText: `**Paying.** Stripe processes card and bank payments. When you confirm a payment, you authorize us and Stripe to charge the payment method you chose for the total shown. If an extra verification step fails or your bank declines the charge, the order is not paid.

**If you sell: you appoint us to collect payment.** You appoint Chase Sets as your agent for the limited purpose of receiving and processing buyers' payments for your items and their shipping, holding that money, making refunds from it, taking from it the amounts you owe under these Terms, and paying it out to you. This covers every way a buyer can pay, including Chase Sets balance. You direct us to do this, and you hold us out to the public as accepting payments on your behalf. You make this written appointment by accepting these Terms before you list an item.

**A payment to us is a payment to the seller.** When we receive a buyer's payment, the seller is treated as having received it. When a buyer pays from Chase Sets balance, that happens when we record the payment for the order. The buyer no longer owes the seller that amount, even if we do not pay the money on to the seller. The seller must then look only to us for it. Money you add to your wallet is not a payment to any seller until you use it for an order.

**Limits of this role.** We are the seller's agent only for these payments. Spending your earnings afterward is a separate instruction that you give us each time, as section 10 explains. This does not make us the seller, a party to the sale, or the seller's agent for anything else.

**Payout setup.** To receive payouts, a seller must complete payout setup with Stripe and accept Stripe's agreement for connected accounts. Stripe may ask for more information, delay a payout or decline to provide its services.

**Payment disputes with your bank.** Nothing in these Terms limits your right to dispute a charge with your card issuer or bank. You may not keep both a refund from us and money returned by your card issuer or bank for the same purchase. If a buyer disputes a charge, we may take the seller's share of the disputed amount from the seller's wallet while the dispute is open, even if that takes the balance below zero. If the dispute is won, we put it back. If it is lost, the seller bears it, unless we caused the problem or decide under Order Protection to cover it.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote:
          "Appoint Chase Sets as the seller's limited agent to receive buyers' payments and say what a payment to it settles.",
        decisionRefs: [4388],
        productTruthRefs: [
          "infrastructure/stripe-payments/index.ts#platform-held-charge",
          "infrastructure/stripe-connect/index.ts#connected-account-transfer",
          "bounded-contexts/payments/GLOSSARY.md#marketplace-checkout-fee",
          "bounded-contexts/public-presence/features/policies/domain/seller-agreement.ts#fees-and-deductions",
        ],
        openQuestions: [
          "Counsel must confirm that the appointment meets the agent-of-the-payee exemption in each state, including for payments from a Chase Sets balance (#5679, #5906).",
          "The owner approved this text before general availability (#4388). No lawyer has reviewed it: recovering a disputed amount from the seller before the dispute is decided needs counsel's confirmation.",
        ],
        assumptions: [
          {
            assertion:
              "Buyer payment requests use the Chase Sets platform Stripe account (platform-held); seller proceeds move only later via a separate platform-to-connected-account transfer and on-demand payout, not a Stripe Connect destination charge.",
            evidenceRef:
              "infrastructure/stripe-payments/index.ts#platform-held-charge; infrastructure/stripe-connect/index.ts#connected-account-transfer",
          },
        ],
        canonicalClaims: [
          {
            claimId: "payment-charge-timing-and-capture",
            productTruthRefs: paymentChargeTimingAndCaptureProductTruthRefs,
          },
        ],
      },
    },
    {
      id: "shipping-and-delivery",
      title: "Shipping and delivery",
      draftText: `**Address.** The buyer must give a complete and correct delivery address before paying.

**Shipping the order.** The seller must use the postage and level of tracking, signature or insurance that the order requires. Some low-value cards travel as letters without tracking.

**When responsibility for the item passes.** Ownership and the risk of loss or damage pass from the seller to the buyer when the item is delivered to the address on the order. Until then, the seller bears the risk. This rule applies between the buyer and the seller.

**Proof of delivery.** Carrier tracking that shows delivery to the right address is evidence of delivery, but it is not final if there is good evidence that the item did not arrive. A seller's own statement that a letter arrived is not proof.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote: "Set the address, postage, risk and proof-of-delivery rules.",
        decisionRefs: [4388],
        productTruthRefs: ["bounded-contexts/fulfillment/GLOSSARY.md"],
        openQuestions: [
          "Counsel should confirm that ownership and risk may pass on delivery between the buyer and the seller as written.",
        ],
        assumptions: [],
      },
    },
    {
      id: "order-problems-returns-and-refunds",
      title: "Order problems, returns and refunds",
      draftText: `**Reporting a problem.** If an item does not arrive, or arrives damaged, wrong, incomplete or not as described, report it from the order. Order protection says how long you have. You can report a concern about authenticity at any time.

**How a case is decided.** The other side gets a deadline to answer. If it passes, the outcome published for that kind of problem may apply automatically. Otherwise our support team can look at the evidence and decide on a remedy, such as a refund, a partial refund, a replacement or a return. Refunds and returns explains when a return is needed and who pays for it.

**What our decision does.** You authorize us to carry out the outcome of a case, including by refunding the buyer from the seller's money. The outcome settles the case within Order Protection. It is not a court judgment or an arbitration award. It does not take away your legal rights against the other user, your rights with your card issuer or bank, or your right to bring a dispute with us under section 23.

**Not insurance.** Order Protection is part of our service. It is not an insurance policy, and the part of a sale that goes toward it is one of our charges, not an insurance premium. If we choose to cover a loss ourselves in one case, that does not oblige us to do so in another.

**Be honest.** Do not make a false report, send back a different item or use a report to pressure the other side.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote:
          "Describe how a problem is reported and decided, and that the outcome is neither insurance nor a judgment.",
        decisionRefs: [4388],
        productTruthRefs: [
          "bounded-contexts/platform-operations/GLOSSARY.md#support-request-definition",
          "bounded-contexts/platform-operations/features/support-requests/domain/domain.ts#resolve-support-request; bounded-contexts/platform-operations/features/support-requests/domain/domain.ts#propose-support-remedy; bounded-contexts/platform-operations/features/support-requests/domain/domain.ts#approve-support-remedy",
        ],
        openQuestions: [
          "Counsel should confirm that Order Protection, funded from a part of each sale, is not insurance in any state served.",
        ],
        assumptions: [],
      },
    },
    {
      id: "wallet-and-payouts",
      title: "Your wallet and payouts",
      draftText: `**What the wallet is.** Your Chase Sets wallet is a record of money we owe you and money you owe us. It shows two kinds of money separately: **earnings**, which come from your sales, and **added money**, which you pay in yourself. Together they are your Chase Sets balance. We hold the money in our own account with Stripe, not in a separate account in your name.

**WHAT THE WALLET IS NOT. THE WALLET IS NOT A BANK ACCOUNT OR DEPOSIT, AND CHASE SETS IS NOT A BANK. WE DO NOT PROVIDE FDIC OR ANY OTHER GOVERNMENT INSURANCE FOR YOUR BALANCE, AND WE PAY NO INTEREST ON IT.**

**When sale money becomes available.** Money from a sale is normally pending until the order is delivered and the clearance period in Getting paid has passed. New sale money first pays off a balance below zero. If you cover a full refund of an order, we release that order's pending money early to pay for it. We may keep it pending longer while there is an open support case, payment dispute, fraud review or other hold described in Getting paid.

**Payouts.** You can ask for a payout of your available earnings to the bank account you connected. We may refuse or delay a payout for the reasons listed in Getting paid. Your account tells you when a payout is unavailable and gives a general reason. Contact support for more detail. If your payout setup is complete, we may also send your available earnings to your bank account without a request, for example if you have not used your wallet for a long time. We take no payout fee when we do that.

**Amounts you owe us.** You may owe us refunds, lost payment disputes, fees, postage or corrections. We may take these amounts from your wallet, including from later sales. If that leaves your balance below zero, we may pause your listings and payouts until it is repaid. If your later sales do not cover it, you must pay the rest within 30 days after we ask in writing. We take only amounts you owe under these Terms, never a penalty.

**Corrections.** We may add or take money to correct a mistake, or to record a refund, payment dispute, confirmed fraud loss, support decision or legal order. The correction appears in your wallet history as its own entry. A second authorized person must approve each correction that our staff make by hand. If an entry looks wrong, tell us through support. We will look into it and fix any mistake.

**Spending your balance.** Where we offer it, you can use added money and available earnings to buy items on Chase Sets from any seller, to buy postage from us and to pay our fees. Each time you confirm one of these, you direct us to use that amount for that purpose. We use added money first. You cannot send your balance to another person, give it as a gift or use it outside Chase Sets. A refund of something you paid for from your balance goes back to the kind of money you used.

**Bank rights when you pay from your balance.** A purchase from your balance is not a new charge to your card or bank account, so you may not be able to dispute that purchase with your card issuer or bank. Order Protection and our refund rules apply to it in the same way as to any other purchase.

**Adding money.** If the feature is on for your account, you can add money with your own card or bank account. We show the limits and the payment fee before you confirm. The fee pays for that one charge, so you pay no payment fee later when you spend the money. You can spend the money once Stripe confirms the payment and any security hold has ended. Bank payments can take several business days to confirm. Your wallet shows when the money is available. We may limit how much you can add or hold, ask you to prove who you are, or place a security hold on new money while we check for fraud. If we do, we tell you, and you can ask us to look again. Added money does not expire, and we charge nothing for keeping it.

**Getting added money back.** Ask us at any time to return added money that you have not spent. We send it back to the card or bank account it came from. If that account can no longer receive it, we check who you are and return the money another lawful way. Money set aside for another transaction, or needed to cover what you owe us, cannot be returned until that is settled. You cannot take added money as a payout, because payouts are for earnings. We may also return it without a request if you have not used it for a long time. We do not return the payment fee, unless the charge was a mistake, you did not authorize it, or the law requires it.

**If a payment that added money is reversed.** If your bank or card issuer takes back money you added, we remove that amount once: from what is left of it, then from other added money, then from available earnings. If you already spent it, you owe us what is missing. We may also recover the fee the bank or card network charges us, if we told you about that fee before you added the money. We recover these amounts only as far as you are legally responsible for them, so not for a payment you did not authorize. We do not take the money from a seller you bought from, and we do not penalize you for using your right to dispute a payment.

**Promotional credit.** Promotional credit, if we ever offer it, has its own terms and cannot be paid out.

**Unclaimed money.** If you do not use your account or respond to us for the period set by law, we may have to turn your balance over to a state as unclaimed property. We will first try to reach you at the contact details in your account. You can then claim the money from the state.

**Mistakes and unauthorized payments.** Tell us right away about a payment or payout that is wrong or that you did not authorize. Any rights you have under federal or state law about electronic payments still apply.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote:
          "Say what the Chase Sets balance is and is not, and how money becomes available, is spent, paid out, returned, recovered and corrected.",
        decisionRefs: [5004, 7807, 4388],
        productTruthRefs: [
          "bounded-contexts/settlement/GLOSSARY.md#wallet-definition",
          "infrastructure/stripe-payments/index.ts#platform-held-charge",
          "infrastructure/stripe-connect/index.ts#connected-account-transfer",
          "docs/adr/0020-wallet-adjustment-authority-and-balance-types.md#available-adjustment-credit; docs/adr/0020-wallet-adjustment-authority-and-balance-types.md#distinguished-from-marketplace-credit",
          "https://github.com/chase-sets/chase-sets/issues/7807#issuecomment-5625822930",
          "docs/adr/0020-wallet-adjustment-authority-and-balance-types.md#reason-codes-closed-taxonomy; docs/adr/0020-wallet-adjustment-authority-and-balance-types.md#lifecycle",
          "bounded-contexts/settlement/features/wallets/domain/wallet-adjustment.ts#wallet-adjustment-reason-codes; bounded-contexts/settlement/features/wallets/domain/wallet-adjustment.ts#elevation-reasons-for; bounded-contexts/settlement/features/wallets/domain/wallet-adjustment.ts#detail-required-reason-code; bounded-contexts/settlement/features/wallets/domain/wallet-adjustment.ts#first-approved-by; bounded-contexts/settlement/features/wallets/domain/wallet-adjustment.ts#assert-may-approve-wallet-adjustment",
          "bounded-contexts/settlement/features/wallets/domain/wallet-adjustment-controls-policy.ts#approval-thresholds; bounded-contexts/settlement/features/wallets/domain/wallet-adjustment-controls-policy.ts#wallet-adjustment-controls-policy",
          "docs/adr/0020-wallet-adjustment-authority-and-balance-types.md#immutability-and-reversal; docs/adr/0020-wallet-adjustment-authority-and-balance-types.md#posted-adjustment-command",
          "docs/adr/0020-wallet-adjustment-authority-and-balance-types.md#available-adjustment-credit",
          "bounded-contexts/settlement/GLOSSARY.md#negative-balance-setoff",
          "bounded-contexts/settlement/GLOSSARY.md#chargeback-clawback; bounded-contexts/settlement/GLOSSARY.md#label-postage-debit; bounded-contexts/settlement/GLOSSARY.md#negative-balance; bounded-contexts/settlement/GLOSSARY.md#collections",
          "docs/adr/0020-wallet-adjustment-authority-and-balance-types.md#negative-balance-and-approval-matrix",
          "deployables/corten-pilot/marketplace/src/money.rs#money-page-wallet-entries",
          "bounded-contexts/platform-operations/features/support-requests/domain/common.ts#support-request-vocabulary",
          "docs/adr/0020-wallet-adjustment-authority-and-balance-types.md#required-detail-reason-code",
        ],
        openQuestions: [
          "Regulatory classification (money transmission, stored value, prepaid access) needs qualified counsel (#4995, #5004). ADR 0020 is a product decision, not a legal opinion.",
          "The owner approved this text before general availability (#4388). No lawyer has reviewed it: that the balance is not a deposit, carries no FDIC or other government insurance and earns no interest is the owner's contract term, which no product source proves.",
          "Adding money is switched off by default and takes cards by default; US bank debits need a policy change (bounded-contexts/payments/features/wallet-funding/api/limits-policy.ts). Returning money when the funding account is closed, paying general fees from the balance, paying out idle earnings without a request and handing over unclaimed property are not built.",
          "ADR 0020's common-control case is not enforced by code; the text promises only that a second authorized person approves each correction made by hand.",
        ],
        assumptions: [
          {
            assertion:
              "The Wallet is defined in Settlement's ratified vocabulary as a marketplace-ledger balance container, not a separately modeled bank deposit product.",
            evidenceRef: "bounded-contexts/settlement/GLOSSARY.md#wallet-definition",
          },
          {
            assertion: "#7807 distinguishes Prepaid Balance from promotional, non-withdrawable Marketplace Credit.",
            evidenceRef: "https://github.com/chase-sets/chase-sets/issues/7807#issuecomment-5625822930",
          },
          {
            assertion: "Wallet Adjustment reason codes are a closed, ADR-ratified taxonomy of ten values.",
            evidenceRef: "docs/adr/0020-wallet-adjustment-authority-and-balance-types.md#reason-codes-closed-taxonomy",
          },
          {
            assertion:
              "Self-approval is never permitted; a second, different authorized operator approves every request.",
            evidenceRef: "docs/adr/0020-wallet-adjustment-authority-and-balance-types.md#approval-distinct-operator",
          },
          {
            assertion:
              "Corrections are always a new linked opposite-direction entry, never an edit or deletion of the original.",
            evidenceRef: "docs/adr/0020-wallet-adjustment-authority-and-balance-types.md#posted-adjustment-reversal",
          },
          {
            assertion:
              "Sale proceeds, shipping allowances, and adjustment credits offset a Negative Balance before normal payout release.",
            evidenceRef: "docs/adr/0020-wallet-adjustment-authority-and-balance-types.md#available-adjustment-credit",
          },
          {
            assertion: "Collections pauses new listings and payout requests until the Wallet is in-good-standing.",
            evidenceRef: "bounded-contexts/settlement/GLOSSARY.md#collections",
          },
          {
            assertion: "Account holders can view itemized Wallet ledger entries in the account money summary.",
            evidenceRef: "deployables/corten-pilot/marketplace/src/money.rs#money-page-wallet-entries",
          },
          {
            assertion:
              "Only the catch-all reason code requires mandatory free-text detail; every other reason code may carry optional detail but must not depend on it for its meaning.",
            evidenceRef: "docs/adr/0020-wallet-adjustment-authority-and-balance-types.md#required-detail-reason-code",
          },
        ],
        canonicalClaims: [
          { claimId: "wallet-no-interest", productTruthRefs: [] },
          { claimId: "wallet-deposit-and-fdic-posture", productTruthRefs: [] },
        ],
      },
    },
    {
      id: "electronic-agents-and-automated-access",
      title: "Software agents",
      draftText: `**Giving access.** You can connect a software agent, such as an AI assistant, to your account after reviewing the access it asks for. You can remove its access in your account at any time.

**What an agent does for you.** What an agent does within the access you gave it counts as done by you, including making an offer or publishing a listing. This stops when you remove its access. You are not responsible for something an agent does outside the access you gave it, or for something that happens because our system failed. Your rights about unauthorized or mistaken payments still apply.

**Payments.** An agent cannot pay for an order or add money to your wallet. You review and confirm those yourself. If you give it permission, an agent can buy postage from your wallet or ask for a payout to your own bank account.

**Limits.** An agent may use only the interfaces we publish and must follow our limits. We may limit or stop an agent's access to protect you, other users or our service, and we will tell you if we do. We may restrict your account because of an agent's conduct only for the reasons, and in the way, described in section 16.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote:
          "State what an account holder's software agent may do, for whom it counts, and when its access or the account may be limited.",
        decisionRefs: [4388],
        productTruthRefs: [
          "bounded-contexts/public-presence/features/developer-portal/domain/developer-manifest.ts#portal-url-base-url-developers; bounded-contexts/public-presence/features/developer-portal/domain/developer-manifest.ts#mcp",
          "bounded-contexts/public-presence/features/developer-portal/domain/articles/agent-authentication.en.md",
          "bounded-contexts/public-presence/features/policies/domain/agent-connector-terms.ts",
        ],
        openQuestions: [
          "The owner approved this text before general availability (#4388). No lawyer has reviewed it: how far an account holder answers for an authorized agent, and when agent conduct may restrict the account, need counsel's confirmation.",
          "An account holder can remove an agent's access. Chase Sets has no operator action that stops one agent and no notice that says it did.",
        ],
        assumptions: [
          {
            assertion:
              "Agent authorization uses OAuth 2.0 Authorization Code with PKCE; a human authorizes a specific account and scope set before an agent can call the MCP endpoint.",
            evidenceRef:
              "bounded-contexts/public-presence/features/developer-portal/domain/articles/agent-authentication.en.md",
          },
        ],
        canonicalClaims: [
          { claimId: "authorized-agent-principal-responsibility-and-liability-boundary", productTruthRefs: [] },
          { claimId: "agent-access-and-agent-caused-account-sanction-boundary", productTruthRefs: [] },
        ],
      },
    },
    {
      id: "conduct-rules",
      title: "Rules for using Chase Sets",
      draftText: `You agree not to:

- break the law, or list or sell a prohibited item;
- mislead another user or us, or buy from or sell to yourself or an account you control;
- manipulate prices, reviews, reports or fees;
- harass, threaten or discriminate against anyone, or post someone's private information;
- post content that infringes someone's rights;
- get into an account, system or data without permission, spread malicious code, or interfere with our service;
- collect data from Chase Sets by automated means, except through interfaces we publish or as our robots.txt file or the law allows; or
- copy, sell or republish a substantial part of our catalog, prices or other data without our written permission.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote: "List what a user may not do.",
        decisionRefs: [4388],
        productTruthRefs: [
          "bounded-contexts/public-presence/features/policies/domain/policy-registry.ts#public-policy-registry",
        ],
        openQuestions: ["Counsel should confirm the limits on automated collection and on reuse of catalog data."],
        assumptions: [],
      },
    },
    {
      id: "user-content-and-reviews",
      title: "Your content and reviews",
      draftText: `**Your content stays yours.** You keep ownership of the photos, descriptions, reviews and other content you post. You promise that you have the right to post it.

**Permission you give us.** You give us a non-exclusive, worldwide, royalty-free permission to store, copy, resize, adapt the format of, display and distribute your content, and to let our service providers do so for us. We may use it only to run, improve and promote the marketplace. This permission ends when the content is removed, except where we need to keep a copy for order records, disputes, backups or legal reasons, or where the content has already been shared.

**Reviews.** Reviews must be honest and based on your own order. We do not remove a review or penalize its author because it is negative. We remove a review only if it breaks our published rules or the law. A seller may not penalize a buyer for an honest review or require a buyer to give up the right to post one.

**Suggestions.** If you send us an idea for improving Chase Sets, we may use it without paying you.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote: "Keep ownership with the author, limit the license and protect honest reviews.",
        decisionRefs: [4388],
        productTruthRefs: [
          "bounded-contexts/marketplace/GLOSSARY.md#listing-evidence; bounded-contexts/marketplace/GLOSSARY.md#review",
          "bounded-contexts/marketplace/features/reports/domain/domain.ts#marketplace-listing-report-reasons",
          "bounded-contexts/platform-operations/GLOSSARY.md#reported-content; bounded-contexts/platform-operations/GLOSSARY.md#moderation-queue",
          "bounded-contexts/public-presence/features/help/domain/articles/intellectual-property-and-dmca.en.md#where-to-send-a-notice",
        ],
        openQuestions: [
          "Counsel should confirm the license and that the review rules meet the Consumer Review Fairness Act.",
        ],
        assumptions: [
          {
            assertion: "Listing photos are normalized into Chase Sets-owned WebP asset variants after upload.",
            evidenceRef: "bounded-contexts/marketplace/GLOSSARY.md#listing-evidence",
          },
          {
            assertion:
              "Listing and review content may be reported; listings can auto-unlist at a distinct-reporter threshold, while review reports never auto-remove.",
            evidenceRef:
              "bounded-contexts/marketplace/GLOSSARY.md#report; bounded-contexts/marketplace/GLOSSARY.md#listing-report-auto-unlist-policy",
          },
        ],
      },
    },
    {
      id: "service-and-brands",
      title: "Our service and other people's brands",
      draftText: `**Using our service.** We and our licensors own the Chase Sets service, name and logo. You may use the service as these Terms allow. You get no other rights in it.

**Other brands.** Card names, artwork, games and logos belong to their owners. Chase Sets is an independent marketplace. Unless we say otherwise, it is not sponsored or endorsed by any game publisher, grading company or other marketplace.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote: "Limit rights in the service and disclaim endorsement by brand owners.",
        decisionRefs: [4388],
        productTruthRefs: ["bounded-contexts/public-presence/README.md"],
        openQuestions: [
          "Counsel should confirm the non-affiliation statement for the publishers and grading companies shown in the catalog.",
        ],
        assumptions: [],
      },
    },
    {
      id: "copyright-and-infringement",
      title: "Copyright and other infringement complaints",
      draftText: `**Copyright.** Send a copyright notice or counter-notice to our designated agent, using the contact details and steps in [Intellectual property and DMCA](https://chasesets.com/help/selling/intellectual-property-and-dmca). We remove or block content when the law requires it.

**Other rights.** Send trademark and other intellectual property complaints to legal@chasesets.com.

**Repeat infringement.** In appropriate circumstances we close the accounts of people who repeatedly infringe others' rights.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote: "Say where infringement complaints go and what happens to repeat infringers.",
        decisionRefs: [4388],
        productTruthRefs: [
          "bounded-contexts/marketplace/GLOSSARY.md#listing-evidence; bounded-contexts/marketplace/GLOSSARY.md#review",
          "bounded-contexts/marketplace/features/reports/domain/domain.ts#marketplace-listing-report-reasons",
          "bounded-contexts/platform-operations/GLOSSARY.md#reported-content; bounded-contexts/platform-operations/GLOSSARY.md#moderation-queue",
          "bounded-contexts/public-presence/features/help/domain/articles/intellectual-property-and-dmca.en.md#where-to-send-a-notice",
        ],
        openQuestions: [
          "The Copyright Office lists Chase Sets Limited, Copyright Agent, PO BOX 164, Maize, KS 67101-0164, active since October 8, 2026 (checked January 1, 2027: https://dmca.copyright.gov/dmca/publish/history.html?search=Chase+Sets&id=be9cf875c05d5da078546fa926791408). The intellectual-property-and-dmca article still needs its registration-status-unverified note updated.",
        ],
        assumptions: [
          {
            assertion:
              "Listing and review content may be reported; listings can auto-unlist at a distinct-reporter threshold, while review reports never auto-remove.",
            evidenceRef:
              "bounded-contexts/marketplace/GLOSSARY.md#report; bounded-contexts/marketplace/GLOSSARY.md#listing-report-auto-unlist-policy",
          },
        ],
      },
    },
    {
      id: "suspension-closure-and-holds",
      title: "Limits, suspension and closure by us",
      draftText: `**When we may act.** We may remove content, cancel a listing, or limit, suspend or close an account if we reasonably believe that:

- you have seriously or repeatedly broken these Terms;
- there is fraud, a security problem or a risk of harm to another user or to us;
- you have not given information we need, or it is false;
- you owe us money you have not paid when it was due; or
- the law, a court, a regulator or our payment provider requires it.

**How we act.** We choose a step that fits the problem. We tell you by email what we did, why, and how to ask us to look again. We do this in advance when we reasonably can. We may delay the notice or leave out details if the law requires it or if telling you would help someone commit fraud or put someone at risk.

**Asking us to look again.** Contact [support](https://chasesets.com/contact). A person will review the decision and tell you the result.

**Orders and money.** If you can still use your account, you must complete orders placed before the action, unless we tell you not to. If you cannot, we tell you what happens to those orders and how you will receive money we owe you. A suspension or closure does not forfeit your money. We may hold what is reasonably needed to cover open orders, refunds, payment disputes, amounts you owe and legal orders. We release the rest. Unless a claim is still open or the law requires longer, we do not hold money for these reasons for more than 180 days after your last order.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote:
          "Limit when and how Chase Sets may act against an account, and what happens to its orders and money.",
        decisionRefs: [5004, 4388],
        productTruthRefs: [
          "bounded-contexts/identity/features/accounts/domain/domain.ts#account-state-and-command-lifecycle (AccountStatus and account enforcement commands/lifecycle)",
          "bounded-contexts/settlement/GLOSSARY.md#collections",
        ],
        openQuestions: [
          "No email tells an account holder why an account was limited, suspended or closed, and no code releases held money 180 days after the last order. Operators must do both by hand until they are built.",
          "No dormant-balance or legal-hold feature exists apart from account suspension, Collections and payout release holds.",
        ],
        assumptions: [
          {
            assertion:
              "Identity Account status supports active/suspended/closed; there is no separate dormant-balance or legal-hold state machine today.",
            evidenceRef:
              "bounded-contexts/identity/features/accounts/domain/domain.ts#account-enforcement-lifecycle (Account enforcement latest/open state and lifecycle events)",
          },
        ],
      },
    },
    {
      id: "closing-your-account",
      title: "Closing your account yourself",
      draftText: `You can ask us to close your account at any time. First complete your open orders and cases, pay what you owe and take out or spend your balance. We cannot close an account while its wallet holds or owes money or a payment is unfinished. Closing an account does not end obligations from earlier orders. We keep records as our Privacy Policy describes and as the law requires.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote: "Let a user ask for closure and say what must be settled first.",
        decisionRefs: [4388],
        productTruthRefs: ["bounded-contexts/identity/features/accounts/api/account-closure.ts"],
        openQuestions: ["Closing is done by support; there is no self-service closing."],
        assumptions: [],
      },
    },
    {
      id: "service-changes-and-third-parties",
      title: "Changes to the service and services from others",
      draftText: `**Our service.** We are still adding to Chase Sets and may change or stop a feature. If we do, these Terms still apply to existing orders and to money we owe you.

**Services from others.** Some features use services from other companies, such as Stripe, shipping carriers and marketplaces you connect. Their terms apply to your use of their services. If you connect an account from another marketplace, you must have the right to do so and must follow that marketplace's rules. We are not responsible for another company's service, but we remain responsible for our own.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote: "Allow the service to change and separate it from services that other companies run.",
        decisionRefs: [4388],
        productTruthRefs: ["bounded-contexts/public-presence/README.md"],
        openQuestions: [
          "Counsel should confirm the limits on responsibility for connected marketplaces, carriers and Stripe.",
        ],
        assumptions: [],
      },
    },
    {
      id: "disclaimers",
      title: "What we do not promise",
      draftText: `**WE PROVIDE CHASE SETS "AS IS" AND "AS AVAILABLE". EXCEPT FOR WHAT THESE TERMS PROMISE, WE MAKE NO WARRANTIES ABOUT OUR SERVICE. WE DO NOT WARRANT THAT IT WILL ALWAYS BE AVAILABLE OR FREE OF ERRORS. WE DO NOT WARRANT THE AUTHENTICITY, CONDITION, DESCRIPTION OR LEGALITY OF ITEMS THAT OTHER USERS SELL.**

**What this does not change.** This section does not limit the seller's own responsibility for an item, or Order Protection. It does not exclude or limit an implied warranty, a remedy or any other right that the law gives a consumer and does not allow us to exclude. That includes rights under the Kansas Consumer Protection Act, K.S.A. 50-625 and 50-639.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote: "State the as-is disclaimer without excluding a right the law protects.",
        decisionRefs: [4388],
        productTruthRefs: [
          "bounded-contexts/public-presence/features/policies/domain/authenticity-service-terms.ts",
          "bounded-contexts/authenticity/README.md",
          "bounded-contexts/authenticity/GLOSSARY.md",
        ],
        openQuestions: [
          "Counsel must confirm the disclaimer, and the reference to K.S.A. 50-625 and 50-639, before general availability.",
        ],
        assumptions: [
          {
            assertion:
              "The Authenticity Service is an optional, separately terms-governed service, not a general Chase Sets warranty over every Listing.",
            evidenceRef: "bounded-contexts/authenticity/README.md",
          },
        ],
      },
    },
    {
      id: "liability-limits",
      title: "Limits on what we can owe you",
      draftText: `**TYPES OF LOSS WE DO NOT COVER. WE ARE NOT LIABLE FOR INDIRECT, INCIDENTAL, SPECIAL, CONSEQUENTIAL OR PUNITIVE DAMAGES, OR FOR LOST PROFITS, ARISING FROM YOUR USE OF CHASE SETS.**

**THE MOST WE CAN OWE. OUR TOTAL LIABILITY FOR CLAIMS ARISING FROM THESE TERMS OR YOUR USE OF CHASE SETS IS THE GREATER OF (A) ALL FEES YOU PAID US IN THE 12 MONTHS BEFORE THE CLAIM AROSE AND (B) US$100.**

**What these limits do not apply to.** They do not apply to money we hold for you or owe you under these Terms, including your wallet balance and refunds that are due. They do not apply to our fraud, willful misconduct or gross negligence, to death or personal injury we cause, or to any liability, implied warranty, remedy or consumer right that the law does not allow us to limit, including under K.S.A. 50-625 and 50-639.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote: "State the cap the owner chose and what it never covers.",
        decisionRefs: [4388],
        productTruthRefs: [
          "bounded-contexts/public-presence/features/policies/domain/authenticity-service-terms.ts",
          "bounded-contexts/authenticity/README.md",
          "bounded-contexts/authenticity/GLOSSARY.md",
        ],
        openQuestions: [
          "The owner chose the cap: the greater of twelve months of fees and US$100. Counsel must confirm that it is enforceable.",
        ],
        assumptions: [],
      },
    },
    {
      id: "claims-caused-by-your-actions",
      title: "If your actions lead to a claim against us",
      draftText: `If someone else brings a claim against us because of an item you sold, content you posted, or your breach of these Terms or the law, you will reimburse our reasonable losses and legal costs from that claim. This does not apply to the extent that we caused the problem. We will tell you about the claim promptly and will not agree to a settlement that you must pay for without first asking for your views. If you are a consumer, this applies only to the extent that the claim results from your own wrongdoing, and it never takes away a right that the law does not allow you to give up.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote:
          "Make a user answer for third-party claims their own conduct causes, with a narrower rule for consumers.",
        decisionRefs: [4388],
        productTruthRefs: [],
        openQuestions: ["Counsel must confirm that the consumer limit is enough in each state served."],
        assumptions: [],
      },
    },
    {
      id: "user-vs-user-dispute-release",
      title: "Disputes between users",
      draftText: `A dispute about an item or a sale is between the buyer and the seller. You can use our support process and Order Protection, and you keep your rights against the other user. You release us from claims about what another user did or failed to do. This release does not cover our own acts or omissions, our promises in these Terms, or a right that the law does not allow you to give up.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote:
          "Keep a dispute about an item between its buyer and seller, and release Chase Sets only for what other users do.",
        decisionRefs: [4388],
        productTruthRefs: [
          "bounded-contexts/platform-operations/GLOSSARY.md#support-request-definition",
          "bounded-contexts/platform-operations/features/support-requests/domain/common.ts#support-request-vocabulary; bounded-contexts/platform-operations/features/support-requests/domain/common.ts#support-resolution",
          "bounded-contexts/platform-operations/features/support-requests/domain/domain.ts#resolve-support-request; bounded-contexts/platform-operations/features/support-requests/domain/domain.ts#propose-support-remedy; bounded-contexts/platform-operations/features/support-requests/domain/domain.ts#approve-support-remedy",
        ],
        openQuestions: [
          "Support decides order problems inside Order Protection. There is no private settlement feature between users.",
        ],
        assumptions: [
          {
            assertion:
              "Support Request is the shipped, operator-mediated avenue for buyer-seller order issues; there is no separate private user-to-user dispute feature.",
            evidenceRef:
              "bounded-contexts/platform-operations/features/support-requests/domain/common.ts#support-request-vocabulary",
          },
        ],
      },
    },
    {
      id: "dispute-resolution-with-platform",
      title: "Disputes with us: arbitration",
      draftText: `**Please read this section carefully. It affects your legal rights.**

**Talk to us first.** Before starting an arbitration or a small claims case, the person with the claim must send the other a written notice. The notice must give the person's name, contact details and account or order, describe the problem and say what they want. Send yours to an address in section 26. We send ours to the email address in your account. Both sides will then try in good faith to settle the matter for 45 days. We both agree to pause any legal time limit for bringing the claim during those 45 days.

**Agreement to arbitrate.** If we cannot settle it, you and Chase Sets agree that any dispute between us arising from these Terms or your use of Chase Sets will be decided by binding individual arbitration and not in court, except as this section says. An arbitrator can award the same individual remedies that a court could.

**Small claims court.** Either of us may bring an individual claim in small claims court instead, if the court can hear it. You may use the small claims court where you live.

**Rules.** The American Arbitration Association (AAA) will administer the arbitration under its Consumer Arbitration Rules in effect when the claim is filed. The rules and forms are at www.adr.org. The Federal Arbitration Act governs this section. If the AAA decides that those rules do not fit because you use Chase Sets for a business, its rules for business disputes apply instead, and our promise about costs below stays the same. If the AAA declines to handle the case, either of us may take it to court, unless we both agree on another administrator.

**Where and how.** The AAA's rules decide when a claim is handled on documents alone. If there is a hearing, you may choose to attend by video or phone. An in-person hearing will be in the county where you live or another place we both agree on.

**Costs.** For an individual claim of $10,000 or less, we pay all of the AAA's fees and the arbitrator's fees, including the part its fee schedule would charge you. For other claims, the AAA's consumer fee schedule decides who pays what. Each side pays its own lawyers, unless the law or the AAA's rules say otherwise.

**NO JURY TRIAL AND NO CLASS ACTIONS. YOU AND CHASE SETS EACH GIVE UP THE RIGHT TO A JURY TRIAL. EACH OF US MAY BRING CLAIMS ONLY FOR OURSELVES, NOT AS A PLAINTIFF OR MEMBER IN A CLASS, COLLECTIVE OR REPRESENTATIVE ACTION. THE ARBITRATOR MAY NOT COMBINE THE CLAIMS OF MORE THAN ONE PERSON WITHOUT EVERYONE'S CONSENT.**

**Many similar claims.** If 25 or more similar claims are filed against us by people whose lawyers are the same or are working together, the AAA's Mass Arbitration Supplementary Rules apply. The AAA decides whether a group of claims meets those rules. Each claim is still decided individually.

**What a court decides.** A court, not the arbitrator, decides whether an arbitration agreement exists, whether it covers a dispute, and whether the ban on class actions can be enforced. If a court decides that the ban cannot be enforced for a particular claim or remedy, that claim or remedy goes to court and everything else stays in arbitration. If another part of this section cannot be enforced, the rest still applies.

**You can opt out.** Send a written notice that you opt out to legal@chasesets.com, or by mail to the address in section 26, within 30 days after you first accept these Terms. Include your name and the email address on your account or order. Opting out does not affect anything else in these Terms or your use of Chase Sets.

**What this section does not stop.** You can still report a problem to a government agency. Nothing in this section takes away a right or remedy that the law does not allow a consumer to give up. If you close your account, this section still applies to disputes about your use of Chase Sets.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote: "State the arbitration agreement, its costs, its exceptions and the way out of it.",
        decisionRefs: [5681, 4388],
        productTruthRefs: [],
        openQuestions: [
          "The mechanics come from the ratified #5681 decision and the owner's later text, not from shipped behavior. The notice period, fee threshold, number of similar claims and opt-out period are contract terms.",
          "Counsel must confirm the agreement, the class action waiver and the AAA's acceptance of these terms before general availability.",
          "There is one arbitration agreement. The Seller Agreement and Payments Terms refer to this section and no longer carry their own wording.",
        ],
        assumptions: [
          {
            assertion:
              "Option A (individual arbitration, AAA Consumer Arbitration Rules, platform-paid fees under the claim threshold, 30-day opt-out, 45-day informal notice, small-claims carve-out, batch-filing protocol, jury waiver) was ratified by Todd for the Terms of Service, Seller Agreement, and Payments Terms dispute subjects.",
            evidenceRef: "issue #5681 (decision recorded 2026-07-18)",
          },
        ],
      },
    },
    {
      id: "governing-law-and-forum",
      title: "Governing law and courts",
      draftText: `Kansas law governs these Terms, without its rules on choosing another state's law. If you are a consumer, you also keep any protection of the law where you live that a contract cannot take away. If a dispute goes to court because section 23 allows it or because you opted out of arbitration, it must be brought in the state or federal courts in Kansas, except for small claims cases and where the law gives a consumer the right to sue where they live.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote: "Choose Kansas law and courts without taking away a consumer's home-state protection.",
        decisionRefs: [5677, 5679, 8668, 10299, 4388],
        productTruthRefs: [
          "https://github.com/chase-sets/chase-sets/issues/8668#issuecomment-6043970242",
          "https://github.com/chase-sets/chase-sets/issues/10299#issuecomment-6883088071",
        ],
        openQuestions: [
          "Kansas follows the company's registration (#5677); counsel may still direct otherwise (#5679).",
        ],
        assumptions: [
          {
            assertion:
              "Contracting entity is Chase Sets Limited, registered in Wichita, Kansas, USA; notice address is PO Box 164, Maize, KS 67101-0164, US.",
            evidenceRef: "issue #5677 (decision recorded 2026-07-18)",
          },
        ],
      },
    },
    {
      id: "changes-notice-and-acceptance",
      title: "Changes to these Terms",
      draftText: `**Notice.** We may change these Terms. We publish each new version with its number and effective date. If a change is material, including a fee increase, we tell you by email or in your account at least 30 days before it takes effect. A change can take effect sooner if the law or an urgent security need requires it, or if it only adds a feature or benefits you.

**Your choice.** We ask you to accept a material change before you keep using features that depend on it. If you do not agree, you can stop using Chase Sets and close your account under section 17. The money in your wallet is still yours.

**No effect on the past.** A change does not apply to an order already placed or to a dispute one of us has already told the other about.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote: "Say how the Terms change, how much notice is given and what a user may do.",
        decisionRefs: [4388],
        productTruthRefs: [
          "bounded-contexts/identity/features/consents/domain/terms-of-service-policy.ts#terms-of-service-active-version-policy",
          "bounded-contexts/identity/features/consents/api/terms-route.ts#policy-consent-activation",
          "bounded-contexts/identity/features/consents/read-model/terms-acceptance.ts#acceptance-version-match",
        ],
        openQuestions: [
          "Asking for acceptance of a new version is built. Telling users 30 days before a material change is not; the operator must send that notice.",
        ],
        assumptions: [
          {
            assertion:
              "The active-required-version policy and read model fail closed on missing or outdated acceptance, gating per-version re-acceptance.",
            evidenceRef:
              "bounded-contexts/identity/features/consents/read-model/terms-acceptance.ts#acceptance-fail-closed",
          },
        ],
      },
    },
    {
      id: "notices-and-electronic-communications",
      title: "Notices",
      draftText: `**To us.** Send legal notices to legal@chasesets.com or to Chase Sets Limited, PO Box 164, Maize, KS 67101-0164, US.

**Text messages.** If you give us a phone number, we may text it sign-in codes and messages about your account and orders. We send marketing texts only if you agree to them separately.

**To you.** You agree that we may send notices about these Terms, your account and your orders electronically, by email or in your account. Keep your email address current. If the law requires a separate consent before we give you a particular record only in electronic form, we ask for that consent first or give you the record another way the law allows.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote: "Give the notice addresses and allow electronic notices.",
        decisionRefs: [5677, 5679, 8668, 10299, 4388],
        productTruthRefs: [
          "bounded-contexts/identity/features/consents/domain/domain.ts#consent-commands-and-events",
          "bounded-contexts/identity/features/consents/api/route.ts#consent-list-response",
          "bounded-contexts/auth/features/registration/ui/register-page.tsx#registration-form-and-identity-fields; bounded-contexts/auth/features/registration/ui/register-page.tsx#handle-completed; bounded-contexts/auth/features/registration/ui/register-page.tsx#registration-method-branches",
          "https://github.com/chase-sets/chase-sets/issues/8668#issuecomment-6043970242",
          "https://github.com/chase-sets/chase-sets/issues/10299#issuecomment-6883088071",
        ],
        openQuestions: [
          "The E-SIGN disclosure, access confirmation and withdrawal steps are not built (#5900, #7226). The text therefore promises a separate consent, or another lawful way, where the law requires one.",
          "Todd selected legal@chasesets.com for contract notices, arbitration opt-outs and privacy requests on 2026-10-07 and confirmed receipt on 2026-11-14.",
        ],
        assumptions: [
          {
            assertion:
              "Identity's consent machinery can record and withdraw an arbitrary named consent (policy key, version, subject, timestamp), but no registration-time E-SIGN-specific disclosure or access-confirmation capture exists yet.",
            evidenceRef: "bounded-contexts/identity/features/consents/domain/domain.ts#consent-commands-and-events",
          },
          {
            assertion:
              "Contracting entity is Chase Sets Limited, registered in Wichita, Kansas, USA; notice address is PO Box 164, Maize, KS 67101-0164, US.",
            evidenceRef: "issue #5677 (decision recorded 2026-07-18)",
          },
        ],
      },
    },
    {
      id: "general-terms",
      title: "General terms",
      draftText: `**Whole agreement.** These Terms and the documents that section 1 makes part of them are the whole agreement between you and us about Chase Sets.

**If part is invalid.** If a court finds that part of these Terms cannot be enforced, the rest still applies. Section 23 has its own rule for arbitration.

**No waiver.** If we do not enforce a term right away, we can still enforce it later. The same is true for you.

**Transfer.** You may not transfer your account or these Terms without our consent. We may transfer these Terms to a company that takes over the Chase Sets business, if it takes on our obligations to you. We will tell you.

**Events outside our control.** Neither of us is responsible for a delay or failure caused by an event outside our reasonable control. This does not excuse paying money that is owed.

**What continues.** Terms that by their nature should continue after your account closes do continue. These include amounts owed and sections 7, 13 and 19 to 24.

**No rights for others.** These Terms give rights only to you and us. The payment rule in section 7 also protects the buyer in a sale.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote: "Collect the standard contract rules.",
        decisionRefs: [4388],
        productTruthRefs: [],
        openQuestions: [
          "Counsel should confirm the transfer clause and the list of terms that continue after closing.",
        ],
        assumptions: [],
      },
    },
    {
      id: "california-residents",
      title: "California residents",
      draftText: `Chase Sets is provided by Chase Sets Limited, PO Box 164, Maize, KS 67101-0164, US. Our fees are in the [fee schedule](https://chasesets.com/sales-fees). To make a complaint or get more information, write to legal@chasesets.com. You can also contact the California Department of Consumer Affairs, Consumer Information Center, at 1625 North Market Blvd., Suite N 112, Sacramento, CA 95834, or by phone at (800) 952-5210.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote: "Give the California complaint notice.",
        decisionRefs: [4388],
        productTruthRefs: [],
        openQuestions: [
          "Counsel should confirm the notice and the Department's current address and phone number before this takes effect.",
        ],
        assumptions: [],
      },
    },
    {
      id: "contact",
      title: "Contact us",
      draftText: `For help with an order or your account, use [support](https://chasesets.com/contact) or write to support@chasesets.com. For legal notices, use the addresses in section 26.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote: "Say where to get help.",
        decisionRefs: [4388],
        productTruthRefs: [],
        openQuestions: [],
        assumptions: [],
      },
    },
  ],
};

export function evaluateTermsOfServicePublicationReadiness(
  artifact: TermsOfServicePolicyArtifact,
): PublicPolicyPublicationReadiness {
  return evaluatePublicPolicyPublicationReadiness(artifact, requiredTermsOfServiceSubjectIds);
}

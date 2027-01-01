import type { PublicPolicyArtifact } from "./policy-artifact";
import { privacyProductTruthRefsForSection } from "./privacy-policy-product-truth";

export const requiredPrivacyPolicySubjectIds = [
  "data-categories-and-sources",
  "purposes-of-use",
  "connected-marketplaces",
  "recipients-and-disclosures",
  "gpc-and-sale-share",
  "cookies-and-analytics",
  "retention",
  "privacy-rights-and-requests",
  "automated-decisionmaking-technology",
  "children",
  "security",
  "state-supplements",
  "changes-to-this-policy",
  "contact",
] as const;

export type PrivacyPolicySubjectId = (typeof requiredPrivacyPolicySubjectIds)[number];

/**
 * The owner-approved text from Todd's rewritten legal package, word for word.
 *
 * It describes providers by function, never by legal role: the `service provider` characterization is reserved for the
 * N6 counsel question below and must not appear in any `draftText`.
 *
 * Every inventory-backed `productTruthRef` resolves through the binding tuples in `privacy-policy-product-truth.ts`,
 * which are in turn bound to the code-shape derivation in
 * `../integrations/privacy-product-truth-inventory.mjs`. The text names stored values in plain words; the bindings
 * record which words disclose which cookie, storage key or provider page, and which facts the text leaves out.
 *
 * `owner-approved` is Todd's go-ahead before general availability. No lawyer has reviewed the text, and each section's
 * open questions list what counsel still has to confirm and what the product does not do yet.
 */
export const privacyPolicyArtifact: PublicPolicyArtifact<"privacy-policy", PrivacyPolicySubjectId> = {
  metadata: {
    policyKey: "privacy-policy",
    version: "v2",
    locale: "en",
    href: "/privacy",
    // docs/runbooks/legal-corpus-publication.md says when this changes to `published` with a date.
    publicationStatus: "approved-not-in-effect",
    effectiveAt: null,
    counselApprovalReference: null,
    ownerApprovalReference: "todd-ruling-4388-6115402920",
    rolloutJurisdictionsOrProductLimits: ["Orders shipped within the United States, before general availability."],
    launchRequired: true,
  },
  title: "Chase Sets Privacy Policy",
  description: `This policy explains what personal information Chase Sets Limited ("Chase Sets", "we", "us") collects, why, who receives it, how long we keep it and what you can ask us to do. It covers our website, marketplace, developer interfaces, browser extension and support. It is a notice to you, not part of our contract with you.

In short:

- We use personal information to run the marketplace. We do not sell it, and we do not use it for advertising on other companies' sites.
- Stripe collects your card, bank and identity-check details. We do not store full card or bank account numbers, tax identification numbers or identity documents.
- A buyer's name and delivery address go to the seller, because the seller has to ship the order.
- You can ask us for a copy of your information, or to correct or delete it, wherever you live in the United States.`,
  textFormat: "numbered-clauses",
  sections: [
    {
      id: "data-categories-and-sources",
      title: "What we collect",
      draftText: `| Kind | What it includes | Where it comes from |
| --- | --- | --- |
| Account and sign-in | Display name, legal or business name, email, phone number if you give one, sign-in credentials such as a password or passkey, and records of your sign-ins | You. Google or Facebook, if you sign in with them: their identifier for you, your name and email, whether the email is verified and, for Google, your workspace domain |
| Waitlist | Email, whether you want to buy or sell, interests, your consent choices and when you made them, the page and campaign you came from, who referred you and, if you give them, your games, store web address and inventory size range | You, your browser |
| Orders and delivery | Items, prices, contact details, delivery name and address, shipping status, refunds | You, carriers, the other party to the order |
| Money | Wallet entries, money you add and how you added it, payouts, references and status reports from Stripe, and a label for a saved payment method, such as the card brand or bank name, its last four digits and a code that shows when two accounts use the same method | You, Stripe |
| Seller activity | Listings, photos, offers, stock, prices, shipping addresses and the results of seller checks the law requires | You, Stripe |
| Connected marketplaces | See section 3 | eBay, or our browser extension |
| Support and reviews | Messages, reports, evidence, reviews, survey answers | You and other users |
| Device and use | Cookies and browser storage (section 6), IP address, browser type, pages visited, campaign tags, the page you came from, and security records | Your browser |
| Software agents | Which agents you connected, the access you gave them and what they did | You, the agent |

We may also receive information about you from other users, for example when someone reports a listing or opens a case about an order.

**High-volume sellers.** We or Stripe collect the bank, tax and identity details that federal law requires. Information collected only for that law is used only to comply with it, unless the law requires otherwise.

**Sensitive information.** Your sign-in credentials can count as sensitive information in some states. We use them only to sign you in and protect your account.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote:
          "Enumerate the personal-information categories and sources that shipped surfaces actually collect, without inventing categories no surface captures.",
        decisionRefs: [5685, 4388],
        productTruthRefs: [
          ...privacyProductTruthRefsForSection("data-categories-and-sources"),
          "bounded-contexts/auth/features/registration/ui/register-page.tsx:67-73,137-195,419-584",
          "bounded-contexts/auth/docs/security-lifetimes.md:3",
          "bounded-contexts/public-presence/features/waitlist/domain/common.ts:27-40",
          "bounded-contexts/public-presence/features/waitlist/domain/common.ts:42-50",
          "bounded-contexts/public-presence/features/waitlist/domain/domain.ts:77-85",
          "bounded-contexts/marketplace/GLOSSARY.md:82-91",
          "bounded-contexts/ordering/GLOSSARY.md:223-225",
          "deployables/corten-pilot/marketplace/src/money.rs:213-225",
          "bounded-contexts/platform-operations/features/support-requests/domain/common.ts:32-50",
          "bounded-contexts/public-presence/docs/landing-page-analytics.md:27-34",
          "docs/adr/0006-stripe-connect-custom-account-experience.md:58-64",
        ],
        openQuestions: [
          "Mapping these operational categories onto a state-law category taxonomy (identifiers, commercial information, internet activity, and any sensitive-personal-information classification) is a counsel judgment for the state-supplements section.",
          "Whether any collected element (for example precise payout or identity data held only by Stripe) must still be disclosed as 'collected' by Chase Sets under state law is a counsel judgment tied to the Stripe recipient characterization.",
          "Whether the Google hosted-domain claim is itself a category requiring separate treatment, and whether its workspace-account signal carries any employment-context implication, is a counsel judgment; the text states only what the shipped provider mapping produces.",
        ],
        assumptions: [
          {
            assertion:
              "Registration captures display name, email, phone, and password; no date-of-birth or government-identifier field exists in the registration details.",
            evidenceRef: "bounded-contexts/auth/features/registration/ui/register-page.tsx:67-73,137-195,419-584",
          },
          {
            assertion:
              "Waitlist signup captures email, commerce intent, interests, an email consent timestamp, a separate marketing consent timestamp, a bucketed self-reported inventory size, and a source record limited to page path, referrer, and the five UTM parameters.",
            evidenceRef:
              "bounded-contexts/public-presence/features/waitlist/domain/domain.ts:77-85; bounded-contexts/public-presence/features/waitlist/domain/common.ts:27-40; bounded-contexts/public-presence/features/waitlist/domain/common.ts:42-50",
          },
          {
            assertion:
              "The shipped social-login provider registrations are Google and Facebook; their mapped profiles are derived by code shape from the executable provider profile mappers, and only Google's mapping carries a hosted-domain field.",
            evidenceRef:
              "bounded-contexts/auth/support/social-login-support/providers.ts:165-174; bounded-contexts/auth/support/social-login-support/providers.ts:197-205",
          },
        ],
      },
    },
    {
      id: "purposes-of-use",
      title: "How we use it",
      draftText: `We use personal information to:

- create and secure accounts and sign-ins;
- show listings, record offers and orders, and handle payments, refunds, wallets and payouts;
- check addresses, buy postage, deliver orders and work out sales tax;
- answer support requests and settle order problems;
- prevent fraud and abuse, and enforce our rules;
- send messages about your account, orders and payouts;
- send early-access news to people on the waitlist, and product news to people who separately agreed to it;
- measure how our own pages and campaigns perform; and
- meet legal, tax, accounting and security duties.

Every marketing email has a way to unsubscribe. We send marketing texts only to people who separately agreed to them.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote:
          "State the purposes shipped surfaces actually serve, in plain language, each anchored to the surface that performs it.",
        decisionRefs: [4388],
        productTruthRefs: [
          "bounded-contexts/auth/support/api-support/registration-gates.ts:4-25",
          "bounded-contexts/settlement/features/wallets/domain/clearance-policy.ts:5-18",
          "bounded-contexts/settlement/features/wallets/integrations/account-risk-source/account-risk-source-projection.ts:8-53",
          "bounded-contexts/ordering/GLOSSARY.md:223-225",
          "bounded-contexts/platform-operations/features/support-requests/domain/common.ts:5-30",
          "infrastructure/ses-email/index.ts:1-7",
          "infrastructure/twilio-messaging/index.ts:1-20",
          "infrastructure/easypost-postage/index.ts:77-100",
          "bounded-contexts/public-presence/features/waitlist/domain/domain.ts:77-85",
          "bounded-contexts/public-presence/docs/landing-page-analytics.md:3-7",
        ],
        openQuestions: [
          "The text mentions marketing texts sent with separate consent. No marketing text is sent today.",
          "Whether purposes must be broken out per category (a per-category purpose matrix) or may be stated as one purpose list is a counsel formatting judgment for the state supplements.",
          "No general marketing program beyond the waitlist early-access and opt-in product-update emails was found shipped; counsel should confirm no broader marketing purpose is stated until one exists.",
        ],
        assumptions: [
          {
            assertion:
              "Registration admission defaults to invitation mode with disposable-email screening in log-only mode; both are configuration, not permanent posture.",
            evidenceRef: "bounded-contexts/auth/support/api-support/registration-gates.ts:4-25",
          },
        ],
      },
    },
    {
      id: "connected-marketplaces",
      title: "Accounts you connect from other marketplaces",
      draftText: `**eBay.** If you allow it, we read your active listings and your orders so that stock and sales stay correct. We keep listing, order, item, price and fee details, but not the buyer details in eBay's answer. When you price or buy a label or print a packing slip, we ask eBay for the buyer's name and address, send them to our postage provider and print them. We do not store them. We send eBay tracking details when you ship. We delete the item lines of a settled eBay sale 180 days after the sale, or when you disconnect the account.

**TCGplayer.** If you allow it, our browser extension works in your own signed-in browser. It reads your inventory and orders, and it can update listings and shipping details there. For an order ready to ship, it can send us the buyer's name and delivery address. We use them for the label and packing slip. We keep them, and any correction you make, for up to 90 days after the extension last read them.

**Records that stay.** Order and tracking numbers, listing changes, sales, stock and a history of what was done stay after you disconnect or close your account. They do not include those buyer names and addresses.

If you buy a return label for one of these orders, we send the name and address you enter to our postage provider and do not store them.

**If you are the buyer in one of those orders,** we handle your details for the seller. You can still contact us with questions.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote:
          "Say what is read from and sent to a connected eBay or TCGplayer account, how long it is kept, and what it means for that order's buyer.",
        decisionRefs: [4388],
        productTruthRefs: [...privacyProductTruthRefsForSection("connected-marketplaces")],
        openQuestions: [
          "Whether data read from a connected eBay or TCGplayer account needs separate category treatment, and how those marketplaces' terms bear on this notice, is a counsel judgment. The same judgment covers buyer details that eBay's order answers contain and Chase Sets discards, and the TCGplayer buyer names and delivery addresses it keeps for up to 90 days.",
          "Not disclosed in the text (shipment hash): after a label is bought for a connected marketplace's order, a SHA-256 hash of the reviewed shipment is kept, and it covers the buyer's name and address. Counsel should decide whether 'We do not store them' needs to say so.",
          "Channels ships Connector Pairing (bounded-contexts/channels/GLOSSARY.md:21-32): a seller uses a one-use code to bind a Connector to one Channel Connection. Whether this notice must describe it is a counsel question.",
        ],
        assumptions: [],
      },
    },
    {
      id: "recipients-and-disclosures",
      title: "Who receives it",
      draftText: `We share personal information only as follows:

| Who | Why |
| --- | --- |
| The other party to your order | Sellers receive the buyer's name and delivery address and the order. Both sides can see what they each send in a support case. |
| Anyone who visits | Your display name, listings, reviews and other content you post in public. If you are a high-volume seller, buyers may also see the name and contact details that federal law requires us to show. |
| Stripe | To take payments, check sellers' identity, send payouts, prevent fraud and prepare tax forms. Stripe also handles this information under its own [privacy policy](https://stripe.com/privacy). |
| Postage provider and carriers | To check addresses, make labels and deliver parcels. |
| Email, text message and hosting providers | To send messages and to run and store the service. |
| Google or Facebook | Only if you choose to sign in with them. |
| eBay | Only if you connect an account, as section 3 describes. |
| Software agents you connect | What you allow them to see. Their maker's own privacy policy then applies. |
| Authorities, courts and advisers | When the law requires it, or when it is needed to protect people, prevent fraud, or establish or defend a legal claim. |
| A buyer of our business | If we sell or merge the business. This policy continues to apply to the information unless you are told otherwise first. |`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote:
          "Enumerate recipient categories from the shipped provider adapters and marketplace flows using neutral factual function wording; leave every recipient-relationship characterization to counsel.",
        decisionRefs: [5679, 5685, 4388],
        productTruthRefs: [
          ...privacyProductTruthRefsForSection("recipients-and-disclosures"),
          "infrastructure/stripe-payments/index.ts:1493-1514",
          "infrastructure/easypost-postage/index.ts:77-100",
          "infrastructure/ses-email/index.ts:1-7",
          "infrastructure/twilio-messaging/index.ts:1-20",
          "bounded-contexts/marketplace/GLOSSARY.md:89-90",
          "bounded-contexts/platform-operations/features/support-requests/domain/common.ts:32-50",
          "bounded-contexts/public-presence/docs/landing-page-analytics.md:5",
          "bounded-contexts/payments/features/payments/api/runtime.ts#payment-session-request",
          "infrastructure/stripe-payments/index.ts#replayable-payment-request",
          "infrastructure/stripe-payments/index.ts#payment-return-url",
          "infrastructure/stripe-payments/index.ts#capture-method-automatic",
          "bounded-contexts/payments/features/payments/domain/domain.ts#provider-session-attached",
          "infrastructure/stripe-payments/index.ts#checkout-session-completed",
          "infrastructure/stripe-payments/index.ts#payment-intent-processing",
          "bounded-contexts/payments/features/payments/api/runtime.ts#webhook-capture-recording",
          "infrastructure/stripe-payments/index.ts#reconcile-payment-intent",
          "bounded-contexts/payments/features/payments/api/runtime.ts#reconcile-capture-command",
          "bounded-contexts/payments/features/payments/api/runtime.ts#reconcile-payment-recording",
          "bounded-contexts/payments/features/payments/domain/domain.ts#record-payment-capture",
          "docs/adr/0006-stripe-connect-custom-account-experience.md:15",
          "docs/adr/0006-stripe-connect-custom-account-experience.md:29",
          "docs/adr/0006-stripe-connect-custom-account-experience.md:54",
          "docs/adr/0006-stripe-connect-custom-account-experience.md:58-64",
        ],
        openQuestions: [
          "Not disclosed in the text (eBay location): when a seller asks Chase Sets to create an eBay location, eBay receives the storage location's name, postal code and country. Section 3 names only what is read from eBay and the tracking details sent to it.",
          "(N6) Whether each provider (Stripe, the postage, email, messaging, and hosting providers) is a 'service provider', 'contractor', 'processor', or an independent business under applicable state law, and whether the required contract terms are in place, is a counsel judgment. The text above deliberately names functions rather than legal roles, and that exact 'service provider' characterization must stay in this question until counsel resolves it.",
          "Whether Google or Facebook has a particular legal role in the social-login interaction, and whether that role requires additional characterization, is a counsel judgment. The text gives neither provider a legal role.",
          "Whether the notice must name providers individually or may describe categories is a counsel formatting judgment.",
          "Exactly which order and account fields a counterparty (buyer or seller) sees at each order stage has no single citable source line; before publication, the counsel packet should attach a concrete counterparty-visibility inventory rather than rely on this section's summary sentence.",
          "The recipient and contract characterization of Stripe, and any statement about which Stripe agreement type applies, are counsel-owned; per the #5685 finding, Chase Sets must not claim a Stripe agreement type or statutory conclusion the captured evidence does not establish.",
        ],
        assumptions: [
          {
            assertion:
              "The shipped outbound-provider surface consists of Google and Facebook social login, Stripe payments and Connect onboarding, EasyPost-backed postage and address verification, SES-backed transactional email, Twilio-backed SMS/RCS messaging, and cloud-hosted infrastructure with an environment asset bucket for images; no advertising-network adapter exists.",
            evidenceRef:
              "bounded-contexts/auth/support/social-login-support/providers.ts:165-174; infrastructure/easypost-postage/index.ts:77-100; infrastructure/ses-email/index.ts:1-7; infrastructure/twilio-messaging/index.ts:1-20; bounded-contexts/marketplace/GLOSSARY.md:89-90",
          },
          {
            assertion:
              "For ordinary nonzero Marketplace payments, Chase Sets requests payment and records capture from mapped webhook or reconciliation results, not from Order creation, a confirmation request, an unpaid session, or setup completion.",
            evidenceRef:
              "bounded-contexts/payments/features/payments/api/runtime.ts#payment-session-request; infrastructure/stripe-payments/index.ts#replayable-payment-request; infrastructure/stripe-payments/index.ts#payment-return-url; infrastructure/stripe-payments/index.ts#capture-method-automatic; bounded-contexts/payments/features/payments/domain/domain.ts#provider-session-attached; infrastructure/stripe-payments/index.ts#checkout-session-completed; infrastructure/stripe-payments/index.ts#payment-intent-processing; bounded-contexts/payments/features/payments/api/runtime.ts#webhook-capture-recording; infrastructure/stripe-payments/index.ts#reconcile-payment-intent; bounded-contexts/payments/features/payments/api/runtime.ts#reconcile-capture-command; bounded-contexts/payments/features/payments/api/runtime.ts#reconcile-payment-recording; bounded-contexts/payments/features/payments/domain/domain.ts#record-payment-capture",
          },
          {
            assertion:
              "Chase Sets uses a platform-held funds strategy for captured purchase funds until seller payout.",
            evidenceRef: "docs/adr/0006-stripe-connect-custom-account-experience.md:15",
          },
          {
            assertion:
              "For payout setup, seller onboarding uses Stripe embedded components, and Stripe owns verification rules, sensitive requirement collection, and service-agreement presentation.",
            evidenceRef:
              "docs/adr/0006-stripe-connect-custom-account-experience.md:29; docs/adr/0006-stripe-connect-custom-account-experience.md:54",
          },
        ],
      },
    },
    {
      id: "gpc-and-sale-share",
      title: "Selling, sharing and advertising",
      draftText: `We do not sell personal information. We do not share it for advertising based on your activity across different sites, and our pages carry no advertising trackers from other companies. We do not give your information to other companies for their own direct marketing.

**Privacy signals.** Some browsers send a Global Privacy Control or Do Not Track signal. We do not sell or share information in the ways those signals are meant to stop, and we do not follow you across other sites, so a signal does not change how our site works. If that ever changes, we will update this policy first and honor Global Privacy Control signals.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote:
          "State that information is not sold or shared for advertising, that pages carry no other company's trackers, and that a privacy signal changes nothing.",
        decisionRefs: [5679, 4388],
        productTruthRefs: ["bounded-contexts/public-presence/docs/landing-page-analytics.md:5"],
        openQuestions: [
          "Whether any current practice constitutes a 'sale' or 'sharing' under CCPA/CPRA or another state law is a counsel judgment. The text says we do neither, which is the owner's statement of today's practice.",
          "No Global Privacy Control or opt-out-preference-signal handling is implemented in the product today; if counsel concludes a signal-honouring obligation applies at launch, that is a new fixed-scope product issue, not a drafting change.",
          "Whether the 'Do Not Sell or Share My Personal Information' link obligation applies, and where it must appear, is a counsel judgment tied to the sale/share conclusion.",
        ],
        assumptions: [
          {
            assertion:
              "The shipped landing-page analytics bridge adds no vendor SDK, vendor cookie, or third-party script to the page.",
            evidenceRef: "bounded-contexts/public-presence/docs/landing-page-analytics.md:5",
          },
        ],
      },
    },
    {
      id: "cookies-and-analytics",
      title: "Cookies and browser storage",
      draftText: `We use our own cookies and browser storage only for these purposes:

| Purpose | What is stored |
| --- | --- |
| Signing in | Your session, the account you are using, and a guest checkout session. A session normally lasts up to 14 days. |
| Remembering things before you sign in | Your cart, sell list, saved lists, product alerts, listing drafts and reports |
| Preferences | Light or dark mode, and your time zone for up to a year |
| Work in progress | Recent searches, an unfinished review, a chosen sign-up method, short confirmation messages, and identifiers that let us finish an interrupted change |
| Speed and offline use | Styles, scripts, images and an offline page. We do not save the pages you visit. |

Pages for payments and payout setup load scripts from Stripe, which may use its own storage to process payments and prevent fraud. Stripe may collect information about your activity over time and across the different sites that use it, for example to detect fraud.

We measure visits with our own tools. Those records contain the page, the campaign tags and the page you came from, not your email address or account number. If you join the waitlist, we keep the campaign and referral details with your signup.

You can delete or block cookies in your browser. If you block the sign-in cookies, you cannot use an account.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote:
          "Disclose the derived first-party cookie set, the derived consumer browser-storage subjects, the provider-injected script surfaces, the consumer service-worker cache family, the provider-neutral analytics posture, and the UTM/referrer campaign attribution the campaign-start gate reads from this canonical source.",
        decisionRefs: [4388],
        productTruthRefs: [
          ...privacyProductTruthRefsForSection("cookies-and-analytics"),
          "bounded-contexts/auth/docs/security-lifetimes.md:13-25",
          "bounded-contexts/public-presence/docs/landing-page-analytics.md:3-7",
          "bounded-contexts/public-presence/docs/landing-page-analytics.md:27-34",
          "bounded-contexts/public-presence/features/waitlist/domain/common.ts:42-50",
        ],
        openQuestions: [
          "Not disclosed in the text (registration agreement): before activation, name the agreement kept in chase_sets_registration_consent for up to 30 minutes while a person finishes signing up through Google, Facebook or an emailed link.",
          "Cookie and tracking-technology classification (strictly necessary versus functional or analytics, and whether any consent banner or cookie-preference control is required in a launch jurisdiction) is a counsel judgment. Nothing in the derived inventory decides it.",
          "The provider-controlled storage that Stripe.js and Stripe Connect.js may set — its names, contents, durations, purposes, and cookie classification — is not entailed by Chase Sets source. It is a Stripe-documentation and counsel question, and the text states only that those scripts load and may use Stripe's own storage.",
          "Whether the marketplace service-worker cache is material to a privacy notice at all, and whether the paths it leaves to the network need describing, are counsel judgments. The text says which kinds of file it keeps and that visited pages are not saved.",
          "The Corten web framework, not Chase Sets source, sets __Host-corten-notice, corten-notice and corten-zone. The pilot evidence cites the Chase Sets calls that opt into them (redirect_with_notice and client_zone) beside a comment naming each value, so a Corten upgrade that renames them or changes their lifetimes must be checked against this section.",
          "(N9) Whether the operator-only browser-storage families — the Catalog primary-workbench working set in the catalog.primaryWorkbench.observationSelection. session-storage key family, and the Admin service-worker cache, which the Corten admin now registers as Corten's service worker (corten-pwa@deployables/corten-pilot/admin) in place of chase-sets-admin-pwa-v1 — belong in a consumer-facing notice is a counsel judgment. The first is derived and the second pilot-evidenced in the product-truth inventory; both are classified operator-only and deliberately kept out of the text above.",
          "(N8) Whether to retain the campaign-start gate's canonical-subject locator against this section, or replace it with a different mechanism once this Slice has proved it fail-closed, is an open follow-up rather than a drafting question.",
          "If a third-party analytics or advertising provider is ever added behind the provider-neutral event bridge, this section and the sale/share section must be re-reviewed before that provider ships.",
        ],
        assumptions: [
          {
            assertion:
              "The first-party cookie subjects, consumer browser-storage subjects, provider-injected script surfaces, and the marketplace CacheStorage family named above are derived by code shape from the Git-tracked production TypeScript partition, not from a hand-maintained list, and every derived subject is classified or fails closed.",
            evidenceRef:
              "bounded-contexts/public-presence/features/policies/integrations/privacy-product-truth-inventory.mjs; bounded-contexts/public-presence/features/policies/domain/privacy-policy-product-truth.ts",
          },
          {
            assertion:
              "Auth session and guest-checkout cookie lifetimes derive from the nine environment-tier security lifetimes, with a fourteen-day session default.",
            evidenceRef: "bounded-contexts/auth/docs/security-lifetimes.md:13-25",
          },
          {
            assertion:
              "The pinned Corten runtime sets the __Host-corten-notice cookie (Max-Age 60, HttpOnly, Secure, SameSite=Lax) and its corten-notice session-storage fallback when an app calls redirect_with_notice, and the corten-zone cookie (one year) when an app calls client_zone.",
            evidenceRef:
              "deployables/corten-pilot/platform/src/ui/appearance.rs; deployables/corten-pilot/marketplace/src/app.rs",
          },
        ],
      },
    },
    {
      id: "retention",
      title: "How long we keep it",
      draftText: `We keep personal information for as long as we need it for the purposes in section 2. Then we delete it or remove what identifies you. What decides the time is whether your account is open, whether an order, case or debt is unfinished, how long someone could bring a claim, and what tax and other laws require.

| Information | How long |
| --- | --- |
| Wallet and payment entries | As long as our financial records, tax duties or a dispute need them, including after your account closes. Mistakes are fixed with a new entry. |
| Orders, listings, cases and account records | While your account is open, and afterwards as long as needed for claims, tax, fraud prevention and the law |
| Buyer names and addresses from TCGplayer | Up to 90 days after we last read them |
| Item lines of settled eBay sales | 180 days after the sale |
| Survey answers | Comments and identifying details are masked after 365 days, unless we must keep them. A restricted recovery copy can remain. |
| Backups | Until the backup expires |`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote:
          "State the general retention rule, the periods the product applies (connected marketplaces and Customer Feedback) and how long financial records stay. Whether that is enough is a question for counsel.",
        decisionRefs: [4388],
        productTruthRefs: [
          "bounded-contexts/customer-feedback/features/privacy/domain/policy.ts:16-24",
          "bounded-contexts/customer-feedback/features/privacy/domain/policy.ts:55-105",
          "bounded-contexts/customer-feedback/docs/privacy-and-retention.md:9-19",
          "docs/adr/0020-wallet-adjustment-authority-and-balance-types.md:37-39",
        ],
        openQuestions: [
          "No platform-wide retention schedule exists for account, order, listing, analytics-log, or backup data (the Customer Feedback policy explicitly does not introduce one); whether per-category retention periods must be disclosed, and whether the current posture is sufficient, is a counsel judgment.",
          "The event-sourced stores retain original event bytes even after projection-level redaction, with backups holding pre-redaction bytes until encrypted backup expiry; counsel owns whether that residual-history posture needs disclosure language or product change.",
          "Whether stating the permanent Wallet-ledger posture satisfies state-law retention-disclosure requirements for financial records is a counsel judgment.",
        ],
        assumptions: [
          {
            assertion:
              "The Customer Feedback retention schedule (365/365/90/365-day redactions, 30-day and 24-hour deletions, 2,555-day audit retention) is the only shipped versioned retention schedule, and it is scoped to Customer Feedback data only.",
            evidenceRef:
              "bounded-contexts/customer-feedback/features/privacy/domain/policy.ts:16-24; bounded-contexts/customer-feedback/docs/privacy-and-retention.md:5",
          },
        ],
      },
    },
    {
      id: "privacy-rights-and-requests",
      title: "Your choices and rights",
      draftText: `**What you can ask for.** Wherever you live in the United States, you can ask us to:

- tell you whether we have personal information about you, and what it is;
- give you a copy in a common format you can use elsewhere;
- correct it; or
- delete it.

**How to ask.** Write to legal@chasesets.com, or to Chase Sets Limited, PO Box 164, Maize, KS 67101-0164. Say which of these you want.

**How we check who is asking.** We ask you to write from the email address on your account or order, or to confirm a message we send there. For a copy or a deletion we may ask for one more detail about your account. We use what you send only for this check. Someone else can ask for you if you give them signed permission. We may still confirm it with you.

**When we answer.** We answer within 45 days. If we need more time, we tell you why within those 45 days and take at most 45 days more. The first two requests in a year are free.

**When we may say no.** We may keep information that we need to finish an order, pay you, handle a dispute, prevent fraud, keep our service secure, show how we handled money, or follow the law. Some old records cannot be changed without damaging our financial history. If we keep something you asked us to delete, we tell you what kind of information it is and why, and we use it only for that reason.

**If you disagree.** Reply to our answer and ask us to look again. We answer in writing within 45 days and give our reasons. If the answer is still no, we tell you how to contact your state's attorney general. You can complain to them at any time.

**No penalty.** We do not treat you worse for using these rights.

**In your account.** You can see and change most of your information yourself, including your profile, addresses, notification settings and connected services.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote:
          "Say what people can ask for, how to ask, how we check who is asking, when we answer, when we may refuse and how to appeal. The operator handles requests by hand from the privacy mailbox.",
        decisionRefs: [5677, 5679, 8668, 10299, 4388],
        productTruthRefs: [
          "bounded-contexts/platform-operations/features/support-requests/domain/common.ts:5-30",
          "deployables/corten-pilot/marketplace/src/money.rs:213-225",
          "https://github.com/chase-sets/chase-sets/issues/8668#issuecomment-6043970242",
          "https://github.com/chase-sets/chase-sets/issues/10299#issuecomment-6883088071",
        ],
        openQuestions: [
          "Access, copies, correction and deletion are promised everywhere in the United States but are done by hand from the mailbox. Nothing tracks the 45-day answer.",
          "Which rights apply in which launch states, the verification standard per request type, authorized-agent handling, response timing, and any appeal path are counsel judgments. The text states the owner's choices.",
          "The shipped Support Request flow types are order-centric (product-not-received, return-request, payment-problem, and similar); no dedicated privacy-request flow type or self-service data-export surface exists today. If counsel requires a dedicated intake or export mechanism at launch, that is a new fixed-scope product issue.",
          "Internally, redaction machinery exists only for Customer Feedback data; fulfilling account-wide deletion requests has no shipped end-to-end mechanism and needs counsel-guided product work before rights language promises it.",
          "Todd selected legal@chasesets.com for contract notices, arbitration opt-outs and privacy requests on 2026-10-07, and confirmed receipt on 2026-11-14 (selection and receipt records cited in productTruthRefs). The general support contact is unchanged.",
        ],
        assumptions: [
          {
            assertion:
              "Account holders can already see their itemized Wallet ledger, payouts, and payout readiness in the account money area without filing a request.",
            evidenceRef: "deployables/corten-pilot/marketplace/src/money.rs:213-225",
          },
        ],
      },
    },
    {
      id: "automated-decisionmaking-technology",
      title: "Automated checks",
      draftText: `Some checks run automatically:

- Sign-up can require an invitation and can refuse throwaway email services.
- Set rules decide how long a sale's money is pending. They look at the seller's record, reviews, the order's value and signs of risk, such as accounts that share a payment method or address.
- A support case can end with a published outcome if a deadline passes.
- A listing that several people report can be hidden until a person has looked at it.

Stripe makes its own decisions about identity checks and payment fraud. If one of our automated checks affects you, contact [support](https://chasesets.com/contact) and a person will look at it.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote:
          "List the automated checks the product makes and promise that a person looks at one that affects you. Whether the CPPA rules on automated decisions apply is a question for counsel.",
        decisionRefs: [5679, 4388],
        productTruthRefs: [
          "bounded-contexts/auth/support/api-support/registration-gates.ts:4-25",
          "bounded-contexts/settlement/features/wallets/domain/clearance-policy.ts:5-18",
          "bounded-contexts/settlement/features/wallets/integrations/account-risk-source/account-risk-source-projection.ts:8-53",
          "docs/adr/0020-wallet-adjustment-authority-and-balance-types.md:65-66",
          "bounded-contexts/platform-operations/features/support-requests/domain/common.ts:74-79",
          "docs/adr/0006-stripe-connect-custom-account-experience.md:54",
        ],
        openQuestions: [
          "Disposable-email screening only logs by default (bounded-contexts/auth/support/api-support/registration-gates.ts:4-25). The text says sign-up can refuse such an address, which the enforcing setting does.",
          "ADMT applicability to Chase Sets, the classification of the surfaces above under the ADMT definitions, and any resulting pre-use notice, opt-out, or access obligations are counsel judgments. The text makes no statement about those rules.",
          "Card scanning (#4929) and any capability-registry work remain unshipped; if they ship before counsel review completes, this section must be redrafted before publication.",
        ],
        assumptions: [
          {
            assertion:
              "The CCPA updates rulemaking (including the ADMT regulations) became effective January 1, 2026, and the ADMT compliance obligation for in-scope businesses begins January 1, 2027.",
            evidenceRef:
              "official CPPA sources per issue #5689: https://cppa.ca.gov/announcements/2025/20250923.html and https://cppa.ca.gov/regulations/ccpa_updates.html",
          },
          {
            assertion:
              "No card-scanning or image-recognition decision surface exists in the codebase; issue #4929 remains unshipped.",
            evidenceRef: "issue #4929 (open)",
          },
        ],
      },
    },
    {
      id: "children",
      title: "Children",
      draftText: `Chase Sets is for people who are 18 or older. We do not direct it to children, and we do not knowingly collect personal information from anyone under 18. If you think a child has given us information, write to legal@chasesets.com. If we learn that we hold information from a child under 13, we delete it and close the account. The law may require us to keep a record of an order.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote: "State that the service is for adults and what happens if a child's information turns up.",
        decisionRefs: [5679, 4388],
        productTruthRefs: [
          "bounded-contexts/public-presence/features/policies/domain/terms-of-service.ts#minimum-age",
          "bounded-contexts/auth/features/registration/ui/register-page.tsx:67-73,137-195,419-584",
        ],
        openQuestions: [
          "Children's-privacy language, including any COPPA applicability conclusion and the learn-and-delete commitment the text makes, is a counsel judgment.",
          "Registration has no enforced age gate (no date-of-birth or age attestation is collected); the same gap is flagged in the Terms of Service eligibility subject as a possible pre-launch product decision.",
        ],
        assumptions: [
          {
            assertion:
              "The Terms of Service require account holders to be at least 18; registration collects no age or date-of-birth field.",
            evidenceRef:
              "bounded-contexts/public-presence/features/policies/domain/terms-of-service.ts#minimum-age; bounded-contexts/auth/features/registration/ui/register-page.tsx:67-73,137-195,419-584",
          },
        ],
      },
    },
    {
      id: "security",
      title: "Security",
      draftText: `We use technical and organizational measures to protect personal information, such as encrypted connections, limited staff access and records of sensitive actions. No system is completely secure. If a breach affects your information, we tell you and the authorities as the law requires.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote: "Describe the protective measures in general terms and promise breach notices as the law requires.",
        decisionRefs: [4388],
        productTruthRefs: ["bounded-contexts/auth/docs/security-lifetimes.md:13-25"],
        openQuestions: ["Counsel should confirm the breach-notice sentence against each state's law."],
        assumptions: [],
      },
    },
    {
      id: "state-supplements",
      title: "State information",
      draftText: `**All states.** Section 8 applies to you in every state, including states whose privacy law does not cover a business of our size.

**California.** Section 1 lists the categories of information we collect and their sources, section 2 our purposes, section 4 who receives them and section 7 how long we keep them. In the past 12 months we have not sold personal information or shared it for cross-context behavioral advertising. We use sensitive information only to provide and secure the service.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote:
          "Apply the rights section in every state and point California readers to the matching sections. The states follow the ratified #5678 rollout scope, which the metadata carries.",
        decisionRefs: [5678, 5679, 4388],
        productTruthRefs: [],
        openQuestions: [
          "Which of the ratified #5678 rollout jurisdictions (US, all 50 states + DC) need state-specific supplements, and what those supplements say, are counsel judgments. The text has one only for California.",
          "The category/source/purpose/recipient table format for California, and any state-specific defined-term usage, are counsel judgments; the data-categories, purposes, and recipients sections above are the product-truth inputs for that table.",
        ],
        assumptions: [],
      },
    },
    {
      id: "changes-to-this-policy",
      title: "Changes to this policy",
      draftText: `We publish each version with its number and date. If a change is important, we tell you by email or in your account before it takes effect. If we want to use information we already have in a way that is materially different from what we told you, we ask for your agreement first.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote: "Say how a new version is published and when agreement is asked for.",
        decisionRefs: [4388],
        productTruthRefs: [],
        openQuestions: ["No email or account notice announces an important change today; the operator must send it."],
        assumptions: [],
      },
    },
    {
      id: "contact",
      title: "Contact",
      draftText: `For privacy questions and requests, write to legal@chasesets.com or to Chase Sets Limited, PO Box 164, Maize, KS 67101-0164, US.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote: "Give the address for privacy questions and requests.",
        decisionRefs: [5677, 5678, 5679, 8668, 10299, 4388],
        productTruthRefs: [
          "bounded-contexts/public-presence/features/policies/domain/policy-registry.ts:25-33",
          "https://github.com/chase-sets/chase-sets/issues/8668#issuecomment-6043970242",
          "https://github.com/chase-sets/chase-sets/issues/10299#issuecomment-6883088071",
        ],
        openQuestions: [
          "E-SIGN and INFORM Consumers Act conclusions from the #5685 discovery remain counsel-owned; whether INFORM verification or disclosure duties change what this notice must say about seller information is part of the #5679 engagement (E-SIGN capture itself is #5900).",
          "Todd selected legal@chasesets.com for contract notices, arbitration opt-outs and privacy requests on 2026-10-07, and confirmed receipt on 2026-11-14 (selection and receipt records cited in productTruthRefs). The general support contact is unchanged.",
        ],
        assumptions: [
          {
            assertion:
              "Chase Sets Limited (Wichita/Kansas; PO Box 164, Maize, KS 67101-0164 US) is the contracting entity.",
            evidenceRef: "issue #5677 (decision recorded 2026-07-18)",
          },
        ],
      },
    },
  ],
};

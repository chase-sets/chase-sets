//! The screen's views. Each component's stylesheet (and the recovery script) is next to it in
//! `views/`; `static/style.css` has the element defaults and the shell's frame.
use corten::{
    Component,
    http::{StatusCode, Uri},
    prelude::*,
};
use corten_ui::{Toast, Toaster};
use platform::{
    section::{BackHeader, PageHeader, Section},
    surface::Surface,
    theme,
    ui::{
        badge::Badge,
        button::{Button, ButtonSize, ButtonVariant},
        empty_state::EmptyState,
        phone_summary::PhoneSummary,
        recovery_state::RecoveryState,
        toasts::Toasts,
    },
};

use crate::{
    app::url,
    auth::{Session, Viewer},
    cart::CartScreen,
    clock::Clock,
    form::LocationInput,
    locations::Screen,
    recovery::{Check, Status},
    restock::RestockScreen,
    text::{CartMsg, Msg, Pilot, Restock},
};

mod account_frame;
mod account_home_page;
mod account_page;
mod add_funds_page;
mod address_page;
mod agents_page;
mod batch_documents_page;
mod bulk_cart_sheet;
mod bulk_reprice_page;
mod cart_item;
mod channels_page;
mod check_details_page;
mod checkout_page;
mod checkout_start_page;
mod command_center_page;
mod consents_page;
mod correct_card_page;
mod decision_card;
mod desk_page;
mod form_fields;
mod game_page;
mod guest_claim_page;
mod imports_page;
mod inventory_item_page;
mod inventory_page;
mod item_detail;
mod item_tile;
mod left_out;
mod listing_differences_page;
mod listing_evidence;
mod listing_new_page;
mod listing_page;
mod listing_recovery_notice;
mod location_card;
mod market_following;
mod market_nav;
mod money_page;
mod notification_page;
mod offer_matches_page;
mod order_page;
mod order_review_page;
mod packing_page;
mod packing_slips_page;
mod pager;
mod payment_methods_page;
mod payment_page;
mod payment_start_page;
mod payout_setup_page;
mod photo_checks;
mod pick_page;
mod place_lines;
mod postage_page;
mod pricing_health_page;
mod printing_line;
mod product_options;
mod recommendations_page;
mod record_card;
mod recovery;
mod repricing_editor;
mod repricing_page;
mod return_label_page;
mod review_card;
mod reviews_page;
mod save_dialog;
mod search_page;
mod security_page;
mod sell_checkout_page;
mod sell_list_page;
mod seller_listing_page;
mod seller_listings_page;
mod sessions_page;
mod set_page;
mod set_tiles;
mod ship_to_page;
mod shipment_page;
mod shipping_setup_page;
mod sign_in_page;
mod sku_review_page;
mod stock_intake_page;
mod stripe_paper;
mod submitted_offers_page;
mod support_list_page;
mod support_page;
mod take_home_line;
mod team_page;
mod turnaround_page;
mod unlisted_stock_page;
mod withdraw_page;

pub use account_frame::{AccountHeader, to_account};
pub use account_home_page::AccountHomePage;
pub use account_page::{AccountListingsId, AccountPage, FeedbackId, ReviewId, account_live_parts};
pub use add_funds_page::{AddFundsPage, FundingContent, FundingPage};
pub use address_page::AddressPage;
pub use agents_page::{AgentConsentPage, AgentPage, AgentsPage};
pub use batch_documents_page::{BatchDocumentsPage, LabelRowId};
pub use bulk_cart_sheet::BulkCartSheet;
pub use bulk_reprice_page::{BulkRepricePage, bulk_reprice_part};
pub use cart_item::{
    AttemptBanner, CartHeading, CartIssue, CartItem, CartList, CartNotice, CartStack, ChangedSummary, CheckoutLink, EmptyCart,
    OrderSummary,
};
pub(crate) use channels_page::provider_word;
pub use channels_page::{
    AutomaticSalesId, AutomaticSalesPanel, ChannelConnectionPage, ChannelPublicationPage, ChannelPublicationsPage, ChannelsPage,
    ChannelsPending, EbayCheckPanel, EbayGonePage, EbayLabelsPage, EbayMatchesPage, EbayNewListingsPage, EbayPage,
    EbayPhotosPage, EbaySalesId, EbaySalesPanel, EbayStockPage, EbayStockResultsId, ExtensionPairingId, ExtensionPairingPanel,
    OrdersToCheckId, OrdersToCheckPanel,
};
pub use check_details_page::CheckDetailsPage;
pub use checkout_page::{BuyConfirmationPage, CheckoutPage, CheckoutRecovery};
pub use checkout_start_page::CheckoutStartPage;
pub use command_center_page::CommandCenterPage;
pub use consents_page::ConsentsPage;
pub use correct_card_page::CorrectCardPage;
pub use decision_card::{Decided, DecisionCard, DecisionDraft, DecisionList, NoDecisions, RestockForm, WriteOffForm};
pub use desk_page::DeskPage;
pub use form_fields::FormFields;
pub use game_page::GamePage;
pub use guest_claim_page::GuestClaimPage;
pub(crate) use guest_claim_page::title as guest_claim_title;
pub use imports_page::ImportsPage;
pub use inventory_item_page::{InventoryItemPage, ItemSaleId, refused_stock};
pub use inventory_page::{CreateItemForm, InventoryPage, SaleForm, refused_item};
pub use item_detail::{
    ItemDetail, breadcrumb_json_ld, item_live_parts, item_page, item_picture, product_json_ld, purchase_limit,
};
pub use listing_differences_page::ListingDifferencesPage;
pub use listing_new_page::{ListingAccessRequired, NewListingPage, NewListingParts};
pub use listing_page::{
    ListingGone, ListingNotice, ListingPage, fulfillment, grouped, listing_json_ld, listing_live_parts, listing_price, unbuyable,
};
pub use listing_recovery_notice::ListingRecoveryNotice;
pub use location_card::{ArchiveForm, CreateForm, LocationCard, UpdateForm};
pub use market_following::{AutomaticPricesId, MarketFollowing};
pub use market_nav::{CartBadge, MarketNav, MarketPhoneNav};
pub use money_page::{MoneyPage, PayoutPage, PayoutPreparing};
pub use notification_page::{AlertsSection, FeedSection, NotificationPage, PreferenceSwitch, ProductAlertsId};
pub use offer_matches_page::{AtOrderLimit, OfferMatchPage, OfferMatchesPage, offer_matches_live_parts};
pub use order_page::{OrderList, OrderPage};
pub use order_review_page::OrderReviewPage;
pub use packing_page::{PackingLineId, PackingPage, PackingParts};
pub use packing_slips_page::PackingSlipsPage;
pub use payment_methods_page::PaymentMethodsPage;
pub use payment_page::{NoticeNext, PaymentContent, PaymentNotice, PaymentPage, PaymentWatch};
pub use payment_start_page::{PaymentStartHeld, PaymentStartMissing, PaymentStartPage};
pub use payout_setup_page::{PayoutSetupAccessRequired, PayoutSetupPage};
pub use photo_checks::PhotoChecks;
pub use pick_page::{PickNotice, PickPage};
pub use place_lines::PlaceLines;
pub use platform::fold::Fold;
pub use postage_page::{PostagePage, dollars, trim_ounces};
pub use pricing_health_page::PricingHealthPage;
pub use recommendations_page::{RecommendationsPage, recommendations_notice, recommendations_part};
pub use record_card::{RecordCard, RecordList};
pub use recovery::{Notice, Recovery, WriteForm, handlers};
pub use repricing_editor::ReviseSection;
pub use repricing_page::{
    RepricingEditorSection, RepricingPage, RepricingPolicyCatchingUp, RepricingPolicyPage, repricing_dry_run_part,
};
pub use return_label_page::ReturnLabelPage;
pub use review_card::unsettled;
pub use reviews_page::{ReviewAnchorId, ReviewPage, ReviewPreparing, ReviewsPage};
pub use save_dialog::SaveDialog;
pub use search_page::{LoadMore, ResultCard, ResultMarket, ResultRows, ResultsId, SearchPage};
pub use security_page::SecurityPage;
pub use sell_checkout_page::{SellCheckoutPage, SellConfirmationPage, confirmation_words};
pub use sell_list_page::SellListPage;
pub(crate) use sell_list_page::status as sell_list_status;
pub use seller_listing_page::{ListingPreparing, SellerListingPage};
pub use seller_listings_page::{SellerListingsPage, seller_listings_live_parts};
pub use sessions_page::{SessionPage, SessionsPage};
pub use set_page::{SetPage, name as set_name};
pub use ship_to_page::ShipToPage;
pub use shipment_page::{SalePending, ShipmentList, ShipmentPage};
pub use shipping_setup_page::ShippingSetupPage;
pub use sign_in_page::{AccountSelectPage, InvitePage, LinkFailed, LinkTerms, RegisterPage, SignInPage, VerifyEmailPage};
pub use sku_review_page::SkuReviewPage;
pub use stock_intake_page::{StockIntakePage, StockIntakeReview};
pub use submitted_offers_page::{SubmittedOfferPage, SubmittedOfferPreparing, SubmittedOffersPage, submitted_offers_live_parts};
pub use support_list_page::SupportListPage;
pub use support_page::{SupportPage, SupportPending};
pub use take_home_line::TakeHomeLine;
pub use team_page::TeamPage;
pub use turnaround_page::TurnaroundPage;
pub use unlisted_stock_page::UnlistedStockPage;
pub use withdraw_page::WithdrawPage;

/// Every component with a stylesheet or a script that pages in both areas render, tokens first.
/// The kit's `Stack` is most screens' columns, its `Badge` every screen's status and tag and its
/// `EmptyState` what any list says with nothing in it, so they are here rather than in each area's list.
/// Any address can fail, so the error page's `RecoveryState` and its `Button` are here too, and the
/// offline page draws it. `Card`,
/// `Alert` and `Field` are what most account and seller pages are made of, and the account's own page
/// (`ACCOUNT_HOME`) is in no area to list them.
pub const COMPONENTS: &[Component] = &[
    theme::TOKENS,
    theme::PageCanvas,
    platform::ui::motion::Motion,
    platform::ui::motion::page::COMPONENT,
    platform::ui::appearance::AppearanceSheet,
    platform::ui::appearance::handlers::COMPONENT,
    platform::numeric_value::NumericValue,
    platform::heading::PageTitle,
    platform::ink_foil::FoilPanel,
    theme::BrandFoilText,
    platform::brand_mark::BrandMark,
    platform::ui::stack::Stack,
    platform::ui::icon::Icon,
    platform::ui::missing_picture::MissingPicture,
    platform::ui::missing_picture::lost::COMPONENT,
    Button,
    Badge,
    platform::ui::chip::Chip,
    platform::ui::card::Card,
    platform::ui::alert::Alert,
    platform::callout::Callout,
    EmptyState,
    platform::ui::field::Field,
    RecoveryState,
    platform::ui::orientation::OrientationRail,
    platform::ui::input::Input,
    platform::ui::input_group::InputGroup,
    platform::search::SearchBox,
    platform::unit_box::UnitBox,
    printing_line::PrintingLine,
    Surface,
    MarketNav,
    market_nav::header::COMPONENT,
    Section,
    Toasts,
    Toaster,
];

/// The inventory screens' components (`/account/inventory`), the import page's too.
/// The inventory list uses Create listing's catalog picker script, and corten-ui's handler that
/// makes Record sale's dialog modal.
pub const INVENTORY: &[Component] = &[
    Recovery,
    handlers::COMPONENT,
    Fold,
    platform::ui::select::Select,
    platform::ui::textarea::Textarea,
    RecordCard,
    PlaceLines,
    LocationCard,
    DecisionCard,
    InventoryPage,
    InventoryItemPage,
    ImportsPage,
    SkuReviewPage,
    StockIntakePage,
    UnlistedStockPage,
    crate::ledger::LedgerPage,
    listing_new_page::handlers::COMPONENT,
    corten_ui::dialog::COMPONENT,
];

/// The cart's components (`/account/cart`), and checkout start's page, which a guest's Check out
/// draws when it cannot start (`checkout_start::cart_as_guest`).
pub const CART: &[Component] =
    &[CartItem, CheckoutStartPage, cart_item::handlers::COMPONENT, corten_ui::NumberField, platform::ui::stepper::Stepper];

/// The buy checkout page (`/checkout/buy/session/{id}`) and the script that says a changed field
/// needs its totals updated.
pub const CHECKOUT: &[Component] = &[
    CheckoutPage,
    left_out::LeftOut,
    stripe_paper::StripePaper,
    payment_page::stripe::COMPONENT,
    PhoneSummary,
    platform::ui::steps::Steps,
];

/// Checkout start's components (`/checkout/buy/readiness`).
pub const CHECKOUT_START: &[Component] = &[CheckoutStartPage];

/// The item page's components (`/items`): its stylesheet, the Sales tab's chart, the kit's
/// Stats for its figures, its Segmented for the rail's side and the chart's range, corten-ui's handler that makes Add to List's dialog modal when the
/// server draws it open, the analytics, and checkout start's page, which a guest's Buy now draws
/// when it cannot start (`checkout_start::buy_as_guest`).
pub const ITEM: &[Component] = &[
    platform::ui::motion::gesture::COMPONENT,
    listing_evidence::ListingEvidence,
    ItemDetail,
    item_detail::book_choices::COMPONENT,
    platform::chart::TimeSeries,
    platform::ui::stats::Stats,
    platform::ui::segmented::Segmented,
    corten_ui::dialog::COMPONENT,
    item_detail::analytics::COMPONENT,
    CheckoutStartPage,
];

/// Search's components (the home page, `/search`, `/categories`, and `/sets` for its tiles): its
/// stylesheet and the tile every item is offered as (the item page's More like this too), the script that applies a filter as it changes, the analytics a result's click
/// sends, the kit's `VisuallyHidden` (search's hidden heading and legends, and the item page's
/// chart summary), Add to List's dialog and Add matching products to Buy Cart's sheet with
/// corten-ui's handler that makes each modal. In
/// `App::components`, since the home page is outside every area. The search page draws Add to
/// List's dialog empty, and a result's Add to List fills it with a patch from the item's handler
/// (`POST /items/{slug}`).
pub const SEARCH: &[Component] = &[
    platform::ui::motion::gesture::COMPONENT,
    item_tile::ItemTile,
    set_tiles::SetTiles,
    SearchPage,
    search_page::handlers::COMPONENT,
    item_detail::analytics::COMPONENT,
    platform::ui::visually_hidden::VisuallyHidden,
    SaveDialog,
    BulkCartSheet,
    corten_ui::dialog::COMPONENT,
];

/// A game's page (`/games`). Its items are search's tiles and its sets the home page's, both in `App::components`.
pub const GAME: &[Component] = &[GamePage];

/// A set's page (`/sets`). Its items are search's tiles (`ItemCards`), in `App::components`.
pub const SET: &[Component] = &[platform::ui::segmented::Segmented, SetPage];

/// An account's public page (`/accounts`): its stylesheet, what its reviews are drawn with, and
/// corten-ui's handler that makes a refused Report review's dialog modal.
pub const ACCOUNT: &[Component] = &[
    platform::ui::segmented::Segmented,
    platform::ui::meter::Meter,
    platform::ui::select::Select,
    platform::ui::textarea::Textarea,
    platform::ui::dialog::Dialog,
    corten_ui::dialog::COMPONENT,
    review_card::ReviewCard,
    pager::Pager,
    AccountPage,
];

/// The account's own page (`/account`). Its prefix holds every other `/account/..` area, and a page
/// under nested areas links each one's stylesheet, so an area of its own would put this on every
/// account page as one more request: it is in `App::components` instead (todd-skelton/corten#239).
pub const ACCOUNT_HOME: &[Component] = &[FormFields, AccountHeader, AccountHomePage];

/// The notification center (`/account/notifications`).
pub const NOTIFICATIONS: &[Component] =
    &[platform::ui::segmented::Segmented, platform::ui::dialog::Dialog, RecordCard, NotificationPage];

/// The account's shipping addresses (`/account/shipping-addresses`): its cards, folds
/// and dialog. No script: each address's Remove opens its dialog with `command="show-modal"`.
pub const ADDRESSES: &[Component] = &[
    platform::ui::select::Select,
    platform::ui::textarea::Textarea,
    platform::ui::checkbox::Checkbox,
    platform::ui::dialog::Dialog,
    RecordCard,
    PlaceLines,
    Fold,
    AddressPage,
];

/// The user's security page (`/account/security`), with corten-ui's Copy for a new secret and the passkey
/// step's script. A key's dialogs open with `command="show-modal"`, which needs no script.
pub const SECURITY: &[Component] =
    &[platform::ui::dialog::Dialog, RecordCard, SecurityPage, corten_ui::CopyButton, platform::auth::passkey::COMPONENT];

/// The account's team (`/account/team`): its people and invitations, a card each, and the folds their
/// forms are in. Each dialog opens with `command="show-modal"`, which needs no script.
pub const TEAM: &[Component] = &[platform::ui::select::Select, platform::ui::dialog::Dialog, RecordCard, Fold, TeamPage];
/// The user's agreements (`/account/consents`), a card each.
pub const CONSENTS: &[Component] = &[platform::ui::dialog::Dialog, platform::ui::checkbox::Checkbox, RecordCard];
/// The account's reviews (`/account/reviews`, `/received`, `/written` and a review's own page):
/// their stylesheet, what a review is drawn with, and corten-ui's handler that makes a refused Report
/// review's dialog modal.
pub const REVIEWS: &[Component] = &[
    platform::ui::segmented::Segmented,
    platform::ui::meter::Meter,
    platform::ui::select::Select,
    platform::ui::textarea::Textarea,
    platform::ui::dialog::Dialog,
    corten_ui::dialog::COMPONENT,
    review_card::ReviewCard,
    ReviewsPage,
];

/// The account's connected agents (`/account/agents` and a grant's page) and an agent's consent:
/// their stylesheet, the fold over how to connect one, and corten-ui's Copy for the connector URL and a new signing secret. Revoke
/// access's dialog opens with `command="show-modal"`, which needs no script.
pub const AGENTS: &[Component] = &[AgentsPage, Fold, corten_ui::CopyButton];
/// The user's sessions (`/account/sessions`): the list, a card each, and a session's page. Sign out's
/// dialog opens with `command="show-modal"`, which needs no script.
pub const SESSIONS: &[Component] =
    &[platform::ui::select::Select, platform::ui::dialog::Dialog, RecordCard, pager::Pager, SessionsPage];

/// Create listing's page and its script.
pub const NEW_LISTING: &[Component] = &[NewListingPage, listing_new_page::handlers::COMPONENT, Fold, PhotoChecks, TakeHomeLine];

/// The seller's listings (`/account/listings`): the list with its script, a listing's page, what
/// came of a change to either in the kit's alert and buttons, the folds and form parts a listing's
/// page draws, and Create listing's stylesheet for
/// its "Account access required" page (`ListingAccessRequired`).
pub const SELLER_LISTING: &[Component] = &[
    SellerListingsPage,
    seller_listings_page::handlers::COMPONENT,
    SellerListingPage,
    PhotoChecks,
    TakeHomeLine,
    ListingRecoveryNotice,
    Fold,
    platform::ui::dialog::Dialog,
    platform::ui::radio_group::RadioGroup,
    platform::ui::select::Select,
    NewListingPage,
];

/// The Sell List (`/account/sell-list`) and the Seller Desk's Offers & sell list (`/account/desk/offers`):
/// its stylesheet. No script: Decline selected's dialog opens with `command="show-modal"`.
pub const SELL_LIST: &[Component] = &[SellListPage, PhotoChecks, PhoneSummary];

/// Seller checkout (`/checkout/sell/session/{id}`) and its confirmation: their stylesheet. No script:
/// each saved detail folds its fields under a `<details>`.
pub const SELL_CHECKOUT: &[Component] = &[SellCheckoutPage, PhoneSummary];

/// The Seller Desk home (`/account/desk`).
pub const DESK: &[Component] = &[DeskPage, Fold, platform::ui::stats::Stats];

/// Channel sale proceeds turnaround by currency (`/account/desk/turnaround`).
pub const TURNAROUND: &[Component] = &[Fold, TurnaroundPage];

/// The Seller Desk's money page (`/account/desk/money`). A balance correction's breakdown is drawn
/// open (corten-ui's `dialog::modalClosedBy`).
pub const MONEY: &[Component] = &[MoneyPage, platform::ui::dialog::Dialog, platform::ui::stats::Stats];
/// Add funds (`/account/desk/money/add`), drawn with the money page's stylesheet, and its payment's page
/// with the payment page's, Stripe's step and the Stripe.js loader it imports.
pub const ADD_FUNDS: &[Component] = &[
    MoneyPage,
    PaymentPage,
    left_out::LeftOut,
    payment_page::PaymentEntry,
    stripe_paper::StripePaper,
    payment_page::stripe::COMPONENT,
];
/// Withdraw to card (`/account/desk/money/withdraw`), drawn with the money page's stylesheet.
pub const WITHDRAW: &[Component] = &[MoneyPage];
/// A payout's page (`/account/desk/payouts/{id}`), with its status timeline in the kit's `Steps`.
pub const PAYOUT: &[Component] = &[MoneyPage, platform::ui::steps::Steps];
/// Seller shipping setup's (`/sell/shipping-setup`): its page and the kit's form parts.
pub const SHIPPING_SETUP: &[Component] = &[ShippingSetupPage, platform::ui::select::Select];

/// Payout setup (`/account/desk/settings`), with Stripe's Connect components and the Stripe.js
/// module their script's URL comes from.
pub const PAYOUT_SETUP: &[Component] = &[PayoutSetupPage, payout_setup_page::ConnectSurface, payment_page::stripe::COMPONENT];
/// A buyer's payment, with Stripe's step and the Stripe.js loader it imports, and starting a payment
/// for the buyer's orders (`/account/payments/new`, no script).
pub const PAYMENT: &[Component] = &[
    PaymentPage,
    left_out::LeftOut,
    payment_page::PaymentEntry,
    stripe_paper::StripePaper,
    payment_page::stripe::COMPONENT,
    PaymentStartPage,
    PhoneSummary,
    Fold,
];
/// A guest's payment: the same.
pub const GUEST_PAYMENT: &[Component] = PAYMENT;
/// Save this order (`/checkout/claim/{id}`): the payment page's stylesheet, which the claim's view
/// draws with, and the passkey step's script, which its passkey uses.
pub const GUEST_CLAIM: &[Component] = &[PaymentPage, Fold, platform::auth::passkey::COMPONENT];

/// The account's saved payment methods (`/account/payment-methods`), with Add's secure step and the
/// Stripe.js loader it imports.
pub const PAYMENT_METHODS: &[Component] = &[
    platform::ui::dialog::Dialog,
    RecordCard,
    PaymentMethodsPage,
    payment_methods_page::PaymentSetup,
    stripe_paper::StripePaper,
    payment_page::stripe::COMPONENT,
];

/// The account's support (`/account/support`) and a Support Request's participant page
/// (`/account/support/{id}`), with corten-ui's `CheckboxGroup` on the affected items and
/// `RequiredWhen` on a partial refund's amount; the handlers check both without a script.
pub const SUPPORT: &[Component] = &[
    Fold,
    SupportListPage,
    SupportPage,
    corten_ui::CheckboxGroup,
    corten_ui::RequiredWhen,
    platform::ui::checkboxes::Checkboxes,
];

/// The Seller Desk's repricing page (`/account/desk/repricing`), the script that applies an
/// editor's choice as it changes, and the kit's Stats for the preview's and activity's counts.
pub const REPRICING: &[Component] = &[RepricingPage, Fold, repricing_page::handlers::COMPONENT, platform::ui::stats::Stats];
/// The pricing recommendations (`/account/repricing`) and the kit's Stats for its signals.
pub const RECOMMENDATIONS: &[Component] = &[RecommendationsPage, platform::ui::stats::Stats];
/// Pricing health (`/account/desk/pricing-health`) and the kit it is drawn with: a check's figures, the
/// goals compared in a table, the question before a switch and the disclosures under them.
pub const PRICING_HEALTH: &[Component] = &[
    PricingHealthPage,
    Fold,
    platform::ui::dialog::Dialog,
    platform::ui::select::Select,
    platform::ui::stats::Stats,
    platform::ui::table::Table,
];
/// The channel screens (`/account/channels`), with the folds their forms and explanations are in and
/// the kit's Steps for a manual sync's and its Dialog for the question before unpairing.
pub const CHANNELS: &[Component] =
    &[ChannelsPage, ListingDifferencesPage, Fold, platform::ui::dialog::Dialog, platform::ui::steps::Steps];
/// Bulk reprice (`/account/bulk-reprice`) and the kit's Stats for its job's counts.
pub const BULK_REPRICE: &[Component] = &[BulkRepricePage, platform::ui::stats::Stats];

/// The seller's offer matches (`/account/offers/matches`), the list and a match's page, and the kit's
/// notices, figures and empty list.
pub const OFFER_MATCHES: &[Component] = &[OfferMatchesPage, platform::ui::stats::Stats];
/// The buyer's offers (`/account/offers/submitted`) and one offer's page, a card each, with their
/// automatic prices. Each dialog opens with `command="show-modal"`, which needs no script.
pub const SUBMITTED_OFFERS: &[Component] = &[
    platform::ui::checkbox::Checkbox,
    platform::ui::dialog::Dialog,
    RecordCard,
    Fold,
    SubmittedOffersPage,
    submitted_offers_page::handlers::COMPONENT,
    MarketFollowing,
];

/// The account's orders (`/account/purchases` and `/account/sales`), with the kit's figures, notices and the
/// dialog that asks before one is cancelled, and what the sales earned.
pub const ORDERS: &[Component] = &[
    platform::ui::stats::Stats,
    Fold,
    platform::ui::checkbox::Checkbox,
    platform::ui::textarea::Textarea,
    review_card::ReviewCard,
    pager::Pager,
    OrderPage,
    OrderReviewPage,
    order_review_page::draft::COMPONENT,
    crate::order_history::HistoryPage,
    crate::sale_earnings::EarningsPage,
    platform::ui::dialog::Dialog,
];
/// The buyer's shipment pages (Fulfillment's).
pub const SHIPMENTS: &[Component] = &[
    ShipmentPage,
    Fold,
    platform::ui::accordion::Accordion,
    platform::ui::select::Select,
    platform::ui::steps::Steps,
    platform::ui::textarea::Textarea,
];
/// The seller's: the command center, a shipment's page, the packing page with its script, which
/// the command center and the shipment page's Start packing form also use, and the packing slips
/// with Print's. Not the buyer's, whose pages never pack.
pub const SALE_SHIPMENTS: &[Component] = &[
    CommandCenterPage,
    PickPage,
    PostagePage,
    ShipToPage,
    ReturnLabelPage,
    crate::postage_settings::PostageSettingsPage,
    BatchDocumentsPage,
    Fold,
    platform::ui::table::Table,
    ShipmentPage,
    platform::ui::accordion::Accordion,
    platform::ui::select::Select,
    platform::ui::textarea::Textarea,
    PackingPage,
    platform::ui::steps::Steps,
    platform::ui::progress::Progress,
    packing_page::handlers::COMPONENT,
    corten_ui::CopyButton,
    PackingSlipsPage,
    corten_ui::PrintButton,
];

/// A listing's public page (`/listings`), and checkout start's page, which a guest's Buy now draws
/// when it cannot start (`checkout_start::buy_as_guest`).
pub const LISTING: &[Component] =
    &[ListingPage, listing_evidence::ListingEvidence, Fold, platform::ui::motion::gesture::COMPONENT, CheckoutStartPage];

/// Signing in's pages (`/sign-in`, `/account/select`): the sign-in page's stylesheet and the
/// passkey step's script.
pub const SIGN_IN: &[Component] =
    &[platform::ui::segmented::Segmented, platform::ui::checkbox::Checkbox, SignInPage, platform::auth::passkey::COMPONENT];

/// Creating an account (`/register`) and accepting an invitation (`/invite`): the sign-in page's
/// stylesheet, which they share, the passkey step's script, and the registration's analytics.
pub const REGISTER: &[Component] = &[
    platform::ui::segmented::Segmented,
    platform::ui::checkbox::Checkbox,
    SignInPage,
    platform::auth::passkey::COMPONENT,
    sign_in_page::analytics::COMPONENT,
];

/// A form's values and what is wrong with them.
#[derive(Clone, Debug)]
pub struct Draft {
    pub input: LocationInput,
    pub errors: Errors,
}

impl Draft {
    pub fn new(input: LocationInput) -> Self {
        Draft { input, errors: Errors::new() }
    }
}

/// Which form a refused write posted.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Which {
    Create,
    Update(String),
    Archive(String),
}

/// What a refused write puts in place of the page's defaults: its form and its status.
#[derive(Default)]
pub struct Forms {
    pub status: Option<Status>,
    pub draft: Option<(Which, Draft)>,
}

/// The address Catalog gives an item that has neither a picture nor a fallback of its own
/// (catalog-seed's `defaultProductImageUrl`). Still served, for what already names it; the pages
/// draw `MissingPicture` in its place.
pub const DEFAULT_PRODUCT_IMAGE: &str = "/fake-cdn/assets/product-image-placeholder.svg";

/// A product's picture on marketplace's origin, or none when the address is blank or stands for a
/// picture that does not exist.
pub fn product_picture(url: Option<&str>) -> Option<String> {
    url.filter(|url| !url.trim().is_empty() && !url.ends_with(DEFAULT_PRODUCT_IMAGE)).map(on_marketplace)
}

/// A link to a marketplace page outside the pilot.
pub fn marketplace(path: &str) -> Option<Uri> {
    format!("{}{path}", crate::app::marketplace_origin()).parse().ok()
}

/// A site-relative address the API returns (a picture, a page) on marketplace's origin, where it
/// resolves, with its fragment (`#feedback`; a `Uri` has none); an absolute one as it is.
pub fn on_marketplace(path: &str) -> String {
    if !path.starts_with('/') {
        return path.to_owned();
    }
    let (path, fragment) = path.split_once('#').map_or((path, None), |(path, fragment)| (path, Some(fragment)));
    match (marketplace(path), fragment) {
        (Some(uri), Some(fragment)) => format!("{uri}#{fragment}"),
        (Some(uri), None) => uri.to_string(),
        (None, _) => String::new(),
    }
}

/// A page of the public site: a policy, a help article or the contact page. The marketplace's own
/// origin answers those with a 404. `tests/public_links.rs` checks that each `path` is one it has.
pub fn on_public(path: &str) -> String {
    format!("{}{path}", crate::app::public_origin())
}

/// A `srcset` whose addresses are each put on marketplace's origin (`on_marketplace`).
pub fn srcset_on_marketplace(srcset: &str) -> String {
    srcset
        .split(',')
        .map(str::trim)
        .filter(|c| !c.is_empty())
        .map(|candidate| match candidate.split_once(char::is_whitespace) {
            Some((url, descriptor)) => format!("{} {}", on_marketplace(url), descriptor.trim()),
            None => on_marketplace(candidate),
        })
        .collect::<Vec<_>>()
        .join(", ")
}

/// The document around every page: marketplace's shell (the top bar, the account menu and the
/// phone's bottom bar) and the user's color mode, `title`, the page's own `head` tags
/// (description, canonical, social, JSON-LD, `ReadAgain`) and the page (`children`). A client
/// navigation gets only the title, the head tags and `<main>`'s children. `viewer` is the handler's
/// `Caller` (none for a visitor, who gets the visitor's shell); the cart's count is the layout
/// read's (`crate::chrome::CartCount`), which Corten draws in the shell.
#[component]
pub fn Layout<'a, H: Render, C: Render>(
    req: &'a Req,
    viewer: Option<&'a Viewer>,
    title: &'a str,
    head: H,
    children: C,
) -> impl Document + 'a {
    html! {
        <Frame req={req} viewer={viewer} shell={true} title={title} head={head}>{children}</Frame>
    }
}

/// The whole site's crawler rule, ahead of a page's own head: `noindex,nofollow` when the site may
/// not be indexed (marketplace's root layout, whatever the page), nothing when it may.
#[component]
pub fn SiteRobots(indexed: bool) -> impl Render {
    html! {
        if !indexed {
            <meta name="robots" content="noindex,nofollow">
        }
    }
}

/// Where the shell's skip link moves focus: the page's `<main>`.
#[derive(Id)]
pub struct MainContentId;

#[derive(Id)]
struct SellerTabsId;

/// `Layout`'s document, with the shell (`shell`) or without it: for a page that cannot say who is
/// asking, the offline page (the same for everyone; marketplace serves it outside its layout) and
/// a session the API could not read, where a visitor's Sign in would be wrong.
///
/// Outside `<main>` is corten-ui's toaster, kept by a navigation: it shows a redirect's notice
/// (`req.notice()`) and says a `data-patch` submit that got no answer (`corten:error`), so a
/// write that did not go through is never silent.
#[component]
pub fn Frame<'a, H: Render, C: Render>(
    req: &'a Req,
    viewer: Option<&'a Viewer>,
    shell: bool,
    title: &'a str,
    head: H,
    children: C,
) -> impl Document + 'a {
    let p: Pilot = req.t();
    // The service worker installs a single offline document for every visitor.
    let account = viewer.filter(|v| !v.guest()).map(|v| v.presentation);
    let choice = if req.is_current(&crate::app::url::offline::Offline, false) {
        platform::session::ColorMode::VISITOR_DEFAULT
    } else {
        account.map_or_else(|| platform::session::ColorMode::of(req), |p| p.color_mode)
    };
    let theme = choice.theme();
    html! {
        <!DOCTYPE html>
        <html lang={req.lang()} data-theme={theme} data-color-mode={choice.as_str()}>
            <head>
                <meta charset="utf-8">
                <meta name="viewport" content="width=device-width, initial-scale=1">
                <link
                    rel="preload"
                    as="font"
                    type="font/woff2"
                    crossorigin
                    href={req.asset(crate::app::Static::FONTS_IBM_PLEX_SANS_LATIN_400_NORMAL_WOFF2)}
                >
                <link rel="stylesheet" href={req.asset(crate::app::Static::FONTS_CSS)}>
                <link rel="stylesheet" href={req.asset(crate::app::Static::STYLE_CSS)}>
                <link rel="stylesheet" media="print" href={req.asset(crate::app::Static::PRINT_CSS)}>
                <title>{title}</title>
                <SiteRobots indexed={crate::app::site_indexing()} />
                {head}
                <Corten />
                <script type="module" src={req.asset(crate::app::Static::APP_JS)}></script>
            </head>
            <body
                class={theme::PageCanvas {}}
                data-shell={shell}
                data-reduced-motion={account.and_then(|p| p.motion_override())}
            >
                if shell {
                    <MarketNav p={p} req={req} viewer={viewer} />
                }
                <main
                    class={platform::ui::motion::PageTransition {}}
                    id={MainContentId}
                    tabindex="-1"
                    on:connect={platform::ui::motion::page::mount(target, signal)}
                >
                    {children}
                </main>
                if shell {
                    <MarketPhoneNav p={p} req={req} viewer={viewer} />
                }
                // Context changes with the page. The buyer's cart badge is a
                // layout read and must survive outside the replaced content.
                <div page id={SellerTabsId}>
                    if shell { <market_nav::SellerShortcuts p={p} req={req} viewer={viewer} /> }
                </div>
                <platform::ui::missing_picture::LostPictures words={p.shell_picture_lost()} />
                <Toasts>
                    <Toaster
                        close={p.shell_toast_close()}
                        seconds={5}
                        toast={Toast { message: req.notice(), failed: false }}
                        failed={p.shell_not_sent()}
                    />
                </Toasts>
            </body>
        </html>
    }
}

/// The page for a failed request, in the layout (`App::error_page`), for who is asking: a member's
/// shell and theme, a visitor's shell, and no shell when the session could not be read. Under
/// `corten dev` it shows the error; Corten sends it with `X-Robots-Tag: noindex`. Corten starts the
/// layout's reads for a failure the request is at fault for, a handler's `Refused` too, so the
/// cart's count is drawn as on every other page.
pub async fn error_page(failure: Failure, req: Req, session: Option<Caller<Session>>) -> HtmlResult {
    let p: Pilot = req.t();
    let read = platform::session::Asked::repeatable(&req);
    let server_error = failure.status().is_server_error();
    // Each case is named, so a case Corten adds stops this compiling.
    let (title, text) = match &failure {
        Failure::NotFound => (p.error_not_found_title(), p.error_not_found()),
        Failure::Refused { .. } | Failure::CrossSite => (p.error_forbidden_title(), p.error_forbidden()),
        Failure::Failed { status, .. } if *status == StatusCode::FORBIDDEN => (p.error_forbidden_title(), p.error_forbidden()),
        // The request did not arrive whole before the deadline (a 408 under `corten::serve`): an
        // upload whose connection stopped sending.
        Failure::Failed { status, .. } if *status == StatusCode::REQUEST_TIMEOUT => {
            (p.error_not_received_title(), p.error_not_received())
        }
        // The platform API could not say whose the session is (`Refused::unavailable`).
        Failure::Unidentified { .. } => (p.error_unidentified_title(), p.error_unidentified()),
        // A form Corten could not read (a submit key that is not one, a field of the wrong kind):
        // the page that sent it no longer matches what the server reads.
        Failure::Rejected { status, .. } if *status == StatusCode::UNPROCESSABLE_ENTITY => {
            (p.error_failed_title(), p.check_attempt())
        }
        // A write that got no answer may have gone through: say so, and do not invite another.
        _ if server_error && !read => (p.error_failed_title(), p.error_unconfirmed()),
        Failure::WrongMethod
        | Failure::UnknownMethod
        | Failure::Rejected { .. }
        | Failure::Failed { .. }
        | Failure::Panicked { .. }
        | Failure::TimedOut
        | Failure::Offline => (p.error_failed_title(), if server_error { p.error_failed() } else { p.error_not_completed() }),
    };
    let detail = failure.detail().map(str::to_owned);
    let viewer = session.as_ref().and_then(|Caller(session)| session.viewer());
    // An account refused the seller's listings may not manage listings: marketplace's "Account
    // access required" page (`AccountAccessRequiredPage`), back to the page asked for.
    if let (Failure::Refused { .. }, Some(viewer)) = (&failure, viewer)
        && (req.path() == "/account/listings" || req.path().starts_with("/account/listings/"))
    {
        let t: crate::text::ListingNewMsg = req.t();
        let back = req.path().to_owned();
        return req.page(html! {
            <Layout req={&req} viewer={Some(viewer)} title={t.route_account_access_required_title()} head="">
                <ListingAccessRequired t={t} back={&back} />
            </Layout>
        });
    }
    // A support case nobody can show them (none with that number, or one that is another account's)
    // is said as that, with the way back to their own cases. The status stays Not found.
    let case = failure.status() == StatusCode::NOT_FOUND
        && req.path().starts_with("/account/support/")
        && viewer.is_some_and(|viewer| viewer.actor.can(crate::app::SUPPORT_VIEW));
    let (title, text) = if case { (p.error_case_not_found_title(), p.error_case_not_found()) } else { (title, text) };
    // Who is asking is unknown when the session could not be read: no shell, not a visitor's.
    let shell = !matches!(failure, Failure::Unidentified { .. });
    let retry = (read && server_error).then(|| p.error_retry());
    // Browse is the second choice beside Try again, and the only one without it.
    let variant = if retry.is_some() { ButtonVariant::Outline } else { ButtonVariant::Primary };
    let browse = url::Search { terms: Default::default() };
    req.page(html! {
        <Frame req={&req} viewer={viewer} shell={shell} title={title} head="">
            <RecoveryState title={title} text={text} brand={(!shell).then(|| p.shell_brand())} retry={retry}>
                if case {
                    <a class={Button { variant, size: ButtonSize::Md }} href={url::SupportList::default()}>
                        {p.error_case_back()}
                    </a>
                } else if shell {
                    <a class={Button { variant, size: ButtonSize::Md }} href={browse}>{p.error_browse()}</a>
                }
            </RecoveryState>
            if let Some(detail) = &detail {
                <pre>{detail}</pre>
            }
        </Frame>
    })
}

/// A page that could not be drawn: its title and what to do.
pub fn failed<'a>(title: &'a str, text: &'a str) -> impl Render + 'a {
    html! {
        <RecoveryState title={title} text={text} brand={None} retry={None}>{""}</RecoveryState>
    }
}

/// The page: what the last write did, a way to add a location and every location.
pub fn page<'a>(
    t: Msg,
    p: Pilot,
    viewer: &'a Viewer,
    screen: &'a Screen,
    again: &'a url::Locations,
    forms: Forms,
) -> impl Render + 'a {
    let enabled = screen.status.writes();
    let (which, posted) = match forms.draft {
        Some((which, draft)) => (Some(which), Some(draft)),
        None => (None, None),
    };
    let draft_for = |form: Which, fresh: &dyn Fn() -> LocationInput| match (&which, &posted) {
        (Some(w), Some(d)) if *w == form => d.clone(),
        _ => Draft::new(fresh()),
    };
    let create = draft_for(Which::Create, &LocationInput::blank);
    let cards: Vec<_> = screen
        .locations
        .iter()
        .map(|location| {
            let id = &location.storage_location_id;
            let update = draft_for(Which::Update(id.clone()), &|| LocationInput::of(location));
            let archive = draft_for(Which::Archive(id.clone()), &|| LocationInput::of(location));
            (location, update, archive)
        })
        .collect();
    html! {
        <BackHeader
            href={&url::Inventory::default().href()}
            back={t.page_back_to_inventory()}
            title={t.page_storage_locations()}
            description={t.page_map_seller_defined_storage_areas_to()}
        />
        <Recovery
            t={t}
            viewer={viewer}
            status={&screen.status}
            check={&again.check}
            again={&again.href()}
            list={&url::Locations::default().href()}
        />
        if screen.pending {
            <Notice text={p.load_pending()} />
        }
        // The first location is the only thing to do here; after that, adding one more is not.
        <Fold
            title={t.page_create_location()}
            note={None}
            open={(cards.is_empty() && !screen.pending) || !create.errors.is_empty()}
        >
            <CreateForm t={t} p={p} viewer={viewer} draft={&create} enabled={enabled} />
        </Fold>
        if !cards.is_empty() {
            <RecordList id="your-locations" title={t.page_current_locations()} about={None}>
                for (location, update, archive) in &cards {
                    <LocationCard
                        t={t}
                        p={p}
                        viewer={viewer}
                        location={location}
                        update={update}
                        archive={archive}
                        enabled={enabled}
                    />
                }
            </RecordList>
        }
    }
}

/// A refused write's patch: its form again, and a status that settles the posted attempt.
#[component]
pub fn Refused<'a>(t: Msg, p: Pilot, viewer: &'a Viewer, write: &'a Which, draft: &'a Draft, status: &'a Status) -> impl Patch {
    let (list, check) = (url::Locations::default().href(), Check::default());
    html! {
        <Recovery t={t} viewer={viewer} status={status} check={&check} again={&list} list={&list} />
        match write {
            Which::Create => { <CreateForm t={t} p={p} viewer={viewer} draft={draft} enabled /> }
            Which::Update(id) => { <UpdateForm t={t} p={p} viewer={viewer} id={id.as_str()} draft={draft} enabled /> }
            Which::Archive(id) => { <ArchiveForm t={t} p={p} viewer={viewer} id={id.as_str()} draft={draft} enabled /> }
        }
    }
}

/// A refused restock decision: its form, drawn again with a new attempt, and the status that
/// settles the posted one.
#[derive(Clone)]
pub struct Posted {
    pub status: Status,
    pub which: Decided,
    pub draft: DecisionDraft,
}

/// The restock decisions page: what the last write did, and every pending decision.
#[allow(clippy::too_many_arguments)]
pub fn restock_page<'a>(
    clock: Clock,
    t: Restock,
    m: Msg,
    p: Pilot,
    viewer: &'a Viewer,
    screen: &'a RestockScreen,
    again: &'a url::Restock,
    posted: Option<Posted>,
) -> impl Render + 'a {
    let enabled = screen.status.writes();
    let draft_for = |form: Decided, version: u64| match &posted {
        Some(posted) if posted.which == form => posted.draft.clone(),
        _ => DecisionDraft::new(version),
    };
    let cards: Vec<_> = screen
        .decisions
        .iter()
        .map(|decision| {
            let id = &decision.decision_id;
            let restock = draft_for(Decided::Restock(id.clone()), decision.version);
            let write_off = draft_for(Decided::WriteOff(id.clone()), decision.version);
            (decision, restock, write_off)
        })
        .collect();
    html! {
        <BackHeader
            href={&url::Inventory::default().href()}
            back={t.queue_back_to_inventory()}
            title={t.queue_title()}
            description={t.queue_description()}
        />
        <Recovery
            t={m}
            viewer={viewer}
            status={&screen.status}
            check={&again.check}
            again={&again.href()}
            list={&url::Restock::default().href()}
        />
        if screen.pending {
            <Notice text={p.load_restock_pending()} />
        }
        <Section title={t.queue_pending()}>
            if cards.is_empty() && !screen.pending {
                <NoDecisions t={t} />
            } else {
                <DecisionList>
                    for (decision, restock, write_off) in &cards {
                        <DecisionCard
                            t={t}
                            clock={clock}
                            m={m}
                            viewer={viewer}
                            decision={decision}
                            restock={restock}
                            write_off={write_off}
                            enabled={enabled}
                        />
                    }
                </DecisionList>
            }
        </Section>
    }
}

/// A refused restock decision's patch: its form again, and a status that settles the attempt.
#[component]
pub fn RefusedDecision<'a>(
    t: Restock,
    m: Msg,
    viewer: &'a Viewer,
    which: &'a Decided,
    draft: &'a DecisionDraft,
    status: &'a Status,
) -> impl Patch {
    let (list, check) = (url::Restock::default().href(), Check::default());
    html! {
        <Recovery t={m} viewer={viewer} status={status} check={&check} again={&list} list={&list} />
        match which {
            Decided::Restock(id) => { <RestockForm t={t} m={m} viewer={viewer} id={id.as_str()} draft={draft} enabled /> }
            Decided::WriteOff(id) => { <WriteOffForm t={t} m={m} viewer={viewer} id={id.as_str()} draft={draft} enabled /> }
        }
    }
}

/// The cart page (marketplace's `CheckoutCartPage`): its one notice, the lines, the totals and
/// the checkout bar, or the empty cart.
pub fn cart_page<'a>(t: CartMsg, p: Pilot, screen: &'a CartScreen, notice: Option<&'a crate::cart::Notice>) -> impl Render + 'a {
    use crate::cart::Notice as Said;
    let paused = matches!(notice, Some(Said::Attempt(a)) if a.pauses());
    let unsaved = matches!(notice, Some(Said::Attempt(_)));
    let readiness = screen.readiness.as_ref();
    let money = |m: Option<&crate::api::Money>| match m {
        Some(m) => cart_item::money(t, &m.amount, &m.currency),
        None => platform::numeric_value::MoneyDisplay::Fallback(t.page_priced_at_checkout().to_owned()),
    };
    let savings = money(readiness.and_then(|r| r.savings.as_ref()));
    let needs_review = readiness.is_some() && !screen.lines.is_empty() && !screen.ready();
    let blocked = readiness.map_or(0, |r| r.blocked_line_count);
    let offered = screen.offered();
    let offered_seller = offered.and_then(|o| {
        o.seller_display_name.as_deref().filter(|name| !name.trim().is_empty()).map(|name| crate::cart::Seller::of(name, o))
    });
    let offer_title = match &offered_seller {
        Some(seller) => t
            .page_optimization_switch_to_seller_title(crate::text::cart_msg::PageOptimizationSwitchToSellerTitle {
                savings: savings.text(),
                seller: seller.name,
            })
            .to_string(),
        None => t.page_optimization_available_title(savings.text()).to_string(),
    };
    let lower_price = readiness.and_then(|r| r.accepted.as_ref()).filter(|_| screen.offer());
    let search = cart_item::link("/search");
    html! {
        if screen.pending || screen.lines.is_empty() {
            <PageHeader eyebrow="" title={t.page_your_cart()} description={t.page_simple_cart_description()} />
        } else {
            <CartHeading t={t} search={&search} />
        }
        match notice {
            Some(Said::Checkout(issue)) => { <CartIssue title={t.page_checkout_issue()} text={issue} /> }
            Some(Said::Attempt(attempt)) => { <AttemptBanner t={t} notice={attempt} /> }
            None => {}
        }
        if screen.pending {
            <CartNotice title={t.page_cart_update_refreshing()} warning={false}>
                if screen.adding {
                    <p role="status">{t.route_adding_item_description()}</p>
                } else {
                    <p role="status">{t.route_cart_pending_fresh_write()}</p>
                }
                <p><CheckoutLink href={&url::Cart::default().href()} label={t.page_refresh_cart()} primary={false} /></p>
            </CartNotice>
        } else if screen.lines.is_empty() {
            <EmptyCart t={t} missing={screen.missing} />
        } else {
            <CartStack>
                <cart_item::CartReview>
                    if needs_review {
                        <CartNotice title={t.page_fulfillment_needs_review()} warning>
                            if blocked == 1 {
                                <p>{t.page_fulfillment_needs_review_description_one()}</p>
                            } else {
                                <p>{t.page_fulfillment_needs_review_description_many(blocked)}</p>
                            }
                        </CartNotice>
                    } else if !paused && screen.offer() && matches!(screen.delivery, crate::cart::Delivery::Plain) {
                        <cart_item::SavingsOffer
                            title={&offer_title}
                            description={t.page_optimization_available_description()}
                            t={t}
                            snapshot={lower_price}
                            seller={offered_seller.as_ref()}
                        />
                    }
                    <CartList>
                        for line in &screen.lines {
                            <CartItem t={t} p={p} line={line} paused={paused} unsaved={unsaved} />
                        }
                    </CartList>
                </cart_item::CartReview>
                <OrderSummary t={t} screen={screen} paused={paused} document />
            </CartStack>
        }
    }
}

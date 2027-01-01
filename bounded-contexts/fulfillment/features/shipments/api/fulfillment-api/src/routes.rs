//! The routes themselves: who may call each, and the read or the change behind it. `api.ts` and the
//! route files it mounts.

use crate::{
    NAME,
    changes::{self, Step},
    channel_labels::Labels,
    command_center, evidence,
    evidence_upload::{self, Keeping},
    intake, label_check, label_purchase,
    label_review::{self, Carrier},
    labels::{self, Act},
    operator, packages, pick_session,
    pick_sources::Sources,
    postage::{self, Postage},
    preferences, recovery, return_labels, returns,
    setup::{self, Owner, acting_for},
    ship_to::{self, ShipTo},
    shipments::{self, Side},
    taking, unshipped,
    webhook::{self, Secret},
};
use chase_sets_api_mounts::{
    Access, Acting, Answer, Answering, Answers, Asked, Call, Caller, Context, Failed, Hosted,
    Mount, Projection, Refusals, Relayed, Rule, Setting, Subscription, Waits, coerce,
};
use chase_sets_easypost::{EasyPost, Mode};
use chase_sets_event_store::{
    Pool,
    room::{Most, changes_only_databases},
};
use chase_sets_object_storage::Bucket;
use chase_sets_payments_account_limits::Pools;
use chase_sets_support_evidence_pictures::{Able, BUCKET_SETTINGS, PICTURE_SETTINGS, bucket};
use http::{Method, StatusCode};
use std::sync::Arc;

pub(crate) const BOUGHT: &str = "/api/marketplace/account/shipments";
pub(crate) const ONE_BOUGHT: &str = "/api/marketplace/account/shipments/{id}";
pub(crate) const SOLD: &str = "/api/marketplace/account/sales/shipments";
const COMMAND_CENTER: &str = "/api/marketplace/account/sales/shipments/command-center";
const PACKING_SLIPS: &str = "/api/marketplace/account/sales/shipments/packing-slips";
pub(crate) const ONE_SOLD: &str = "/api/marketplace/account/sales/shipments/{id}";
const RECOVERY: &str = "/api/marketplace/account/sales/shipments/{id}/mutation-recovery";
pub(crate) const START: &str = "/api/marketplace/account/sales/shipments/{id}/packing/start";
const LINE: &str = "/api/marketplace/account/sales/shipments/{id}/packing/lines/{lineId}";
pub(crate) const PACK: &str = "/api/marketplace/account/sales/shipments/{id}/pack";
pub(crate) const BUY_LABEL: &str = "/api/marketplace/account/sales/shipments/{id}/label/purchase";
pub(crate) const VOID_LABEL: &str = "/api/marketplace/account/sales/shipments/{id}/label/void";
pub(crate) const DISPATCH: &str = "/api/marketplace/account/sales/shipments/{id}/dispatch";
pub(crate) const DELIVER: &str = "/api/marketplace/account/sales/shipments/{id}/deliver";
pub(crate) const EXCEPTION: &str = "/api/marketplace/account/sales/shipments/{id}/exception";
pub(crate) const CANCEL: &str = "/api/marketplace/account/sales/shipments/{id}/cancel";
pub(crate) const RETURN: &str = "/api/marketplace/account/sales/shipments/{id}/return";
const PICKS_READY: &str = "/api/marketplace/account/sales/channel-picks/ready";
const PICKS_SESSION: &str = "/api/marketplace/account/sales/channel-picks/session";
const PICKS_PREVIEW: &str = "/api/marketplace/account/sales/channel-picks/preview";
const POSTAGE_READY: &str = "/api/marketplace/account/sales/channel-postage/ready";
const POSTAGE_PREVIEW: &str = "/api/marketplace/account/sales/channel-postage/preview";
const POSTAGE_BUY: &str = "/api/marketplace/account/sales/channel-postage/buy";
const POSTAGE_CHECK: &str = "/api/marketplace/account/sales/channel-postage/check";
const POSTAGE_VOID: &str = "/api/marketplace/account/sales/channel-postage/void";
const POSTAGE_BATCH: &str = "/api/marketplace/account/sales/channel-postage/batch";
const POSTAGE_DROP: &str = "/api/marketplace/account/sales/channel-postage/drop";
const POSTAGE_DOCUMENTS: &str = "/api/marketplace/account/sales/channel-postage/documents";
const POSTAGE_LABELS: &str = "/api/marketplace/account/sales/channel-postage/labels";
const RETURN_LABEL: &str = "/api/marketplace/account/sales/channel-postage/return-label";
const RETURN_LABEL_FIND: &str = "/api/marketplace/account/sales/channel-postage/return-label/find";
const RETURN_LABEL_REVIEW: &str =
    "/api/marketplace/account/sales/channel-postage/return-label/review";
const RETURN_LABEL_BUY: &str = "/api/marketplace/account/sales/channel-postage/return-label/buy";
const RETURN_LABEL_CHECK: &str =
    "/api/marketplace/account/sales/channel-postage/return-label/check";
const RETURN_LABEL_VOID: &str = "/api/marketplace/account/sales/channel-postage/return-label/void";
const SHIP_TO: &str = "/api/marketplace/account/sales/channel-postage/ship-to";
const CORRECT_SHIP_TO: &str = "/api/marketplace/account/sales/channel-postage/ship-to/correct";
const PACK_PACKAGE: &str =
    "/api/marketplace/account/sales/channel-postage/packages/{packageId}/pack";
const SHIP_PACKAGES: &str = "/api/marketplace/account/sales/channel-postage/packages/ship";
const RETRY_TRACKING: &str = "/api/marketplace/account/sales/channel-postage/packages/{packageId}/write-back/{recordId}/retry";
pub(crate) const PREFERENCES: &str = "/api/marketplace/account/sales/channel-shipping-preferences";
const SETUP: &str = "/api/marketplace/account/seller-shipping-setup";
const GUEST_SETUP: &str = "/api/marketplace/guest/seller-shipping-setup";
pub(crate) const INTAKE: &str = "/api/marketplace/operations/return-intake";
pub(crate) const EXPECTED: &str = "/api/marketplace/operations/return-intake/resolve";
pub(crate) const COMPLETE: &str =
    "/api/marketplace/operations/return-intake/{returnShipmentId}/complete";
pub(crate) const UNNAMED: &str = "/api/marketplace/operations/return-intake/unidentified";
const PICTURES: &str = "/api/marketplace/operations/return-intake/evidence";
const PICTURE: &str = "/api/marketplace/operations/return-intake/evidence/{attachmentId}";
pub(crate) const CORRECTIONS: &str =
    "/api/marketplace/operations/return-intake/{returnShipmentId}/corrections";
pub(crate) const RECONCILE: &str =
    "/api/marketplace/operations/return-intake/unidentified/{unidentifiedPackageId}/reconcile";

const SUPPORT: &str = "/api/marketplace/operations/seller-shipping-support";
const SUPPORT_OF: &str = "/api/marketplace/operations/accounts/{accountId}/seller-shipping-support";
const UNSHIPPED: &str = "/api/marketplace/operations/accounts/{accountId}/unshipped-orders";
/// Where EasyPost reports.
const REPORTS: &str = "/api/fulfillment/provider/postage/webhooks";

const CATALOG: &str = "catalog";
const CHANNELS: &str = "channels";
const IDENTITY: &str = "identity";
const INVENTORY: &str = "inventory";
pub(crate) const ORDERING: &str = "ordering";
const PAYMENTS: &str = "payments";
pub(crate) const SETTLEMENT: &str = "settlement";
/// The databases behind the orders a seller may choose for a batch of labels.
pub(crate) const QUEUE_READS: [&str; 5] = [CATALOG, CHANNELS, INVENTORY, ORDERING, SETTLEMENT];
/// The list a guest sells from, which Checkout's server names.
const GUEST_LIST: &str = "x-checkout-anonymous-sell-list-id";
/// What the session of a guest who buys may do. No other session has it.
const GUEST: &str = "guest-checkout.manage";

/// What `context.json` names for one shipment of a sale, whose path takes its neighbours' as well.
const SHIPMENTS: Waits = Waits::On(&["fulfillment-shipment-projection"]);

const VIEW: Access = Access::Permission("fulfillment.view");
const WORDS: Refusals = Refusals {
    signed_out: Some("Authentication required."),
    forbidden: Some("Forbidden."),
};
/// What only those who work at a facility may see.
pub(crate) const TAKE_IN: Access = Access::Permission("return-intake.view");
/// What only they may change.
pub(crate) const TAKES_IN: Access = Access::Permission("return-intake.manage");
const INTAKE_WORDS: Refusals = Refusals {
    signed_out: Some("Authentication is required."),
    forbidden: Some("Return intake access is required."),
};
const NO_WORDS: Refusals = Refusals {
    signed_out: None,
    forbidden: None,
};

const fn rule(path: &'static str, access: Access, refusals: Refusals, waits: Waits) -> Rule {
    Rule {
        method: Method::GET,
        path,
        access,
        refusals,
        waits,
    }
}

const fn read(path: &'static str, waits: Waits) -> Rule {
    rule(path, VIEW, WORDS, waits)
}

/// A read that refuses for itself: it has something to say first, or a header on every answer.
const fn refusing(path: &'static str, waits: Waits) -> Rule {
    rule(path, Access::Optional, NO_WORDS, waits)
}

/// A change looks at stored events, so it waits for nothing. It refuses for itself: that of a shipment
/// looks for its key first, and the others have a header on every answer.
const fn change(method: Method, path: &'static str) -> Rule {
    Rule {
        method,
        path,
        access: Access::Optional,
        refusals: NO_WORDS,
        waits: Waits::None,
    }
}

const fn post(path: &'static str) -> Rule {
    change(Method::POST, path)
}

const fn intake_change(path: &'static str) -> Rule {
    Rule {
        method: Method::POST,
        path,
        access: TAKES_IN,
        refusals: INTAKE_WORDS,
        waits: Waits::None,
    }
}

/// Who may change a shipment, once the key of the change can be read.
pub(crate) static MANAGES: Rule = Rule {
    method: Method::POST,
    path: ONE_SOLD,
    access: Access::Permission("fulfillment.manage"),
    refusals: WORDS,
    waits: Waits::None,
};
/// Who may ask what became of a change, once its key can be read.
pub(crate) static RECOVERS: Rule = read(RECOVERY, SHIPMENTS);
/// Who may see what an account does with its channel orders, and who of them may change it.
static PREFERS: Rule = rule(PREFERENCES, VIEW, NO_WORDS, Waits::All);
static CHOOSES: Rule = Rule {
    method: Method::PUT,
    path: PREFERENCES,
    access: Access::Permission("fulfillment.manage"),
    refusals: NO_WORDS,
    waits: Waits::None,
};
/// What an operator of the platform holds besides the role. The owner of an account holds it too.
const CLOSES_ACCOUNTS: &str = "accounts.manage";

/// Each source a projection reads, with the version its checkpoint carries.
macro_rules! projections {
    ($($name:literal: $source:literal $version:literal;)+) => {
        &[$(Projection {
            context: NAME,
            name: $name,
            subscriptions: &[Subscription {
                source: $source,
                checkpoint: concat!($name, ":", $source, ":", $version),
            }],
        }),+]
    };
}

/// The routes of a facility's pictures that a host with these settings leaves to the TypeScript API: both without
/// a bucket, and the one that takes a picture without the program that draws it.
pub fn pictures_left(
    setting: impl Fn(&str) -> Option<String>,
) -> impl Iterator<Item = (Method, &'static str)> {
    let able = Able::of(setting);
    let routes = [
        (able.shows, Method::GET, PICTURE),
        (able.draws, Method::POST, PICTURES),
    ];
    let left = routes.into_iter().filter(|(is_able, ..)| !is_able);
    left.map(|(_, method, path)| (method, path))
}

pub static CONTEXT: Context = Context {
    mount: &Mount {
        name: NAME,
        rules: &[
            read(BOUGHT, Waits::All),
            read(ONE_BOUGHT, Waits::All),
            read(SOLD, Waits::All),
            read(COMMAND_CENTER, SHIPMENTS),
            read(PACKING_SLIPS, SHIPMENTS),
            read(ONE_SOLD, SHIPMENTS),
            refusing(RECOVERY, SHIPMENTS),
            post(START),
            post(LINE),
            post(PACK),
            post(BUY_LABEL),
            post(VOID_LABEL),
            post(DISPATCH),
            post(DELIVER),
            post(EXCEPTION),
            post(CANCEL),
            post(RETURN),
            refusing(PICKS_READY, Waits::All),
            post(PICKS_SESSION),
            post(PICKS_PREVIEW),
            post(POSTAGE_READY),
            post(POSTAGE_PREVIEW),
            post(POSTAGE_BUY),
            post(POSTAGE_CHECK),
            post(POSTAGE_VOID),
            post(POSTAGE_BATCH),
            post(POSTAGE_DROP),
            post(POSTAGE_DOCUMENTS),
            post(POSTAGE_LABELS),
            post(RETURN_LABEL),
            post(RETURN_LABEL_FIND),
            post(RETURN_LABEL_REVIEW),
            post(RETURN_LABEL_BUY),
            post(RETURN_LABEL_CHECK),
            post(RETURN_LABEL_VOID),
            post(SHIP_TO),
            post(CORRECT_SHIP_TO),
            post(PACK_PACKAGE),
            post(SHIP_PACKAGES),
            post(RETRY_TRACKING),
            refusing(PREFERENCES, Waits::All),
            change(Method::PUT, PREFERENCES),
            refusing(SETUP, Waits::All),
            change(Method::PUT, SETUP),
            rule(GUEST_SETUP, Access::Open, NO_WORDS, Waits::All),
            Rule {
                method: Method::PUT,
                path: GUEST_SETUP,
                access: Access::Open,
                refusals: NO_WORDS,
                waits: Waits::None,
            },
            post(SUPPORT),
            refusing(SUPPORT_OF, Waits::All),
            refusing(UNSHIPPED, Waits::All),
            rule(INTAKE, TAKE_IN, INTAKE_WORDS, Waits::All),
            rule(EXPECTED, TAKE_IN, INTAKE_WORDS, Waits::All),
            rule(PICTURE, TAKE_IN, INTAKE_WORDS, Waits::All),
            intake_change(PICTURES),
            intake_change(COMPLETE),
            intake_change(UNNAMED),
            intake_change(CORRECTIONS),
            intake_change(RECONCILE),
            // Its signature says who sends it.
            Rule {
                method: Method::POST,
                path: REPORTS,
                access: Access::Open,
                refusals: NO_WORDS,
                waits: Waits::None,
            },
        ],
        // A picture that is larger than this host reads, or may be.
        relayed: &[Relayed {
            method: Method::POST,
            path: PICTURES,
            asked: Some(Asked::Larger(Most::fixed(evidence_upload::LARGEST_FORM))),
        }],
        // In the order the TypeScript API runs them, which is how it names those that are behind.
        projections: projections! {
            "fulfillment-shipment-projection": "fulfillment" "v1";
            "fulfillment-shipment-transactional-email-projection": "fulfillment" "v1";
            "fulfillment-return-shipment-projection": "fulfillment" "v1";
            "fulfillment-channel-record-projection": "fulfillment" "v1";
            "fulfillment-account-projection": "identity" "v1";
            "fulfillment-order-group-admission-subscription": "ordering" "v1";
            "fulfillment-order-source-projection": "ordering" "v1";
            "fulfillment-payment-fraud-source-projection": "payments" "v1";
            "fulfillment-payment-dispute-source-projection": "payments" "v1";
            "fulfillment-support-return-source-projection": "platform-operations" "v2";
            "fulfillment-channel-observation-subscription": "channels" "v1";
            "fulfillment-channel-tracking-writeback-subscription": "channels" "v1";
        },
    },
    // For the cards and the places a pick list names, the orders a channel shows, who is an operator,
    // the postage policy in force, the wallet that a label which is not bought gives its money back to, and when
    // the money that was added to it can be spent.
    reads: &[
        CATALOG, CHANNELS, IDENTITY, INVENTORY, ORDERING, PAYMENTS, SETTLEMENT,
    ],
    settings: &SETTINGS,
    answers: |hosted| Arc::new(Routes::new(hosted)),
};

/// The secret key of the carrier's account. Nothing says it, in an answer or a log.
const EASYPOST_KEY: Setting = optional("EASYPOST_API_KEY");
const EASYPOST_MODE: Setting = optional("EASYPOST_MODE");
const EASYPOST_BASE: Setting = optional("EASYPOST_API_BASE_URL");
pub(crate) const EASYPOST: [Setting; 3] = [EASYPOST_KEY, EASYPOST_MODE, EASYPOST_BASE];
/// What the carrier signs its reports with. Nothing says it either.
const EASYPOST_SECRET: Setting = optional("EASYPOST_WEBHOOK_SECRET");
/// Whether labels for channel orders that cost money are sold here.
const LIVE_LABELS: Setting = optional("CHASE_SETS_LIVE_CHANNEL_LABELS_ENABLED");

/// The account at the carrier, where a facility's pictures are, and what draws them.
const SETTINGS: [Setting; 14] = {
    let [kind, bucket, region, endpoint, key, secret, style] = BUCKET_SETTINGS;
    let [maker, library] = PICTURE_SETTINGS;
    [
        EASYPOST_KEY,
        EASYPOST_MODE,
        EASYPOST_BASE,
        EASYPOST_SECRET,
        LIVE_LABELS,
        optional(kind),
        optional(bucket),
        optional(region),
        optional(endpoint),
        optional(key),
        optional(secret),
        optional(style),
        optional(maker),
        optional(library),
    ]
};

const fn optional(name: &'static str) -> Setting {
    Setting {
        name,
        is_needed: false,
    }
}

/// The account the environment names, or None where it names none that can be used.
pub(crate) fn account<'a>(setting: impl Fn(Setting) -> Option<&'a str>) -> Option<EasyPost> {
    let mode = Mode::named(setting(EASYPOST_MODE).unwrap_or("test"))?;
    EasyPost::new(setting(EASYPOST_KEY)?, setting(EASYPOST_BASE), mode)
}

/// `getBooleanEnv`. With a value that is neither, the TypeScript API does not start, and nothing is sold here.
fn is_on(value: Option<&str>) -> bool {
    let value = value.unwrap_or_default().to_lowercase();
    ["1", "true", "yes", "on"].contains(&value.as_str())
}

pub(crate) fn sources(hosted: &Hosted) -> Sources {
    Sources {
        channels: hosted.database(CHANNELS),
        catalog: hosted.database(CATALOG),
        inventory: hosted.database(INVENTORY),
        ordering: hosted.database(ORDERING),
    }
}

struct Routes {
    db: Pool,
    /// The account that labels are bought with, where this host has it.
    easypost: Option<EasyPost>,
    /// What that account's reports are signed with, where this host has it.
    secret: Option<Secret>,
    /// Labels for channel orders are sold with a real account too.
    is_live: bool,
    ordering: Pool,
    identity: Pool,
    settlement: Pool,
    payments: Pool,
    sources: Sources,
    /// Where a facility's pictures are.
    pictures: Option<Bucket>,
    /// What draws a new one and keeps it, where this host has all of that.
    keeping: Option<Keeping>,
}

impl Routes {
    fn new(hosted: &Hosted) -> Self {
        Self {
            db: hosted.database(NAME),
            easypost: account(|setting| hosted.setting(setting.name)),
            secret: hosted.setting(EASYPOST_SECRET.name).and_then(Secret::new),
            is_live: is_on(hosted.setting(LIVE_LABELS.name)),
            ordering: hosted.database(ORDERING),
            identity: hosted.database(IDENTITY),
            settlement: hosted.database(SETTLEMENT),
            payments: hosted.database(PAYMENTS),
            sources: sources(hosted),
            pictures: bucket(|name| hosted.setting(name)),
            keeping: Keeping::new(hosted),
        }
    }
}

impl Answers for Routes {
    /// A picture is drawn before it is kept.
    fn is_slow(&self, rule: &Rule) -> bool {
        rule.path == PICTURES
    }

    fn answer(self: Arc<Self>, rule: &'static Rule, call: Call) -> Answering {
        self.answer_acting(rule, call, None)
    }

    fn answer_acting(
        self: Arc<Self>,
        rule: &'static Rule,
        call: Call,
        acting: Option<Acting>,
    ) -> Answering {
        Box::pin(async move { self.handle(rule, call, acting).await })
    }
}

impl Routes {
    async fn handle(
        &self,
        rule: &Rule,
        call: Call,
        acting: Option<Acting>,
    ) -> Result<Answer, Failed> {
        let is_read = rule.method == Method::GET;
        // Without room for its rows a change is the TypeScript API's to answer, and not told as refused. A label is
        // bought or voided only after a commit, which rules that out. Prices for a review may be asked for twice.
        if !is_read {
            changes_only_databases();
        }
        match rule.path {
            PICKS_READY | PICKS_SESSION | PICKS_PREVIEW => {
                let answer = self.picks(rule, call, acting).await?;
                return Ok(if answer.is_relayed() {
                    answer
                } else {
                    preferences::private(answer)
                });
            }
            POSTAGE_READY | POSTAGE_PREVIEW | POSTAGE_BUY | POSTAGE_CHECK | POSTAGE_VOID
            | POSTAGE_BATCH | POSTAGE_DROP | POSTAGE_DOCUMENTS | POSTAGE_LABELS | RETURN_LABEL
            | RETURN_LABEL_FIND | RETURN_LABEL_REVIEW | RETURN_LABEL_BUY | RETURN_LABEL_CHECK
            | RETURN_LABEL_VOID | SHIP_TO | CORRECT_SHIP_TO => {
                let answer = self.postage(rule, call, acting).await?;
                return Ok(if answer.is_relayed() {
                    answer
                } else {
                    preferences::private(answer)
                });
            }
            PACK_PACKAGE | SHIP_PACKAGES | RETRY_TRACKING => {
                let answer = self.packages(rule, call).await;
                return answer.map(preferences::private);
            }
            PREFERENCES => {
                let answer = self.preferences(is_read, call).await;
                return answer.map(preferences::private);
            }
            SETUP | GUEST_SETUP => return Ok(self.setup(rule, call).await),
            SUPPORT => return Ok(self.change_support(call, acting).await),
            SUPPORT_OF => return Ok(self.support(call, acting).await),
            UNSHIPPED => {
                let answer = self.unshipped(call, acting).await;
                return answer.map(preferences::private);
            }
            RECOVERY => return self.recovery(call).await,
            CORRECTIONS => return intake::correct(&self.db, call).await,
            COMPLETE => return taking::complete(&self.db, self.pictures.as_ref(), call).await,
            UNNAMED => return taking::record(&self.db, self.pictures.as_ref(), call).await,
            PICTURES => return evidence_upload::keep(self.keeping.as_ref(), call).await,
            PICTURE => return evidence::picture(&self.db, self.pictures.as_ref(), call).await,
            RECONCILE => return intake::reconcile(&self.db, call).await,
            REPORTS => {
                let secret = self.easypost.as_ref().and(self.secret.as_ref());
                return webhook::hear(&self.db, secret, REPORTS, call).await;
            }
            _ if !is_read => return self.change(rule, call).await,
            _ => {}
        }
        let (db, query, id) = (&self.db, &call.query, call.params.get("id"));
        let account = &call.signed_in()?.account_id;
        match rule.path {
            BOUGHT => shipments::page(db, Side::Buyer, account, query).await,
            ONE_BOUGHT => shipments::single(db, Side::Buyer, account, id).await,
            SOLD => shipments::page(db, Side::Seller, account, query).await,
            COMMAND_CENTER => command_center::read(db, account).await,
            PACKING_SLIPS => shipments::packing_slips(db, account, query.get("shipmentIds")).await,
            ONE_SOLD => shipments::single(db, Side::Seller, account, id).await,
            INTAKE => returns::queue(db, query).await,
            EXPECTED => returns::resolve(db, query).await,
            _ => Err(unhandled()),
        }
    }

    /// A change of a shipment.
    async fn change(&self, rule: &Rule, call: Call) -> Result<Answer, Failed> {
        let key = match key(&call) {
            Ok(key) => key,
            Err(refused) => return Ok(refused),
        };
        if let Some(refused) = MANAGES.refuse(call.caller.as_ref()) {
            return Ok(refused);
        }
        let act = match rule.path {
            BUY_LABEL => Some(Act::Buy),
            VOID_LABEL => Some(Act::Void),
            _ => None,
        };
        if let Some(act) = act {
            return labels::make(&self.db, self.easypost.as_ref(), call, &key, act).await;
        }
        let step = match rule.path {
            START => Step::Start,
            LINE => Step::Line,
            PACK => Step::Pack,
            DISPATCH => Step::Dispatch,
            DELIVER => Step::Deliver,
            EXCEPTION => Step::Except,
            CANCEL => Step::Cancel,
            RETURN => Step::Return,
            _ => return Err(unhandled()),
        };
        changes::make(&self.db, call, &key, step).await
    }

    async fn recovery(&self, call: Call) -> Result<Answer, Failed> {
        let key = match key(&call) {
            Ok(key) => key,
            Err(refused) => return Ok(refused),
        };
        if let Some(refused) = RECOVERS.refuse(call.caller.as_ref()) {
            return Ok(refused);
        }
        let shipment = call.params.get("id");
        Ok(recovery::read(&self.db, call.signed_in()?, shipment, &key).await)
    }

    /// What a seller picks for their channel orders.
    async fn picks(
        &self,
        rule: &Rule,
        call: Call,
        acting: Option<Acting>,
    ) -> Result<Answer, Failed> {
        if let Some(refused) = PREFERS.refuse(call.caller.as_ref()) {
            return Ok(refused);
        }
        let (db, sources) = (&self.db, &self.sources);
        match rule.path {
            PICKS_READY => {
                let session = acting.and_then(|acting| acting.session_id);
                pick_session::ready(db, sources, call, session.as_deref()).await
            }
            PICKS_SESSION => {
                let forbids = |caller: &Caller| CHOOSES.refuse(Some(caller));
                pick_session::session(db, sources, call, forbids).await
            }
            PICKS_PREVIEW => pick_session::preview(db, sources, call).await,
            _ => Err(unhandled()),
        }
    }

    /// The batches of labels a seller bought for their channel orders, and the orders to choose for one.
    async fn postage(
        &self,
        rule: &Rule,
        call: Call,
        acting: Option<Acting>,
    ) -> Result<Answer, Failed> {
        let caller = call.caller.as_ref();
        let is_change = matches!(
            rule.path,
            POSTAGE_BUY
                | POSTAGE_CHECK
                | POSTAGE_VOID
                | POSTAGE_DROP
                | CORRECT_SHIP_TO
                | RETURN_LABEL_BUY
                | RETURN_LABEL_CHECK
                | RETURN_LABEL_VOID
        );
        let changes = || CHOOSES.refuse(caller).filter(|_| is_change);
        if let Some(refused) = PREFERS.refuse(caller).or_else(changes) {
            return Ok(refused);
        }
        let context = acting_for(call.signed_in()?, call.trace.clone());
        let sources = &self.sources;
        let labels = self.easypost.as_ref().map(|easypost| Labels {
            db: &self.db,
            settlement: &self.settlement,
            waits: Some(Pools {
                payments: &self.payments,
                identity: &self.identity,
            }),
            context: &context,
            commits: &call.commits,
            mode: easypost.mode().as_str(),
        });
        let step = match rule.path {
            POSTAGE_READY => postage::Step::Ready,
            POSTAGE_BATCH => postage::Step::Batch,
            POSTAGE_DROP => postage::Step::Drop,
            POSTAGE_DOCUMENTS => postage::Step::Documents,
            SHIP_TO | CORRECT_SHIP_TO => {
                let ship_to = labels.map(|labels| ShipTo { sources, labels });
                return ship_to::make(ship_to.as_ref(), call.body, is_change).await;
            }
            POSTAGE_PREVIEW | POSTAGE_BUY | POSTAGE_CHECK | POSTAGE_VOID | POSTAGE_LABELS
            | RETURN_LABEL | RETURN_LABEL_FIND | RETURN_LABEL_REVIEW | RETURN_LABEL_BUY
            | RETURN_LABEL_CHECK | RETURN_LABEL_VOID => {
                let postage = labels.map(|labels| Postage::new(sources, labels));
                let easypost = self.easypost.as_ref();
                let is_live = self.is_live;
                let carrier = easypost.map(|easypost| Carrier { easypost, is_live });
                let postage = postage.as_ref().zip(carrier);
                return match rule.path {
                    POSTAGE_BUY => label_purchase::make(postage, call.body).await,
                    POSTAGE_CHECK | POSTAGE_VOID => {
                        label_check::make(postage, call.body, rule.path == POSTAGE_VOID).await
                    }
                    POSTAGE_PREVIEW => label_review::make(postage, call.body).await,
                    POSTAGE_LABELS => crate::label_sheets::make(postage, call.body).await,
                    path => {
                        let step = match path {
                            RETURN_LABEL => return_labels::Step::Read,
                            RETURN_LABEL_FIND => return_labels::Step::Find,
                            RETURN_LABEL_REVIEW => return_labels::Step::Review,
                            RETURN_LABEL_BUY => return_labels::Step::Buy,
                            RETURN_LABEL_CHECK => return_labels::Step::Check,
                            _ => return_labels::Step::Void,
                        };
                        return_labels::make(postage, call.body, step).await
                    }
                };
            }
            _ => return Err(unhandled()),
        };
        let postage = labels.map(|labels| Postage::new(sources, labels));
        let session = acting.and_then(|acting| acting.session_id);
        postage::make(postage.as_ref(), call.body, session.as_deref(), step).await
    }

    /// Packs or sends off packages that have a label.
    async fn packages(&self, rule: &Rule, call: Call) -> Result<Answer, Failed> {
        let caller = call.caller.as_ref();
        if let Some(refused) = PREFERS.refuse(caller).or_else(|| CHOOSES.refuse(caller)) {
            return Ok(refused);
        }
        let step = match rule.path {
            PACK_PACKAGE => packages::Step::Pack,
            SHIP_PACKAGES => packages::Step::Ship,
            RETRY_TRACKING => packages::Step::Retry,
            _ => return Err(unhandled()),
        };
        packages::make(&self.db, call, step).await
    }

    async fn preferences(&self, is_read: bool, call: Call) -> Result<Answer, Failed> {
        let caller = call.caller.as_ref();
        let chooses = || CHOOSES.refuse(caller).filter(|_| !is_read);
        if let Some(refused) = PREFERS.refuse(caller).or_else(chooses) {
            return Ok(refused);
        }
        let (db, ordering) = (&self.db, &self.ordering);
        if is_read {
            preferences::read(db, ordering, &call.signed_in()?.account_id).await
        } else {
            preferences::save(db, ordering, call).await
        }
    }

    /// Reads or saves where a seller or a guest ships from.
    async fn setup(&self, rule: &Rule, call: Call) -> Answer {
        if !call.query.is_empty() {
            return setup::invalid();
        }
        let list = call.header(GUEST_LIST);
        let (owner, caller) = if rule.path == GUEST_SETUP {
            (list.as_deref().and_then(Owner::anonymous), None)
        } else {
            match call.caller.as_ref().filter(|caller| !caller.may(GUEST)) {
                Some(caller) => (Owner::account(&caller.account_id), Some(caller)),
                None => return setup::forbidden(),
            }
        };
        if rule.method == Method::GET {
            return setup::read(&self.db, owner).await;
        }
        let Some(owner) = owner else {
            return setup::invalid();
        };
        match call.body.read().await {
            Ok(body) => {
                let (db, commits) = (&self.db, &call.commits);
                setup::save(db, commits, owner, caller, call.trace, &body).await
            }
            Err(refused) => setup::unkept(refused),
        }
    }

    /// The operator who asks, or what is said to anybody else.
    async fn operator<'a>(
        &self,
        caller: Option<&'a Caller>,
        acting: Option<&'a Acting>,
    ) -> Result<(&'a Caller, &'a Acting), Answer> {
        let (caller, acting) = caller.zip(acting).ok_or_else(setup::forbidden)?;
        let admitted = operator::admit(&self.identity, caller, acting).await;
        admitted.map_err(setup::refused).map(|()| (caller, acting))
    }

    async fn support(&self, call: Call, acting: Option<Acting>) -> Answer {
        match self.operator(call.caller.as_ref(), acting.as_ref()).await {
            Ok(_) => setup::read_support(&self.db, call.params.get("accountId")).await,
            Err(refused) => refused,
        }
    }

    async fn change_support(&self, call: Call, acting: Option<Acting>) -> Answer {
        if call.caller.is_none() {
            return setup::forbidden();
        }
        let body = match call.body.read().await {
            Ok(body) => body,
            Err(refused) => return setup::unkept(refused),
        };
        let Some(body) = coerce::parse(&body) else {
            return setup::invalid();
        };
        let operator = self.operator(call.caller.as_ref(), acting.as_ref()).await;
        let (caller, acting) = match operator {
            Ok(operator) => operator,
            Err(refused) => return refused,
        };
        let (db, commits) = (&self.db, &call.commits);
        let membership = &acting.membership_id;
        setup::change_support(db, commits, caller, membership, call.trace, &body).await
    }

    async fn unshipped(&self, call: Call, acting: Option<Acting>) -> Result<Answer, Failed> {
        let Some(caller) = &call.caller else {
            let (status, code) = (StatusCode::UNAUTHORIZED, "authentication_required");
            return Ok(Answer::refused(status, code, None));
        };
        let is_operator = acting.is_some_and(|acting| acting.is_platform_admin());
        if !is_operator || !caller.may(CLOSES_ACCOUNTS) {
            let (status, code) = (StatusCode::FORBIDDEN, "authorization_forbidden");
            return Ok(Answer::refused(status, code, None));
        }
        unshipped::read(
            &self.db,
            &self.sources.channels,
            call.params.get("accountId"),
        )
        .await
    }
}

/// The key a change is sent with, or what is said without one that can be read.
fn key(call: &Call) -> Result<String, Answer> {
    let key = call.header("idempotency-key");
    key.filter(|key| recovery::is_key(key)).ok_or_else(|| {
        let (status, code) = (StatusCode::BAD_REQUEST, "invalid_idempotency_key");
        Answer::error(status, code, recovery::NO_KEY)
    })
}

fn unhandled() -> Failed {
    Failed("a rule has no handler".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_api_mounts::{Body, Commits, Limits, PLATFORM_ADMIN, Query};
    use http::{HeaderMap, HeaderValue};
    use serde_json::json;
    use std::time::Duration;

    const KEY: &str = "3f0c2a5e-1b7d-4c9a-8e21-0a1b2c3d4e5f";

    fn caller(permission: &'static str) -> Caller {
        Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            permissions: vec![permission],
        }
    }

    fn acting(role: &str) -> Acting {
        Acting {
            membership_id: "mbr_1".into(),
            role_key: role.into(),
            session_id: Some("ses_1".into()),
            withheld: Vec::new(),
            grant_id: None,
            signed_in_at: None,
            scopes: None,
        }
    }

    /// A body that a route reads as a whole request.
    fn body(path: &str) -> String {
        let origin = json!({
            "name": "Seller", "line1": "1 Main St", "city": "Austin", "state": "TX", "postalCode": "78701",
            "country": "US",
        });
        let body = match path {
            PREFERENCES => json!({
                "version": 0,
                "preferences": {
                    "maxLetterCards": 8, "envelopeWeightOunces": 0.4, "parcelPackingWeightOunces": 2,
                    "expeditedService": "Priority",
                },
            }),
            SETUP | GUEST_SETUP => json!({ "origin": origin, "labelPreference": "prepaid-label" }),
            _ => json!({}),
        };
        body.to_string()
    }

    /// What a route answers over a database that never does, to a caller who may do everything.
    async fn answered(rule: &'static Rule, query: &str) -> Result<Answer, Failed> {
        let headers = [("idempotency-key", KEY), (GUEST_LIST, "anon_1")];
        let mut caller = caller("fulfillment.view");
        caller
            .permissions
            .extend(["fulfillment.manage", CLOSES_ACCOUNTS]);
        let role = Some(acting(PLATFORM_ADMIN));
        asked(rule, query, Some(caller), role, &headers, body(rule.path)).await
    }

    async fn answered_to(
        rule: &'static Rule,
        query: &str,
        caller: Option<Caller>,
        headers: &[(&'static str, &'static str)],
    ) -> Result<Answer, Failed> {
        let role = caller.is_some().then(|| acting("owner"));
        asked(rule, query, caller, role, headers, "{}".into()).await
    }

    async fn asked(
        rule: &'static Rule,
        query: &str,
        caller: Option<Caller>,
        acting: Option<Acting>,
        headers: &[(&'static str, &'static str)],
        body: String,
    ) -> Result<Answer, Failed> {
        hosted_with("not-a-key", rule, query, caller, acting, headers, body).await
    }

    /// With this key at the carrier, or none.
    async fn hosted_with(
        key: &str,
        rule: &'static Rule,
        query: &str,
        caller: Option<Caller>,
        acting: Option<Acting>,
        headers: &[(&'static str, &'static str)],
        body: String,
    ) -> Result<Answer, Failed> {
        let limits = chase_sets_event_store::Limits {
            connections: 1,
            idle: Duration::ZERO,
            wait: Duration::from_millis(50),
            idle_transaction: None,
        };
        let pool = Pool::new("postgresql://nowhere.invalid/none", limits);
        // A bucket nothing is asked of.
        let settings = BUCKET_SETTINGS.map(|name| {
            let value = match name.rsplit('_').next() {
                Some("KIND") => "s3",
                Some("ENDPOINT") => "http://127.0.0.1:9",
                Some("STYLE") => "true",
                _ => "any",
            };
            (name, value.to_owned())
        });
        let hosted = Hosted::new(
            CONTEXT
                .reads
                .iter()
                .copied()
                .chain([NAME])
                .map(|name| (name, pool.clone()))
                .collect(),
            [("EASYPOST_API_KEY", key.to_owned())]
                .into_iter()
                .filter(|(_, key)| !key.is_empty())
                .chain(settings)
                .collect(),
            Arc::new(Limits::new(pool)),
        );
        let mut given = HeaderMap::new();
        for (name, value) in headers {
            given.append(*name, HeaderValue::from_static(value));
        }
        let call = Call {
            caller,
            params: rule.params(&rule.path.replace("{id}", "shp_1")),
            query: Query::parse(Some(query)),
            headers: given,
            body: Body::new(async { Ok(body.into()) }),
            trace: None,
            commits: Commits::default(),
        };
        (CONTEXT.answers)(&hosted)
            .answer_acting(rule, call, acting)
            .await
    }

    fn rule_of(path: &str) -> &'static Rule {
        ruled(&Method::GET, path)
    }

    fn ruled(method: &Method, path: &str) -> &'static Rule {
        let mut rules = CONTEXT.mount.rules.iter();
        rules
            .find(|rule| rule.path == path && rule.method == method)
            .unwrap()
    }

    #[tokio::test]
    async fn every_rule_has_a_handler_that_asks_the_database() {
        for rule in CONTEXT.mount.rules {
            let query = match rule.path {
                PACKING_SLIPS => "shipmentIds=shp_1",
                INTAKE | EXPECTED | PICTURE => "facilityId=fac_1&identifier=9400",
                _ => "",
            };
            let told = answered(rule, query).await;
            assert_ne!(told, Err(unhandled()), "{}", rule.path);
            // Some have words of their own for it.
            let code = match rule.path {
                SUPPORT | SUPPORT_OF => Some((503, "authority-unavailable")),
                COMPLETE | UNNAMED | CORRECTIONS | RECONCILE | POSTAGE_READY => None,
                // Without a secret, or what draws a picture, it is left to the TypeScript API, which is not there.
                REPORTS | PICTURES => Some((502, "")),
                BUY_LABEL => Some((400, "label_purchase_failed")),
                VOID_LABEL => Some((400, "label_void_failed")),
                _ if rule.method == Method::POST => Some((400, "validation_failed")),
                RECOVERY => Some((409, "mutation_recovery_unavailable")),
                SETUP | GUEST_SETUP => Some((503, "source-unavailable")),
                _ => None,
            };
            let told = told.ok().map(|told| {
                let code = told.body["error"]["code"].as_str().map(str::to_owned);
                (told.status.as_u16(), code)
            });
            let code =
                code.map(|(status, code)| (status, (!code.is_empty()).then(|| code.to_owned())));
            assert_eq!(told, code, "{}", rule.path);
        }
    }

    /// Without an account at the carrier, or for JSON that only JavaScript reads, before anything is stored.
    #[tokio::test]
    async fn a_label_is_left_to_whoever_can_buy_it() {
        let odd = r#"{"note":"\ud800"}"#;
        for (path, key, body, is_left) in [
            (POSTAGE_READY, "", "{}", true),
            (POSTAGE_BATCH, "", "{}", true),
            (POSTAGE_DROP, "", "{}", true),
            (POSTAGE_PREVIEW, "", "{}", true),
            (POSTAGE_PREVIEW, "not-a-key", odd, false),
            (POSTAGE_BUY, "", "{}", true),
            (POSTAGE_BUY, "not-a-key", "{}", false),
            (POSTAGE_BUY, "not-a-key", odd, false),
            (POSTAGE_CHECK, "", "{}", true),
            (POSTAGE_VOID, "", "{}", true),
            (POSTAGE_VOID, "not-a-key", odd, false),
            (POSTAGE_CHECK, "not-a-key", odd, false),
            (POSTAGE_DOCUMENTS, "", "{}", true),
            (POSTAGE_DOCUMENTS, "not-a-key", "{}", false),
            (POSTAGE_LABELS, "", "{}", true),
            (POSTAGE_DROP, "not-a-key", "{}", false),
            (RETURN_LABEL, "", "{}", true),
            (RETURN_LABEL, "not-a-key", odd, false),
            (RETURN_LABEL_FIND, "", "{}", true),
            (RETURN_LABEL_REVIEW, "", "{}", true),
            (RETURN_LABEL_BUY, "", "{}", true),
            (RETURN_LABEL_BUY, "not-a-key", odd, true),
            (RETURN_LABEL_CHECK, "", "{}", true),
            (RETURN_LABEL_VOID, "", "{}", true),
            (RETURN_LABEL_VOID, "not-a-key", "{}", false),
            (SHIP_TO, "", "{}", true),
            (SHIP_TO, "not-a-key", odd, false),
            (CORRECT_SHIP_TO, "not-a-key", odd, true),
            (CORRECT_SHIP_TO, "not-a-key", "{}", false),
            // A page is signed with the session of who asks, and this caller names none.
            (POSTAGE_READY, "not-a-key", "{}", true),
            (BUY_LABEL, "", "{}", true),
            (VOID_LABEL, "", "{}", true),
            (BUY_LABEL, "not-a-key", odd, true),
            (BUY_LABEL, "not-a-key", "{}", false),
            // Nobody looks at the body.
            (VOID_LABEL, "not-a-key", odd, false),
        ] {
            let rule = ruled(&Method::POST, path);
            let mut caller = caller("fulfillment.manage");
            caller.permissions.push("fulfillment.view");
            let caller = Some(caller);
            let headers = [("idempotency-key", KEY)];
            let told = hosted_with(key, rule, "", caller, None, &headers, body.into()).await;
            assert_eq!(told.unwrap().is_relayed(), is_left, "{path} {key} {body}");
        }
    }

    /// What is said first, and what every answer of a route carries.
    #[tokio::test]
    async fn a_read_that_refuses_for_itself_does_so_in_order() {
        let view = || Some(caller("fulfillment.view"));
        let other = || Some(caller("fulfillment.manage"));
        let guest = || Some(caller(GUEST));
        let (key, bad_key) = (("idempotency-key", KEY), ("idempotency-key", "1"));
        let (list, bad_list) = ((GUEST_LIST, "anon_1"), (GUEST_LIST, "acc_1"));
        let kept = |answer: &Answer| {
            let header = answer.headers.first();
            header.map(|(_, value)| value.to_str().unwrap().to_owned())
        };
        for (path, query, caller, headers, status, code, cache) in [
            (
                RECOVERY,
                "",
                None,
                vec![],
                400,
                "invalid_idempotency_key",
                None,
            ),
            (
                RECOVERY,
                "",
                view(),
                vec![bad_key],
                400,
                "invalid_idempotency_key",
                None,
            ),
            (
                RECOVERY,
                "",
                view(),
                vec![key, key],
                400,
                "invalid_idempotency_key",
                None,
            ),
            (
                RECOVERY,
                "",
                None,
                vec![key],
                401,
                "authentication_required",
                None,
            ),
            (
                RECOVERY,
                "",
                other(),
                vec![key],
                403,
                "authorization_forbidden",
                None,
            ),
            (
                PREFERENCES,
                "",
                None,
                vec![],
                401,
                "authentication_required",
                Some("private, no-store"),
            ),
            (
                PREFERENCES,
                "",
                other(),
                vec![],
                403,
                "authorization_forbidden",
                Some("private, no-store"),
            ),
            (
                SETUP,
                "a",
                None,
                vec![],
                400,
                "invalid-input",
                Some("no-store"),
            ),
            (SETUP, "", None, vec![], 403, "forbidden", Some("no-store")),
            (
                SETUP,
                "",
                guest(),
                vec![],
                403,
                "forbidden",
                Some("no-store"),
            ),
            (
                GUEST_SETUP,
                "a=1",
                None,
                vec![list],
                400,
                "invalid-input",
                Some("no-store"),
            ),
            (
                GUEST_SETUP,
                "",
                None,
                vec![],
                400,
                "invalid-input",
                Some("no-store"),
            ),
            (
                GUEST_SETUP,
                "",
                None,
                vec![bad_list],
                400,
                "invalid-input",
                Some("no-store"),
            ),
            (
                GUEST_SETUP,
                "",
                None,
                vec![list, list],
                400,
                "invalid-input",
                Some("no-store"),
            ),
        ] {
            let told = answered_to(rule_of(path), query, caller, &headers)
                .await
                .unwrap();
            assert_eq!(told.status.as_u16(), status, "{path} {query}");
            assert_eq!(told.body["error"]["code"], code, "{path} {query}");
            assert_eq!(kept(&told).as_deref(), cache, "{path} {query}");
            // Only the first has words for who may not ask.
            let is_told = !told.body["error"]["message"].is_null();
            assert_eq!(is_told, path == RECOVERY, "{path} {query}");
        }
    }

    /// A change asks for its key before it asks who the caller is, and for the caller before its body.
    #[tokio::test]
    async fn a_change_refuses_in_order() {
        let changes = CONTEXT.mount.rules.iter();
        let changes =
            changes.filter(|rule| rule.path.starts_with(ONE_SOLD) && rule.path != RECOVERY);
        let changes = changes.filter(|rule| rule.method != Method::GET);
        assert_eq!(changes.clone().count(), 10);
        for rule in changes {
            for (caller, key, status, code) in [
                (None, "1", 400, "invalid_idempotency_key"),
                (None, KEY, 401, "authentication_required"),
                (
                    Some(caller("fulfillment.view")),
                    KEY,
                    403,
                    "authorization_forbidden",
                ),
            ] {
                let headers = [("idempotency-key", key)];
                let told = answered_to(rule, "", caller, &headers).await.unwrap();
                assert_eq!(told.status.as_u16(), status, "{}", rule.path);
                assert_eq!(told.body["error"]["code"], code, "{}", rule.path);
            }
        }
    }

    /// The others ask for no key, and tell every caller that nothing keeps the answer.
    #[tokio::test]
    async fn a_seller_s_choices_and_an_operator_s_are_refused_in_order() {
        let signed_out = || (None, None);
        let who = |permissions: &[&'static str], role: &str| {
            let mut caller = caller("fulfillment.view");
            caller.permissions = permissions.to_vec();
            (Some(caller), Some(acting(role)))
        };
        let seller = || {
            who(
                &["fulfillment.view", "fulfillment.manage", CLOSES_ACCOUNTS],
                "owner",
            )
        };
        let operator = || who(&[CLOSES_ACCOUNTS], PLATFORM_ADMIN);
        let (put, post, get) = (Method::PUT, Method::POST, Method::GET);
        let (unknown, forbidden) = (
            (401, "authentication_required"),
            (403, "authorization_forbidden"),
        );
        for (method, path, query, (caller, role), body, told) in [
            (&put, PREFERENCES, "", signed_out(), "{}", unknown),
            (
                &put,
                PREFERENCES,
                "",
                who(&["fulfillment.view"], "owner"),
                "{}",
                forbidden,
            ),
            (
                &put,
                PREFERENCES,
                "",
                who(&["fulfillment.manage"], "owner"),
                "{}",
                forbidden,
            ),
            (
                &put,
                PREFERENCES,
                "",
                seller(),
                "{",
                (400, "validation_failed"),
            ),
            (
                &put,
                SETUP,
                "a=1",
                signed_out(),
                "{}",
                (400, "invalid-input"),
            ),
            (&post, POSTAGE_READY, "", signed_out(), "{", unknown),
            (
                &post,
                POSTAGE_BATCH,
                "",
                who(&["fulfillment.manage"], "owner"),
                "{}",
                forbidden,
            ),
            (
                &post,
                POSTAGE_BATCH,
                "",
                who(&["fulfillment.view"], "owner"),
                "{}",
                (400, "validation_failed"),
            ),
            (
                &post,
                POSTAGE_DROP,
                "",
                who(&["fulfillment.view"], "owner"),
                "{}",
                forbidden,
            ),
            (
                &post,
                POSTAGE_PREVIEW,
                "",
                who(&["fulfillment.view"], "owner"),
                "{}",
                (400, "validation_failed"),
            ),
            (
                &post,
                POSTAGE_BUY,
                "",
                who(&["fulfillment.view"], "owner"),
                "{}",
                forbidden,
            ),
            (
                &post,
                POSTAGE_CHECK,
                "",
                who(&["fulfillment.view"], "owner"),
                "{}",
                forbidden,
            ),
            (
                &post,
                POSTAGE_VOID,
                "",
                who(&["fulfillment.view"], "owner"),
                "{}",
                forbidden,
            ),
            (
                &post,
                SHIP_TO,
                "",
                who(&["fulfillment.view"], "owner"),
                "{}",
                (400, "validation_failed"),
            ),
            (
                &post,
                CORRECT_SHIP_TO,
                "",
                who(&["fulfillment.view"], "owner"),
                "{}",
                forbidden,
            ),
            (&put, SETUP, "", signed_out(), "{}", (403, "forbidden")),
            (
                &put,
                SETUP,
                "",
                who(&[GUEST], "guest-buyer"),
                "{}",
                (403, "forbidden"),
            ),
            (&put, SETUP, "", seller(), "{}", (400, "invalid-input")),
            (
                &put,
                GUEST_SETUP,
                "",
                signed_out(),
                "{}",
                (400, "invalid-input"),
            ),
            (&post, SUPPORT, "", signed_out(), "{", (403, "forbidden")),
            (&post, SUPPORT, "", seller(), "{", (400, "invalid-input")),
            (&post, SUPPORT, "", seller(), "{}", (403, "forbidden")),
            (
                &post,
                SUPPORT,
                "",
                operator(),
                "{}",
                (503, "authority-unavailable"),
            ),
            (&get, SUPPORT_OF, "", signed_out(), "", (403, "forbidden")),
            (&get, SUPPORT_OF, "", seller(), "", (403, "forbidden")),
            (&get, UNSHIPPED, "", signed_out(), "", unknown),
            (&get, UNSHIPPED, "", seller(), "", forbidden),
            (&get, UNSHIPPED, "", who(&[], PLATFORM_ADMIN), "", forbidden),
        ] {
            let rule = ruled(method, path);
            let answer = asked(rule, query, caller, role, &[], body.into()).await;
            let answer = answer.unwrap();
            let code = answer.body["error"]["code"].as_str().unwrap();
            assert_eq!(
                (answer.status.as_u16(), code),
                told,
                "{method} {path} {body}"
            );
            let kept = match path {
                PREFERENCES | UNSHIPPED | POSTAGE_READY | POSTAGE_PREVIEW | POSTAGE_BUY
                | POSTAGE_CHECK | POSTAGE_VOID | POSTAGE_BATCH | POSTAGE_DROP
                | POSTAGE_DOCUMENTS | POSTAGE_LABELS | SHIP_TO | CORRECT_SHIP_TO => {
                    "private, no-store"
                }
                _ => "no-store",
            };
            assert_eq!(answer.headers.len(), 1, "{method} {path}");
            assert_eq!(answer.headers[0].1, kept, "{method} {path}");
        }
    }

    #[tokio::test]
    async fn what_cannot_be_read_is_refused_without_the_database() {
        let many = (0..101).map(|n| format!("shp_{n}")).collect::<Vec<_>>();
        let many = format!("shipmentIds={}", many.join(","));
        for (path, query, code) in [
            (BOUGHT, "limit=ten", "invalid_query"),
            (SOLD, "offset=1.5", "invalid_query"),
            (PACKING_SLIPS, "", "validation_failed"),
            (PACKING_SLIPS, "shipmentIds=%20,,", "validation_failed"),
            (PACKING_SLIPS, &many, "validation_failed"),
            (INTAKE, "", "validation_failed"),
            (INTAKE, "facilityId=%20", "validation_failed"),
            (EXPECTED, "facilityId=fac_1", "validation_failed"),
            (
                EXPECTED,
                "facilityId=fac_1&identifier=%09",
                "validation_failed",
            ),
            (EXPECTED, "identifier=9400", "validation_failed"),
        ] {
            let refused = answered(rule_of(path), query).await.unwrap();
            assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{path} {query}");
            assert_eq!(refused.body["error"]["code"], code, "{path} {query}");
        }
    }
}

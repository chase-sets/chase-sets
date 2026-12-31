//! What Payments reports of a dispute, told to the seller of each of its orders:
//! `payment-dispute-notifications.ts`. A group of its own, whose one source is
//! Payments.
use crate::commerce::{COMMERCE, Seller, linked, seller_message};
use crate::copy::t;
use crate::message::{Message, object, text};
use crate::replay;
use crate::value::{Js, Stop, data, link, member, reference};
use chase_sets_projection_runner::{Fact, Replay};
use serde_json::{Map, Value};

pub const DISPUTE_PROJECTION: &str = "notifications-payment-dispute-outbox-projection";
pub const DISPUTED: &str = "payments.payment-disputed";

pub const REPLAY: Replay = Replay {
    projection: DISPUTE_PROJECTION,
    lease: "projection-group:notifications.notifications-payment-dispute-outbox-projection",
    ..replay(
        "notifications.payment-dispute-outbox-projection",
        "payments",
        1,
        "notifications-payment-dispute-outbox-projection:payments:v1",
        &[DISPUTED],
    )
};
pub const ORDER: u32 = 100;

/// Whether one of these notifications was queued before, sent or not.
pub const QUEUED_SQL: &str = "SELECT EXISTS (SELECT 1 FROM notification_outbox WHERE idempotency_key = ANY($1::text[])) AS queued";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Notice {
    Inquiry,
    InquiryClosed,
    Opened,
    Won,
    Lost,
}

/// A notice's name, message type, template, title and body.
struct Words {
    name: &'static str,
    message_type: &'static str,
    template_id: &'static str,
    title: &'static str,
    body: &'static str,
}

macro_rules! words {
    ($name:literal) => {
        Words {
            name: $name,
            message_type: concat!("payments.payment-dispute.", $name),
            template_id: concat!("seller_payment_dispute_", $name),
            title: concat!("notifications.intents.paymentDispute.", $name, ".title"),
            body: concat!("notifications.intents.paymentDispute.", $name, ".body"),
        }
    };
}

impl Notice {
    const fn words(self) -> Words {
        match self {
            Self::Inquiry => words!("inquiry"),
            Self::InquiryClosed => words!("inquiryClosed"),
            Self::Opened => words!("opened"),
            Self::Won => words!("won"),
            Self::Lost => words!("lost"),
        }
    }

    /// The later news of the same dispute that makes this one old. Reports of a
    /// dispute can arrive out of order.
    const fn overtaken_by(self) -> &'static [Self] {
        match self {
            Self::Inquiry => &[Self::InquiryClosed, Self::Opened, Self::Won, Self::Lost],
            Self::InquiryClosed => &[Self::Opened, Self::Won, Self::Lost],
            Self::Opened => &[Self::Won, Self::Lost],
            Self::Won | Self::Lost => &[],
        }
    }

    /// `disputeNotice`: a bank can ask about a payment before it disputes it, and
    /// every report of a dispute before its outcome is the same news.
    fn read(data: &Map<String, Value>) -> Result<Self, Stop> {
        let message = told(data, "disputeMessage")?;
        let state = told(data, "disputeLifecycleState")?.or(message);
        Ok(match (message, state) {
            (Some("warning_closed"), _) => Self::InquiryClosed,
            (_, Some("won")) => Self::Won,
            (_, Some("lost")) => Self::Lost,
            (Some(message), _) if message.starts_with("warning_") => Self::Inquiry,
            _ => Self::Opened,
        })
    }
}

/// A member that is text, null or missing. The contract gives it no other type.
fn told<'a>(data: &'a Map<String, Value>, name: &'static str) -> Result<Option<&'a str>, Stop> {
    match data.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(told)) => Ok(Some(told)),
        Some(_) => Err(Stop::Unported(name)),
    }
}

/// One report of a dispute.
#[derive(Debug)]
pub struct Report<'a> {
    pub notice: Notice,
    /// The provider's id, or one made of the payment's.
    dispute: String,
    payouts: &'a [Value],
}

/// One order of the disputed payment and the account that sold it.
#[derive(Debug)]
pub struct Payout {
    order: Js,
    seller: Js,
}

impl<'a> Report<'a> {
    pub fn read(row: &'a Fact) -> Result<Self, Stop> {
        let data = data(row)?;
        let notice = Notice::read(data)?;
        let dispute = match told(data, "providerDisputeId")? {
            Some(dispute) => dispute.to_owned(),
            None => {
                let payment = Js::read(data.get("paymentId"), "paymentId")?;
                format!("{}-dispute", payment.render())
            }
        };
        let payouts = match data.get("sellerPayouts") {
            None | Some(Value::Null) => &[][..],
            Some(Value::Array(payouts)) => payouts,
            Some(_) => return Err(Stop::Unported("sellerPayouts")),
        };
        Ok(Self {
            notice,
            dispute,
            payouts,
        })
    }

    /// Its orders, each as it is told of: one that cannot be read stops the report
    /// there, after the orders before it.
    pub fn payouts(&self) -> impl Iterator<Item = Result<Payout, Stop>> {
        self.payouts.iter().map(|payout| {
            let named = |name| member(Some(payout), name, "sellerPayouts");
            Ok(Payout {
                order: linked(named("orderId")?, "orderId")?,
                seller: Js::read(named("sellerAccountId")?, "sellerAccountId")?,
            })
        })
    }

    /// `noticeKey`: once per dispute is enough, since won and lost are final and an
    /// appeal comes before them.
    fn key(&self, notice: Notice, payout: &Payout) -> String {
        format!(
            "notifications:payments:dispute_{}:{}:{}",
            notice.words().name,
            self.dispute,
            payout.order.render()
        )
    }

    /// The keys of the news that would make this one old for an order.
    pub fn later(&self, payout: &Payout) -> Vec<String> {
        let later = self.notice.overtaken_by().iter();
        later.map(|notice| self.key(*notice, payout)).collect()
    }

    /// `mapPaymentDisputeToNotification`.
    pub fn message(&self, payout: &Payout) -> Result<Message, Stop> {
        let Payout { order, seller } = payout;
        let words = self.notice.words();
        let href = link("/account/sales/", order, "orderId")?;
        Ok(seller_message(Seller {
            account: seller,
            message_type: words.message_type,
            criticality: COMMERCE,
            title: t(words.title, &[("orderReference", &reference(order))]),
            body: t(words.body, &[]),
            template_id: words.template_id,
            template_data: object(&[("orderId", order.json()), ("orderHref", Some(text(&href)))]),
            key: self.key(self.notice, payout),
            href,
        }))
    }
}

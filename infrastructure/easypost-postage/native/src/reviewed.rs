//! A label at the price its seller reviewed: its shipment first (`createUspsShipment`), which
//! buys nothing, and then that one shipment's label (`buyUspsShipment`).
use crate::{
    BUY_LIMIT, Bought, EasyPost, Error, LARGEST_REPLY, LIMIT, Order, Sold, order, segment,
    shipment_id, sold, text, whole_price,
};
use reqwest::Method;
use serde_json::{Value, json};

/// What EasyPost answers for a shipment that was bought before.
const EXISTS: &str = "SHIPMENT.POSTAGE.EXISTS";

/// Why nothing is bought, known before the label was asked for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Declined {
    /// The shipment is of another mode than this account, or of none, or labels of that mode are
    /// not sold here.
    Mode,
    /// USPS does not offer the service for this package.
    Service,
    /// It costs more than was reviewed, or no price can be read.
    Price,
}

/// Why there is no label to use.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Missed {
    Declined(Declined),
    /// A label was bought, but without the insurance asked for.
    Uninsured(Bought),
    /// What came of it is not known. A shipment that was only to be made bought nothing.
    Unknown(Error),
}

impl From<Error> for Missed {
    fn from(error: Error) -> Self {
        Self::Unknown(error)
    }
}

/// What a seller confirmed that one shipment's label is bought for.
#[derive(Debug, Clone, Copy)]
pub struct Reviewed<'a> {
    pub shipment: &'a str,
    pub service: &'a str,
    pub insurance: Option<&'a str>,
    /// The most it may cost, with its insurance.
    pub cents: i64,
    pub currency: &'a str,
    /// Whether labels of this account's mode are sold here: a real one costs money. A label the
    /// shipment has already is the answer all the same.
    pub is_sold: bool,
}

impl EasyPost {
    /// A new shipment for a label, by its id. It buys nothing. Whether labels that cost money are
    /// sold here is for the caller to know.
    pub async fn create(&self, order: &Order) -> Result<String, Missed> {
        let (shipment, _) = self.made(order).await?;
        Ok(shipment_id(&shipment)?.to_owned())
    }

    /// What a label would cost, in cents, and in which currency (`quoteUspsLabel`). This creates a shipment
    /// and buys nothing. Whether live labels are sold here is for the caller to know.
    pub async fn quote(&self, order: &Order) -> Result<(i64, String), Missed> {
        let (_, rate) = self.made(order).await?;
        let cents = whole_price(rate.get("rate"), order.insurance.as_deref());
        let currency = text(&rate, "currency").ok().flatten();
        Ok((
            cents.ok_or(Error::Unreadable)?,
            currency.unwrap_or_default().to_owned(),
        ))
    }

    /// A new shipment of this account's own mode, and its rate for the service asked for.
    async fn made(&self, order: &Order) -> Result<(Value, Value), Missed> {
        let made = self
            .rates(order)
            .await
            .map_err(|refusal| match refusal.error {
                Error::NoRate => Missed::Declined(Declined::Service),
                error => Missed::Unknown(error),
            })?;
        self.is_own(&made.0)?;
        Ok(made)
    }

    /// Buys the label of one shipment, at the reviewed price or less. The shipment is read first, so
    /// a label it has already is the answer, and nothing is asked for that would be refused. EasyPost
    /// never buys one shipment twice.
    pub async fn buy_reviewed(&self, reviewed: &Reviewed<'_>) -> Result<Sold, Missed> {
        let shipment = self.named(reviewed.shipment).await?;
        self.is_own(&shipment)?;
        if let Some(sold) = self.as_asked(&shipment, reviewed)? {
            return Ok(sold);
        }
        if !reviewed.is_sold {
            return Err(Missed::Declined(Declined::Mode));
        }
        let rate = order::rate_for(&shipment, reviewed.service);
        let rate = rate.ok_or(Missed::Declined(Declined::Service))?;
        let cents = whole_price(rate.get("rate"), reviewed.insurance);
        let is_affordable = cents.is_some_and(|cents| cents <= reviewed.cents);
        if rate["currency"] != reviewed.currency || !is_affordable {
            return Err(Missed::Declined(Declined::Price));
        }
        let id = text(rate, "id")?.ok_or(Error::Unreadable)?;
        let mut body = json!({ "rate": { "id": id } });
        if let Some(insurance) = reviewed.insurance.filter(|amount| !amount.is_empty()) {
            body["insurance"] = insurance.into();
        }
        let path = segment(reviewed.shipment).ok_or(Error::Unreadable)?;
        let path = format!("/shipments/{path}/buy");
        let bought = self.send(Method::POST, &path, Some(&body), BUY_LIMIT, LARGEST_REPLY);
        let (status, reply) = bought.await?;
        let reply = reply.ok_or(Error::Unreadable)?;
        if (200..=299).contains(&status) {
            return Ok(self.as_asked(&reply, reviewed)?.ok_or(Error::Unreadable)?);
        }
        if reply["error"]["code"] == EXISTS {
            let shipment = self.named(reviewed.shipment).await?;
            if let Some(sold) = self.as_asked(&shipment, reviewed)? {
                return Ok(sold);
            }
        }
        Err(Error::Refused(status).into())
    }

    async fn named(&self, shipment: &str) -> Result<Value, Error> {
        let path = segment(shipment).ok_or(Error::Unreadable)?;
        let path = format!("/shipments/{path}");
        let (status, body) = self
            .send(Method::GET, &path, None, LIMIT, LARGEST_REPLY)
            .await?;
        if !(200..=299).contains(&status) {
            return Err(Error::Refused(status));
        }
        body.filter(Value::is_object).ok_or(Error::Unreadable)
    }

    /// `requireOwnMode`
    fn is_own(&self, shipment: &Value) -> Result<(), Missed> {
        if shipment["mode"] == self.mode.as_str() {
            Ok(())
        } else {
            Err(Missed::Declined(Declined::Mode))
        }
    }

    /// The label a shipment has, if it has one and is the shipment asked for: an answer about any
    /// other proves nothing.
    fn as_asked(&self, shipment: &Value, reviewed: &Reviewed<'_>) -> Result<Option<Sold>, Missed> {
        if shipment.get("postage_label").is_none_or(Value::is_null) {
            return Ok(None);
        }
        if shipment_id(shipment)? != reviewed.shipment {
            return Err(Error::Unreadable.into());
        }
        let is_insured = |asked| order::insured(asked, shipment);
        if !reviewed.insurance.is_none_or(is_insured) {
            return Err(Missed::Uninsured(Bought::read(shipment)?));
        }
        Ok(sold(shipment, reviewed.insurance, self.mode)?)
    }
}

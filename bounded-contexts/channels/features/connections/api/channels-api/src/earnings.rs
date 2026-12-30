//! What a seller's sales earned: `sale-earnings/api/runtime.ts` over `domain/earnings.ts`. What an order
//! cost and what was sold on Chase Sets itself are kept by other contexts, whose databases are read here
//! as their own read models do.

mod channel;
mod costs;
mod own;
mod postage;

#[cfg(test)]
pub use self::{
    channel::{CONNECTIONS, EBAY, HISTORY, LINES},
    costs::MOVED,
    own::{PAID, POSTAGE, REFUNDS, SHIPPED},
    postage::LABELS,
};

use crate::{NAME, coded, refused, safe, unkept};
use chase_sets_api_mounts::{Answer, Caller, Failed, Query, coerce, rows};
use chase_sets_event_store::{Pool, read_stream, room};
use chase_sets_projection_runner::js;
use costs::Costs;
use http::StatusCode;
use postage::Postage;
use serde_json::{Value, json};
use std::cmp::Reverse;

/// The databases an answer is made of.
pub struct Books {
    pub channels: Pool,
    pub fulfillment: Pool,
    pub inventory: Pool,
    pub ordering: Pool,
    pub settlement: Pool,
}

/// `saleEarningsPermissions`
const NEEDS: [&str; 3] = ["orders.view", "inventory.view", "payouts.view"];

/// `earningsPeriods`
const PERIODS: [i64; 3] = [7, 30, 90];

/// `pageSize`
const ROWS: i64 = 20;

/// `maxEarningsOrders`
const MOST: i64 = 10_000;

/// What one record costs whose labels are asked for, in bytes: its id as it is made, as it is sent and
/// what is found of it. A sale has as many as the account ever had connections to its channel.
const RECORD: usize = 320;

/// `trackedFromCents` and `maxLetterCards`
const TRACKED: f64 = 5_000.0;
const LETTER: i64 = 20;

/// `earningsParts`
const PARTS: [&str; 5] = ["total", "refund", "fees", "postage", "cost"];

/// `SoldLine`: the stock a line of a sale took.
#[derive(Clone, Debug, Eq, PartialEq)]
struct Taken {
    item: String,
    event: String,
    is_complete: bool,
}

/// `SoldOrder`. Money is in US cents, as the numbers the TypeScript adds up.
#[derive(Clone, Debug, PartialEq)]
struct Sold {
    channel: &'static str,
    number: String,
    sold_at: String,
    at: i64,
    quantity: i64,
    gross: Option<f64>,
    fees: Option<f64>,
    refund: Option<f64>,
    lines: Vec<Option<Taken>>,
    is_shipped: bool,
    /// What its labels cost, of a sale whose own record says.
    postage: Option<Option<f64>>,
}

/// `SaleCost`
#[derive(Debug, Default, PartialEq)]
struct Cost {
    cents: Option<f64>,
    is_estimated: bool,
    uncosted: Option<String>,
}

/// `saleCost`
fn cost_of(lines: &[Option<Taken>], costs: &Costs) -> Cost {
    let mut cents = (!lines.is_empty()).then_some(0.0);
    let mut is_estimated = false;
    let mut uncosted = None;
    for line in lines {
        let cost = line.as_ref().and_then(|line| costs.get(&line.event));
        if let (Some(line), Some(None)) = (line, cost.map(|cost| cost.cents)) {
            uncosted.get_or_insert_with(|| line.item.clone());
        }
        let is_complete = line.as_ref().is_some_and(|line| line.is_complete);
        let of_line = cost.and_then(|cost| cost.cents).filter(|_| is_complete);
        cents = cents
            .zip(of_line)
            .map(|(total, cents)| total + cents as f64);
        is_estimated |= cost.is_some_and(|cost| cost.is_estimated);
    }
    Cost {
        cents,
        is_estimated: cents.is_some() && is_estimated,
        uncosted,
    }
}

/// `SaleEarnings`
struct Earned {
    sale: Sold,
    postage: Option<f64>,
    is_stamped: bool,
    cost: Cost,
}

impl Earned {
    /// What is known of each of `PARTS`.
    fn parts(&self) -> [Option<f64>; 5] {
        let Sold {
            gross,
            fees,
            refund,
            ..
        } = self.sale;
        [gross, refund, fees, self.postage, self.cost.cents]
    }

    /// What is left after every part that is known.
    fn left(&self) -> Option<f64> {
        let [gross, taken @ ..] = self.parts();
        gross.map(|gross| {
            let taken = taken.iter().flatten();
            taken.fold(gross, |left, part| left - part)
        })
    }

    fn missing(&self) -> Vec<&'static str> {
        let parts = PARTS.into_iter().zip(self.parts());
        parts
            .filter_map(|(name, known)| known.is_none().then_some(name))
            .collect()
    }

    fn is_estimated(&self) -> bool {
        self.cost.is_estimated || self.is_stamped || self.sale.refund.unwrap_or(0.0) > 0.0
    }

    /// `item`
    fn told(&self) -> Value {
        let [gross, refund, fees, postage, cost] = self.parts().map(dollars);
        json!({
            "channel": self.sale.channel,
            "orderNumber": self.sale.number,
            "soldAt": self.sale.sold_at,
            "quantity": self.sale.quantity,
            "gross": gross,
            "refund": refund,
            "fees": fees,
            "postage": postage,
            "stamped": self.is_stamped,
            "cost": cost,
            "earned": dollars(self.left()),
            "missing": self.missing(),
            "estimated": self.is_estimated(),
            "uncostedItemId": self.cost.uncosted,
        })
    }
}

/// `dollars`. JavaScript writes no sign before a zero.
fn dollars(cents: Option<f64>) -> Option<String> {
    cents.map(|cents| js::to_fixed_2(cents / 100.0 + 0.0))
}

/// `earningsPage`
fn page(query: &Query) -> Option<(i64, i64)> {
    let days = query.get("days").map_or(30.0, coerce::number_of);
    let days = safe(days).filter(|days| PERIODS.contains(days))?;
    let offset = query.get("offset").map_or(0.0, coerce::number_of);
    let offset = safe(offset).filter(|offset| (0..=MOST).contains(offset))?;
    Some((days, offset))
}

/// `GET /sale-earnings`
pub async fn told_of(books: &Books, caller: &Caller, query: &Query) -> Result<Answer, Failed> {
    if !NEEDS.iter().all(|permission| caller.may(permission)) {
        return Ok(refused(StatusCode::FORBIDDEN, "authorization_forbidden"));
    }
    let answer = match page(query) {
        None => coded(StatusCode::BAD_REQUEST, "invalid-input"),
        Some((days, offset)) => Answer::ok(read(books, caller, days, offset).await?),
    };
    Ok(unkept(answer, "no-store"))
}

async fn read(books: &Books, caller: &Caller, days: i64, offset: i64) -> Result<Value, Failed> {
    let account = caller.account_id.as_str();
    let connections = channel::Connections::of(&books.channels, account).await?;
    let stamp = stamp_cost(&books.channels, account).await?;
    let most = MOST + 1;
    let mut sales = channel::tcgplayer(&books.channels, account, &connections, days, most).await?;
    sales.extend(channel::ebay(&books.channels, account, &connections, days, most).await?);
    sales.extend(own::paid(books, account, days, most).await?);
    sales.sort_by_key(|sale| Reverse(sale.at));
    let is_limited = sales.len() as i64 > MOST;
    sales.truncate(MOST as usize);
    let costs = costs::read(&books.inventory, account, &sales).await?;
    let records = sales
        .iter()
        .map(|sale| connections.of_channel(sale.channel).len());
    room::makes(records.sum::<usize>() * RECORD).await?;
    let asked = sales.iter().flat_map(|sale| {
        let of = connections.of_channel(sale.channel).iter();
        of.map(|connection| postage::record(connection, sale.channel, &sale.number))
    });
    let ids: Vec<String> = asked.collect();
    let (tenant, db) = (caller.tenant_id.as_str(), &books.fulfillment);
    let labels = postage::read(db, tenant, account, &ids).await?;
    let mut labels = labels.as_slice();
    let mut stamped = 0;
    let earned = sales.into_iter().map(|sale| {
        let own;
        (own, labels) = labels.split_at(connections.of_channel(sale.channel).len());
        let cost = cost_of(&sale.lines, &costs);
        let (postage, is_letter) = posted(&sale, own);
        stamped += i64::from(is_letter);
        Earned {
            postage: if is_letter { stamp } else { postage },
            is_stamped: is_letter && stamp.is_some(),
            sale,
            cost,
        }
    });
    let earned: Vec<Earned> = earned.collect();
    let mut told = summary(&earned);
    let page = earned.iter().skip(offset as usize).take(ROWS as usize);
    for (name, value) in [
        ("days", json!(days)),
        ("limited", json!(is_limited)),
        ("stampCost", json!(dollars(stamp))),
        ("stampCount", json!(stamped)),
        ("items", page.map(Earned::told).collect()),
        (
            "next",
            json!((offset + ROWS < earned.len() as i64).then_some(offset + ROWS)),
        ),
        (
            "previous",
            json!((offset > 0).then_some((offset - ROWS).max(0))),
        ),
    ] {
        told[name] = value;
    }
    Ok(told)
}

/// What a sale's labels cost, and whether it went out as one stamped letter instead.
fn posted(sale: &Sold, labels: &[Postage]) -> (Option<f64>, bool) {
    if let Some(postage) = sale.postage {
        return (postage, false);
    }
    let paid = labels.iter().filter_map(|label| match label {
        Postage::Paid(cents) => Some(*cents as f64),
        _ => None,
    });
    if let Some(paid) = paid.reduce(|total, cents| total + cents) {
        return (Some(paid), false);
    }
    let is_unlabeled = !labels.is_empty() && labels.iter().all(|label| *label == Postage::None);
    let fits = sale.gross.is_some_and(|gross| gross < TRACKED) && sale.quantity <= LETTER;
    (None, sale.is_shipped && is_unlabeled && fits)
}

/// `summarizeEarnings`: a sale with a missing part is counted as left out and never as zero.
fn summary(sales: &[Earned]) -> Value {
    let complete: Vec<&Earned> = sales
        .iter()
        .filter(|sale| sale.parts().iter().all(Option::is_some))
        .collect();
    let sum = |of: &dyn Fn(&Earned) -> Option<f64>| {
        let total = complete.iter().filter_map(|sale| of(sale));
        dollars(Some(total.fold(0.0, |total, cents| total + cents)))
    };
    let [gross, refund, fees, postage, cost] =
        std::array::from_fn(|part| sum(&|sale| sale.parts()[part]));
    let lack = |part: usize| {
        sales
            .iter()
            .filter(move |sale| sale.parts()[part].is_none())
    };
    let missing = PARTS
        .iter()
        .enumerate()
        .map(|(part, name)| (String::from(*name), json!(lack(part).count())));
    json!({
        "orderCount": sales.len(),
        "completeCount": complete.len(),
        "missing": missing.collect::<serde_json::Map<_, _>>(),
        "gross": gross,
        "refund": refund,
        "fees": fees,
        "postage": postage,
        "cost": cost,
        "earned": sum(&Earned::left),
        "estimated": complete.iter().any(|sale| sale.is_estimated()),
    })
}

/// `createStampCost`: what the seller says one stamped letter costs, by the last thing they said.
async fn stamp_cost(db: &Pool, account: &str) -> Result<Option<f64>, Failed> {
    let stream = format!("{NAME}.stamp-cost-{account}");
    let said = read_stream(&mut db.session().await?, &stream, usize::MAX).await?;
    let Some(last) = said.last() else {
        return Ok(None);
    };
    let is_own = last.kind == "channels.stamp-cost.set" && last.for_account_id == account;
    match last.payload.get("cents") {
        Some(Value::Null) if is_own => Ok(None),
        Some(cents) if is_own => {
            let cents = cents.as_f64().and_then(safe).filter(|cents| *cents > 0);
            cents
                .map(|cents| Some(cents as f64))
                .ok_or_else(rows::unread)
        }
        _ => Err(rows::unread()),
    }
}

/// An amount of cents of a stored document, or none.
fn cents(value: Option<&Value>) -> Result<Option<f64>, Failed> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(value) => value.as_f64().map(Some).ok_or_else(rows::unread),
    }
}

#[cfg(test)]
mod tests;

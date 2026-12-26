//! What anyone may see of a listing and of a seller, and the pages a sitemap names.

use crate::{
    rows::{self, Bind, PAST_EVERY_ROW, unread, whole},
    told,
};
use chase_sets_api_mounts::{Answer, Failed, Query, coerce};
use chase_sets_discovery_account_detail as seller;
use chase_sets_discovery_listing_detail::{listing_detail_query, listing_detail_response};
use chase_sets_discovery_sitemap as sitemap;
use chase_sets_event_store::Pool;
use http::StatusCode;
use serde_json::{Map, Value};

pub async fn listing(db: &Pool, reference: &str) -> Result<Answer, Failed> {
    let (sql, [reference]) = listing_detail_query(reference);
    let found = rows::all(db, sql, &[Bind::Text(reference)]).await?;
    let reply = listing_detail_response(rows::first(found)?).map_err(|_| unread())?;
    let (status, body) = reply.into_parts();
    told(status, body)
}

/// A seller, the first of their listings and a page of their reviews. Which page is only looked at
/// once there is a seller to show.
pub async fn account(db: &Pool, reference: &str, query: &Query) -> Result<Answer, Failed> {
    let given = |name| query.get(name).map(str::to_owned);
    let request = seller::Request {
        reference: reference.to_owned(),
        role: given("role"),
        limit: given("limit"),
        offset: given("offset"),
        listings_after: given("listingsAfter"),
        listing_count: given("listingCount"),
    };
    let lookup = request.lookup();
    let mut found = rows::asked(db, lookup.sql(), lookup.params())
        .await?
        .into_iter();
    let account: Option<seller::Account> = found.next().map(rows::read).transpose()?;
    // In the order `Request::followups` asks for them.
    let names = ["listings", "count", "reviews", "listing_count"];
    let followups = request.followups(account.as_ref());
    let details = if followups.is_empty() {
        None
    } else {
        if !reviews_can_be_paged(query) {
            return Ok(Answer::error(
                StatusCode::BAD_REQUEST,
                "invalid_query",
                "The limit and the offset must be whole numbers.",
            ));
        }
        let mut parts = Map::new();
        for (name, statement) in names.into_iter().zip(&followups) {
            let found = rows::asked(db, statement.sql(), statement.params()).await?;
            parts.insert(name.to_owned(), found.into());
        }
        Some(rows::read(Value::Object(parts))?)
    };
    whole_reply(seller::response(account, details))
}

/// Whether the limit and the offset are whole once they are held within their bounds.
fn reviews_can_be_paged(query: &Query) -> bool {
    let number = |name, usual| query.get(name).map_or(usual, coerce::number_of);
    let limit = number("limit", 10.0).clamp(1.0, 100.0);
    let offset = number("offset", 0.0).clamp(0.0, f64::INFINITY);
    whole(limit).is_some() && whole(offset).is_some()
}

pub async fn sitemap_counts(db: &Pool) -> Result<Answer, Failed> {
    answer_sitemap(db, sitemap::Request::Counts.plan()).await
}

/// A page no table reaches is as invalid as one that is no number.
pub async fn sitemap_page(db: &Pool, kind: &str, page: &str) -> Result<Answer, Failed> {
    let (kind, page) = (kind.to_owned(), page.to_owned());
    let read = match (sitemap::Request::Page { kind, page }).plan() {
        sitemap::Read::Page(_, offset) if offset >= PAST_EVERY_ROW => sitemap::Read::Invalid,
        read => read,
    };
    answer_sitemap(db, read).await
}

async fn answer_sitemap(db: &Pool, read: sitemap::Read) -> Result<Answer, Failed> {
    let mut batches = Vec::new();
    for statement in read.statements() {
        batches.push(rows::asked(db, statement.sql(), statement.params()).await?);
    }
    whole_reply(read.response(batches))
}

/// A reply its read model tells as one value.
fn whole_reply(reply: Result<Value, &'static str>) -> Result<Answer, Failed> {
    let mut reply = reply.map_err(|_| unread())?;
    let status = reply["status"].as_u64().and_then(|it| it.try_into().ok());
    told(status.ok_or_else(unread)?, reply["body"].take())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reviews_are_paged_in_whole_numbers() {
        for (asked, can) in [
            ("", true),
            ("limit=&offset=", true),
            ("limit=0.5&offset=-0.5", true),
            ("limit=250.5&offset=0x10", true),
            ("limit=Infinity&offset=-Infinity", true),
            ("limit=2.5", false),
            ("limit=ten", false),
            ("offset=0.5", false),
            ("offset=Infinity", false),
            ("offset=9223372036854774784", true),
            ("offset=9223372036854775807", false),
        ] {
            assert_eq!(
                reviews_can_be_paged(&Query::parse(Some(asked))),
                can,
                "{asked}"
            );
        }
    }
}

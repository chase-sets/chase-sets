//! Ordering's seller-capacity facts into `discovery_market_accounts`.
use super::bind::{Bind, execute};
use super::market::emit_seller_listing_patches;
use crate::decode::field;
use crate::{ORDERING, ORDERING_ORDER};
use chase_sets_projection_runner::recovery::Reset;
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{Error, Handler, Projection},
};

const AT_CAPACITY: &str = "INSERT INTO discovery_market_accounts (account_id, seller_at_capacity, seller_at_capacity_changed_at, updated_at)
     VALUES ($1, $2, $3, $3)
     ON CONFLICT (account_id) DO UPDATE
     SET seller_at_capacity = $2,
         seller_at_capacity_changed_at = $3,
         updated_at = $3
     WHERE discovery_market_accounts.seller_at_capacity_changed_at IS NULL
        OR discovery_market_accounts.seller_at_capacity_changed_at <= $3::timestamptz";

pub struct Ordering;

impl Projection for Ordering {
    const REPLAY: Replay = ORDERING;
    const ORDER: u32 = ORDERING_ORDER;
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let at_capacity = match row.kind.as_str() {
            "ordering.seller-capacity.reached" => true,
            "ordering.seller-capacity.cleared" => false,
            _ => return Err(Error::State),
        };
        let account = field(&row.payload, "accountId")?;
        execute(
            handler,
            AT_CAPACITY,
            &[
                Bind::value(account)?,
                Bind::bool(at_capacity),
                Bind::text(&row.recorded_at),
            ],
        )
        .await?;
        emit_seller_listing_patches(handler, row, Bind::value(account)?).await
    }
}

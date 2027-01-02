//! How far those who show a set's cards are behind Catalog's events: the admin item list, search and
//! the item pages. The lanes that promote sets wait for them (`wait` of their runner decides). They
//! are read as the schedule reads its groups, through the poolers and without the fence that an
//! append waits for, but over connections of their own, so that a slow answer holds up no look of
//! the schedule. Whoever runs them, their rows are the same.
use chase_sets_catalog_bulk_review_jobs_runner::{
    postgres::{
        PROMOTION_LEFT,
        brake::{Answer, Readers},
    },
    wait::{Lag, Stored},
};
use chase_sets_projection_runner::Replay;
use chase_sets_projection_schedule::{
    Failure,
    decide::{Group, Member, Reset, Stored as Rows},
    postgres::{Address, Context},
};
use std::fmt;

const ITEM_LIST: &Replay = &chase_sets_catalog_admin_item_runner::REPLAY;
const SEARCH: &Replay = &chase_sets_discovery_search_runner::REPLAY;
const ITEM_PAGES: &Replay = &chase_sets_discovery_item_detail_runner::REPLAY;

pub struct PromotionReaders {
    catalog: Context<'static>,
    discovery: Context<'static>,
    item_list: Group,
    search: Group,
    item_pages: Group,
}

impl fmt::Debug for PromotionReaders {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PromotionReaders").finish_non_exhaustive()
    }
}

impl PromotionReaders {
    /// None without the pools of both databases. Asked for once, as what it takes from the addresses
    /// is kept until the process ends.
    pub fn new(pools: Vec<(&'static str, Address<'_>)>) -> Option<Self> {
        let context = |name: &str| {
            let (name, address) = pools.iter().find(|(pool, _)| *pool == name)?;
            Context::new(name, kept(address))
        };
        Some(Self {
            catalog: context("catalog")?,
            discovery: context("discovery")?,
            item_list: group(ITEM_LIST),
            search: group(SEARCH),
            item_pages: group(ITEM_PAGES),
        })
    }

    /// Catalog last, so that none is shown nearer than it is.
    async fn read(&self) -> Result<Vec<Lag>, Failure> {
        let pages = [&self.search, &self.item_pages];
        let shown = self.discovery.tick(&pages).await?;
        let own = self.catalog.tick(&[&self.item_list]).await?;
        let rows = own.groups.iter().chain(&shown.groups);
        let groups = [&self.item_list].into_iter().chain(pages);
        let lags = groups.zip(rows);
        Ok(lags
            .map(|(group, rows)| lag(group, rows, own.taken))
            .collect())
    }
}

impl Readers for PromotionReaders {
    fn lags(&self) -> Answer<'_, Vec<Lag>> {
        Box::pin(async { self.read().await.map_err(why) })
    }

    fn is_promotion_left(&self) -> Answer<'_, bool> {
        Box::pin(async {
            let found = self.catalog.finds(PROMOTION_LEFT, None).await;
            found.map_err(why)
        })
    }
}

fn kept(address: &Address<'_>) -> Address<'static> {
    let kept = |text: &str| -> &'static str { text.to_owned().leak() };
    Address {
        url: kept(address.url),
        database: kept(address.database),
        role: kept(address.role),
        schema: kept(address.schema),
    }
}

/// What the read needs of it: its names.
fn group(replay: &'static Replay) -> Group {
    Group {
        context: replay.target,
        projection: replay.projection,
        revision: replay.revision.into(),
        reset: Reset::Other,
        members: vec![Member {
            checkpoint: replay.checkpoint,
            source: replay.source,
            event_types: replay.event_types,
            cascade_budget: 0,
        }],
        awaits: &[],
    }
}

/// `createProjectionReaderLagReader` of one reader. `taken`: the last position that an append took,
/// which may not be committed yet.
fn lag(group: &Group, rows: &Rows, taken: i64) -> Lag {
    let at = rows.members.first().and_then(|member| member.position);
    let checkpoint = at.unwrap_or(0);
    let is_replaced = rows.state.as_deref().is_some_and(|state| state != "active");
    Lag {
        context: group.context,
        projection: group.projection,
        stored: Some(Stored {
            behind: (taken - checkpoint).max(0),
            checkpoint,
            is_rebuilt: is_replaced || rows.lost(),
        }),
    }
}

/// A server's code, or the fixed word for what else went wrong.
fn why(failure: Failure) -> String {
    let word = failure.cause.word();
    failure.code.unwrap_or_else(|| word.to_owned())
}

#[cfg(test)]
#[path = "promotion_readers_tests.rs"]
mod tests;

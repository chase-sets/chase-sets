//! What a reviewer was shown of the listings that wait for one answer about their form:
//! `channel-sku-links/domain/review-look.ts`, with its rows of `read-model/store.ts`.
//!
//! "The rest are raw" may only be said of what was shown. So each page is kept, in order from the
//! first, with the revision every listing had.

use crate::mutations::text as bind;
use chase_sets_api_mounts::{Failed, rows};
use chase_sets_event_store::{FromSql, Param, Pool, Row, Session, Type, now};
use serde_json::Value;
use std::{cmp::Ordering, collections::HashMap};

/// The revision each listing was last shown at.
pub type Seen = HashMap<String, i64>;

const COLUMNS: &str = "look_id, actor_id, assertion_revision, seen::text AS seen, next_cursor";
/// A look lasts a day after its last page.
const FRESH: &str = "updated_at > $2::text::timestamptz - interval '1 day'";
pub const LOCK: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";
/// Every look of the account that nobody may use any more.
pub const FORGET_OLD: &str = "DELETE FROM inventory_channel_sku_review_looks \
    WHERE account_id = $1 AND provider_key = 'tcgplayer' \
        AND NOT (updated_at > $2::text::timestamptz - interval '1 day')";
pub const KEEP: &str = "INSERT INTO inventory_channel_sku_review_looks \
        (look_id, account_id, actor_id, provider_key, assertion_revision, seen, next_cursor, started_at, updated_at) \
    VALUES (COALESCE($1, gen_random_uuid()::text), $2, $3, 'tcgplayer', $4, $5::text::jsonb, $6, \
        $7::text::timestamptz, $7::text::timestamptz) \
    ON CONFLICT (account_id, provider_key, actor_id) DO UPDATE SET \
        look_id = EXCLUDED.look_id, assertion_revision = EXCLUDED.assertion_revision, seen = EXCLUDED.seen, \
        next_cursor = EXCLUDED.next_cursor, updated_at = EXCLUDED.updated_at, \
        started_at = CASE WHEN inventory_channel_sku_review_looks.look_id = EXCLUDED.look_id \
            THEN inventory_channel_sku_review_looks.started_at ELSE EXCLUDED.started_at END \
    RETURNING look_id";
/// Whether a listing waits that is not among those shown.
pub const HAS_UNSEEN: &str = "SELECT EXISTS (SELECT 1 FROM inventory_channel_sku_links \
    WHERE account_id = $1 AND provider_key = 'tcgplayer' AND state = 'needs-you' \
        AND reason = 'confirm-raw-listings' AND NOT ignored AND NOT ($2::text::jsonb ? sku_id)) AS unseen";
const FORGET: &str = "DELETE FROM inventory_channel_sku_review_looks WHERE look_id = $1";

/// `LOOK_ID`: a random UUID in small letters.
pub fn is_look(text: &str) -> bool {
    crate::is_uuid(text) && !text.bytes().any(|byte| byte.is_ascii_uppercase())
}

#[derive(Clone, Debug, PartialEq)]
pub struct Look {
    /// None until it is kept.
    id: Option<String>,
    by: String,
    /// Of the statement it was made under.
    revision: i64,
    pub seen: Seen,
    /// Where the page after all that was shown begins. None once the last was shown.
    next: Option<String>,
}

/// A page as it was shown.
pub struct Page<'a> {
    /// None of the first.
    pub after: Option<&'a str>,
    pub seen: Seen,
    pub next: Option<String>,
}

/// SKUs are digits: the shorter one is first, then the lower.
fn order(one: &str, other: &str) -> Ordering {
    one.len().cmp(&other.len()).then_with(|| one.cmp(other))
}

fn column<'a, T: FromSql<'a>>(row: &'a Row, name: &str) -> Result<T, Failed> {
    row.try_get(name).map_err(|_| rows::unread())
}

impl Look {
    fn read(row: &Row) -> Result<Self, Failed> {
        let seen: Value = serde_json::from_str(column(row, "seen")?).map_err(|_| rows::unread())?;
        let shown = seen.as_object().into_iter().flatten();
        let shown = shown.map(|(sku, revision)| Some((sku.clone(), revision.as_i64()?)));
        Ok(Self {
            id: Some(column(row, "look_id")?),
            by: column(row, "actor_id")?,
            revision: column(row, "assertion_revision")?,
            seen: shown.collect::<Option<_>>().ok_or_else(rows::unread)?,
            next: column(row, "next_cursor")?,
        })
    }

    async fn found(
        db: &mut Session,
        account: &str,
        by: (&str, &str),
        at: &str,
    ) -> Result<Option<Self>, Failed> {
        let (what, value) = by;
        let sql = format!(
            "SELECT {COLUMNS} FROM inventory_channel_sku_review_looks \
             WHERE account_id = $1 AND {FRESH} AND {what} = $3 AND provider_key = 'tcgplayer'"
        );
        let binds = [bind(&account), bind(&at), bind(&value)];
        let rows = db.query(&sql, &binds).await?;
        rows.first().map(Self::read).transpose()
    }

    /// `readChannelSkuReviewLook`
    pub async fn named(
        db: &mut Session,
        account: &str,
        id: &str,
        at: &str,
    ) -> Result<Option<Self>, Failed> {
        Self::found(db, account, ("look_id", id), at).await
    }

    /// `completesChannelSkuReviewLook`: this reviewer was shown every page under this statement.
    pub fn is_whole(&self, by: &str, revision: i64) -> bool {
        self.by == by && self.revision == revision && self.next.is_none()
    }

    pub async fn forget(&self, db: &mut Session) -> Result<(), Failed> {
        db.execute(FORGET, &[bind(&self.id)]).await?;
        Ok(())
    }

    /// `recordChannelSkuReviewPage`: what its reviewer was shown with this page. None where the page
    /// continues nothing, and then what they were shown before stays.
    fn with(before: Option<Self>, by: &str, revision: i64, page: Page<'_>) -> Option<Self> {
        let Some(mut look) = before.filter(|look| look.revision == revision) else {
            return page.after.is_none().then(|| Self {
                id: None,
                by: by.to_owned(),
                revision,
                seen: page.seen,
                next: page.next,
            });
        };
        if page
            .after
            .is_some_and(|after| !look.seen.contains_key(after))
        {
            return None;
        }
        // It begins within what was shown, so together they are one run from the first page.
        look.next = match (page.next, look.next.take()) {
            (None, _) => None,
            (Some(next), Some(before)) => Some(if order(&before, &next).is_gt() {
                before
            } else {
                next
            }),
            (Some(next), None) => {
                let last = look.seen.keys().max_by(|one, other| order(one, other));
                let is_behind = last.is_some_and(|last| order(last, &next).is_ge());
                (!is_behind).then_some(next)
            }
        };
        look.seen.extend(page.seen);
        Some(look)
    }
}

/// `recordChannelSkuReviewLookPage` and `seesEveryHeldChannelSku`: the look a page is part of now,
/// and whether it shows everything that waits.
pub async fn record(
    db: &Pool,
    [account, by]: [&str; 2],
    revision: i64,
    page: Page<'_>,
) -> Result<(Option<String>, bool), Failed> {
    let at = now();
    let mut session = db.session().await?;
    session.begin().await?;
    let lock = format!("inventory.channel-sku-review-look:{account}:{by}");
    session.query(LOCK, &[bind(&lock)]).await?;
    let before = Look::found(&mut session, account, ("actor_id", by), &at).await?;
    let Some(look) = Look::with(before, by, revision, page) else {
        session.rollback().await?;
        return Ok((None, false));
    };
    session
        .execute(FORGET_OLD, &[bind(&account), bind(&at)])
        .await?;
    let seen = serde_json::to_string(&look.seen).map_err(|_| rows::unread())?;
    let binds: [Param<'_>; 7] = [
        bind(&look.id),
        bind(&account),
        bind(&by),
        (&look.revision, Type::INT8),
        bind(&seen),
        bind(&look.next),
        bind(&at),
    ];
    let kept = session.query(KEEP, &binds).await?;
    let id: String = column(kept.first().ok_or_else(rows::unread)?, "look_id")?;
    session.commit().await?;
    let mut is_whole = look.next.is_none();
    if is_whole {
        let rows = session
            .query(HAS_UNSEEN, &[bind(&account), bind(&seen)])
            .await?;
        is_whole = !column::<bool>(rows.first().ok_or_else(rows::unread)?, "unseen")?;
    }
    Ok((Some(id), is_whole))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn page<'a>(after: Option<&'a str>, seen: &[(&str, i64)], next: Option<&str>) -> Page<'a> {
        Page {
            after,
            seen: seen
                .iter()
                .map(|(sku, at)| ((*sku).to_owned(), *at))
                .collect(),
            next: next.map(str::to_owned),
        }
    }

    fn shown(look: &Look) -> (usize, Option<&str>) {
        (look.seen.len(), look.next.as_deref())
    }

    #[test]
    fn pages_make_one_run_from_the_first() {
        let first = Look::with(
            None,
            "usr_1",
            1,
            page(None, &[("8", 1), ("9", 1)], Some("9")),
        );
        let first = first.unwrap();
        assert_eq!(shown(&first), (2, Some("9")));
        assert!(!first.is_whole("usr_1", 1));

        let last = page(Some("9"), &[("10", 3)], None);
        let whole = Look::with(Some(first.clone()), "usr_1", 1, last).unwrap();
        assert_eq!(shown(&whole), (3, None));
        assert!(whole.is_whole("usr_1", 1));
        assert!(!whole.is_whole("usr_2", 1) && !whole.is_whole("usr_1", 2));

        // The first page again takes nothing back, and tells the revision it shows now.
        let again = page(None, &[("8", 2), ("9", 1)], Some("9"));
        let again = Look::with(Some(whole.clone()), "usr_1", 1, again).unwrap();
        assert_eq!((shown(&again), again.seen["8"]), ((3, None), 2));
        // A page that ends after all that was shown is not the last one.
        let longer = page(Some("9"), &[("10", 3), ("11", 1)], Some("11"));
        let longer = Look::with(Some(whole), "usr_1", 1, longer).unwrap();
        assert_eq!(shown(&longer), (4, Some("11")));
        let back = page(None, &[("8", 1), ("9", 1)], Some("9"));
        let back = Look::with(Some(longer), "usr_1", 1, back).unwrap();
        assert_eq!(shown(&back), (4, Some("11")));

        // One that continues nothing is no part of it.
        let skipped = || page(Some("99"), &[("100", 1)], None);
        assert_eq!(Look::with(Some(first.clone()), "usr_1", 1, skipped()), None);
        assert_eq!(Look::with(None, "usr_1", 1, skipped()), None);
        assert_eq!(
            Look::with(Some(first.clone()), "usr_1", 2, page(Some("9"), &[], None)),
            None
        );
        // Under another statement it begins anew.
        let anew = Look::with(Some(first), "usr_1", 2, page(None, &[], None)).unwrap();
        assert_eq!((shown(&anew), anew.revision), ((0, None), 2));
    }

    #[test]
    fn a_look_has_a_name_in_small_letters() {
        assert!(is_look("6f1e0f0a-1b2c-4d3e-8f90-0a1b2c3d4e5f"));
        assert!(!is_look("6F1E0F0A-1B2C-4D3E-8F90-0A1B2C3D4E5F"));
        assert!(!is_look("6f1e0f0a-1b2c-1d3e-8f90-0a1b2c3d4e5f"));
        assert!(!is_look(""));
    }
}

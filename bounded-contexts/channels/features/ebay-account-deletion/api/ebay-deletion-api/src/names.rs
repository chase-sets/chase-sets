//! The names of the keys eBay signed the notices that were kept with (`read-model/key-names.ts`), so that a host that
//! has just started knows them. The keys themselves always come from eBay.

use crate::authority::LONGEST;
use chase_sets_api_mounts::Failed;
use chase_sets_event_store::{Pool, Type, column};
use tokio::time::timeout;

pub const READ: &str =
    "SELECT key_name AS name FROM channels_ebay_notification_key_names WHERE environment=$1
         ORDER BY last_verified_at DESC, key_name LIMIT $2";

/// It leaves the newest names alone, this one among them. One that another host keeps meanwhile has a new time and stays.
pub const KEEP: &str = "WITH kept AS (
           INSERT INTO channels_ebay_notification_key_names (environment,key_name,last_verified_at)
           VALUES ($1,$2,statement_timestamp())
           ON CONFLICT (environment,key_name) DO UPDATE SET last_verified_at=EXCLUDED.last_verified_at
         )
         DELETE FROM channels_ebay_notification_key_names stored USING (
           SELECT key_name,last_verified_at FROM channels_ebay_notification_key_names
           WHERE environment=$1 AND key_name<>$2 ORDER BY last_verified_at DESC, key_name OFFSET $3
         ) oldest
         WHERE stored.environment=$1 AND stored.key_name=oldest.key_name
           AND stored.last_verified_at=oldest.last_verified_at";

/// How many names are kept.
pub const KEPT: i64 = 8;

pub struct Names {
    pub db: Pool,
    /// Which eBay knows them.
    pub environment: &'static str,
}

impl Names {
    /// None where they cannot be read now.
    pub async fn read(&self) -> Option<Vec<String>> {
        let read = async {
            let mut db = self.db.session().await?;
            let binds = [
                (&self.environment as _, Type::TEXT),
                (&KEPT as _, Type::INT8),
            ];
            let rows = db.query(READ, &binds).await?;
            let names: Result<Vec<String>, _> = rows.iter().map(|row| column(row, 0)).collect();
            Ok::<_, Failed>(names?)
        };
        let names = timeout(LONGEST, read).await.ok().and_then(Result::ok);
        if names.is_none() {
            tracing::warn!("The names of eBay's notification keys could not be read.");
        }
        names
    }

    /// Whether the name is kept for certain.
    pub async fn keep(&self, name: &str) -> bool {
        let keep = async {
            let mut db = self.db.session().await?;
            let binds = [
                (&self.environment as _, Type::TEXT),
                (&name as _, Type::TEXT),
                (&(KEPT - 1) as _, Type::INT8),
            ];
            db.query(KEEP, &binds).await?;
            Ok::<_, Failed>(())
        };
        let is_kept = matches!(timeout(LONGEST, keep).await, Ok(Ok(())));
        if !is_kept {
            tracing::warn!("The name of an eBay notification key could not be stored.");
        }
        is_kept
    }
}

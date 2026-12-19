//! Identity's account facts into `discovery_market_accounts`.
use super::bind::{Bind, execute, first_text, query};
use super::market::{
    account_remove_patch, account_upsert_patch, emit, emit_account_market_patches,
    remember_slug_redirect,
};
use crate::decode::{self, ACCOUNT_STREAM_PREFIX, Account, field, stream_id};
use crate::{CATALOG, IDENTITY, IDENTITY_ORDER};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{Error, Handler, Projection, measures},
    recovery::Reset,
};
use serde_json::{Map, Value};

/// `upsertRow` over `MARKET_ACCOUNT_CREATED_COLUMNS`, every column but the key
/// and `created_at` updated, guarded by `status_stream_version`.
const CREATED: &str = "INSERT INTO discovery_market_accounts (account_id, seller_slug, seller_display_name, seller_listing_availability_status, status, status_stream_version, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (account_id) DO UPDATE SET seller_slug = EXCLUDED.seller_slug, seller_display_name = EXCLUDED.seller_display_name, seller_listing_availability_status = EXCLUDED.seller_listing_availability_status, status = EXCLUDED.status, status_stream_version = EXCLUDED.status_stream_version, updated_at = EXCLUDED.updated_at WHERE discovery_market_accounts.status_stream_version < EXCLUDED.status_stream_version RETURNING account_id";

const CURRENT_SLUG: &str =
    "SELECT seller_slug FROM discovery_market_accounts WHERE account_id = $1";

const PROFILE_UPDATED: &str = "INSERT INTO discovery_market_accounts (
          account_id,
            seller_slug,
            seller_display_name,
            seller_listing_availability_status,
            updated_at
        ) VALUES ($1, $2, $3, 'available', $4)
        ON CONFLICT (account_id) DO UPDATE SET
          seller_slug = EXCLUDED.seller_slug,
          seller_display_name = EXCLUDED.seller_display_name,
          seller_listing_availability_status = COALESCE(discovery_market_accounts.seller_listing_availability_status, EXCLUDED.seller_listing_availability_status),
          updated_at = EXCLUDED.updated_at
        RETURNING status";

const STATUS: &str =
    "INSERT INTO discovery_market_accounts (account_id, status, status_stream_version, updated_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (account_id) DO UPDATE SET
       status = EXCLUDED.status,
       status_stream_version = EXCLUDED.status_stream_version,
       updated_at = EXCLUDED.updated_at
     WHERE discovery_market_accounts.status_stream_version < EXCLUDED.status_stream_version
     RETURNING account_id";

const BADGES: &str = "UPDATE discovery_market_accounts
     SET badges = CASE
         WHEN $2 THEN (
           SELECT COALESCE(jsonb_agg(value ORDER BY value), '[]'::jsonb)
           FROM (
             SELECT DISTINCT value
             FROM jsonb_array_elements_text(discovery_market_accounts.badges || jsonb_build_array($3::text)) AS badge(value)
           ) badges
         )
         ELSE COALESCE(
           (
             SELECT jsonb_agg(value ORDER BY value)
             FROM jsonb_array_elements_text(discovery_market_accounts.badges) AS badge(value)
             WHERE value <> $3
           ),
           '[]'::jsonb
         )
       END,
       founder_number = CASE
         WHEN $3 = 'founding-account' AND $2 THEN COALESCE($5, founder_number)
         WHEN $3 = 'founding-account' AND NOT $2 THEN NULL
         ELSE founder_number
       END,
       updated_at = $4
     WHERE account_id = $1";

pub struct Identity;

impl Projection for Identity {
    const REPLAY: Replay = IDENTITY;
    const ORDER: u32 = IDENTITY_ORDER;
    // context.json: the group resets by replay alone, over all six
    // subscriptions. The group's own reset runs once through its first member:
    // the incumbent's override in Discovery's index.ts clears the Catalog
    // member's staged Product Measure parts.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn reset(&self, handler: &mut Handler<'_>) -> Result<(), Error> {
        measures::reset(handler, CATALOG.checkpoint).await
    }
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        match row.kind.as_str() {
            "identity.account.created" => created(handler, row).await,
            "identity.account.profile-updated" => profile_updated(handler, row).await,
            "identity.account.suspended" => status(handler, row, "suspended").await,
            "identity.account.reactivated" => status(handler, row, "active").await,
            "identity.account.closed" => status(handler, row, "closed").await,
            "identity.account.badge-assigned" => badge(handler, row, true).await,
            "identity.account.badge-removed" => badge(handler, row, false).await,
            _ => Err(Error::State),
        }
    }
}

/// The upsert patch's account value. An undefined display name is a key
/// `JSON.stringify` drops.
fn public_account(
    account_id: &str,
    slug: &str,
    display_name: Option<&Value>,
    updated_at: &str,
) -> Value {
    let mut account = Map::new();
    account.insert("account_id".into(), account_id.into());
    account.insert("seller_slug".into(), slug.into());
    if let Some(name) = display_name {
        account.insert("seller_display_name".into(), name.clone());
    }
    account.insert("status".into(), "active".into());
    account.insert("updated_at".into(), updated_at.into());
    Value::Object(account)
}

async fn created(handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
    let Account {
        id: account_id,
        display_name,
        slug,
    } = decode::account_created(&row.payload)?;
    let recorded = Bind::text(&row.recorded_at);
    let projected = query(
        handler,
        CREATED,
        &[
            Bind::text(account_id),
            Bind::text(&slug),
            Bind::value(display_name)?,
            Bind::text("available"),
            Bind::text("active"),
            Bind::int(row.version),
            Bind::text(&row.recorded_at),
            recorded,
        ],
    )
    .await?;
    if projected.is_empty() {
        return Ok(());
    }
    let patch = account_upsert_patch(
        account_id,
        public_account(account_id, &slug, display_name, &row.recorded_at),
    );
    emit(handler, row, &format!("account:{account_id}"), &patch).await
}

async fn profile_updated(handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
    let Account {
        id: account_id,
        display_name,
        slug,
    } = decode::account_profile(&row.stream, &row.payload)?;
    let current = first_text(
        &query(handler, CURRENT_SLUG, &[Bind::text(account_id)]).await?,
        0,
    )?;
    let projected = query(
        handler,
        PROFILE_UPDATED,
        &[
            Bind::text(account_id),
            Bind::text(&slug),
            Bind::value(display_name)?,
            Bind::text(&row.recorded_at),
        ],
    )
    .await?;
    remember_slug_redirect(
        handler,
        "account",
        Bind::text(account_id),
        current.as_deref(),
        &slug,
        &row.recorded_at,
    )
    .await?;
    if first_text(&projected, 0)?.as_deref() != Some("active") {
        return Ok(());
    }
    let patch = account_upsert_patch(
        account_id,
        public_account(account_id, &slug, display_name, &row.recorded_at),
    );
    emit(handler, row, &format!("account:{account_id}"), &patch).await
}

/// `projectDiscoveryAccountStatus`, then the account's market patches and its
/// public account patch.
async fn status(handler: &mut Handler<'_>, row: &Fact, status: &str) -> Result<(), Error> {
    let account_id = stream_id(&row.stream, ACCOUNT_STREAM_PREFIX)?;
    let projected = query(
        handler,
        STATUS,
        &[
            Bind::text(account_id),
            Bind::text(status),
            Bind::int(row.version),
            Bind::text(&row.recorded_at),
        ],
    )
    .await?;
    if projected.is_empty() {
        return Ok(());
    }
    emit_account_market_patches(handler, row, &Bind::text(account_id)).await?;
    let patch = if status == "active" {
        let mut account = Map::new();
        account.insert("account_id".into(), account_id.into());
        account.insert("status".into(), "active".into());
        account.insert("updated_at".into(), row.recorded_at.as_str().into());
        account_upsert_patch(account_id, Value::Object(account))
    } else {
        account_remove_patch(account_id)
    };
    emit(handler, row, &format!("account:{account_id}"), &patch).await
}

/// `updateDiscoveryAccountBadges`; no realtime patch, as the incumbent.
async fn badge(handler: &mut Handler<'_>, row: &Fact, assigned: bool) -> Result<(), Error> {
    let account_id = stream_id(&row.stream, ACCOUNT_STREAM_PREFIX)?;
    let data = &row.payload;
    let badge = field(data, "badgeKey")?;
    // `founderNumber ?? null`; the removal passes none.
    let founder = if assigned {
        field(data, "founderNumber")?
    } else {
        None
    };
    execute(
        handler,
        BADGES,
        &[
            Bind::text(account_id),
            Bind::bool(assigned),
            Bind::value(badge)?,
            Bind::text(&row.recorded_at),
            Bind::value(founder)?,
        ],
    )
    .await
    .map(drop)
}

use crate::{
    resolution::{Form, Resolution, Statement, Target, candidate_json, resolve},
    selection::{Choice, Schema, Unreadable, choices_json, read_choices},
    vocabulary::{Facts, shared_printing},
};
pub use chase_sets_projection_runner::postgres::{Endpoint, Error, job::JobPass, sweeps::Done};
use chase_sets_projection_runner::postgres::{
    Handler,
    job::Schedule,
    steps::{Steps, run_steps_fenced},
    sweeps::Failed,
};
use serde_json::{Value, json};
use std::{num::NonZeroU32, time::Duration};

const INVENTORY: &str = "inventory";
/// `REMATCH_BATCH`.
pub(crate) const BATCH: i64 = 50;
/// No SKU is matched later in a pass than this.
pub(crate) const MATCHING: Duration = Duration::from_secs(10);

pub struct ChannelSkuRematch;

impl ChannelSkuRematch {
    pub const SCHEDULE: Schedule = Schedule {
        name: "inventory.channel-sku-rematch",
        target: INVENTORY,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
}

/// `claimChannelSkuLinksWithFacts`, leased for `REMATCH_LEASE_SECONDS` by the
/// database's clock.
pub(crate) const CLAIM: &str = "UPDATE inventory_channel_sku_links AS link
SET attempts = link.attempts + 1, claim_generation = link.claim_generation + 1,
  candidate_product_id = NULL, next_attempt_at = due.now + interval '600 seconds', updated_at = due.now
FROM (
  SELECT account_id, provider_key, sku_id, clock.now
  FROM inventory_channel_sku_links,
    (SELECT date_trunc('milliseconds', statement_timestamp()) AS now) AS clock
  WHERE state = 'matching' AND facts IS NOT NULL AND NOT ignored AND next_attempt_at <= clock.now
  ORDER BY next_attempt_at
  LIMIT $1
  FOR UPDATE OF inventory_channel_sku_links SKIP LOCKED
) AS due
WHERE link.account_id = due.account_id AND link.provider_key = due.provider_key AND link.sku_id = due.sku_id
RETURNING link.account_id, link.sku_id, link.revision, link.claim_generation, link.seller_marked_slab,
  link.facts::text AS facts, link.listing->>'number' AS listing_number";
/// Gives back claims this pass did not get to.
pub(crate) const RELEASE: &str = "UPDATE inventory_channel_sku_links AS link
SET attempts = link.attempts - 1, next_attempt_at = date_trunc('milliseconds', statement_timestamp())
FROM unnest($1::text[], $2::text[], $3::bigint[]) AS claimed (account_id, sku_id, claim_generation)
WHERE link.account_id = claimed.account_id AND link.provider_key = 'tcgplayer' AND link.sku_id = claimed.sku_id
  AND link.state = 'matching' AND link.claim_generation = claimed.claim_generation AND link.attempts > 0";
/// `forgetChannelSkuFacts`.
pub(crate) const FORGET: &str = "UPDATE inventory_channel_sku_links
SET facts = NULL, attempts = 0, next_attempt_at = date_trunc('milliseconds', statement_timestamp()),
  claim_generation = claim_generation + 1, revision = revision + 1,
  updated_at = date_trunc('milliseconds', statement_timestamp())
WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = $2 AND revision = $3 AND state = 'matching'
  AND claim_generation = $4";
/// `lockChannelSkuFormAssertion`: the statement, unanswered when there was none.
pub(crate) const STATE_FORM: &str =
    "INSERT INTO inventory_channel_sku_form_assertions (account_id, provider_key, updated_at)
VALUES ($1, 'tcgplayer', date_trunc('milliseconds', statement_timestamp()))
ON CONFLICT (account_id, provider_key) DO NOTHING";
pub(crate) const READ_FORM: &str = "SELECT assertion,
  to_char(asserted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS asserted_at
FROM inventory_channel_sku_form_assertions
WHERE account_id = $1 AND provider_key = 'tcgplayer' FOR SHARE";
/// Catalog's references for a SKU: its own, and the item its product maps to.
/// Several printings of a card are listed under one product, so such a SKU means
/// its printing's own active item when Catalog has one.
pub(crate) const REFERENCES: &str = "SELECT exact.catalog_item_id AS exact_item,
  exact.selected_options::text AS exact_options, COALESCE(
    (SELECT shared.catalog_item_id FROM inventory_catalog_external_catalog_item_references AS shared
     JOIN inventory_catalog_items AS item ON item.catalog_item_id = shared.catalog_item_id
     WHERE shared.provider_key = 'tcgplayer'
       AND shared.external_key = 'product:' || $2::text || ':' || $3::text AND item.status = 'active'),
    (SELECT product.catalog_item_id FROM inventory_catalog_external_catalog_item_references AS product
     WHERE product.provider_key = 'tcgplayer' AND product.external_key = 'product:' || $2::text)
  ) AS product_item
FROM (SELECT 1) AS one
LEFT JOIN inventory_catalog_external_product_references AS exact
  ON exact.provider_key = 'tcgplayer' AND exact.external_key = 'sku:' || $1::text";
pub(crate) const ITEM: &str =
    "SELECT status, language_code, product_schema::text AS product_schema,
  card_variant, card_number
FROM inventory_catalog_items WHERE catalog_item_id = $1 FOR SHARE";
/// `holdsGradedChannelSkuUnit`.
pub(crate) const GRADED: &str = "SELECT EXISTS (
  SELECT 1 FROM inventory_items AS graded_item
  WHERE graded_item.account_id = $1 AND graded_item.catalog_catalog_item_id = $2
    AND graded_item.graded_card IS NOT NULL AND graded_item.total_quantity > 0) AS held";
/// `writeChannelSkuResolution` for a claim: nothing when the link moved on.
pub(crate) const WRITE: &str = "UPDATE inventory_channel_sku_links SET
  state = $5, reason = $6, catalog_item_id = $7, dimension_id = $8, selected_options = $9::text::jsonb,
  product_id = $10, question_options = $11::text::jsonb, form_evidence = $12::text::jsonb,
  raw_candidate = $13::text::jsonb, revision = revision + 1,
  updated_at = date_trunc('milliseconds', statement_timestamp())
WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = $2 AND revision = $3
  AND state = 'matching' AND claim_generation = $4";

/// One leased pass over at most one batch of reopened SKUs.
///
/// Of the pass it returns, `due` counts the SKUs it claimed, `ran` those whose
/// link it wrote and `acted` those matched to a Product. A SKU that fails is in
/// `failed` and due again after its claim runs out.
pub async fn run_channel_sku_rematch(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    run_steps_fenced(
        &ChannelSkuRematch::SCHEDULE,
        interval_ms,
        target,
        control,
        owner,
        async |steps: &mut Steps<'_>| pass(steps, MATCHING).await,
    )
    .await
}

/// A claimed SKU.
struct Claim {
    account: String,
    sku: String,
    revision: i64,
    generation: i64,
    marked_slab: bool,
    /// None when they can no longer be read as this SKU's facts.
    facts: Option<Facts>,
    listing: Option<String>,
}

pub(crate) async fn pass(steps: &mut Steps<'_>, matching: Duration) -> Result<Done, Error> {
    let claims = steps.on(INVENTORY, claim).await?;
    let (mut ran, mut acted) = (0, 0);
    let mut failed = Vec::new();
    for (at, claim) in claims.iter().enumerate() {
        if steps.elapsed() >= matching {
            release(steps, &claims[at..]).await;
            break;
        }
        let settled = steps
            .on(INVENTORY, async |handler: &mut Handler<'_>| {
                settle(handler, claim).await
            })
            .await;
        match settled {
            Ok(settled) => {
                ran += u64::from(settled != Settled::Stale);
                acted += u64::from(settled == Settled::Matched);
            }
            Err(Error::Drain) => return Err(Error::Drain),
            Err(Error::Lease) => {
                release(steps, &claims[at..]).await;
                return Err(Error::Lease);
            }
            Err(error) => failed.push(Failed {
                item: claim.sku.clone(),
                code: Some(match error {
                    Error::Handler | Error::State => "match-refused".into(),
                    _ => "match-unavailable".into(),
                }),
            }),
        }
    }
    Ok(Done {
        pass: JobPass::Ran {
            due: claims.len() as u64,
            ran,
            acted,
        },
        failed,
        amounts: Vec::new(),
    })
}

async fn claim(handler: &mut Handler<'_>) -> Result<Vec<Claim>, Error> {
    let claim = handler.prepare(CLAIM).await?;
    let rows = handler.query(&claim, &[&BATCH]).await?;
    rows.iter()
        .map(|row| {
            let read = || {
                let sku: String = row.try_get("sku_id")?;
                let facts: String = row.try_get("facts")?;
                let facts = serde_json::from_str(&facts).ok();
                let facts = facts.as_ref().and_then(Facts::read);
                Ok(Claim {
                    account: row.try_get("account_id")?,
                    revision: row.try_get("revision")?,
                    generation: row.try_get("claim_generation")?,
                    marked_slab: row.try_get("seller_marked_slab")?,
                    facts: facts.filter(|facts| facts.sku == sku),
                    listing: row.try_get("listing_number")?,
                    sku,
                })
            };
            read().map_err(|_: Unread| Error::State)
        })
        .collect()
}

/// A column that is not of the type it was created with.
struct Unread;
impl<E: std::error::Error> From<E> for Unread {
    fn from(_: E) -> Self {
        Self
    }
}

async fn release(steps: &mut Steps<'_>, claims: &[Claim]) {
    let accounts: Vec<&str> = claims.iter().map(|claim| claim.account.as_str()).collect();
    let skus: Vec<&str> = claims.iter().map(|claim| claim.sku.as_str()).collect();
    let generations: Vec<i64> = claims.iter().map(|claim| claim.generation).collect();
    // A claim it cannot give back is due again once it runs out.
    let _ = steps
        .settle(INVENTORY, async |handler: &mut Handler<'_>| {
            let release = handler.prepare(RELEASE).await?;
            handler
                .execute(&release, &[&accounts, &skus, &generations])
                .await
        })
        .await;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Settled {
    Matched,
    /// Asked about, held out, or its facts forgotten.
    Written,
    /// The link moved on since it was claimed.
    Stale,
}

/// Resolves a SKU and writes its link in one transaction. It holds the seller's
/// form statement and then the Catalog Item, in the incumbent's order, before it
/// reads what follows from them, so neither can change under the write.
async fn settle(handler: &mut Handler<'_>, claim: &Claim) -> Result<Settled, Error> {
    let Claim {
        account,
        sku,
        revision,
        generation,
        ..
    } = claim;
    let Some(facts) = &claim.facts else {
        let forget = handler.prepare(FORGET).await?;
        let forgotten = handler
            .execute(&forget, &[account, sku, revision, generation])
            .await?;
        return Ok(if forgotten == 1 {
            Settled::Written
        } else {
            Settled::Stale
        });
    };
    let raw = statement(handler, account).await?;
    let target = target(handler, facts).await?;
    let graded = match &target {
        Some(target) => {
            let graded = handler.prepare(GRADED).await?;
            let rows = handler.query(&graded, &[account, &target.item]).await?;
            let row = rows.first().ok_or(Error::State)?;
            row.try_get("held").map_err(|_| Error::State)?
        }
        None => false,
    };
    let form = Form {
        raw,
        may_be_slab: graded || claim.marked_slab,
    };
    let listing = claim.listing.as_deref().filter(|number| !number.is_empty());
    let resolution = resolve(facts, target.as_ref(), &form, listing);
    let item = target.map(|target| target.item);
    let written = Written::of(resolution);
    let write = handler.prepare(WRITE).await?;
    let changed = handler
        .execute(
            &write,
            &[
                account,
                sku,
                revision,
                generation,
                &written.state,
                &written.reason,
                &item,
                &written.dimension,
                &written.selected.to_string(),
                &written.product,
                &written.options.to_string(),
                &written.evidence.map(|evidence| evidence.to_string()),
                &written.raw.map(|raw| raw.to_string()),
            ],
        )
        .await?;
    Ok(match (changed, written.state) {
        (0, _) => Settled::Stale,
        (_, "matched") => Settled::Matched,
        _ => Settled::Written,
    })
}

/// A resolution as a link keeps it, beside its Catalog Item. A link held out
/// keeps that too, so that a change of the item reopens it.
struct Written {
    state: &'static str,
    reason: Option<&'static str>,
    dimension: Option<String>,
    options: Value,
    selected: Value,
    product: Option<String>,
    evidence: Option<Value>,
    raw: Option<Value>,
}

impl Written {
    fn of(resolution: Resolution) -> Self {
        let written = Self {
            state: "excluded",
            reason: None,
            dimension: None,
            options: json!([]),
            selected: json!([]),
            product: None,
            evidence: None,
            raw: None,
        };
        match resolution {
            Resolution::Excluded(reason) => Self {
                reason: Some(reason),
                ..written
            },
            Resolution::Matched { product, evidence } => Self {
                state: "matched",
                selected: choices_json(&product.choices),
                product: Some(product.id),
                evidence,
                ..written
            },
            Resolution::NeedsYou {
                question,
                dimension,
                options,
                selected,
                raw,
            } => Self {
                state: "needs-you",
                reason: Some(question),
                dimension: Some(dimension),
                options: json!(options),
                selected: choices_json(&selected),
                raw: raw.as_ref().map(candidate_json),
                ..written
            },
        }
    }
}

/// The seller's statement, held for the rest of the transaction. None unless it
/// says that listings are raw cards.
async fn statement(handler: &Handler<'_>, account: &String) -> Result<Option<Statement>, Error> {
    let state = handler.prepare(STATE_FORM).await?;
    handler.execute(&state, &[account]).await?;
    let read = handler.prepare(READ_FORM).await?;
    let rows = handler.query(&read, &[account]).await?;
    let row = rows.first().ok_or(Error::State)?;
    let text = |name: &str| row.try_get(name).map_err(|_| Error::State);
    let (assertion, asserted_at): (Option<String>, Option<String>) =
        (text("assertion")?, text("asserted_at")?);
    Ok(assertion
        .filter(|assertion| ["all-raw", "raw-except-marked"].contains(&assertion.as_str()))
        .zip(asserted_at)
        .map(|(assertion, asserted_at)| Statement {
            assertion,
            asserted_at,
        }))
}

/// `catalogTarget`, with the item held for the rest of the transaction.
async fn target(handler: &Handler<'_>, facts: &Facts) -> Result<Option<Target>, Error> {
    let references = handler.prepare(REFERENCES).await?;
    let shared = shared_printing(&facts.printing);
    let rows = handler
        .query(&references, &[&facts.sku, &facts.product, &shared])
        .await?;
    let row = rows.first().ok_or(Error::State)?;
    let text = |name: &str| row.try_get(name).map_err(|_| Error::State);
    let (exact, options): (Option<String>, Option<String>) =
        (text("exact_item")?, text("exact_options")?);
    let product_item: Option<String> = text("product_item")?;
    let exact_options: Option<Vec<Choice>> = match (&exact, options) {
        (Some(_), Some(options)) => Some(read_choices(&parsed(&options)?).map_err(unreadable)?),
        _ => None,
    };
    let Some(id) = exact.or_else(|| product_item.clone()) else {
        return Ok(None);
    };
    let item = handler.prepare(ITEM).await?;
    let rows = handler.query(&item, &[&id]).await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    let text = |name: &str| -> Result<Option<String>, Error> {
        row.try_get(name).map_err(|_| Error::State)
    };
    let schema = text("product_schema")?
        .map(|schema| parsed(&schema))
        .transpose()?;
    Ok(Some(Target {
        item: id,
        active: text("status")?.as_deref() == Some("active"),
        language: text("language_code")?.ok_or(Error::State)?,
        schema: Schema::read(schema.as_ref()).map_err(unreadable)?,
        exact: exact_options,
        product_item,
        variant: text("card_variant")?,
        number: text("card_number")?,
    }))
}

fn parsed(json: &str) -> Result<Value, Error> {
    serde_json::from_str(json).map_err(|_| Error::State)
}

fn unreadable(_: Unreadable) -> Error {
    Error::State
}

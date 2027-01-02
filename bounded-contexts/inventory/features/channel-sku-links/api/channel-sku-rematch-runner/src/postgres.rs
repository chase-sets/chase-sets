use crate::{
    editions::names_only_edition,
    links::{
        Card, GRADED, ITEM, PLACED, REFERENCES, STATE_FORM, Written, confirmed_printing,
        printing_lock,
    },
    resolution::{
        Form, PRINTING_CONFIRMATION, Resolution, Statement, Target, is_same_printing, resolve,
    },
    selection::{Choice, choices_json, read_choices},
    vocabulary::{Facts, shared_printing},
};
pub use chase_sets_projection_runner::postgres::{Endpoint, Error, job::JobPass, sweeps::Done};
use chase_sets_projection_runner::postgres::{
    Handler,
    job::Schedule,
    steps::{Steps, run_steps_fenced},
    sweeps::Failed,
};
use std::{num::NonZeroU32, time::Duration};

pub mod due;
pub mod record;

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
  link.seller_selection::text AS seller_selection, link.facts::text AS facts, link.listing->>'number' AS listing_number";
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
pub(crate) const READ_FORM: &str = "SELECT assertion,
  to_char(asserted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS asserted_at
FROM inventory_channel_sku_form_assertions
WHERE account_id = $1 AND provider_key = 'tcgplayer' FOR SHARE";
pub(crate) const LOCK: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";
/// `writeChannelSkuResolution` for a claim: nothing when the link moved on. What the seller answered
/// stays where nothing else is given.
pub(crate) const WRITE: &str = "UPDATE inventory_channel_sku_links SET
  state = $5, reason = $6, catalog_item_id = $7, dimension_id = $8, selected_options = $9::text::jsonb,
  product_id = $10, question_options = $11::text::jsonb, form_evidence = $12::text::jsonb,
  raw_candidate = $13::text::jsonb, facts = $14::text::jsonb,
  seller_selection = COALESCE($15::text::jsonb, seller_selection), revision = revision + 1,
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
    /// As it is stored.
    answers: String,
}

/// What a link holds of its listing and of its seller's answers.
struct Held<'a> {
    listing: Option<&'a str>,
    marked_slab: bool,
    /// Its `seller_selection`.
    answers: &'a str,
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
                    answers: row.try_get("seller_selection")?,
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
/// form statement, the card's printing where only the card may settle it or the seller
/// confirmed it, and then the Catalog Item, in the incumbent's order, before it reads what
/// follows from them, so none of them can change under the write.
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
    let held = Held {
        listing: claim.listing.as_deref(),
        marked_slab: claim.marked_slab,
        answers: &claim.answers,
    };
    let became = resolved(handler, account, facts, &held).await?;
    let link = (account.as_str(), sku.as_str(), *revision, *generation);
    let changed = became.keep(handler, link, facts).await?;
    Ok(match (changed, became.written.state) {
        (0, _) => Settled::Stale,
        (_, "matched") => Settled::Matched,
        _ => Settled::Written,
    })
}

/// What the facts of a SKU come to.
struct Became {
    /// The Catalog Item that is from.
    item: Option<String>,
    written: Written,
    /// What the seller answered that it was resolved with.
    answers: Vec<Choice>,
}

impl Became {
    async fn keep(
        &self,
        handler: &mut Handler<'_>,
        link: (&str, &str, i64, i64),
        facts: &Facts,
    ) -> Result<u64, Error> {
        let read = Some((facts, self.answers.as_slice()));
        writes(handler, link, self.item.as_deref(), &self.written, read).await
    }
}

/// What the facts of a SKU come to, with what its seller answered about it before. A printing that they
/// confirmed is asked about again where the card went to another one meanwhile.
async fn resolved(
    handler: &Handler<'_>,
    account: &str,
    facts: &Facts,
    held: &Held<'_>,
) -> Result<Became, Error> {
    let answers = serde_json::from_str(held.answers).map_err(|_| Error::State)?;
    let mut answers = read_choices(&answers).map_err(|_| Error::State)?;
    let is_printing = |choice: &Choice| choice.dimension == PRINTING_CONFIRMATION;
    let confirms = answers.iter().any(is_printing);
    let raw = statement(handler, account).await?;
    let listing = held.listing.filter(|number| !number.is_empty());
    // No card settles the printing of any other SKU, and those wait for nobody.
    let may_settle = confirms || names_only_edition(listing, &facts.printing);
    let mut target = target(handler, facts, may_settle.then_some(account)).await?;
    let graded = match &target {
        Some(target) if !raw.as_ref().is_some_and(Statement::is_of_all) => {
            let graded = handler.prepare(GRADED).await?;
            let rows = handler.query(&graded, &[&account, &target.item]).await?;
            let row = rows.first().ok_or(Error::State)?;
            row.try_get("held").map_err(|_| Error::State)?
        }
        _ => false,
    };
    let form = Form {
        raw,
        may_be_slab: graded || held.marked_slab,
    };
    let mut resolution = resolve(facts, target.as_ref(), &answers, &form, listing);
    let is_checked = match &resolution {
        Resolution::Excluded(_) => false,
        Resolution::Matched {
            settled_by_card: true,
            ..
        } => true,
        _ => confirms,
    };
    if let Some(target) = target.as_mut().filter(|_| is_checked)
        && holds_other_printing(handler, account, &target.item, facts).await?
    {
        target.holds_other_printing = true;
        answers.retain(|choice| !is_printing(choice));
        resolution = resolve(facts, Some(target), &answers, &form, listing);
    }
    Ok(Became {
        item: target.map(|target| target.item),
        written: Written::of(resolution),
        answers,
    })
}

/// `printingRefusal` of one listing: whether the seller has another printing of the card. Whoever asks
/// holds the card's printing lock.
async fn holds_other_printing(
    handler: &Handler<'_>,
    account: &str,
    card: &str,
    facts: &Facts,
) -> Result<bool, Error> {
    let placed = handler.prepare(PLACED).await?;
    let confirmed = confirmed_printing();
    let rows = handler
        .query(
            &placed,
            &[
                &account,
                &card,
                &facts.sku,
                &confirmed,
                &PRINTING_CONFIRMATION,
            ],
        )
        .await?;
    for row in &rows {
        let printing: Option<&str> = row.try_get("printing").map_err(|_| Error::State)?;
        let is_settled: bool = row.try_get("confirmed").map_err(|_| Error::State)?;
        if is_settled && printing.is_some_and(|of| !is_same_printing(of, &facts.printing)) {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Writes what a claimed SKU came to, with the facts and the seller's answers that is from, where there are
/// any. None was written when the link moved on.
async fn writes(
    handler: &mut Handler<'_>,
    (account, sku, revision, generation): (&str, &str, i64, i64),
    item: Option<&str>,
    written: &Written,
    from: Option<(&Facts, &[Choice])>,
) -> Result<u64, Error> {
    let write = handler.prepare(WRITE).await?;
    handler
        .execute(
            &write,
            &[
                &account,
                &sku,
                &revision,
                &generation,
                &written.state,
                &written.reason,
                &item,
                &written.dimension,
                &written.selected.to_string(),
                &written.product,
                &written.options.to_string(),
                &written.evidence.as_ref().map(ToString::to_string),
                &written.raw.as_ref().map(ToString::to_string),
                &from.map(|(facts, _)| facts.stored().to_string()),
                &from.map(|(_, answers)| choices_json(answers).to_string()),
            ],
        )
        .await
}

/// The seller's statement, held for the rest of the transaction. None unless it
/// says that listings are raw cards.
async fn statement(handler: &Handler<'_>, account: &str) -> Result<Option<Statement>, Error> {
    let state = handler.prepare(STATE_FORM).await?;
    handler.execute(&state, &[&account]).await?;
    let read = handler.prepare(READ_FORM).await?;
    let rows = handler.query(&read, &[&account]).await?;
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

/// `catalogTarget`, with the item held for the rest of the transaction, and before it the printing that
/// the card has for `settles`, the account whose SKU the card may settle.
async fn target(
    handler: &Handler<'_>,
    facts: &Facts,
    settles: Option<&str>,
) -> Result<Option<Target>, Error> {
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
    let options = options.filter(|_| exact.is_some());
    let Some(id) = exact.or_else(|| product_item.clone()) else {
        return Ok(None);
    };
    if let Some(account) = settles {
        let lock = handler.prepare(LOCK).await?;
        handler
            .query(&lock, &[&printing_lock(account, &id)])
            .await?;
    }
    let item = handler.prepare(ITEM).await?;
    let rows = handler.query(&item, &[&id]).await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    let text = |name: &str| -> Result<Option<String>, Error> {
        row.try_get(name).map_err(|_| Error::State)
    };
    let card = Card {
        id,
        status: text("status")?,
        language: text("language_code")?.ok_or(Error::State)?,
        schema: text("product_schema")?,
        variant: text("card_variant")?,
        number: text("card_number")?,
        blueprint: text("blueprint_id")?,
    };
    let target = card.target(options.as_deref(), product_item);
    target.map(Some).map_err(|_| Error::State)
}

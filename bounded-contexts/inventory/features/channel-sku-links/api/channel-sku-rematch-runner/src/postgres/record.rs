//! `recordEnrichment`: what a seller's extension read of a SKU, for the API that takes it in.

use super::{Held, resolved, writes};
use crate::{links::Written, vocabulary::Facts};
use chase_sets_projection_runner::postgres::{Error, Handler};

/// `RETRY_BASE_SECONDS` and `RETRY_CEILING_SECONDS`.
const FIRST_RETRY_SECONDS: i64 = 60;
const LAST_RETRY_SECONDS: i64 = 6 * 60 * 60;

/// The SKU an answer is for, while it waits for just that one.
pub const ASKED: &str = "SELECT revision, attempts, candidate_product_id, seller_marked_slab,
  seller_selection::text AS seller_selection, listing->>'number' AS listing_number
FROM inventory_channel_sku_links
WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = $2
  AND state = 'matching' AND claim_generation = $3 AND evidence_digest = $4";
/// `refuseChannelSkuCandidate`.
pub const REFUSE: &str = "UPDATE inventory_channel_sku_links
SET refused_product_ids = array_append(refused_product_ids, $5::text), candidate_product_id = NULL, attempts = 0,
  next_attempt_at = date_trunc('milliseconds', statement_timestamp()), claim_generation = claim_generation + 1,
  revision = revision + 1, updated_at = date_trunc('milliseconds', statement_timestamp())
WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = $2 AND revision = $3 AND state = 'matching'
  AND claim_generation = $4 AND candidate_product_id = $5::text";
/// `deferChannelSkuLink`.
pub const DEFER: &str = "UPDATE inventory_channel_sku_links
SET next_attempt_at = date_trunc('milliseconds', statement_timestamp()) + $5::bigint * interval '1 second',
  claim_generation = claim_generation + 1, revision = revision + 1,
  updated_at = date_trunc('milliseconds', statement_timestamp())
WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = $2 AND revision = $3 AND state = 'matching'
  AND claim_generation = $4";

/// An answer about one SKU.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Read {
    pub sku: String,
    /// Of the listing it was asked for.
    pub evidence: String,
    pub claim: i64,
    pub said: Said,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Said {
    Facts(Facts),
    /// The product does not list the SKU.
    Absent,
    /// Nothing that is an answer.
    Nothing,
}

/// Keeps one answer, in the transaction it is given. One for a SKU that was asked for again since, or that has
/// changed, changes nothing. What is no answer is asked for again later.
pub async fn record(handler: &mut Handler<'_>, account: &str, read: &Read) -> Result<(), Error> {
    let Read {
        sku,
        evidence,
        claim,
        said,
    } = read;
    let asked = handler.prepare(ASKED).await?;
    let rows = handler
        .query(&asked, &[&account, sku, claim, evidence])
        .await?;
    let Some(row) = rows.first() else {
        return Ok(());
    };
    let unread = |_| Error::State;
    let revision: i64 = row.try_get("revision").map_err(unread)?;
    let attempts: i32 = row.try_get("attempts").map_err(unread)?;
    let candidate: Option<String> = row.try_get("candidate_product_id").map_err(unread)?;
    let marked_slab: bool = row.try_get("seller_marked_slab").map_err(unread)?;
    let listing: Option<String> = row.try_get("listing_number").map_err(unread)?;
    let answers: String = row.try_get("seller_selection").map_err(unread)?;
    let link = (account, sku.as_str(), revision, *claim);
    let facts = match said {
        Said::Absent => {
            let Some(product) = candidate else {
                let gone = Written::not_found();
                writes(handler, link, None, &gone, None).await?;
                return Ok(());
            };
            let refuse = handler.prepare(REFUSE).await?;
            handler
                .execute(&refuse, &[&account, sku, &revision, claim, &product])
                .await?;
            return Ok(());
        }
        Said::Facts(facts) => Some(facts),
        Said::Nothing => None,
    };
    // Facts of another product than the one that was read prove nothing about it.
    let is_its = |facts: &&Facts| {
        facts.sku == *sku
            && candidate
                .as_ref()
                .is_none_or(|product| *product == facts.product)
    };
    let Some(facts) = facts.filter(is_its) else {
        let defer = handler.prepare(DEFER).await?;
        handler
            .execute(&defer, &[&account, sku, &revision, claim, &later(attempts)])
            .await?;
        return Ok(());
    };
    let held = Held {
        listing: listing.as_deref(),
        marked_slab,
        answers: &answers,
    };
    let became = resolved(handler, account, facts, &held).await?;
    became.keep(handler, link, facts).await?;
    Ok(())
}

/// `channelSkuRetryDelaySeconds`
fn later(attempts: i32) -> i64 {
    let doublings = (attempts - 1).clamp(0, 16);
    (FIRST_RETRY_SECONDS << doublings).min(LAST_RETRY_SECONDS)
}

#[cfg(test)]
mod tests {
    use super::*;

    const RUNTIME_TS: &str = include_str!("../../../runtime.ts");
    const STORE_TS: &str = include_str!("../../../../read-model/store.ts");

    fn flat(text: &str) -> String {
        text.split_whitespace().collect::<Vec<_>>().join(" ")
    }

    #[test]
    fn what_is_no_answer_is_asked_again_ever_later() {
        for (attempts, seconds) in [
            (0, 60),
            (1, 60),
            (2, 120),
            (9, 15_360),
            (10, 21_600),
            (99, 21_600),
        ] {
            assert_eq!(later(attempts), seconds, "{attempts}");
        }
        for rule in [
            "const RETRY_BASE_SECONDS = 60;",
            "const RETRY_CEILING_SECONDS = 6 * 60 * 60;",
            "const exponent = Math.min(Math.max(attempts - 1, 0), 16);",
            "return Math.min(RETRY_BASE_SECONDS * 2 ** exponent, RETRY_CEILING_SECONDS);",
        ] {
            assert!(RUNTIME_TS.contains(rule), "{rule}");
        }
    }

    #[test]
    fn an_answer_is_kept_as_the_typescript_keeps_it() {
        let runtime = flat(RUNTIME_TS);
        for rule in [
            "if ( !row || row.state !== \"matching\" || row.evidenceDigest !== result.evidenceDigest || row.claimGeneration !== result.claim ) {",
            "if (outcome.kind === \"sku-absent\" && row.candidateProductId !== null) { const refused = await refuseChannelSkuCandidate(",
            "write: { state: \"excluded\", facts: null, reason: \"not-found-on-channel\" },",
            "const otherProduct = row.candidateProductId !== null && facts?.productId !== row.candidateProductId;",
            "if (!facts || facts.skuId !== row.skuId || otherProduct) {",
            "const resolution = await resolveAndWrite(row, facts, { claimGeneration });",
        ] {
            assert!(runtime.contains(rule), "{rule}");
        }
        let store = flat(STORE_TS);
        for (statement, incumbent) in [
            (
                REFUSE,
                "SET refused_product_ids = array_append(refused_product_ids, $",
            ),
            (
                REFUSE,
                "::text), candidate_product_id = NULL, attempts = 0, next_attempt_at = ",
            ),
            (
                REFUSE,
                "claim_generation = claim_generation + 1, revision = revision + 1, updated_at = ",
            ),
            (
                REFUSE,
                "WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = $2 AND revision = $3 AND state = 'matching' AND claim_generation = $",
            ),
            (
                DEFER,
                "UPDATE inventory_channel_sku_links SET next_attempt_at = ",
            ),
            (
                DEFER,
                "claim_generation = claim_generation + 1, revision = revision + 1, updated_at = ",
            ),
            (
                ASKED,
                "WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = $2",
            ),
        ] {
            assert!(flat(statement).contains(incumbent), "native: {incumbent}");
            assert!(store.contains(incumbent), "incumbent: {incumbent}");
        }
    }
}

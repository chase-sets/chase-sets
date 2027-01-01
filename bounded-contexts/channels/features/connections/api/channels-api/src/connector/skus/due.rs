//! Which SKUs an extension is to read next: `claimSkuReads` of `api/transport.ts` over `issueSkuReadClaims` of
//! `read-model/sku-read-claims.ts`. Inventory says which are due, between two transactions of Channels', so what goes
//! wrong there leaves the extension without SKUs to read and changes nothing else of its claim.

use super::{COOLDOWN_MS, MOST, Scope, is_ours, may_read};
use crate::{
    connector::{
        Connector, INVENTORY, Identity, Refusal, finish,
        grants::{self, now_ms},
        work::{Ask, By},
    },
    inbound::on,
    iso,
    manual::bind::Said,
    read_on,
};
use chase_sets_api_mounts::Failed;
use chase_sets_event_store::{Session, now};
use chase_sets_inventory_channel_sku_rematch_runner::postgres::{
    due::{self, Work},
    record::{self, Read},
};
use chase_sets_projection_runner::postgres::Handler;
use serde_json::{Value, json};

/// `skuReadLeaseSeconds`
pub const LEASE_SECONDS: i64 = 120;
/// How much longer than that a read that is not answered keeps others away.
const LONGER_MS: i64 = 60_000;

pub const GRANTS: &str = "UPDATE channel_connector_pairings SET sku_reads_granted=$3
           WHERE connection_id=$1 AND pairing_id=$2 AND sku_reads_granted IS DISTINCT FROM $3";
pub const EXPORTED: &str = "SELECT 1 FROM channel_connector_inbound_events WHERE connection_id=$1 AND event_kind='export' LIMIT 1";
/// Whether TCGplayer is being read, or is to be left alone for a while.
pub const CLOSED: &str =
    "SELECT 1 FROM channel_connector_dispatch_windows WHERE connection_id=$1 AND not_before>$2";
/// The connection's turn, if nobody has it.
pub const TURN: &str = "INSERT INTO channel_connector_dispatch_windows(connection_id,pairing_id,reservation_id,nonce,cooldown_ms,not_before,completed)
     VALUES($1,$2,'sku-reads:'||$3::text,$3::uuid,$4,$5,false)
     ON CONFLICT(connection_id) DO UPDATE SET pairing_id=$2,reservation_id=EXCLUDED.reservation_id,
       nonce=EXCLUDED.nonce,cooldown_ms=$4,not_before=$5,completed=false
     WHERE channel_connector_dispatch_windows.not_before<=$6 RETURNING nonce";
pub const FORGET: &str =
    "DELETE FROM channel_connector_sku_read_claims WHERE connection_id=$1 AND lease_until<=$2";
/// Who is asked what.
pub const GIVE: &str = "INSERT INTO channel_connector_sku_read_claims AS issued
       (connection_id,sku_id,pairing_id,grant_id,account_id,product_id,evidence_digest,claim,lease,lease_until)
     SELECT $1,item.sku_id,$2,$3,$4,item.product_id,item.evidence_digest,item.claim,$6::uuid,$7
     FROM jsonb_to_recordset($5::jsonb) AS item(sku_id text, product_id text, evidence_digest text, claim bigint)
     ON CONFLICT (connection_id,sku_id) DO UPDATE SET pairing_id=EXCLUDED.pairing_id,grant_id=EXCLUDED.grant_id,
       account_id=EXCLUDED.account_id,product_id=EXCLUDED.product_id,evidence_digest=EXCLUDED.evidence_digest,
       claim=EXCLUDED.claim,lease=EXCLUDED.lease,lease_until=EXCLUDED.lease_until";

/// What is to be asked of Inventory.
enum Look {
    /// Whether there is a SKU to read, so that the seller is asked to allow it. Who has sent an export and has no SKU
    /// here yet is asked too, because only an extension that may read them has an export open any.
    Asks {
        has_export: bool,
    },
    Takes,
}

impl Connector {
    pub async fn sku_work(
        &self,
        by: By<'_>,
        is_granted: bool,
        identity: &mut Identity,
    ) -> Result<Option<Ask>, Refusal> {
        let mut held = self.hold(by.which()).await?;
        let look = async {
            self.let_in(&mut held, by.which(), by.access(), identity)
                .await?;
            match held.standing.is_active() {
                true => look(&mut held.db, by.of, is_granted).await,
                false => Ok(None),
            }
        };
        let look = look.await;
        let Some(look) = finish(held.db, look).await? else {
            return Ok(None);
        };
        Ok(self.looked(by, look, identity).await.unwrap_or_default())
    }

    async fn looked(
        &self,
        by: By<'_>,
        look: Look,
        identity: &mut Identity,
    ) -> Result<Option<Ask>, Refusal> {
        let account = by.of.account.to_owned();
        let Look::Asks { has_export } = look else {
            return Ok(self.given(by, identity).await?.map(Ask::Work));
        };
        let asks = async move |handler: &mut Handler<'_>| {
            Ok(due::waits(handler, &account).await?
                || has_export && !due::is_known(handler, &account).await?)
        };
        let (asks, _) = on(&self.inventory, INVENTORY, asks).await?;
        Ok(asks.then_some(Ask::Permission))
    }

    async fn given(&self, by: By<'_>, identity: &mut Identity) -> Result<Option<Value>, Refusal> {
        let account = by.of.account.to_owned();
        let (at, most) = (
            now_ms()?,
            MOST.try_into().map_err(|_| Refusal::Unavailable)?,
        );
        let times = (iso(at)?, iso(at + LEASE_SECONDS * 1000)?);
        let take = async move |handler: &mut Handler<'_>| {
            due::take(handler, &account, most, (&times.0, &times.1)).await
        };
        let (taken, _) = on(&self.inventory, INVENTORY, take).await?;
        let (work, others) = of_one(taken);
        // What no product is known of is looked at again later, and never guessed.
        let others = others.into_iter().map(|work| Read {
            sku: work.sku,
            evidence: work.evidence,
            claim: work.claim,
            said: record::Said::Nothing,
        });
        self.keep(by.of.account, others.collect()).await?;
        if work.is_empty() {
            return Ok(None);
        }
        let until = now_ms()? + LEASE_SECONDS * 1000;
        let mut held = self.hold(by.which()).await?;
        let given = async {
            self.let_in(&mut held, by.which(), by.access(), identity)
                .await?;
            // It may have been taken from the extension while Inventory was asked.
            if !held.standing.is_active() || !may_read(&mut held.db, by.of).await? {
                return Ok(false);
            }
            give(&mut held.db, by.of, &work, until).await
        };
        let given = given.await;
        // What is not given stays taken at Inventory until its time is over.
        let is_given = finish(held.db, given).await?;
        let items: Vec<_> = work.iter().map(told).collect();
        Ok(is_given.then(|| json!({ "expiresAt": until, "items": items })))
    }
}

/// The SKUs of the first product that is named, which one read of it answers, and the rest.
fn of_one(taken: Vec<Work>) -> (Vec<Work>, Vec<Work>) {
    let product = taken.iter().find_map(|work| work.product.clone());
    let is_of_it = |work: &Work| work.product.is_some() && work.product == product;
    taken.into_iter().partition(is_of_it)
}

fn told(work: &Work) -> Value {
    json!({
        "skuId": work.sku,
        "productId": work.product,
        "evidenceDigest": work.evidence,
        "claim": work.claim,
    })
}

/// Keeps whether the extension may read SKUs. None where nothing is to be looked for: for no working connection of the
/// account, or while TCGplayer is left alone.
async fn look(db: &mut Session, of: Scope<'_>, is_granted: bool) -> Result<Option<Look>, Refusal> {
    if !is_ours(db, of).await? {
        return Ok(None);
    }
    let granted = if is_granted { "true" } else { "false" };
    let params = [of.connection, of.pairing, granted].map(Said::from);
    db.query(GRANTS, &Said::all(&params)).await?;
    if !is_granted {
        let exported = read_on(db, EXPORTED, &Said::all(&params[..1])).await?;
        let has_export = !exported.is_empty();
        return Ok(Some(Look::Asks { has_export }));
    }
    let at = now();
    let params = [of.connection, &at].map(Said::from);
    let closed = read_on(db, CLOSED, &Said::all(&params)).await?;
    Ok(closed.is_empty().then_some(Look::Takes))
}

/// `issueSkuReadClaims`. False where somebody else has the connection's turn.
async fn give(db: &mut Session, of: Scope<'_>, work: &[Work], until: i64) -> Result<bool, Refusal> {
    let (at, lease) = (now(), grants::uuid()?);
    let (ends, closed) = (iso(until)?, iso(until + LONGER_MS)?);
    let rests = COOLDOWN_MS.to_string();
    let params = [of.connection, of.pairing, &lease, &rests, &closed, &at].map(Said::from);
    if db.query(TURN, &Said::all(&params)).await?.is_empty() {
        return Ok(false);
    }
    let params = [of.connection, &at].map(Said::from);
    db.query(FORGET, &Said::all(&params)).await?;
    let work = work.iter().map(|work| {
        json!({
            "sku_id": work.sku,
            "product_id": work.product,
            "evidence_digest": work.evidence,
            "claim": work.claim,
        })
    });
    let work = Value::Array(work.collect()).to_string();
    let params = [
        of.connection,
        of.pairing,
        of.grant,
        of.account,
        &work,
        &lease,
        &ends,
    ]
    .map(Said::from);
    db.query(GIVE, &Said::all(&params)).await?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_product_is_read_at_a_time() {
        let work = |sku: &str, product: Option<&str>| Work {
            sku: sku.into(),
            evidence: "e".into(),
            claim: 1,
            product: product.map(str::to_owned),
        };
        let skus = |work: &[Work]| {
            let skus = work.iter().map(|work| &*work.sku);
            skus.collect::<Vec<_>>().join(" ")
        };
        let taken = vec![
            work("1", None),
            work("2", Some("7")),
            work("3", Some("8")),
            work("4", Some("7")),
        ];
        let (one, others) = of_one(taken);
        assert_eq!((&*skus(&one), &*skus(&others)), ("2 4", "1 3"));
        let (one, others) = of_one(vec![work("1", None)]);
        assert_eq!((&*skus(&one), &*skus(&others)), ("", "1"));
        assert_eq!(told(&work("2", Some("7")))["productId"], "7");
    }
}

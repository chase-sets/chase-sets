//! The row of a label's postage operation, as `postage-operation-authority.ts` finds, reserves and moves
//! it.

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chase_sets_event_store::{DbError, Param, Session, ToSql, Type, column, now};
use chase_sets_fulfillment_postage_operation_runner::{
    PROVIDER,
    operation::{
        AMBIGUOUS, CLAIM, INVOKING, MOVE, Move, RESERVED, UNINSURED, VOID_LABEL, VOID_UNUSED,
    },
};
use serde_json::Value;
use sha2::{Digest, Sha256};

/// How long a request holds its operation, in seconds. The carrier's longest answer and the longest a
/// step is tried again afterwards fit into it.
const HOLDS: i32 = 120;

/// `findPostageOperationByDigest`
const FIND: &str = "\
SELECT operation.operation_id, operation.operation_kind, operation.target_key, operation.request_hash,
  operation.status, operation.lifecycle_generation, operation.closed_reason, operation.provider_invoked,
  operation.provider_label_id, operation.tracking_identifier, operation.request_json,
  operation.provider_result_json
FROM fulfillment_postage_label_operations AS operation
WHERE operation.tenant_id = $1
  AND operation.seller_account_id = $2
  AND operation.subject_id = $3
  AND operation.key_digest = $4
  AND operation.subject_kind = 'shipment'
  AND EXISTS (
    SELECT 1 FROM fulfillment_shipment_tenant_resolutions AS authority
    WHERE authority.shipment_id = operation.subject_id
      AND authority.status = 'resolved'
      AND authority.tenant_id = operation.tenant_id
      AND authority.seller_account_id = operation.seller_account_id
  )";

/// `reservePostageOperation` for one kind of subject, whose tenant and seller a table has by its id.
/// Without a key for the provider it keeps an attempt that came too late, because the label's target
/// already has an operation.
macro_rules! reserve {
    ($kind:literal, $authority:literal, $id:literal) => {
        concat!(
            "\
INSERT INTO fulfillment_postage_label_operations (
  operation_key, operation_id, operation_kind, subject_kind, subject_id, tenant_id, seller_account_id,
  key_digest, request_hash, target_key, provider_name, provider_mode, idempotency_key,
  provider_idempotency_key, request_json, status, lifecycle_generation, closed_reason, provider_invoked,
  created_at, updated_at, completed_at
)
SELECT 'postage-operation/v1:' || $1 || ':' || $2 || ':' || $4, 'pop_' || gen_random_uuid()::text, $5,
  '",
            $kind,
            "', $3, $1, $2, $4, $6, $7, $8, $9, COALESCE($12::text, ''), $12::text, $10::text::jsonb,
  CASE WHEN $12::text IS NULL THEN 'failed-safe' ELSE 'reserved' END, 0,
  CASE WHEN $12::text IS NULL THEN 'active-target-conflict' END, false,
  $11::text::timestamptz, $11::text::timestamptz,
  CASE WHEN $12::text IS NULL THEN $11::text::timestamptz END
WHERE EXISTS (
  SELECT 1 FROM ",
            $authority,
            " AS authority
  WHERE authority.",
            $id,
            " = $3
    AND authority.status = 'resolved'
    AND authority.tenant_id = $1
    AND authority.seller_account_id = $2
)
ON CONFLICT DO NOTHING
RETURNING operation_id"
        )
    };
}
const RESERVE: &str = reserve!(
    "shipment",
    "fulfillment_shipment_tenant_resolutions",
    "shipment_id"
);
const RESERVE_FOR_RECORD: &str = reserve!(
    "channel-fulfillment-record",
    "fulfillment_channel_fulfillment_record_tenant_resolutions",
    "channel_fulfillment_record_id"
);

/// `releasePostageOperationClaim`
const RELEASE: &str = "\
UPDATE fulfillment_postage_label_operations
SET claim_token = NULL, claim_expires_at = NULL, updated_at = $5::text::timestamptz
WHERE operation_id = $1 AND tenant_id = $2 AND claim_token = $3 AND lifecycle_generation = $4";

/// `takeOverBoughtPostageOperation`
const TAKE_OVER: &str = "\
UPDATE fulfillment_postage_label_operations
SET claim_token = gen_random_uuid()::text,
    lifecycle_generation = lifecycle_generation + 1,
    claim_expires_at = $4::text::timestamptz + $5::integer * interval '1 second',
    updated_at = $4::text::timestamptz
WHERE operation_id = $1 AND tenant_id = $2 AND lifecycle_generation = $3
  AND status = 'provider-succeeded'
RETURNING claim_token";

/// How an operation stands whose last claim is this one.
const STANDS: &str = "\
SELECT status FROM fulfillment_postage_label_operations
WHERE operation_id = $1 AND tenant_id = $2 AND claim_token = $3 AND lifecycle_generation = $4";

/// Whose operation it is, and of what: a shipment, or the record of a channel's order.
#[derive(Clone, Copy)]
pub struct Owner<'a> {
    pub tenant: &'a str,
    pub seller: &'a str,
    pub subject: &'a str,
}

/// An operation as a repeated request finds it.
#[derive(Debug)]
pub struct Operation {
    id: String,
    pub kind: String,
    pub target: Option<String>,
    pub hash: Option<String>,
    pub status: String,
    generation: i32,
    pub why: Option<String>,
    pub was_invoked: bool,
    pub label: Option<String>,
    pub tracking: Option<String>,
    pub request: Value,
    pub result: Option<Value>,
}

#[cfg(test)]
impl Operation {
    /// One that stands like this and has nothing else.
    pub fn standing(status: &str, why: Option<&str>, was_invoked: bool) -> Self {
        Self {
            id: "pop_1".into(),
            kind: "purchase-usps-label".into(),
            target: None,
            hash: None,
            status: status.into(),
            generation: 1,
            why: why.map(str::to_owned),
            was_invoked,
            label: None,
            tracking: None,
            request: Value::Null,
            result: None,
        }
    }
}

/// An operation to store.
pub struct New<'a> {
    pub digest: &'a str,
    pub kind: &'a str,
    pub hash: &'a str,
    pub target: &'a str,
    /// The provider's mode.
    pub mode: &'a str,
    pub request: &'a Value,
    pub at: &'a str,
}

/// The right to move an operation, until it lapses or another takes it.
pub struct Claim {
    pub id: String,
    token: String,
    generation: i32,
}

/// What a move came to.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Moved {
    Now,
    /// It is where it was to go, by this claim: the answer to an earlier try was lost.
    Before,
    /// The claim is over.
    Lost,
}

fn texts<'a, const N: usize>(of: &'a [&'a str; N]) -> [Param<'a>; N] {
    of.each_ref()
        .map(|text| (text as &(dyn ToSql + Sync), Type::TEXT))
}

impl Owner<'_> {
    pub async fn find(
        self,
        session: &mut Session,
        digest: &str,
    ) -> Result<Option<Operation>, DbError> {
        let of = [self.tenant, self.seller, self.subject, digest];
        let rows = session.query(FIND, &texts(&of)).await?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        Ok(Some(Operation {
            id: column(row, 0)?,
            kind: column(row, 1)?,
            target: column(row, 2)?,
            hash: column(row, 3)?,
            status: column(row, 4)?,
            generation: column(row, 5)?,
            why: column(row, 6)?,
            was_invoked: column(row, 7)?,
            label: column(row, 8)?,
            tracking: column(row, 9)?,
            request: column(row, 10)?,
            result: column(row, 11)?,
        }))
    }

    /// The new operation's id for a shipment, or None where its key or its target has one already.
    pub async fn reserve(
        self,
        session: &mut Session,
        new: &New<'_>,
        is_late: bool,
    ) -> Result<Option<String>, DbError> {
        self.insert(RESERVE, session, new, is_late).await
    }

    /// The same for the record of a channel's order.
    pub async fn reserve_for_record(
        self,
        session: &mut Session,
        new: &New<'_>,
        is_late: bool,
    ) -> Result<Option<String>, DbError> {
        self.insert(RESERVE_FOR_RECORD, session, new, is_late).await
    }

    async fn insert(
        self,
        sql: &str,
        session: &mut Session,
        new: &New<'_>,
        is_late: bool,
    ) -> Result<Option<String>, DbError> {
        let request = new.request.to_string();
        let of = [
            self.tenant,
            self.seller,
            self.subject,
            new.digest,
            new.kind,
            new.hash,
            new.target,
            PROVIDER,
            new.mode,
            &request,
            new.at,
        ];
        let key = (!is_late).then(|| provider_key(new.digest));
        let mut params = texts(&of).to_vec();
        params.push((&key, Type::TEXT));
        let rows = session.query(sql, &params).await?;
        rows.first().map(|row| column(row, 0)).transpose()
    }

    /// Takes a new operation, so that this request alone may ask the carrier: `claimReservedPostageOperation`
    /// and the move to `invoking`.
    pub async fn take(self, session: &mut Session, id: String) -> Result<Option<Claim>, DbError> {
        let Some(claim) = Claim::reserved(session, self.tenant, id, 0, HOLDS).await? else {
            return Ok(None);
        };
        let invoking = Move {
            invoked: Some(true),
            ..Move::to(INVOKING)
        };
        let moved = claim
            .shift(session, self.tenant, RESERVED, &invoking)
            .await?;
        Ok((moved == Moved::Now).then_some(claim))
    }

    /// Takes a bought operation over from whoever holds it.
    pub async fn take_over(
        self,
        session: &mut Session,
        operation: &Operation,
    ) -> Result<Option<Claim>, DbError> {
        let at = now();
        let rows = session
            .query(
                TAKE_OVER,
                &[
                    (&operation.id, Type::TEXT),
                    (&self.tenant, Type::TEXT),
                    (&operation.generation, Type::INT4),
                    (&at, Type::TEXT),
                    (&HOLDS, Type::INT4),
                ],
            )
            .await?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        Ok(Some(Claim {
            token: column(row, 0)?,
            id: operation.id.clone(),
            generation: operation.generation + 1,
        }))
    }
}

impl Claim {
    /// `claimReservedPostageOperation`: takes a reserved operation as it was read, unless somebody has it.
    pub async fn reserved(
        session: &mut Session,
        tenant: &str,
        id: String,
        generation: i32,
        seconds: i32,
    ) -> Result<Option<Self>, DbError> {
        Self::of(session, tenant, id, generation, RESERVED, seconds).await
    }

    /// `claimAmbiguousPostageOperation`: takes the operation again as one of which nobody knows what came, unless this
    /// claim holds or somebody took it since.
    pub async fn again(
        &self,
        session: &mut Session,
        tenant: &str,
        seconds: i32,
    ) -> Result<Option<Self>, DbError> {
        let (id, generation) = (self.id.clone(), self.generation);
        Self::of(session, tenant, id, generation, AMBIGUOUS, seconds).await
    }

    /// `reserved` for one that stands like this: `claimPostageOperationForFinalization` of a bought one.
    pub async fn of(
        session: &mut Session,
        tenant: &str,
        id: String,
        generation: i32,
        status: &str,
        seconds: i32,
    ) -> Result<Option<Self>, DbError> {
        let at = now();
        let of: [Param<'_>; 6] = [
            (&id, Type::TEXT),
            (&tenant, Type::TEXT),
            (&generation, Type::INT4),
            (&status, Type::TEXT),
            (&at, Type::TEXT),
            (&seconds, Type::INT4),
        ];
        let rows = session.query(CLAIM, &of).await?;
        let token = rows.first().map(|row| column(row, 0)).transpose()?;
        Ok(token.map(|token| Self {
            id,
            token,
            generation: generation + 1,
        }))
    }

    /// Lets another take the operation at once.
    pub async fn release(&self, session: &mut Session, tenant: &str) -> Result<(), DbError> {
        let at = now();
        let of: [Param<'_>; 5] = [
            (&self.id, Type::TEXT),
            (&tenant, Type::TEXT),
            (&self.token, Type::TEXT),
            (&self.generation, Type::INT4),
            (&at, Type::TEXT),
        ];
        session.execute(RELEASE, &of).await.map(|_| ())
    }

    /// Moves the operation, as long as the claim holds.
    pub async fn shift(
        &self,
        session: &mut Session,
        tenant: &str,
        from: &str,
        to: &Move<'_>,
    ) -> Result<Moved, DbError> {
        let at = now();
        let [shipment, label, tracking] = &to.ids;
        let moved = session
            .execute(
                MOVE,
                &[
                    (&self.id, Type::TEXT),
                    (&tenant, Type::TEXT),
                    (&self.token, Type::TEXT),
                    (&self.generation, Type::INT4),
                    (&at, Type::TEXT),
                    (&to.to, Type::TEXT),
                    (&to.invoked, Type::BOOL),
                    (shipment, Type::TEXT),
                    (label, Type::TEXT),
                    (tracking, Type::TEXT),
                    (&to.result, Type::TEXT),
                    (&to.why, Type::TEXT),
                    (&to.completed, Type::TEXT),
                    (&from, Type::TEXT),
                ],
            )
            .await?;
        if moved == 1 {
            return Ok(Moved::Now);
        }
        self.stands(session, tenant, to.to).await
    }

    /// Closes a purchase whose label is not used, and keeps its void for the reconciliation to ask for.
    pub async fn give_back(
        &self,
        session: &mut Session,
        tenant: &str,
        [shipment, label]: [&str; 2],
        tracking: Option<&str>,
        why: &'static str,
        request: &Value,
    ) -> Result<Moved, DbError> {
        let (at, request) = (now(), request.to_string());
        let rows = session
            .query(
                VOID_UNUSED,
                &[
                    (&self.id, Type::TEXT),
                    (&tenant, Type::TEXT),
                    (&self.token, Type::TEXT),
                    (&self.generation, Type::INT4),
                    (&at, Type::TEXT),
                    (&shipment, Type::TEXT),
                    (&label, Type::TEXT),
                    (&tracking, Type::TEXT),
                    (&request, Type::TEXT),
                    (&INVOKING, Type::TEXT),
                    (&why, Type::TEXT),
                ],
            )
            .await?;
        if !rows.is_empty() {
            return Ok(Moved::Now);
        }
        self.stands(session, tenant, "failed-safe").await
    }

    /// `giveBackUncharged`: records that the label of a channel's order came without its insurance, and its
    /// void with what the reconciliation asks for, both or neither. The purchase stays open until its
    /// money went back.
    pub async fn give_back_uncharged(
        &self,
        session: &mut Session,
        tenant: &str,
        from: &str,
        label: &str,
        request: &Value,
    ) -> Result<Moved, DbError> {
        let given_up = Move {
            invoked: Some(true),
            ids: [None, Some(label), None],
            why: Some(UNINSURED),
            ..Move::to(RESERVED)
        };
        session.begin().await?;
        let moved = self.shift(session, tenant, from, &given_up).await?;
        if moved != Moved::Now {
            session.rollback().await?;
            return Ok(moved);
        }
        let (at, request) = (now(), request.to_string());
        let of = [self.id.as_str(), tenant, &request, &at];
        // It has none yet, because a void needs a label that was bought, or this.
        if session.query(VOID_LABEL, &texts(&of)).await?.is_empty() {
            session.rollback().await?;
            return Err(DbError::Column);
        }
        session.commit().await?;
        Ok(moved)
    }

    async fn stands(
        &self,
        session: &mut Session,
        tenant: &str,
        at: &str,
    ) -> Result<Moved, DbError> {
        let of: [Param<'_>; 4] = [
            (&self.id, Type::TEXT),
            (&tenant, Type::TEXT),
            (&self.token, Type::TEXT),
            (&self.generation, Type::INT4),
        ];
        let rows = session.query(STANDS, &of).await?;
        let status: Option<&str> = rows.first().map(|row| column(row, 0)).transpose()?;
        Ok(if status == Some(at) {
            Moved::Before
        } else {
            Moved::Lost
        })
    }
}

/// `opaqueProviderKey`
pub fn provider_key(digest: &str) -> String {
    let key = Sha256::digest(format!("postage-provider/v1\n{digest}"));
    format!("cs_ful_{}", URL_SAFE_NO_PAD.encode(key))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The value is `opaqueProviderKey`'s for the same input.
    #[test]
    fn the_provider_is_sent_a_key_that_says_nothing() {
        assert_eq!(
            provider_key("digest"),
            "cs_ful_QLcccjrg8Wut1qC4vI0yakWARGxjcThSU8-kyuZKlQo"
        );
    }
}

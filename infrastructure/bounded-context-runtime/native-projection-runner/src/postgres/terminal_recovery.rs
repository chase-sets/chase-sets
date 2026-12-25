//! The recovery of a request whose preparation ended before its terminal was
//! opened: `advanceRequestTerminalRecovery` and
//! `drainAbortedOwnerReservationsInTransaction` of
//! event-core-postgres/owner-stream-reservation.ts.
//!
//! The consumer's store keeps a witness of each such request. Once the
//! preparation's deadline has passed, one step claims the witness, the owner of
//! the decision records that it is recovering it, and the next step publishes an
//! aborted terminal. Only then may each owner release what the request reserved.
//! Every step commits before the next, so another worker can go on from any of
//! them.
use super::{
    Error, Handler,
    predicate::{BOUND, OWNER_LOCK, TERMINAL_LOCK, reservation, same, valid},
};
use crate::js;
use serde_json::Value;

const IDENTITY: &str = "SELECT store_id, incarnation FROM event_configuration_store_identity WHERE singleton = true FOR SHARE";
const WITNESS: &str = "SELECT token::text, consumer_incarnation, status, binding FROM event_request_terminal_witnesses WHERE consumer_store_id = $1 AND request_id = $2 FOR UPDATE";
const TERMINAL: &str = "SELECT binding, status FROM event_request_terminals WHERE consumer_store_id = $1 AND request_id = $2 FOR UPDATE";
const CLAIM: &str = "UPDATE event_request_terminal_witnesses SET status = 'CLAIMED', binding = $4 WHERE consumer_store_id = $1 AND request_id = $2 AND token = $3::text::uuid AND status = 'VIRGIN' AND clock_timestamp() >= $5::text::timestamptz";
const ISSUE: &str = "UPDATE event_request_terminal_witnesses SET status = 'ISSUING' WHERE consumer_store_id = $1 AND request_id = $2 AND token = $3::text::uuid AND status = 'CLAIMED' AND binding = $4";
/// The store's triggers seal the witness as this row goes in.
const PUBLISH: &str = "INSERT INTO event_request_terminals (consumer_store_id, request_id, status, binding, created_at, updated_at) VALUES ($1,$2,'ABORTED',$3,now(),now())";
const SEALED: &str = "SELECT 1 FROM event_request_terminal_witnesses WHERE consumer_store_id = $1 AND request_id = $2 AND token = $3::text::uuid AND binding = $4 AND status = 'ISSUED'";
const MEMBER: &str = "SELECT reservation_id, operation_id, owner_stream_id, purpose, resource_key, consumer_store_id, consumer_incarnation, request_id, seal_version, store_incarnation, target, command_fingerprint, status, release_status FROM event_owner_stream_reservations WHERE reservation_id = $1 FOR UPDATE";
const RELEASE: &str = "UPDATE event_owner_stream_reservations SET status = 'RELEASED', release_status = 'ABORTED', released_at = now() WHERE reservation_id = ANY($1::text[]) AND status = 'OPEN'";

/// The step a request's recovery has reached at its consumer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Advance {
    /// The witness is claimed, so the terminal can no longer be opened.
    Claimed,
    /// This step published the aborted terminal.
    Published,
    /// A step before this one published the aborted terminal.
    Issued,
}

/// `sameRequestTerminalBinding`: whether the members that make a binding are one
/// identity. Any other member does not count.
pub fn same_terminal(a: &Value, b: &Value) -> bool {
    let named = [
        "consumerStoreId",
        "consumerIncarnation",
        "requestId",
        "commandFingerprint",
        "target",
        "preparationDeadline",
        "reservations",
    ];
    let equal = |name: &str| matches!((a.get(name), b.get(name)), (Some(a), Some(b)) if same(a, b));
    let start = "preparationNotBefore";
    named.into_iter().all(equal)
        && (equal(start) || (a.get(start).is_none() && b.get(start).is_none()))
}

impl Handler<'_> {
    /// One step of a request's recovery at its consumer, this handler's store.
    /// `recovering` is whether the owner has recorded that it recovers the
    /// decision. `None` when there is nothing to do: the terminal was opened, the
    /// deadline has not passed, or the witness is missing or another's.
    ///
    /// `None` too when this store is not the consumer the binding names, which
    /// the incumbent asks of its routes before it takes the step.
    pub async fn advance_terminal(
        &self,
        binding: &Value,
        token: &str,
        recovering: bool,
    ) -> Result<Option<Advance>, Error> {
        if !valid(binding) {
            return Err(Error::State);
        }
        let text = |name: &str| binding[name].as_str().ok_or(Error::State);
        let (store, incarnation) = (text("consumerStoreId")?, text("consumerIncarnation")?);
        let (request, deadline) = (text("requestId")?, text("preparationDeadline")?);
        self.rows(BOUND, &[]).await?;
        self.rows(TERMINAL_LOCK, &[&store, &request]).await?;
        if self.identity().await? != Some((store.to_owned(), incarnation.to_owned())) {
            return Ok(None);
        }
        let failed = |_| Error::State;
        let witnesses = self.rows(WITNESS, &[&store, &request]).await?;
        let terminals = self.rows(TERMINAL, &[&store, &request]).await?;
        let Some(witness) = witnesses.first() else {
            return Ok(None);
        };
        let held: Option<String> = witness.try_get(0).map_err(failed)?;
        let consumer: String = witness.try_get(1).map_err(failed)?;
        let status: String = witness.try_get(2).map_err(failed)?;
        let claimed: Option<Value> = witness.try_get(3).map_err(failed)?;
        if held.as_deref() != Some(token) || consumer != incarnation {
            return Ok(None);
        }
        if status == "VIRGIN" && terminals.is_empty() && !recovering {
            let claimed = self
                .run(CLAIM, &[&store, &request, &token, binding, &deadline])
                .await?;
            return Ok((claimed == 1).then_some(Advance::Claimed));
        }
        if !claimed.is_some_and(|claimed| same_terminal(&claimed, binding)) {
            return Ok(None);
        }
        if let Some(terminal) = terminals.first() {
            let published: Value = terminal.try_get(0).map_err(failed)?;
            let outcome: String = terminal.try_get(1).map_err(failed)?;
            let issued = status == "ISSUED"
                && recovering
                && outcome == "ABORTED"
                && same_terminal(&published, binding);
            return Ok(issued.then_some(Advance::Issued));
        }
        if status != "CLAIMED" {
            return Ok(None);
        }
        if !recovering {
            return Ok(Some(Advance::Claimed));
        }
        let issuing = self
            .run(ISSUE, &[&store, &request, &token, binding])
            .await?;
        if issuing != 1 {
            return Ok(None);
        }
        let published = self.run(PUBLISH, &[&store, &request, binding]).await?;
        let sealed = self
            .rows(SEALED, &[&store, &request, &token, binding])
            .await?;
        if published != 1 || sealed.len() != 1 {
            return Err(Error::State);
        }
        Ok(Some(Advance::Published))
    }

    /// Releases what an aborted request reserved here, this handler's store being
    /// `store`. `members` are the request's reservations it holds. False when one
    /// of them is not exactly as the request made it, was released otherwise, or
    /// was sealed by another store. `never_reserved` allows one that is missing: a
    /// preparation that stopped early never made it, and the aborted terminal
    /// keeps it from counting if it is made now.
    pub async fn drain_aborted(
        &self,
        store: &str,
        members: &[Value],
        never_reserved: bool,
    ) -> Result<bool, Error> {
        if members.is_empty() {
            return Ok(true);
        }
        self.rows(BOUND, &[]).await?;
        let mut keys = members
            .iter()
            .map(|member| member["ownerStreamId"].as_str().map(str::to_owned))
            .collect::<Option<Vec<_>>>()
            .ok_or(Error::State)?;
        js::sort(&mut keys);
        keys.dedup();
        for key in &keys {
            self.rows(OWNER_LOCK, &[key]).await?;
        }
        let Some((id, incarnation)) = self.identity().await? else {
            return Ok(false);
        };
        if id != store
            || members
                .iter()
                .any(|member| member["seal"]["storeIncarnation"] != incarnation.as_str())
        {
            return Ok(false);
        }
        let mut open: Vec<&str> = Vec::new();
        for member in members {
            let id = member["reservationId"].as_str().ok_or(Error::State)?;
            let rows = self.rows(MEMBER, &[&id]).await?;
            let Some(row) = rows.first() else {
                if never_reserved {
                    continue;
                }
                return Ok(false);
            };
            if !reservation(row).is_some_and(|held| same(&held.input, member)) {
                return Ok(false);
            }
            let status: String = row.try_get(12).map_err(|_| Error::State)?;
            let released: Option<String> = row.try_get(13).map_err(|_| Error::State)?;
            match (status.as_str(), released.as_deref()) {
                ("OPEN", None) => open.push(id),
                ("RELEASED", Some("ABORTED")) => {}
                _ => return Ok(false),
            }
        }
        if !open.is_empty() && self.run(RELEASE, &[&open]).await? != open.len() as u64 {
            return Err(Error::State);
        }
        Ok(true)
    }

    /// This store's id and incarnation, held until the transaction ends.
    async fn identity(&self) -> Result<Option<(String, String)>, Error> {
        let rows = self.rows(IDENTITY, &[]).await?;
        let [row] = rows.as_slice() else {
            return Ok(None);
        };
        match (row.try_get(0), row.try_get(1)) {
            (Ok(id), Ok(incarnation)) => Ok(Some((id, incarnation))),
            _ => Err(Error::State),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const STORE_TS: &str =
        include_str!("../../../../event-core-postgres/owner-stream-reservation.ts");

    /// One space for every run of them, and no cast of a bound text.
    fn bare(sql: &str) -> String {
        sql.replace("::text::", "::")
            .replace("$3::uuid", "$3")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
    }

    #[test]
    fn the_steps_run_the_incumbent_statements() {
        let incumbent = STORE_TS
            .split_once("async function lockWitness(")
            .and_then(|(_, rest)| {
                rest.split_once("export function createPostgresOwnerStreamReservationStore(")
            })
            .unwrap()
            .0;
        let columns = STORE_TS
            .split_once("const RESERVATION_COLUMNS =")
            .and_then(|(_, rest)| rest.split('"').nth(1))
            .unwrap();
        let incumbent = bare(&incumbent.replace("${RESERVATION_COLUMNS}", columns));
        for sql in [
            IDENTITY, TERMINAL, CLAIM, ISSUE, PUBLISH, SEALED, MEMBER, RELEASE,
        ] {
            assert!(incumbent.contains(&bare(sql)), "{sql}");
        }
        assert!(incumbent.contains(&WITNESS.replace("token::text", "token")));
        // The locks, the registration's insert and the statements above, no more.
        assert_eq!(incumbent.matches("client.query").count(), 11);
    }

    #[test]
    fn a_terminal_is_its_named_members_whatever_their_order() {
        let binding = json!({
            "consumerStoreId": "marketplace",
            "consumerIncarnation": "one",
            "requestId": "r",
            "commandFingerprint": "f",
            "target": { "a": 1, "b": [2] },
            "preparationDeadline": "2026-01-01T00:01:00.000Z",
            "preparationNotBefore": "2026-01-01T00:00:00.000Z",
            "reservations": [],
        });
        let with = |name: &str, value: Value| {
            let mut other = binding.clone();
            other[name] = value;
            other
        };
        assert!(same_terminal(&binding, &with("status", json!("OPEN"))));
        let reordered = with("target", json!({ "b": [2.0], "a": 1 }));
        assert!(same_terminal(&binding, &reordered));
        for (name, value) in [
            ("requestId", json!("other")),
            ("target", json!({ "a": 1, "b": [3] })),
            ("reservations", json!([1])),
            ("preparationNotBefore", json!("2026-01-01T00:00:01.000Z")),
        ] {
            assert!(!same_terminal(&binding, &with(name, value)), "{name}");
        }
        let mut open = binding.clone();
        open.as_object_mut().unwrap().remove("preparationNotBefore");
        assert!(!same_terminal(&binding, &open) && !same_terminal(&open, &binding));
        assert!(same_terminal(&open, &open));
        open.as_object_mut().unwrap().remove("target");
        assert!(!same_terminal(&open, &open));
    }
}

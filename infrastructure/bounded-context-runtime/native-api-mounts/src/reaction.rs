//! The wait for what a reaction made of a write: first until it has handled the write's events, then
//! until the projections behind the read have applied what it appended.
//!
//! A reaction's checkpoint says that it is past a write, not what it wrote. Its record of each
//! handled event does, so a read of an order waits for the order that an accepted offer became.

use crate::{
    Failed, Hosted,
    freshness::{Item, Source, Statuses},
};
use chase_sets_event_store::{Pool, Type, column};

/// `readConsistencySourceEvents`, by id and by position.
const BY_ID: &str = "SELECT event_id, stream_id, global_position, event_type = ANY($2::text[]) \
    FROM event_store_events WHERE event_id = ANY($1::text[])";
const BY_POSITION: &str = "SELECT event_id, stream_id, global_position, event_type = ANY($2::text[]) \
    FROM event_store_events WHERE global_position = ANY($1::bigint[])";

/// `readConsistencyApplications`
const APPLICATIONS: &str = "SELECT application.status IS NOT DISTINCT FROM 'applied', application.output_global_positions::bigint[], \
    EXISTS (SELECT 1 FROM event_projection_poison_events AS poison \
        WHERE poison.projection_key = $1 AND poison.event_id = event.event_id AND poison.state IN ('blocked', 'retrying')) \
        OR EXISTS (SELECT 1 FROM event_projection_blocked_streams AS blocked \
        WHERE blocked.projection_key = $1 AND blocked.stream_id = event.stream_id AND blocked.state IN ('blocked', 'retrying') \
        AND blocked.first_blocked_global_position <= event.global_position) \
    FROM unnest($2::text[], $3::text[], $4::bigint[]) AS event (event_id, stream_id, global_position) \
    LEFT JOIN event_subscription_applications AS application \
        ON application.projection_key = $1 AND application.event_id = event.event_id";

const HEAD: &str = "SELECT COALESCE(max(global_position), 0)::bigint FROM event_store_events";

/// A reaction of the mount's own context, which appends to that context's streams.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Reaction {
    pub name: &'static str,
    /// The context whose events it handles. The [`Context`](crate::Context) reads its database.
    pub source: &'static str,
    pub checkpoint: &'static str,
    /// The event types it handles.
    pub handles: &'static [&'static str],
    /// The projections, of those the read waits for, that apply this context's own events.
    pub readers: &'static [Reader],
}

/// One of them, as far as it subscribes to its own context.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Reader {
    pub projection: &'static str,
    pub checkpoint: &'static str,
    pub handles: &'static [&'static str],
}

#[derive(Debug)]
struct Event {
    id: String,
    stream: String,
    position: i64,
    is_handled: bool,
}

#[derive(Debug, Eq, PartialEq)]
struct Application {
    is_applied: bool,
    outputs: Option<Vec<i64>>,
    has_failed: bool,
}

/// What a reaction made of the receipt's events.
#[derive(Debug, Eq, PartialEq)]
enum Outcome {
    Failed,
    Pending,
    /// The positions of what it appended.
    Wrote(Vec<i64>),
}

/// Where a reader has to be.
struct Target {
    reader: &'static Reader,
    position: i64,
    /// What it applies of the reaction's events. Empty when the receipt names no events.
    events: Vec<Event>,
}

/// One request's wait for a reaction. What it has found once stays found.
pub(crate) struct Following<'a> {
    context: &'static str,
    reaction: &'static Reaction,
    source: &'a Source,
    targets: Option<Vec<Target>>,
}

/// What is still to come, and what never will.
#[derive(Default)]
pub(crate) struct Seen {
    pub reaction: Vec<Item>,
    pub readers: Vec<Item>,
    pub failed: Vec<Item>,
}

impl<'a> Following<'a> {
    /// None when the receipt names nothing the reaction handles.
    pub fn of(
        context: &'static str,
        reaction: &'static Reaction,
        sources: &'a [Source],
    ) -> Option<Self> {
        let source = sources.iter().find(|one| one.context == reaction.source)?;
        Some(Self {
            context,
            reaction,
            source,
            targets: None,
        })
    }

    pub fn checkpoints(&self) -> impl Iterator<Item = &'static str> {
        let readers = self.reaction.readers.iter().map(|one| one.checkpoint);
        [self.reaction.checkpoint].into_iter().chain(readers)
    }

    pub async fn look(
        &mut self,
        hosted: &Hosted,
        db: &Pool,
        statuses: &Statuses,
    ) -> Result<Seen, Failed> {
        let mut seen = Seen::default();
        if self.targets.is_none() {
            let status = statuses.of(self.reaction.checkpoint);
            let item = Item {
                context: self.context,
                projection: self.reaction.name,
                source: self.reaction.source,
                required: self.source.position.clone(),
                status: status.clone(),
            };
            let is_past = status.has_reached(&self.source.position);
            self.targets = if self.source.events.is_empty() {
                // A write too large to list its events cannot name what became of them either. All
                // of it is at or below where this context's events end now.
                if is_past {
                    Some(self.all_up_to_now(db).await?)
                } else {
                    None
                }
            } else {
                match self
                    .outcome(&hosted.database(self.reaction.source), db)
                    .await?
                {
                    Outcome::Failed => {
                        seen.failed.push(item);
                        return Ok(seen);
                    }
                    Outcome::Wrote(positions) if is_past => Some(self.found(db, &positions).await?),
                    Outcome::Wrote(_) | Outcome::Pending => None,
                }
            };
            if self.targets.is_none() {
                seen.reaction.push(item);
                return Ok(seen);
            }
        }
        for target in self.targets.iter().flatten() {
            let status = statuses.of(target.reader.checkpoint);
            let required = target.position.to_string();
            let is_there = status.has_reached(&required);
            let item = Item {
                context: self.context,
                projection: target.reader.projection,
                source: self.context,
                required,
                status,
            };
            if !is_there {
                seen.readers.push(item);
            } else if !target.events.is_empty() {
                let applied = applications(db, target.reader.checkpoint, &target.events).await?;
                if applied.iter().any(|one| one.has_failed) {
                    seen.failed.push(item);
                }
            }
        }
        Ok(seen)
    }

    /// `readReceiptApplicationOutputs`
    async fn outcome(&self, source: &Pool, db: &Pool) -> Result<Outcome, Failed> {
        let mut ids: Vec<&str> = self.source.events.iter().map(String::as_str).collect();
        ids.sort_unstable();
        ids.dedup();
        let mut session = source.session().await?;
        let rows = session
            .query(
                BY_ID,
                &[
                    (&ids, Type::TEXT_ARRAY),
                    (&self.reaction.handles, Type::TEXT_ARRAY),
                ],
            )
            .await?;
        drop(session);
        let events = events(&rows)?;
        let are_all_there = events.len() == ids.len();
        let handled = handled(events);
        let applied = applications(db, self.reaction.checkpoint, &handled).await?;
        Ok(outcome(are_all_there, applied))
    }

    /// What each reader applies of what the reaction appended. One that applies none of it has
    /// nothing to wait for.
    async fn found(&self, db: &Pool, positions: &[i64]) -> Result<Vec<Target>, Failed> {
        let mut targets = Vec::new();
        if positions.is_empty() {
            return Ok(targets);
        }
        for reader in self.reaction.readers {
            let rows = db
                .session()
                .await?
                .query(
                    BY_POSITION,
                    &[
                        (&positions, Type::INT8_ARRAY),
                        (&reader.handles, Type::TEXT_ARRAY),
                    ],
                )
                .await?;
            let events = handled(events(&rows)?);
            if let Some(position) = events.iter().map(|event| event.position).max() {
                targets.push(Target {
                    reader,
                    position,
                    events,
                });
            }
        }
        Ok(targets)
    }

    async fn all_up_to_now(&self, db: &Pool) -> Result<Vec<Target>, Failed> {
        let rows = db.session().await?.query(HEAD, &[]).await?;
        let head = rows
            .first()
            .ok_or_else(|| Failed("no head was read".into()))?;
        let position = column(head, 0)?;
        let target = |reader| Target {
            reader,
            position,
            events: Vec::new(),
        };
        Ok(self.reaction.readers.iter().map(target).collect())
    }
}

fn events(rows: &[chase_sets_event_store::Row]) -> Result<Vec<Event>, Failed> {
    rows.iter()
        .map(|row| {
            Ok(Event {
                id: column(row, 0)?,
                stream: column(row, 1)?,
                position: column(row, 2)?,
                is_handled: column(row, 3)?,
            })
        })
        .collect()
}

fn handled(events: Vec<Event>) -> Vec<Event> {
    events
        .into_iter()
        .filter(|event| event.is_handled)
        .collect()
}

async fn applications(
    db: &Pool,
    checkpoint: &str,
    events: &[Event],
) -> Result<Vec<Application>, Failed> {
    let ids: Vec<&str> = events.iter().map(|event| event.id.as_str()).collect();
    let streams: Vec<&str> = events.iter().map(|event| event.stream.as_str()).collect();
    let positions: Vec<i64> = events.iter().map(|event| event.position).collect();
    let rows = db
        .session()
        .await?
        .query(
            APPLICATIONS,
            &[
                (&checkpoint, Type::TEXT),
                (&ids, Type::TEXT_ARRAY),
                (&streams, Type::TEXT_ARRAY),
                (&positions, Type::INT8_ARRAY),
            ],
        )
        .await?;
    rows.iter()
        .map(|row| {
            Ok(Application {
                is_applied: column(row, 0)?,
                outputs: column(row, 1)?,
                has_failed: column(row, 2)?,
            })
        })
        .collect()
}

/// A failure counts before anything that is only late. An event that was applied without a record
/// of what came of it is late too: the reaction may not have kept one yet.
fn outcome(are_all_there: bool, applied: Vec<Application>) -> Outcome {
    if applied.iter().any(|one| one.has_failed) {
        return Outcome::Failed;
    }
    let outputs: Option<Vec<Vec<i64>>> = applied
        .into_iter()
        .map(|one| one.outputs.filter(|_| one.is_applied))
        .collect();
    match outputs {
        Some(outputs) if are_all_there => {
            let mut positions = outputs.concat();
            positions.sort_unstable();
            positions.dedup();
            Outcome::Wrote(positions)
        }
        _ => Outcome::Pending,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn application(is_applied: bool, outputs: Option<&[i64]>, has_failed: bool) -> Application {
        Application {
            is_applied,
            outputs: outputs.map(<[i64]>::to_vec),
            has_failed,
        }
    }

    #[test]
    fn a_reaction_is_done_once_every_event_it_handles_says_what_came_of_it() {
        let done = |outputs| application(true, Some(outputs), false);
        for (are_all_there, applied, expected) in [
            // It handles none of the events.
            (true, vec![], Outcome::Wrote(vec![])),
            (true, vec![done(&[])], Outcome::Wrote(vec![])),
            (
                true,
                vec![done(&[9, 7]), done(&[7])],
                Outcome::Wrote(vec![7, 9]),
            ),
            // An event of the receipt that the store does not have yet.
            (false, vec![done(&[7])], Outcome::Pending),
            (
                true,
                vec![done(&[7]), application(false, None, false)],
                Outcome::Pending,
            ),
            (true, vec![application(true, None, false)], Outcome::Pending),
            (
                true,
                vec![application(false, Some(&[7]), false)],
                Outcome::Pending,
            ),
            (
                false,
                vec![done(&[7]), application(false, None, true)],
                Outcome::Failed,
            ),
        ] {
            let told = format!("{are_all_there} {applied:?}");
            assert_eq!(outcome(are_all_there, applied), expected, "{told}");
        }
    }

    #[test]
    fn a_receipt_that_does_not_reach_the_reaction_is_not_followed() {
        static REACTION: Reaction = Reaction {
            name: "orders-from-offers",
            source: "offers",
            checkpoint: "orders-from-offers:offers:v2",
            handles: &["offers.accepted"],
            readers: &[Reader {
                projection: "order-pages",
                checkpoint: "order-pages:orders:v1",
                handles: &["orders.created"],
            }],
        };
        let source = |context: &str| Source {
            context: context.into(),
            position: "5".into(),
            events: vec!["evt_1".into()],
        };
        assert!(Following::of("orders", &REACTION, &[source("orders")]).is_none());
        let sources = [source("orders"), source("offers")];
        let following = Following::of("orders", &REACTION, &sources).unwrap();
        assert_eq!(following.source, &sources[1]);
        assert_eq!(
            following.checkpoints().collect::<Vec<_>>(),
            ["orders-from-offers:offers:v2", "order-pages:orders:v1"]
        );
    }
}

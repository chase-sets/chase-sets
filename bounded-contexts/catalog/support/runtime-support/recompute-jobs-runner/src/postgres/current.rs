//! Whether the projections whose rows a job reads are current, as `readSourceHoldReason`
//! asks it. While one replays or is behind, its rows can hold old values, and a published
//! fact cannot be taken back.
use super::{Error, column, rows};
use chase_sets_projection_runner::{Replay, postgres::Handler};

/// `ProjectionGroup.refreshStatus` and its subscription's, before the head is read.
pub(crate) const STATUS: &str = "SELECT named.projection_name,
       revision.projection_revision::bigint AS revision,
       checkpoint.last_global_position::bigint AS position,
       recovery.last_global_position::bigint AS marker,
       (
      SELECT application.updated_at
      FROM event_subscription_applications AS application
      WHERE application.projection_key = named.checkpoint_key AND application.status = 'applied'
      ORDER BY application.updated_at
      LIMIT 1
    ) IS NOT NULL AS applied,
       EXISTS (
         SELECT 1 FROM event_projection_blocked_streams AS stopped
         WHERE stopped.projection_key = named.checkpoint_key AND stopped.state IN ('blocked', 'retrying')
       ) AS blocked
     FROM unnest($1::text[], $2::text[]) AS named(projection_name, checkpoint_key)
     LEFT JOIN event_projection_group_revisions AS revision
       ON revision.target_context_name = 'catalog' AND revision.projection_name = named.projection_name
     LEFT JOIN event_subscription_checkpoints AS checkpoint
       ON checkpoint.checkpoint_key = named.checkpoint_key
     LEFT JOIN event_projection_recovery_markers AS recovery
       ON recovery.projection_kind = 'subscription' AND recovery.projection_key = named.checkpoint_key";
/// `gapSafeHeadSql`: it waits for every append in progress and holds up new ones until the
/// transaction ends.
pub(crate) const HEAD: &str = "WITH append_fence AS MATERIALIZED (
       SELECT pg_advisory_xact_lock($1::bigint)
     )
     SELECT COALESCE(
              pg_sequence_last_value(pg_get_serial_sequence($2, 'global_position')::regclass),
              0
            )::bigint AS head
     FROM append_fence";
/// `EVENT_STORE_GLOBAL_APPEND_ADVISORY_LOCK_KEY`.
pub(crate) const APPEND_FENCE: i64 = -8_041_932_795_057_830_931;

/// What is stored of one projection.
struct Stored {
    revision: Option<i64>,
    position: Option<i64>,
    marker: Option<i64>,
    /// Whether it applied any event.
    has_applied: bool,
    is_blocked: bool,
}

impl Stored {
    /// Whether it is at `head` with nothing to rebuild. A crash empties the marker
    /// together with the rows, so rows without theirs are lost.
    fn is_current(&self, revision: i64, head: i64) -> bool {
        let at = self.position.unwrap_or(0);
        let is_lost = match self.marker {
            Some(marker) => marker < at,
            None => at > 0 || self.has_applied,
        };
        let is_stale = self.revision.is_some_and(|stored| stored != revision);
        !is_lost && !is_stale && !self.is_blocked && at == head
    }
}

/// Those of `sources` that are not current. It is a transaction's last work, since no
/// append goes on until that ends.
pub async fn behind(
    handler: &Handler<'_>,
    sources: &[&'static Replay],
) -> Result<Vec<&'static str>, Error> {
    let names: Vec<&str> = sources.iter().map(|source| source.projection).collect();
    let checkpoints: Vec<&str> = sources.iter().map(|source| source.checkpoint).collect();
    let mut stored = Vec::with_capacity(sources.len());
    for row in rows(handler, STATUS, &[&names, &checkpoints]).await? {
        let name: String = column(&row, "projection_name")?;
        let status = Stored {
            revision: column(&row, "revision")?,
            position: column(&row, "position")?,
            marker: column(&row, "marker")?,
            has_applied: column(&row, "applied")?,
            is_blocked: column(&row, "blocked")?,
        };
        stored.push((name, status));
    }
    let head = rows(handler, HEAD, &[&APPEND_FENCE, &"event_store_events"]).await?;
    let head = column(head.first().ok_or(Error::State)?, "head")?;
    let is_behind = |source: &&&'static Replay| {
        let own = stored.iter().find(|(name, _)| name == source.projection);
        !own.is_some_and(|(_, own)| own.is_current(source.revision.into(), head))
    };
    let behind = sources.iter().filter(is_behind);
    Ok(behind.map(|source| source.projection).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    const CURRENT: Stored = Stored {
        revision: Some(2),
        position: Some(9),
        marker: Some(9),
        has_applied: true,
        is_blocked: false,
    };

    #[test]
    fn a_projection_is_current_only_at_the_head_with_nothing_lost_or_blocked() {
        let is_current = |stored: Stored| stored.is_current(2, 9);
        assert!(is_current(CURRENT));
        // A group that has no revision stored yet is not stale.
        assert!(is_current(Stored {
            revision: None,
            ..CURRENT
        }));
        for other in [
            Stored {
                revision: Some(1),
                ..CURRENT
            },
            Stored {
                position: Some(8),
                marker: Some(8),
                ..CURRENT
            },
            Stored {
                marker: None,
                ..CURRENT
            },
            Stored {
                marker: Some(8),
                ..CURRENT
            },
            Stored {
                is_blocked: true,
                ..CURRENT
            },
        ] {
            assert!(!is_current(other));
        }
    }

    #[test]
    fn one_that_never_ran_is_current_in_an_empty_store_only() {
        let new = |has_applied| Stored {
            revision: None,
            position: None,
            marker: None,
            has_applied,
            is_blocked: false,
        };
        assert!(new(false).is_current(1, 0));
        assert!(!new(false).is_current(1, 4));
        assert!(!new(true).is_current(1, 0));
    }
}

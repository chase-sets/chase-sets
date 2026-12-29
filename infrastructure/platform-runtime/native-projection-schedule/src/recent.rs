//! Which types of events a source has taken lately, and whether a group handles any of them.
//! A pass reads its page by these types, so where none of them is, it would only move the
//! group's checkpoint: whatever else the group is, no handler of it would be called.
use std::collections::BTreeMap;

/// The most positions one read goes back over. A group further behind has its turn.
pub const FURTHEST: i64 = 1_000;

/// Every type a source took after `after` and up to `through`, both behind the append fence,
/// with the last position of each.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Recent {
    after: i64,
    through: i64,
    last: BTreeMap<String, i64>,
}

/// What lies between a group's checkpoints and the ends of its sources.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum Ahead {
    /// The events were not all read.
    #[default]
    Unknown,
    /// Nor will they be: they are too many.
    Far,
    /// No event of a type it handles: where each member's checkpoint may move.
    Ignored(Vec<i64>),
    /// Where each member's last event of a type it handles is.
    Handled(Vec<Option<i64>>),
}

impl Recent {
    pub fn new(after: i64, through: i64, last: impl IntoIterator<Item = (String, i64)>) -> Self {
        Self {
            after,
            through,
            last: last.into_iter().collect(),
        }
    }

    /// Where to read from for these checkpoints. None: each is level or too far behind.
    pub fn from(through: i64, positions: impl Iterator<Item = i64>) -> Option<i64> {
        positions
            .filter(|at| *at < through && through - at <= FURTHEST)
            .min()
    }

    /// The last event of these types past `position`. None: not every event past it was read.
    fn last_of(&self, types: &[&str], position: i64) -> Option<Option<i64>> {
        (position >= self.after).then(|| {
            let past = types.iter().filter_map(|kind| self.last.get(*kind));
            past.copied().filter(|at| *at > position).max()
        })
    }
}

/// One member as last read: the types it handles, its checkpoint, where its source ends and
/// what the source took lately.
pub struct Reading<'a> {
    pub types: &'a [&'a str],
    pub position: i64,
    pub head: i64,
    pub recent: Option<&'a Recent>,
}

/// A stream prefix that a member also selects by is left out: it only ever handles fewer
/// events than its types say.
pub fn ahead<'a>(members: impl IntoIterator<Item = Reading<'a>>) -> Ahead {
    let mut to = Vec::new();
    let mut last = Vec::new();
    for member in members {
        if member.position >= member.head {
            to.push(member.position);
            last.push(None);
            continue;
        }
        let read = member.recent.filter(|recent| recent.through == member.head);
        let Some(found) = read.and_then(|r| r.last_of(member.types, member.position)) else {
            return match member.head - member.position > FURTHEST {
                true => Ahead::Far,
                false => Ahead::Unknown,
            };
        };
        to.push(member.head);
        last.push(found);
    }
    if last.iter().any(Option::is_some) {
        Ahead::Handled(last)
    } else {
        Ahead::Ignored(to)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn recent() -> Recent {
        let last = [("item".to_owned(), 7), ("note".to_owned(), 9)];
        Recent::new(4, 10, last)
    }

    fn one(types: &[&str], position: i64, head: i64) -> Ahead {
        let recent = recent();
        ahead([Reading {
            types,
            position,
            head,
            recent: Some(&recent),
        }])
    }

    #[test]
    fn only_events_past_the_checkpoint_count() {
        assert_eq!(one(&["item"], 4, 10), Ahead::Handled(vec![Some(7)]));
        assert_eq!(one(&["item"], 6, 10), Ahead::Handled(vec![Some(7)]));
        assert_eq!(one(&["item"], 7, 10), Ahead::Ignored(vec![10]));
        assert_eq!(one(&["item", "note"], 4, 10), Ahead::Handled(vec![Some(9)]));
        assert_eq!(one(&["other"], 4, 10), Ahead::Ignored(vec![10]));
    }

    #[test]
    fn what_was_not_read_is_unknown() {
        assert_eq!(one(&["other"], 3, 10), Ahead::Unknown);
        // The source has gone on since, or ends before what was read.
        assert_eq!(one(&["other"], 4, 11), Ahead::Unknown);
        assert_eq!(one(&["other"], 4, 9), Ahead::Unknown);
        let unread = Reading {
            types: &["other"],
            position: 4,
            head: 10,
            recent: None,
        };
        assert_eq!(ahead([unread]), Ahead::Unknown);
        let far = |head| {
            ahead([Reading {
                types: &["other"],
                position: 4,
                head,
                recent: None,
            }])
        };
        assert_eq!(far(4 + FURTHEST), Ahead::Unknown);
        assert_eq!(far(5 + FURTHEST), Ahead::Far);
    }

    #[test]
    fn a_group_ignores_only_what_every_member_ignores() {
        let recent = recent();
        let member = |types, position, head| Reading {
            types,
            position,
            head,
            recent: Some(&recent),
        };
        let both = [member(&["other"], 5, 10), member(&["item"], 5, 10)];
        assert_eq!(ahead(both), Ahead::Handled(vec![None, Some(7)]));
        // A level member stays where it is, whatever was read.
        let level = [member(&["other"], 5, 10), member(&["item"], 3, 3)];
        assert_eq!(ahead(level), Ahead::Ignored(vec![10, 3]));
        let unknown = [member(&["item"], 5, 10), member(&["other"], 3, 10)];
        assert_eq!(ahead(unknown), Ahead::Unknown);
    }

    #[test]
    fn a_read_starts_at_the_checkpoint_furthest_behind_within_reach() {
        assert_eq!(
            Recent::from(5_000, [4_990, 4_000, 3_999].into_iter()),
            Some(4_000)
        );
        assert_eq!(Recent::from(5_000, [5_000, 3_999].into_iter()), None);
        assert_eq!(Recent::from(5, [0].into_iter()), Some(0));
    }
}

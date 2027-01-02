//! What the stored rows of one group call for, and whether a pass did what it reported.

/// How long a quiet group goes at most without a pass of its host, which keeps the published
/// status current and is the only one that opens the group's own sessions.
pub const IDLE_PASS_INTERVAL_MS: u64 = 300_000;

/// One group as this build defines it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Group {
    pub context: &'static str,
    pub projection: &'static str,
    pub revision: i64,
    pub reset: Reset,
    pub members: Vec<Member>,
    /// Checkpoints of other groups that must be past an event before its handler goes on.
    pub awaits: &'static [&'static str],
}

/// How a rebuild clears the group's rows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reset {
    Truncate,
    /// The rebuild writes rows no reader sees until it completes.
    Cutover,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Member {
    pub checkpoint: &'static str,
    pub source: &'static str,
    /// What its pages read, which a stream prefix may narrow.
    pub event_types: &'static [&'static str],
    /// Refreshes a pass may commit for an event it then stops at.
    pub cascade_budget: u64,
}

impl Group {
    /// The name of its status rows and, behind `projection-group:`, of its lease.
    pub fn runner_name(&self) -> String {
        format!("{}.{}", self.context, self.projection)
    }
}

/// The rows of one group, from one statement.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Stored {
    pub revision: Option<i64>,
    pub state: Option<String>,
    pub active: Option<i64>,
    pub rebuilding: Option<i64>,
    pub target_revision: Option<i64>,
    pub started_at: Option<String>,
    /// In the order of the group's members.
    pub members: Vec<StoredMember>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct StoredMember {
    /// None until a pass has saved it: the subscription is new, or its version was raised.
    pub position: Option<i64>,
    pub marker: Option<i64>,
    pub owner: Option<String>,
    pub token: Option<i64>,
    pub blocked: i64,
    pub poison: i64,
    /// Events were applied, although the first checkpoint has not moved and its marker is gone.
    pub emptied: bool,
}

impl StoredMember {
    /// A crash truncated the marker, and with it the rows of the events applied so far.
    pub fn lost(&self) -> bool {
        self.emptied
            || self
                .position
                .is_some_and(|at| at > 0 && self.marker.is_none_or(|marker| marker < at))
    }

    /// A checkpoint absent or still at 0, without its marker. When no event was applied
    /// nothing is lost, but freshness reads join the marker and need it back.
    pub fn zero_marker_missing(&self) -> bool {
        self.from() == 0 && self.marker.is_none() && !self.emptied
    }

    /// Where the next pass goes on. Without a checkpoint it starts at the first event.
    fn from(&self) -> i64 {
        self.position.unwrap_or(0)
    }

    /// Whether a crash or a blocked stream leaves nothing to see to before it moves on.
    pub fn sound(&self) -> bool {
        self.position.is_some()
            && self.marker == self.position
            && self.blocked == 0
            && self.poison == 0
    }

    /// A marker past an absent checkpoint shows that the checkpoint was there and is lost.
    fn current(&self) -> bool {
        self.marker == Some(self.from()) || self.zero_marker_missing()
    }
}

/// One rebuild: a reset starts another.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rebuild {
    pub generation: i64,
    pub started_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Standing {
    Serving {
        generation: i64,
    },
    /// The group needs the leased recovery. `rebuild`: only an unfinished rebuild of the
    /// rows readers see is left of it, so each member is current up to its checkpoint.
    Recover {
        rebuild: Option<Rebuild>,
    },
    /// Rows no pass or recovery of this build may touch: a newer revision's, or damaged.
    Refused,
}

enum Generation {
    None,
    Active(i64),
    Rebuilding(Rebuild),
    Other,
}

impl Stored {
    fn generation(&self) -> Generation {
        match (self.state.as_deref(), self.active, self.rebuilding) {
            (None, None, None) => Generation::None,
            (Some("active"), Some(active), None) if active > 0 => Generation::Active(active),
            (Some("rebuilding"), Some(active), Some(next)) if active > 0 && next > active => {
                match &self.started_at {
                    Some(started_at) => Generation::Rebuilding(Rebuild {
                        generation: next,
                        started_at: started_at.clone(),
                    }),
                    None => Generation::Other,
                }
            }
            _ => Generation::Other,
        }
    }

    pub fn stale(&self, group: &Group) -> bool {
        self.revision
            .is_some_and(|revision| revision != group.revision)
    }

    pub fn lost(&self) -> bool {
        self.members.iter().any(StoredMember::lost)
    }

    pub fn standing(&self, group: &Group) -> Standing {
        if self.members.len() != group.members.len() {
            return Standing::Refused;
        }
        let generation = self.generation();
        // A new database: the recovery builds the group from the start.
        if matches!(generation, Generation::None) && self.revision.is_none() {
            return Standing::Recover { rebuild: None };
        }
        // Never a revision newer than this build's, or two builds would reset each other's
        // rows over and over during a rollout.
        if self.revision.is_some_and(|stored| stored > group.revision) {
            return Standing::Refused;
        }
        match generation {
            Generation::None | Generation::Other => Standing::Refused,
            Generation::Rebuilding(rebuild) => match self.target_revision {
                Some(target) if target <= group.revision => Standing::Recover {
                    rebuild: (group.reset != Reset::Cutover
                        && target == group.revision
                        && !self.lost())
                    .then_some(rebuild),
                },
                _ => Standing::Refused,
            },
            Generation::Active(_) if self.stale(group) || self.lost() => {
                Standing::Recover { rebuild: None }
            }
            Generation::Active(generation)
                if self.revision == Some(group.revision)
                    && self.members.iter().all(StoredMember::current) =>
            {
                Standing::Serving { generation }
            }
            Generation::Active(_) => Standing::Refused,
        }
    }

    /// Whether a recovery that reported the group whole left it so.
    pub fn settled(&self, group: &Group) -> bool {
        matches!(self.generation(), Generation::Active(_))
            && self.revision == Some(group.revision)
            && !self.lost()
    }

    fn positions(&self) -> impl Iterator<Item = i64> {
        self.members.iter().map(StoredMember::from)
    }

    fn blocked(&self) -> i64 {
        self.members.iter().map(|member| member.blocked).sum()
    }

    /// Whether a rebuild for this build is under way, which the host goes on with instead of
    /// resetting the group. One that is cut over at its end counts too: its readers still see
    /// the old rows, so `standing` tells of no rebuild.
    pub fn is_rebuilding(&self, group: &Group) -> bool {
        self.members.len() == group.members.len()
            && matches!(self.generation(), Generation::Rebuilding(_))
            && self.target_revision == Some(group.revision)
            && !self.lost()
    }

    /// The rebuild that has replayed up to `heads` and that only a blocked stream still
    /// holds open. A fault that stops new facts from applying leaves it behind them.
    pub fn held_open(&self, group: &Group, heads: &[i64]) -> Option<Rebuild> {
        let Standing::Recover {
            rebuild: Some(rebuild),
        } = self.standing(group)
        else {
            return None;
        };
        (self.blocked() > 0
            && heads.len() == self.members.len()
            && self.positions().zip(heads).all(|(at, head)| at >= *head))
        .then_some(rebuild)
    }
}

/// How far this process has seen the group: its rows never go back behind that within
/// one generation.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Seen {
    generation: Option<i64>,
    positions: Vec<i64>,
    token: i64,
}

/// What a group's rows call for now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Next {
    /// Every event is applied, and the host has passed recently.
    Rest,
    Pass,
    Recover,
    Refuse,
}

impl Seen {
    /// `heads`: where each member's source ends. `due`: this process has not applied a pass
    /// yet, or not for so long that the next one is due whatever the rows are.
    pub fn next(&mut self, group: &Group, stored: &Stored, heads: &[i64], due: bool) -> Next {
        match stored.standing(group) {
            Standing::Recover { .. } => Next::Recover,
            Standing::Serving { generation } if self.follow(generation, stored, true) => {
                let behind = heads.len() != stored.members.len()
                    || stored.positions().zip(heads).any(|(at, head)| at < *head);
                if behind || due {
                    Next::Pass
                } else {
                    Next::Rest
                }
            }
            _ => Next::Refuse,
        }
    }

    /// `adopt`: a recovery may have completed a newer generation since, which starts the
    /// positions over. The read after a pass must find the generation it began in.
    fn follow(&mut self, generation: i64, stored: &Stored, adopt: bool) -> bool {
        match self.generation {
            Some(seen) if seen == generation => {
                if stored
                    .positions()
                    .zip(&self.positions)
                    .any(|(at, seen)| at < *seen)
                {
                    return false;
                }
            }
            Some(seen) if !adopt || generation < seen => return false,
            _ => self.generation = Some(generation),
        }
        self.positions = stored.positions().collect();
        true
    }

    /// The lease number of a recovery step; false when it is not a later one.
    pub fn outranks(&mut self, token: i64) -> bool {
        let later = token > self.token;
        if later {
            self.token = token;
        }
        later
    }

    /// Whether the rows read after a pass bear out what it reported.
    pub fn confirm(
        &mut self,
        group: &Group,
        before: &Stored,
        ran: &Ran,
        after: &Stored,
    ) -> Confirmed {
        let mut tokens = after.members.iter().filter_map(|member| member.token);
        // Another worker has passed since. Its pass read this one's rows, and its status is
        // the one that counts.
        if tokens.any(|token| token > ran.token) {
            return Confirmed::Overtaken;
        }
        let Standing::Serving { generation } = after.standing(group) else {
            return Confirmed::Refused;
        };
        let outranked = ran.token > self.token
            && before
                .members
                .iter()
                .all(|member| member.token.is_none_or(|token| token < ran.token));
        if !outranked
            || ran.members.len() != group.members.len()
            || ran.members.iter().all(Option::is_none)
            || !self.follow(generation, after, false)
        {
            return Confirmed::Refused;
        }
        let mut processed = 0;
        for (i, member) in group.members.iter().enumerate() {
            let (was, now) = (&before.members[i], &after.members[i]);
            if was.position.is_some() && now.position.is_none() {
                return Confirmed::Refused;
            }
            let (from, to) = (was.from(), now.from());
            // Another worker's pass that ended between the read and this one's lease.
            let theirs = now.token.is_some_and(|token| {
                token < ran.token && was.token.is_none_or(|before| token > before)
            });
            let Some(pass) = &ran.members[i] else {
                if to != from && !theirs {
                    return Confirmed::Refused;
                }
                continue;
            };
            // Each applied event has its own position between the two.
            let most = u64::try_from(to - from).map(|moved| moved + member.cascade_budget);
            if pass.checkpoint != to
                || !most.is_ok_and(|most| pass.processed <= most)
                || (to > from
                    && (now.owner.as_deref() != Some(&ran.owner) || now.token != Some(ran.token))
                    && !(theirs && pass.processed == 0))
            {
                return Confirmed::Refused;
            }
            processed += pass.processed;
        }
        self.token = ran.token;
        Confirmed::Applied { processed }
    }
}

/// What the runner reported of one pass.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Ran {
    pub owner: String,
    pub token: i64,
    /// In the order of the group's members; None for one that did not run.
    pub members: Vec<Option<RanMember>>,
    /// An event of one of them waits for another projection.
    pub waits: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RanMember {
    pub checkpoint: i64,
    pub processed: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Confirmed {
    Applied { processed: u64 },
    Overtaken,
    Refused,
}

#[cfg(test)]
#[path = "decide_tests.rs"]
mod tests;

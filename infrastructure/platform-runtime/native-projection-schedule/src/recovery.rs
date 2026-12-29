//! The order of the leased steps of one group's recovery, and what goes on around them.

/// What the host's runner answered to one step.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    /// The group was whole; nothing changed.
    Current,
    Reset,
    Replayed,
    Completed,
    /// Another owner holds the group.
    Contended,
    Failed,
}

/// What the caller does next. `clear`: first the group's readiness, since its rows start
/// over. That happens once per recovery.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Then {
    Again {
        clear: bool,
    },
    /// The runner reports the group whole: read it back and record its positions.
    Settle {
        clear: bool,
    },
    /// Read back whether only a blocked stream holds the rebuild open; else it failed.
    Explain,
    Contended,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Steps {
    reset: bool,
    cleared: bool,
}

impl Steps {
    pub fn then(&mut self, step: Step) -> Then {
        match step {
            Step::Contended => return Then::Contended,
            Step::Failed => return Then::Explain,
            // The first step's reset did not hold.
            Step::Reset if self.reset => return Then::Failed,
            _ => {}
        }
        self.reset |= step == Step::Reset;
        let clear = step != Step::Current && !self.cleared;
        self.cleared |= clear;
        match step {
            Step::Current | Step::Completed => Then::Settle { clear },
            _ => Then::Again { clear },
        }
    }

    /// Whether this recovery has cleared the group's readiness.
    pub fn cleared(&self) -> bool {
        self.cleared
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn all(steps: &[Step]) -> Vec<Then> {
        let mut state = Steps::default();
        steps.iter().map(|step| state.then(*step)).collect()
    }

    #[test]
    fn a_rebuild_clears_readiness_once_and_settles_at_its_end() {
        assert_eq!(
            all(&[Step::Reset, Step::Replayed, Step::Completed]),
            [
                Then::Again { clear: true },
                Then::Again { clear: false },
                Then::Settle { clear: false }
            ]
        );
    }

    #[test]
    fn a_rebuild_begun_earlier_is_continued() {
        assert_eq!(all(&[Step::Completed]), [Then::Settle { clear: true }]);
        assert_eq!(all(&[Step::Replayed]), [Then::Again { clear: true }]);
    }

    #[test]
    fn a_group_found_whole_keeps_its_readiness() {
        assert_eq!(all(&[Step::Current]), [Then::Settle { clear: false }]);
    }

    #[test]
    fn a_second_reset_fails() {
        assert_eq!(
            all(&[Step::Reset, Step::Replayed, Step::Reset])[2],
            Then::Failed
        );
    }

    #[test]
    fn a_refused_step_is_explained_and_a_held_group_left() {
        assert_eq!(all(&[Step::Reset, Step::Failed])[1], Then::Explain);
        assert_eq!(all(&[Step::Contended]), [Then::Contended]);
    }
}

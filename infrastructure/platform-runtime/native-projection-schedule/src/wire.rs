//! The lines a schedule exchanges: the groups the worker names, what it is told of them,
//! and the replies of the host's own group sockets.
use crate::Cause;
use crate::decide::{Group, Ran, RanMember, Reset};
use crate::recovery::Step;
use crate::schedule::{Beside, Event, Recovery, RunReply, Scheduled, StepReply};
use crate::status::Template;
use serde_json::{Value, json};
use std::time::Duration;

/// What the worker asks to have scheduled, one JSON line for each group and then the start.
#[derive(Debug)]
pub enum Asked {
    Group {
        name: String,
        reset: Reset,
        cascade_budgets: Vec<u64>,
        status: Value,
    },
    /// Every group has been named. `beside`: which may have their turns beside another.
    Start { poll: Duration, beside: Beside },
}

/// None: not a line this build knows.
pub fn asked(line: &str) -> Option<Asked> {
    let line: Value = serde_json::from_str(line).ok()?;
    if let Some(start) = line.get("start") {
        let poll = start.get("pollMs")?.as_u64().filter(|ms| *ms > 0)?;
        return Some(Asked::Start {
            poll: Duration::from_millis(poll),
            beside: match start.get("turns")?.as_str()? {
                "one" => Beside::None,
                "small" => Beside::Small,
                "any" => Beside::Any,
                _ => return None,
            },
        });
    }
    let budgets = line.get("cascadeBudgets")?.as_array()?;
    Some(Asked::Group {
        name: line.get("group")?.as_str()?.into(),
        reset: match line.get("resetStrategy")?.as_str()? {
            "truncate-owned-tables" => Reset::Truncate,
            "generation-cutover" => Reset::Cutover,
            "none" => Reset::Other,
            _ => return None,
        },
        cascade_budgets: budgets.iter().map(Value::as_u64).collect::<Option<_>>()?,
        status: line.get("status")?.clone(),
    })
}

/// A group as asked, held against the one this build runs. `group` comes without what only
/// the worker knows: how it resets and its members' cascade budgets.
pub fn scheduled(
    mut group: Group,
    reset: Reset,
    cascade_budgets: &[u64],
    status: Value,
) -> Option<Scheduled> {
    if cascade_budgets.len() != group.members.len() {
        return None;
    }
    group.reset = reset;
    for (member, budget) in group.members.iter_mut().zip(cascade_budgets) {
        member.cascade_budget = *budget;
    }
    let template = Template::new(&group, status)?;
    Some(Scheduled {
        group,
        template,
        share: None,
    })
}

/// One line for the worker. `names`: the groups', by index.
pub fn told(event: &Event, names: &[String]) -> String {
    let line = match event {
        Event::Status { group, status } => {
            json!({ "event": "status", "group": names[*group], "status": status })
        }
        Event::Completed { group } => json!({ "event": "completed", "group": names[*group] }),
        Event::Failed {
            group,
            stage,
            failure,
        } => json!({
            "event": "failed", "group": names[*group],
            "stage": stage.word(), "cause": failure.cause.word(), "code": failure.code,
        }),
        Event::Recovery { group, outcome } => {
            let (outcome, reason) = match outcome {
                Recovery::Recovered => ("recovered", None),
                Recovery::Contended => ("contended", None),
                Recovery::Blocked => ("blocked", None),
                Recovery::Failed(reason) => ("failed", Some(*reason)),
            };
            json!({
                "event": "recovery", "group": names[*group],
                "outcome": outcome, "reason": reason,
            })
        }
        Event::Recovering { group } => json!({ "event": "recovering", "group": names[*group] }),
        Event::Unread { contexts } => json!({ "event": "unread", "contexts": contexts }),
        Event::Looked { waited } => {
            let waited = u64::try_from(waited.as_millis()).unwrap_or(u64::MAX);
            json!({ "event": "looked", "waitedMs": waited })
        }
    };
    line.to_string() + "\n"
}

/// The group whose pass or recovery step begins, or has ended. It says which groups a host
/// was at that ended without another word.
pub fn turn(group: &str, over: bool) -> String {
    let line = json!({ "event": "turn", "group": group, "over": over });
    line.to_string() + "\n"
}

/// What a pass of a group did, whoever asked for it, and how long it took.
pub fn ran(group: &str, outcome: &str, ms: u64, processed: u64) -> String {
    let line = json!({
        "event": "ran", "group": group,
        "outcome": outcome, "runMs": ms, "processed": processed,
    });
    line.to_string() + "\n"
}

/// The contexts whose database lets the host in no more, and those among them that its
/// bindings do not fit: a wrong database, role or credential, which no wait mends.
pub fn refused(refused: &[(&str, Cause)]) -> String {
    let named = |unfit: bool| -> Vec<&str> {
        let kept = refused
            .iter()
            .filter(|(_, cause)| !unfit || *cause == Cause::Refused);
        kept.map(|(context, _)| *context).collect()
    };
    let line =
        json!({ "event": "refused", "contexts": named(false), "misconfigured": named(true) });
    line.to_string() + "\n"
}

/// The reply to `<group>.run`: `applied <owner> <token> <checkpoint> <processed>`, or with
/// the count of members that ran before their pairs when the group has several. It is
/// `waiting` in place of `applied` when an event of one of them waits for another projection.
pub fn run_reply(reply: &str, members: usize) -> RunReply {
    match reply {
        "contended\n" => RunReply::Contended,
        "failed\n" => RunReply::Failed(Cause::Refused),
        "overrun\n" => RunReply::Failed(Cause::Overrun),
        "waiting\n" => RunReply::Failed(Cause::Waiting),
        "refused\n" => RunReply::Failed(Cause::NotRun),
        _ => applied(reply, members).map_or(RunReply::Failed(Cause::Host), RunReply::Ran),
    }
}

fn applied(reply: &str, members: usize) -> Option<Ran> {
    let words: Vec<&str> = reply.strip_suffix('\n')?.split(' ').collect();
    let [word @ ("applied" | "waiting"), owner, token, rest @ ..] = words.as_slice() else {
        return None;
    };
    let pairs = if members == 1 {
        rest
    } else {
        let (count, pairs) = rest.split_first()?;
        (2 * count.parse::<usize>().ok()? == pairs.len()).then_some(pairs)?
    };
    if pairs.len() % 2 != 0 || pairs.is_empty() || pairs.len() > 2 * members {
        return None;
    }
    let mut ran = pairs
        .as_chunks::<2>()
        .0
        .iter()
        .map(|[checkpoint, processed]| {
            Some(Some(RanMember {
                checkpoint: checkpoint.parse().ok()?,
                processed: processed.parse().ok()?,
            }))
        })
        .collect::<Option<Vec<_>>>()?;
    // Those that did not run are the last ones.
    ran.resize(members, None);
    Some(Ran {
        owner: (*owner).into(),
        token: token.parse().ok()?,
        members: ran,
        waits: *word == "waiting",
    })
}

/// The reply to `<group>.recover`: `recovery <owner> <token> <step>`, and what the step left,
/// which is read back anyway.
pub fn step_reply(reply: &str) -> StepReply {
    match reply {
        "contended\n" => return StepReply::Contended,
        "failed\n" => return StepReply::Failed(Cause::Refused),
        "overrun\n" => return StepReply::Failed(Cause::Overrun),
        "waiting\n" => return StepReply::Failed(Cause::Waiting),
        "refused\n" => return StepReply::Failed(Cause::NotRun),
        _ => {}
    }
    let stepped = || {
        let mut words = reply.strip_suffix('\n')?.split(' ');
        let ("recovery", _owner) = (words.next()?, words.next()?) else {
            return None;
        };
        let token = words.next()?.parse().ok()?;
        let step = match words.next()? {
            "current" => Step::Current,
            "reset" => Step::Reset,
            "replayed" => Step::Replayed,
            "completed" => Step::Completed,
            _ => return None,
        };
        Some(StepReply::Stepped { token, step })
    };
    stepped().unwrap_or(StepReply::Failed(Cause::Host))
}

#[cfg(test)]
#[path = "wire_tests.rs"]
mod tests;

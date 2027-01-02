//! What the host's two schedules tell, as a worker without Node takes it: which databases have answered
//! since it started, how each group fares, and the lines of the worker's log. It reads the lines that the
//! TypeScript worker reads (`projection-schedule.ts`, `job-schedule.ts`) and logs them under the same
//! types.
use crate::known;
use chase_sets_worker_front::Unverified;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet};

/// A pass that takes this long is logged, whatever came of it.
const SLOW: u64 = 10_000;
/// A job that runs more often than this is logged only when it found work.
const QUIET: i32 = 60_000;

/// One line of the log.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Said {
    Started(Of),
    /// The databases that let the host in no more; `misfits` are those whose database, role or credential
    /// is not as the settings say.
    Refused {
        contexts: Vec<String>,
        misfits: Vec<String>,
    },
    RefusedNoMore,
    Unread {
        contexts: Vec<String>,
    },
    UnreadNoMore,
    /// Whether the jobs that are due can be read.
    Due(bool),
    Unconfirmed {
        group: String,
        stage: String,
        cause: String,
        code: Option<String>,
    },
    Slow {
        group: String,
        outcome: String,
        ms: u64,
        processed: u64,
    },
    Recovery {
        group: String,
        outcome: Outcome,
        reason: Option<String>,
    },
    JobRan {
        job: String,
        counts: [u64; 3],
        ms: u64,
        amounts: String,
        alarms: bool,
    },
    /// What a pass counted that waits for a person.
    JobWarns {
        kind: &'static str,
        words: &'static str,
        amounts: String,
    },
    JobItemFailed {
        job: String,
        item: String,
        code: Option<String>,
    },
    JobFailed {
        job: String,
        words: String,
    },
    JobLeaseLost {
        job: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Of {
    Groups,
    Jobs,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    Recovered,
    Contended,
    Blocked,
    Failed,
}

impl Outcome {
    pub fn word(self) -> &'static str {
        match self {
            Self::Recovered => "recovered",
            Self::Contended => "contended",
            Self::Blocked => "blocked",
            Self::Failed => "failed",
        }
    }
}

/// The name of a group's host in the log and on the status page.
pub fn host(group: &str) -> String {
    format!("discovery-{group}-host")
}

/// How one group fared, for the status page.
#[derive(Debug, Clone)]
struct Health {
    status: &'static str,
    recoveries: u64,
    failures: u64,
    last: &'static str,
    at: String,
}

#[derive(Debug, Default)]
pub struct Heard {
    /// Those that have not answered a pass yet. Unknown until the schedule has started.
    unverified: Option<BTreeSet<String>>,
    /// Those the schedule's looks have not read yet. Unknown until it has looked at each.
    unseen: Option<BTreeSet<String>>,
    refused: bool,
    misfits: Vec<String>,
    unread: BTreeSet<String>,
    health: BTreeMap<String, Health>,
    /// The groups that have their turn.
    turning: BTreeSet<String>,
    /// Those that this worker's own host has served since the worker began.
    served: BTreeSet<String>,
}

impl Heard {
    /// A database that has answered once and then refuses is not among them.
    pub fn unverified(&self) -> Option<Unverified> {
        let (unverified, unseen) = (self.unverified.as_ref()?, self.unseen.as_ref()?);
        let misfits = self.misfits.iter();
        Some(Unverified {
            contexts: unverified.union(unseen).cloned().collect(),
            misconfigured: misfits
                .filter(|name| unverified.contains(*name))
                .cloned()
                .collect(),
        })
    }

    pub fn turning(&self) -> &BTreeSet<String> {
        &self.turning
    }

    /// Whether the host of this worker has applied a pass of the group, goes on with its rebuild, or
    /// waits there for a blocked stream. What another worker did does not count, and `completed` and
    /// a `recovered` may tell of that.
    pub fn is_confirmed(&self, group: &str) -> bool {
        self.served.contains(group)
    }

    /// `nativeProjectionRecovery` of the status page.
    pub fn health(&self) -> Value {
        let has = |status: &str| self.health.values().any(|of| of.status == status);
        let status = ["degraded", "recovering"].into_iter().find(|of| has(of));
        let hosts = self.health.iter().map(|(group, of)| {
            json!({
                "host": host(group),
                "status": of.status,
                "recoveryAttempts": of.recoveries,
                "passFailures": of.failures,
                "lastOutcome": of.last,
                "lastChangedAt": of.at,
            })
        });
        json!({ "status": status.unwrap_or("healthy"), "hosts": hosts.collect::<Vec<_>>() })
    }

    /// One line of the groups' schedule. None for a line that this build does not know.
    pub fn group(&mut self, line: &str, now: impl FnOnce() -> String) -> Option<Option<Said>> {
        let event = object(line)?;
        let of = |name: &str| text(&event, name);
        Some(match of("event")?.as_str() {
            "looked" => {
                let unread = &self.unread;
                self.unseen = Some(match self.unseen.take() {
                    Some(unseen) => unseen.intersection(unread).cloned().collect(),
                    None => unread.clone(),
                });
                None
            }
            "unread" => {
                let contexts = names(&event, "contexts")?;
                let known = std::mem::replace(&mut self.unread, contexts.iter().cloned().collect());
                if let Some(unseen) = &mut self.unseen {
                    unseen.retain(|name| self.unread.contains(name));
                }
                match contexts.is_empty() {
                    false => Some(Said::Unread { contexts }),
                    true => (!known.is_empty()).then_some(Said::UnreadNoMore),
                }
            }
            "refused" => {
                let contexts = names(&event, "contexts")?;
                self.misfits = names(&event, "misconfigured")?;
                let refused: BTreeSet<String> = contexts.iter().cloned().collect();
                self.unverified = Some(match self.unverified.take() {
                    Some(unverified) => unverified.intersection(&refused).cloned().collect(),
                    None => refused,
                });
                let before = std::mem::replace(&mut self.refused, !contexts.is_empty());
                match contexts.is_empty() {
                    false => Some(Said::Refused {
                        contexts,
                        misfits: self.misfits.clone(),
                    }),
                    true => before.then_some(Said::RefusedNoMore),
                }
            }
            "turn" => {
                let group = of("group")?;
                if event.get("over")?.as_bool()? {
                    self.turning.remove(&group);
                } else {
                    self.turning.insert(group);
                }
                None
            }
            "status" | "completed" => None,
            "recovering" => {
                self.served.insert(of("group")?);
                None
            }
            "failed" => {
                let group = of("group")?;
                let health = self.health_of(&group, now());
                health.failures += 1;
                health.last = "pass_unconfirmed";
                health.status = "degraded";
                Some(Said::Unconfirmed {
                    group,
                    stage: of("stage")?,
                    cause: of("cause")?,
                    code: of("code"),
                })
            }
            "recovery" => {
                let group = of("group")?;
                let (outcome, status) = match of("outcome")?.as_str() {
                    "recovered" => (Outcome::Recovered, "healthy"),
                    "contended" => (Outcome::Contended, "recovering"),
                    "blocked" => (Outcome::Blocked, "degraded"),
                    "failed" => (Outcome::Failed, "degraded"),
                    _ => return None,
                };
                if outcome == Outcome::Blocked {
                    self.served.insert(group.clone());
                }
                let health = self.health_of(&group, now());
                health.recoveries += 1;
                health.last = outcome.word();
                health.status = status;
                Some(Said::Recovery {
                    group,
                    outcome,
                    reason: of("reason"),
                })
            }
            "ran" => {
                let (outcome, ms) = (of("outcome")?, event.get("runMs")?.as_u64()?);
                let (group, processed) = (of("group")?, event.get("processed")?.as_u64()?);
                if outcome == "applied" {
                    self.served.insert(group.clone());
                }
                (outcome == "failed" || ms >= SLOW).then_some(Said::Slow {
                    group,
                    outcome,
                    ms,
                    processed,
                })
            }
            _ => return None,
        })
    }

    fn health_of(&mut self, group: &str, now: String) -> &mut Health {
        let health = self.health.entry(group.into()).or_insert(Health {
            status: "healthy",
            recoveries: 0,
            failures: 0,
            last: "",
            at: String::new(),
        });
        health.at = now;
        health
    }
}

/// One line of the jobs' schedule. `interval`: of each job, in milliseconds.
pub fn job(line: &str, interval: impl Fn(&str) -> Option<i32>) -> Option<Vec<Said>> {
    let event = object(line)?;
    let of = |name: &str| text(&event, name);
    let kind = of("event")?;
    match kind.as_str() {
        "looked" | "began" => return Some(Vec::new()),
        "due" => return Some(vec![Said::Due(event.get("read")?.as_bool()?)]),
        _ => {}
    }
    let job = of("job")?;
    Some(match kind.as_str() {
        "ended" => match ran(&of("reply")?) {
            // It had nothing to do, somebody else has it, or it failed, which is told by itself.
            None => Vec::new(),
            Some(ran) => {
                let interval = interval(&job)?;
                said(job, ran, interval, event.get("runMs")?.as_u64()?)
            }
        },
        "failed" => vec![Said::JobFailed {
            job,
            words: of("message")?,
        }],
        "lost" => vec![Said::JobLeaseLost { job }],
        _ => return None,
    })
}

fn said(job: String, ran: Ran<'_>, interval: i32, ms: u64) -> Vec<Said> {
    let failed = ran.failed.iter().map(|(item, code)| Said::JobItemFailed {
        job: job.clone(),
        item: (*item).into(),
        code: code.map(Into::into),
    });
    let mut said: Vec<_> = failed.collect();
    let amounts = ran.amounts.join(" ");
    let alarms = ran.counts[2] > 0 && known::alarms(&job);
    let warning = known::warning(&job);
    if ran.counts[0] > 0 || interval >= QUIET {
        said.push(Said::JobRan {
            job,
            counts: ran.counts,
            ms,
            amounts: amounts.clone(),
            alarms,
        });
    }
    let is_some = |amount: &&str| {
        let value = amount
            .split_once(':')
            .and_then(|(_, value)| value.parse().ok());
        value.is_some_and(|value: f64| value > 0.0)
    };
    if let Some((kind, words)) = warning
        && ran.amounts.iter().any(is_some)
    {
        said.push(Said::JobWarns {
            kind,
            words,
            amounts,
        });
    }
    said
}

struct Ran<'a> {
    counts: [u64; 3],
    failed: Vec<(&'a str, Option<&'a str>)>,
    amounts: Vec<&'a str>,
}

/// `ran <due> <ran> <acted>`, then `<item>=<code>` for each that failed and `<name>:<amount>` for each
/// that was measured. The host has made sure that it is well formed.
fn ran(reply: &str) -> Option<Ran<'_>> {
    let mut words = reply.strip_prefix("ran ")?.split(' ');
    let mut count = || -> Option<u64> { words.next()?.parse().ok() };
    let counts = [count()?, count()?, count()?];
    let (mut failed, mut amounts) = (Vec::new(), Vec::new());
    for word in words {
        match word.split_once('=') {
            Some((item, code)) => failed.push((item, Some(code).filter(|code| *code != "-"))),
            None => amounts.push(word),
        }
    }
    Some(Ran {
        counts,
        failed,
        amounts,
    })
}

pub fn object(line: &str) -> Option<Map<String, Value>> {
    match serde_json::from_str(line) {
        Ok(Value::Object(event)) => Some(event),
        _ => None,
    }
}

fn text(event: &Map<String, Value>, name: &str) -> Option<String> {
    Some(event.get(name)?.as_str()?.to_owned())
}

fn names(event: &Map<String, Value>, name: &str) -> Option<Vec<String>> {
    let names = event.get(name)?.as_array()?.iter();
    names.map(|name| Some(name.as_str()?.to_owned())).collect()
}

#[cfg(test)]
#[path = "heard_tests.rs"]
mod tests;

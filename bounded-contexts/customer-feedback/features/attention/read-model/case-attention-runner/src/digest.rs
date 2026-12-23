//! `customer-feedback.attention-digest`: the digests one run requests, each for
//! one recipient of one group of open cases (the incumbent's
//! `buildFeedbackAttentionDigest` and `createFeedbackAttentionDigestRunner`).
use chase_sets_projection_runner::time;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::cmp::Reverse;
use std::collections::{BTreeMap, HashSet};

/// The most cases one digest lists.
const MAX_ITEMS: usize = 25;
const TEAM: &str = "support";
const MINUTE: i64 = 60_000;

/// An open case the attention queue lists.
#[derive(Debug, Clone)]
pub struct Case {
    pub attention: String,
    pub case: String,
    pub owner: Option<String>,
    pub priority: String,
    pub reason: String,
    /// Its due date in milliseconds, if it has one.
    pub due: Option<i64>,
}

/// One digest to request, on a stream of its own.
#[derive(Debug, Clone, PartialEq)]
pub struct Request {
    pub stream: String,
    /// The window's end, which is also when the request occurred.
    pub at: String,
    pub payload: Value,
}

/// The last whole window that has ended: as many minutes as the job's interval
/// holds and at least one, aligned to the epoch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Window {
    pub start: String,
    pub end: String,
}

impl Window {
    pub fn before(now: i64, interval_ms: i32) -> Option<Self> {
        let length = (i64::from(interval_ms) / MINUTE).max(1) * MINUTE;
        let end = now.div_euclid(length) * length;
        Some(Self {
            start: time::iso(end - length)?,
            end: time::iso(end)?,
        })
    }
}

/// The digests for `cases`, which are in the queue's order. A case's owner is
/// told about it; a case without one goes to each member of `team`, or is
/// recorded without a recipient when there is none.
pub fn requests(cases: &[Case], window: &Window, team: &[String]) -> Vec<Request> {
    let mut seen = HashSet::new();
    let mut groups: BTreeMap<String, (Option<&str>, Vec<&Case>)> = BTreeMap::new();
    for case in cases.iter().filter(|case| seen.insert(&case.attention)) {
        let owner = case.owner.as_deref().filter(|owner| !owner.is_empty());
        let key = owner.map_or_else(
            || format!("team:{TEAM}"),
            |owner| format!("operator:{owner}"),
        );
        groups
            .entry(key)
            .or_insert((owner, Vec::new()))
            .1
            .push(case);
    }
    let team = members(team);
    let mut requests = Vec::new();
    for (key, (owner, mut cases)) in groups {
        cases.sort_by_key(|case| {
            let due = case.due.unwrap_or(i64::MAX);
            (Reverse(weight(&case.priority)), due, case.case.as_str())
        });
        let capped = cases.len() > MAX_ITEMS;
        cases.truncate(MAX_ITEMS);
        let items: Vec<Value> = cases.into_iter().map(item).collect();
        let recipients = match owner {
            Some(owner) => vec![Some(owner)],
            None if team.is_empty() => vec![None],
            None => team.iter().copied().map(Some).collect(),
        };
        for recipient in recipients {
            let id = digest_id(window, &key, recipient);
            requests.push(Request {
                stream: format!("customer-feedback.attention-digest-{id}"),
                at: window.end.clone(),
                payload: json!({
                    "eventSchemaVersion": 1,
                    "digestId": id,
                    "windowStart": window.start,
                    "windowEnd": window.end,
                    "groupKey": key,
                    "teamKey": TEAM,
                    "recipientUserId": recipient,
                    "items": items,
                    "capped": capped,
                    "requestedAt": window.end,
                }),
            });
        }
    }
    requests
}

/// `uniqueNonEmpty`.
fn members(team: &[String]) -> Vec<&str> {
    let mut members: Vec<&str> = team
        .iter()
        .map(|member| chase_sets_projection_runner::js::trim(member))
        .filter(|member| !member.is_empty())
        .collect();
    members.sort_unstable();
    members.dedup();
    members
}

fn item(case: &Case) -> Value {
    json!({
        "attentionId": case.attention,
        "caseId": case.case,
        "priority": case.priority,
        "reason": case.reason,
        "adminHref": format!("/support/customer-feedback/attention?caseId={}", encode(&case.case)),
    })
}

/// `priorityWeight`.
fn weight(priority: &str) -> u8 {
    match priority {
        "urgent" => 4,
        "high" => 3,
        "normal" => 2,
        _ => 1,
    }
}

/// `stableDigestId`: the same digest has one id however often it is requested.
fn digest_id(window: &Window, group: &str, recipient: Option<&str>) -> String {
    let Window { start, end } = window;
    let recipient = recipient.unwrap_or("no-recipient");
    Sha256::digest(format!("{start}\0{end}\0{group}\0{recipient}"))
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// `encodeURIComponent`.
fn encode(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn case(n: usize, owner: Option<&str>, priority: &str, due: Option<i64>) -> Case {
        Case {
            attention: format!("fca_{n:02}"),
            case: format!("fbcase_{n:02}"),
            owner: owner.map(str::to_owned),
            priority: priority.into(),
            reason: "low-score".into(),
            due,
        }
    }

    fn window() -> Window {
        Window::before(1_784_030_820_000, 900_000).unwrap()
    }

    fn listed(request: &Request) -> Vec<&str> {
        let items = request.payload["items"].as_array().unwrap();
        items
            .iter()
            .map(|i| i["caseId"].as_str().unwrap())
            .collect()
    }

    #[test]
    fn a_window_is_the_last_whole_one_of_the_interval_s_minutes() {
        let at = |now, interval| {
            Window::before(now, interval)
                .map(|w| (w.start, w.end))
                .unwrap()
        };
        let both = |start: &str, end: &str| (start.to_owned(), end.to_owned());
        // 2026-07-14T12:07:00.000Z
        let now = 1_784_030_820_000;
        assert_eq!(
            at(now, 900_000),
            both("2026-07-14T11:45:00.000Z", "2026-07-14T12:00:00.000Z")
        );
        // Part of a minute does not count, and an interval below one is one.
        assert_eq!(at(now, 959_999), at(now, 900_000));
        assert_eq!(
            at(now + 1, 1),
            both("2026-07-14T12:06:00.000Z", "2026-07-14T12:07:00.000Z")
        );
        // A window that ends now has ended.
        assert_eq!(
            at(now, 60_000),
            both("2026-07-14T12:06:00.000Z", "2026-07-14T12:07:00.000Z")
        );
    }

    #[test]
    fn a_group_lists_its_cases_by_priority_then_due_date_then_id() {
        let cases = [
            case(5, None, "low", Some(1)),
            case(4, None, "high", None),
            case(3, None, "high", None),
            case(2, None, "high", Some(9)),
            case(1, None, "urgent", None),
            case(6, None, "high", Some(8)),
            // The queue names a case's attention once.
            case(6, None, "urgent", Some(8)),
        ];
        let requests = requests(&cases, &window(), &[]);
        let [request] = &requests[..] else { panic!() };
        let order = [
            "fbcase_01",
            "fbcase_06",
            "fbcase_02",
            "fbcase_03",
            "fbcase_04",
            "fbcase_05",
        ];
        assert_eq!(listed(request), order);
        assert_eq!(request.payload["recipientUserId"], Value::Null);
        assert_eq!(request.payload["capped"], false);
    }

    #[test]
    fn an_owner_is_told_of_their_cases_and_the_team_of_the_rest() {
        let team = [" usr_b ", "usr_a", "", "usr_b"].map(str::to_owned);
        let cases = [
            case(1, Some("usr_z"), "low", None),
            case(2, None, "low", None),
            case(3, Some(""), "low", None),
        ];
        let sent: Vec<_> = requests(&cases, &window(), &team)
            .into_iter()
            .map(|r| {
                (
                    r.payload["groupKey"].clone(),
                    r.payload["recipientUserId"].clone(),
                    listed(&r).len(),
                )
            })
            .collect();
        let told = |group: &str, to: &str, count| (json!(group), json!(to), count);
        assert_eq!(
            sent,
            [
                told("operator:usr_z", "usr_z", 1),
                told("team:support", "usr_a", 2),
                told("team:support", "usr_b", 2),
            ]
        );
    }

    #[test]
    fn a_digest_lists_twenty_five_cases_and_says_when_there_are_more() {
        let cases: Vec<_> = (0..26).map(|n| case(n, None, "normal", None)).collect();
        for (count, capped) in [(25, false), (26, true)] {
            let requests = requests(&cases[..count], &window(), &[]);
            assert_eq!(listed(&requests[0]).len(), MAX_ITEMS);
            assert_eq!(requests[0].payload["capped"], capped);
        }
    }

    #[test]
    fn a_request_is_the_incumbent_s_event_on_the_digest_s_own_stream() {
        let mut odd = case(1, Some("usr_a"), "urgent", None);
        odd.case = "fb case/é".into();
        let [request] = &requests(&[odd], &window(), &[])[..] else {
            panic!()
        };
        // node: createHash("sha256") over the window, the group and the recipient.
        let id = "47608696c459d4707193e53e7edda5ad9bd70a8724ab2ebf01351bdf3c1dbe59";
        assert_eq!(
            request.stream,
            format!("customer-feedback.attention-digest-{id}")
        );
        assert_eq!(request.at, "2026-07-14T12:00:00.000Z");
        assert_eq!(
            request.payload,
            json!({
                "eventSchemaVersion": 1,
                "digestId": id,
                "windowStart": "2026-07-14T11:45:00.000Z",
                "windowEnd": "2026-07-14T12:00:00.000Z",
                "groupKey": "operator:usr_a",
                "teamKey": "support",
                "recipientUserId": "usr_a",
                "items": [{
                    "attentionId": "fca_01",
                    "caseId": "fb case/é",
                    "priority": "urgent",
                    "reason": "low-score",
                    "adminHref": "/support/customer-feedback/attention?caseId=fb%20case%2F%C3%A9",
                }],
                "capped": false,
                "requestedAt": "2026-07-14T12:00:00.000Z",
            })
        );
    }

    #[test]
    fn the_incumbent_reads_as_ported() {
        let domain = include_str!("../../../domain/attention.ts").replace("\r\n", "\n");
        for text in [
            "if (!unique.has(item.attentionId)) unique.set(item.attentionId, item);",
            "item.ownerId ? `operator:${item.ownerId}` : `team:${item.teamKey}`",
            ".sort(([left], [right]) => compareText(left, right))",
            "compareText(left.dueAt ?? \"9999\", right.dueAt ?? \"9999\") || compareText(left.caseId, right.caseId)",
            "return left < right ? -1 : left > right ? 1 : 0;",
            "return priority === \"urgent\" ? 4 : priority === \"high\" ? 3 : priority === \"normal\" ? 2 : 1;",
        ] {
            assert_eq!(domain.matches(text).count(), 1, "{text}");
        }
        let runner = include_str!("../../../api/digest-runner.ts").replace("\r\n", "\n");
        for text in [
            "teamKey: \"support\",",
            "listFeedbackAttention(deps.db, { limit: 500, now: windowEnd })",
            "streamId: `customer-feedback.attention-digest-${digestId}`,\n            expectedVersion: \"no_stream\",",
            "occurredAt: windowEnd as never",
        ] {
            assert_eq!(runner.matches(text).count(), 1, "{text}");
        }
        let job = include_str!("../../../integrations/worker/digest-job.ts").replace("\r\n", "\n");
        for text in [
            "Math.max(1, Math.floor(input.customerFeedbackAttentionDigestIntervalMs! / 60_000))",
            "maxItemsPerGroup: 25,",
        ] {
            assert_eq!(job.matches(text).count(), 1, "{text}");
        }
    }
}

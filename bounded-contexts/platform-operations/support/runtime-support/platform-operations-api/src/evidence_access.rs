//! Who may look at the pictures of a case or add some, and the record that is kept of everybody who tried:
//! `evidence-access-policy.ts` and `evidence-access-audit.ts` of `support-requests`.

use crate::{
    NAME,
    participants::is_id,
    saying::{MOST, Maker, event},
    steps,
};
use chase_sets_api_mounts::{Answer, Caller, Granted};
use chase_sets_event_store::{Append, Expected, Pool, Recorded, append, read_to_head};
use chase_sets_support_request_page_runner::{deadlines::Case, value::is};
use http::{HeaderValue, StatusCode, header};
use serde_json::{Value, json};

/// `EVIDENCE_ACCESS_EVENT`
pub const ATTEMPTED: &str = "support.evidence-access-attempt-recorded";
/// What an account is given so that its staff may look at every case.
pub const ANY_CASE: &str = "support.evidence.any-case";
pub const UNAVAILABLE: &str = "Support evidence is unavailable.";

/// `EvidenceAccessError`: why somebody is told nothing. A case they have no part in is told like one that is
/// not there.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Refused(pub StatusCode);

pub const NOBODY: Refused = Refused(StatusCode::UNAUTHORIZED);
pub const NOT_ALLOWED: Refused = Refused(StatusCode::FORBIDDEN);
pub const NO_CASE: Refused = Refused(StatusCode::NOT_FOUND);
pub const UNKNOWN: Refused = Refused(StatusCode::SERVICE_UNAVAILABLE);

impl Refused {
    /// `evidenceAccessResponse`
    pub fn answer(self) -> Answer {
        let code = match self.0 {
            StatusCode::UNAUTHORIZED => "authentication_required",
            StatusCode::FORBIDDEN => "authorization_forbidden",
            StatusCode::NOT_FOUND => "not_found",
            _ => "evidence_unavailable",
        };
        let mut answer = Answer::error(self.0, code, UNAVAILABLE);
        let private = HeaderValue::from_static("private, no-store");
        answer.headers.push((header::CACHE_CONTROL, private));
        answer
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Action {
    Upload,
    Download,
}

impl Action {
    const fn name(self) -> &'static str {
        match self {
            Self::Upload => "upload",
            Self::Download => "download",
        }
    }

    /// What everybody needs for it, and what support has beside that.
    const fn permissions(self) -> [&'static str; 2] {
        match self {
            Self::Upload => ["support.manage", "support.platform.manage"],
            Self::Download => ["support.view", "support.platform.view"],
        }
    }
}

/// Who asks.
#[derive(Clone, Copy, Debug)]
pub struct Who<'a> {
    pub caller: &'a Caller,
    /// A guest's names the checkout they are in and no membership.
    pub membership: &'a str,
    pub granted: &'a [Granted],
}

impl<'a> Who<'a> {
    fn is_guest(self) -> bool {
        self.membership.starts_with("guest:")
    }

    /// The grant that counts, whether or not it lets them do this. It makes nobody staff, and widens what
    /// those who are may open.
    fn grant(self) -> Option<&'a Granted> {
        let is_one = |grant: &&Granted| {
            grant.key == ANY_CASE && is_id("acap", &grant.assignment_id) && grant.version > 0
        };
        self.granted.iter().find(is_one)
    }
}

/// `EvidenceAccessDecision`
#[derive(Clone, Debug, PartialEq)]
pub struct Decision<'a> {
    status: StatusCode,
    reason: &'static str,
    participation: &'static str,
    grant: Option<&'a Granted>,
}

impl Decision<'_> {
    pub fn refused(&self) -> Option<Refused> {
        (self.status != StatusCode::OK).then_some(Refused(self.status))
    }

    /// `isRecordedEvidenceAccess`: only a case that is there has a record. Anybody can be a guest, so one is
    /// recorded only where the case is of the account their checkout proves.
    fn is_recorded(&self, who: Who<'_>) -> bool {
        match self.participation {
            "missing" => false,
            "unrelated" => !who.is_guest(),
            _ => true,
        }
    }
}

/// `decideEvidenceAccess`. A case that was never opened is none.
pub fn decide<'a>(action: Action, who: Who<'a>, case: &Case<'_>) -> Decision<'a> {
    let account = who.caller.account_id.as_str();
    let participation = if !steps::is_opened(case) {
        "missing"
    } else if is(case.buyer, account) {
        "buyer"
    } else if is(case.seller, account) {
        "seller"
    } else {
        "unrelated"
    };
    let grant = who.grant();
    let [own, of_staff] = action.permissions();
    let (status, reason) = if !who.caller.may(own) {
        (StatusCode::FORBIDDEN, "base-permission-required")
    } else if participation == "missing" {
        (StatusCode::NOT_FOUND, "case-not-found")
    } else if grant.is_some() && who.caller.may(of_staff) {
        (StatusCode::OK, "any-case-grant")
    } else if participation == "unrelated" {
        (StatusCode::NOT_FOUND, "case-not-found")
    } else {
        (StatusCode::OK, "participant")
    };
    Decision {
        status,
        reason,
        participation,
        grant,
    }
}

/// What is decided of somebody, with the events of the case. Nothing is recorded yet. A case that cannot be
/// read has no record either.
pub async fn decided<'a>(
    db: &Pool,
    action: Action,
    who: Who<'a>,
    id: &str,
) -> Result<(Decision<'a>, Vec<Recorded>), Refused> {
    let unknown = match who.caller.may(action.permissions()[0]) {
        true => UNKNOWN,
        false => NOT_ALLOWED,
    };
    let stream = format!("support.support-request-{id}");
    let mut session = db.session().await.map_err(|_| unknown)?;
    let events = read_to_head(&mut session, &stream, MOST).await;
    drop(session);
    let events = events.map_err(|_| unknown)?;
    let mut case = Case::new();
    for one in &events {
        steps::follow(&mut case, &one.event.kind, &one.event.payload).map_err(|_| unknown)?;
    }
    let decision = decide(action, who, &case);
    Ok((decision, events))
}

/// Records what was decided, where that is recorded at all. Without its record nobody is let in, or told why
/// they are not.
pub async fn record(
    db: &Pool,
    action: Action,
    who: Who<'_>,
    id: &str,
    decision: &Decision<'_>,
    maker: &Maker,
) -> Result<(), Refused> {
    if !decision.is_recorded(who) {
        return Ok(());
    }
    let attempt = attempt(action, who, decision, maker).ok_or(UNKNOWN)?;
    let mut session = db.session().await.map_err(|_| UNKNOWN)?;
    let appending = Append {
        stream: &format!("support.evidence-access-{id}"),
        expected: Expected::Any,
        context: &maker.context,
        events: &[event(ATTEMPTED, attempt)],
    };
    let stored = append(&mut session, appending).await;
    maker.commits.record(NAME, &stored.map_err(|_| UNKNOWN)?);
    Ok(())
}

/// `parseEvidenceAccessAttempt` of what is recorded. None for a caller nobody could be recorded as.
fn attempt(action: Action, who: Who<'_>, decision: &Decision<'_>, maker: &Maker) -> Option<Value> {
    let Caller {
        tenant_id,
        user_id,
        account_id,
        ..
    } = who.caller;
    let membership = (!who.is_guest()).then_some(who.membership);
    let is_known = is_id("tnt", tenant_id)
        && is_id("usr", user_id)
        && is_id("acc", account_id)
        && membership.is_none_or(|membership| is_id("mbr", membership));
    is_known.then(|| {
        json!({
            "attemptId": uuid(),
            "action": action.name(),
            "decision": if decision.refused().is_none() { "allowed" } else { "denied" },
            "reason": decision.reason,
            "tenantId": tenant_id,
            "userId": user_id,
            "accountId": account_id,
            "membershipId": membership,
            "participation": decision.participation,
            "assignmentId": decision.grant.map(|grant| &grant.assignment_id),
            "assignmentVersion": decision.grant.map(|grant| grant.version),
            "correlationId": uuid(),
            "at": maker.at,
        })
    })
}

/// `randomUUID()`
///
/// # Panics
/// When the system has no source of randomness.
fn uuid() -> String {
    let mut bits = [0_u8; 16];
    getrandom::fill(&mut bits).expect("a source of randomness");
    bits[6] = bits[6] & 0x0f | 0x40;
    bits[8] = bits[8] & 0x3f | 0x80;
    let mut text: String = bits.iter().map(|byte| format!("{byte:02x}")).collect();
    for at in [20, 16, 12, 8] {
        text.insert(at, '-');
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::steps::OPENED;
    use chase_sets_api_mounts::Commits;

    const BASE: &[&str] = &["support.view", "support.manage"];
    const STAFF: &[&str] = &[
        "support.view",
        "support.manage",
        "support.platform.view",
        "support.platform.manage",
    ];

    fn caller(account: &str, may: &[&'static str]) -> Caller {
        Caller {
            tenant_id: "tnt_identity".into(),
            user_id: "usr_1".into(),
            account_id: account.into(),
            permissions: may.to_vec(),
        }
    }

    fn grant(key: &str, id: &str, version: i32) -> Granted {
        Granted {
            key: key.into(),
            assignment_id: id.into(),
            version,
        }
    }

    fn opened() -> Value {
        json!({
            "supportRequestId": "sup_1",
            "orderId": "ord_1",
            "buyerAccountId": "acc_buyer",
            "sellerAccountId": "acc_seller",
            "openedByAccountId": "acc_buyer",
            "flowType": "product-damaged",
            "status": "waiting-on-seller",
            "checklist": [],
        })
    }

    #[test]
    fn a_case_is_for_its_parties_and_for_staff_who_were_given_all() {
        let opened = opened();
        let mut case = Case::new();
        steps::follow(&mut case, OPENED, &opened).unwrap();
        let any = [grant(ANY_CASE, "acap_1", 2)];
        let others = [
            grant("support.evidence", "acap_1", 2),
            grant(ANY_CASE, "cap_1", 2),
            grant(ANY_CASE, "acap_1", 0),
        ];
        let none: &[Granted] = &[];
        for (account, may, granted, status, reason, part) in [
            ("acc_buyer", BASE, none, 200, "participant", "buyer"),
            ("acc_seller", BASE, none, 200, "participant", "seller"),
            ("acc_other", BASE, none, 404, "case-not-found", "unrelated"),
            ("acc_other", STAFF, none, 404, "case-not-found", "unrelated"),
            (
                "acc_other",
                STAFF,
                &others,
                404,
                "case-not-found",
                "unrelated",
            ),
            ("acc_other", BASE, &any, 404, "case-not-found", "unrelated"),
            ("acc_other", STAFF, &any, 200, "any-case-grant", "unrelated"),
            ("acc_buyer", STAFF, &any, 200, "any-case-grant", "buyer"),
            ("acc_buyer", BASE, &any, 200, "participant", "buyer"),
            (
                "acc_buyer",
                &[],
                none,
                403,
                "base-permission-required",
                "buyer",
            ),
            (
                "acc_other",
                &STAFF[2..],
                &any,
                403,
                "base-permission-required",
                "unrelated",
            ),
        ] {
            let caller = caller(account, may);
            let who = Who {
                caller: &caller,
                membership: "mbr_1",
                granted,
            };
            for action in [Action::Upload, Action::Download] {
                let decision = decide(action, who, &case);
                let told = (
                    decision.status.as_u16(),
                    decision.reason,
                    decision.participation,
                );
                assert_eq!(
                    told,
                    (status, reason, part),
                    "{account} {may:?} {granted:?}"
                );
                assert_eq!(decision.grant.is_some(), granted == any, "{account}");
                assert!(decision.is_recorded(who));
            }
        }
        let one = caller("acc_buyer", &["support.view"]);
        let who = Who {
            caller: &one,
            membership: "mbr_1",
            granted: none,
        };
        assert_eq!(decide(Action::Download, who, &case).refused(), None);
        let refused = decide(Action::Upload, who, &case).refused();
        assert_eq!(refused, Some(NOT_ALLOWED));
    }

    #[test]
    fn a_guest_is_recorded_only_on_their_own_case_and_nobody_where_there_is_none() {
        let opened = opened();
        let mut case = Case::new();
        steps::follow(&mut case, OPENED, &opened).unwrap();
        for (membership, account, is_recorded) in [
            ("mbr_1", "acc_other", true),
            ("guest:1", "acc_other", false),
            ("guest:1", "acc_buyer", true),
        ] {
            let caller = caller(account, BASE);
            let who = Who {
                caller: &caller,
                membership,
                granted: &[],
            };
            let missing = decide(Action::Download, who, &Case::new());
            assert_eq!(missing.refused(), Some(NO_CASE));
            assert_eq!(missing.participation, "missing");
            assert!(!missing.is_recorded(who));
            let found = decide(Action::Download, who, &case);
            assert_eq!(found.is_recorded(who), is_recorded);
        }
    }

    #[test]
    fn a_record_names_whoever_asked_and_what_was_decided() {
        let opened = opened();
        let mut case = Case::new();
        steps::follow(&mut case, OPENED, &opened).unwrap();
        let granted = [grant(ANY_CASE, "acap_1", 2)];
        let staff = caller("acc_other", STAFF);
        let who = |membership| Who {
            caller: &staff,
            membership,
            granted: &granted,
        };
        let maker = Maker::new(&staff, None, Commits::default());
        let told = |who: Who<'_>| {
            attempt(
                Action::Upload,
                who,
                &decide(Action::Upload, who, &case),
                &maker,
            )
        };
        let record = told(who("mbr_1")).unwrap();
        let fields = [
            "attemptId",
            "action",
            "decision",
            "reason",
            "tenantId",
            "userId",
            "accountId",
            "membershipId",
            "participation",
            "assignmentId",
            "assignmentVersion",
            "correlationId",
            "at",
        ];
        assert!(record.as_object().unwrap().keys().eq(fields));
        assert_eq!(record["membershipId"], "mbr_1");
        assert_eq!(record["assignmentId"], "acap_1");
        assert_eq!(record["assignmentVersion"], 2);
        assert_eq!(record["decision"], "allowed");
        assert_ne!(record["attemptId"], record["correlationId"]);
        let id = record["attemptId"].as_str().unwrap();
        assert_eq!((id.len(), &id[14..15]), (36, "4"));
        assert!(matches!(&id[19..20], "8" | "9" | "a" | "b"), "{id}");
        assert_eq!(told(who("guest:1")).unwrap()["membershipId"], Value::Null);
        assert_eq!(told(who("nobody")), None);
    }

    #[test]
    fn a_refusal_says_no_more_than_that_there_is_nothing() {
        for (refused, code) in [
            (NOBODY, "authentication_required"),
            (NOT_ALLOWED, "authorization_forbidden"),
            (NO_CASE, "not_found"),
            (UNKNOWN, "evidence_unavailable"),
        ] {
            let answer = refused.answer();
            let told = json!({ "error": { "code": code, "message": UNAVAILABLE } });
            assert_eq!((answer.status, answer.body), (refused.0, told));
            assert_eq!(answer.headers[0].1, "private, no-store");
        }
    }
}

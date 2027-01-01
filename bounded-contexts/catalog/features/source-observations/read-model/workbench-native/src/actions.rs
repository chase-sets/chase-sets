//! What an operator can do on a daily page, and what keeps them from it
//! (`primary-workbench-surface-actions.ts`).

use serde_json::{Value, json};

use crate::{
    page::Core,
    support::{Names, action_state, add_jobs, list, text, texts},
    truthy,
};

const UNREAD: &str = "read-model-unavailable";
const BLOCKED: &str = "catalog.primary.import.blocked";
const DENIED: &str = "catalog.primary.import.denied";
const SCOPE_REQUIRED: &str = "catalog.primary.providerScope.required";
const NO_PROFILE: &str = "catalog.primary.reapply.originalProfileMissing";
const REVIEW_BLOCKED: &str = "catalog.primary.review.blocked";
const REVIEW_EMPTY: &str = "catalog.primary.review.empty";

/// What the actions are decided on, beside the page itself.
pub(crate) struct Parts<'a> {
    pub core: &'a Core<'a>,
    /// `sourceObservationReview`
    pub review: &'a Value,
    /// `mergeCandidateReview`
    pub candidates: &'a Value,
    /// `promotionPreview`
    pub promotion: &'a Value,
    pub authoring: &'a Value,
    pub validation: &'a Value,
    pub recovery: &'a Value,
    pub can_manage: bool,
}

/// `buildSurfaceActions`, after the sync's own action.
pub(crate) fn told(of: &Parts<'_>) -> Vec<Value> {
    let open = if of.can_manage { "available" } else { "denied" };
    let action = |key: &str, blockers: &Names, copy: &str| {
        json!({
            "key": key,
            "state": state(blockers, open),
            "blockers": blockers.clone().told(),
            "copyKey": (!blockers.is_empty()).then_some(copy),
        })
    };
    let names = |part: &Value| -> Names { texts(part, "blockers").into_iter().collect() };
    let only = |blocker: Option<&str>| -> Names { blocker.into_iter().collect() };
    let is_unread = |part: &Value| text(part, "freshness") == Some("unavailable");
    let count = |part: &Value, name: &str| part["counts"][name].as_i64().unwrap_or_default();

    let import = import(of);
    let is_scope = |blocker: &str| {
        matches!(
            blocker,
            "provider-selection-required" | "unit-selection-required" | "import-scope-required"
        )
    };
    let of_import = if import.iter().any(is_scope) {
        SCOPE_REQUIRED
    } else {
        BLOCKED
    };
    let mut import_action = action("scope.import", &import, of_import);
    if !import.is_empty() {
        import_action["state"] = json!("blocked");
    }
    let clone = names(&of.authoring["cloneDraft"]);
    let of_clone = if clone.has("permission-denied") {
        DENIED
    } else if clone.has("profile-version-missing") {
        NO_PROFILE
    } else {
        BLOCKED
    };
    let activation = names(&of.validation["activationDecision"]);
    let lifecycle = |key: &str| {
        let mut operations = list(of.recovery, "operations").iter();
        let operation = operations.find(|operation| text(operation, "commandKey") == Some(key));
        let blockers = operation.map_or_else(|| only(Some("profile-version-missing")), names);
        let mut told = action(key, &blockers, NO_PROFILE);
        if let Some(operation) = operation {
            told["state"] = operation["state"].clone();
        }
        told
    };

    let review = is_unread(of.review).then_some(UNREAD);
    let promotion = names(of.promotion);
    let promotion = match review {
        Some(_) if !promotion.is_empty() => only(review),
        _ => promotion,
    };
    let of_review = |blockers: &Names| {
        let is_unread = [UNREAD, "read-model-partial", "source-projection-stale"]
            .iter()
            .any(|blocker| blockers.has(blocker));
        if is_unread {
            REVIEW_BLOCKED
        } else {
            REVIEW_EMPTY
        }
    };
    let mut promote = action("observation.promote", &promotion, of_review(&promotion));
    promote["commandPreview"] = of.core.context().promotion();
    let reviewable = count(of.review, "observed") + count(of.review, "changed");
    let decided = only(review.or((reviewable <= 0).then_some("selection-empty")));
    let none_listed = count(of.candidates, "total") <= 0;
    let candidate = only(if is_unread(of.candidates) {
        Some(UNREAD)
    } else {
        none_listed.then_some("selection-empty")
    });
    let has_active = of.core.selection.active.is_some();
    let reapply = only((!has_active).then_some("profile-version-missing"));
    let nothing = Names::default();

    let mut actions = vec![
        action("scope.sync", &nothing, BLOCKED),
        import_action,
        action("provider-profile.clone", &clone, of_clone),
        action("provider-profile.activate", &activation, BLOCKED),
        lifecycle("provider-profile.rollback"),
        lifecycle("provider-profile.deprecate"),
        lifecycle("provider-profile.retire"),
        promote,
        action("observation.reject", &decided, of_review(&decided)),
        action("observation.defer", &decided, of_review(&decided)),
    ];
    actions.extend(
        ["promote", "split", "edit", "ignore", "defer"]
            .map(|name| action(&format!("candidate.{name}"), &candidate, REVIEW_BLOCKED)),
    );
    actions.push(action("observation.reapply", &reapply, NO_PROFILE));
    actions.push(action("observation.replay", &nothing, BLOCKED));
    actions
}

/// `actionStateForBlockers` of the page's own actions: what could not be read comes before what is
/// not selected.
fn state<'a>(blockers: &Names, open: &'a str) -> &'a str {
    let is_denied = blockers.has("permission-denied") || blockers.has("authorization-denied");
    if blockers.has(UNREAD) && !is_denied {
        "unavailable"
    } else {
        action_state(blockers, open)
    }
}

/// `importBlockersForSelectedScope`
fn import(of: &Parts<'_>) -> Names {
    let context = of.core.context();
    let mut blockers = Names::default();
    if !of.can_manage {
        blockers.add("permission-denied");
        return blockers;
    }
    for (is_missing, blocker) in [
        (
            truthy(&context.provider_key).is_none(),
            "provider-selection-required",
        ),
        (
            truthy(&context.unit_key).is_none(),
            "unit-selection-required",
        ),
        (
            truthy(&context.import_scope).is_none(),
            "import-scope-required",
        ),
        (of.core.selection.active.is_none(), "missing-active-profile"),
    ] {
        if is_missing {
            blockers.add(blocker);
        }
    }
    if blockers.is_empty() {
        of.core.blockers.iter().for_each(|name| blockers.add(name));
        add_jobs(&mut blockers, of.core.active_jobs());
    }
    blockers
}

//! Router tests against a stand-in platform API: who may see the screen, what the pilot forwards
//! to the API, and how each answer of the API becomes a page, a patch or a redirect.
use std::sync::{Arc, Mutex};

// The stand-in API is a server of its own, a plain axum router (a dev-dependency) with axum's
// `State`, `Json` and `Response`; the app under test is a `corten::Router`, and the rest names Corten.
use axum::{
    Json, Router,
    extract::State,
    response::{IntoResponse, Response},
};
use corten::http::{Body, HeaderMap, Method, Request, StatusCode, Uri, header};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use tower::ServiceExt;

use crate::{
    api::Platform,
    app::{Config, app},
    form::default_payload,
};

const POLICIES: &str = "/api/marketplace/admin/postage-policies";
/// Where Auth is asked to email an invitation's acceptance link.
const LINK_API: &str = "/api/auth/invitations/acceptance-link/request";
const RECEIPT: &str = r#"[{"sourceContextName":"ordering","maxGlobalPosition":"42","eventIds":["e1"]}]"#;

/// A call the stand-in received.
#[derive(Clone, Debug)]
struct Call {
    method: Method,
    path: String,
    headers: HeaderMap,
    body: String,
}

type Calls = Arc<Mutex<Vec<Call>>>;

fn policy(id: &str, label: &str, status: &str) -> Value {
    json!({
        "policy_id": id,
        "label": label,
        "status": status,
        "policy_version": "default-postage-policy-v2",
        "payload": default_payload(),
        "effective_from": "2026-01-01T00:00:00.000Z",
        "effective_until": null,
        "activation_reason": null,
        "updated_at": "2026-01-01T00:00:00.000Z",
        "activated_at": null,
        "history": [],
        "activeComparison": [],
    })
}

/// A policy stored before product kinds stopped being Physical Flags: each rule still carries one.
fn policy_with_kinds() -> Value {
    let mut policy = policy("opp_kinds", "Stored with kinds", "draft");
    policy["payload"]["parcelRequiredPhysicalFlags"] = json!(["slab", "sealed", "rigid"]);
    policy["payload"]["letterRequiredPhysicalFlags"] = json!(["raw-card"]);
    policy["payload"]["signatureRequiredPhysicalFlags"] = json!(["slab"]);
    policy
}

fn refusal(status: StatusCode, code: &str, message: &str) -> Response {
    (status, Json(json!({ "error": { "code": code, "message": message } }))).into_response()
}

/// The refusal of a moderation or risk alert action whose page had not shown the latest one.
fn outdated() -> Response {
    refusal(StatusCode::CONFLICT, "action_outdated", "Someone took another action on this after you opened the page.")
}

/// An integration job the API queued (`202` with its `jobId`) and the write's receipt.
fn queued(id: &str) -> Response {
    let receipt = percent_encoding::utf8_percent_encode(RECEIPT, percent_encoding::NON_ALPHANUMERIC).to_string();
    let headers = [("chase-sets-commit-position", "42".to_owned()), ("chase-sets-commit-receipt", receipt)];
    (StatusCode::ACCEPTED, headers, Json(json!({ "jobId": id, "status": "queued" }))).into_response()
}

fn written(status: StatusCode, id: &str) -> Response {
    let receipt = percent_encoding::utf8_percent_encode(RECEIPT, percent_encoding::NON_ALPHANUMERIC).to_string();
    let headers = [("chase-sets-commit-position", "42".to_owned()), ("chase-sets-commit-receipt", receipt)];
    (status, headers, Json(json!({ "id": id, "version": 2 }))).into_response()
}

const WORKSPACE_MARKER: &str = "x-auth-admin-pilot-workspace";
const BOUND_PAGE: &str = "/catalog/integrations/evidence/obs1?caseId=x&order=2";
const WEB_ONLY_PAGE: &str = "/catalog/integrations/observation-evidence/obs1";

/// Auth marks only outcomes belonging to the pilot Workspace start. Missing/spent state and
/// ordinary Google sign-in share the callback but have no such proof.
fn workspace_sso(method: &Method, uri: &Uri, headers: &HeaderMap) -> Option<Response> {
    let step = match uri.path() {
        "/api/auth/admin/pilot/social/google/start" => "start",
        "/api/auth/social/google/callback" => "callback",
        _ => return None,
    };
    if *method != Method::GET {
        return None;
    }
    let host = headers.get(header::HOST).and_then(|v| v.to_str().ok()).unwrap_or_default();
    let found = |to: String| (StatusCode::FOUND, [(header::LOCATION, to)]).into_response();
    let marked = |mut res: Response| {
        res.headers_mut().insert(WORKSPACE_MARKER, "1".parse().unwrap());
        res.headers_mut().insert(header::CACHE_CONTROL, "private, no-store".parse().unwrap());
        res
    };
    Some(match step {
        "start" => {
            found(format!("https://provider.test/authorize?hd=chasesets.test&back=http://{host}/api/auth/social/google/callback"))
        }
        "callback" if uri.query().is_none_or(|q| !q.contains("code=") || q.contains("state=spent")) => {
            found("/sign-in?socialLoginError=invalid_state".to_owned())
        }
        "callback" if uri.query().is_some_and(|q| q.contains("code=good")) => {
            let mut res = found(BOUND_PAGE.to_owned());
            let cookie = format!("{}={}; Path=/; SameSite=Lax", "chase_sets_session", "tok_workspace");
            res.headers_mut().append(header::SET_COOKIE, cookie.parse().unwrap());
            marked(res)
        }
        "callback" if uri.query() == Some("code=two") => marked(
            (
                StatusCode::FOUND,
                [
                    (header::LOCATION, "/access/account-select"),
                    (header::SET_COOKIE, "chase_sets_account_selection=sel_workspace; Path=/"),
                ],
            )
                .into_response(),
        ),
        "callback" if uri.query() == Some("code=invalid") => marked(found("https://outside.test".into())),
        "callback" if uri.query() == Some("code=bound-other") => marked(found(WEB_ONLY_PAGE.into())),
        "callback" if matches!(uri.query(), Some("code=ordinary" | "code=zero" | "code=true")) => {
            let mut res = found(WEB_ONLY_PAGE.into());
            if let Some(value) = match uri.query() {
                Some("code=zero") => Some("0"),
                Some("code=true") => Some("true"),
                _ => None,
            } {
                res.headers_mut().insert(WORKSPACE_MARKER, value.parse().unwrap());
            }
            for cookie in ["chase_sets_session=ordinary; Path=/", "chase_sets_account_selection=; Max-Age=0"] {
                res.headers_mut().append(header::SET_COOKIE, cookie.parse().unwrap());
            }
            res
        }
        _ => marked(found("/access/sign-in?socialLoginError=admin_permission_required".to_owned())),
    })
}
/// Auth's sign-in routes, as far as the sign-in page uses them: `staff@example.test` with `right`
/// starts a session, `member@example.test` must choose an account first (`sel_1`), and
/// `limited@example.test` is rate limited. A passkey challenge is `cmd_1`, and a passkey sign-in
/// with the credential `signed` starts a session; Auth has no passkey for `removed`, and `theirs` is
/// of another email.
fn auth(method: &Method, path: &str, body: &str) -> Option<Response> {
    if *method != Method::POST || !path.starts_with("/api/auth/") {
        return None;
    }
    let sent: Value = serde_json::from_str(body).unwrap_or_default();
    let text = |name: &str| sent[name].as_str().unwrap_or_default().to_owned();
    let later = "2099-01-01T00:00:00.000Z";
    let started = |token: &str| {
        Json(json!({
            "type": "session-started", "userId": "usr_1", "sessionId": "ses_1", "sessionToken": token,
            "session": { "expires_at": later }, "memberships": [],
        }))
        .into_response()
    };
    let unknown = || refusal(StatusCode::UNAUTHORIZED, "authentication_required", "Authentication required.");
    Some(match path {
        "/api/auth/password-sign-in" => match (text("email").as_str(), text("password").as_str()) {
            ("staff@example.test", "right") => started("tok_staff"),
            ("member@example.test", "right") => Json(json!({
                "type": "account-selection-required", "userId": "usr_2", "selectionToken": "sel_1",
                "selectionExpiresAt": later, "memberships": [],
            }))
            .into_response(),
            ("limited@example.test", _) => refusal(StatusCode::TOO_MANY_REQUESTS, "rate_limited", "Slow down."),
            _ => unknown(),
        },
        "/api/auth/magic-link/request" => Json(json!({ "tokenId": "ml_1", "expiresAt": later })).into_response(),
        "/api/auth/magic-link/consume" => match text("token").as_str() {
            "good" => started("tok_magic"),
            _ => unknown(),
        },
        "/api/auth/passkeys/challenge" => Json(json!({ "challengeId": "cmd_1", "challenge": "Y2hhbGxlbmdl" })).into_response(),
        "/api/auth/passkeys/sign-in" => match (text("challengeId").as_str(), text("webauthnResponse").as_str()) {
            ("cmd_1", "signed") => started("tok_passkey"),
            ("cmd_1", "removed") => refusal(StatusCode::UNAUTHORIZED, "passkey_unknown", "No."),
            ("cmd_1", "theirs") => refusal(StatusCode::UNAUTHORIZED, "passkey_refused", "No."),
            _ => unknown(),
        },
        "/api/auth/phone-code/request" => {
            Json(json!({ "tokenId": "pc_1", "phone": text("phone"), "expiresAt": later })).into_response()
        }
        "/api/auth/phone-code/consume" => match (text("tokenId").as_str(), text("code").as_str()) {
            ("pc_1", "123456") => started("tok_phone"),
            _ => unknown(),
        },
        "/api/auth/account-selection/resolve" if matches!(text("selectionToken").as_str(), "sel_1" | "sel_workspace") => {
            Json(json!({
                "memberships": [
                    { "accountId": "acc_platform", "accountName": "Chase Sets Platform", "roleLabel": "Platform admin" },
                    { "accountId": "acc_ops", "accountName": "Chase Sets Operations", "roleLabel": "Operator" },
                ],
            }))
            .into_response()
        }
        "/api/auth/account-selection/complete" if text("selectionToken") == "sel_1" && text("accountId") == "acc_ops" => {
            started("tok_ops")
        }
        "/api/auth/account-selection/complete" if text("selectionToken") == "sel_workspace" => {
            let bound = match text("accountId").as_str() {
                "acc_ops" => "/catalog",
                "acc_root" => "/",
                "acc_unknown" => "/not-an-admin-route?caseId=x&order=2",
                "acc_platform" => BOUND_PAGE,
                "acc_fragment" => "/catalog#fragment",
                "acc_unsafe" => "//outside.test",
                _ => return Some((StatusCode::FORBIDDEN, Json(json!({"error": "Account selection denied."}))).into_response()),
            };
            Json(json!({"type": "session-started", "sessionToken": "tok_workspace", "session": {"expires_at": later}, "returnTo": bound})).into_response()
        }
        "/api/auth/account-selection/resolve" | "/api/auth/account-selection/complete" => unknown(),
        "/api/auth/sign-out" => Json(json!({ "ok": true })).into_response(),
        _ => return None,
    })
}

/// The platform API, as far as the screen uses it. The session cookie's value says who is
/// asking: `staff` may see the screen, `reader` may not, `down` makes the lookup fail.
async fn platform(State(calls): State<Calls>, method: Method, uri: Uri, headers: HeaderMap, body: String) -> Response {
    calls.lock().unwrap().push(Call {
        method: method.clone(),
        path: uri.to_string(),
        headers: headers.clone(),
        body: body.clone(),
    });
    // The API takes a bearer session token where the cookies hold no session (`readAuthSessionToken`).
    let bearer = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Bearer "));
    let session_cookie =
        match headers.get(header::COOKIE).and_then(|v| v.to_str().ok()).filter(|c| c.contains("chase_sets_session=")) {
            Some(cookie) => cookie.to_owned(),
            None => bearer.map(|token| format!("chase_sets_session={token}")).unwrap_or_default(),
        };
    let cookie = session_cookie.as_str();
    if let Some(answer) = workspace_sso(&method, &uri, &headers) {
        return answer;
    }
    // Auth emails an invitation's link, except for an operator whose session says it cannot.
    if method == Method::POST && uri.path() == LINK_API {
        if cookie.contains("mail-down") {
            return refusal(StatusCode::SERVICE_UNAVAILABLE, "projection_freshness_timeout", "Try again in a moment.");
        }
        if cookie.contains("mail-limited") {
            return refusal(StatusCode::TOO_MANY_REQUESTS, "rate_limit_exceeded", "Auth's own words.");
        }
        return Json(json!({ "invitationId": "ivt_1", "expiresAt": "2099-01-01T00:00:00.000Z" })).into_response();
    }
    if let Some(answer) = auth(&method, uri.path(), &body) {
        return answer;
    }
    if uri.path() == "/api/auth/session" && cookie.contains("chase_sets_session=ordinary-social") {
        return Json(json!({ "actor": { "userId": "usr_1", "accountId": "acc_platform", "roleKey": "platform-admin", "permissions": ["catalog.view"] } })).into_response();
    }
    if cookie.contains("chase_sets_session=appearance-admin") {
        if uri.path() == "/api/auth/admin/session" {
            return Json(json!({ "actor": {
                "sessionId": if cookie.contains("appearance-admin-plain") { "ses_plain" } else { "ses_staff" },
                "userId": "usr_1", "accountId": "acc_platform",
                "roleKey": "platform-admin", "permissions": ["postage-policies.view", "catalog.view"]
            } }))
            .into_response();
        }
        if uri.path() == "/api/identity/preferences" && method == Method::GET {
            return Json(json!({ "userId": "usr_1", "colorMode": "light", "reducedMotion": "always" })).into_response();
        }
        if uri.path() == "/api/identity/preferences" && method == Method::PUT {
            let changes: Value = serde_json::from_str(&body).unwrap();
            return Json(json!({ "version": 2, "preferences": {
                "userId": "usr_1", "colorMode": changes["colorMode"], "reducedMotion": "always"
            } }))
            .into_response();
        }
    }
    if uri.path() == "/api/auth/admin/session" {
        if cookie.contains("chase_sets_session=no-actor") {
            return Json(json!({ "actor": null })).into_response();
        }
        let actor = |permissions: &[&str]| {
            Json(json!({ "actor": { "userId": "usr_1", "accountId": "acc_platform", "roleKey": "platform_admin", "permissions": permissions } }))
                .into_response()
        };
        if cookie.contains("chase_sets_session=access-admin") || cookie.contains("chase_sets_session=lagging-admin") {
            let permissions = ["accounts.view", "accounts.manage", "security.manage", "memberships.view", "memberships.manage"];
            return Json(json!({ "actor": { "userId": "usr_1", "accountId": "acc_platform", "roleKey": "platform-admin", "permissions": permissions } }))
                .into_response();
        }
        if cookie.contains("chase_sets_session=catalog-admin") {
            let permissions = ["catalog.view", "catalog.manage"];
            return Json(json!({ "actor": { "userId": "usr_1", "accountId": "acc_platform", "roleKey": "platform-admin", "permissions": permissions } }))
                .into_response();
        }
        return if cookie.contains("chase_sets_session=access-staff") {
            actor(&["accounts.view", "security.manage", "memberships.view"])
        } else if cookie.contains("chase_sets_session=accounts-only") {
            actor(&["accounts.view"])
        } else if cookie.contains("chase_sets_session=accounts-manager") {
            actor(&["accounts.view", "accounts.manage"])
        } else if cookie.contains("chase_sets_session=staff") {
            actor(&["postage-policies.view", "catalog.view", "catalog.manage"])
        } else if cookie.contains("chase_sets_session=catalog-reader")
            || cookie.contains("chase_sets_session=catalog-viewer")
            || cookie.contains("chase_sets_session=queue-down")
            || cookie.contains("chase_sets_session=queue-many")
            || cookie.contains("chase_sets_session=queue-unknown")
            || cookie.contains("chase_sets_session=queue-missing-field")
        {
            actor(&["catalog.view"])
        } else if cookie.contains("chase_sets_session=projections-operator") {
            actor(&[
                "projection-operations.view",
                "projection-operations.operate",
                "projection-operations.rebuild",
                "catalog.view",
                "accounts.view",
            ])
        } else if cookie.contains("chase_sets_session=ops") || cookie.contains("chase_sets_session=projections-") {
            actor(&["projection-operations.view"])
        } else if cookie.contains("chase_sets_session=feedback-manager") || cookie.contains("chase_sets_session=feedback-lag") {
            actor(&["platform-feedback.view", "platform-feedback.manage", "platform-feedback.export"])
        } else if cookie.contains("chase_sets_session=feedback-exporter") {
            actor(&["platform-feedback.view", "customer-feedback.privacy.export-sensitive-feedback"])
        } else if cookie.contains("chase_sets_session=feedback-viewer") {
            actor(&["platform-feedback.view"])
        } else if cookie.contains("chase_sets_session=platform-support-viewer")
            || cookie.contains("chase_sets_session=attention-down")
        {
            actor(&["support.platform.view"])
        } else if cookie.contains("chase_sets_session=platform-support-operator") {
            actor(&["support.platform.manage"])
        } else if cookie.contains("chase_sets_session=support-viewer") {
            actor(&["support.view", "support.manage"])
        } else if cookie.contains("chase_sets_session=support-remedies") {
            actor(&[
                "support.platform.view",
                "support.platform.manage",
                "support.remedies.propose",
                "support.remedies.approve",
                "support.remedies.override-return",
                "support.remedies.retry",
                "support.remedies.waive",
                "support.remedies.correct",
            ])
        } else if cookie.contains("chase_sets_session=support-agent") || cookie.contains("chase_sets_session=support-lag") {
            actor(&["support.platform.manage"])
        } else if cookie.contains("chase_sets_session=intake-manager") {
            actor(&["return-intake.view", "return-intake.manage"])
        } else if cookie.contains("chase_sets_session=intake-viewer") {
            actor(&["return-intake.view"])
        } else if cookie.contains("chase_sets_session=recovery-manager") || cookie.contains("chase_sets_session=recovery-lag") {
            actor(&["recovered-inventory.view", "recovered-inventory.manage"])
        } else if cookie.contains("chase_sets_session=recovery-viewer") {
            actor(&["recovered-inventory.view"])
        } else if cookie.contains("chase_sets_session=terms-viewer") || cookie.contains("chase_sets_session=terms-lag") {
            actor(&["commercial-terms.view"])
        } else if cookie.contains("chase_sets_session=growth-viewer") {
            actor(&["public-presence.view"])
        } else if cookie.contains("chase_sets_session=providers-admin") {
            Json(json!({ "actor": { "userId": "usr_1", "accountId": "acc_platform", "roleKey": "platform-admin", "permissions": ["provider-connections.view"] } }))
                .into_response()
        } else if cookie.contains("chase_sets_session=providers-owner") {
            actor(&["provider-connections.view"])
        } else if cookie.contains("chase_sets_session=insights-viewer") {
            actor(&["insights-dashboards.view"])
        } else if cookie.contains("chase_sets_session=policy-viewer") {
            actor(&["platform-policy.view"])
        } else if cookie.contains("chase_sets_session=policy-manager") {
            actor(&["platform-policy.view", "platform-policy.manage"])
        } else if cookie.contains("chase_sets_session=evidence-viewer") {
            actor(&["listing-evidence-policy.view"])
        } else if cookie.contains("chase_sets_session=evidence-drafter") {
            actor(&["listing-evidence-policy.view", "listing-evidence-policy.draft"])
        } else if cookie.contains("chase_sets_session=evidence-manager") {
            actor(&[
                "listing-evidence-policy.view",
                "listing-evidence-policy.draft",
                "listing-evidence-policy.validate",
                "listing-evidence-policy.activate",
            ])
        } else if cookie.contains("chase_sets_session=shopping-viewer") {
            actor(&["google-shopping.view", "google-shopping.manage", "catalog.view"])
        } else if cookie.contains("chase_sets_session=payouts-viewer") {
            actor(&["payouts.platform.view"])
        } else if cookie.contains("chase_sets_session=payouts-operator") || cookie.contains("chase_sets_session=payouts-blocked")
        {
            actor(&["payouts.reconcile"])
        } else if cookie.contains("chase_sets_session=payouts-readiness") {
            actor(&["payouts.reconcile", "payouts.view"])
        } else if cookie.contains("chase_sets_session=wallet-admin") || cookie.contains("chase_sets_session=wallet-stepup") {
            actor(&[
                "wallet-adjustments.view",
                "wallet-adjustments.create",
                "wallet-adjustments.approve",
                "wallet-adjustments.reverse",
            ])
        } else if cookie.contains("chase_sets_session=wallet-viewer") {
            actor(&["wallet-adjustments.view"])
        } else if cookie.contains("chase_sets_session=moderator") {
            actor(&["reported-content.view"])
        } else if cookie.contains("chase_sets_session=reader") {
            actor(&[])
        } else if cookie.contains("chase_sets_session=down") {
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        } else {
            refusal(StatusCode::UNAUTHORIZED, "unauthenticated", "Sign in.")
        };
    }
    if uri.path() == "/api/realtime/public/events" {
        return realtime(cookie);
    }
    if let Some(rest) = uri.path().strip_prefix("/api/platform/projections") {
        return projections_api(&method, rest, cookie, &body);
    }
    if uri.path() == "/api/platform/operations-attention" {
        return operations_attention(cookie);
    }
    if uri.path() == "/api/catalog/scope-records" {
        return scope_records(uri.query().unwrap_or_default());
    }
    if let Some(rest) = uri.path().strip_prefix("/api/catalog/scope-sync-batches") {
        return sync_batches_api(&method, rest, &headers, &body);
    }
    if uri.path() == "/api/catalog/alias-review" && uri.query() == Some("limit=200") {
        return all_scopes_alias_review(cookie);
    }
    // The daily workbench's alias review, for the provider (and profile version) it names.
    if uri.path() == "/api/catalog/alias-review" && uri.query().is_some_and(|q| q.starts_with("providerKey=")) {
        return all_scopes_alias_review(cookie);
    }
    if let Some(answer) = scope_api(&method, uri.path(), uri.query().unwrap_or_default(), &body) {
        return answer;
    }
    if let Some(rest) = uri.path().strip_prefix("/api/catalog/attention-queue") {
        return attention_queue(method, rest, uri.query().unwrap_or_default(), cookie, &headers, &body);
    }
    if let Some(rest) = uri.path().strip_prefix("/api/auth/sessions") {
        return auth_sessions(&method, rest, &body);
    }
    if uri.path() == "/api/customer-feedback" {
        return csat_dashboard(uri.query().unwrap_or_default());
    }
    if uri.path() == "/api/customer-feedback/export" {
        return csat_export(uri.query().unwrap_or_default());
    }
    if let Some(id) = uri.path().strip_prefix("/api/customer-feedback/export/") {
        return csat_export_file(id);
    }
    if uri.path() == "/api/customer-feedback/attention" {
        return feedback_attention(cookie, uri.query().unwrap_or_default());
    }
    if let Some(reference) = uri.path().strip_prefix("/api/platform/support-reference-lookup/") {
        return support_lookup(reference);
    }
    if let Some(rest) = uri.path().strip_prefix("/api/experience/platform-feedback") {
        if cookie.contains("feedback-lag") && headers.contains_key("chase-sets-read-after-write") {
            return refusal(
                StatusCode::SERVICE_UNAVAILABLE,
                "projection_freshness_timeout",
                "Projection read model did not catch up to the requested write receipt before the freshness timeout.",
            );
        }
        return platform_feedback(&method, rest, &body);
    }
    if let Some(rest) = uri.path().strip_prefix(EBAY_DELETION) {
        return ebay_deletion(&method, rest, &body);
    }
    if uri.path() == "/api/public/commercial-terms/marketplace-sales-fee-schedule" {
        return published_fee_schedule();
    }
    if let Some(rest) = uri.path().strip_prefix(TERMS_API) {
        if cookie.contains("terms-lag") && headers.contains_key("chase-sets-read-after-write") {
            return refusal(
                StatusCode::SERVICE_UNAVAILABLE,
                "projection_freshness_timeout",
                "Projection read model did not catch up to the requested write receipt before the freshness timeout.",
            );
        }
        return commercial_terms(&method, rest, uri.query().unwrap_or_default(), &body);
    }
    if let Some(rest) = uri.path().strip_prefix("/api/platform/policy-console") {
        return policy_console(&method, rest, &body);
    }
    if let Some(rest) = uri.path().strip_prefix("/api/marketplace/listing-evidence-policy") {
        return listing_evidence_policy(&method, rest, &body);
    }
    if uri.path() == "/api/platform/public-doc-reviews" {
        return Json(json!({ "items": [{ "locale": "en", "articleSlug": "fees", "articleTitle": "Seller fees",
            "articleHref": "/help/selling/fees", "policyKey": "settlement.payout-fee", "policyDocumentId": "pol_2",
            "policyRevisionEventId": "evt_1", "flaggedAt": "2026-10-20T00:00:00.000Z", "ageDays": 11 }] }))
        .into_response();
    }
    if let Some(rest) = uri.path().strip_prefix("/api/platform/public-doc-reviews/") {
        return if method == Method::POST && rest == "en/fees/settlement.payout-fee/confirm" {
            Json(json!({ "confirmed": true })).into_response()
        } else {
            refusal(StatusCode::NOT_FOUND, "not_found", "No review is waiting for that article.")
        };
    }
    if uri.path() == "/api/platform/commercial-terms-attention" {
        return Json(json!({ "items": [{ "id": "schedule:cts_1:upcoming", "kind": "upcoming-schedule", "label": "Standard seller terms",
            "detail": "Effective 2026-11-15", "attentionAt": "2026-11-15T00:00:00.000Z", "href": "/commerce/terms?schedule=cts_1" }] }))
        .into_response();
    }
    if let Some(rest) = uri.path().strip_prefix("/api/platform/insights/ops/") {
        return ops_dashboard(rest, uri.query().unwrap_or_default());
    }
    if uri.path() == "/api/platform/insights/offer-economics/summary" {
        return offer_economics(uri.query().unwrap_or_default());
    }
    if uri.path() == "/api/platform/provider-connections" {
        return provider_connections();
    }
    if let Some(surface) = uri.path().strip_prefix("/api/catalog/source-observations/workbench-surfaces/") {
        return workbench_surface(surface, uri.query().unwrap_or_default(), cookie);
    }
    if let Some(id) = uri.path().strip_prefix("/api/catalog/source-observations/").and_then(|r| r.strip_suffix("/evidence")) {
        return observation_evidence(id);
    }
    if let Some(answer) = daily_command(&method, uri.path(), &body) {
        return answer;
    }
    if let Some(answer) = provider_api(&method, uri.path(), &headers, &body) {
        return answer;
    }
    if let Some(answer) = operator_session_api(&method, uri.path(), &headers) {
        return answer;
    }
    if let Some(rest) = uri.path().strip_prefix(SHOPPING_API) {
        return shopping_api(&method, rest, uri.query().unwrap_or_default(), &body);
    }
    if let Some(rest) = uri.path().strip_prefix(PROMO_API) {
        return promo_api(&method, rest, &body);
    }
    if uri.path() == "/api/public-presence/admin/waitlist/campaign-analytics" {
        return campaign_analytics();
    }
    if let Some(rest) = uri.path().strip_prefix(WAITLIST_API) {
        return waitlist_api(rest, uri.query().unwrap_or_default());
    }
    if let Some(rest) = uri.path().strip_prefix(WALLET_API) {
        return wallet_api(&method, rest, cookie, &body);
    }
    if let Some(rest) = uri.path().strip_prefix(SETTLEMENT) {
        return settlement(&method, rest, uri.query().unwrap_or_default(), cookie);
    }
    if let Some(rest) = uri.path().strip_prefix(RECOVERED) {
        if cookie.contains("recovery-lag") && headers.contains_key("chase-sets-read-after-write") {
            return refusal(
                StatusCode::SERVICE_UNAVAILABLE,
                "projection_freshness_timeout",
                "Projection read model did not catch up to the requested write receipt before the freshness timeout.",
            );
        }
        return recovered_items(&method, rest, &body);
    }
    if let Some(rest) = uri.path().strip_prefix(RETURN_INTAKE) {
        return return_intake(&method, rest, uri.query().unwrap_or_default(), &body);
    }
    if let Some(rest) = uri.path().strip_prefix(SUPPORT_REQUESTS) {
        if cookie.contains("support-lag") && headers.contains_key("chase-sets-read-after-write") {
            return refusal(
                StatusCode::SERVICE_UNAVAILABLE,
                "projection_freshness_timeout",
                "Projection read model did not catch up to the requested write receipt before the freshness timeout.",
            );
        }
        return support_requests(&method, rest, &body, cookie.contains("support-remedies"));
    }
    if let Some(rest) = uri.path().strip_prefix("/api/experience/risk-alerts") {
        return risk_alerts(&method, rest, &body);
    }
    if let Some(rest) = uri.path().strip_prefix("/api/experience/reported-content") {
        if cookie.contains("moderator-lag") && headers.contains_key("chase-sets-read-after-write") {
            return refusal(
                StatusCode::SERVICE_UNAVAILABLE,
                "projection_freshness_timeout",
                "Projection read model did not catch up to the requested write receipt before the freshness timeout.",
            );
        }
        return reported_content(&method, rest, &body);
    }
    if let Some(account) =
        uri.path().strip_prefix("/api/marketplace/operations/accounts/").and_then(|rest| rest.strip_suffix("/unshipped-orders"))
    {
        return unshipped_orders(account, cookie.contains("lagging"));
    }
    if let Some(account) = uri
        .path()
        .strip_prefix("/api/marketplace/operations/accounts/")
        .and_then(|rest| rest.strip_suffix("/seller-shipping-support"))
    {
        return seller_shipping(account, cookie.contains("lagging"));
    }
    if uri.path() == "/api/marketplace/operations/seller-shipping-support" && method == Method::POST {
        // Fulfillment answers a code and no words.
        return match body.contains("Too late") {
            true => (StatusCode::CONFLICT, Json(json!({ "error": { "code": "conflicting-operation" } }))).into_response(),
            false => Json(json!({ "support": {}, "revision": 2, "recordedAt": "2026-12-27T00:00:00.000Z" })).into_response(),
        };
    }
    if let Some(rest) = uri.path().strip_prefix("/api/identity/") {
        if rest == "access-hub/accounts/acc_1"
            && cookie.contains("lagging")
            && headers.contains_key("chase-sets-read-after-write")
        {
            return refusal(
                StatusCode::SERVICE_UNAVAILABLE,
                "projection_freshness_timeout",
                "Projection read model did not catch up to the requested write receipt before the freshness timeout.",
            );
        }
        if rest == "access-hub/accounts/acc_big" {
            return big_account_hub(uri.query());
        }
        if rest == "memberships" && uri.query().is_some_and(|q| q.contains("status=revoked")) {
            return Json(json!({ "items": [], "total": 0, "count": 0, "withheld": ["member_contacts", "former_members"] }))
                .into_response();
        }
        if rest == "access-hub/accounts/acc_held" {
            return held_account_hub();
        }
        return identity_api(&method, rest, &body);
    }
    if uri.path() == "/api/catalog/alias-review/commands" {
        return written(StatusCode::OK, "alias");
    }
    // What a reference record's form picks from (every record, as admin-web reads them).
    if method == Method::GET && uri.path() == "/api/catalog/reference-records" && uri.query() == Some("limit=500") {
        return Json(json!({
            "items": [
                { "reference_record_id": "ref_tpci", "type_key": "publisher", "key": "tpci", "name": "TPCi" },
                { "reference_record_id": "ref_seed", "type_key": "product-line", "key": "pokemon", "name": "Pokemon TCG" },
            ],
            "total": 2,
        }))
        .into_response();
    }
    if let Some(rest) = uri.path().strip_prefix(CATALOG) {
        return catalog_api(method, rest, &headers, &body);
    }
    let Some(rest) = uri.path().strip_prefix(POLICIES) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    match (method, rest) {
        (Method::GET, "") => {
            Json(json!({ "items": [policy("opp_seed", "Default postage policy", "active")], "total": 1 })).into_response()
        }
        (Method::GET, "/opp_pending") => refusal(
            StatusCode::SERVICE_UNAVAILABLE,
            "projection_freshness_timeout",
            "Projection read model did not catch up to the requested write receipt before the freshness timeout.",
        ),
        (Method::GET, "/opp_kinds") => Json(policy_with_kinds()).into_response(),
        (Method::GET, id) => Json(policy(&id[1..], "Smoke draft", "draft")).into_response(),
        (Method::POST, "") if body.contains(r#""label":"Refused""#) => {
            refusal(StatusCode::UNPROCESSABLE_ENTITY, "validation_failed", "Effective until must be after effective from.")
        }
        (Method::POST, "") => written(StatusCode::CREATED, "opp_new"),
        (Method::POST, "/opp_seed/activate") => written(StatusCode::OK, "opp_seed"),
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

/// What Fulfillment counts an account still has to ship: `acc_1` has orders on both channels and
/// here, any other account none, and `down` answers that they cannot be counted.
fn unshipped_orders(account: &str, down: bool) -> Response {
    if down {
        return refusal(StatusCode::SERVICE_UNAVAILABLE, "unshipped_orders_unavailable", "Unavailable.");
    }
    let orders = match account {
        "acc_1" => json!({
            "channels": [{ "providerKey": "ebay", "orders": 1 }, { "providerKey": "tcgplayer", "orders": 12 }],
            "shipments": 2,
        }),
        _ => json!({ "channels": [], "shipments": 0 }),
    };
    Json(orders).into_response()
}

/// Whether an account can ship what it sells: `acc_1` saved its setup and shipping was never turned on,
/// `acc_big` has only prepaid labels on and chose to decide later, `acc_closed_trusted` had shipping on before
/// saving a setup, and any other account has nothing.
fn seller_shipping(account: &str, down: bool) -> Response {
    if down {
        return (StatusCode::SERVICE_UNAVAILABLE, Json(json!({ "error": { "code": "source-unavailable" } }))).into_response();
    }
    let shipping = match account {
        "acc_1" => json!({ "labelPreference": "prepaid-label", "support": null }),
        "acc_big" => json!({
            "labelPreference": "seller-label-later",
            "support": { "prepaid-label": "enabled", "seller-label-later": "revoked" },
        }),
        "acc_closed_trusted" => json!({
            "labelPreference": null,
            "support": { "prepaid-label": "enabled", "seller-label-later": "enabled" },
        }),
        _ => json!({ "labelPreference": null, "support": null }),
    };
    Json(shipping).into_response()
}

/// An account with thousands of members, as Identity answers its workspace: the first page (a row
/// of each list here) with each list's total, and the membership `mem_far` beyond the first page
/// when the read names it.
fn big_account_hub(query: Option<&str>) -> Response {
    let membership = |id: &str, email: &str| {
        json!({
            "membership_id": id, "user_id": format!("usr_{id}"), "user_primary_email": email, "account_id": "acc_big",
            "role_key": "viewer", "status": "active",
        })
    };
    let mut memberships = vec![membership("mem_first", "first@example.test")];
    if query.is_some_and(|q| q.split('&').any(|pair| pair == "membershipId=mem_far")) {
        memberships.insert(0, membership("mem_far", "far@example.test"));
    }
    Json(json!({
        "account": {
            "account_id": "acc_big", "name": "Platform LLC", "display_name": "Platform", "account_type": "business",
            "status": "active", "updated_at": "2026-10-01T12:00:00.000Z",
        },
        "users": [{ "user_id": "usr_first", "display_name": "First", "primary_email": "first@example.test", "status": "active" }],
        "memberships": memberships,
        "invitations": [{
            "invitation_id": "inv_first", "account_id": "acc_big", "email": "invitee@example.test", "role_key": "viewer",
            "status": "pending", "expires_at": "2026-11-05T12:00:00.000Z",
        }],
        "api_keys": [{ "api_key_id": "key_first", "user_id": "usr_first", "name": "Sync", "key_prefix": "csk_first", "status": "active" }],
        "audit_events": [],
        "user_total": 7619, "membership_total": 7619, "invitation_total": 6100, "pending_invitation_total": 6000,
        "api_key_total": 3, "active_api_key_total": 2,
    }))
    .into_response()
}

/// An account as Identity answers it to a viewer who manages neither its members nor security.
fn held_account_hub() -> Response {
    Json(json!({
        "account": {
            "account_id": "acc_held", "name": "Held LLC", "display_name": "Held", "account_type": "business",
            "status": "active", "updated_at": "2026-10-01T12:00:00.000Z",
        },
        "users": [{ "user_id": "usr_1", "display_name": "Own", "primary_email": "own@example.test", "status": "active" }],
        "memberships": [{
            "membership_id": "mem_held", "user_id": "usr_held", "user_display_name": "Dana", "user_primary_email": null,
            "account_id": "acc_held", "role_key": "viewer", "status": "active",
        }],
        "invitations": [], "api_keys": [], "audit_events": [],
        "user_total": 2, "membership_total": 2, "invitation_total": null, "pending_invitation_total": null,
        "api_key_total": null, "active_api_key_total": null,
        "withheld": ["member_contacts", "invitations", "api_keys", "former_members"],
    }))
    .into_response()
}

/// The Identity API: Access's home with one of each attention kind, each list as one row of 120
/// (so its pages show), `acc_1`'s workspace, and its writes (an invitation to `taken@` is refused).
fn identity_api(method: &Method, rest: &str, body: &str) -> Response {
    let account = |id: &str, status: &str| {
        json!({
            "account_id": id, "name": "Acme Cards LLC", "display_name": "Acme Cards", "account_type": "business",
            "status": status, "badges": ["founding-account", "unknown-badge"], "founder_number": 7,
            "updated_at": "2026-10-01T12:00:00.000Z",
        })
    };
    let invitation = json!({
        "invitation_id": "inv_1", "account_id": "acc_1", "account_display_name": "Acme Cards",
        "email": "new@example.test", "role_key": "manager", "status": "pending", "expires_at": "2026-11-05T12:00:00.000Z",
    });
    let key = json!({
        "api_key_id": "key_1", "user_id": "usr_2", "user_display_name": "Dana", "name": "Inventory sync",
        "key_prefix": "csk_abc", "status": "active",
    });
    let membership = json!({
        "membership_id": "mem_1", "user_id": "usr_2", "user_primary_email": "dana@example.test", "account_id": "acc_1",
        "account_name": "Acme Cards LLC", "role_key": "custom-auditor", "status": "active",
    });
    let user = json!({
        "user_id": "usr_2", "display_name": "Dana", "primary_email": "dana@example.test", "status": "active",
        "auth_methods": ["password", "passkey"],
    });
    let page = |item: Value| Json(json!({ "items": [item], "total": 120 })).into_response();
    if *method != Method::GET {
        return match rest {
            "accounts/acc_1/close" if body.contains("seller-requested") => refusal(
                StatusCode::CONFLICT,
                "account_close_wallet_not_empty",
                "This account can't be closed yet. The wallet has $12.50 from sales.",
            ),
            "invitations" if body.contains("taken@example.test") => {
                refusal(StatusCode::CONFLICT, "invitation_exists", "That email already has a pending invitation.")
            }
            "api-keys/key_1/rotate" => {
                let receipt = percent_encoding::utf8_percent_encode(RECEIPT, percent_encoding::NON_ALPHANUMERIC).to_string();
                let answer = json!({ "id": "key_1", "keyPrefix": "csk_new", "secret": "csk_new_full_secret" });
                (StatusCode::OK, [("chase-sets-commit-receipt", receipt)], Json(answer)).into_response()
            }
            _ => written(StatusCode::OK, "identity"),
        };
    }
    match rest {
        "access-hub/accounts/acc_1" | "access-hub/accounts/acc_closed" | "access-hub/accounts/acc_closed_trusted" => {
            let mut shown = account("acc_1", "active");
            if rest.ends_with("acc_closed") {
                shown = account("acc_closed", "closed");
                shown["badges"] = json!(["founding-account", "manual-payout-review"]);
            }
            if rest.ends_with("acc_closed_trusted") {
                shown = account("acc_closed_trusted", "closed");
                shown["badges"] = json!(["trusted-seller"]);
            }
            let mut user = user.clone();
            user["contact_methods"] =
                json!([{ "contactMethodId": "ctm_1", "type": "email", "value": "dana@example.test", "verifiedAt": null }]);
            let mut key = key.clone();
            key["account_id"] = json!("acc_1");
            Json(json!({
                "account": shown,
                "users": [user],
                "memberships": [membership],
                "invitations": [invitation],
                "api_keys": [key],
                "audit_events": [{
                    "event_id": "evt_1", "stream_id": "acc_1", "event_type": "identity.account.suspended",
                    "performed_by_user_id": "usr_1", "recorded_at": "2026-10-02T12:00:00.000Z",
                }],
            }))
            .into_response()
        }
        "access-hub/users/usr_2/account" => Json(json!({ "account_id": "acc_1" })).into_response(),
        "access-hub/users/usr_9/account" => Json(json!({ "account_id": null })).into_response(),
        "api-keys/key_1" => Json(key).into_response(),
        "memberships/mem_1" => Json(membership.clone()).into_response(),
        "invitations/inv_1" => Json(invitation.clone()).into_response(),
        "memberships/mem_gone" => refusal(StatusCode::NOT_FOUND, "not_found", "Membership not found."),
        "access-hub" => {
            let mut rotation = key.clone();
            rotation["account_id"] = json!("acc_1");
            rotation["account_display_name"] = json!("Acme Cards");
            rotation["rotation_due_at"] = json!("2026-11-01T12:00:00.000Z");
            Json(json!({
                "accounts": [account("acc_1", "active")],
                "account_total": 39,
                "attention": {
                    "pending_invitations": [invitation],
                    "api_keys_needing_rotation": [rotation],
                    "suspended_accounts": [account("acc_2", "suspended")],
                    "memberships_awaiting_review": [membership],
                },
            }))
            .into_response()
        }
        "accounts" => page(account("acc_1", "active")),
        "users" => page(user),
        "memberships" => page(membership),
        "invitations" => page(invitation),
        "api-keys" => page(key),
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

/// Auth's sessions: one of 120 in the list; `ses_1` active with two accounts, `ses_solo` active with
/// only its own, `ses_old` revoked, `ses_new` and `ses_odd` in a status the console does not know (a
/// plain code, and one it must not repeat), and a switch to `acc_gone` refused.
fn auth_sessions(method: &Method, rest: &str, body: &str) -> Response {
    let session = |id: &str, status: &str| {
        json!({
            "session_id": id, "user_id": "usr_2", "user_display_name": null, "user_primary_email": "dana@example.test",
            "account_id": "acc_1", "account_display_name": "Acme Cards", "account_name": "Acme Cards LLC",
            "available_account_ids": ["acc_1", "acc_2"], "authentication_method": "magic-link", "status": status,
            "expires_at": "2026-11-05T12:00:00.000Z", "updated_at": "2026-10-30T12:00:00.000Z",
        })
    };
    match (method.clone(), rest) {
        (Method::GET, "") => Json(json!({ "items": [session("ses_1", "active")], "total": 120, "count": 1 })).into_response(),
        (Method::GET, "/ses_1") => Json(session("ses_1", "active")).into_response(),
        (Method::GET, "/ses_old") => Json(session("ses_old", "revoked")).into_response(),
        (Method::GET, "/ses_new") => Json(session("ses_new", "paused-by-staff")).into_response(),
        (Method::GET, "/ses_odd") => Json(session("ses_odd", "Paused_By token=abc")).into_response(),
        (Method::GET, "/ses_solo") => {
            let mut solo = session("ses_solo", "active");
            solo["available_account_ids"] = json!(["acc_1"]);
            Json(solo).into_response()
        }
        (Method::POST, "/ses_1/switch-account") if body.contains("acc_gone") => {
            refusal(StatusCode::CONFLICT, "account_unavailable", "That account is not available to this session.")
        }
        (Method::POST, "/ses_1/switch-account" | "/ses_1/revoke") => written(StatusCode::OK, "ses_1"),
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

/// Platform Operations' reported content: a listing with two reports and a review in the queue
/// (one page of 12), and a withdrawal without its note refused as the API refuses it. The listing's
/// response is critical, open and not acknowledged, and acknowledging it answers no receipt; the
/// review's is acknowledged and overdue, and acknowledging it is refused as disposed.
fn reported_content(method: &Method, rest: &str, body: &str) -> Response {
    let item = |kind: &str, id: &str, status: &str| {
        let listing = kind == "listing";
        json!({
            "severity": if listing { "critical" } else { "standard" },
            "policy_revision": if listing { json!("rcp-2026-11") } else { Value::Null }, "policy_code": Value::Null,
            "response_started_at": "2026-10-28T12:00:00.000Z",
            "acknowledged_at": if listing { Value::Null } else { json!("2026-10-30T09:00:00.000Z") },
            "acknowledge_due_at": "2026-10-28T13:00:00.000Z", "disposition_due_at": "2026-10-29T12:00:00.000Z",
            "accountable_role": "trust-and-safety", "response_open": true, "overdue": !listing,
            "target_type": kind, "target_id": id, "target_owner_account_id": "acc_seller", "status": status,
            "report_count": 2, "reasons": [{ "reason": "counterfeit", "count": 2 }],
            "first_reported_at": "2026-10-28T12:00:00.000Z", "last_reported_at": "2026-10-29T12:00:00.000Z",
            "auto_unlisted_at": null, "last_action": "contact-seller", "last_action_at": "2026-10-29T13:00:00.000Z",
            "last_action_note": if listing { json!("Asked for <b>proof</b>.") } else { Value::Null },
            "last_action_by_user_id": if listing { json!("usr_colleague") } else { Value::Null },
        })
    };
    let detail = |kind: &str, id: &str| {
        let mut detail = item(kind, id, "needs-review");
        detail["distinct_reporter_count"] = json!(2);
        detail["reports"] = json!([
            { "reportId": "rep_1", "reporterKind": "visitor", "reason": "counterfeit", "details": "Fake holo.", "submittedAt": "2026-10-28T12:00:00.000Z" },
            { "reportId": "rep_2", "reporterKind": "account", "reason": "counterfeit", "submittedAt": "2026-10-29T12:00:00.000Z" },
        ]);
        Json(detail).into_response()
    };
    match (method.clone(), rest) {
        (Method::GET, "") => Json(json!({
            "items": [item("listing", "lst_1", "needs-review"), item("review", "rev_1", "auto-unlisted")],
            "total": 12, "count": 2,
        }))
        .into_response(),
        (Method::GET, "/metrics") => {
            Json(json!({ "total_count": 12, "needs_review_count": 7, "auto_unlisted_count": 3 })).into_response()
        }
        (Method::GET, "/listing/lst_1") => detail("listing", "lst_1"),
        (Method::GET, "/review/rev_1") => detail("review", "rev_1"),
        (Method::GET, "/account-profile/acc_seller") => detail("account-profile", "acc_seller"),
        // Nothing about this one answers.
        (_, "/listing/lst_down" | "/listing/lst_down/actions") => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
        (Method::POST, "/listing/lst_1/actions") if body.contains("No answer") => StatusCode::SERVICE_UNAVAILABLE.into_response(),
        (Method::POST, "/listing/lst_1/actions") if body.contains("Overtaken") => outdated(),
        // An answer cut short: the action was saved, and nothing says so.
        (Method::POST, "/listing/lst_1/actions") if body.contains("Cut short") => (StatusCode::OK, "{").into_response(),
        (Method::POST, "/review/rev_1/actions") if body.contains(r#""note":null"#) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": { "code": "validation_failed", "reason": "note-required", "message": "This action needs a note. Write why you are doing it, then choose the action again." } })),
        )
            .into_response(),
        (Method::POST, "/review/rev_1/actions") if body.contains("Not theirs") => {
            refusal(StatusCode::FORBIDDEN, "authorization_forbidden", "You don't have access to reported content.")
        }
        (Method::POST, "/listing/lst_1/actions" | "/review/rev_1/actions") => written(StatusCode::OK, "act_1"),
        (Method::POST, "/listing/lst_1/acknowledge") => written(StatusCode::OK, "ack_1"),
        // An API that names a reason and says nothing about it.
        (Method::POST, "/review/rev_1/acknowledge") => {
            (StatusCode::BAD_REQUEST, Json(json!({ "error": { "code": "validation_failed", "reason": "target-disposed" } })))
                .into_response()
        }
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

/// Platform Operations' platform feedback: two of five in the queue, one with a note and two
/// related records, its CSV, and a blank note refused as the API refuses it.
fn platform_feedback(method: &Method, rest: &str, body: &str) -> Response {
    let entry = |id: &str, status: &str, rating: u8, topic: &str, workflow: &str| {
        json!({
            "feedback_id": id, "user_id": "usr_buyer", "account_id": "acc_buyer", "rating": rating, "topic": topic,
            "comment": "Offer tracking is useful.", "follow_up_consent": true, "workflow": workflow,
            "source_route_path": "/account/offers/submitted/off_1",
            "related_entities": [{ "id": "off_1", "type": "offer" }, { "id": "x_1", "type": "mystery" }],
            "related_entity_key": "offer:off_1", "status": status,
            "submitted_at": "2026-05-07 18:00:00+00", "updated_at": "2026-05-08T09:30:00.000Z",
            "reviewed_by_user_id": null, "reviewed_at": null, "archived_by_user_id": null, "archived_at": null,
            "operator_notes": [],
        })
    };
    match (method.clone(), rest) {
        (Method::GET, "") => Json(json!({
            "items": [entry("pfb_1", "new", 4, "ease-of-use", "offer-submit"), entry("pfb_2", "reviewed", 2, "other", "listing-publish")],
            "total": 5, "count": 2,
        }))
        .into_response(),
        (Method::GET, "/metrics") => Json(json!({
            "total_count": 5, "new_count": 3, "reviewed_count": 1, "archived_count": 1, "average_rating": "3.80",
            "by_topic": [], "by_workflow": [],
        }))
        .into_response(),
        (Method::GET, "/export") => (
            [
                ("content-type", "text/csv; charset=utf-8"),
                ("content-disposition", r#"attachment; filename="chase-sets-platform-feedback.csv""#),
            ],
            r#""feedback_id","rating"
"pfb_1","4""#,
        )
            .into_response(),
        (Method::GET, "/pfb_1") => {
            let mut detail = entry("pfb_1", "new", 4, "ease-of-use", "offer-submit");
            detail["operator_notes"] = json!([
                { "noteId": "pfn_1", "body": "Asked the seller.", "recordedByUserId": "usr_ops", "recordedAt": "2026-05-08T09:30:00.000Z" },
            ]);
            Json(detail).into_response()
        }
        (Method::GET, "/pfb_2") => Json(entry("pfb_2", "archived", 2, "other", "listing-publish")).into_response(),
        (Method::POST, "/pfb_1/notes") if !body.contains(r#""body":"Called"#) => {
            refusal(StatusCode::BAD_REQUEST, "validation_failed", "Operator note is required.")
        }
        (Method::POST, "/bulk/review" | "/bulk/archive" | "/pfb_1/notes" | "/pfb_1/review" | "/pfb_1/archive") => {
            written(StatusCode::OK, "pfb_1")
        }
        _ => refusal(StatusCode::NOT_FOUND, "not_found", "Platform feedback not found."),
    }
}

/// Customer Feedback's attention queue: an urgent case the API says is overdue, a triaged one
/// due in 2099 with an owner, and the metrics; `attention-down` fails. Each item's `sla` is the
/// API's, so the page draws it as given whatever the clock says. A `caseId` keeps only that
/// case's items; one that is not a case ID is refused with a 400, as the API refuses it.
fn feedback_attention(cookie: &str, query: &str) -> Response {
    if cookie.contains("attention-down") {
        return refusal(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", "Internal server error.");
    }
    let case = query.strip_prefix("caseId=");
    if case.is_some_and(|id| !id.starts_with("fbcase_")) {
        return refusal(StatusCode::BAD_REQUEST, "invalid_id", "caseId is not a valid identifier.");
    }
    let item = |id: &str,
                priority: &str,
                rating: u8,
                owner: Option<&str>,
                triaged: Option<&str>,
                due: Option<&str>,
                overdue: bool| {
        json!({
            "attentionId": format!("att_{id}"), "caseId": id, "state": "active", "reason": "low-score", "ruleVersion": "low-score-v1",
            "rating": rating, "priority": priority, "ownerId": owner, "openedAt": "2026-05-07T10:00:00.000Z", "triagedAt": triaged,
            "dueAt": due, "triageDueAt": "2026-05-07T11:00:00.000Z", "closedAt": null, "deliveryStatus": "sent",
            "deliveryReference": null, "deliveryReportedAt": null, "followUpDeliveryStatus": "not-requested", "followUpChannel": null,
            "sla": {
                "triageDueAt": "2026-05-07T11:00:00.000Z", "effectiveDueAt": due.or(triaged.is_none().then_some("2026-05-07T11:00:00.000Z")),
                "timeToTriageMs": null, "breach": if overdue { json!("triage") } else { json!(null) }, "overdue": overdue,
            },
        })
    };
    let items: Vec<Value> = [
        item("fbcase_1", "urgent", 1, None, None, None, true),
        item("fbcase_2", "high", 2, Some("usr_ops"), Some("2026-05-07T10:30:00.000Z"), Some("2099-01-01T12:00:00.000Z"), false),
        // Past its due date by the clock, but the API says it is not overdue: the page shows
        // the API's answer, not its own.
        item("fbcase_3", "normal", 3, None, Some("2026-05-07T10:30:00.000Z"), Some("2026-05-08T12:00:00.000Z"), false),
    ]
    .into_iter()
    .filter(|item| case.is_none_or(|id| item["caseId"] == id))
    .collect();
    Json(json!({
        "items": items,
        "metrics": {
            "activeCount": 4, "overdueCount": 1, "medianTimeToTriageMs": 5_400_000.0, "medianTimeToCloseMs": null, "oldestOverdueMs": 1,
            "deliverySuccesses": 2, "deliveryFailures": 3, "digestPending": 0, "digestFailures": 0, "latestDigestAt": null,
        },
    }))
    .into_response()
}

const EBAY_DELETION: &str = "/api/channels/staff/ebay-account-deletion";

/// Channels' staff eBay account-deletion lookup: the counts; `ebay-user-1` matches one receipt,
/// `nobody` none, `slow` misses the API's deadline and `down` fails (the counts too).
fn ebay_deletion(method: &Method, rest: &str, body: &str) -> Response {
    match (method.clone(), rest) {
        (Method::GET, "/subject-data-count") => Json(json!({ "connections": 2, "credentialEnvelopes": 0 })).into_response(),
        (Method::POST, "/lookup") if body == r#"{"userId":"ebay-user-1"}"# => Json(json!({
            "matches": [{ "notificationId": "ntf_1", "eventDate": "2026-05-07T18:00:00.000Z", "expiresAt": "2027-05-07T18:00:00.000Z" }],
        }))
        .into_response(),
        (Method::POST, "/lookup") if body == r#"{"userId":"slow"}"# => {
            (StatusCode::REQUEST_TIMEOUT, Json(json!({ "error": "receipt_lookup_deadline_exceeded" }))).into_response()
        }
        (Method::POST, "/lookup") if body == r#"{"userId":""}"# => (StatusCode::BAD_REQUEST, Json(json!({ "error": "invalid_lookup" }))).into_response(),
        (Method::POST, "/lookup") => Json(json!({ "matches": [] })).into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

const SUPPORT_REQUESTS: &str = "/api/marketplace/support-requests";

/// Support requests' ops API: `req_1`, urgent, contested and ready for support with a photo, a
/// note, a seller's challenge, a declined offer and the API's operator policy (its prefill and
/// ceiling are not what the offer and lines would give, so the page shows the API's); `req_done`, resolved with a refund and not yet
/// closable; `req_remedy`, whose remedy awaits a second approval and has a retryable, a waivable,
/// an unwaivable and a releasable effect; a remedy preview (refused without a rationale) and the
/// remedy writes; the flows' titles; Escalate overdue's counts; a resolve without its summary
/// refused; and `req_1`'s one photo.
fn support_requests(method: &Method, rest: &str, body: &str, remedies: bool) -> Response {
    // The ops read's remedy offer: the policy's choices, and each action with whether the reader
    // (with every remedy capability, or none) may take it.
    let offered = |key: &str| json!({ "idempotencyKey": key, "allowed": remedies });
    let remedy_offer = |propose: Value, approve: Value, correct: Value, effects: Value| {
        json!({
            "policyVersion": "platform-operations.platform-remedies:pol_published:2026-05-01T00:00:00.000Z",
            "choices": {
                "refundTriggers": ["immediate", "delivered"],
                "eligibleReasonCodes": ["customer-protection", "published-goodwill"],
                "returnExceptionReasonCodes": ["documented-exception"],
                "escalationReasonCodes": ["refund-failure", "published-escalation"],
                "splitFundingAllowed": false,
            },
            "currencyCode": "usd",
            "propose": propose, "approve": approve, "correct": correct, "effects": effects,
        })
    };
    let row = |id: &str, reference: &str, status: &str, priority: &str, due: Option<&str>| {
        json!({
            "support_request_id": id, "display_reference": reference, "order_id": "ord_1", "flow_type": "product-damaged",
            "status": status, "priority": priority, "seller_response_due_at": due, "support_review_due_at": null,
            "checklist": [
                { "key": "photos", "label": "Damage photos", "required": true, "satisfiedAt": "2026-05-06T10:00:00.000Z" },
                { "key": "tracking", "label": "Carrier tracking", "required": true },
            ],
            "contested": status == "ready-for-support",
            "operatorPolicy": { "deadlineAt": due },
        })
    };
    let photo = format!("support-attachment:v1:sea_abc123:{}:jpg", "b".repeat(64));
    match (method.clone(), rest) {
        (Method::GET, "/ops") => Json(json!({
            "items": [
                row("req_1", "SUP-1042", "ready-for-support", "urgent", Some("2026-05-07T18:00:00.000Z")),
                row("req_2", "", "open", "normal", None),
            ],
            "total": 3, "count": 2,
        }))
        .into_response(),
        (Method::GET, "/flows") => {
            Json(json!({ "items": [{ "flowType": "product-damaged", "title": "Damaged product" }] })).into_response()
        }
        (Method::GET, "/ops/req_1") => {
            let mut detail = row("req_1", "SUP-1042", "ready-for-support", "urgent", Some("2026-05-07T18:00:00.000Z"));
            let more = json!({
                "buyer_account_id": "acc_buyer", "seller_account_id": "acc_seller",
                "evidence": [
                    { "evidenceId": "ev_1", "submittedByRole": "buyer", "evidenceType": "photo", "summary": "Crushed corner.",
                      "submittedAt": "2026-05-06T10:00:00.000Z", "attachments": [photo, "not-a-reference"] },
                    { "evidenceId": "ev_2", "submittedByRole": "support", "evidenceType": "support-note", "summary": "Called the carrier.",
                      "submittedAt": "2026-05-07T09:00:00.000Z" },
                ],
                "responses": [
                    { "responseId": "rsp_1", "responseType": "challenge-with-evidence", "submittedByRole": "seller",
                      "summary": "Packed in a toploader.", "submittedAt": "2026-05-06T12:00:00.000Z" },
                ],
                "offers": [
                    { "offerId": "off_1", "offeredByRole": "seller", "resolutionType": "partial-refund", "refundAmount": "10.00",
                      "summary": "Ten back.", "offeredAt": "2026-05-06T13:00:00.000Z", "status": "declined", "decidedByRole": "buyer" },
                ],
                "affected_line_items": [{ "amount": "56.83", "currencyCode": "USD" }],
                "operatorPolicy": {
                    "deadlineAt": "2026-05-07T18:00:00.000Z", "recommendedAction": "resolve", "refundCap": "41.20",
                    "refundPrefill": "7.50",
                    "responsibilityReasons": [{ "code": "product-damaged.seller-inadequate-packaging", "responsibility": "seller",
                        "operatorLabel": "Seller packaging was inadequate", "operatorSelectable": true }],
                },
                "return_shipping": { "return_shipment_id": "rsh_1", "label_status": "failed", "failure_reason": "provider-error" },
                "flow": { "allowedResolutions": ["full-refund", "partial-refund", "support-reviewed"] },
            });
            detail.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
            Json(detail).into_response()
        }
        (Method::GET, "/ops/req_done" | "/ops/req_unconfirmed") => {
            let mut detail = row("req_done", "SUP-1001", "resolved", "normal", None);
            let more = json!({
                "buyer_account_id": "acc_buyer", "seller_account_id": "acc_seller",
                "resolution": { "summary": "Refunded five.", "refundAmount": "5.00", "resolvedAt": "2026-05-08T09:00:00.000Z" },
                "closure_eligible": false, "closure_blocking_reasons": ["Refund still settling"],
                "return_shipping": { "return_shipment_id": "rsh_2", "status": "cancelled", "label_status": "failed",
                    "failure_reason": "unused-label-refund-refused" },
                "flow": { "allowedResolutions": ["full-refund"] },
            });
            detail.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
            if rest == "/ops/req_unconfirmed" {
                detail["return_shipping"]["failure_reason"] = json!("label-purchase-unconfirmed");
            }
            detail["remedy_offer"] =
                remedy_offer(offered("req_done:platform-remedy-proposal"), Value::Null, Value::Null, json!([]));
            Json(detail).into_response()
        }
        // A return that ended without the item: support's own next step, and what the buyer is told.
        (Method::GET, "/ops/req_ended_propose" | "/ops/req_ended_newer" | "/ops/req_ended_closed") => {
            let mut detail = row("req_ended", "SUP-1090", "resolved", "normal", None);
            let (reason, action, next) = match rest {
                "/ops/req_ended_propose" => ("label-failed", "propose-refund", json!({ "kind": "ask-support", "flowType": "refund-status" })),
                "/ops/req_ended_newer" => (
                    "no-label",
                    "see-newer-request",
                    json!({ "kind": "newer-request", "supportRequestId": "req_1", "displayReference": "SUP-1042" }),
                ),
                _ => (
                    "not-shipped",
                    "none",
                    json!({ "kind": "report-again", "flowType": "product-damaged", "reportBy": "2026-06-05T00:00:00.000Z" }),
                ),
            };
            let more = json!({
                "buyer_account_id": "acc_buyer", "seller_account_id": "acc_seller",
                "resolution": { "summary": "Return it.", "refundAmount": "5.00", "resolvedAt": "2026-05-08T09:00:00.000Z" },
                "return_shipping": { "return_shipment_id": "rsh_9", "status": "expired", "label_status": "failed" },
                "returnEnding": { "reason": reason, "shipByDeadlineAt": "2026-05-22 00:00:00+00", "nextStep": next, "supportAction": action },
                "flow": { "allowedResolutions": ["full-refund"] },
            });
            detail.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
            Json(detail).into_response()
        }
        (Method::GET, "/ops/req_remedy") => {
            let mut detail = row("req_remedy", "SUP-1077", "resolved", "normal", None);
            let more = json!({
                "buyer_account_id": "acc_buyer", "seller_account_id": "acc_seller",
                "resolution": { "summary": "Refunded twelve.", "refundAmount": "12.00", "resolvedAt": "2026-05-08T09:00:00.000Z" },
                "return_shipping": { "failure_reason": "unused-label-account-changed" },
                "flow": { "allowedResolutions": ["partial-refund"] },
            });
            detail.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
            let terms = json!({
                "remedyId": "rmd_1", "remedy": { "kind": "partial-refund", "amount": "12.00", "currencyCode": "usd" },
                "allocation": { "sellerFundedAmount": "4.00", "platformFundedAmount": "8.00", "currencyCode": "usd", "fundingKind": "split" },
                "returnDirective": "no-return", "refundTrigger": "operator-release", "reasonCode": "customer-protection",
                "policyVersion": "platform-operations.platform-remedies:compiled-v1",
            });
            let audit = json!([
                { "action": "proposal", "actorType": "human", "actorAccountId": "acc_ops", "reasonCode": "customer-protection",
                  "occurredAt": "2026-05-08T10:00:00.000Z", "correlationId": "cor_1" },
                { "action": "reservation-reserved", "actorType": "system", "actorAccountId": null, "reasonCode": "reserved",
                  "occurredAt": "2026-05-08T10:01:00.000Z", "correlationId": "cor_2" },
            ]);
            detail["remedy_approval"] = json!({
                "terms": terms, "status": "approval-pending", "reservationStatus": "reserved", "reservationReasonCode": null,
                "requiredApprovalCount": 2, "approvals": [{ "approvedByAccountId": "acc_ops", "reasonCode": "policy-approved" }],
                "auditTrail": audit,
            });
            let effect = |effect: &str, status: &str, key: Option<&str>| {
                let facts: Vec<Value> = key
                    .map(|key| json!({ "effect": effect, "idempotencyKey": key, "reasonCode": "processor-timeout",
                        "occurredAt": "2026-05-08T11:00:00.000Z" }))
                    .into_iter()
                    .collect();
                json!({ "effect": effect, "required": true, "status": status, "facts": facts, "waiver": null })
            };
            let effects = vec![
                effect("refund-execution", "failed-retryable", Some("idem_3")),
                effect("buyer-notification", "failed-terminal", Some("idem_4")),
                effect("coverage-reservation", "failed-terminal", Some("idem_5")),
                effect("operator-release", "pending", None),
            ];
            detail["remedy"] = json!({ "remedyId": "rmd_1", "status": "action-required", "effects": effects });
            let none = |effect: &str| json!({ "effect": effect, "retry": null, "waive": null, "release": null });
            let effect_offers = json!([
                { "effect": "refund-execution", "retry": offered("rmd_1:refund-execution:idem_3:retry"), "waive": null, "release": null },
                { "effect": "buyer-notification", "retry": null, "waive": offered("rmd_1:buyer-notification:idem_4:waive"), "release": null },
                none("coverage-reservation"),
                { "effect": "operator-release", "retry": null, "waive": null, "release": offered("rmd_1:operator-release") },
            ]);
            detail["remedy_offer"] =
                remedy_offer(Value::Null, offered("rmd_1:approval"), offered("rmd_1:correction"), effect_offers);
            Json(detail).into_response()
        }
        (Method::POST, "/ops/req_done/remedy-proposals/preview") if body.contains(r#""rationale":"""#) => {
            refusal(StatusCode::BAD_REQUEST, "validation_failed", "A remedy rationale is required.")
        }
        (Method::POST, "/ops/req_done/remedy-proposals/preview") => Json(json!({
            "customerOutcome": "Refund 5.00 usd now", "sellerImpact": "No seller debit", "protectionReserveImpact": "Reserve 5.00",
            "returnLabelCostPayer": "none", "refundTrigger": "immediate", "reservationExpiresAt": "2026-05-09T09:00:00.000Z",
            "requiredApprovalCount": 1, "requiresElevatedApproval": false, "returnOverrideRequired": true,
            "policyVersion": "platform-operations.platform-remedies:compiled-v1",
        }))
        .into_response(),
        (
            Method::POST,
            "/ops/req_done/remedy-proposals"
            | "/ops/req_remedy/remedy-proposals/approve"
            | "/ops/req_remedy/remedies/rmd_1/effects/refund-execution/retry"
            | "/ops/req_remedy/remedies/rmd_1/effects/buyer-notification/override"
            | "/ops/req_remedy/remedies/rmd_1/effects"
            | "/ops/req_remedy/remedy-corrections",
        ) => written(StatusCode::OK, "req_remedy"),
        (Method::POST, "/ops/escalate-overdue") => {
            let receipt = percent_encoding::utf8_percent_encode(RECEIPT, percent_encoding::NON_ALPHANUMERIC).to_string();
            let headers = [("chase-sets-commit-position", "42".to_owned()), ("chase-sets-commit-receipt", receipt)];
            (headers, Json(json!({ "escalated": 2, "skipped": 1, "capped": true, "total": 120 }))).into_response()
        }
        (Method::POST, "/ops/req_1/resolve") if !body.contains(r#""summary":"Refund"#) => {
            refusal(StatusCode::BAD_REQUEST, "validation_failed", "A resolution summary is required.")
        }
        (
            Method::POST,
            "/ops/req_1/evidence" | "/ops/req_1/responses" | "/ops/req_1/escalate" | "/ops/req_1/resolve" | "/ops/req_1/cancel",
        ) => written(StatusCode::OK, "req_1"),
        (Method::GET, "/req_1/attachments/sea_abc123") => {
            ([("content-type", "image/jpeg"), ("cache-control", "private, max-age=300")], "jpeg").into_response()
        }
        _ => refusal(StatusCode::NOT_FOUND, "not_found", "Support request not found."),
    }
}

/// Customer Feedback's CSAT dashboard: a 7-day window with too few answers, a 30-day one with
/// figures, one trend bucket, one invitation and both pages; a `to` in the future is refused as
/// the API refuses it (400 `validation_failed`, `range-after-as-of`), and the expired state fails.
fn csat_dashboard(query: &str) -> Response {
    if query.contains("to=2099") {
        let body = json!({ "error": { "code": "validation_failed", "reason": "range-after-as-of", "message": "CSAT trendTo cannot be after asOf." } });
        return (StatusCode::BAD_REQUEST, Json(body)).into_response();
    }
    if query.contains("states=expired") {
        return refusal(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", "Internal server error.");
    }
    let slice = |csat: Value, availability: &str| {
        json!({
            "csat": csat, "csatAvailability": availability, "responseRate": 0.25, "responseRateAvailability": "available",
            "ratingDistribution": { "1": 0, "2": 1, "3": 0, "4": 2, "5": 4 }, "volume": { "submitted": 7, "presented": 28 },
        })
    };
    let mut bucket = slice(json!(0.5), "available");
    bucket["bucketStart"] = json!("2026-10-29T00:00:00.000Z");
    Json(json!({
        "analytics": {
            "asOf": "2026-10-30T12:00:00.000Z",
            "windows": { "trailing-7d": slice(Value::Null, "insufficient-sample"), "trailing-30d": slice(json!(0.857), "available") },
            "trend": { "items": [bucket] },
            "health": { "lastProjectedAt": "2026-10-30T11:59:00.000Z" },
        },
        "queue": {
            "items": [{
                "invitationId": "csi_1", "state": "submitted",
                "surveyVersion": { "surveyKind": "transactional-csat", "surveyVersion": "csat.v1", "questionVersion": "csat.q.v1" },
                "outcomeCode": "order.delivered", "rating": 4, "submittedAt": "2026-10-29T10:00:00.000Z",
            }],
            "nextCursor": "c2", "previousCursor": "c0", "limit": 50,
        },
        "filters": {},
    }))
    .into_response()
}

/// Customer Feedback's export: created (201, with its metadata) for a reason, else refused as the
/// API refuses it.
fn csat_export(query: &str) -> Response {
    if !query.split('&').any(|pair| pair.starts_with("reason=") && pair.len() > "reason=".len()) {
        return refusal(StatusCode::BAD_REQUEST, "export_reason_code_required", "");
    }
    let body = json!({
        "exportId": "cse_1", "rowCount": 1, "status": "completed",
        "artifactExpiresAt": "2099-01-01T00:00:00.000Z", "downloadHref": "/export/cse_1",
    });
    (StatusCode::CREATED, Json(body)).into_response()
}

/// An export's file, as the API answers it.
fn csat_export_file(id: &str) -> Response {
    if id != "cse_1" {
        return refusal(StatusCode::NOT_FOUND, "export_not_found_or_expired", "");
    }
    (
        [
            (header::CONTENT_TYPE, "text/csv; charset=utf-8"),
            (header::CONTENT_DISPOSITION, r#"attachment; filename="customer-feedback-export.csv""#),
            (header::CACHE_CONTROL, "no-store"),
        ],
        "invitation_id,state\n\"csi_1\",\"submitted\"\n",
    )
        .into_response()
}

/// Support's reference lookup: an order, a record whose link is not a path here, a failure, and
/// nothing else.
fn support_lookup(reference: &str) -> Response {
    let found = |href: &str| {
        Json(json!({ "result": {
            "contextName": "ordering", "entityType": "order", "displayReference": "ORD-A1B2C3D4",
            "status": "paid", "summary": "Order for 2 items, $41.50", "adminHref": href,
        } }))
        .into_response()
    };
    match reference {
        "ORD-A1B2C3D4" => found("/commerce/orders/ord_1"),
        "ORD-OFFSITE" => found("//elsewhere.example/orders"),
        "ORD-DOWN" => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
        _ => refusal(StatusCode::NOT_FOUND, "support_reference_not_found", "No record was found for that reference."),
    }
}

/// Platform Operations' risk alerts: a candidate with evidence and a threshold, and an
/// acknowledged one that is not a candidate, whose payout review is refused. The person signed in
/// acknowledged it. Other actions answer their receipt.
fn risk_alerts(method: &Method, rest: &str, body: &str) -> Response {
    let alert = |id: &str, status: &str, candidate: bool| {
        let acted = |value: &str| if candidate { Value::Null } else { json!(value) };
        json!({
            "alert_id": id, "account_id": "acc_seller", "alert_kind": "chargeback-velocity", "status": status,
            "severity": "high", "manual_payout_review_candidate": candidate,
            "evidence": { "chargebackCount": 3, "windowDays": "30" }, "threshold": { "minChargebacks": 3 },
            "first_triggered_at": "2026-10-28T12:00:00.000Z", "last_triggered_at": "2026-10-29T12:00:00.000Z",
            "last_action": acted("acknowledge"), "last_action_at": acted("2026-10-29 13:00:00.5+00"),
            "last_action_note": acted("Known seller."), "last_action_by_user_id": acted("usr_1"),
            "updated_at": "2026-10-29T12:00:00.000Z",
        })
    };
    match (method.clone(), rest) {
        (Method::GET, "") => Json(json!({
            "items": [alert("ral_1", "needs-review", true), alert("ral_2", "acknowledged", false)],
            "total": 2, "count": 2,
        }))
        .into_response(),
        (Method::GET, "/metrics") => Json(json!({
            "total_count": 2, "needs_review_count": 1, "manual_payout_review_candidate_count": 1,
        }))
        .into_response(),
        (Method::GET, "/ral_1") => Json(alert("ral_1", "needs-review", true)).into_response(),
        (Method::GET, "/ral_2") => Json(alert("ral_2", "acknowledged", false)).into_response(),
        (Method::POST, "/ral_2/actions") if body.contains("request-manual-payout-review") => refusal(
            StatusCode::BAD_REQUEST,
            "validation_failed",
            "This alert doesn't qualify for a manual payout review. Acknowledge it instead.",
        ),
        (Method::POST, "/ral_1/actions") if body.contains("No answer") => {
            refusal(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", "Internal server error.")
        }
        (Method::POST, "/ral_2/actions") if body.contains("Overtaken") => outdated(),
        (Method::POST, "/ral_1/actions" | "/ral_2/actions") => written(StatusCode::OK, "raa_1"),
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

/// The pilot, in front of a stand-in API on a loopback port.
struct Pilot {
    router: corten::Router,
    calls: Calls,
}

impl Pilot {
    async fn new() -> Self {
        let (config, calls) = Self::fixture().await;
        Pilot { router: app(config).router(), calls }
    }

    async fn fixture() -> (Config, Calls) {
        let calls = Calls::default();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let stand_in = Router::new().fallback(platform).with_state(calls.clone());
        tokio::spawn(async move { axum::serve(listener, stand_in).await.unwrap() });
        (Config { platform: Platform::new(&origin), proto: "http" }, calls)
    }

    async fn send(&self, req: Request<Body>) -> (StatusCode, HeaderMap, String) {
        let res = self.router.clone().oneshot(req).await.unwrap();
        let (status, headers) = (res.status(), res.headers().clone());
        let body = res.into_body().collect().await.unwrap().to_bytes();
        (status, headers, String::from_utf8(body.to_vec()).unwrap())
    }

    /// The calls to the policies API (the session lookups left out).
    fn policy_calls(&self) -> Vec<Call> {
        self.calls.lock().unwrap().iter().filter(|c| c.path.starts_with(POLICIES)).cloned().collect()
    }
}

const WORKBENCH_SMOKE: &str = "../scripts/smoke-operator-workbench.mjs";

async fn exercise_browser(script: &'static str, scenario: &'static str) -> Calls {
    let (config, calls) = Pilot::fixture().await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(corten::serve_on(vec![listener], app(config)));
    let status =
        tokio::task::spawn_blocking(move || std::process::Command::new("node").args([script, &origin, scenario]).status())
            .await
            .unwrap()
            .unwrap();
    server.abort();
    assert!(status.success(), "{scenario}: {status}");
    calls
}

#[tokio::test]
#[ignore = "requires Playwright Chromium; run explicitly for account preference changes"]
async fn staff_appearance_interactions() {
    let calls = exercise_browser(WORKBENCH_SMOKE, "appearance").await;
    let calls = calls.lock().unwrap();
    let writes: Vec<_> = calls.iter().filter(|call| call.method != Method::GET).collect();
    assert_eq!(writes.len(), 2, "one preference save per browser mode");
    for call in writes {
        assert_eq!(call.method, Method::PUT);
        assert_eq!(call.path, "/api/identity/preferences");
        assert_eq!(serde_json::from_str::<Value>(&call.body).unwrap(), json!({ "colorMode": "system" }));
    }
}

#[tokio::test]
#[ignore = "requires Playwright Chromium; run explicitly for operator workflow changes"]
async fn operator_workbench() {
    only_reads(&exercise_browser(WORKBENCH_SMOKE, "review").await, &[]);
}

/// Every admin page the review above does not open, drawn from fixtures: nothing scrolls sideways,
/// a phone's controls can be tapped, and no control cuts its words.
#[tokio::test]
#[ignore = "requires Playwright Chromium; run explicitly for admin page changes"]
async fn operator_pages() {
    // Three pages are drawn from the answer to a POST: Auth reads the accounts to choose from that
    // way, opening a magic link tries it (the fixture's is used, so nobody is signed in), and
    // Catalog reads what a bulk change would do.
    let opened = [
        ("/api/auth/account-selection/resolve", json!({ "selectionToken": "sel_1" })),
        ("/api/auth/magic-link/consume", json!({ "token": "used" })),
        (
            "/api/catalog/dimensions/bulk-lifecycle/preview",
            json!({ "action": "deprecate", "selection": { "mode": "ids", "ids": ["dim_seed"] } }),
        ),
        // The refused publish: this item has no display template, so Catalog changes nothing.
        ("/api/catalog/items/cat_named_untemplated/publish", json!({})),
    ];
    only_reads(&exercise_browser("../scripts/smoke-operator-pages.mjs", "pages").await, &opened);
}

/// Pictures whose files do not load, on the pages that draw one.
#[tokio::test]
#[ignore = "requires Playwright Chromium; run explicitly for changes to pictures"]
async fn lost_pictures() {
    only_reads(&exercise_browser("../scripts/smoke-lost-pictures.mjs", "admin").await, &[]);
}

/// A refused intake form in a browser, with and without its script: what was typed stays, and the
/// page starts at the refusal.
#[tokio::test]
#[ignore = "requires Playwright Chromium; run explicitly for return intake changes"]
async fn return_intake_refusals() {
    exercise_browser("../scripts/smoke-return-intake.mjs", "refusals").await;
}

/// Every call is a read, or one of `opened`: the path and exact body of a POST that draws a page.
fn only_reads(calls: &Calls, opened: &[(&str, Value)]) {
    let draws = |call: &Call| {
        // Catalog reads a scope's durable status by sending the scope descriptor as a JSON body.
        call.path == "/api/catalog/source-observations/catalog-sync-scope/state"
            || opened.iter().any(|(path, body)| {
                call.path == *path && serde_json::from_str::<Value>(&call.body).is_ok_and(|sent| sent == *body)
            })
    };
    let calls = calls.lock().unwrap();
    let commands: Vec<_> = calls
        .iter()
        .filter(|call| call.method != Method::GET && !(call.method == Method::POST && draws(call)))
        .map(|call| format!("{} {} {}", call.method, call.path, call.body))
        .collect();
    assert!(commands.is_empty(), "review must not execute a command: {commands:#?}");
}

#[tokio::test]
async fn staff_can_change_their_own_theme_without_any_management_permission() {
    let pilot = Pilot::new().await;
    let key = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
    let input = format!(
        "appearance_attempt={key}&owner=usr_1&return_to=%2Fcommerce%2Fpostage-policies&color=dark&previous_color=light&motion=always&previous_motion=always"
    );
    let (status, headers, _) = pilot.send(post_as("appearance-admin", "/access/appearance", &input, false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert_eq!(headers[header::LOCATION], "/commerce/postage-policies");
    let calls = pilot.calls_to("/api/identity/preferences");
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].method, Method::PUT);
    assert_eq!(calls[0].headers["idempotency-key"], key);
    assert_eq!(serde_json::from_str::<Value>(&calls[0].body).unwrap(), json!({ "colorMode": "dark" }));
}

#[tokio::test]
async fn staff_appearance_overrides_the_browser_cookie_only_for_its_own_session() {
    let pilot = Pilot::new().await;
    for session in ["appearance-admin", "appearance-admin", "staff"] {
        let (status, _, html) =
            pilot.send(get("/commerce/postage-policies", Some(&format!("{session}; chase_sets_color_mode=dark")))).await;
        assert_eq!(status, StatusCode::OK);
        let root = html.split_once("<html ").unwrap().1.split('>').next().unwrap();
        if session == "staff" {
            assert!(root.contains(r#"data-theme="dark""#));
            assert!(!html.contains(r#"data-reduced-motion="true""#));
        } else {
            assert!(root.contains(r#"data-theme="light""#));
            assert!(html.contains(r#"data-reduced-motion="true""#));
        }
    }
    assert_eq!(pilot.calls_to("/api/identity/preferences").len(), 1);
}

#[tokio::test]
async fn guest_theme_is_resolved_on_the_first_paint_without_an_identity_lookup() {
    let pilot = Pilot::new().await;
    for (value, theme) in [("invalid", Some("dark")), ("light", Some("light")), ("dark", Some("dark")), ("system", None)] {
        // The error page for an unknown address draws the same choice.
        for (uri, expected) in [("/access/sign-in", StatusCode::OK), ("/no/such/page", StatusCode::NOT_FOUND)] {
            let mut req = get(uri, None);
            req.headers_mut().insert(header::COOKIE, format!("chase_sets_color_mode={value}").parse().unwrap());
            let (status, headers, html) = pilot.send(req).await;
            assert_eq!(status, expected, "{uri}");
            assert!(!headers.contains_key(header::SET_COOKIE));
            let root = html.split_once("<html ").unwrap().1.split('>').next().unwrap();
            if let Some(theme) = theme {
                assert!(root.contains(&format!(r#"data-theme="{theme}""#)), "{uri}: {root}");
            } else {
                assert!(!root.contains("data-theme=") && root.contains(r#"data-color-mode="system""#), "{uri}: {root}");
            }
        }
    }
    assert!(pilot.calls.lock().unwrap().iter().all(|c| c.path != "/api/auth/admin/session"));
}

fn get(uri: &str, session: Option<&str>) -> Request<Body> {
    let mut req = Request::get(uri).header(header::HOST, "localhost:7790");
    if let Some(session) = session {
        req = req.header(header::COOKIE, format!("chase_sets_session={session}"));
    }
    req.body(Body::empty()).unwrap()
}

/// A stacked table's cell as the kit draws it: its column's label (shown on a phone), then its value.
fn labelled_cell(label: &str, value: &str) -> String {
    format!(r#"<td><span class="table__label" aria-hidden="true">{label}</span>{value}</td>"#)
}

/// Whether a link to `href` in `html` is marked the current page, whatever attributes sit between.
fn marks_current(html: &str, href: &str) -> bool {
    let needle = format!(r#"href="{href}""#);
    html.match_indices(&needle).any(|(at, _)| {
        let start = html[..at].rfind('<').unwrap_or(0);
        let end = html[at..].find('>').map_or(html.len(), |n| at + n);
        html[start..end].contains(r#"aria-current="page""#)
    })
}

/// A form post as the runtime sends it (`corten: action`), or as a browser without JavaScript.
fn post(uri: &str, body: &str, script: bool) -> Request<Body> {
    post_as("staff", uri, body, script)
}

/// What a browser's navigation asks for: Corten's debug checks of a browser's plain post (a page
/// answered at a path with no `GET`) see these posts as a browser's.
const BROWSER_ACCEPT: &str = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";

/// A GET form's submit as staff: `body` is the form's fields, joined to `uri`'s query as a
/// browser joins them (a bulk preview), sent by the runtime (`corten: action`) or as a browser
/// without JavaScript.
fn form_get(uri: &str, body: &str, script: bool) -> Request<Body> {
    let join = if uri.contains('?') { '&' } else { '?' };
    let mut req = Request::get(format!("{uri}{join}{body}"))
        .header(header::HOST, "localhost:7790")
        .header(header::ACCEPT, BROWSER_ACCEPT)
        .header(header::COOKIE, "chase_sets_session=staff");
    if script {
        req = req.header("corten", "action");
    }
    req.body(Body::empty()).unwrap()
}

fn post_as(session: &str, uri: &str, body: &str, script: bool) -> Request<Body> {
    let mut req = Request::post(uri)
        .header(header::HOST, "localhost:7790")
        .header(header::ACCEPT, BROWSER_ACCEPT)
        .header(header::COOKIE, format!("chase_sets_session={session}"))
        .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded");
    if script {
        // As the runtime sends a form: a write's own page is drawn whole.
        req = req.header("corten", "action").header("prefer", "corten-draws=whole");
    }
    req.body(Body::from(body.to_owned())).unwrap()
}

/// A create form's body with `label` and every rule filled in.
fn create_body(label: &str, max_letter_units: &str) -> String {
    format!(
        "label={label}&effective_from=2026-01-01T00%3A00%3A00.000Z&effective_until=&policy_version=default-postage-policy-v2\
         &max_letter_units={max_letter_units}&max_letter_weight_ounces=3.5&max_letter_thickness_inches=0.25\
         &max_letter_declared_value_amount=50&letter_envelope_weight_ounces=0.4&parcel_packaging_weight_ounces=2\
         &parcel_required_shipping_options=priority"
    )
}

fn fresh_receipt() -> String {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis();
    let receipt = format!(r#"{{"observedAtMs":{now},"commitPosition":"42","sources":{RECEIPT}}}"#);
    percent_encoding::utf8_percent_encode(&receipt, percent_encoding::NON_ALPHANUMERIC).to_string()
}

#[tokio::test]
async fn a_signed_out_visitor_signs_in_through_the_pilot() {
    let pilot = Pilot::new().await;
    for session in [None, Some("expired")] {
        let (status, headers, _) = pilot.send(get("/commerce/postage-policies", session)).await;
        assert_eq!(status, StatusCode::SEE_OTHER, "{session:?}");
        assert_eq!(headers[header::LOCATION], "/access/sign-in?returnTo=%2Fcommerce%2Fpostage-policies", "{session:?}");
    }
    assert!(pilot.policy_calls().is_empty(), "nothing is read for a visitor who is not signed in");
}

/// A form a browser posts without a session, with `cookie` when it has one and its address, as a
/// connection gives one.
fn visitor_post(uri: &str, cookie: Option<&str>, body: &str) -> Request<Body> {
    let mut req = Request::post(uri)
        .header(header::HOST, "localhost:7790")
        .header(header::ACCEPT, BROWSER_ACCEPT)
        .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded");
    if let Some(cookie) = cookie {
        req = req.header(header::COOKIE, cookie);
    }
    let mut req = req.body(Body::from(body.to_owned())).unwrap();
    let peer: std::net::SocketAddr = "203.0.113.7:50000".parse().unwrap();
    req.extensions_mut().insert(corten::PeerAddr(peer));
    req
}

/// The cookies an answer sets.
fn set_cookies(headers: &HeaderMap) -> Vec<String> {
    headers.get_all(header::SET_COOKIE).iter().map(|v| v.to_str().unwrap().to_owned()).collect()
}

#[tokio::test]
async fn the_sign_in_asks_for_an_email_or_phone_then_offers_its_methods() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/access/sign-in?returnTo=%2Fcatalog", None)).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(
        html.contains(r#"href="/api/auth/admin/pilot/social/google/start?returnTo=%2Fcatalog" data-reload>"#),
        "Google Workspace through the pilot's relay, back to the page, never prefetched: {html}"
    );
    assert!(html.contains(r#"<form class="sign-in-page__form" method="get" action="/access/sign-in">"#), "{html}");
    assert!(html.contains(r#"name="noindex""#) || html.contains(r#"content="noindex""#), "not indexed: {html}");
    let email = "/access/sign-in?returnTo=%2Fcatalog&signInIdentifier=staff%40example.test&signInMethod=password";
    let (status, _, html) = pilot.send(get(email, None)).await;
    assert_eq!(status, StatusCode::OK);
    assert!(html.contains(r#"type="password""#) && html.contains(r#"value="password""#), "the password's form: {html}");
    assert!(html.contains("signInMethod=magic-link") && html.contains("signInMethod=passkey"), "a link per method: {html}");
    let phone = "/access/sign-in?signInIdentifier=%2B15550100&signInMethod=password";
    let (_, _, html) = pilot.send(get(phone, None)).await;
    assert!(html.contains(r#"value="phone-code-request""#) && !html.contains(r#"type="password""#), "a phone has a code: {html}");
    // admin-web serves the same page at the catalog's address.
    let (status, headers, _) = pilot.send(get("/catalog/sign-in?returnTo=%2Fcatalog", None)).await;
    assert_eq!(
        (status, &headers[header::LOCATION]),
        (StatusCode::SEE_OTHER, &header::HeaderValue::from_static("/access/sign-in?returnTo=%2Fcatalog"))
    );
    // A social sign-in's refusal, by its code.
    let (_, _, html) = pilot.send(get("/access/sign-in?socialLoginError=admin_user_required", None)).await;
    assert!(html.contains("This Workspace user is not set up in Chase Sets."), "{html}");
}

#[tokio::test]
async fn a_password_starts_the_session_and_goes_back_to_the_page() {
    let pilot = Pilot::new().await;
    let at = "/access/sign-in?returnTo=%2Fcommerce%2Fpostage-policies";
    let (status, headers, _) =
        pilot.send(visitor_post(at, None, "intent=password&email=staff%40example.test&password=right")).await;
    assert_eq!(
        (status, &headers[header::LOCATION]),
        (StatusCode::SEE_OTHER, &header::HeaderValue::from_static("/commerce/postage-policies"))
    );
    let cookies = set_cookies(&headers);
    assert!(cookies.iter().any(|c| c.starts_with("chase_sets_session=tok_staff;") && c.contains("HttpOnly")), "{cookies:?}");
    assert!(cookies.iter().any(|c| c.starts_with("chase_sets_account_selection=;")), "no selection left: {cookies:?}");
    // A page the pilot does not serve is admin-web's.
    let at = "/access/sign-in?returnTo=%2Fnowhere";
    let (status, headers, _) =
        pilot.send(visitor_post(at, None, "intent=password&email=staff%40example.test&password=right")).await;
    // A debug build answers a form's redirect that the page's `form-action` does not allow with a
    // 500 (todd-skelton/corten#527), so the browser follows this one.
    assert_eq!(
        (status, &headers[header::LOCATION]),
        (StatusCode::SEE_OTHER, &header::HeaderValue::from_static("http://localhost:7752/nowhere"))
    );
    // Another site is never where it goes.
    let at = "/access/sign-in?returnTo=%2F%2Fevil.example";
    let (_, headers, _) = pilot.send(visitor_post(at, None, "intent=password&email=staff%40example.test&password=right")).await;
    assert!(!headers[header::LOCATION].to_str().unwrap().contains("evil"), "{headers:?}");
    let addresses: Vec<String> = pilot
        .calls
        .lock()
        .unwrap()
        .iter()
        .filter(|c| c.path == "/api/auth/password-sign-in")
        .map(|c| c.headers["x-forwarded-for"].to_str().unwrap().to_owned())
        .collect();
    assert_eq!(addresses, ["203.0.113.7"; 3], "the browser's address, for the API's limit");

    let (status, headers, html) =
        pilot.send(visitor_post(at, None, "intent=password&email=staff%40example.test&password=wrong")).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(html.contains(r#"role="alert""#) && html.contains(r#"type="password""#), "the form again with why: {html}");
    assert!(set_cookies(&headers).is_empty(), "no session");
    let (status, _, _) = pilot.send(visitor_post(at, None, "intent=password&email=limited%40example.test&password=x")).await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
}

#[tokio::test]
async fn workspace_hint_uses_the_mounted_get_page_in_both_the_browser_and_local_relay() {
    let pilot = Pilot::new().await;
    const START: &str = "/api/auth/admin/pilot/social/google/start";
    for (hint, expected) in [
        (
            "/catalog/integrations/evidence/obs1?stage=review&scope=a%2Fb",
            "/catalog/integrations/evidence/obs1?stage=review&scope=a%2Fb",
        ),
        ("/catalog/integrations/import-preview?scope=one&scope=two", "/catalog/integrations/import-preview?scope=one&scope=two"),
        ("/catalog/integrations/observation-evidence/obs1", "/"),
        ("/catalog/integrations/catalog-sync", "/"),
        ("/access/sign-in", "/"),
        ("/access/account-select", "/"),
        ("/api/auth/social/google/callback", "/"),
        ("/offline", "/"),
        ("/growth/waitlist/export", "/"),
        ("/health/ready", "/"),
        ("/favicon.ico", "/"),
        ("https://outside.test", "/"),
        ("//outside.test", "/"),
        ("/catalog/fields/a\\b", "/"),
        ("/catalog/fields/a\nb", "/"),
        ("/catalog/fields/a%2Fb", "/"),
        ("/catalog#fragment", "/"),
        ("/catalog/fields/%ZZ", "/"),
    ] {
        let encoded = crate::api::segment(hint);
        let (_, _, html) = pilot.send(get(&format!("/access/sign-in?returnTo={encoded}"), None)).await;
        let href = html.split_once(&format!("href=\"{START}?returnTo=")).unwrap().1.split('"').next().unwrap();
        assert_eq!(percent_encoding::percent_decode_str(href).decode_utf8().unwrap(), expected, "{hint}");
        let (status, _, _) = pilot.send(get(&format!("{START}?returnTo={encoded}&journey=link"), None)).await;
        assert_eq!(status, StatusCode::FOUND);
        assert_eq!(pilot.calls_to(START).pop().unwrap().path, format!("{START}?returnTo={href}"));
    }
    let (_, headers, _) = pilot.send(get("/support/customer-feedback/attention?caseId=x", None)).await;
    let sign_in = headers[header::LOCATION].to_str().unwrap();
    assert_eq!(
        sign_in,
        "/access/sign-in?returnTo=%2Fsupport%2Fcustomer-feedback&workspaceReturnTo=%2Fsupport%2Fcustomer-feedback%2Fattention%3FcaseId%3Dx"
    );
    let (_, _, html) = pilot.send(get(sign_in, None)).await;
    assert!(html.contains(r#"name="returnTo" value="/support/customer-feedback""#));
    assert!(html.contains(&format!(r#"href="{START}?returnTo=%2Fsupport%2Fcustomer-feedback%2Fattention%3FcaseId%3Dx""#)));
}

#[tokio::test]
async fn a_guarded_post_returns_password_and_workspace_to_the_list_not_the_action() {
    let pilot = Pilot::new().await;
    let (status, headers, _) =
        pilot.send(visitor_post("/catalog/integrations/catalog-sync?providerKey=tcgplayer", None, "")).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let sign_in = headers[header::LOCATION].to_str().unwrap();
    assert_eq!(sign_in, "/access/sign-in?returnTo=%2Fcatalog%2Fintegrations");
    let (_, _, html) = pilot.send(get(sign_in, None)).await;
    assert!(html.contains(r#"href="/api/auth/admin/pilot/social/google/start?returnTo=%2Fcatalog%2Fintegrations""#));
    let (status, headers, _) =
        pilot.send(visitor_post(sign_in, None, "intent=password&email=staff%40example.test&password=right")).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert_eq!(headers[header::LOCATION], "/catalog/integrations");
    assert!(set_cookies(&headers).iter().any(|c| c.starts_with("chase_sets_session=tok_staff;")));
}

#[tokio::test]
async fn ordinary_google_callback_without_workspace_proof_keeps_the_web_fallback_and_cookies() {
    let pilot = Pilot::new().await;
    for code in ["ordinary", "zero", "true"] {
        let mut request = get(&format!("/api/auth/social/google/callback?code={code}"), None);
        request.headers_mut().insert(WORKSPACE_MARKER, "1".parse().unwrap());
        let (status, headers, _) = pilot.send(request).await;
        assert_eq!(status, StatusCode::FOUND);
        assert_eq!(headers[header::LOCATION].to_str().unwrap(), format!("http://localhost:7752{WEB_ONLY_PAGE}"));
        assert_eq!(set_cookies(&headers), ["chase_sets_session=ordinary; Path=/", "chase_sets_account_selection=; Max-Age=0"]);
        assert!(!headers.contains_key(WORKSPACE_MARKER));
    }
    let calls = pilot.calls_to("/api/auth/social/google/callback");
    assert_eq!(calls.len(), 3, "one upstream request per callback");
    assert!(calls.iter().all(|c| !c.headers.contains_key(WORKSPACE_MARKER)));
}

#[tokio::test]
async fn google_workspace_goes_through_auth_and_comes_back_to_the_pages_origin() {
    let pilot = Pilot::new().await;
    const START: &str = "/api/auth/admin/pilot/social/google/start";
    let (_, redirect, _) = pilot.send(get(BOUND_PAGE, None)).await;
    let sign_in = redirect[header::LOCATION].to_str().unwrap();
    let (status, _, html) = pilot.send(get(sign_in, None)).await;
    assert_eq!(status, StatusCode::OK);
    let start = html.split_once(&format!("href=\"{START}?")).unwrap().1.split('"').next().unwrap();
    assert_eq!(start, format!("returnTo={}", crate::api::segment(BOUND_PAGE)));
    let href = format!("{START}?{start}");
    let (status, headers, _) = pilot.send(get(&format!("{href}&journey=link&extra=discard"), None)).await;
    assert_eq!(status, StatusCode::FOUND, "not followed here: {headers:?}");
    let to = headers[header::LOCATION].to_str().unwrap();
    assert!(to.ends_with("back=http://localhost:7790/api/auth/social/google/callback"), "back to the page's origin: {to}");
    let sent = pilot.calls_to("/api/auth/admin/pilot/social/").pop().unwrap();
    assert_eq!(sent.method, Method::GET);
    assert_eq!(sent.path, href);
    assert_eq!(sent.headers[header::HOST.as_str()], "localhost:7790");
    let (status, _, _) = pilot.send(get("/api/auth/admin/pilot/social/google/start?journey=admin", None)).await;
    assert_eq!(status, StatusCode::FOUND);
    assert_eq!(
        pilot.calls_to("/api/auth/admin/pilot/social/").pop().unwrap().path,
        "/api/auth/admin/pilot/social/google/start?returnTo=%2F"
    );

    let (status, headers, _) = pilot.send(get("/api/auth/social/google/callback?state=st_1&code=good", None)).await;
    let callback = pilot.calls_to("/api/auth/social/").pop().unwrap();
    assert_eq!(callback.method, Method::GET);
    assert_eq!(callback.path, "/api/auth/social/google/callback?state=st_1&code=good");
    assert_eq!((status, headers[header::LOCATION].to_str().unwrap()), (StatusCode::FOUND, BOUND_PAGE));
    assert!(set_cookies(&headers).iter().any(|c| c.starts_with("chase_sets_session=tok_workspace;")), "{headers:?}");
    assert!(headers[header::CACHE_CONTROL].to_str().unwrap().contains("no-store"), "a session's answer: {headers:?}");

    let (_, invalid, _) = pilot.send(get("/api/auth/social/google/callback?code=invalid", None)).await;
    assert!(!headers.contains_key(WORKSPACE_MARKER));
    assert_eq!(invalid[header::LOCATION], "/");
    let (_, bound, _) = pilot.send(get("/api/auth/social/google/callback?code=bound-other", None)).await;
    assert_eq!(bound[header::LOCATION], WEB_ONLY_PAGE, "do not select another host after issuance");
    let (_, two, _) = pilot.send(get("/api/auth/social/google/callback?code=two", None)).await;
    assert_eq!(two[header::LOCATION], "/access/account-select");
    assert!(!two.contains_key(WORKSPACE_MARKER));
    let cookies = set_cookies(&two);
    let cookie = cookies[0].split(';').next().unwrap();
    let mut select = get("/access/account-select", None);
    select.headers_mut().insert(header::COOKIE, cookie.parse().unwrap());
    let (status, _, choices) = pilot.send(select).await;
    assert_eq!(status, StatusCode::OK);
    assert!(choices.contains("acc_ops") && choices.contains("acc_platform"));
    let (_, done, _) =
        pilot.send(visitor_post("/access/account-select?returnTo=%2Fcommerce", Some(cookie), "accountId=acc_platform")).await;
    assert_eq!(done[header::LOCATION], headers[header::LOCATION]);

    let (_, headers, _) = pilot.send(get("/api/auth/social/google/callback?state=st_1&code=outsider", None)).await;
    let back = headers[header::LOCATION].to_str().unwrap().to_owned();
    assert_eq!(back, "/access/sign-in?socialLoginError=admin_permission_required");
    assert!(!headers.contains_key(WORKSPACE_MARKER));
    assert!(set_cookies(&headers).is_empty());
    let (status, _, html) = pilot.send(get(&back, None)).await;
    assert_eq!(status, StatusCode::OK);
    assert!(html.contains("This Workspace user does not have access to this admin area."), "{html}");
}

#[tokio::test]
async fn a_cancelled_or_spent_workspace_sign_in_lands_on_the_pilots_sign_in_with_auths_error() {
    let pilot = Pilot::new().await;
    for callback in [
        "/api/auth/social/google/callback?state=st_1&error=access_denied",
        "/api/auth/social/google/callback?state=spent&code=good",
    ] {
        let (status, headers, _) = pilot.send(get(callback, None)).await;
        assert_eq!(status, StatusCode::FOUND, "{callback}: {headers:?}");
        let back = headers[header::LOCATION].to_str().unwrap().to_owned();
        assert_eq!(back, "/access/sign-in?socialLoginError=invalid_state", "the pilot's sign-in, not admin-web's: {callback}");
        assert!(set_cookies(&headers).is_empty(), "no session or selection: {headers:?}");
        let (status, headers, html) = pilot.send(get(&back, None)).await;
        assert_eq!(status, StatusCode::OK, "{html}");
        assert!(html.contains("Social login could not be completed. Try again or use another sign-in method."), "{html}");
        assert!(set_cookies(&headers).is_empty(), "{headers:?}");
    }
}

#[tokio::test]
async fn a_passkey_is_the_pilots_step_and_signs_in_with_its_credential() {
    let pilot = Pilot::new().await;
    let at = "/access/sign-in?returnTo=%2Fcatalog&signInIdentifier=staff%40example.test&signInMethod=passkey";
    let (status, _, html) = pilot.send(get(at, None)).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains(r#"value="passkey-sign-in""#) && html.contains(r#"name="webauthnResponse""#), "{html}");
    assert!(!html.contains("http://localhost:7752/access/sign-in"), "no longer admin-web's: {html}");

    let (status, headers, json) =
        pilot.send(visitor_post("/access/sign-in/passkey", None, "purpose=passkey-sign-in&email=staff%40example.test")).await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert!(headers[header::CACHE_CONTROL].to_str().unwrap().contains("no-store"), "{headers:?}");
    assert_eq!(serde_json::from_str::<Value>(&json).unwrap(), json!({ "challengeId": "cmd_1", "challenge": "Y2hhbGxlbmdl" }));
    let challenge = pilot.calls.lock().unwrap().iter().find(|c| c.path == "/api/auth/passkeys/challenge").cloned().unwrap();
    assert_eq!(challenge.headers["x-forwarded-host"], "localhost:7790", "the page's origin, which Auth checks");

    let credential = "challengeId=cmd_1&challenge=Y2hhbGxlbmdl&externalCredentialId=cred_1&webauthnResponse=signed";
    let body = format!("intent=passkey-sign-in&email=staff%40example.test&{credential}");
    let (status, headers, _) = pilot.send(visitor_post(at, None, &body)).await;
    assert_eq!((status, &headers[header::LOCATION]), (StatusCode::SEE_OTHER, &header::HeaderValue::from_static("/catalog")));
    assert!(set_cookies(&headers).iter().any(|c| c.starts_with("chase_sets_session=tok_passkey;")));

    // No credential: the step's script did not run. Nothing is sent.
    let (status, _, html) = pilot.send(visitor_post(at, None, "intent=passkey-sign-in&email=staff%40example.test")).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.contains("Passkey sign-in failed."), "{html}");
    let sent = pilot.calls.lock().unwrap().iter().filter(|c| c.path == "/api/auth/passkeys/sign-in").count();
    assert_eq!(sent, 1);

    // One Auth refuses says why, and the browser is told only of the one Auth doesn't have.
    for (credential, says) in [
        ("removed", "We don&#39;t know this passkey. It may have been removed."),
        ("theirs", "That passkey didn&#39;t work with this email."),
        ("late", "We couldn&#39;t confirm your passkey. Try again."),
    ] {
        let refused = body.replace("webauthnResponse=signed", &format!("webauthnResponse={credential}"));
        let (status, headers, html) = pilot.send(visitor_post(at, None, &refused)).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{credential}");
        assert!(set_cookies(&headers).is_empty(), "{credential}: {headers:?}");
        assert!(html.contains(says), "{credential}: {html}");
        assert_eq!(html.contains("cred_1"), credential == "removed", "{credential}: {html}");
    }
}

#[tokio::test]
async fn a_magic_link_or_a_phone_code_signs_in() {
    let pilot = Pilot::new().await;
    let at = "/access/sign-in?returnTo=%2Fcatalog";
    let (status, _, html) = pilot.send(visitor_post(at, None, "intent=magic-link-request&email=staff%40example.test")).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let sent: Value = serde_json::from_str(
        &pilot.calls.lock().unwrap().iter().find(|c| c.path == "/api/auth/magic-link/request").unwrap().body,
    )
    .unwrap();
    assert_eq!(sent["landingPath"], "/access/sign-in/magic", "the link comes back to the pilot");
    assert_eq!(sent["returnTo"], "/catalog");
    let (status, headers, _) =
        pilot.send(get("/access/sign-in/magic?token=good&returnTo=%2Fcommerce%2Fpostage-policies", None)).await;
    assert_eq!(
        (status, &headers[header::LOCATION]),
        (StatusCode::SEE_OTHER, &header::HeaderValue::from_static("/commerce/postage-policies"))
    );
    assert!(set_cookies(&headers).iter().any(|c| c.starts_with("chase_sets_session=tok_magic;")));
    let (status, _, html) = pilot.send(get("/access/sign-in/magic?token=used", None)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert!(html.contains(r#"href="/access/sign-in?returnTo=%2F""#), "sign in again: {html}");
    let (status, _, _) = pilot.send(get("/access/sign-in/magic", None)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (_, _, html) = pilot.send(visitor_post(at, None, "intent=phone-code-request&phone=%2B15550100")).await;
    assert!(html.contains(r#"value="phone-code-consume""#) && html.contains(r#"value="pc_1""#), "the code's form: {html}");
    let body = "intent=phone-code-consume&tokenId=pc_1&phone=%2B15550100&code=123456";
    let (status, headers, _) =
        pilot.send(visitor_post("/access/sign-in?returnTo=%2Fcommerce%2Fpostage-policies", None, body)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert!(set_cookies(&headers).iter().any(|c| c.starts_with("chase_sets_session=tok_phone;")));
}

#[tokio::test]
async fn a_user_of_two_accounts_chooses_one() {
    let pilot = Pilot::new().await;
    let at = "/access/sign-in?returnTo=%2Fcommerce%2Fpostage-policies";
    let (status, headers, _) =
        pilot.send(visitor_post(at, None, "intent=password&email=member%40example.test&password=right")).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert_eq!(headers[header::LOCATION], "/access/account-select?returnTo=%2Fcommerce%2Fpostage-policies");
    assert!(set_cookies(&headers).iter().any(|c| c.starts_with("chase_sets_account_selection=sel_1;")));
    let chosen = "/access/account-select?returnTo=%2Fcommerce%2Fpostage-policies";
    let mut req = get(chosen, None);
    req.headers_mut().insert(header::COOKIE, "chase_sets_account_selection=sel_1".parse().unwrap());
    let (status, _, html) = pilot.send(req).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("Chase Sets Platform") && html.contains("Chase Sets Operations"), "{html}");
    assert_eq!(html.matches(r#"name="accountId""#).count(), 2, "a form each: {html}");
    let (status, headers, _) =
        pilot.send(visitor_post(chosen, Some("chase_sets_account_selection=sel_1"), "accountId=acc_ops")).await;
    assert_eq!(
        (status, &headers[header::LOCATION]),
        (StatusCode::SEE_OTHER, &header::HeaderValue::from_static("/commerce/postage-policies"))
    );
    let cookies = set_cookies(&headers);
    assert!(cookies.iter().any(|c| c.starts_with("chase_sets_session=tok_ops;")), "{cookies:?}");
    // A refused choice is the page again; no choice to make is the sign-in.
    let (status, _, html) =
        pilot.send(visitor_post(chosen, Some("chase_sets_account_selection=sel_1"), "accountId=acc_platform")).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    let (status, headers, _) = pilot.send(get(chosen, None)).await;
    assert_eq!(
        (status, &headers[header::LOCATION]),
        (StatusCode::SEE_OTHER, &header::HeaderValue::from_static("/access/sign-in?returnTo=%2Fcommerce%2Fpostage-policies"))
    );
}

#[tokio::test]
async fn workspace_selection_uses_only_auths_bound_destination() {
    let pilot = Pilot::new().await;
    let at = "/access/account-select?returnTo=%2Faccess";
    let cookie = Some("chase_sets_account_selection=sel_workspace");
    for (form, expected) in [
        ("accountId=acc_ops", "/catalog"),
        ("accountId=acc_root", "/"),
        ("accountId=acc_unknown", "/not-an-admin-route?caseId=x&order=2"),
        ("accountId=acc_fragment", "/"),
        ("accountId=acc_unsafe", "/"),
    ] {
        let (status, headers, _) = pilot.send(visitor_post(at, cookie, form)).await;
        assert_eq!(status, StatusCode::SEE_OTHER);
        assert_eq!(headers[header::LOCATION], expected);
        assert!(set_cookies(&headers).iter().any(|c| c.starts_with("chase_sets_session=tok_workspace;")));
    }
    let (status, headers, html) = pilot.send(visitor_post(at, cookie, "accountId=refused")).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(html.contains(r#"role="alert""#));
    assert!(set_cookies(&headers).is_empty());
}

/// A session token sent as `Authorization: Bearer`, as the deploy smoke signs in, is a session as
/// the cookie is (admin-web's `readAuthSessionToken`), and each API call forwards it; another
/// scheme is no one.
#[tokio::test]
async fn a_bearer_session_token_signs_in_as_the_session_cookie_does() {
    let pilot = Pilot::new().await;
    let request = |authorization: &str| {
        Request::get("/commerce/postage-policies")
            .header(header::HOST, "localhost:7790")
            .header(header::AUTHORIZATION, authorization)
            .body(Body::empty())
            .unwrap()
    };
    let (status, _, html) = pilot.send(request("Bearer staff")).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let shell = html.split_once("<main ").unwrap().0;
    assert!(
        shell.contains(r#"<span class="visually-hidden__visually-hidden">Account menu</span>"#) && shell.contains("Commerce"),
        "{shell}"
    );
    let calls = pilot.calls.lock().unwrap().clone();
    assert!(calls.iter().any(|c| c.path == "/api/auth/admin/session"), "{calls:?}");
    assert!(calls.iter().all(|c| c.headers.get(header::AUTHORIZATION).is_some_and(|v| v == "Bearer staff")), "{calls:?}");

    for refused in ["Basic c3RhZmY6eA==", "Bearer nobody", "Bearer ordinary-social", "Bearer no-actor"] {
        let (status, headers, _) = pilot.send(request(refused)).await;
        assert_eq!(
            (status, &headers[header::LOCATION]),
            (StatusCode::SEE_OTHER, &header::HeaderValue::from_static("/access/sign-in?returnTo=%2Fcommerce%2Fpostage-policies")),
            "{refused}"
        );
    }
    assert!(pilot.calls_to("/api/auth/session").is_empty(), "no generic fallback");
}

#[tokio::test]
async fn the_account_menu_signs_out_and_the_cookies_go() {
    let pilot = Pilot::new().await;
    let (_, _, html) = pilot.send(get("/commerce/postage-policies", Some("staff"))).await;
    assert!(html.split('>').nth(1).unwrap().contains(r#"data-color-mode="system""#));
    let shell = html.split_once("<main ").unwrap().0;
    assert!(
        shell.contains(r#"<span class="visually-hidden__visually-hidden">Account menu</span>"#)
            && shell.contains(r#"action="/access/sign-out""#),
        "{shell}"
    );
    assert!(shell.contains("Switch account") && shell.contains("Sessions"), "{shell}");
    let (status, headers, _) = pilot.send(post_as("staff", "/access/sign-out", "", false)).await;
    assert_eq!(
        (status, &headers[header::LOCATION]),
        (StatusCode::SEE_OTHER, &header::HeaderValue::from_static("/access/sign-in"))
    );
    let cookies = set_cookies(&headers);
    for name in ["chase_sets_session", "chase_sets_account_selection", "chase_sets_guest_checkout"] {
        assert!(cookies.iter().any(|c| c.starts_with(&format!("{name}=;")) && c.contains("Max-Age=0")), "{name}: {cookies:?}");
    }
    assert_eq!(pilot.calls.lock().unwrap().iter().filter(|c| c.path == "/api/auth/sign-out").count(), 1);
}

#[tokio::test]
async fn staff_without_the_permission_are_refused_and_an_unreachable_session_is_not_signed_out() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/commerce/postage-policies", Some("reader"))).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(html.contains("Your role cannot open this page.") && html.contains("<header"), "drawn with the reader's nav: {html}");
    // Corten's `Refused::unavailable`: a 503, not a sign-in, in its own words (not a screen's
    // "Your change is saved") and with no nav, since no one could be read.
    let (status, _, html) = pilot.send(get("/commerce/postage-policies", Some("down"))).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "a failed lookup must not send the user to sign in again");
    assert!(html.contains("We could not check who you are.") && !html.contains("<header"), "{html}");
    assert!(pilot.policy_calls().is_empty());
}

#[tokio::test]
async fn an_unknown_address_is_drawn_for_who_is_asking() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/commerce/nowhere", Some("staff"))).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(
        html.contains("<h1>Admin page not found</h1>") && html.contains("<header"),
        "admin-web's heading, with the staff nav: {html}"
    );
    assert!(html.contains("There is nothing at this address.") && html.contains(">Go to admin home</a>"), "{html}");
    assert!(!html.contains(">Try again</a>"), "the same address would answer the same: {html}");
    let (status, _, html) = pilot.send(get("/commerce/nowhere", None)).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "an unknown address is not a sign-in");
    assert!(!html.contains("<header"), "no one, no nav: {html}");
}

/// admin-web's skip link: every page in the layout, the error page and one for someone signed out
/// included, starts with a link to the main content, before the navigation, and its `<main>` is
/// that target and takes the focus the link moves to it.
#[tokio::test]
async fn every_page_starts_with_a_skip_link_to_its_main_content() {
    let pilot = Pilot::new().await;
    for (path, who, status) in [
        ("/commerce/postage-policies", Some("staff"), StatusCode::OK),
        ("/commerce/nowhere", Some("staff"), StatusCode::NOT_FOUND),
        ("/commerce/nowhere", None, StatusCode::NOT_FOUND),
    ] {
        let (got, _, html) = pilot.send(get(path, who)).await;
        assert_eq!(got, status, "{path}: {html}");
        let body = &html[html.find("<body").expect("a body")..];
        let skip = body.find(r##"href="#main-content">Skip to main content</a>"##).unwrap_or_else(|| panic!("{path}: {html}"));
        if let Some(nav) = body.find("<header") {
            assert!(skip < nav, "{path}: the skip link comes before the navigation: {html}");
        }
        let main = &body[body.find("<main").expect("a main")..];
        let main = &main[..main.find('>').unwrap()];
        assert!(main.contains(r#"id="main-content""#) && main.contains(r#"tabindex="-1""#), "{path}: {main}");
    }
}

#[tokio::test]
async fn the_list_renders_for_staff_and_data_clients_get_the_screen() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/commerce/postage-policies", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK);
    assert!(html.contains(r#"<h1 class="page-title__page-title">Postage Policies</h1>"#), "{html}");
    assert!(html.contains("Default postage policy"), "{html}");
    assert!(marks_current(&html, "/commerce/postage-policies"), "{html}");

    let mut req = get("/commerce/postage-policies?policy=opp_seed", Some("staff"));
    req.headers_mut().insert(header::ACCEPT, "application/json".parse().unwrap());
    let (status, _, body) = pilot.send(req).await;
    assert_eq!(status, StatusCode::OK);
    let screen: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(screen["data"]["policies"]["items"][0]["policy_id"], "opp_seed", "{body}");
    assert_eq!(screen["data"]["selected"]["policy_id"], "opp_seed", "{body}");

    let calls = pilot.policy_calls();
    assert!(calls.iter().all(|c| c.headers["chase-sets-read-target-context"] == "ordering"), "{calls:?}");
    assert!(calls.iter().all(|c| c.headers["x-forwarded-host"] == "localhost:7790"), "{calls:?}");
    assert!(calls.iter().all(|c| c.headers[header::COOKIE] == "chase_sets_session=staff"), "{calls:?}");
    assert!(calls.iter().all(|c| !c.headers.contains_key("chase-sets-read-after-write")), "no write, no receipt: {calls:?}");
}

#[tokio::test]
async fn the_apis_refusal_is_the_forms_message() {
    let pilot = Pilot::new().await;
    let (status, headers, html) = pilot.send(post("/commerce/postage-policies", &create_body("Refused", "8"), true)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(headers.contains_key("corten-patch"), "a patch of the form: {headers:?}");
    assert!(html.starts_with(r#"<form class="policy-fields__form" id="create-form""#), "{html}");
    assert!(html.contains(r#"<p class="form-error" role="alert">Effective until must be after effective from.</p>"#), "{html}");
    assert!(html.contains(r#"value="Refused""#), "what was typed stays: {html}");

    // Without JavaScript the same refusal is the whole page, with the form in it.
    let (status, _, html) = pilot.send(post("/commerce/postage-policies", &create_body("Refused", "8"), false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.starts_with("<!DOCTYPE html>") && html.contains("Effective until must be after effective from."), "{html}");
}

#[tokio::test]
async fn the_pilots_own_check_names_the_field_and_calls_nothing() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(post("/commerce/postage-policies", &create_body("Draft", ""), true)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.contains(r#"id="create-form-max_letter_units-error""#) && html.contains(r#"aria-invalid="true""#), "{html}");
    assert!(
        html.contains(r#"</label><p class="field-error" id="create-form-max_letter_units-error">"#),
        "the error is not in the label: {html}"
    );
    assert!(!pilot.policy_calls().iter().any(|c| c.method == Method::POST), "nothing is sent to the API");
}

#[tokio::test]
async fn an_accepted_write_redirects_to_the_policy_with_its_receipt() {
    let pilot = Pilot::new().await;
    let (status, headers, _) = pilot.send(post("/commerce/postage-policies", &create_body("Draft", "8"), true)).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let to = headers["corten-location"].to_str().unwrap().to_owned();
    assert!(to.starts_with("/commerce/postage-policies?policy=opp_new&afterWrite="), "{to}");
    let sent = pilot.policy_calls().into_iter().find(|c| c.method == Method::POST).unwrap();
    let body: Value = serde_json::from_str(&sent.body).unwrap();
    assert_eq!((body["label"].as_str(), body["maxLetterUnits"].as_f64()), (Some("Draft"), Some(8.0)), "{body}");

    let (status, headers, _) = pilot.send(post("/commerce/postage-policies", &create_body("Draft", "8"), false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert_eq!(headers[header::LOCATION].to_str().unwrap().split("&afterWrite=").next(), to.split("&afterWrite=").next());
}

/// The mark of a page that asks for itself again in 2 s (Corten's `ReadAgain`).
const READS_AGAIN: &str = r#"data-corten-read-again="2""#;

/// A page drawn without the write before it: it says so and links to itself. It never reads itself
/// again, which would drop what is typed in its forms.
fn says_saved(html: &str) -> bool {
    html.contains("Your change is saved, but this page doesn&#39;t show it yet.")
        && html.contains(r#"href="" data-reload>Check again</a>"#)
        && !html.contains(READS_AGAIN)
}

#[tokio::test]
async fn the_read_after_a_write_sends_the_receipt_and_waits_for_it() {
    let pilot = Pilot::new().await;
    let receipt = fresh_receipt();
    let (status, _, _) =
        pilot.send(get(&format!("/commerce/postage-policies?policy=opp_new&afterWrite={receipt}"), Some("staff"))).await;
    assert_eq!(status, StatusCode::OK);
    let reads = pilot.policy_calls();
    assert_eq!(reads.len(), 2, "the list and the sheet: {reads:?}");
    for read in &reads {
        let sent = read.headers["chase-sets-read-after-write"].to_str().unwrap();
        let sent: Value = serde_json::from_str(&percent_encoding::percent_decode_str(sent).decode_utf8().unwrap()).unwrap();
        assert_eq!(sent["commitPosition"], "42", "{sent}");
        assert_eq!(sent["sources"], serde_json::from_str::<Value>(RECEIPT).unwrap(), "{sent}");
    }

    // The write's projection is not readable yet: the page says it is saved and reads itself again.
    let (status, _, html) =
        pilot.send(get(&format!("/commerce/postage-policies?policy=opp_pending&afterWrite={receipt}"), Some("staff"))).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert!(html.contains("Your change is saved") && html.contains(READS_AGAIN), "{html}");
    assert!(html.contains(">Check again</a>") && !html.contains("Something went wrong"), "{html}");
    // Without a write before it, the same answer is the API failing.
    let (status, _, html) = pilot.send(get("/commerce/postage-policies?policy=opp_pending", Some("staff"))).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert!(html.contains("Chase Sets did not respond.") && html.contains(">Try again</a>"), "{html}");
    assert!(!html.contains(READS_AGAIN), "a failure is not read again by itself: {html}");
}

#[tokio::test]
async fn a_stale_receipt_is_not_sent() {
    let pilot = Pilot::new().await;
    let old = format!(r#"{{"observedAtMs":1000,"commitPosition":"42","sources":{RECEIPT}}}"#);
    let old = percent_encoding::utf8_percent_encode(&old, percent_encoding::NON_ALPHANUMERIC).to_string();
    let (status, _, _) =
        pilot.send(get(&format!("/commerce/postage-policies?policy=opp_new&afterWrite={old}"), Some("staff"))).await;
    assert_eq!(status, StatusCode::OK);
    assert!(pilot.policy_calls().iter().all(|c| !c.headers.contains_key("chase-sets-read-after-write")));
}

#[tokio::test]
async fn activation_sends_the_reason_or_asks_for_one() {
    let pilot = Pilot::new().await;
    let (status, headers, _) =
        pilot.send(post("/commerce/postage-policies/opp_seed/activate", "label=Default&activation_reason=Reviewed", true)).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(headers["corten-location"].to_str().unwrap().starts_with("/commerce/postage-policies?policy=opp_seed&afterWrite="));
    let sent = pilot.policy_calls().into_iter().find(|c| c.method == Method::POST).unwrap();
    assert_eq!(sent.path, format!("{POLICIES}/opp_seed/activate"));
    assert_eq!(serde_json::from_str::<Value>(&sent.body).unwrap(), json!({ "activationReason": "Reviewed" }));

    let pilot = Pilot::new().await;
    let (status, _, html) =
        pilot.send(post("/commerce/postage-policies/opp_seed/activate", "label=Default&activation_reason=+", true)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.starts_with(r#"<form class="lifecycle__card" id="activate-form""#), "{html}");
    assert!(html.contains(r#"id="activate-form-activation_reason-error""#), "{html}");
    assert!(!pilot.policy_calls().iter().any(|c| c.method == Method::POST));
}

/// The form with `id` in `html`, from its tag to its end.
fn form_of<'a>(html: &'a str, id: &str) -> &'a str {
    let at = html.find(&format!(r#"id="{id}""#)).unwrap_or_else(|| panic!("no {id}: {html}"));
    let start = html[..at].rfind("<form").unwrap();
    &html[start..at + html[at..].find("</form>").unwrap()]
}

/// The checkboxes named `name` in `form`, each its value and whether it is checked.
fn boxes<'a>(form: &'a str, name: &str) -> Vec<(&'a str, bool)> {
    form.split(&format!(r#"<input type="checkbox" name="{name}" value=""#))
        .skip(1)
        .map(|rest| {
            let (value, tag) = rest.split_once('>').unwrap().0.split_once('"').unwrap();
            (value, tag.contains("checked"))
        })
        .collect()
}

/// The values `form` offers for `name`.
fn offered<'a>(form: &'a str, name: &str) -> Vec<&'a str> {
    boxes(form, name).into_iter().map(|(value, _)| value).collect()
}

/// The values `form` has checked for `name`.
fn checked<'a>(form: &'a str, name: &str) -> Vec<&'a str> {
    boxes(form, name).into_iter().filter_map(|(value, checked)| checked.then_some(value)).collect()
}

const PHYSICAL_PROPERTIES: [&str; 5] = ["rigid", "bendable", "metal", "jumbo", "irregular"];
const RULE_FLAGS: [&str; 3] =
    ["parcel_required_physical_flags", "letter_required_physical_flags", "signature_required_physical_flags"];
const FLAGS_NO_LONGER_OFFERED: &str = "This policy stores physical flags that are no longer offered";

#[tokio::test]
async fn a_policy_asks_before_it_activates_or_retires_in_an_alertdialog_as_admin_web_does() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/commerce/postage-policies?policy=opp_seed", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains(r#"role="alertdialog" aria-label="Activate "#), "{html}");
    assert!(html.contains(r#"role="alertdialog" aria-label="Retire "#), "{html}");
}

#[tokio::test]
async fn the_forms_offer_the_physical_properties_and_the_preview_starts_bendable() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/commerce/postage-policies?policy=opp_seed", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let (create, revise) = (form_of(&html, "create-form"), form_of(&html, "revise-form"));
    for name in RULE_FLAGS {
        assert_eq!(offered(create, name), PHYSICAL_PROPERTIES, "{name}: {create}");
        assert_eq!(offered(revise, name), PHYSICAL_PROPERTIES, "{name}: {revise}");
    }
    // The default policy: a letter needs bendable, and every other property makes a parcel.
    assert_eq!(checked(create, "letter_required_physical_flags"), ["bendable"]);
    assert_eq!(checked(create, "parcel_required_physical_flags"), ["rigid", "metal", "jumbo", "irregular"]);
    assert!(checked(create, "signature_required_physical_flags").is_empty(), "{create}");
    // The preview offers the same five and starts with one the API accepts.
    assert_eq!(offered(revise, "preview_physical_flags"), PHYSICAL_PROPERTIES, "{revise}");
    assert_eq!(checked(revise, "preview_physical_flags"), ["bendable"], "{revise}");
    for kind in ["raw-card", "slab", "sealed"] {
        assert!(!html.contains(&format!(r#"value="{kind}""#)), "no product kind is offered: {html}");
    }
    assert!(!html.contains(FLAGS_NO_LONGER_OFFERED), "a policy of properties has no warning: {html}");
}

#[tokio::test]
async fn a_stored_policy_with_product_kinds_is_warned_about_and_checks_nothing_in_their_place() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/commerce/postage-policies?policy=opp_kinds", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    // Each rule's stored values the form does not offer, by its section, in form order.
    let warning = "Stored values: Parcel Requirements: slab, sealed; Letter Eligibility: raw-card; Signature \
                   Requirements: slab. Nothing is checked in their place, and saving removes them.";
    let title = format!(r#" role="alert"><p class="policy-fields__warning-title">{FLAGS_NO_LONGER_OFFERED}</p>"#);
    assert!(html.contains(&title) && html.contains(warning), "{html}");
    let revise = form_of(&html, "revise-form");
    for name in RULE_FLAGS {
        assert_eq!(offered(revise, name), PHYSICAL_PROPERTIES, "{name}: {revise}");
    }
    assert_eq!(checked(revise, "parcel_required_physical_flags"), ["rigid"], "the stored property stays: {revise}");
    assert!(checked(revise, "letter_required_physical_flags").is_empty(), "{revise}");
    assert!(checked(revise, "signature_required_physical_flags").is_empty(), "{revise}");
    for kind in ["raw-card", "slab", "sealed"] {
        assert!(!html.contains(&format!(r#"value="{kind}""#)), "no checkbox for a kind: {html}");
    }
    // The warning is the stored policy's, outside the form: a refused revision's patch is the form
    // alone, so the page keeps it, and the page drawn again without JavaScript has it.
    assert!(!revise.contains(FLAGS_NO_LONGER_OFFERED), "{revise}");
    let revision = create_body("Stored", "");
    let (status, _, patch) = pilot.send(post("/commerce/postage-policies/opp_kinds/revise", &revision, true)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(patch.starts_with(r#"<form class="policy-fields__form" id="revise-form""#), "{patch}");
    assert!(!patch.contains(FLAGS_NO_LONGER_OFFERED), "{patch}");
    let (status, _, page) = pilot.send(post("/commerce/postage-policies/opp_kinds/revise", &revision, false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(page.starts_with("<!DOCTYPE html>") && page.contains(warning), "{page}");
    assert!(!pilot.policy_calls().iter().any(|c| c.method != Method::GET), "the pilot's own check sends nothing");
}

// The catalog area.

const CATALOG: &str = "/api/catalog";

fn dimension(id: &str, status: &str) -> Value {
    json!({
        "dimension_id": id, "key": "condition", "name": "Condition", "description": null,
        "value_kind": "ordered", "option_matching": "or-better", "status": status,
        "updated_at": "2026-01-01T00:00:00.000Z",
    })
}

fn option(id: &str, code: &str, status: &str, order: i64) -> Value {
    json!({
        "option_id": id, "code": code, "label": code.to_uppercase(),
        "label_i18n": { "defaultLocale": "en", "values": { "en": code.to_uppercase(), "fr": "fr" } },
        "display_order": order, "numeric_value": if order == 1 { json!(2.5) } else { Value::Null }, "status": status,
    })
}

fn catalog_field(id: &str) -> Value {
    json!({
        "field_id": id, "key": "language", "name": "Language", "description": "Printed language", "status": "draft",
        "value_type": "string", "filterable": true, "searchable": false, "sortable": true,
        "updated_at": "2026-01-01T00:00:00.000Z",
    })
}

/// A draft child category under `ctg_root` (the API's `CategoryListItem`: snake_case, its parent
/// a camelCase `CategoryRef`).
fn catalog_category(id: &str) -> Value {
    json!({
        "category_id": id, "key": "fire", "name": "Fire", "description": "", "status": "draft",
        "parent_category": { "categoryId": "ctg_root", "name": "Energy types" }, "display_order": 3,
        "updated_at": "2026-01-01T00:00:00.000Z",
    })
}

/// A draft component with a required field rule and a dimension rule that allows one option and
/// applies when another dimension is `holo` (the API's `ComponentDetail`).
fn catalog_component(id: &str) -> Value {
    json!({
        "component_id": id, "key": "card-face", "name": "Card face", "description": "", "status": "draft",
        "field_rules": [{ "fieldId": "fld_seed", "fieldName": "Language", "required": true }],
        "dimension_rules": [{
            "dimensionId": "dim_seed", "dimensionName": "Condition", "required": false,
            "allowedOptions": [{ "optionId": "chc_a", "code": "nm" }],
            "appliesWhen": [{ "dimensionId": "dim_b", "dimensionName": "Finish", "optionIds": ["chc_x"], "options": [{ "optionId": "chc_x", "code": "holo" }] }],
        }],
        "updated_at": "2026-01-01T00:00:00.000Z",
    })
}

/// A draft blueprint as its page reads it (`BlueprintDetail`): one component, a required field
/// rule, a dimension rule, and a canonical order.
fn catalog_blueprint(id: &str) -> Value {
    json!({
        "blueprint_id": id, "key": "single", "name": "Card single", "description": "", "status": "draft",
        "components": [{ "componentId": "cmp_seed", "name": "Card face" }],
        "field_rules": [{ "fieldId": "fld_seed", "fieldName": "Language", "required": true }],
        "dimension_rules": [{
            "dimensionId": "dim_seed", "dimensionName": "Condition", "required": true,
            "allowedOptions": [{ "optionId": "chc_a", "code": "nm" }],
            "appliesWhen": [{ "dimensionId": "dim_b", "dimensionName": "Finish", "optionIds": ["chc_x"], "options": [{ "optionId": "chc_x", "code": "holo" }] }],
        }],
        "canonical_dimension_order": [{ "dimensionId": "dim_seed", "dimensionName": "Condition" }],
        "updated_at": "2026-01-01T00:00:00.000Z",
    })
}

/// The blueprints list (`Blueprint`): the blueprint's own table, with every rule.
fn catalog_blueprints() -> Value {
    json!({
        "items": [{
            "blueprint_id": "bpr_seed", "key": "single", "name": "Card single", "status": "draft",
            "component_ids": ["cmp_seed"],
            "field_rules": [{ "fieldId": "fld_seed", "required": true }, { "fieldId": "fld_more", "required": false }],
            "dimension_rules": [{ "dimensionId": "dim_seed", "required": true, "allowedOptionIds": ["chc_a"],
                                  "appliesWhen": [{ "dimensionId": "dim_b", "optionIds": ["chc_x", "chc_y"] }] }],
            "canonical_dimension_order": ["dim_seed", "dim_b"],
        }],
        "total": 1,
    })
}

/// A draft display template for a blueprint (`DisplayTemplate`).
fn display_template(id: &str) -> Value {
    json!({
        "display_template_id": id, "key": "card-title", "name": "Card title", "description": "",
        "target_kind": "blueprint", "target_id": "bpr_seed", "priority": 10,
        "title_template": "{field.card-name}", "subtitle_template": null,
        "required_field_keys": ["card-name"], "status": "draft", "updated_at": "2026-01-01T00:00:00.000Z",
    })
}
/// A draft reference type with two attribute keys (`ReferenceType`).
fn reference_type(id: &str) -> Value {
    json!({
        "reference_type_id": id, "key": "set", "name": "Set", "description": null,
        "attribute_keys": ["release-date", "series"], "status": "draft", "updated_at": "2026-01-01T00:00:00.000Z",
    })
}
/// A draft reference record with one attribute and one relationship (`ReferenceRecord`).
fn reference_record(id: &str) -> Value {
    json!({
        "reference_record_id": id, "type_key": "product-line", "key": "pokemon", "name": "Pokemon TCG",
        "description": null, "attributes": { "short-name": "PTCG", "sets": 12 },
        "relationships": [{ "relationshipType": "published-by", "referenceId": "ref_tpci" }],
        "status": "draft", "updated_at": "2026-01-01T00:00:00.000Z",
    })
}
fn candidate(id: &str, status: &str, outcome: &str, reason: Option<&str>) -> Value {
    json!({ "id": id, "label": format!("Label {id}"), "status": status, "outcome": outcome, "reason": reason })
}

/// A bulk job (`CatalogAuthoringBulkJob`): running (1 of 2), or completed with its outcome.
fn job(id: &str, done: bool) -> Value {
    let (status, completed, result) = if done {
        let candidates = [
            candidate("dim_seed", "deprecated", "succeeded", None),
            candidate("dim_b", "draft", "skipped", Some("Only an active dimension can be deprecated.")),
        ];
        let result = json!({ "action": "deprecate", "ids": ["dim_seed", "dim_b"], "total": 2, "succeeded_count": 1,
                             "skipped_count": 1, "failed_count": 0, "candidates": candidates });
        ("completed", 2, result)
    } else {
        ("running", 1, Value::Null)
    };
    json!({
        "jobId": id, "kind": "catalog.authoring.dimensions.lifecycle", "action": "deprecate", "status": status,
        "progress": { "phase": status, "completed": completed, "total": 2, "currentName": "Label dim_seed", "status": "succeeded" },
        "result": result, "errorMessage": null, "createdAt": "2026-01-01T00:00:00.000Z", "startedAt": null,
        "completedAt": null, "updatedAt": "2026-01-01T00:00:00.000Z",
    })
}

/// The job's status stream: the running record, then the stream ends (the pilot connects again
/// from the last id), then the completed one.
fn job_events(headers: &HeaderMap) -> Response {
    let body = if headers.get("last-event-id").is_some_and(|id| id == "1") {
        format!("id: 2\nevent: job.completed\ndata: {}\n\n", job("job_1", true))
    } else {
        format!(": keepalive\n\nid: 1\nevent: job.progress\ndata: {}\n\n", job("job_1", false))
    };
    ([(header::CONTENT_TYPE, "text/event-stream")], body).into_response()
}

fn item(id: &str, status: &str) -> Value {
    json!({
        "catalog_item_id": id, "language_code": "ja", "title_i18n": {}, "title": format!("Title {id}"), "subtitle_i18n": null,
        "subtitle": null, "display_template_key": null, "display_identity_hash": null, "display_identity_resolved_at": null,
        "blueprint": { "blueprintId": "bpr_card", "name": "Card" }, "status": status, "source_providers": ["tcgplayer", "pokemon"],
        "tags": ["foil"], "updated_at": "2026-01-01T00:00:00.000Z",
    })
}

fn publish_candidate(id: &str, outcome: &str, retryable: bool) -> Value {
    json!({
        "catalog_item_id": id, "title": format!("Title {id}"), "subtitle": null, "status": "draft", "blueprint_id": "bpr_card",
        "blueprint_name": "Card", "source_providers": [], "outcome": outcome,
        "reason": if outcome == "published" { Value::Null } else { json!("Display identity is not resolved yet.") },
        "reason_code": null, "retryable": retryable, "display_identity_readiness": "degraded", "missing_tokens": [],
        "required_field_ids": [],
    })
}

/// A draft removal's item (`BulkRemoveDraftCandidate`): only a draft is ready.
fn removal_candidate(id: &str, status: &str, outcome: &str) -> Value {
    let reason = if matches!(outcome, "ready" | "succeeded") { Value::Null } else { json!("Only draft items can be removed.") };
    json!({ "catalog_item_id": id, "title": format!("Title {id}"), "status": status, "outcome": outcome, "reason": reason })
}

const ITEMS_REMOVE_DRAFTS: &str = "catalog.authoring.items.remove-drafts";

/// A catalog item bulk job, done: a publish (one published, one to retry), a draft removal (one
/// removed, one skipped) or an edit.
fn item_job(id: &str, kind: &str, action: &str) -> Value {
    let result = if kind == ITEMS_REMOVE_DRAFTS {
        json!({ "item_ids": ["cat_a", "cat_b"], "total": 2, "succeeded_count": 1, "skipped_count": 1, "failed_count": 0,
                "candidates": [removal_candidate("cat_a", "removed", "succeeded"), removal_candidate("cat_b", "active", "skipped")] })
    } else if kind.ends_with(".publish") {
        json!({ "item_ids": ["cat_a", "cat_b"], "total": 2, "published_count": 1, "failed_count": 1, "skipped_count": 0,
                "candidates": [publish_candidate("cat_a", "published", false), publish_candidate("cat_b", "failed", true)] })
    } else {
        json!({ "action": action, "item_ids": ["cat_a"], "total": 1, "succeeded_count": 1, "skipped_count": 0, "failed_count": 0,
                "candidates": [{ "catalog_item_id": "cat_a", "title": "Title cat_a", "status": "draft", "blueprint_id": null,
                                 "category_ids": [], "tags": ["featured", "foil"], "outcome": "succeeded", "reason": null }] })
    };
    json!({
        "jobId": id, "kind": kind, "action": action, "status": "completed",
        "progress": { "phase": "completed", "completed": 2, "total": 2, "currentName": null, "status": null },
        "result": result, "errorMessage": null, "createdAt": "2026-01-01T00:00:00.000Z", "startedAt": null,
        "completedAt": null, "updatedAt": "2026-01-01T00:00:00.000Z",
    })
}

/// The Catalog API's items routes: a page of a draft and an active item (75 in all); `cat_used`
/// cannot be removed.
fn items_api(method: Method, rest: &str, body: &str) -> Response {
    match (method, rest) {
        (Method::GET, "") => {
            Json(json!({ "items": [item("cat_a", "draft"), item("cat_b", "active")], "total": 75, "count": 2 })).into_response()
        }
        (Method::POST, "/bulk-publish/preview") if body.contains(r#""tag":"live""#) || body.contains(r#""tag":"mixed""#) => {
            let past = |id: &str, status: &str| {
                let mut item = publish_candidate(id, "blocked", false);
                item["status"] = json!(status);
                item["reason"] = json!("Only draft Catalog Items can be bulk published.");
                item
            };
            let mixed = body.contains(r#""tag":"mixed""#);
            let candidates = if mixed {
                let drafts = [publish_candidate("cat_a", "ready", false), publish_candidate("cat_b", "blocked", true)];
                drafts.into_iter().chain([past("cat_c", "active"), past("cat_d", "retired")]).collect()
            } else {
                vec![past("cat_c", "active"), past("cat_e", "active")]
            };
            let (total, ready) = (candidates.len(), usize::from(mixed));
            let ids: Vec<&Value> = candidates.iter().map(|c| &c["catalog_item_id"]).collect();
            Json(json!({ "mode": "filter", "item_ids": ids, "total": total, "ready_count": ready,
                         "blocked_count": total - ready, "candidates": candidates }))
            .into_response()
        }
        (Method::POST, "/bulk-publish/preview") => {
            let candidates = [publish_candidate("cat_a", "ready", false), publish_candidate("cat_b", "blocked", true)];
            Json(json!({ "mode": "ids", "item_ids": ["cat_a", "cat_b"], "total": 2, "ready_count": 1, "blocked_count": 1, "candidates": candidates }))
                .into_response()
        }
        (Method::POST, "/bulk-edit/preview") => {
            let sent: Value = serde_json::from_str(body).unwrap();
            let candidates =
                [json!({ "catalog_item_id": "cat_a", "title": "Title cat_a", "status": "draft", "blueprint_id": null,
                                      "category_ids": ["ctg_1"], "tags": ["foil"], "outcome": "ready", "reason": null })];
            Json(
                json!({ "mode": "ids", "action": sent["operation"]["action"], "item_ids": ["cat_a"], "total": 1, "ready_count": 1,
                         "blocked_count": 0, "candidates": candidates }),
            )
            .into_response()
        }
        (Method::POST, "/bulk-publish/confirm") => {
            (StatusCode::ACCEPTED, Json(item_job("job_publish", "catalog.authoring.items.publish", "publish"))).into_response()
        }
        (Method::POST, "/bulk-edit/confirm") => {
            (StatusCode::ACCEPTED, Json(item_job("job_edit", "catalog.authoring.items.edit", "mergeTags"))).into_response()
        }
        (Method::POST, "/bulk-remove-drafts/preview" | "/bulk-remove-drafts/confirm")
            if !body.contains(r#""ids":["#) || body.contains(r#""ids":[]"#) =>
        {
            refusal(StatusCode::BAD_REQUEST, "invalid_request", "Choose at least one Catalog Item to remove.")
        }
        (Method::POST, "/bulk-remove-drafts/preview") => {
            let candidates = [removal_candidate("cat_a", "draft", "ready"), removal_candidate("cat_b", "active", "blocked")];
            Json(json!({ "mode": "ids", "item_ids": ["cat_a", "cat_b"], "total": 2, "ready_count": 1, "blocked_count": 1,
                         "candidates": candidates }))
            .into_response()
        }
        (Method::POST, "/bulk-remove-drafts/confirm") => {
            (StatusCode::ACCEPTED, Json(item_job("job_remove", ITEMS_REMOVE_DRAFTS, "remove-drafts"))).into_response()
        }
        (Method::DELETE, "/cat_used") => refusal(StatusCode::CONFLICT, "invalid_transition", "Only draft items can be removed."),
        (Method::GET, "/cat_box" | "/cat_race") => Json(item(&rest[1..], "active")).into_response(),
        // One just created: a draft with its id as its title and no blueprint.
        (Method::GET, "/cat_new") => {
            let mut new = item("cat_new", "draft");
            new["title"] = json!("cat_new");
            new["blueprint"] = Value::Null;
            Json(new).into_response()
        }
        // Drafts whose name is not ready to publish, each for its own reason (the id's last word).
        (Method::GET, path) if path.starts_with("/cat_named_") => {
            let (status, missing) = match &path["/cat_named_".len()..] {
                "untemplated" => ("degraded", json!(["template"])),
                "short" => ("degraded", json!(["field.card-number", "set-name"])),
                "referring" => ("degraded", json!(["item.subtitle", "reference.expansion.attributes.code", "template"])),
                "ready" => ("current-resolved", json!([])),
                "outdated" => ("outdated", json!([])),
                _ => ("unavailable", json!([])),
            };
            let mut named = item(&path[1..], "draft");
            named["display_identity_publication"] = json!({ "status": status, "reason_code": null, "missing_tokens": missing,
                                                            "retryable": status != "current-resolved", "precondition": null });
            // What it needs first, whatever is said of its name.
            let needs = |code: &str, fields: Value| json!({ "code": code, "missing_fields": fields });
            match &path["/cat_named_".len()..] {
                "bare" => {
                    named["title"] = json!("cat_named_bare");
                    named["blueprint"] = Value::Null;
                    named["display_identity_publication"]["precondition"] = needs("blueprint-missing", json!([]));
                }
                "inactive" => named["display_identity_publication"]["precondition"] = needs("blueprint-inactive", json!([])),
                "filling" => {
                    named["blueprint"]["blueprintId"] = json!("bpr_fill");
                    named["field_values"] =
                        json!([{ "fieldId": "fld_seed_card_number", "fieldName": "Card Number", "value": "25" }]);
                    named["display_identity_publication"]["precondition"] = needs(
                        "fields-missing",
                        json!([{ "field_id": "fld_seed_card_name", "name": "Card Name" }, { "field_id": "fld_set", "name": "Set" }]),
                    );
                }
                _ => {}
            }
            Json(named).into_response()
        }
        (Method::POST, "/cat_named_ready/publish") => {
            refusal(StatusCode::CONFLICT, "invalid_transition", "Catalog Item blueprint must be active before publish.")
        }
        (Method::POST, "/cat_named_unfilled/publish") => {
            let error = json!({ "code": "publication-precondition", "reason_code": "publication-precondition",
                                "message": "Missing required field values: Language, Set.", "missingFieldIds": ["fld_seed", "fld_set"] });
            (StatusCode::CONFLICT, Json(json!({ "error": error }))).into_response()
        }
        (Method::POST, path) if path.starts_with("/cat_named_") && path.ends_with("/publish") => {
            refusal(StatusCode::CONFLICT, "display-identity-degraded", "Display identity is degraded. Missing: template.")
        }
        (Method::GET, "/cat_origin") => {
            let mut origin = item("cat_origin", "active");
            origin["external_product_references"] = json!([{ "providerKey": "tcgplayer", "externalKey": "p/1" }]);
            origin["external_catalog_item_references"] = json!([{ "providerKey": "admin-web", "externalKey": "k/1" }]);
            Json(origin).into_response()
        }
        // Every part filled in, more than one where a part counts them.
        (Method::GET, "/cat_full") => {
            let mut full = item("cat_full", "active");
            full["image_urls"] = json!(["https://cdn.example/front.jpg", "https://cdn.example/back.jpg"]);
            full["image_fallback"] =
                json!({ "url": "https://cdn.example/set.jpg", "alt": "Set logo", "usage": "loading-only", "variants": {} });
            full["external_product_references"] = json!([{ "providerKey": "tcgplayer", "externalKey": "p/1" }]);
            full["external_catalog_item_references"] =
                json!([{ "providerKey": "tcgplayer", "externalKey": "k/1" }, { "providerKey": "pokemon", "externalKey": "k/2" }]);
            Json(full).into_response()
        }
        (Method::DELETE, path) if path.starts_with("/cat_full/external-") => {
            refusal(StatusCode::CONFLICT, "invalid_transition", "An import still uses this reference.")
        }
        (Method::POST, "/cat_full/detach-promotion-target-references") => {
            refusal(StatusCode::BAD_REQUEST, "validation_failed", "Imports count this reference as the other item.")
        }
        (Method::POST, "/cat_origin/detach-promotion-target-references") => written(StatusCode::OK, "cat_origin"),
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

/// The Catalog API's Product Contents for `cat_box` and `cat_race`: one line, read at version 4.
/// A replace at that version is written; any other is the API's `concurrency_conflict`, and every
/// replace of `cat_race` is, as if another write landed between the read and this one.
fn contents_api(method: &Method, rest: &str, body: &str) -> Option<Response> {
    let rest = rest.strip_prefix("/product-contents")?;
    let list = |items: Value| Json(json!({ "items": items, "total": 0, "count": 0 })).into_response();
    let line = |container: &str| {
        json!({ "lineId": "pcl_1", "containerCatalogItemId": container, "containedCatalogItemId": "cat_a", "quantity": 1,
                "contentTypeId": "pct_1", "inclusionPolicyId": null, "provenance": { "source": "operator" },
                "resolutionStatus": "resolved" })
    };
    let conflict = || refusal(StatusCode::CONFLICT, "conflict", "Product Contents changed since the authoring snapshot.");
    Some(match (method, rest) {
        (&Method::GET, "/content-types") => list(
            json!([{ "content_type_id": "pct_1", "key": "booster", "display_name": { "en": "Booster" }, "status": "active" }]),
        ),
        (&Method::GET, "/inclusion-policies") => list(json!([])),
        (&Method::GET, "/contained/cat_box" | "/contained/cat_race") => list(json!([])),
        (&Method::GET, "/contained/cat_full") => list(json!([line("cat_case")])),
        // One line matched to an item, and one the provider named that nothing here matches yet.
        (&Method::GET, "/containers/cat_full/authoring") => {
            let mut unmatched = line("cat_full");
            unmatched["lineId"] = json!("pcl_2");
            unmatched["containedCatalogItemId"] = Value::Null;
            unmatched["resolutionStatus"] = json!("unresolved");
            Json(json!({ "containerCatalogItemId": "cat_full", "containerSelectedOptions": null,
                         "lines": [line("cat_full"), unmatched], "version": 4 }))
            .into_response()
        }
        (&Method::GET, "/containers/cat_box/authoring" | "/containers/cat_race/authoring") => {
            let container = &rest["/containers/".len()..rest.len() - "/authoring".len()];
            Json(json!({ "containerCatalogItemId": container, "containerSelectedOptions": null, "lines": [line(container)], "version": 4 }))
                .into_response()
        }
        (&Method::PUT, "/containers/cat_race") => conflict(),
        (&Method::PUT, "/containers/cat_full") => {
            refusal(StatusCode::BAD_REQUEST, "invalid_request", "This line cannot be removed.")
        }
        (&Method::PUT, "/containers/cat_box") => {
            let sent: Value = serde_json::from_str(body).unwrap();
            if sent["expectedVersion"] == json!(4) { written(StatusCode::OK, "cat_box") } else { conflict() }
        }
        _ => return None,
    })
}

/// The Catalog's Scope Records: two on the page of 51, one live and fresh, one a draft the API
/// reads as a stale sync, with the editions across every page as the facets. The API filters by
/// `languageEdition`. A search for `broken` fails.
fn scope_records(query: &str) -> Response {
    if query.contains("search=broken") {
        return refusal(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", "The scope list is unavailable.");
    }
    let scope = |id: &str, name: &str, code: Option<&str>, editions: &[&str], status: &str, row: [&str; 2]| {
        json!({ "scopeRecordId": id, "productDomain": "pokemon", "scopeKind": "expansion", "referenceTypeKey": "expansion",
                "referenceRecordId": format!("ref_{id}"), "referenceRecordKey": id, "name": name, "parentScopeRecordId": null,
                "productLineScopeRecordId": null, "seriesScopeRecordId": null, "releaseDate": null, "officialSetCode": code,
                "languageEditions": editions, "lifecycleStatus": status, "updatedAt": "2026-11-04T00:00:00.000Z",
                "promotionReadiness": row[0], "syncFreshness": row[1] })
    };
    let paf = scope("scp_paf", "Paldean Fates", Some("PAF"), &["en", "ja"], "active", ["live", "fresh"]);
    let base = scope("scp_base", "Base Set", None, &[], "draft", ["unpublished", "stale"]);
    let items = if query.contains("languageEdition=ja") { vec![paf] } else { vec![paf, base] };
    let facets = json!({ "languageEditions": ["en", "fr", "ja"] });
    Json(json!({ "generatedAt": "2026-11-04T12:00:00.000Z", "items": items, "total": 51, "count": 2, "facets": facets }))
        .into_response()
}

/// A scope's page's reads and writes. `scp_paf` has two editions (its Japanese alias pending), a
/// draft coverage with a provider available and one mapped, and a job of each kind; `scp_one` has
/// one edition and nothing to review; `scp_blocked` and `scp_done` count their cards; `scp_down`'s coverage and jobs cannot be read; `scp_gone`
/// is not there. A write whose reason (or provider) is `refuse` is refused.
fn scope_api(method: &Method, path: &str, query: &str, body: &str) -> Option<Response> {
    let scope = |id: &str, editions: &[&str], status: &str| {
        json!({ "scopeRecordId": id, "productDomain": "pokemon", "scopeKind": "expansion", "referenceTypeKey": "expansion",
                "referenceRecordId": format!("ref_{id}"), "referenceRecordKey": id, "name": "Paldean Fates",
                "productLineScopeRecordId": "scp_pokemon", "seriesScopeRecordId": "scp_sv",
                "officialSetCode": "PAF", "languageEditions": editions, "lifecycleStatus": status,
                "updatedAt": "2026-11-04T00:00:00.000Z",
                "promotionReadiness": if status == "active" { "live" } else { "unpublished" }, "syncFreshness": "fresh" })
    };
    let job = |id: &str, kind: &str, status: &str, result: Value, error: Value| {
        json!({ "jobId": id, "kind": kind, "status": status, "progress": { "completed": 1, "total": 2 },
                "result": result, "errorMessage": error })
    };
    let pending_ja = json!({
        "aliasHash": "ah_ja", "targetKind": "reference-record", "targetId": "ref_scp_paf",
        "nativePrintedName": "Shiny Treasure ex", "proposedAlias": "Paldean Fates", "aliasLanguageCode": "ja",
        "confidence": "medium", "reviewStatus": "pending", "autoAccept": { "reasons": ["Confidence is below high."] },
        "availableActions": ["alias.accept", "alias.reject", "alias.defer"],
    });
    // The scope as `/scope-records/{id}/journey` answers it: `stages` the five stages' statuses in
    // order, the editions drawn as the API composed them.
    let journey = |scope: Value, editions: Value, condition: &str, stages: [&str; 5], pending: usize| {
        let count = scope["languageEditions"].as_array().map_or(0, Vec::len);
        let keys = ["coverage", "sync", "jobs", "candidates", "promotion"];
        let stages: Vec<Value> = keys.iter().zip(stages).map(|(k, s)| json!({ "key": k, "status": s })).collect();
        json!({ "generatedAt": "2026-11-04T12:00:00.000Z", "languageEditions": editions,
                "languageEditionReviewFailed": false,
                "overview": { "scopeRecordId": scope["scopeRecordId"], "condition": condition, "stages": stages,
                              "editionCount": count, "linkedEditionCount": count - pending.min(count),
                              "pendingCandidateCount": pending, "promotionReadiness": scope["promotionReadiness"],
                              "syncFreshness": scope["syncFreshness"] },
                "scope": scope })
    };
    let rest = path.strip_prefix(CATALOG)?;
    let answer = match (method.clone(), rest) {
        (Method::GET, "/scope-records/scp_paf/journey") => {
            let editions = json!({ "scopeRecordId": "scp_paf", "referenceRecordId": "ref_scp_paf", "editions": [
                { "languageCode": "en", "isCanonical": true, "linkState": "linked", "acceptedAliasCount": 0,
                  "pendingCandidates": [], "acceptedCandidates": [] },
                { "languageCode": "ja", "isCanonical": false, "linkState": "pending-review", "acceptedAliasCount": 0,
                  "pendingCandidates": [pending_ja], "acceptedCandidates": [] },
            ] });
            let stages = ["complete", "complete", "complete", "current", "upcoming"];
            Json(journey(scope("scp_paf", &["en", "ja"], "draft"), editions, "conflict", stages, 1)).into_response()
        }
        (Method::GET, path @ ("/scope-records/scp_one/journey" | "/scope-records/scp_down/journey")) => {
            let id = path.trim_start_matches("/scope-records/").trim_end_matches("/journey");
            Json(journey(scope(id, &["en"], "active"), Value::Null, "ready", ["complete"; 5], 0)).into_response()
        }
        (Method::GET, "/scope-records/scp_blocked/journey") => {
            let stages = ["complete", "complete", "complete", "current", "current"];
            let mut answer = journey(scope("scp_blocked", &["en"], "active"), Value::Null, "conflict", stages, 0);
            answer["overview"]["cards"] = json!({ "total": 30, "ready": 4, "blocked": 3, "stale": 1, "promoted": 22 });
            answer["overview"]["complete"] = json!(false);
            Json(answer).into_response()
        }
        (Method::GET, path @ ("/scope-records/scp_done/journey" | "/scope-records/scp_empty/journey")) => {
            let id = path.trim_start_matches("/scope-records/").trim_end_matches("/journey");
            let n = if id == "scp_done" { 1547 } else { 0 };
            let mut answer = journey(scope(id, &["en"], "active"), Value::Null, "ready", ["complete"; 5], 0);
            answer["overview"]["cards"] = json!({ "total": n, "ready": 0, "blocked": 0, "stale": 0, "promoted": n });
            answer["overview"]["complete"] = json!(n > 0);
            Json(answer).into_response()
        }
        (Method::GET, "/scope-records/scp_gone/journey") => {
            refusal(StatusCode::NOT_FOUND, "not_found", "Scope record not found.")
        }
        (Method::GET, "/provider-scope-mappings/coverage/scp_down") | (Method::GET, "/source-observations/bulk-jobs/active")
            if query.contains("scp_down") || rest.ends_with("scp_down") =>
        {
            refusal(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", "Unavailable.")
        }
        (Method::GET, "/provider-scope-discovery/canonical-scope-record-proposals") => {
            if query.contains("search=down") {
                return Some(refusal(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", "Unavailable."));
            }
            let proposal = |id: &str, name: &str, code: Value, date: Value| {
                json!({ "proposalId": id, "productDomain": "magic", "scopeKind": "set", "name": name, "officialSetCode": code,
                        "releaseDate": date, "languageEditions": ["en"], "reviewStatus": "proposed" })
            };
            // 51 of them: two pages, the second with one.
            let (items, total) = if query.contains("search=none") {
                (vec![], 0)
            } else if query.contains("offset=0") {
                let known = proposal("prp_known", "Time Spiral", json!("TSP"), json!("2006-10-06"));
                (vec![known, proposal("prp_blank", "Mystery Booster", Value::Null, Value::Null)], 51)
            } else if query.contains("offset=50") {
                (vec![proposal("prp_last", "Alliances", json!("ALL"), Value::Null)], 51)
            } else {
                (vec![], 51)
            };
            Json(json!({ "count": items.len(), "items": items, "total": total })).into_response()
        }
        (Method::POST, "/provider-scope-discovery/canonical-scope-record-proposals/create") => {
            if body.contains("prp_busy") {
                let message = "Another request is creating Scope Records. Nothing was changed. Try again in a moment.";
                return Some(refusal(StatusCode::CONFLICT, "scope_record_proposal_creation_busy", message));
            }
            if body.contains("prp_broken") {
                return Some(refusal(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", "Unavailable."));
            }
            let refused = |id: &str, name: &str, message: &str, details: Value| {
                json!({ "proposalId": id, "name": name, "outcome": "refused",
                        "error": { "code": "refused", "message": message, "details": details } })
            };
            Json(json!({
                "counts": { "created": 1, "already-created": 1, "refused": 2, "failed": 1, "not-started": 1 },
                "items": [
                    { "proposalId": "prp_known", "name": "Time Spiral", "outcome": "created", "scopeRecordId": "scp_tsp",
                      "mappingsAccepted": 2, "otherNames": ["Time Spiral Timeshifted"],
                      "mappingsNeedingReview": [{ "mappingId": "map_9", "providerKey": "scrydex", "unitKey": "scrydex:magic",
                                                  "reason": "provider-set-used-elsewhere", "otherScopeRecordIds": ["scp_paf"] }] },
                    { "proposalId": "prp_again", "name": "Mirage", "outcome": "already-created", "scopeRecordId": "scp_mir",
                      "mappingsAccepted": 1, "mappingsNeedingReview": [], "otherNames": [] },
                    refused("prp_blank", "Mystery Booster", "An attribute is missing.",
                            json!({ "proposalId": "prp_blank", "attributeKey": "release-date" })),
                    refused("prp_twin", "Chronicles", "Existing Scope Records may already be this proposal.",
                            json!({ "proposalId": "prp_twin", "candidates": [{ "scopeRecordId": "scp_chr", "name": "Chronicles 1995" }] })),
                    { "proposalId": "prp_half", "name": "Homelands", "outcome": "failed",
                      "error": { "code": "failed", "message": "Send the proposal again to finish it." } },
                    { "proposalId": "prp_late", "name": "Fallen Empires", "outcome": "not-started" },
                ],
            }))
            .into_response()
        }
        (Method::GET, "/provider-scope-mappings/inbox") => {
            let paf = json!({ "scopeRecordId": "scp_paf", "scopeName": "Paldean Fates", "productDomain": "pokemon",
                "scopeKind": "set", "officialSetCode": "PAF", "isDraftCanonicalRecord": true,
                "counts": { "total": 2, "highConfidence": 1 }, "candidates": [] });
            let groups = if query.contains("productDomain=magic") { vec![] } else { vec![paf] };
            let n = groups.len();
            Json(json!({ "groups": groups, "counts": { "totalGroups": n, "totalCandidates": 2 * n, "highConfidenceCandidates": n } }))
                .into_response()
        }
        (Method::GET, "/provider-scope-mappings/coverage/scp_paf") => Json(json!({
            "scopeRecordId": "scp_paf",
            "scopeName": "Paldean Fates",
            "lifecycleStatus": "draft",
            "providers": [
                { "providerKey": "tcgplayer", "unitKey": "tcgplayer:pokemon:single-card:source-observation-import", "state": "available", "mapping": { "mappingId": "map_1", "confidence": "high", "unitKey": "tcgplayer:pokemon:single-card:source-observation-import" } },
                { "providerKey": "pokemontcgio", "state": "mapped", "mapping": { "mappingId": "map_2", "confidence": "exact" },
                  "syncedObservations": 12, "promotedObservations": 3 },
                { "providerKey": "cardmarket", "state": "not-offered" },
            ],
        }))
        .into_response(),
        (Method::GET, "/provider-scope-mappings/coverage/scp_gone") => {
            refusal(StatusCode::NOT_FOUND, "not_found", "Scope record not found.")
        }
        (Method::GET, path) if path.starts_with("/provider-scope-mappings/coverage/") => {
            let id = path.trim_start_matches("/provider-scope-mappings/coverage/");
            Json(json!({ "scopeRecordId": id, "scopeName": id, "lifecycleStatus": "active", "providers": [] })).into_response()
        }
        (Method::GET, "/source-observations/bulk-jobs/active")
            if query.contains("scp_paf") && query.contains("status=completed") =>
        {
            let done = json!({ "promoted": 2, "deferred": 0, "skippedNotEligible": 1, "failed": 0,
                               "outcomes": [{ "status": "promoted", "catalogItemId": "itm_1" }, { "status": "promoted", "catalogItemId": "itm_1" }] });
            let cursor = if query.contains("cursor=c2") { Value::Null } else { json!("c2") };
            Json(json!({ "items": [job("job_done", "merge-candidate-promote", "completed", done, Value::Null)], "cursor": cursor }))
                .into_response()
        }
        (Method::GET, "/source-observations/bulk-jobs/active") if query.contains("scp_paf") => Json(json!({
            "items": [
                job("job_run", "merge-candidate-defer", "running", Value::Null, Value::Null),
                // Its counts so far come with its progress, and its result only once it ends.
                { "jobId": "job_counted", "kind": "merge-candidate-promote", "status": "running", "result": null, "errorMessage": null,
                  "progress": { "completed": 6, "total": 9, "counts": { "promoted": 3, "deferred": 0, "skippedNotEligible": 2, "failed": 1 } } }
            ]
        }))
        .into_response(),
        (Method::GET, "/source-observations/merge-candidate-bulk-jobs/failed") if query.contains("scp_paf") => Json(json!({
            "items": [
                job("job_fail", "merge-candidate-promote", "failed", Value::Null, json!("The candidate moved.")),
                { "jobId": "job_stopped", "kind": "merge-candidate-promote", "status": "cancelled",
                  "progress": { "completed": 1, "total": 3 }, "cancellation": { "done": 1, "left": 2 },
                  "result": null, "errorMessage": null }
            ]
        }))
        .into_response(),
        (Method::GET, "/source-observations/bulk-jobs/active" | "/source-observations/merge-candidate-bulk-jobs/failed") => {
            Json(json!({ "items": [] })).into_response()
        }
        (Method::GET, "/alias-review") => Json(json!({ "candidates": [pending_ja] })).into_response(),
        (Method::POST, "/provider-scope-mappings/commands" | "/provider-scope-mappings/propose") if body.contains("refuse") => {
            refusal(StatusCode::UNPROCESSABLE_ENTITY, "validation_failed", "The mapping moved meanwhile.")
        }
        (Method::POST, "/provider-scope-mappings/commands" | "/provider-scope-mappings/propose") => {
            written(StatusCode::OK, "map_1")
        }
        (Method::POST, "/reference-records/scp_paf/publish") => written(StatusCode::OK, "scp_paf"),
        (Method::POST, "/source-observations/merge-candidate-bulk-jobs/job_run/cancel") => written(StatusCode::OK, "job_run"),
        (Method::POST, "/source-observations/merge-candidate-bulk-jobs/job_done/cancel") => {
            refusal(StatusCode::CONFLICT, "bulk_job_already_ended", "This job already ended, so there was nothing to cancel.")
        }
        _ => return None,
    };
    Some(answer)
}

/// The all-scopes alias review (`alias-review?limit=200`): a pending, flagged candidate with its
/// evidence, an accepted one, and a pending one from a Source Observation. It cannot be read for
/// `queue-down`.
fn all_scopes_alias_review(cookie: &str) -> Response {
    if cookie.contains("queue-down") {
        return refusal(StatusCode::SERVICE_UNAVAILABLE, "unavailable", "Alias review is unavailable.");
    }
    Json(all_scopes_alias_review_json()).into_response()
}

fn all_scopes_alias_review_json() -> Value {
    json!({
        "schemaVersion": "catalog-alias-review-v1", "generatedAt": "2026-11-03T00:00:00.000Z",
        "counts": { "total": 2, "pending": 1, "accepted": 1, "autoAccepted": 0, "rejected": 0, "revoked": 0,
                    "needsReview": 1, "autoAcceptEligible": 0, "warned": 1 },
        "coverage": { "cardsWithAcceptedEnglishAlias": 3, "cardsWithOnlySpeciesAliases": 1, "cardsNeedingReview": 2,
                      "expansionsAndSeriesNeedingReview": 1, "cards": [], "referenceScopes": [] },
        "groups": [],
        "candidates": [
            { "aliasHash": "ah_glurak", "targetKind": "catalog-item", "targetId": "cat_charizard", "targetKey": "name",
              "nativePrintedName": "Glurak", "proposedAlias": "Charizard", "aliasLanguageCode": "en",
              "aliasType": "generated-translation", "confidence": "generated", "reviewStatus": "pending",
              "sourceCategory": "machine-translation", "providerKey": "cardmarket",
              "evidence": [{ "key": "provider", "label": "Provider", "value": "cardmarket" }],
              "warnings": ["generated-translation", "low-confidence-evidence"],
              "autoAccept": { "eligible": false, "reasons": ["Machine translations are never official."] },
              "reviewable": true, "availableActions": ["alias.accept", "alias.reject", "alias.defer"] },
            { "aliasHash": "ah_pika", "targetKind": "catalog-item", "targetId": "cat_pikachu", "targetKey": "name",
              "nativePrintedName": "ピカチュウ", "proposedAlias": "Pikachu", "aliasLanguageCode": "en",
              "aliasType": "provider-english-name", "confidence": "exact", "reviewStatus": "accepted",
              "sourceCategory": "official-provider", "providerKey": "tcgplayer", "evidence": [], "warnings": [],
              "autoAccept": { "eligible": false, "reasons": [] },
              "reviewable": false, "availableActions": ["alias.revoke"] },
            { "aliasHash": "ah_dracaufeu", "targetKind": "catalog-item", "targetId": "cat_charizard", "targetKey": "name",
              "observationId": "obs_2",
              "nativePrintedName": "Dracaufeu", "proposedAlias": "Charizard", "aliasLanguageCode": "en",
              "aliasType": "provider-english-name", "confidence": "exact", "reviewStatus": "pending",
              "sourceCategory": "official-provider", "providerKey": "tcgdex", "evidence": [], "warnings": [],
              "autoAccept": { "eligible": true, "reasons": [] },
              "reviewable": true, "availableActions": ["alias.accept", "alias.reject", "alias.defer"] },
        ],
    })
}

const HEALTH: &str = "provider-health:tcgplayer:tcgplayer:mtg:single-card:source-observation-import";

const MISSING_FIELD: &str = "missing-required-field:bp_card:set_a:fld_rarity";

/// One kind's coverage in the queue's answer (`catalogAttentionKindCoverage`).
fn coverage(total: u64, exact: bool, offset: u64, limit: u64, returned: u64) -> Value {
    let more = offset + returned < total;
    json!({ "total": total, "totalKind": if exact { "exact" } else { "lower-bound" }, "offset": offset, "limit": limit,
        "returned": returned, "truncated": more || !exact, "nextOffset": if more { json!(offset + returned) } else { Value::Null } })
}

/// The Catalog attention queue: a provider unit's health (critical, its sheet links to the
/// provider's page), an alias candidate (accept and reject in one click), and one whose target is
/// missing (the API marks both commands unavailable). For `queue-many` there are 2,335 alias
/// candidates and the import jobs could not all be checked, and `kind=alias-candidate&offset=2` is
/// their second page; for `queue-unknown` nothing was counted but the import jobs could not all be
/// checked; for `queue-missing-field` there is one field that 1,412 drafts of a set lack, which the
/// other answers do not count, as an API of the previous release. It cannot be read for
/// `queue-down`; a park whose reason is `refuse` is refused.
fn attention_queue(method: Method, rest: &str, query: &str, cookie: &str, headers: &HeaderMap, body: &str) -> Response {
    match (method, rest) {
        (Method::GET, _) if cookie.contains("queue-down") && headers.contains_key("chase-sets-read-after-write") => refusal(
            StatusCode::SERVICE_UNAVAILABLE,
            "projection_freshness_timeout",
            "Projection read model did not catch up to the requested write receipt before the freshness timeout.",
        ),
        (Method::GET, _) if cookie.contains("queue-down") => {
            refusal(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", "The queue is unavailable.")
        }
        (Method::GET, "") => {
            let q = "catalog.features.attentionQueue";
            let health = json!({
                "itemKey": HEALTH, "kind": "provider-health", "severity": "critical",
                "titleKey": format!("{q}.item.providerHealth.title"),
                "titleParams": { "unit": "TCGplayer Magic Single Cards", "provider": "tcgplayer" },
                "detailKey": format!("{q}.item.providerHealth.detail"),
                "detailParams": { "blocker": "credential", "code": "provider-retired" },
                "providerKey": "tcgplayer", "unitKey": "tcgplayer:mtg:single-card:source-observation-import",
                "observedAt": "2026-10-25T09:20:07.661Z",
                "resolution": { "intent": "review-provider-health", "mode": "drawer", "labelKey": format!("{q}.action.reviewHealth"),
                    "fields": { "providerKey": "tcgplayer", "unitKey": "tcgplayer:mtg:single-card:source-observation-import" },
                    "href": "/catalog/providers/tcgplayer?unitKey=tcgplayer%3Amtg%3Asingle-card%3Asource-observation-import" },
                "secondaryResolutions": [],
            });
            let alias = json!({
                "itemKey": "alias-candidate:h1", "kind": "alias-candidate", "severity": "info",
                "titleKey": format!("{q}.item.aliasCandidate.title"), "titleParams": { "alias": "Charizard ex", "type": "name" },
                "detailKey": format!("{q}.item.aliasCandidate.detail"),
                "detailParams": { "provider": "tcgdex", "type": "name", "confidence": 0.92 },
                "providerKey": "tcgdex", "unitKey": null, "observedAt": "2026-10-24T04:09:09.701000Z",
                "resolution": { "intent": "alias.accept", "mode": "command", "labelKey": format!("{q}.action.acceptAlias"),
                    "fields": { "aliasHashes": "h1", "targetKind": "catalog-item", "targetId": "cat_charizard", "targetKey": "name" },
                    "requiresReason": false },
                "secondaryResolutions": [{ "intent": "alias.reject", "mode": "command", "labelKey": format!("{q}.action.rejectAlias"),
                    "fields": { "aliasHashes": "h1", "targetKind": "catalog-item", "targetId": "cat_charizard", "targetKey": "name" },
                    "requiresReason": true }],
            });
            let orphan = |intent: &str, label: &str, reason: bool| {
                json!({
                    "intent": intent, "mode": "command", "labelKey": format!("{q}.action.{label}"),
                    "fields": { "aliasHashes": "h2", "targetKind": "catalog-item", "targetId": "", "targetKey": "name" },
                    "requiresReason": reason, "unavailable": true,
                })
            };
            let missing = json!({
                "itemKey": "alias-candidate:h2", "kind": "alias-candidate", "severity": "info",
                "titleKey": format!("{q}.item.aliasCandidate.title"), "titleParams": { "alias": "Glurak", "type": "name" },
                "detailKey": format!("{q}.item.aliasCandidate.detail"),
                "detailParams": { "provider": "tcgdex", "type": "name", "confidence": 0.81 },
                "providerKey": "tcgdex", "unitKey": null, "observedAt": "2026-10-24T04:09:09.701000Z",
                "resolution": orphan("alias.accept", "acceptAlias", false),
                "secondaryResolutions": [orphan("alias.reject", "rejectAlias", true)],
            });
            let exact = json!({ "total": "exact", "bySeverity": { "critical": "exact", "warning": "exact", "info": "exact" } });
            let none = |limit| coverage(0, true, 0, limit, 0);
            let (items, counts, basis, window, cover_all) = if cookie.contains("queue-unknown") {
                let counts = json!({ "total": 0, "bySeverity": { "critical": 0, "warning": 0, "info": 0 } });
                let basis = json!({ "total": "lower-bound", "bySeverity": { "critical": "lower-bound", "warning": "lower-bound", "info": "exact" } });
                let cover = json!({ "unmapped-scope": none(20), "merge-conflict": none(20), "provider-health": none(20),
                    "import-job": coverage(0, false, 0, 20, 0), "alias-candidate": none(20), "stale-scope-sync": none(20) });
                (vec![], counts, basis, json!({ "kind": null, "offset": 0, "limit": 20 }), cover)
            } else if cookie.contains("queue-missing-field") {
                let list = "/catalog/catalog-items?status=draft&missingRequiredFields=true&hasSourceReferences=true";
                let field = json!({
                    "itemKey": MISSING_FIELD, "kind": "missing-required-field", "severity": "warning",
                    "titleKey": format!("{q}.item.missingRequiredField.title"),
                    "titleParams": { "field": "Rarity", "set": "Evolving Skies" },
                    "detailKey": format!("{q}.item.missingRequiredField.detail"),
                    "detailParams": { "blueprint": "Trading Card", "count": 1412 },
                    "providerKey": null, "unitKey": null, "observedAt": "2026-10-24T04:09:09.701000Z",
                    "resolution": { "intent": "review-missing-field", "mode": "drawer", "labelKey": format!("{q}.action.reviewDrafts"),
                        "fields": { "fieldId": "fld_rarity", "blueprintId": "bp_card", "setId": "set_a" },
                        "href": format!("{list}&blueprintId=bp_card&search=Evolving+Skies") },
                    "secondaryResolutions": [],
                });
                let counts = json!({ "total": 1, "bySeverity": { "critical": 0, "warning": 1, "info": 0 } });
                let cover = json!({ "unmapped-scope": none(20), "merge-conflict": none(20), "provider-health": none(20),
                    "import-job": none(20), "alias-candidate": none(20), "stale-scope-sync": none(20),
                    "missing-required-field": coverage(1, true, 0, 20, 1) });
                (vec![field], counts, exact, json!({ "kind": null, "offset": 0, "limit": 20 }), cover)
            } else if cookie.contains("queue-many") {
                let counts = json!({ "total": 2336, "bySeverity": { "critical": 1, "warning": 0, "info": 2335 } });
                let basis = json!({ "total": "lower-bound", "bySeverity": { "critical": "lower-bound", "warning": "lower-bound", "info": "exact" } });
                if query.contains("kind=alias-candidate") && query.contains("offset=2") {
                    let cover = json!({ "unmapped-scope": none(0), "merge-conflict": none(0),
                        "provider-health": coverage(1, true, 0, 0, 0), "import-job": coverage(0, false, 0, 0, 0),
                        "alias-candidate": coverage(2335, true, 2, 20, 1), "stale-scope-sync": none(0) });
                    (vec![missing], counts, basis, json!({ "kind": "alias-candidate", "offset": 2, "limit": 20 }), cover)
                } else {
                    let cover = json!({ "unmapped-scope": none(20), "merge-conflict": none(20),
                        "provider-health": coverage(1, true, 0, 20, 1), "import-job": coverage(0, false, 0, 20, 0),
                        "alias-candidate": coverage(2335, true, 0, 20, 2), "stale-scope-sync": none(20) });
                    (vec![health, alias, missing], counts, basis, json!({ "kind": null, "offset": 0, "limit": 20 }), cover)
                }
            } else {
                let counts = json!({ "total": 3, "bySeverity": { "critical": 1, "warning": 0, "info": 2 } });
                let cover = json!({ "unmapped-scope": none(20), "merge-conflict": none(20),
                    "provider-health": coverage(1, true, 0, 20, 1), "import-job": none(20),
                    "alias-candidate": coverage(2, true, 0, 20, 2), "stale-scope-sync": none(20) });
                (vec![health, alias, missing], counts, exact, json!({ "kind": null, "offset": 0, "limit": 20 }), cover)
            };
            let mut counts = counts;
            counts["byKind"] = json!(serde_json::Map::from_iter(
                cover_all.as_object().unwrap().iter().map(|(kind, c)| (kind.clone(), c["total"].clone()))
            ));
            Json(json!({
                "generatedAt": "2026-10-25T09:20:07.661Z", "empty": false, "items": items,
                "counts": counts, "countBasis": basis, "coverage": cover_all, "window": window,
                "freshness": { "generatedAt": "2026-10-25T09:20:07.661Z", "oldestObservedAt": null, "newestObservedAt": null },
            }))
            .into_response()
        }
        (Method::POST, "/commands") if body.contains(r#""reason":"refuse""#) => {
            refusal(StatusCode::BAD_REQUEST, "attention_queue_invalid_kind", "Parking an attention item requires its kind.")
        }
        (Method::POST, "/commands") => written(StatusCode::OK, "attention"),
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

/// The Catalog API, as far as the area uses it. A dimension list has 120 rows (three pages). A
/// bulk archive cannot start (another change is running).
/// A Source Observation the stand-in knows: `obs_card`, an observed Pokemon card; `obs_product`,
/// a changed provider product; `obs_set`, an observed YGOJSON set reference, stored without image
/// URLs; `obs_done`, a promoted one. Promoting `obs_held` is refused by a rollout control (403), as
/// the API answers it.
fn observation(id: &str, status: &str) -> Value {
    let normalized = match id {
        "obs_product" => json!({ "kind": "provider-product", "name": "Booster Box", "providerProductId": "pp_9",
                "imageUrls": ["https://refused.example/box.jpg"], "productLineName": "Lorcana", "productCategoryName": null,
                "skuReferences": [{ "externalKey": "sku-1" }, { "externalKey": "sku-2" }] }),
        "obs_set" => json!({ "kind": "yugioh-set-reference", "tcg": "yugioh", "languageCode": "en", "name": "Starter Deck Kaiba",
                "setId": "000f0093-1847-4db7-a315-5bd07f055c7a", "setCode": "SDK", "setName": "Starter Deck Kaiba",
                "expansionName": null, "cardNumber": null, "releaseDate": null, "cardCount": null }),
        _ => json!({ "kind": "pokemon-card", "name": "Pikachu", "setName": "Base", "expansionName": null, "cardNumber": "58",
                "imageUrls": ["https://refused.example/pikachu.png", "https://images.example/pikachu.png"], "cardVariantLabel": "Holo", "rarity": "Common",
                "imageDisclaimer": null, "illustrator": "Atsuko Nishida", "releaseDate": "1999-01-09" }),
    };
    json!({ "observation_id": id, "provider_key": "tcgdex", "external_key": "base1-58", "source_url": "https://api.example/base1-58",
            "language_code": "en", "source_record_hash": "h_1", "source_updated_at": null, "observed_at": "2026-10-30T10:00:00Z",
            "source_profile_key": "tcgdex-cards", "source_profile_version": "3", "source_mapping_fingerprint": "fp_map",
            "normalized": normalized,
            "picture_url": if matches!(id, "obs_product" | "obs_set") { Value::Null } else { json!("https://images.example/pikachu.png") },
            "status": status, "status_reason": null,
            "promoted_catalog_item_id": if status == "promoted" { json!("cat_pika") } else { Value::Null },
            "promoted_reference_record_id": null, "promoted_at": null,
            "promotion_profile_key": if status == "promoted" { json!("pokemon-cards") } else { Value::Null },
            "promotion_profile_version": if status == "promoted" { json!("2") } else { Value::Null },
            "promotion_plan_fingerprint": null, "updated_at": "2026-10-30T10:00:00Z", "source_payload": {} })
}

fn observation_api(method: &Method, rest: &str, _body: &str) -> Option<Response> {
    let rest = rest.strip_prefix("/source-observations/")?;
    let (id, action) = rest.split_once('/').map_or((rest, None), |(id, action)| (id, Some(action)));
    let status = match id {
        "obs_card" | "obs_held" | "obs_set" => "observed",
        "obs_product" => "changed",
        "obs_done" => "promoted",
        "obs_down" if *method == Method::GET => return Some(StatusCode::SERVICE_UNAVAILABLE.into_response()),
        _ if !id.starts_with("obs_") => return None,
        _ => return Some(refusal(StatusCode::NOT_FOUND, "not_found", "Source observation not found.")),
    };
    Some(match (method, action) {
        (&Method::GET, None) => Json(observation(id, status)).into_response(),
        (&Method::POST, Some("promote")) if id == "obs_held" => {
            refusal(StatusCode::FORBIDDEN, "catalog_integration_rollout_denied", "Promotion is paused for this provider.")
        }
        (&Method::POST, Some("promote" | "reject")) => Json(json!({ "observation_id": id })).into_response(),
        _ => return None,
    })
}

fn catalog_api(method: Method, rest: &str, headers: &HeaderMap, body: &str) -> Response {
    if let Some(rest) = rest.strip_prefix("/items")
        && !rest.starts_with("/bulk-lifecycle")
    {
        let answer = items_api(method.clone(), rest, body);
        if answer.status() != StatusCode::NOT_FOUND {
            return answer;
        }
    }
    if let Some(answer) = observation_api(&method, rest, body) {
        return answer;
    }
    if let Some(answer) = contents_api(&method, rest, body) {
        return answer;
    }
    match (method, rest) {
        (Method::GET, "/bulk-authoring-jobs/job_publish") => {
            Json(item_job("job_publish", "catalog.authoring.items.publish", "publish")).into_response()
        }
        (Method::GET, "/bulk-authoring-jobs/job_edit") => {
            Json(item_job("job_edit", "catalog.authoring.items.edit", "mergeTags")).into_response()
        }
        (Method::GET, "/bulk-authoring-jobs/job_remove") => {
            Json(item_job("job_remove", ITEMS_REMOVE_DRAFTS, "remove-drafts")).into_response()
        }
        (
            Method::POST,
            "/dimensions/bulk-lifecycle/preview"
            | "/fields/bulk-lifecycle/preview"
            | "/categories/bulk-lifecycle/preview"
            | "/components/bulk-lifecycle/preview"
            | "/blueprints/bulk-lifecycle/preview"
            | "/reference-types/bulk-lifecycle/preview"
            | "/reference-records/bulk-lifecycle/preview"
            | "/items/bulk-lifecycle/preview",
        ) => {
            let sent: Value = serde_json::from_str(body).unwrap();
            let candidates = [
                candidate("dim_seed", "active", "ready", None),
                candidate("dim_b", "draft", "blocked", Some("Only an active dimension can be deprecated.")),
            ];
            Json(json!({ "mode": sent["selection"]["mode"], "action": sent["action"], "ids": ["dim_seed", "dim_b"], "total": 2,
                         "ready_count": 1, "blocked_count": 1, "candidates": candidates }))
            .into_response()
        }
        (Method::POST, "/dimensions/bulk-lifecycle/confirm") if body.contains(r#""action":"archive""#) => {
            refusal(StatusCode::CONFLICT, "conflict", "Another bulk change is running.")
        }
        (
            Method::POST,
            "/dimensions/bulk-lifecycle/confirm"
            | "/fields/bulk-lifecycle/confirm"
            | "/categories/bulk-lifecycle/confirm"
            | "/components/bulk-lifecycle/confirm"
            | "/blueprints/bulk-lifecycle/confirm"
            | "/reference-types/bulk-lifecycle/confirm"
            | "/reference-records/bulk-lifecycle/confirm"
            | "/items/bulk-lifecycle/confirm",
        ) => (StatusCode::ACCEPTED, Json(job("job_1", false))).into_response(),
        (Method::GET, "/bulk-authoring-jobs/job_1") => Json(job("job_1", false)).into_response(),
        (Method::GET, "/bulk-authoring-jobs/job_done") => Json(job("job_done", true)).into_response(),
        (Method::GET, "/bulk-authoring-jobs/job_1/events") => job_events(headers),
        (Method::GET, "/bulk-authoring-jobs/job_missing" | "/bulk-authoring-jobs/job_missing/events") => {
            refusal(StatusCode::NOT_FOUND, "not_found", "Bulk authoring job not found.")
        }
        (Method::GET, "/dimensions") => Json(json!({ "items": [dimension("dim_seed", "active")], "total": 120 })).into_response(),
        (Method::GET, "/dimensions/dim_pending") => refusal(
            StatusCode::SERVICE_UNAVAILABLE,
            "projection_freshness_timeout",
            "Projection read model did not catch up to the requested write receipt before the freshness timeout.",
        ),
        (Method::GET, "/dimensions/dim_seed" | "/dimensions/dim_01JZ") => {
            let mut detail = dimension("dim_seed", "active");
            detail["options"] = json!([option("chc_a", "nm", "active", 1), option("chc_b", "lp", "deprecated", 2)]);
            Json(detail).into_response()
        }
        (Method::GET, "/dimensions/dim_grade") => {
            let mut detail = dimension("dim_grade", "active");
            let mut ten = option("chc_ten", "10", "active", 1);
            ten["applies_when"] = json!([{ "dimensionId": "dim_grader", "optionIds": ["chc_psa", "chc_bgs"] }]);
            let mut odd = option("chc_odd", "odd", "active", 3);
            odd["applies_when"] = json!([
                { "dimensionId": "dim_grader", "optionIds": ["chc_sgc"] },
                { "dimensionId": "dim_missing", "optionIds": ["chc_lost"] },
            ]);
            detail["options"] = json!([ten, option("chc_nine", "9", "active", 2), odd]);
            Json(detail).into_response()
        }
        (Method::GET, "/dimensions/dim_grader") => {
            let mut detail = dimension("dim_grader", "active");
            detail["name"] = json!("Grading Company");
            detail["options"] = json!([
                option("chc_psa", "psa", "active", 1),
                option("chc_bgs", "bgs", "active", 2),
                option("chc_cgc", "cgc", "active", 3),
                option("chc_sgc", "sgc", "deprecated", 4),
            ]);
            Json(detail).into_response()
        }
        (Method::PUT, "/dimensions/dim_grade/options/chc_ten") if !body.contains(r#""expected":{"appliesWhen""#) => {
            panic!("an edit says what it expects: {body}")
        }
        (Method::PUT, "/dimensions/dim_grade/options/chc_ten") if body.contains(r#""code":"was 10""#) => {
            refusal(StatusCode::CONFLICT, "conflict", "This option changed since it was read.")
        }
        (Method::PUT, "/dimensions/dim_grade/options/chc_ten") if body.contains(r#""dimensionId":"dim_grade""#) => refusal(
            StatusCode::BAD_REQUEST,
            "validation_failed",
            "Option applicability cannot depend on the option's own dimension.",
        ),
        (Method::GET, "/dimensions/dim_missing") => refusal(StatusCode::NOT_FOUND, "not_found", "Dimension not found."),
        (Method::POST, "/dimensions") if body.contains(r#""key":"taken""#) => {
            refusal(StatusCode::CONFLICT, "conflict", "A dimension with this key already exists.")
        }
        (Method::POST, "/dimensions/dim_seed/archive") => {
            refusal(StatusCode::CONFLICT, "invalid_transition", "Only a deprecated dimension can be archived.")
        }
        (Method::GET, "/fields") => Json(json!({ "items": [catalog_field("fld_seed")], "total": 1 })).into_response(),
        (Method::GET, "/fields/fld_seed") => Json(catalog_field("fld_seed")).into_response(),
        (Method::GET, "/categories") => Json(json!({ "items": [catalog_category("ctg_seed")], "total": 1 })).into_response(),
        (Method::GET, "/categories/ctg_seed") => Json(catalog_category("ctg_seed")).into_response(),
        (Method::GET, "/components") => Json(json!({
            "items": [{
                "component_id": "cmp_seed", "key": "card-face", "name": "Card face", "status": "draft",
                "field_rules": [{ "fieldId": "fld_seed", "required": true }],
                "dimension_rules": [{ "dimensionId": "dim_seed", "required": false, "allowedOptionIds": ["chc_a"],
                                      "appliesWhen": [{ "dimensionId": "dim_b", "optionIds": ["chc_x"] }] }],
            }],
            "total": 1,
        }))
        .into_response(),
        (Method::GET, "/components/cmp_seed") => Json(catalog_component("cmp_seed")).into_response(),
        (Method::DELETE, "/components/cmp_seed/field-rules/fld_gone") => {
            refusal(StatusCode::CONFLICT, "invalid_transition", "The component has no rule for this field.")
        }
        (Method::GET, "/display-templates") => {
            Json(json!({ "items": [display_template("dtp_seed")], "total": 1 })).into_response()
        }
        (Method::GET, "/display-templates/dtp_seed") => Json(display_template("dtp_seed")).into_response(),
        (Method::POST, "/display-templates/dtp_seed/publish") => refusal(
            StatusCode::UNPROCESSABLE_ENTITY,
            "validation_failed",
            "Display Template token {field.card-name} references an unknown or inactive field.",
        ),
        (Method::GET, "/reference-types") => Json(json!({ "items": [reference_type("rft_seed")], "total": 1 })).into_response(),
        (Method::GET, "/reference-types/rft_seed") => Json(reference_type("rft_seed")).into_response(),
        (Method::GET, "/reference-records") => {
            Json(json!({ "items": [reference_record("ref_seed")], "total": 1 })).into_response()
        }
        (Method::GET, "/reference-records/ref_seed") => Json(reference_record("ref_seed")).into_response(),
        (Method::POST, "/reference-types/rft_seed/archive") => {
            refusal(StatusCode::CONFLICT, "invalid_transition", "Only a deprecated reference type can be archived.")
        }
        (Method::GET, "/blueprints") => Json(catalog_blueprints()).into_response(),
        (Method::GET, "/blueprints/bpr_seed" | "/blueprints/bpr_other") => {
            Json(catalog_blueprint(rest.trim_start_matches("/blueprints/"))).into_response()
        }
        (Method::POST, "/blueprints/bpr_other/archive") => refusal(
            StatusCode::BAD_REQUEST,
            "validation_failed",
            "This draft can't be archived because something published uses it: item \"Booster Box\".",
        ),
        // An optional field between the required ones, one of which `cat_named_filling` has a value for.
        (Method::GET, "/blueprints/bpr_fill") => {
            let mut fill = catalog_blueprint("bpr_fill");
            let rule = |id: &str, name: &str, required: bool| json!({ "fieldId": id, "fieldName": name, "required": required });
            fill["field_rules"] = json!([
                rule("fld_artist", "Artist", false),
                rule("fld_seed_card_number", "Card Number", true),
                rule("fld_seed_card_name", "fld_seed_card_name", true),
                rule("fld_set", "Set", true),
            ]);
            Json(fill).into_response()
        }
        (Method::GET, "/blueprints/bpr_active") => {
            let mut active = catalog_blueprint("bpr_active");
            active["status"] = json!("active");
            let clauses = active["dimension_rules"][0]["appliesWhen"].as_array_mut().unwrap();
            clauses.push(json!({ "dimensionId": "dim_c", "dimensionName": "Size", "optionIds": [], "options": [] }));
            Json(active).into_response()
        }
        (Method::PUT, "/blueprints/bpr_active/dimensions") if !body.contains("chc_a") => {
            refusal(StatusCode::BAD_REQUEST, "validation_failed", "An active blueprint can only allow more options.")
        }
        (Method::DELETE, "/blueprints/bpr_seed/components/cmp_gone") => {
            refusal(StatusCode::CONFLICT, "invalid_transition", "The component is not attached to this blueprint.")
        }
        (Method::POST | Method::PUT | Method::DELETE, _) => written(StatusCode::OK, "cmd"),
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

/// The platform's realtime stream: a heartbeat and one change, then the stream ends (the client
/// connects again). It refuses `catalog-reader`, standing in for a session the API will not stream
/// (`catalog-viewer` has the same permissions and is streamed).
fn realtime(cookie: &str) -> Response {
    if cookie.contains("chase_sets_session=catalog-reader") || cookie.contains("chase_sets_session=ops-refused") {
        return refusal(StatusCode::FORBIDDEN, "authorization_forbidden", "Forbidden.");
    }
    let patch = r#"{"kind":"projection.patch","context":"catalog","projection":"catalog-dimensions","topics":["catalog:admin:dimensions"],"changes":[{"op":"summary","entity":"catalog.adminProjection","id":"dimensions:x","value":{}},{"op":"summary","entity":"catalog.adminProjection","id":"dimensions:y","value":{}}]}"#;
    let body = format!("id: c1\nevent: heartbeat\ndata: {{}}\nretry: 1000\n\nid: c2\nevent: projection.patch\ndata: {patch}\n\n");
    ([(header::CONTENT_TYPE, "text/event-stream")], body).into_response()
}

impl Pilot {
    /// The first `count` server-sent events of a stream at `uri` (their `event:` and `data:`), or
    /// what came before it ended.
    async fn events(&self, uri: &str, session: &str, count: usize) -> Vec<(String, String)> {
        let events = self.events_with_ids(get(uri, Some(session)), count).await;
        events.into_iter().map(|(event, _, data)| (event, data)).collect()
    }

    /// The same for `req` (a reconnect sends `Last-Event-ID`), with each event's `id:`.
    async fn events_with_ids(&self, req: Request<Body>, count: usize) -> Vec<(String, String, String)> {
        let uri = req.uri().to_string();
        let res = self.router.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK, "{uri}");
        assert!(res.headers()[header::CONTENT_TYPE].to_str().unwrap().starts_with("text/event-stream"));
        let mut body = res.into_body();
        let (mut text, mut events) = (String::new(), Vec::new());
        while events.len() < count {
            let frame = tokio::time::timeout(std::time::Duration::from_secs(5), body.frame()).await.expect("an event in time");
            let Some(frame) = frame else { break };
            let Ok(data) = frame.unwrap().into_data() else { continue };
            text.push_str(std::str::from_utf8(&data).unwrap());
            while let Some(end) = text.find("\n\n") {
                let block: String = text.drain(..end + 2).collect();
                let field = |name: &str| {
                    block.lines().filter_map(|l| l.strip_prefix(name)).map(str::to_owned).collect::<Vec<_>>().join("\n")
                };
                let event = field("event: ");
                if !event.is_empty() {
                    events.push((event, field("id: "), field("data: ")));
                }
            }
        }
        events
    }

    fn calls_to(&self, prefix: &str) -> Vec<Call> {
        self.calls.lock().unwrap().iter().filter(|c| c.path.starts_with(prefix)).cloned().collect()
    }

    /// The calls to the Catalog API.
    fn catalog_calls(&self) -> Vec<Call> {
        self.calls.lock().unwrap().iter().filter(|c| c.path.starts_with(CATALOG)).cloned().collect()
    }

    fn catalog_writes(&self) -> Vec<Call> {
        // The scope's sync state is a POST that reads (the daily surface's `catalog-sync-scope/state`).
        self.catalog_calls()
            .into_iter()
            .filter(|c| c.method != Method::GET && !c.path.ends_with("/catalog-sync-scope/state"))
            .collect()
    }

    /// The stylesheet a page links whose URL contains `part`, and its text.
    async fn stylesheet(&self, html: &str, part: &str) -> Option<String> {
        let start = html.find(part)?;
        let href_start = html[..start].rfind("href=\"")? + 6;
        let href_end = href_start + html[href_start..].find('"')?;
        let (status, _, css) = self.send(get(&html[href_start..href_end], None)).await;
        assert_eq!(status, StatusCode::OK, "{}", &html[href_start..href_end]);
        Some(css)
    }
}

/// A row's action (a scope's, a catalog list's or an item's View, a policy's Open) is the kit's small
/// Button, which is a 44px touch target at every width.
#[tokio::test]
async fn a_rows_action_is_the_small_button_and_a_44px_touch_target() {
    let pilot = Pilot::new().await;
    for path in ["/catalog/scopes", "/catalog/dimensions", "/catalog/catalog-items", "/commerce/postage-policies"] {
        let (status, _, html) = pilot.send(get(path, Some("staff"))).await;
        assert_eq!(status, StatusCode::OK, "{path}: {html}");
        let mut rows = html.split("<tbody").skip(1).filter_map(|rest| rest.split("</tbody>").next());
        assert!(
            rows.any(|rows| rows.contains(r#"<a class="button__button button__outline button__sm" href="#)),
            "{path}: {html}"
        );
        let mut css = String::new();
        for (at, _) in html.match_indices(".css\"") {
            let start = html[..at].rfind("href=\"").unwrap() + 6;
            let (status, _, sheet) = pilot.send(get(&html[start..at + 4], None)).await;
            assert_eq!(status, StatusCode::OK, "{}", &html[start..at + 4]);
            css.push_str(&sheet);
        }
        for size in ["--control-height-sm:2.75rem;", ".button__sm{min-height:var(--control-height-sm);"] {
            assert!(css.contains(size), "{path} has no {size}: {css}");
        }
    }
}
/// The admin's small buttons and button links take the theme's small control height (44px, the design
/// system's) below the wide breakpoint, as admin-web's controls do at its default density. The kit's
/// small Button has it at every width, so a sheet that uses that Button sets no height of its own; the
/// links and close buttons still drawn by a page keep their compact sizes on a wide screen.
#[test]
fn the_admins_small_buttons_are_44px_touch_targets_at_phone_width() {
    let kit = include_str!("../../platform/src/ui/button.css");
    let small = kit.lines().find(|line| line.starts_with(".sm {")).expect("the kit has a small Button");
    assert!(small.contains("min-height: var(--control-height-sm);"), "{small}");
    let sizes = kit.matches(".sm").count();
    assert_eq!(sizes, 1, "no other rule, in a media query or not, changes the small Button");

    let kits = [
        ("projections/views/console_page.css", include_str!("projections/views/console_page.css")),
        ("catalog/views/attention_panel.css", include_str!("catalog/views/attention_panel.css")),
        ("growth/views/google_shopping_page.css", include_str!("growth/views/google_shopping_page.css")),
        ("catalog/views/bulk_rows.css", include_str!("catalog/views/bulk_rows.css")),
        ("providers/views/providers_page.css", include_str!("providers/views/providers_page.css")),
        ("growth/views/promo_page.css", include_str!("growth/views/promo_page.css")),
        ("policy_console/views/policy_console_page.css", include_str!("policy_console/views/policy_console_page.css")),
        ("catalog/views/catalog_dialog.css", include_str!("catalog/views/catalog_dialog.css")),
        ("catalog/views/detail_page.css", include_str!("catalog/views/detail_page.css")),
        ("commerce/views/wallet_page.css", include_str!("commerce/views/wallet_page.css")),
        ("catalog/views/item_form.css", include_str!("catalog/views/item_form.css")),
        ("catalog/views/item_page.css", include_str!("catalog/views/item_page.css")),
        ("catalog/views/preview_dialog.css", include_str!("catalog/views/preview_dialog.css")),
        ("catalog/views/scope_page.css", include_str!("catalog/views/scope_page.css")),
        ("catalog/views/sync_batch_page.css", include_str!("catalog/views/sync_batch_page.css")),
    ];
    for (file, css) in kits {
        for rule in css.split('}') {
            let Some((selector, body)) = rule.rsplit_once('{') else { continue };
            let names_a_button = selector
                .split(|c: char| !(c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_'))
                .any(|part| matches!(part, "button" | ".button" | ".small" | ".compact" | ".secondary" | ".small.button"));
            assert!(!(names_a_button && body.contains("height:")), "{file}: {selector} sizes the kit's Button");
        }
    }

    let sheets = [
        ("operations/views/attention_page.css", include_str!("operations/views/attention_page.css"), ".open"),
        ("views/live_status.css", include_str!("views/live_status.css"), ".reload"),
        ("projections/views/detail_sheet.css", include_str!("projections/views/detail_sheet.css"), ".close"),
        ("views/policy_sheet.css", include_str!("views/policy_sheet.css"), ".close"),
        ("catalog/views/item_page.css", include_str!("catalog/views/item_page.css"), ".link"),
    ];
    for (file, css, selector) in sheets {
        let phone = css.split("@media").skip(1).any(|block| {
            let (query, rules) = block.split_once('{').unwrap_or((block, ""));
            query.contains("not (--wide)")
                && rules.split('}').next().is_some_and(|rule| {
                    rule.split(['{', ',']).any(|s| s.trim() == selector) && rule.contains("height: var(--control-height-sm)")
                })
        });
        assert!(phone, "{file}: {selector} has no 44px rule below the wide breakpoint");
    }
}

#[tokio::test]
async fn the_catalog_is_an_area_with_its_own_guard_and_stylesheet() {
    let pilot = Pilot::new().await;
    let (status, headers, _) = pilot.send(get("/catalog/dimensions/dim_seed", None)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert_eq!(
        headers[header::LOCATION],
        "/access/sign-in?returnTo=%2Fcatalog%2Fdimensions&workspaceReturnTo=%2Fcatalog%2Fdimensions%2Fdim_seed"
    );
    let (status, _, _) = pilot.send(get("/catalog/dimensions", Some("reader"))).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "catalog.view is needed to read");
    let (status, _, _) = pilot.send(get("/catalog/dimensions", Some("catalog-reader"))).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, _) = pilot.send(post_as("catalog-reader", "/catalog/dimensions", "key=size", true)).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "catalog.manage is needed to write");
    let (status, _, _) = pilot.send(get("/commerce/postage-policies", Some("catalog-reader"))).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "the postage area keeps its own permission");
    assert!(pilot.catalog_writes().is_empty(), "a refused write reaches no handler");
    let (status, headers, _) = pilot.send(get("/catalog", Some("staff"))).await;
    assert_eq!(
        (status, &headers[header::LOCATION]),
        (StatusCode::SEE_OTHER, &"/catalog/dimensions".parse::<header::HeaderValue>().unwrap())
    );

    // Each area owns its standalone stylesheet. Shared kit components may make the asset server
    // emit a combined stylesheet for more than one area, so only the standalone cross-area link is
    // forbidden here.
    let (_, _, catalog) = pilot.send(get("/catalog/dimensions", Some("staff"))).await;
    let (_, _, postage) = pilot.send(get("/commerce/postage-policies", Some("staff"))).await;
    assert!(catalog.contains("sections/catalog.css") && !catalog.contains("sections/commerce/postage-policies.css"), "{catalog}");
    assert!(postage.contains("sections/commerce/postage-policies.css") && !postage.contains("sections/catalog.css"), "{postage}");
    let section = pilot.stylesheet(&catalog, "sections/catalog.css").await.unwrap();
    let shared = pilot.stylesheet(&catalog, "components").await.unwrap();
    assert!(section.contains(".list-page__table") && section.contains(".catalog-dialog__form"), "{section}");
    assert!(!section.contains(".policy-table__"), "{section}");
    assert!(!shared.contains(".list-page__") && !shared.contains(".policy-table__"), "{shared}");
    assert!(shared.contains(".nav-bar__bar") && shared.contains(".admin-nav__account"), "the frame is shared: {shared}");
}

#[tokio::test]
async fn the_top_bar_is_the_kits_with_the_pages_section_current() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/dimensions", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let bar = &html[html.find("<header").unwrap()..html.find("</header>").unwrap()];
    // The kit's bar, which gives its links a row of their own on a phone.
    assert!(bar.starts_with(r#"<header class="nav-bar__bar admin-nav__top">"#), "{bar}");
    assert!(bar.contains(r#"<nav class="nav-bar__sections""#), "{bar}");
    // The catalog's section is current (the kit draws it from `aria-current="page"`), marked by
    // Corten so the runtime moves the mark after a client navigation; the others are not.
    assert!(bar.contains(r#"href="/catalog" data-nav="section" data-nav-group=""#), "{bar}");
    assert_eq!(bar.matches(r#"aria-current="page""#).count(), 1, "{bar}");
    assert!(
        bar[bar.find(r#"href="/catalog""#).unwrap()..].split('>').next().unwrap().contains(r#"aria-current="page""#),
        "{bar}"
    );
    assert!(bar.contains(r#"href="/commerce" data-nav="section""#), "{bar}");
    assert!(!html.contains("data-nav-path"), "no hand marks left: {html}");
    // The account menu is corten-ui's MenuButton, named as admin-web's is.
    assert!(bar.contains(r#"<div class="nav-bar__actions"><div class="admin-nav__account"><div"#), "{bar}");
    assert!(
        bar.contains(r#"aria-haspopup="menu""#) && bar.contains(r#"role="menu" aria-labelledby="account-menu-button""#),
        "{bar}"
    );
    assert!(bar.contains(r#"<span class="visually-hidden__visually-hidden">Account menu</span>"#), "{bar}");
    assert!(bar.contains(r#"<a role="menuitem" class="admin-nav__item" href="/access/sessions">Sessions</a>"#), "{bar}");
    assert!(bar.contains(r#"<button type="submit" role="menuitem""#), "{bar}");
}

/// admin-web's shell at each width (`AdminShell`): the rail, the section bar with its Sections sheet
/// and current-section trail, and the phone's bottom bar with More, each drawn from one nav, so a
/// page is current in every copy; all of it inside the element a navigation replaces.
#[tokio::test]
async fn the_section_pages_are_a_rail_a_section_bar_a_sheet_and_a_phone_bar() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/integrations", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let pages = &html[html.find(r#"id="section-nav""#).unwrap()..html.find("<main ").unwrap()];
    // The rail is first, so a link to a page is the rail's before any other copy.
    assert!(pages.find(r#"<nav class="admin-nav__side""#).unwrap() < pages.find("data-admin-section-bar").unwrap(), "{pages}");
    // The trail: the group, then the page.
    assert!(
        pages.contains(
            r#"<nav class="admin-nav__trail" aria-label="Current section"><ol><li><span>Integrations</span></li><li><span aria-current="page">Import</span></li></ol></nav>"#
        ),
        "{pages}"
    );
    assert!(pages.contains(r#"command="show-modal" commandfor="admin-sections">Sections</button>"#), "{pages}");
    assert!(pages.contains(r#"id="admin-sections" aria-labelledby="admin-sections-title" closedby="any""#), "{pages}");
    assert!(pages.contains(r#"<h2 id="admin-sections-title">Sections</h2>"#), "{pages}");
    // A client navigation patches the pages in place, so the sheet and More close themselves when
    // one of their links is followed, or they would stay open over the next page.
    let sheet = &pages[pages.find(r#"id="admin-sections""#).unwrap()..];
    let sheet = &sheet[..sheet.find('>').unwrap()];
    assert!(sheet.contains("click:section_nav.followed("), "{sheet}");
    let list = &pages[pages.find(r#"id="admin-more""#).unwrap()..];
    let list = &list[..list.find('>').unwrap()];
    assert!(list.contains("click:section_nav.picked("), "{list}");
    // The phone bar: the first two pages and the current one, the rest under More.
    let bottom = &pages[pages.find("data-admin-bottom-nav").unwrap()..];
    let (shown, more) = bottom.split_at(bottom.find(r#"popovertarget="admin-more""#).unwrap());
    assert!(shown.contains(r#"href="/catalog/dimensions""#) && shown.contains(r#"href="/catalog/fields""#), "{shown}");
    assert!(!shown.contains(r#"href="/catalog/components""#), "{shown}");
    assert!(
        more.contains(
            r#"<ul class="admin-nav__more motion__pop" id="admin-more" popover data-on='click:section_nav.picked($e,$t)'>"#
        ) && more.contains(r#"href="/catalog/components""#),
        "{more}"
    );
    // Import is current in the rail, the sheet and the phone bar.
    assert_eq!(pages.matches(r#"href="/catalog/integrations" data-nav="section""#).count(), 3, "{pages}");
    let marked = pages.matches(r#"href="/catalog/integrations" data-nav="section" data-nav-group=""#).count();
    assert_eq!(marked, 3, "{pages}");
    assert_eq!(pages.matches(r#"aria-current="page""#).count(), 4, "three links and the trail: {pages}");
    // The home has none of it.
    let (_, _, home) = pilot.send(get("/", Some("staff"))).await;
    assert!(!home.contains("data-admin-section-bar") && !home.contains("data-admin-bottom-nav"), "{home}");
}

#[tokio::test]
async fn the_home_lists_the_sections_the_viewer_may_open_and_sends_one_with_one_straight_there() {
    let pilot = Pilot::new().await;
    let location = |headers: &HeaderMap| headers[header::LOCATION].to_str().unwrap().to_owned();
    // Catalog and Commerce, in admin-web's order, each a card whose Open is the pilot's section home.
    let (status, _, html) = pilot.send(get("/", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains(r#"<h1 class="page-title__page-title">Admin sections</h1>"#), "{html}");
    let main = &html[html.find("<main ").unwrap()..];
    let (catalog, commerce) = (main.find(r#"href="/catalog""#).unwrap(), main.find(r#"href="/commerce""#).unwrap());
    assert!(catalog < commerce, "{main}");
    assert!(
        main.contains(r#"aria-describedby="home-catalog""#)
            && main.contains(r#"id="home-commerce" class="page-title__part-title">Commerce</h2>"#),
        "{main}"
    );
    assert!(
        !main.contains(r#"href="/access""#) && !main.contains(r#"href="/platform""#),
        "only what the viewer may open: {main}"
    );
    // admin-web's root shell: the bar, and no section's pages under it.
    assert!(!html.contains("admin-nav__side"), "no section nav on the home: {html}");
    let bar = &html[html.find("<header").unwrap()..html.find("</header>").unwrap()];
    assert!(bar.contains(r#"<a class="nav-bar__brand" href="/">"#), "the brand is the pilot's home: {bar}");
    // One section: straight to it, as admin-web's loader does.
    let (status, headers, _) = pilot.send(get("/", Some("ops"))).await;
    assert_eq!((status, location(&headers).as_str()), (StatusCode::SEE_OTHER, "/platform"));
    // None: the page says so, with no cards.
    let (status, _, html) = pilot.send(get("/", Some("reader"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("No admin sections available") && !html.contains("Admin sections</h1>"), "{html}");
    let main = &html[html.find("<main").unwrap()..html.find("</main>").unwrap()];
    assert!(
        main.contains(r#"<form method="post" action="/access/sign-out" data-patch>"#) && main.contains("Sign out"),
        "the way to another account: {main}"
    );
    // Someone not signed in signs in first.
    let (status, headers, _) = pilot.send(get("/", None)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert!(location(&headers).contains("sign-in"), "{headers:?}");
}

#[tokio::test]
async fn a_section_home_opens_its_first_page_the_viewer_may_see() {
    let pilot = Pilot::new().await;
    let location = |headers: &HeaderMap| headers[header::LOCATION].to_str().unwrap().to_owned();
    // Commerce's first entry this viewer may see, in its nav's order.
    let (status, headers, _) = pilot.send(get("/commerce", Some("staff"))).await;
    assert_eq!((status, location(&headers).as_str()), (StatusCode::SEE_OTHER, "/commerce/postage-policies"));
    let (status, headers, _) = pilot.send(get("/commerce", Some("intake-viewer"))).await;
    assert_eq!((status, location(&headers).as_str()), (StatusCode::SEE_OTHER, "/commerce/return-intake"));
    let (status, headers, _) = pilot.send(get("/support", Some("support-agent"))).await;
    assert_eq!((status, location(&headers).as_str()), (StatusCode::SEE_OTHER, "/support/requests"));
    let (status, headers, _) = pilot.send(get("/platform", Some("ops"))).await;
    assert_eq!((status, location(&headers).as_str()), (StatusCode::SEE_OTHER, "/platform/operations-attention"));
    let (status, headers, _) = pilot.send(get("/growth", Some("growth-viewer"))).await;
    assert_eq!((status, location(&headers).as_str()), (StatusCode::SEE_OTHER, "/growth/waitlist"));
    // A section with nothing the viewer may see is refused, as admin-web's is.
    let (status, _, _) = pilot.send(get("/growth", Some("staff"))).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    // Someone not signed in signs in first.
    let (status, headers, _) = pilot.send(get("/support", None)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert!(location(&headers).contains("sign-in"), "{headers:?}");
}

#[tokio::test]
async fn the_section_nav_marks_the_entry_that_holds_the_page() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/dimensions/dim_seed", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let side = &html[html.find(r#"<nav class="admin-nav__side""#).unwrap()..];
    let side = &side[..side.find("</nav>").unwrap()];
    let tag = |href: &str| side[side.find(&format!(r#"href="{href}""#)).unwrap()..].split('>').next().unwrap().to_owned();
    assert!(tag("/catalog/dimensions").contains(r#"aria-current="page""#), "{side}");
    assert!(tag("/catalog/dimensions").contains(r#"data-nav-group=""#), "{side}");
    assert!(!tag("/catalog/fields").contains("aria-current"), "{side}");
    assert_eq!(side.matches(r#"aria-current="page""#).count(), 1, "{side}");
}

/// The section's pages are the layout's element marked `page`, beside `<main>`: a navigation's
/// answer carries it, so one from Catalog to Commerce draws Commerce's, not the ones the first
/// page had.
#[tokio::test]
async fn a_navigation_into_another_section_draws_that_sections_pages() {
    let pilot = Pilot::new().await;
    let mut req = get("/commerce/postage-policies", Some("staff"));
    req.headers_mut().insert("corten", header::HeaderValue::from_static("nav"));
    let (status, _, body) = pilot.send(req).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(!body.contains("<header class=\"nav-bar__bar"), "a navigation's answer has no top bar: {body}");
    let side = &body[body.find(r#"aria-label="Commerce pages""#).expect("the section's pages")..];
    assert!(body.contains(r#"<nav class="admin-nav__side" aria-label="Commerce pages">"#), "{body}");
    assert!(marks_current(side, "/commerce/postage-policies") && !side.contains(r#"href="/catalog/dimensions""#), "{side}");
    // A whole document draws them beside <main>, after the bar and before the page.
    let (_, _, html) = pilot.send(get("/commerce/postage-policies", Some("staff"))).await;
    let (nav, main) = (html.find(r#"aria-label="Commerce pages""#).expect("the section's pages"), html.find("<main ").unwrap());
    let inside = &html[main..];
    let inside = &inside[inside.find('>').unwrap() + 1..];
    assert!(nav < main && !inside.starts_with(r#"<nav class="admin-nav__side""#), "{html}");
}

#[tokio::test]
async fn the_list_asks_the_api_as_admin_web_does_and_pages() {
    let pilot = Pilot::new().await;
    let (status, _, html) =
        pilot.send(get("/catalog/dimensions?search=cond&status=active&value_kind=&page=2", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK);
    let calls = pilot.catalog_calls();
    assert_eq!(calls[0].path, "/api/catalog/dimensions?search=cond&status=active&limit=50&offset=50", "{calls:?}");
    assert_eq!(calls[0].headers["chase-sets-read-target-context"], "catalog");
    assert!(
        html.contains(r#"<a class="button__button button__outline button__sm" href="/catalog/dimensions/dim_seed">View</a>"#),
        "{html}"
    );
    assert!(html.contains(r#"href="/catalog/dimensions?search=cond&amp;status=active" rel="prev""#), "{html}");
    assert!(html.contains(r#"href="/catalog/dimensions?search=cond&amp;status=active&amp;page=3" rel="next""#), "{html}");
    assert!(html.contains("Page 2 of 3"), "{html}");
    assert!(html.contains(r#"<option value="active" selected>Active</option>"#), "the filter shows its value: {html}");
    assert!(marks_current(&html, "/catalog/dimensions"), "the catalog's own nav: {html}");
    assert!(html.contains(r#"href="/catalog/fields""#), "{html}");
}

/// Where a create sent the browser: the new record's own page, with the write's receipt.
fn created(headers: &HeaderMap, page: &str) -> String {
    let to = headers["corten-location"].to_str().unwrap().to_owned();
    assert!(to.starts_with(&format!("{page}?afterWrite=")) && to.ends_with("&done=created"), "{to}");
    to
}

#[tokio::test]
async fn a_create_sends_its_drawn_id_and_opens_the_new_record_with_the_receipt_and_the_toast() {
    let pilot = Pilot::new().await;
    let body = "dimension_id=dim_01JZ&key=size&name=+Size+&description=&value_kind=ordered&option_matching=or-better";
    let (status, headers, _) = pilot.send(post("/catalog/dimensions?status=active", body, true)).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let to = created(&headers, "/catalog/dimensions/dim_01JZ");
    let sent = pilot.catalog_writes().remove(0);
    assert_eq!((sent.method, sent.path.as_str()), (Method::POST, "/api/catalog/dimensions"));
    assert_eq!(
        serde_json::from_str::<Value>(&sent.body).unwrap(),
        json!({ "dimensionId": "dim_01JZ", "key": "size", "valueKind": "ordered", "optionMatching": "or-better",
                "name": { "defaultLocale": "en", "values": { "en": "Size" } },
                "description": { "defaultLocale": "en", "values": {} } })
    );
    let (status, _, html) = pilot.send(get(&to, Some("staff"))).await;
    assert_eq!(status, StatusCode::OK);
    assert!(html.contains(r#"<div id="ui-toast">Dimension created</div>"#), "{html}");
    let calls = pilot.catalog_calls();
    let read = calls.iter().rfind(|call| call.path == "/api/catalog/dimensions/dim_01JZ").unwrap();
    assert!(read.headers.contains_key("chase-sets-read-after-write"), "{calls:?}");
}

#[tokio::test]
async fn a_refused_create_comes_back_in_its_dialog() {
    let pilot = Pilot::new().await;
    let body = "dimension_id=dim_01JZ&key=taken&name=Size&description=&value_kind=ordered";
    let (status, headers, html) = pilot.send(post("/catalog/dimensions", body, true)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(headers.contains_key("corten-patch"));
    assert!(html.starts_with(r#"<form class="catalog-dialog__form" id="catalog-create""#), "{html}");
    assert!(html.contains("A dimension with this key already exists.") && html.contains(r#"value="dim_01JZ""#), "{html}");
    // Without JavaScript: the page, with the dialog open on the same form.
    let (status, _, html) = pilot.send(post("/catalog/dimensions", body, false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.contains(r#"id="catalog-create-dialog" aria-labelledby="catalog-create-dialog-title" open"#), "{html}");
    assert!(html.contains("A dimension with this key already exists."), "{html}");
}

#[tokio::test]
async fn a_dimension_shows_its_options_and_the_changes_its_status_allows() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/dimensions/dim_seed", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK);
    assert!(html.contains(r#"<h1 class="page-title__page-title detail-page__apart">Condition</h1>"#), "{html}");
    assert!(html.contains(r#"command="show-modal" commandfor="catalog-lifecycle-deprecate">Deprecate</button>"#), "{html}");
    assert!(
        html.contains(r#"id="catalog-lifecycle-deprecate" role="alertdialog""#),
        "the confirmation is an alertdialog: {html}"
    );
    assert!(!html.contains(r#"value="activate""#), "an active dimension is not activated: {html}");
    assert!(html.contains("2 options") && html.contains(">NM<") && html.contains(">2.5<"), "{html}");
    assert!(html.contains(r#"name="action" value="deprecate">Deprecate</button>"#), "the active option: {html}");
    assert!(html.contains(r#"name="action" value="reactivate">Reactivate</button>"#), "the deprecated one: {html}");
    assert!(html.contains(r#"value="chc_a, chc_b""#), "the reorder form starts from the order: {html}");
    assert!(html.contains(r#"name="label_locale" value="fr""#), "an option's edit form has its labels: {html}");
    assert!(html.contains("<dt>Option Matching</dt><dd>Or better</dd>"), "{html}");
    let edit = &html[html.find(r#"id="catalog-edit""#).expect("the edit form")..];
    assert!(edit.contains(r#"<select name="option_matching""#), "{edit}");
    assert!(edit.contains(r#"<option value="or-better" selected>Or better</option>"#), "the edit form starts from it: {edit}");
    assert!(edit.contains("Or better lets a want for one option also accept every option listed before it."), "{edit}");

    let (status, _, _) = pilot.send(get("/catalog/dimensions/dim_missing", Some("staff"))).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _, html) =
        pilot.send(get(&format!("/catalog/dimensions/dim_pending?afterWrite={}", fresh_receipt()), Some("staff"))).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "the write is not readable yet");
    assert!(html.contains("Your change is saved") && html.contains(READS_AGAIN), "{html}");
}

#[tokio::test]
async fn an_edit_sends_its_option_matching_and_an_unordered_dimension_matches_exactly() {
    let pilot = Pilot::new().await;
    let form = |kind: &str, matching: &str| {
        format!("key=condition&name=Condition&description=&value_kind={kind}&option_matching={matching}")
    };
    for (kind, matching, sent) in
        [("numeric", "or-better", "or-better"), ("ordered", "exact", "exact"), ("unordered", "or-better", "exact")]
    {
        let (status, _, _) = pilot.send(post("/catalog/dimensions/dim_seed/edit", &form(kind, matching), true)).await;
        assert_eq!(status, StatusCode::NO_CONTENT, "{kind} {matching}");
        let write = pilot.catalog_writes().pop().unwrap();
        assert_eq!((write.method, write.path.as_str()), (Method::PUT, "/api/catalog/dimensions/dim_seed"));
        let body = serde_json::from_str::<Value>(&write.body).unwrap();
        assert_eq!((body["valueKind"].as_str(), body["optionMatching"].as_str()), (Some(kind), Some(sent)), "{body}");
    }
    // A dimension recorded before the choice reads as Exact.
    let mut old = dimension("dim_old", "active");
    old.as_object_mut().unwrap().remove("option_matching");
    let old: crate::catalog::api::Dimension = serde_json::from_value(old).unwrap();
    assert_eq!(old.option_matching, "exact");
}

#[tokio::test]
async fn lifecycle_changes_go_to_their_api_routes_and_a_refusal_is_the_forms_message() {
    let pilot = Pilot::new().await;
    let (status, headers, _) =
        pilot.send(post("/catalog/dimensions/dim_seed/lifecycle", "action=deprecate&status=active", true)).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let to = headers["corten-location"].to_str().unwrap();
    assert!(to.starts_with("/catalog/dimensions/dim_seed?afterWrite=") && to.ends_with("&done=deprecated"), "{to}");
    let sent = pilot.catalog_writes().remove(0);
    assert_eq!((sent.path.as_str(), sent.body.as_str()), ("/api/catalog/dimensions/dim_seed/deprecate", ""));
    let (_, _, html) = pilot.send(get(to, Some("staff"))).await;
    assert!(html.contains(r#"<div id="ui-toast">Dimension deprecated.</div>"#), "{html}");

    let (status, _, html) =
        pilot.send(post("/catalog/dimensions/dim_seed/lifecycle", "action=archive&status=deprecated", true)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.starts_with(r#"<form class="detail-page__lifecycle" id="catalog-lifecycle""#), "{html}");
    assert!(html.contains("Only a deprecated dimension can be archived."), "{html}");
    // Without a script the whole page is drawn again, and the browser goes to the refusal in it.
    let (_, _, html) =
        pilot.send(post("/catalog/dimensions/dim_seed/lifecycle", "action=archive&status=deprecated", false)).await;
    let (_, refusal) = html.split_once(r#"<div tabindex="-1" autofocus>"#).unwrap_or_else(|| panic!("{html}"));
    assert!(refusal.split("</div>").next().unwrap().contains("Only a deprecated dimension can be archived."), "{html}");

    let writes = pilot.catalog_writes().len();
    let (status, _, html) = pilot.send(post("/catalog/dimensions/dim_seed/lifecycle", "action=delete&status=active", true)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.contains("This action is not available here."), "{html}");
    assert_eq!(pilot.catalog_writes().len(), writes, "an action the form does not offer is not sent");
}

#[tokio::test]
async fn options_are_added_revised_retired_and_reordered() {
    let pilot = Pilot::new().await;
    // Add Label draws the form again with a row more, and writes nothing.
    let rows = "code=nm&numeric_value=&label_locale=en&label_value=Near+mint";
    let (status, headers, html) =
        pilot.send(post("/catalog/dimensions/dim_seed", &format!("option_id=chc_x&{rows}&relabel=add"), true)).await;
    assert_eq!((status, headers.contains_key("corten-patch")), (StatusCode::OK, true));
    assert_eq!(html.matches(r#"name="label_locale""#).count(), 2, "{html}");
    assert!(html.contains(r#"value="Near mint""#), "{html}");
    assert!(pilot.catalog_writes().is_empty());
    let (status, _, html) =
        pilot.send(post("/catalog/dimensions/dim_seed", &format!("option_id=chc_x&{rows}&relabel=add"), false)).await;
    assert_eq!(status, StatusCode::OK);
    assert!(html.contains(r#"id="catalog-add-option-dialog" aria-labelledby="catalog-add-option-dialog-title" open"#), "{html}");
    // An option's edit draws its form again the same way, at an address whose GET is the page with
    // that option's dialog open (a reload of the redraw lands there).
    let edit = format!("{rows}&relabel=add");
    let (status, headers, html) = pilot.send(post("/catalog/dimensions/dim_seed/options/chc_a", &edit, true)).await;
    assert_eq!((status, headers.contains_key("corten-patch")), (StatusCode::OK, true));
    assert_eq!(html.matches(r#"name="label_locale""#).count(), 2, "{html}");
    let (status, _, html) = pilot.send(post("/catalog/dimensions/dim_seed/options/chc_a", &edit, false)).await;
    assert_eq!(status, StatusCode::OK);
    assert!(html.contains(r#"aria-labelledby="option-dialog-chc_a-title" open"#), "{html}");
    let (status, _, html) = pilot.send(get("/catalog/dimensions/dim_seed/options/chc_a", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK);
    assert!(html.contains(r#"aria-labelledby="option-dialog-chc_a-title" open"#), "{html}");
    assert!(!html.contains(r#"aria-labelledby="option-dialog-chc_b-title" open"#), "{html}");
    assert!(pilot.catalog_writes().is_empty());

    // A number that does not parse is the pilot's own check.
    let (status, _, html) =
        pilot.send(post("/catalog/dimensions/dim_seed", "option_id=chc_x&code=nm&numeric_value=two", true)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.contains(r#"id="catalog-add-option-numeric_value-error""#), "{html}");
    assert!(pilot.catalog_writes().is_empty());

    let posts = [
        (
            "/catalog/dimensions/dim_seed",
            format!("option_id=chc_x&{}", rows.replace("numeric_value=", "numeric_value=3")),
            "option_added",
        ),
        ("/catalog/dimensions/dim_seed/options/chc_a", rows.to_owned(), "option_revised"),
        ("/catalog/dimensions/dim_seed/options/chc_a/lifecycle", "action=deprecate&status=active".into(), "option_deprecated"),
        (
            "/catalog/dimensions/dim_seed/options/chc_b/lifecycle",
            "action=reactivate&status=deprecated".into(),
            "option_reactivated",
        ),
        ("/catalog/dimensions/dim_seed/options/order", "option_ids=chc_b%2C+chc_a%2C".into(), "reordered"),
    ];
    for (uri, body, done) in &posts {
        let (status, headers, _) = pilot.send(post(uri, body, true)).await;
        assert_eq!(status, StatusCode::NO_CONTENT, "{uri}");
        assert!(headers["corten-location"].to_str().unwrap().ends_with(&format!("&done={done}")), "{uri}: {headers:?}");
    }
    let sent: Vec<(Method, String, String)> = pilot.catalog_writes().into_iter().map(|c| (c.method, c.path, c.body)).collect();
    let label = json!({ "defaultLocale": "en", "values": { "en": "Near mint" } });
    assert_eq!((&sent[0].0, sent[0].1.as_str()), (&Method::POST, "/api/catalog/dimensions/dim_seed/options"));
    assert_eq!(
        serde_json::from_str::<Value>(&sent[0].2).unwrap(),
        json!({ "optionId": "chc_x", "code": "nm", "label": label, "numericValue": 3.0 })
    );
    assert_eq!((&sent[1].0, sent[1].1.as_str()), (&Method::PUT, "/api/catalog/dimensions/dim_seed/options/chc_a"));
    assert_eq!(serde_json::from_str::<Value>(&sent[1].2).unwrap(), json!({ "code": "nm", "label": label }));
    assert_eq!(sent[2].1, "/api/catalog/dimensions/dim_seed/options/chc_a/deprecate");
    assert_eq!(sent[3].1, "/api/catalog/dimensions/dim_seed/options/chc_b/reactivate");
    assert_eq!((&sent[4].0, sent[4].1.as_str()), (&Method::PUT, "/api/catalog/dimensions/dim_seed/options/order"));
    assert_eq!(serde_json::from_str::<Value>(&sent[4].2).unwrap(), json!({ "optionIds": ["chc_b", "chc_a"] }));
}

/// The edit form of option `chc_ten` as its page draws it, for an option read with `code`.
fn grade_ten(code: &str) -> String {
    let label = json!({ "defaultLocale": "en", "values": { "en": "10", "fr": "fr" } });
    let rule = json!([{ "dimensionId": "dim_grader", "optionIds": ["chc_psa", "chc_bgs"] }]);
    let seen = json!({ "code": code, "label": label, "numericValue": 2.5, "appliesWhen": rule }).to_string();
    let seen = crate::api::segment(&seen);
    format!("code=10&numeric_value=2.5&label_locale=en&label_value=10&seen={seen}")
}

#[tokio::test]
async fn a_dimension_says_when_each_option_applies() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/dimensions/dim_grade", Some("catalog-reader"))).await;
    assert_eq!(status, StatusCode::OK);
    assert!(html.contains("Applies only when Grading Company is PSA or BGS<"), "{html}");
    assert!(html.contains("Applies only when Grading Company is SGC and dim_missing is chc_lost<"), "{html}");
    assert!(html.contains("Always applies<"), "{html}");
    let form = &html[html.find(r#"action="/catalog/dimensions/dim_grade/options/chc_ten""#).unwrap()..];
    let form = &form[..form.find("</form>").unwrap()];
    let boxed = |option: &str| form.contains(&format!(r#"name="rule_option" value="dim_grader={option}""#));
    let checked = |option: &str| form.contains(&format!(r#"name="rule_option" value="dim_grader={option}" checked"#));
    assert!(checked("chc_psa") && checked("chc_bgs"), "{form}");
    assert!(boxed("chc_cgc") && !checked("chc_cgc"), "{form}");
    assert!(!boxed("chc_sgc"), "a deprecated option is not offered: {form}");
    assert!(html.contains(r#"value="dim_grader=chc_sgc" checked"#), "but one that a rule names stays: {html}");
    assert!(form.contains(r#"<input type="hidden" name="seen" value="{"#), "{form}");
    assert!(!form.contains("Nothing is saved yet."), "{form}");
}

#[tokio::test]
async fn a_rule_is_set_changed_and_lifted_and_told_of_before_it_takes_combinations_away() {
    let pilot = Pilot::new().await;
    let (ten, at) = (grade_ten("10"), "/catalog/dimensions/dim_grade/options/chc_ten");
    let bodies =
        || -> Vec<Value> { pilot.catalog_writes().iter().map(|write| serde_json::from_str(&write.body).unwrap()).collect() };
    // One more dimension, by its button or with Save, comes back with its options to check.
    for button in ["&rerule=add", ""] {
        let add = format!("option_id=chc_x&code=8&label_locale=en&label_value=8&rule_add=dim_grader{button}");
        let (status, headers, html) = pilot.send(post("/catalog/dimensions/dim_grade", &add, true)).await;
        assert_eq!((status, headers.contains_key("corten-patch")), (StatusCode::OK, true));
        assert!(html.contains("<legend>Grading Company</legend>"), "{html}");
        assert!(html.contains(r#"name="rule_option" value="dim_grader=chc_psa""#), "{html}");
    }
    let (_, _, html) = pilot.send(post(at, &format!("{ten}&rule_dimension=dim_grader&rerule=dim_grader"), true)).await;
    assert!(!html.contains("<legend>Grading Company</legend>") && html.contains("Always applies"), "{html}");
    assert!(bodies().is_empty());

    // A new option has no combinations to take away.
    let add = "option_id=chc_x&code=8&rule_dimension=dim_grader&rule_option=dim_grader%3Dchc_psa";
    let (status, _, _) = pilot.send(post("/catalog/dimensions/dim_grade", add, true)).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let psa = json!([{ "dimensionId": "dim_grader", "optionIds": ["chc_psa"] }]);
    assert_eq!(bodies()[0]["appliesWhen"], psa);

    // A narrower rule says what it does first, with and without a script, and then is saved.
    let narrower = format!("{ten}&rule_dimension=dim_grader&rule_option=dim_grader%3Dchc_psa");
    for script in [true, false] {
        let (status, _, html) = pilot.send(post(at, &narrower, script)).await;
        assert_eq!(status, StatusCode::OK);
        assert!(html.contains("People can no longer add, list or buy the combinations this removes"), "{html}");
        assert!(html.contains(">Save narrower rule</button>"), "{html}");
    }
    assert_eq!(bodies().len(), 1, "nothing is saved before it is told");
    let told = format!("{narrower}&told={}", crate::api::segment(&psa.to_string()));
    let (status, headers, _) = pilot.send(post(at, &told, true)).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(headers["corten-location"].to_str().unwrap().ends_with("&done=option_revised"));
    assert_eq!(bodies()[1]["appliesWhen"], psa);
    assert_eq!(bodies()[1]["expected"]["appliesWhen"][0]["optionIds"], json!(["chc_psa", "chc_bgs"]));

    // Lifting it takes nothing away.
    let (status, _, _) = pilot.send(post(at, &ten, true)).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(bodies()[2]["appliesWhen"], json!([]));
}

#[tokio::test]
async fn a_rule_the_api_refuses_or_someone_else_changed_is_not_saved() {
    let pilot = Pilot::new().await;
    let at = "/catalog/dimensions/dim_grade/options/chc_ten";
    let (status, _, _) = pilot.send(post_as("catalog-reader", at, &grade_ten("10"), true)).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(pilot.catalog_writes().is_empty(), "catalog.manage is needed to change a rule");

    let own = "&rule_dimension=dim_grade&rule_option=dim_grade%3Dchc_nine";
    let told = crate::api::segment(r#"[{"dimensionId":"dim_grade","optionIds":["chc_nine"]}]"#);
    let (status, _, html) = pilot.send(post(at, &format!("{}{own}&told={told}", grade_ten("10")), true)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.contains("Option applicability cannot depend on the option&#39;s own dimension."), "{html}");

    // The form comes back with what the option says now, and is sent once.
    let writes = pilot.catalog_writes().len();
    for script in [true, false] {
        let (status, _, html) = pilot.send(post(at, &grade_ten("was 10"), script)).await;
        assert_eq!(status, StatusCode::CONFLICT, "{html}");
        assert!(html.contains("Someone else changed this option after you opened it, so nothing was saved."), "{html}");
        assert!(html.contains(r#"name="rule_option" value="dim_grader=chc_bgs" checked"#), "{html}");
        assert!(!html.contains("was 10"), "{html}");
    }
    assert_eq!(pilot.catalog_writes().len(), writes + 2);
}

#[tokio::test]
async fn fields_are_created_configured_and_activated() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/fields?filterable=true", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(pilot.catalog_calls()[0].path, "/api/catalog/fields?filterable=true&limit=50&offset=0");
    assert!(html.contains(r#"href="/catalog/fields/fld_seed">View</a>"#), "{html}");

    let body = "field_id=fld_01JZ&key=language&name=Language&description=&value_type=string&filterable=on&sortable=on";
    let (status, headers, _) = pilot.send(post("/catalog/fields", body, true)).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    created(&headers, "/catalog/fields/fld_01JZ");
    let (status, _, _) =
        pilot.send(post("/catalog/fields/fld_seed/edit", "key=language&name=Language&value_type=number", false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER, "without JavaScript a write is a redirect");
    let (status, _, _) = pilot.send(post("/catalog/fields/fld_seed/lifecycle", "action=activate&status=draft", true)).await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    let sent = pilot.catalog_writes();
    let behavior = |i: usize| serde_json::from_str::<Value>(&sent[i].body).unwrap()["behavior"].clone();
    assert_eq!(behavior(0), json!({ "filterable": true, "searchable": false, "sortable": true }));
    assert_eq!(serde_json::from_str::<Value>(&sent[0].body).unwrap()["fieldId"], "fld_01JZ");
    assert_eq!((&sent[1].method, sent[1].path.as_str()), (&Method::PUT, "/api/catalog/fields/fld_seed"));
    assert_eq!(behavior(1), json!({ "filterable": false, "searchable": false, "sortable": false }));
    assert_eq!(sent[2].path, "/api/catalog/fields/fld_seed/activate");

    let (_, _, html) = pilot.send(get("/catalog/fields/fld_seed", Some("staff"))).await;
    assert!(html.contains("<dt>Filterable</dt>") && html.contains("<dd>Yes</dd>") && html.contains("<dd>No</dd>"), "{html}");
    assert!(html.contains(r#"name="action" value="activate">Activate</button>"#), "a draft is activated: {html}");
    assert!(html.contains(r#"name="filterable" checked"#), "the configure form starts from the field: {html}");
}

#[tokio::test]
async fn categories_are_created_revised_and_published_not_activated() {
    let pilot = Pilot::new().await;
    let (status, _, html) =
        pilot.send(get("/catalog/categories?hierarchy=child&parent_category_id=ctg_root", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        pilot.catalog_calls()[0].path,
        "/api/catalog/categories?parentCategoryId=ctg_root&hierarchy=child&limit=50&offset=0"
    );
    assert!(html.contains(r#"href="/catalog/categories/ctg_seed">View</a>"#), "{html}");
    assert!(html.contains(&labelled_cell("Parent", "Energy types")), "a child shows its parent's name: {html}");
    assert!(html.contains(r#"<option value="child" selected>Child Categories</option>"#), "{html}");

    // A create leaves an empty parent out; an edit sends it as null (a root category).
    let body = "category_id=ctg_01JZ&key=fire&name=Fire&description=&parent_category_id=&display_order=2";
    let (status, headers, _) = pilot.send(post("/catalog/categories", body, true)).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    created(&headers, "/catalog/categories/ctg_01JZ");
    let body = "key=fire&name=Fire&description=&parent_category_id=&display_order=next";
    let (status, _, _) = pilot.send(post("/catalog/categories/ctg_seed/edit", body, false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER, "without JavaScript a write is a redirect");
    let (status, _, _) = pilot.send(post("/catalog/categories/ctg_seed/lifecycle", "action=publish&status=draft", true)).await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    let sent = pilot.catalog_writes();
    let body = |i: usize| serde_json::from_str::<Value>(&sent[i].body).unwrap();
    assert_eq!((&sent[0].method, sent[0].path.as_str()), (&Method::POST, "/api/catalog/categories"));
    assert_eq!((body(0)["categoryId"].clone(), body(0)["displayOrder"].clone()), (json!("ctg_01JZ"), json!(2)));
    assert!(body(0).get("parentCategoryId").is_none(), "{:?}", body(0));
    assert_eq!((&sent[1].method, sent[1].path.as_str()), (&Method::PUT, "/api/catalog/categories/ctg_seed"));
    assert_eq!((body(1)["parentCategoryId"].clone(), body(1)["displayOrder"].clone()), (Value::Null, json!(0)));
    assert!(body(1).get("categoryId").is_none(), "{:?}", body(1));
    assert_eq!(sent[2].path, "/api/catalog/categories/ctg_seed/publish");
    assert_eq!(sent.len(), 3);

    // A category is published, never activated: the page offers Publish, and Activate is refused.
    let (_, _, html) = pilot.send(get("/catalog/categories/ctg_seed", Some("staff"))).await;
    assert!(html.contains("<dt>Parent Category</dt>") && html.contains("<dd>Energy types</dd>"), "{html}");
    assert!(html.contains(r#"name="action" value="publish">Publish</button>"#), "a draft is published: {html}");
    assert!(html.contains(r#"value="ctg_root""#), "the edit form starts from the category: {html}");
    let (status, _, html) =
        pilot.send(post("/catalog/categories/ctg_seed/lifecycle", "action=activate&status=draft", true)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.contains("This action is not available here."), "{html}");
    assert_eq!(pilot.catalog_writes().len(), 3, "nothing more sent");
}

#[tokio::test]
async fn a_draft_category_blueprint_or_item_is_archived_after_asking() {
    let pilot = Pilot::new().await;
    let leaves = "This draft leaves the lists, and nobody can edit or publish it anymore. You can't undo this.";
    for (list, page, api) in [
        ("/catalog/categories", "/catalog/categories/ctg_seed", "/api/catalog/categories/ctg_seed/archive"),
        ("/catalog/blueprints", "/catalog/blueprints/bpr_seed", "/api/catalog/blueprints/bpr_seed/archive"),
        ("/catalog/catalog-items", "/catalog/catalog-items/cat_named_ready", "/api/catalog/items/cat_named_ready/archive"),
    ] {
        let (_, _, html) = pilot.send(get(list, Some("staff"))).await;
        assert!(html.contains("All except archived"), "{list}: {html}");
        let (_, _, html) = pilot.send(get(page, Some("staff"))).await;
        assert!(
            html.contains(r#"command="show-modal" commandfor="catalog-lifecycle-archive">Archive</button>"#),
            "{page}: {html}"
        );
        assert!(html.replace("&#39;", "'").contains(leaves), "{page}: {html}");
        assert!(html.contains(r#"name="action" value="archive">Archive</button>"#), "{page}: {html}");
        let (status, _, _) = pilot.send(post(&format!("{page}/lifecycle"), "action=archive&status=draft", true)).await;
        assert_eq!(status, StatusCode::NO_CONTENT, "{page}");
        let sent = pilot.catalog_writes().pop().unwrap();
        assert_eq!((sent.method, sent.path.as_str()), (Method::POST, api));
    }

    // What still uses it is the form's message, and the draft keeps its choices.
    let at = "/catalog/blueprints/bpr_other/lifecycle";
    let (status, _, html) = pilot.send(post(at, "action=archive&status=draft", true)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.contains("because something published uses it: item") && html.contains("Booster Box"), "{html}");
    assert!(html.contains(r#"value="publish">Publish</button>"#), "{html}");

    // One in use is asked about as before.
    let (_, _, html) = pilot.send(get("/catalog/catalog-items/cat_box", Some("staff"))).await;
    assert!(html.contains("Are you sure you want to archive this item?") && !html.contains("This draft leaves"), "{html}");
}

#[tokio::test]
async fn components_are_created_and_their_rules_added_and_removed() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/components?has_field_rules=true", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(pilot.catalog_calls()[0].path, "/api/catalog/components?hasFieldRules=true&limit=50&offset=0");
    assert!(html.contains(r#"href="/catalog/components/cmp_seed">View</a>"#), "{html}");

    let (status, headers, _) =
        pilot.send(post("/catalog/components", "component_id=cmp_01JZ&key=back&name=Back&description=", true)).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    created(&headers, "/catalog/components/cmp_01JZ");

    // The page: each rule, with what it names, its options and when it applies.
    let (_, _, html) = pilot.send(get("/catalog/components/cmp_seed", Some("staff"))).await;
    assert!(
        html.contains(&labelled_cell("Field", "Language")) && html.contains(&labelled_cell("Dimension", "Condition")),
        "{html}"
    );
    assert!(
        html.contains(&labelled_cell("Allowed Options", "nm")) && html.contains(&labelled_cell("Applies When", "Finish = holo")),
        "{html}"
    );
    assert!(html.contains(r#"action="/catalog/components/cmp_seed/field-rules/fld_seed/remove""#), "{html}");
    assert!(html.contains(r#"name="action" value="activate">Activate</button>"#), "{html}");

    // A rule's dialog is drawn when it is opened: its field is picked by name. The dimensions are
    // more than one read gives, so one is typed rather than some being out of reach.
    for (kind, dialog, offered, typed) in [
        ("field-rules", "Add Field Rule", r#"<option value="fld_seed""#, "Field ID"),
        ("dimension-rules", "Add Dimension Rule", r#">Dimension ID</span>"#, r#"<option value="dim_seed""#),
    ] {
        let at = format!("/catalog/components/cmp_seed/{kind}");
        assert!(html.contains(&format!(r#"method="get" action="{at}" data-patch"#)), "{at}: {html}");
        for (patch, request) in [(true, opened(&at)), (false, get(&at, Some("staff")))] {
            let (status, headers, html) = pilot.send(request).await;
            assert_eq!((status, headers.contains_key("corten-patch")), (StatusCode::OK, patch), "{at}");
            assert!(html.contains(dialog) && html.contains(offered) && !html.contains(typed), "{at}: {html}");
        }
    }

    let posts = [
        ("/catalog/components/cmp_seed/edit", "key=card-face&name=Card+front&description="),
        ("/catalog/components/cmp_seed/field-rules", "field_id=+fld_x+&required=on"),
        (
            "/catalog/components/cmp_seed/dimension-rules",
            "dimension_id=dim_x&allowed_option_ids=chc_1%2C+chc_2&applies_when=dim_b%3Dchc_x%7Cchc_y%2C+bad%2C+dim_c%3D",
        ),
        ("/catalog/components/cmp_seed/field-rules/fld_seed/remove", ""),
        ("/catalog/components/cmp_seed/dimension-rules/dim_seed/remove", ""),
    ];
    for (uri, body) in posts {
        let (status, headers, _) = pilot.send(post(uri, body, true)).await;
        assert_eq!(status, StatusCode::NO_CONTENT, "{uri}");
        assert!(headers["corten-location"].to_str().unwrap().starts_with("/catalog/components/cmp_seed?"), "{uri}");
    }
    let sent = pilot.catalog_writes();
    let body = |i: usize| serde_json::from_str::<Value>(&sent[i].body).unwrap();
    assert_eq!((&sent[0].method, sent[0].path.as_str()), (&Method::POST, "/api/catalog/components"));
    assert_eq!(body(0)["componentId"], "cmp_01JZ");
    // The edit sends the key, name and description only, as admin-web's does: the API's revise
    // leaves the rules as they are.
    assert_eq!((&sent[1].method, sent[1].path.as_str()), (&Method::PUT, "/api/catalog/components/cmp_seed"));
    assert_eq!(
        body(1),
        json!({
            "key": "card-face",
            "name": { "defaultLocale": "en", "values": { "en": "Card front" } },
            "description": { "defaultLocale": "en", "values": {} },
        })
    );
    assert_eq!(sent[2].path, "/api/catalog/components/cmp_seed/field-rules");
    assert_eq!(body(2), json!({ "fieldId": "fld_x", "required": true }));
    assert_eq!(sent[3].path, "/api/catalog/components/cmp_seed/dimension-rules");
    assert_eq!(
        body(3),
        json!({ "dimensionId": "dim_x", "required": false, "allowedOptionIds": ["chc_1", "chc_2"],
                "appliesWhen": [{ "dimensionId": "dim_b", "optionIds": ["chc_x", "chc_y"] }] })
    );
    assert_eq!(
        (&sent[4].method, sent[4].path.as_str()),
        (&Method::DELETE, "/api/catalog/components/cmp_seed/field-rules/fld_seed")
    );
    assert_eq!(sent[5].path, "/api/catalog/components/cmp_seed/dimension-rules/dim_seed");
    assert_eq!(sent.len(), 6);
    let reads: Vec<String> = pilot
        .catalog_calls()
        .into_iter()
        .filter(|c| c.method == Method::GET && c.path.starts_with("/api/catalog/components"))
        .map(|c| c.path)
        .collect();
    assert_eq!(
        reads,
        [
            "/api/catalog/components?hasFieldRules=true&limit=50&offset=0",
            "/api/catalog/components/cmp_seed",
            "/api/catalog/components/cmp_seed",
            "/api/catalog/components/cmp_seed",
        ],
        "the list, the page, and the page with each rule's dialog open; the edit reads nothing"
    );
}

#[tokio::test]
async fn a_refused_rule_removal_is_its_rows_message_and_a_component_bulk_change_previews() {
    let pilot = Pilot::new().await;
    let (status, headers, html) = pilot.send(post("/catalog/components/cmp_seed/field-rules/fld_gone/remove", "", true)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(headers.contains_key("corten-patch"), "{headers:?}");
    assert!(html.contains("The component has no rule for this field."), "{html}");
    let (status, _, html) = pilot.send(post("/catalog/components/cmp_seed/field-rules/fld_gone/remove", "", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.starts_with("<!DOCTYPE html>") && html.contains("The component has no rule for this field."), "{html}");

    let pilot = Pilot::new().await;
    let (status, _, html) =
        pilot.send(form_get("/catalog/components/bulk?has_dimension_rules=false", "action=activate&mode=filter", true)).await;
    assert_eq!(status, StatusCode::OK);
    assert!(html.contains("Bulk Activate Preview"), "{html}");
    let sent = pilot.catalog_writes().remove(0);
    assert_eq!(sent.path, "/api/catalog/components/bulk-lifecycle/preview");
    assert_eq!(
        serde_json::from_str::<Value>(&sent.body).unwrap(),
        json!({ "action": "activate", "selection": { "mode": "filter", "query": { "hasDimensionRules": "false" } } })
    );
}

/// A `GET` as the runtime sends it from a `data-patch` form (`corten: action`): a dialog opened.
fn opened(uri: &str) -> Request<Body> {
    let mut req = get(uri, Some("staff"));
    req.headers_mut().insert("corten", "action".parse().unwrap());
    req
}

#[tokio::test]
async fn blueprints_are_created_and_their_components_attached_and_rules_set() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/blueprints?has_components=true", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(pilot.catalog_calls()[0].path, "/api/catalog/blueprints?hasComponents=true&limit=50&offset=0");
    assert!(html.contains(r#"href="/catalog/blueprints/bpr_seed">View</a>"#), "{html}");

    let (status, headers, _) =
        pilot.send(post("/catalog/blueprints", "blueprint_id=bpr_01JZ&key=lot&name=Lot&description=", true)).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    created(&headers, "/catalog/blueprints/bpr_01JZ");

    // The page: its components, its rules folded with what they name, and a draft's openers,
    // which carry the page's receipt.
    let receipt = fresh_receipt();
    let (_, _, html) = pilot.send(get(&format!("/catalog/blueprints/bpr_seed?afterWrite={receipt}"), Some("staff"))).await;
    assert!(
        html.contains(&labelled_cell("Component", "Card face")) && html.contains(&labelled_cell("Field", "Language")),
        "{html}"
    );
    assert!(
        html.contains(&labelled_cell("Allowed Options", "nm")) && html.contains(&labelled_cell("Applies When", "Finish = holo")),
        "{html}"
    );
    assert_eq!(folds(&html), ["1 field rule", "1 dimension rule"], "the order it resolves products in is in plain view: {html}");
    assert!(html.contains("<dd>Condition</dd>"), "{html}");
    assert!(html.contains(r#"action="/catalog/blueprints/bpr_seed/components/cmp_seed/detach""#), "{html}");
    assert!(html.contains(r#"action="/catalog/blueprints/bpr_seed/field-rules" data-patch"#), "{html}");
    assert!(html.contains(r#"name="afterWrite" value=""#), "{html}");
    assert!(html.contains(r#"name="action" value="publish">Publish</button>"#), "{html}");

    // A Set dialog starts from the blueprint's detail, read when it is opened, by id.
    let (status, headers, html) =
        pilot.send(opened(&format!("/catalog/blueprints/bpr_seed/field-rules?afterWrite={receipt}"))).await;
    assert_eq!(status, StatusCode::OK);
    assert!(headers.contains_key("corten-patch"), "{headers:?}");
    assert!(html.contains(r#"value="fld_seed""#) && html.matches(r#"name="field_id""#).count() == 1, "{html}");
    assert!(html.contains(r#"name="required" value="0" checked"#), "{html}");
    let detail_read = pilot.catalog_calls().into_iter().rfind(|c| c.path.starts_with("/api/catalog/blueprints/")).unwrap();
    assert_eq!(detail_read.path, "/api/catalog/blueprints/bpr_seed");
    assert!(detail_read.headers.contains_key("chase-sets-read-after-write"), "the read waits for the page's write");
    let (_, _, html) = pilot.send(opened("/catalog/blueprints/bpr_seed/dimension-rules")).await;
    assert!(html.contains(r#"value="dim_seed""#) && html.contains(r#"value="chc_a""#), "{html}");
    assert!(html.contains(r#"value="dim_b=chc_x""#), "{html}");
    let (_, _, html) = pilot.send(opened("/catalog/blueprints/bpr_seed/product-resolution-rules")).await;
    assert!(html.contains(r#"value="dim_seed""#), "{html}");

    // Add Rule draws the form again with a row more, and writes nothing.
    let (status, _, html) =
        pilot.send(post("/catalog/blueprints/bpr_seed/field-rules", "field_id=fld_seed&required=0&rerow=add", true)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(html.matches(r#"name="field_id""#).count(), 2, "{html}");
    assert!(pilot.catalog_writes().iter().all(|w| !w.path.ends_with("/fields")));

    let posts = [
        ("/catalog/blueprints/bpr_seed/edit", "key=single&name=Card+single+v2&description="),
        ("/catalog/blueprints/bpr_seed/field-rules", "field_id=fld_seed&required=0&field_id=+fld_x+&field_id="),
        (
            "/catalog/blueprints/bpr_seed/dimension-rules",
            "dimension_id=dim_x&required=0&allowed_option_ids=chc_1%2C+chc_2&applies_when=dim_b%3Dchc_x%7Cchc_y%2C+bad%2C+dim_c%3D",
        ),
        ("/catalog/blueprints/bpr_seed/product-resolution-rules", "canonical_dimension_order=dim_b%2C+dim_seed%2C"),
        ("/catalog/blueprints/bpr_seed/components", "component_id=+cmp_x+"),
        ("/catalog/blueprints/bpr_seed/components/cmp_seed/detach", ""),
    ];
    for (uri, body) in posts {
        let (status, headers, _) = pilot.send(post(uri, body, true)).await;
        assert_eq!(status, StatusCode::NO_CONTENT, "{uri}");
        assert!(headers["corten-location"].to_str().unwrap().starts_with("/catalog/blueprints/bpr_seed?"), "{uri}");
    }
    let sent = pilot.catalog_writes();
    let body = |i: usize| serde_json::from_str::<Value>(&sent[i].body).unwrap();
    assert_eq!((&sent[0].method, sent[0].path.as_str()), (&Method::POST, "/api/catalog/blueprints"));
    assert_eq!(body(0)["blueprintId"], "bpr_01JZ");
    // The revise sends the key, name and description only.
    assert_eq!((&sent[1].method, sent[1].path.as_str()), (&Method::PUT, "/api/catalog/blueprints/bpr_seed"));
    assert_eq!(body(1)["key"], "single");
    assert!(body(1).get("fieldRules").is_none(), "{}", body(1));
    assert_eq!((&sent[2].method, sent[2].path.as_str()), (&Method::PUT, "/api/catalog/blueprints/bpr_seed/fields"));
    assert_eq!(
        body(2),
        json!({ "fieldRules": [{ "fieldId": "fld_seed", "required": true }, { "fieldId": "fld_x", "required": false }] })
    );
    assert_eq!(sent[3].path, "/api/catalog/blueprints/bpr_seed/dimensions");
    assert_eq!(
        body(3),
        json!({ "dimensionRules": [{ "dimensionId": "dim_x", "required": true, "allowedOptionIds": ["chc_1", "chc_2"],
                                     "appliesWhen": [{ "dimensionId": "dim_b", "optionIds": ["chc_x", "chc_y"] }] }] })
    );
    assert_eq!(sent[4].path, "/api/catalog/blueprints/bpr_seed/product-resolution-rules");
    assert_eq!(body(4), json!({ "canonicalDimensionOrder": ["dim_b", "dim_seed"] }));
    assert_eq!((&sent[5].method, sent[5].path.as_str()), (&Method::POST, "/api/catalog/blueprints/bpr_seed/components/cmp_x"));
    assert_eq!(
        (&sent[6].method, sent[6].path.as_str()),
        (&Method::DELETE, "/api/catalog/blueprints/bpr_seed/components/cmp_seed")
    );
    assert_eq!(sent.len(), 7);
}

#[tokio::test]
async fn a_blueprint_in_use_only_offers_its_dimension_rules() {
    let pilot = Pilot::new().await;
    let at = "/catalog/blueprints/bpr_active";
    let (_, _, html) = pilot.send(get(at, Some("staff"))).await;
    assert!(html.contains(&format!(r#"action="{at}/dimension-rules" data-patch"#)), "{html}");
    for closed in ["field-rules", "product-resolution-rules", "components/cmp_seed/detach"] {
        assert!(!html.contains(&format!(r#"action="{at}/{closed}""#)), "{closed}: {html}");
    }
    let (_, headers, html) = pilot.send(opened(&format!("{at}/dimension-rules"))).await;
    assert!(headers.contains_key("corten-patch") && html.contains(r#"value="chc_a""#), "{html}");
    // A clause that never holds stays, or the change would be more than one Option. A new one does not.
    assert!(html.contains(r#"value="dim_b=chc_x, dim_c=""#), "{html}");
    let one_more =
        "dimension_id=dim_seed&required=0&allowed_option_ids=chc_a%2C+chc_new&applies_when=dim_b%3Dchc_x%2C+dim_c%3D%2C+dim_d%3D";
    let (status, _, _) = pilot.send(post(&format!("{at}/dimension-rules"), one_more, true)).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let sent = pilot.catalog_writes();
    assert_eq!((sent.len(), sent[0].path.as_str()), (1, "/api/catalog/blueprints/bpr_active/dimensions"));
    let sent: Value = serde_json::from_str(&sent[0].body).unwrap();
    assert_eq!(sent["dimensionRules"][0]["allowedOptionIds"], json!(["chc_a", "chc_new"]));
    let clauses = json!([{ "dimensionId": "dim_b", "optionIds": ["chc_x"] }, { "dimensionId": "dim_c", "optionIds": [] }]);
    assert_eq!(sent["dimensionRules"][0]["appliesWhen"], clauses);
    // What the API refuses stays in the open dialog, with JavaScript and without.
    for patch in [true, false] {
        let swap = "dimension_id=dim_seed&required=0&allowed_option_ids=chc_new";
        let (status, _, html) = pilot.send(post(&format!("{at}/dimension-rules"), swap, patch)).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
        assert!(html.contains("An active blueprint can only allow more options."), "{html}");
        assert!(html.contains(r#"value="chc_new""#), "{html}");
    }
}

#[tokio::test]
async fn a_blueprints_component_and_an_items_blueprint_and_category_are_picked_by_name() {
    let pilot = Pilot::new().await;
    let item = "/catalog/catalog-items/cat_box";
    for (at, option) in [
        (
            "/catalog/blueprints/bpr_seed/components".to_owned(),
            r#"<option value="cmp_seed">Card face (card-face), draft</option>"#,
        ),
        (format!("{item}/categories"), r#"<option value="ctg_seed""#),
        (format!("{item}/blueprint"), r#"<option value="bpr_seed""#),
    ] {
        let (status, headers, html) = pilot.send(opened(&at)).await;
        assert_eq!(status, StatusCode::OK, "{at}: {html}");
        assert!(headers.contains_key("corten-patch"), "{at}: {headers:?}");
        assert!(html.contains(option) && html.contains(r#"<option value="">Choose a "#), "{at}: {html}");
    }
    // Refused, the form still offers them, and nothing is sent.
    for patch in [true, false] {
        let (status, _, html) = pilot.send(post(&format!("{item}/categories"), "id=", patch)).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
        assert!(html.contains("Enter a value.") && html.contains(r#"<option value="ctg_seed""#), "{html}");
    }
    assert!(pilot.catalog_writes().is_empty());
}

#[tokio::test]
async fn blueprint_refusals_stay_on_the_page_and_a_blueprint_bulk_change_previews() {
    let pilot = Pilot::new().await;
    // Without a component id there is no command to send.
    let (status, _, html) = pilot.send(post("/catalog/blueprints/bpr_seed/components", "component_id=+", true)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.contains("Enter a value."), "{html}");
    // A refused Detach is its row's message; activate is not a blueprint's.
    let (status, _, html) = pilot.send(post("/catalog/blueprints/bpr_seed/components/cmp_gone/detach", "", true)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.contains("The component is not attached to this blueprint."), "{html}");
    let (status, _, html) =
        pilot.send(post("/catalog/blueprints/bpr_seed/lifecycle", "action=activate&status=draft", true)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.contains("This action is not available here."), "{html}");
    assert_eq!(pilot.catalog_writes().len(), 1, "only the Detach was sent");

    let pilot = Pilot::new().await;
    let (status, _, html) =
        pilot.send(form_get("/catalog/blueprints/bulk?has_components=false", "action=publish&mode=filter", true)).await;
    assert_eq!(status, StatusCode::OK);
    assert!(html.contains("Bulk Publish Preview"), "{html}");
    let sent = pilot.catalog_writes().remove(0);
    assert_eq!(sent.path, "/api/catalog/blueprints/bulk-lifecycle/preview");
    assert_eq!(
        serde_json::from_str::<Value>(&sent.body).unwrap(),
        json!({ "action": "publish", "selection": { "mode": "filter", "query": { "hasComponents": "false" } } })
    );
}
#[tokio::test]
async fn display_templates_are_listed_created_and_revised_and_a_refused_publish_is_the_forms_message() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/display-templates?target_kind=blueprint", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(pilot.catalog_calls()[0].path, "/api/catalog/display-templates?targetKind=blueprint&limit=50&offset=0");
    assert!(
        html.contains(&labelled_cell("Target", "Blueprint: bpr_seed"))
            && html.contains(&labelled_cell("Title Template", "{field.card-name}")),
        "{html}"
    );
    assert!(html.contains(r#"href="/catalog/display-templates/dtp_seed">View</a>"#), "{html}");
    // The create dialog opens on a blueprint target at priority 10, as admin-web's does.
    assert!(html.contains(r#"<option value="blueprint" selected>Blueprint</option>"#), "{html}");
    assert!(html.contains(r#"name="priority" value="10""#), "{html}");

    // A priority that is not a whole number is the pilot's own check: nothing is sent.
    let (status, _, html) = pilot
        .send(post(
            "/catalog/display-templates",
            "display_template_id=dtp_01JZ&key=k&name=N&target_kind=global&priority=ten",
            true,
        ))
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.contains("Enter a number."), "{html}");
    assert!(pilot.catalog_writes().is_empty());

    let posts = [
        (
            "/catalog/display-templates",
            "display_template_id=dtp_01JZ&key=k&name=N&description=&target_kind=global&target_id=ignored&priority=5&title_template=%7Bitem.title%7D&subtitle_template=+",
        ),
        (
            "/catalog/display-templates/dtp_seed/edit",
            "key=card-title&name=Card+title&description=&target_kind=category&target_id=+ctg_seed+&priority=&title_template=%7Bfield.card-name%7D&subtitle_template=%7Bfield.card-number%7D",
        ),
    ];
    for (uri, body) in posts {
        let (status, headers, _) = pilot.send(post(uri, body, true)).await;
        assert_eq!(status, StatusCode::NO_CONTENT, "{uri}");
        if uri == "/catalog/display-templates" {
            created(&headers, "/catalog/display-templates/dtp_01JZ");
        }
        assert!(headers.contains_key("corten-location"), "{uri}");
    }
    let sent = pilot.catalog_writes();
    let body = |i: usize| serde_json::from_str::<Value>(&sent[i].body).unwrap();
    assert_eq!((&sent[0].method, sent[0].path.as_str()), (&Method::POST, "/api/catalog/display-templates"));
    assert_eq!(body(0)["displayTemplateId"], "dtp_01JZ");
    assert_eq!(body(0)["target"], json!({ "kind": "global" }), "a global target sends no id");
    assert_eq!((body(0)["priority"].clone(), body(0)["subtitleTemplate"].clone()), (json!(5), Value::Null));
    assert_eq!((&sent[1].method, sent[1].path.as_str()), (&Method::PUT, "/api/catalog/display-templates/dtp_seed"));
    assert_eq!(body(1)["target"], json!({ "kind": "category", "id": "ctg_seed" }));
    assert_eq!((body(1)["priority"].clone(), body(1)["subtitleTemplate"].clone()), (json!(0), json!("{field.card-number}")));
    assert!(body(1).get("displayTemplateId").is_none());

    let (_, _, html) = pilot.send(get("/catalog/display-templates/dtp_seed", Some("staff"))).await;
    assert!(html.contains("<dd>card-name</dd>") && html.contains("<dd>Blueprint: bpr_seed</dd>"), "{html}");
    let (status, _, html) =
        pilot.send(post("/catalog/display-templates/dtp_seed/lifecycle", "action=publish&status=draft", true)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.contains("references an unknown or inactive field"), "{html}");
    let (status, _, html) =
        pilot.send(post("/catalog/display-templates/dtp_seed/lifecycle", "action=activate&status=draft", true)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.contains("This action is not available here."), "{html}");
    assert_eq!(pilot.catalog_writes().len(), 3, "the create, the edit and the refused publish");
}
#[tokio::test]
async fn reference_types_are_listed_created_revised_and_bulk_published_and_a_refused_archive_is_the_forms_message() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/reference-types?attribute_key=series", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(pilot.catalog_calls()[0].path, "/api/catalog/reference-types?attributeKey=series&limit=50&offset=0");
    assert!(html.contains(&labelled_cell("Key", "set")) && html.contains(&labelled_cell("Attributes", "2")), "{html}");
    assert!(html.contains(r#"href="/catalog/reference-types/rft_seed">View</a>"#), "{html}");

    let posts = [
        (
            "/catalog/reference-types",
            "reference_type_id=rft_01JZ&key=set&name=Set&description=&attribute_keys=release-date%2C+series%0D%0A%0D%0Aprinted",
        ),
        ("/catalog/reference-types/rft_seed/edit", "key=set&name=Card+set&description=Printed+sets&attribute_keys="),
    ];
    for (uri, body) in posts {
        let (status, headers, _) = pilot.send(post(uri, body, true)).await;
        assert_eq!(status, StatusCode::NO_CONTENT, "{uri}");
        if uri == "/catalog/reference-types" {
            created(&headers, "/catalog/reference-types/rft_01JZ");
        }
        assert!(headers.contains_key("corten-location"), "{uri}");
    }
    let sent = pilot.catalog_writes();
    let body = |i: usize| serde_json::from_str::<Value>(&sent[i].body).unwrap();
    assert_eq!((&sent[0].method, sent[0].path.as_str()), (&Method::POST, "/api/catalog/reference-types"));
    assert_eq!(body(0)["referenceTypeId"], "rft_01JZ");
    assert_eq!(body(0)["attributeKeys"], json!(["release-date", "series", "printed"]), "split on commas and lines");
    assert_eq!(body(0)["name"], json!({ "defaultLocale": "en", "values": { "en": "Set" } }));
    assert_eq!((&sent[1].method, sent[1].path.as_str()), (&Method::PUT, "/api/catalog/reference-types/rft_seed"));
    assert_eq!(body(1)["attributeKeys"], json!([]));
    assert!(body(1).get("referenceTypeId").is_none());

    let (_, _, html) = pilot.send(get("/catalog/reference-types/rft_seed", Some("staff"))).await;
    assert!(html.contains("<dd>release-date, series</dd>"), "{html}");
    let (status, _, html) =
        pilot.send(post("/catalog/reference-types/rft_seed/lifecycle", "action=archive&status=draft", true)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.contains("Only a deprecated reference type can be archived."), "{html}");

    let (status, _, _) =
        pilot.send(form_get("/catalog/reference-types/bulk?status=draft", "action=publish&mode=filter", true)).await;
    assert_eq!(status, StatusCode::OK);
    let sent = pilot.catalog_writes().remove(3);
    assert_eq!(sent.path, "/api/catalog/reference-types/bulk-lifecycle/preview");
    assert_eq!(
        serde_json::from_str::<Value>(&sent.body).unwrap(),
        json!({ "action": "publish", "selection": { "mode": "filter", "query": { "status": "draft" } } })
    );
}
#[tokio::test]
async fn reference_records_are_created_and_revised_with_attributes_and_relationship_rows() {
    let pilot = Pilot::new().await;
    let (status, _, html) =
        pilot.send(get("/catalog/reference-records?type_key=product-line&relationship_type=published-by", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK);
    let calls = pilot.catalog_calls();
    assert!(
        calls
            .iter()
            .any(|c| c.path
                == "/api/catalog/reference-records?typeKey=product-line&relationshipType=published-by&limit=50&offset=0"),
        "{:?}",
        calls.iter().map(|c| &c.path).collect::<Vec<_>>()
    );
    assert!(
        html.contains(&labelled_cell("Type", "product-line")) && html.contains(&labelled_cell("Name", "Pokemon TCG")),
        "{html}"
    );
    assert!(html.contains(r#"href="/catalog/reference-records/ref_seed">View</a>"#), "{html}");
    // The list does not read the records a form picks from; opening the create dialog does,
    // and it keeps the list's filters.
    assert!(!calls.iter().any(|c| c.path == "/api/catalog/reference-records?limit=500"));
    assert!(html.contains(r#"<input type="hidden" name="type_key" value="product-line">"#), "{html}");
    let (status, _, html) = pilot.send(get("/catalog/reference-records/new?type_key=product-line", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK);
    assert!(html.contains(r#"<option value="ref_tpci">TPCi (publisher: tpci)</option>"#), "{html}");
    assert!(html.contains(r#"action="/catalog/reference-records?type_key=product-line""#), "{html}");

    // Add Relationship draws a row more and writes nothing.
    let create = "/catalog/reference-records";
    let base = "reference_record_id=ref_01JZ&type_key=publisher&key=wotc&name=WotC&description=";
    let (status, _, html) =
        pilot.send(post(create, &format!("{base}&attributes=&relationship_type=&reference_id=&rerow=add"), true)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(html.matches(r#"name="relationship_type""#).count(), 2, "{html}");
    // A row with only one of its values is refused here; nothing is sent.
    let (status, _, html) =
        pilot.send(post(create, &format!("{base}&attributes=&relationship_type=publishes&reference_id="), true)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.contains("Enter both the relationship and the reference record, or neither."), "{html}");
    assert!(pilot.catalog_writes().is_empty());

    let attributes = "short-name%3A+MTG%0D%0Asets%3A+12%0D%0Aratio%3A+1.5%0D%0Aprinted%3A+true%0D%0Aurl%3A+https%3A%2F%2Fx";
    let rows = "relationship_type=publishes&reference_id=ref_tpci&relationship_type=&reference_id=&relationship_type=publishes&reference_id=ref_tpci";
    let (status, headers, _) = pilot.send(post(create, &format!("{base}&attributes={attributes}&{rows}"), true)).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    created(&headers, "/catalog/reference-records/ref_01JZ");
    let edit = "type_key=product-line&key=pokemon&name=Pokemon+TCG&description=&attributes=%7B%22sets%22%3A+13%7D&relationship_type=published-by&reference_id=ref_tpci";
    let (status, _, _) = pilot.send(post("/catalog/reference-records/ref_seed/edit", edit, true)).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let sent = pilot.catalog_writes();
    let body = |i: usize| serde_json::from_str::<Value>(&sent[i].body).unwrap();
    assert_eq!((&sent[0].method, sent[0].path.as_str()), (&Method::POST, "/api/catalog/reference-records"));
    assert_eq!(body(0)["referenceRecordId"], "ref_01JZ");
    assert_eq!(
        body(0)["attributes"],
        json!({ "short-name": "MTG", "sets": 12, "ratio": 1.5, "printed": true, "url": "https://x" }),
        "key: value lines, each a scalar"
    );
    assert_eq!(
        body(0)["relationships"],
        json!([{ "relationshipType": "publishes", "referenceId": "ref_tpci" }]),
        "the empty row left out, the repeat sent once"
    );
    assert_eq!((&sent[1].method, sent[1].path.as_str()), (&Method::PUT, "/api/catalog/reference-records/ref_seed"));
    assert_eq!(body(1)["attributes"], json!({ "sets": 13 }), "a JSON object is taken as it is");
    assert!(body(1).get("referenceRecordId").is_none());

    // The page shows the attributes and relationships; Edit is drawn on a GET, filled from the
    // record, its relationship picked and the record itself not offered.
    let (_, _, html) = pilot.send(get("/catalog/reference-records/ref_seed", Some("staff"))).await;
    // By key name: the pilot's JSON objects keep no order (admin-web lists the API's).
    assert!(html.contains("<dd>sets: 12, short-name: PTCG</dd>"), "{html}");
    assert!(html.contains(r#"<a href="/catalog/reference-records/ref_tpci">ref_tpci</a>"#), "{html}");
    let (status, _, html) = pilot.send(get("/catalog/reference-records/ref_seed/edit", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK);
    assert!(html.contains(r#"<option value="ref_tpci" selected>TPCi (publisher: tpci)</option>"#), "{html}");
    assert!(!html.contains(r#"<option value="ref_seed""#), "{html}");
    assert!(html.contains("&quot;sets&quot;: 12"), "{html}");

    let (status, _, _) =
        pilot.send(form_get("/catalog/reference-records/bulk?status=draft", "action=publish&mode=filter", true)).await;
    assert_eq!(status, StatusCode::OK);
    let sent = pilot.catalog_writes().remove(2);
    assert_eq!(sent.path, "/api/catalog/reference-records/bulk-lifecycle/preview");
}
#[tokio::test]
async fn a_category_bulk_change_publishes_by_the_lists_filters_and_refuses_activate() {
    let pilot = Pilot::new().await;
    let (status, _, html) =
        pilot.send(form_get("/catalog/categories/bulk?hierarchy=root&search=gen", "action=publish&mode=filter", true)).await;
    assert_eq!(status, StatusCode::OK);
    assert!(html.contains("Bulk Publish Preview"), "{html}");
    assert!(html.contains(r#"action="/catalog/categories/bulk/confirm?search=gen&amp;hierarchy=root""#), "{html}");
    let sent = pilot.catalog_writes().remove(0);
    assert_eq!(sent.path, "/api/catalog/categories/bulk-lifecycle/preview");
    assert_eq!(
        serde_json::from_str::<Value>(&sent.body).unwrap(),
        json!({ "action": "publish", "selection": { "mode": "filter", "query": { "search": "gen", "hierarchy": "root" } } })
    );

    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(form_get("/catalog/categories/bulk", "action=activate&mode=filter", true)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.contains("This action is not available here."), "{html}");
    assert!(pilot.catalog_writes().is_empty());

    let (status, headers, _) =
        pilot.send(post("/catalog/categories/bulk/confirm?hierarchy=root", "action=publish&mode=filter", true)).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(headers["corten-location"].to_str().unwrap().contains("job=job_1"), "{headers:?}");
}

#[tokio::test]
async fn a_list_draws_its_rows_on_open_and_again_on_each_change_resuming_after_a_drop() {
    let pilot = Pilot::new().await;
    let (_, _, html) = pilot.send(get("/catalog/dimensions?status=active&page=2", Some("staff"))).await;
    assert!(
        html.contains(r#"<corten-live src="/catalog/dimensions/live?status=active&amp;page=2"><div data-scope="bulk-rows" id="catalog-rows""#),
        "the rows are live, with the list's filters and page: {html}"
    );
    let before = pilot.catalog_calls().len();

    // On open, on the change, and on the change the stream sends again after it reconnects.
    let events = pilot.events("/catalog/dimensions/live?status=active&page=2", "staff", 3).await;
    assert_eq!(events.len(), 3, "{events:?}");
    for (event, data) in &events {
        assert_eq!(event, "patch");
        assert!(
            data.starts_with(r#"<div data-scope="bulk-rows" id="catalog-rows""#) && data.contains("/catalog/dimensions/dim_seed"),
            "{data}"
        );
        assert!(
            data.contains("Page 2 of 3") && !data.contains(r#"role="search""#),
            "the rows, pager and bulk bar, not the filters: {data}"
        );
        assert!(data.contains("Matching Dimensions: 120"), "the bar's count is drawn with the rows: {data}");
    }
    let reads: Vec<_> = pilot.catalog_calls()[before..].iter().map(|c| c.path.clone()).collect();
    assert_eq!(reads, vec!["/api/catalog/dimensions?status=active&limit=50&offset=50"; 3], "the same list each time");

    let streams = pilot.calls_to("/api/realtime/");
    assert_eq!(streams[0].path, "/api/realtime/public/events?topic=catalog%3Aadmin%3Adimensions");
    assert_eq!(streams[0].headers[header::COOKIE], "chase_sets_session=staff", "as the signed-in user");
    assert_eq!(streams[1].path, "/api/realtime/public/events?topic=catalog%3Aadmin%3Adimensions&cursor=c2", "it resumes");
}

#[tokio::test]
async fn each_drawing_of_a_live_list_carries_the_streams_cursor_and_a_reconnect_resumes_from_it() {
    let pilot = Pilot::new().await;
    // A first connection: drawn once the stream is open (at its heartbeat, c1), then on the change.
    let first = pilot.events_with_ids(get("/catalog/dimensions/live", Some("staff")), 2).await;
    let ids: Vec<_> = first.iter().map(|(_, id, _)| id.as_str()).collect();
    assert_eq!(ids, ["c1", "c2"], "{first:?}");

    // The browser reconnects with the last cursor it got: nothing is drawn until a change.
    let before = (pilot.catalog_calls().len(), pilot.calls_to("/api/realtime/").len());
    let mut req = get("/catalog/dimensions/live", Some("staff"));
    req.headers_mut().insert("last-event-id", "c2".parse().unwrap());
    let resumed = pilot.events_with_ids(req, 1).await;
    assert_eq!(resumed.len(), 1);
    assert_eq!((resumed[0].0.as_str(), resumed[0].1.as_str()), ("patch", "c2"), "the change, not the open: {resumed:?}");
    assert_eq!(pilot.catalog_calls().len() - before.0, 1, "one read, for the change");
    let streams = &pilot.calls_to("/api/realtime/")[before.1..];
    assert_eq!(
        streams[0].path, "/api/realtime/public/events?topic=catalog%3Aadmin%3Adimensions&cursor=c2",
        "from the browser's cursor"
    );
}

#[tokio::test]
async fn a_live_list_ends_when_the_api_refuses_its_stream() {
    let pilot = Pilot::new().await;
    let events = pilot.events("/catalog/fields/live", "catalog-reader", 3).await;
    let kinds: Vec<_> = events.iter().map(|(event, _)| event.as_str()).collect();
    assert_eq!(kinds, ["end"], "the page's rows stay, and the element stops: {events:?}");
}

// Bulk changes.

#[tokio::test]
async fn staff_who_may_change_the_records_get_the_bulk_bar_and_a_box_on_each_row() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/dimensions?status=active", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK);
    assert!(html.contains(r#"<form data-ref="form" id="catalog-bulk" class="bulk-rows__bar" method="get" action="/catalog/dimensions/bulk?status=active" data-patch"#), "{html}");
    assert!(
        html.contains(r#"</div><input type="hidden" name="status" value="active"></form>"#),
        "the GET keeps the list's filters: {html}"
    );
    assert!(html.contains(r#"name="ids" value="dim_seed" form="catalog-bulk" aria-label="Select row dim_seed""#), "{html}");
    assert!(
        html.contains(r#"name="all" form="catalog-bulk" aria-label="Select all rows" hidden"#),
        "select-all needs the script: {html}"
    );
    assert!(
        html.contains(
            r#"connect:bulk_rows.drawn({form:@form,count:@count,clear:@clear},{matching:"Matching Dimensions: 120",entity:"Dimensions",selected:%["Selected ","entityName",": ","count",""],preview:"Preview selected",previewing:%["Preview ","count"," selected"],drafts:"Remove drafts from selected",removing:%["Remove drafts from ","count"," selected"]})"#
        ),
        "the words for checked rows are the catalog's messages, sent unfilled: {html}"
    );
    assert!(
        html.contains(r#"name="mode" value="ids" data-checked="preview">Preview selected</button>"#)
            && html.contains(r#"type="reset""#),
        "{html}"
    );
    assert!(html.contains(r#"name="mode" value="filter">Preview all 120 matching</button>"#), "what the filters match: {html}");
    assert!(html.contains(r#"<dialog id="catalog-bulk-preview"></dialog>"#), "the preview's place: {html}");

    // catalog.view only: the rows, without the bar or the boxes (its posts need catalog.manage).
    let (status, _, html) = pilot.send(get("/catalog/dimensions", Some("catalog-reader"))).await;
    assert_eq!(status, StatusCode::OK);
    assert!(html.contains(r#"<div id="catalog-rows">"#) && !html.contains("catalog-bulk\""), "{html}");
    assert!(!html.contains(r#"name="ids""#), "{html}");
    let (status, _, _) = pilot.send(get("/catalog/dimensions/bulk?action=deprecate&mode=filter", Some("catalog-reader"))).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "a preview needs catalog.manage");
    let (_, rows) = pilot.events("/catalog/fields/live", "catalog-viewer", 1).await.remove(0);
    assert!(rows.starts_with(r#"<div id="catalog-rows">"#) && !rows.contains("catalog-bulk"), "{rows}");
}

/// The button that takes every match says how many that is, on each list that has it.
#[test]
fn the_button_for_every_match_says_how_many_the_filters_match() {
    use crate::catalog::views::{Bar, BulkRows};
    use corten::Render;
    for (total, words) in [(0, "Preview matching"), (1, "Preview 1 matching"), (2, "Preview all 2 matching")] {
        let action = crate::catalog::url::DimensionsBulk { query: Default::default() };
        let bar = Bar { entity: "Dimensions", action: &action, total, actions: &[("activate", "Activate")] };
        let html = corten::prelude::html! {
            <BulkRows t={Default::default()} p={Default::default()} bar={bar.into()} fields={()} more={()}></BulkRows>
        }
        .to_html();
        assert!(html.contains(&format!(r#"value="filter">{words}</button>"#)), "{total}: {html}");
    }
}

#[tokio::test]
async fn a_preview_asks_the_api_for_the_checked_rows_or_the_filter_and_answers_with_its_dialog() {
    let pilot = Pilot::new().await;
    let (status, headers, html) = pilot
        .send(form_get("/catalog/dimensions/bulk?status=active", "action=deprecate&mode=ids&ids=dim_seed&ids=dim_b", true))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(headers.contains_key("corten-patch"), "{headers:?}");
    assert!(
        html.starts_with(r#"<dialog data-scope="catalog-dialog" class="catalog-dialog__dialog" id="catalog-bulk-preview""#)
            && html.contains(" open "),
        "{html}"
    );
    assert!(html.contains("Bulk Deprecate Preview") && html.contains("1 ready, 1 blocked."), "{html}");
    assert!(html.contains("Label dim_b") && html.contains("Only an active dimension can be deprecated."), "{html}");
    assert!(html.contains(r#"action="/catalog/dimensions/bulk/confirm?status=active""#), "{html}");
    assert!(html.contains(r#"<input type="hidden" name="ids" value="dim_b">"#), "the confirm takes the preview's ids: {html}");
    let sent = pilot.catalog_writes().remove(0);
    assert_eq!(sent.path, "/api/catalog/dimensions/bulk-lifecycle/preview");
    assert_eq!(
        serde_json::from_str::<Value>(&sent.body).unwrap(),
        json!({ "action": "deprecate", "selection": { "mode": "ids", "ids": ["dim_seed", "dim_b"] } })
    );

    // Every field the filters match: the list's filters are the selection's query.
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot
        .send(form_get("/catalog/fields/bulk?search=lang&value_type=string&sortable=true", "action=archive&mode=filter", true))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(!html.contains(r#"name="ids""#), "a filter is confirmed as a filter: {html}");
    assert!(html.contains(r#"<input type="hidden" name="mode" value="filter">"#), "{html}");
    let sent = pilot.catalog_writes().remove(0);
    assert_eq!(sent.path, "/api/catalog/fields/bulk-lifecycle/preview");
    assert_eq!(
        serde_json::from_str::<Value>(&sent.body).unwrap(),
        json!({ "action": "archive", "selection": { "mode": "filter", "query": { "search": "lang", "valueType": "string", "sortable": "true" } } })
    );

    // Without JavaScript: the list, with the preview open.
    let (status, _, html) =
        pilot.send(form_get("/catalog/dimensions/bulk", "action=deprecate&mode=ids&ids=dim_seed", false)).await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        html.starts_with("<!DOCTYPE html>")
            && html.contains(r#"id="catalog-bulk-preview" aria-labelledby="catalog-bulk-preview-title" open"#),
        "{html}"
    );
    assert!(html.contains("/catalog/dimensions/dim_seed"), "the list behind it: {html}");
}

#[tokio::test]
async fn a_preview_of_nothing_or_of_an_action_not_offered_is_refused_without_asking_the_api() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(form_get("/catalog/dimensions/bulk", "action=deprecate&mode=ids", true)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.contains(r#"<p class="form-error" role="alert">Select at least one row to preview.</p>"#), "{html}");
    assert!(html.contains("disabled") && !html.contains("ready,"), "nothing to confirm: {html}");
    let (status, _, html) = pilot.send(form_get("/catalog/dimensions/bulk", "action=delete&mode=filter", true)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.contains("This action is not available here."), "{html}");
    assert!(pilot.catalog_writes().is_empty());
}

#[tokio::test]
async fn a_confirm_starts_the_job_and_the_list_follows_it() {
    let pilot = Pilot::new().await;
    let (status, headers, _) = pilot
        .send(post("/catalog/dimensions/bulk/confirm?status=active", "action=deprecate&mode=ids&ids=dim_seed&ids=dim_b", true))
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(headers["corten-location"], "/catalog/dimensions?status=active&job=job_1");
    let sent = pilot.catalog_writes().remove(0);
    assert_eq!(sent.path, "/api/catalog/dimensions/bulk-lifecycle/confirm");
    assert_eq!(
        serde_json::from_str::<Value>(&sent.body).unwrap(),
        json!({ "action": "deprecate", "selection": { "mode": "ids", "ids": ["dim_seed", "dim_b"] } })
    );

    let (status, _, html) = pilot.send(get("/catalog/dimensions?status=active&job=job_1", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK);
    assert!(html.contains(r#"id="catalog-bulk-job" aria-labelledby="catalog-bulk-job-title" open"#), "{html}");
    assert!(html.contains("Bulk Deprecate Result"), "{html}");
    assert!(html.contains(r#"<corten-live src="/catalog/jobs/job_1/live"><div id="catalog-bulk-status">"#), "{html}");
    assert!(html.contains("1 of 2 processed.") && html.contains("Current: Label dim_seed"), "{html}");
    assert!(
        html.contains(r#"href="/catalog/dimensions?status=active&amp;page=2" rel="next""#),
        "the pages leave the job: {html}"
    );

    let mut req = get("/catalog/dimensions?job=job_1", Some("staff"));
    req.headers_mut().insert(header::ACCEPT, "application/json".parse().unwrap());
    let (_, _, body) = pilot.send(req).await;
    let screen: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(screen["data"]["job"]["jobId"], "job_1", "data clients get the job: {body}");

    // Without JavaScript the same confirm is a redirect.
    let (status, headers, _) = pilot.send(post("/catalog/dimensions/bulk/confirm", "action=deprecate&mode=filter", false)).await;
    assert_eq!((status, headers[header::LOCATION].to_str().unwrap()), (StatusCode::SEE_OTHER, "/catalog/dimensions?job=job_1"));
}

#[tokio::test]
async fn a_refused_confirm_is_the_preview_again_with_the_apis_message() {
    let pilot = Pilot::new().await;
    let (status, _, html) =
        pilot.send(post("/catalog/dimensions/bulk/confirm", "action=archive&mode=ids&ids=dim_seed", true)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(
        html.starts_with(r#"<dialog data-scope="catalog-dialog" class="catalog-dialog__dialog" id="catalog-bulk-preview""#),
        "{html}"
    );
    assert!(html.contains(r#"<p class="form-error" role="alert">Another bulk change is running.</p>"#), "{html}");
    assert!(html.contains("1 ready, 1 blocked."), "the preview is drawn again: {html}");
    let paths: Vec<_> = pilot.catalog_writes().iter().map(|c| c.path.clone()).collect();
    assert_eq!(paths, ["/api/catalog/dimensions/bulk-lifecycle/confirm", "/api/catalog/dimensions/bulk-lifecycle/preview"]);
}

#[tokio::test]
async fn a_jobs_status_is_streamed_until_it_is_done_resuming_after_a_drop() {
    let pilot = Pilot::new().await;
    let events = pilot.events("/catalog/jobs/job_1/live", "staff", 3).await;
    let kinds: Vec<_> = events.iter().map(|(event, _)| event.as_str()).collect();
    assert_eq!(kinds, ["patch", "patch", "end"], "{events:?}");
    assert!(
        events[0].1.starts_with(r#"<div id="catalog-bulk-status">"#) && events[0].1.contains("1 of 2 processed."),
        "{events:?}"
    );
    assert!(events[1].1.contains("1 succeeded, 1 skipped, 0 failed.") && events[1].1.contains("Label dim_b"), "{events:?}");
    let streams = pilot.calls_to("/api/catalog/bulk-authoring-jobs/job_1/events");
    assert_eq!(streams.len(), 2, "{streams:?}");
    assert!(!streams[0].headers.contains_key("last-event-id"));
    assert_eq!(streams[1].headers["last-event-id"], "1", "it resumes from the last event");
    assert_eq!(streams[1].headers[header::COOKIE], "chase_sets_session=staff", "as the signed-in user");
}

#[tokio::test]
async fn a_job_dialog_that_reconnects_gets_only_the_changes_after_the_status_it_shows() {
    let pilot = Pilot::new().await;
    let first = pilot.events_with_ids(get("/catalog/jobs/job_1/live", Some("staff")), 1).await;
    assert_eq!(first[0].1, "1", "each status carries its event's id: {first:?}");

    let mut req = get("/catalog/jobs/job_1/live", Some("staff"));
    req.headers_mut().insert("last-event-id", "1".parse().unwrap());
    let resumed = pilot.events_with_ids(req, 2).await;
    let kinds: Vec<_> = resumed.iter().map(|(event, id, _)| (event.as_str(), id.as_str())).collect();
    assert_eq!(kinds, [("patch", "2"), ("end", "")], "{resumed:?}");
    assert!(resumed[0].2.contains("1 succeeded, 1 skipped, 0 failed."), "{resumed:?}");
    let streams = pilot.calls_to("/api/catalog/bulk-authoring-jobs/job_1/events");
    assert_eq!(streams.last().unwrap().headers["last-event-id"], "1", "the job's stream, from there");
}

#[tokio::test]
async fn a_done_job_shows_what_it_did_and_an_unknown_one_says_so() {
    let pilot = Pilot::new().await;
    let (_, _, html) = pilot.send(get("/catalog/dimensions?job=job_done", Some("staff"))).await;
    assert!(
        html.contains("1 succeeded, 1 skipped, 0 failed.") && !html.contains("/catalog/jobs/"),
        "no stream once done: {html}"
    );
    let (_, _, html) = pilot.send(get("/catalog/dimensions?job=job_missing", Some("staff"))).await;
    assert!(html.contains("This bulk change is not known."), "{html}");
    let events = pilot.events("/catalog/jobs/job_missing/live", "staff", 2).await;
    assert!(events[0].1.contains("This bulk change is not known.") && events[1].0 == "end", "{events:?}");
}

// The catalog items list.

fn sent_json(call: &Call) -> Value {
    serde_json::from_str(&call.body).unwrap()
}

#[tokio::test]
async fn the_items_list_asks_the_api_with_admin_webs_filters_and_draws_its_columns() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot
        .send(get("/catalog/catalog-items?status=draft&language=ja&blueprintState=missing&hasImages=false&page=2", Some("staff")))
        .await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let read = pilot.catalog_calls().remove(0);
    assert_eq!(
        read.path, "/api/catalog/items?status=draft&language=ja&blueprintState=missing&hasImages=false&limit=50&offset=50",
        "the API's query names"
    );
    assert!(html.contains("<title>Catalog Items | Catalog Admin</title>"), "{html}");
    assert!(html.contains("Matching Catalog Items: 75") && html.contains("Page 2 of 2"), "{html}");
    assert!(
        html.contains(&labelled_cell("Title", "Title cat_a"))
            && html.contains(&labelled_cell("Language", "Japanese"))
            && html.contains(&labelled_cell("Blueprint", "Card")),
        "{html}"
    );
    assert!(html.contains(&labelled_cell("Source", "tcgplayer, pokemon")), "the sources: {html}");
    assert!(html.contains(r#"href="/catalog/catalog-items/cat_a""#), "the item's page is the pilot's: {html}");
    assert!(html.contains(r#"<details class="fold__fold-line" open>"#), "a folded filter that is set opens them: {html}");
    assert!(html.contains(r#"value="missing" selected"#), "{html}");
    assert!(html.contains(r#"formaction="/catalog/catalog-items/drafts?status=draft&amp;language=ja&amp;blueprintState=missing&amp;hasImages=false&amp;page=2" data-checked="drafts">Remove drafts from selected</button>"#), "{html}");
    assert!(html.contains(r#"<option value="mergeTags">Merge Tags</option>"#) && html.contains(r#"name="tags""#), "{html}");
    assert!(
        html.contains(r#"<corten-live data-scope="live-status" id="catalog-live" src="/catalog/catalog-items/live?status=draft&amp;language=ja&amp;blueprintState=missing&amp;hasImages=false&amp;page=2" data-on='"#),
        "{html}"
    );
    assert!(html.contains(r#"href="/catalog/catalog-items""#), "the nav serves the list: {html}");

    let (status, _, html) = pilot.send(get("/catalog/catalog-items", Some("catalog-reader"))).await;
    assert_eq!(status, StatusCode::OK);
    assert!(!html.contains("catalog-bulk\"") && !html.contains("New Catalog Item"), "no writes for catalog.view: {html}");
    assert!(!html.contains("<details class=\"fold__fold-line\" open>"), "{html}");
}

#[tokio::test]
async fn an_items_originating_imports_open_the_pilots_workbench_for_each_provider() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/catalog-items/cat_origin", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("Originating import"), "{html}");
    for provider in ["admin-web", "tcgplayer"] {
        assert!(html.contains(&format!(r#"href="/catalog/integrations?providerKey={provider}""#)), "{provider}: {html}");
    }
    let origin = crate::app::admin_web_origin();
    assert!(!html.contains(&format!("{origin}/catalog/integrations")), "nothing opens admin-web's workbench: {html}");
}

#[tokio::test]
async fn publishing_an_item_says_why_its_name_is_not_ready_and_what_to_do() {
    let pilot = Pilot::new().await;
    let templates = r#"href="/catalog/display-templates">Open display templates</a>"#;
    for (id, status, about) in [
        ("untemplated", "Not ready", "No published display template covers this item"),
        ("short", "Not ready", "The display template needs these values: card-number, set-name."),
        ("referring", "Not ready", "The display template needs these values: subtitle, expansion code, template."),
        ("outdated", "Built again when you publish", "Publishing builds the name again first."),
        ("silent", "Not checked", "check the name buyers see. Check again in a minute."),
    ] {
        let (code, _, html) = pilot.send(get(&format!("/catalog/catalog-items/cat_named_{id}"), Some("staff"))).await;
        assert_eq!(code, StatusCode::OK, "{html}");
        assert!(html.contains("<dt>Name buyers see</dt>") && html.contains(&format!("<dd>{status}</dd>")), "{id}: {html}");
        assert!(html.contains(about), "{id}: {html}");
        assert_eq!(html.contains(templates), id == "untemplated", "{id}: {html}");
        assert!(html.contains("Check again</button>") && !html.contains("degraded"), "{id}: {html}");
    }
    let (_, _, html) = pilot.send(get("/catalog/catalog-items/cat_named_ready", Some("staff"))).await;
    assert!(html.contains("<dd>Ready</dd>") && !html.contains("Check again</button>"), "{html}");
    // A refusal for the name is in the page's words; any other is the API's.
    let publish = |id: &str| post(&format!("/catalog/catalog-items/cat_named_{id}/publish"), "", false);
    let (status, _, html) = pilot.send(publish("untemplated")).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(html.contains("because the name buyers see isn") && html.contains(templates), "{html}");
    assert!(!html.contains("Display identity is"), "{html}");
    // The form is far down the page, so without a script the browser goes to the refusal in it.
    let focused = |html: &str| {
        assert_eq!(html.matches(" autofocus").count(), 1, "{html}");
        html.split_once(r#"<div tabindex="-1" autofocus>"#).unwrap().1.split_once("</div>").unwrap().0.to_owned()
    };
    assert!(focused(&html).contains("because the name buyers see isn"), "{html}");
    let (_, _, html) = pilot.send(publish("ready")).await;
    assert!(focused(&html).contains("Catalog Item blueprint must be active before publish."), "{html}");
    let (_, _, html) = pilot.send(get("/catalog/catalog-items/cat_named_ready/publish", Some("staff"))).await;
    assert!(!html.contains(" autofocus"), "nothing was refused: {html}");
}

#[tokio::test]
async fn a_draft_without_a_blueprint_is_led_to_choose_one_first() {
    let pilot = Pilot::new().await;
    let at = "/catalog/catalog-items/cat_named_bare";
    let (status, _, html) = pilot.send(get(at, Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let first = "Choose a blueprint first. It decides which details to fill in";
    assert_eq!(html.matches(first).count(), 2, "on the page and in the publish dialog: {html}");
    // Choosing it is the page's one main action.
    let main: Vec<_> = html.split("<button").filter(|b| b.contains("button__primary")).collect();
    assert!(main.iter().any(|b| b.contains(">Choose a blueprint</button>")), "{html}");
    assert!(!main.iter().any(|b| b.contains(">Publish</button>")), "{html}");
    assert!(html.contains(r#"commandfor="item-publish-dialog">Publish</button>"#), "it can still be opened: {html}");
    assert!(html.contains("Choose a blueprint to see which details to fill in."), "{html}");
    assert!(!html.contains(">Set Field Value</button>") && !html.contains("No field values"), "{html}");
    let link = format!(r##"<a href="{at}/blueprint#item-blueprint-dialog">Choose a blueprint</a>"##);
    assert!(html.contains(&link) && !html.contains("display template"), "{html}");
    // It has no name yet, so its id is not shown as one.
    assert!(html.contains(">Untitled item</h1>") && html.contains("<dt>ID</dt><dd>cat_named_bare</dd>"), "{html}");
    // The publish form drawn again, with the script, says the same.
    let (_, _, form) = pilot.send(form_get(&format!("{at}/publish"), "", true)).await;
    assert!(form.contains(&link) && form.contains("Check again</button>") && !form.contains(">Publish</button>"), "{form}");
}

#[tokio::test]
async fn a_drafts_page_names_what_its_blueprint_still_asks_for() {
    let pilot = Pilot::new().await;
    let at = "/catalog/catalog-items/cat_named_filling";
    let (status, _, html) = pilot.send(get(at, Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    // The required ones first, without the one that has a value.
    let labels =
        ["Add Card Name</button>", "Add Set</button>", "Add Artist</button>"].map(|label| html.find(label).expect(label));
    assert!(labels.is_sorted() && !html.contains("Add Card Number"), "{labels:?}: {html}");
    assert!(html.contains(r#"<input type="hidden" name="field_id" value="fld_seed_card_name">"#), "{html}");
    assert_eq!((html.matches(">Required</span>").count(), html.matches(">Optional</span>").count()), (2, 1), "{html}");
    // The publish dialog leads to the same fields.
    assert!(html.contains("Fill in these details first:"), "{html}");
    for (field, name) in [("fld_seed_card_name", "Card Name"), ("fld_set", "Set")] {
        let link = format!(r##"<a href="{at}/fields?field_id={field}#item-field-dialog">{name}</a>"##);
        assert!(html.contains(&link), "{link}: {html}");
    }
    let (_, _, html) = pilot.send(get("/catalog/catalog-items/cat_named_inactive", Some("staff"))).await;
    assert!(html.contains(r#"<a href="/catalog/blueprints/bpr_card">Open the blueprint</a>"#), "{html}");
    // With nothing in the way, or when nobody can say, Publish is there.
    for (id, offered) in [("ready", true), ("outdated", true), ("silent", true), ("untemplated", false), ("inactive", false)] {
        let (_, _, form) = pilot.send(form_get(&format!("/catalog/catalog-items/cat_named_{id}/publish"), "", true)).await;
        assert_eq!(form.contains(">Publish</button>"), offered, "{id}: {form}");
    }
}

#[tokio::test]
async fn publishing_an_item_without_a_required_value_leads_to_where_it_is_set() {
    let pilot = Pilot::new().await;
    let fields = "/catalog/catalog-items/cat_named_unfilled/fields?field_id=fld_seed";
    let link = format!(r##"<a href="{fields}#item-field-dialog">Set Field Value</a>"##);
    for script in [false, true] {
        let (status, _, html) = pilot.send(post("/catalog/catalog-items/cat_named_unfilled/publish", "", script)).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
        assert!(html.contains("Missing required field values: Language, Set.") && html.contains(&link), "{html}");
    }
    // The page it leads to has the first of them picked.
    let (status, _, html) = pilot.send(get(fields, Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains(r#"<option value="fld_seed" selected"#), "{html}");
    // A refusal that is not about a value leads nowhere.
    let (_, _, html) = pilot.send(post("/catalog/catalog-items/cat_named_ready/publish", "", false)).await;
    assert!(
        html.contains("Catalog Item blueprint must be active before publish.") && !html.contains("/fields?field_id"),
        "{html}"
    );
}

/// What each fold on a page is titled, with the note beside it, in order.
fn folds(html: &str) -> Vec<String> {
    html.split(r#"<span class="fold__name">"#)
        .skip(1)
        .map(|rest| {
            let (name, rest) = rest.split_once("</span>").unwrap();
            match rest.strip_prefix(r#"<span class="fold__note">"#) {
                Some(note) => format!("{name}: {}", note.split_once("</span>").unwrap().0),
                None => name.to_owned(),
            }
        })
        .collect()
}

#[tokio::test]
async fn an_items_page_folds_only_what_it_holds_and_counts_it() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/catalog-items/cat_full", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert_eq!(
        folds(&html),
        [
            "Contents: 1 line",
            "Unresolved provider evidence: 1 line",
            "Included In: 1 product",
            "2 image URLs",
            "2 references",
            "1 reference"
        ],
        "{html}"
    );
    assert_eq!(html.matches(r#"<details class="fold__fold" open>"#).count(), 1, "what somebody has to match is open: {html}");

    // With nothing in it, a part says so once and has nothing to open.
    let (_, _, html) = pilot.send(get("/catalog/catalog-items/cat_box", Some("staff"))).await;
    assert_eq!(folds(&html), ["Contents: 1 line"], "{html}");
    for nothing in ["No containing products.", "No image URLs.", "No image fallback."] {
        assert_eq!(html.matches(nothing).count(), 1, "{nothing}: {html}");
    }
}

#[tokio::test]
async fn a_refused_rows_reason_is_not_left_in_a_closed_fold_without_a_script() {
    let pilot = Pilot::new().await;
    let base = "/catalog/catalog-items/cat_full";
    for (at, body, fold, reason) in [
        ("contents/pcl_1/remove", "expected_version=4", "Contents", "This line cannot be removed."),
        (
            "catalog-item-references/unlink",
            "provider_key=tcgplayer&external_key=k%2F1",
            "2 references",
            "An import still uses this reference.",
        ),
        (
            "product-references/unlink",
            "provider_key=tcgplayer&external_key=p%2F1",
            "1 reference",
            "An import still uses this reference.",
        ),
        (
            "catalog-item-references/release",
            "provider_key=tcgplayer&external_key=k%2F1",
            "2 references",
            "Imports count this reference as the other item.",
        ),
        (
            "product-references/release",
            "provider_key=tcgplayer&external_key=p%2F1",
            "1 reference",
            "Imports count this reference as the other item.",
        ),
    ] {
        let (status, _, html) = pilot.send(post(&format!("{base}/{at}"), body, false)).await;
        assert!(status.is_client_error() && html.contains("<html"), "{at}: {status} {html}");
        assert_eq!(html.matches(reason).count(), 1, "{at}: {html}");
        let before = &html[..html.find(reason).unwrap()];
        let opened = before.rfind("<details").unwrap();
        assert!(before[opened..].starts_with(r#"<details class="fold__fold" open>"#), "{at}: {html}");
        assert!(before[opened..].contains(&format!(r#"<span class="fold__name">{fold}</span>"#)), "{at}: {html}");
    }
}

#[tokio::test]
async fn a_reference_is_unlinked_and_released_in_one_write() {
    let pilot = Pilot::new().await;
    let base = "/catalog/catalog-items/cat_origin";
    let (_, _, html) = pilot.send(get(base, Some("staff"))).await;
    for (sent_before, (kind, level, provider, key, done)) in [
        ("catalog-item-references", "item", "admin-web", "k/1", "catalog_ref_released"),
        ("product-references", "product", "tcgplayer", "p/1", "product_ref_released"),
    ]
    .into_iter()
    .enumerate()
    {
        let at = format!("{base}/{kind}/release");
        assert!(html.contains(&format!(r#"action="{at}""#)), "{at}: {html}");
        let body = format!("provider_key={provider}&external_key={}", key.replace('/', "%2F"));
        let (status, headers, _) = pilot.send(post(&at, &body, true)).await;
        assert_eq!(status, StatusCode::NO_CONTENT, "{at}");
        let to = headers["corten-location"].to_str().unwrap().to_owned();
        assert!(to.ends_with(&format!("&done={done}")), "{to}");
        let writes = pilot.catalog_writes();
        assert_eq!(writes.len(), sent_before + 1, "one write");
        assert_eq!(writes[sent_before].path, "/api/catalog/items/cat_origin/detach-promotion-target-references");
        assert_eq!(
            sent_json(&writes[sent_before]),
            json!({ "references": [{ "level": level, "providerKey": provider, "externalKey": key }] })
        );
        let (_, _, after) = pilot.send(get(&to, Some("staff"))).await;
        assert!(after.contains("Reference unlinked and released"), "{after}");
    }

    // Someone who may only read the catalog releases nothing.
    for kind in ["catalog-item-references", "product-references"] {
        let at = format!("{base}/{kind}/release");
        let (status, _, _) = pilot.send(post_as("catalog-reader", &at, "provider_key=tcgplayer&external_key=p%2F1", true)).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{at}");
    }

    // A form that names no reference sends nothing.
    let at = format!("{base}/product-references/release");
    let (status, _, _) = pilot.send(post(&at, "provider_key=tcgplayer&external_key=", true)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(pilot.catalog_writes().len(), 2);
}

#[tokio::test]
async fn a_content_lines_add_and_remove_send_the_contents_version_the_page_read() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/catalog-items/cat_box", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains(r#"id="item-contents""#), "{html}");
    assert!(html.contains("No containing products."), "{html}");
    assert_eq!(
        html.matches(r#"<input type="hidden" name="expected_version" value="4">"#).count(),
        2,
        "the opener and the remove: {html}"
    );

    let (_, _, html) = pilot.send(form_get("/catalog/catalog-items/cat_box/contents", "expected_version=4", true)).await;
    assert!(html.contains(r#"<input type="hidden" name="expected_version" value="4">"#), "the dialog's form: {html}");

    let add = "content_type_id=pct_1&inclusion_policy_id=&contained_catalog_item_id=cat_b&contained_options=&quantity=2";
    let (status, headers, _) =
        pilot.send(post("/catalog/catalog-items/cat_box/contents", &format!("{add}&expected_version=4"), true)).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(headers["corten-location"].to_str().unwrap().ends_with("&done=contents_updated"), "{headers:?}");
    let (status, headers, _) =
        pilot.send(post("/catalog/catalog-items/cat_box/contents/pcl_1/remove", "expected_version=4", true)).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(headers["corten-location"].to_str().unwrap().ends_with("&done=contents_updated"), "{headers:?}");
    let sent: Vec<Value> = pilot.catalog_writes().iter().map(|w| serde_json::from_str(&w.body).unwrap()).collect();
    assert_eq!(sent.len(), 2);
    assert_eq!(sent[0]["expectedVersion"], json!(4));
    let added: Vec<&str> =
        sent[0]["lines"].as_array().unwrap().iter().map(|l| l["containedCatalogItemId"].as_str().unwrap()).collect();
    assert_eq!(added, ["cat_a", "cat_b"], "the line read, then the new one");
    assert_eq!((&sent[1]["expectedVersion"], &sent[1]["lines"]), (&json!(4), &json!([])));
}

/// Only the item waits for the write. What it contains is read from the write's own stream, and its
/// names and what contains it are not written here (an item cannot contain itself): a receipt on any of
/// them would hold the page for projections the write has nothing for.
#[tokio::test]
async fn a_saved_items_page_reads_its_contents_without_waiting_for_the_rest_of_the_catalog() {
    let pilot = Pilot::new().await;
    let add = "content_type_id=pct_1&inclusion_policy_id=&contained_catalog_item_id=cat_b&contained_options=&quantity=2\
               &expected_version=4";
    let (_, headers, _) = pilot.send(post("/catalog/catalog-items/cat_box/contents", add, true)).await;
    let to = headers["corten-location"].to_str().unwrap().to_owned();
    let before = pilot.catalog_calls().len();
    let (status, _, html) = pilot.send(get(&to, Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let reads = pilot.catalog_calls().split_off(before);
    let waits = |path: &str| {
        let read = reads.iter().find(|c| c.path.ends_with(path)).unwrap_or_else(|| panic!("{path}: {reads:?}"));
        read.headers.contains_key("chase-sets-read-after-write")
    };
    assert!(waits("/items/cat_box"), "{reads:?}");
    let names = ["/content-types", "/inclusion-policies", "/items?limit=500&status=active"];
    for path in ["/containers/cat_box/authoring", "/contained/cat_box"].into_iter().chain(names) {
        assert!(!waits(path), "{path}: {reads:?}");
    }
}

#[tokio::test]
async fn contents_that_changed_since_the_page_was_read_are_refused_and_drawn_as_they_are_now() {
    let pilot = Pilot::new().await;
    let changed = "Product Contents changed since this page was loaded";
    // A form drawn at version 3: nothing is sent, and the part and the form come back at 4.
    let add = "content_type_id=pct_1&contained_catalog_item_id=cat_b&quantity=2&expected_version=3";
    let (status, _, html) = pilot.send(post("/catalog/catalog-items/cat_box/contents", add, true)).await;
    assert_eq!(status, StatusCode::CONFLICT, "{html}");
    assert!(html.contains(r#"id="item-contents""#) && html.contains(changed), "{html}");
    assert!(html.contains(r#"name="quantity" value="2""#), "the typed line stays: {html}");
    assert!(html.contains(r#"<input type="hidden" name="expected_version" value="4">"#), "{html}");
    assert!(!html.contains("<html"), "a patch: {html}");
    assert!(pilot.catalog_writes().is_empty(), "a stale form sends nothing");

    // The API's own refusal (another write landed first), without JavaScript: the page, open.
    let (status, _, html) =
        pilot.send(post("/catalog/catalog-items/cat_race/contents/pcl_1/remove", "expected_version=4", false)).await;
    assert_eq!(status, StatusCode::CONFLICT, "{html}");
    assert!(html.contains("<html") && html.contains(changed), "{html}");
    assert_eq!(pilot.catalog_writes().len(), 1, "the remove was sent once, and not again");
}

#[tokio::test]
async fn an_item_is_created_with_its_drawn_id_as_its_english_title() {
    let pilot = Pilot::new().await;
    let (_, _, html) = pilot.send(get("/catalog/catalog-items", Some("staff"))).await;
    assert!(html.contains(r#"name="item_id" value="cat_"#) && html.contains(r#"name="language_code" value="en""#), "{html}");
    assert!(html.contains("s name comes from those details."), "what comes next is said before Create: {html}");
    assert!(!html.contains(r#"name="description""#), "a name was typed there; the item's page has it: {html}");
    let (status, headers, _) =
        pilot.send(post("/catalog/catalog-items?status=draft", "item_id=cat_new&language_code=ja", true)).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    created(&headers, "/catalog/catalog-items/cat_new");
    let sent = pilot.catalog_writes().remove(0);
    assert_eq!(sent.path, "/api/catalog/items");
    assert_eq!(
        sent_json(&sent),
        json!({ "itemId": "cat_new", "languageCode": "ja", "title": { "defaultLocale": "en", "values": { "en": "cat_new" } },
                "subtitle": null, "description": { "defaultLocale": "en", "values": {} } })
    );
    let (_, _, html) = pilot.send(get("/catalog/catalog-items/cat_new?done=created", Some("staff"))).await;
    assert!(html.contains("Catalog item created") && html.contains(">Untitled item</h1>"), "{html}");
}

#[tokio::test]
async fn each_bulk_operation_previews_through_its_own_api_route() {
    let pilot = Pilot::new().await;
    // A publish of the matching items: the filters are the selection.
    let (status, _, html) =
        pilot.send(form_get("/catalog/catalog-items/bulk?status=draft&tag=foil", "action=publish&mode=filter", true)).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("Bulk Publish Preview") && html.contains("Matching items: 1 ready, 1 need attention.<"), "{html}");
    assert!(html.contains("Display identity is not resolved yet."), "{html}");
    assert!(html.contains(r#"action="/catalog/catalog-items/bulk/confirm?status=draft&amp;tag=foil""#), "{html}");
    assert!(
        html.contains(r#"<input type="hidden" name="mode" value="ids"><input type="hidden" name="ids" value="cat_a"><input type="hidden" name="ids" value="cat_b">"#),
        "the confirm takes the preview's items: {html}"
    );
    assert!(html.contains(">Publish or recheck items</button>") && !html.contains("disabled"), "{html}");
    let sent = pilot.catalog_writes().remove(0);
    assert_eq!(sent.path, "/api/catalog/items/bulk-publish/preview");
    assert_eq!(
        sent_json(&sent),
        json!({ "action": "publish", "selection": { "mode": "filter", "query": { "status": "draft", "tag": "foil" } } })
    );

    // Items that are past being a draft are not counted as needing attention: each is said to be what it is.
    for (tag, words) in [
        ("live", "Matching items: 0 ready, 0 need attention. 2 are already published and stay as they are.<"),
        (
            "mixed",
            "Matching items: 1 ready, 1 need attention. 1 is already published and stays as it is. \
             1 is retired or archived, so it can&#39;t be published.<",
        ),
    ] {
        let at = format!("/catalog/catalog-items/bulk?tag={tag}");
        let (_, _, html) = pilot.send(form_get(&at, "action=publish&mode=filter", true)).await;
        assert!(html.contains(words), "{words}: {html}");
        assert_eq!(html.contains("disabled"), tag == "live", "nothing to publish: {html}");
    }

    // An edit of the checked rows, its tags as admin-web reads them.
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot
        .send(form_get(
            "/catalog/catalog-items/bulk",
            "action=mergeTags&mode=ids&ids=cat_a&tags=foil%2C%20featured%2C%20foil",
            true,
        ))
        .await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("Bulk Merge Tags Preview") && html.contains("1 ready, 0 need attention."), "{html}");
    assert!(html.contains(&labelled_cell("Category IDs", "ctg_1")) && html.contains(">Apply Edit</button>"), "{html}");
    assert!(
        html.contains(r#"<input type="hidden" name="tags" value="foil, featured, foil">"#),
        "the confirm carries the operation: {html}"
    );
    let sent = pilot.catalog_writes().remove(0);
    assert_eq!(sent.path, "/api/catalog/items/bulk-edit/preview");
    assert_eq!(
        sent_json(&sent),
        json!({ "operation": { "action": "mergeTags", "tags": ["featured", "foil"] }, "selection": { "mode": "ids", "ids": ["cat_a"] } })
    );

    // An archive: the lifecycle change, labelled as the item page labels it.
    let pilot = Pilot::new().await;
    let (_, _, html) = pilot.send(form_get("/catalog/catalog-items/bulk", "action=archive&mode=ids&ids=cat_a", true)).await;
    assert!(html.contains("Bulk Archive Preview") && html.contains("1 ready, 1 blocked."), "{html}");
    assert_eq!(pilot.catalog_writes().remove(0).path, "/api/catalog/items/bulk-lifecycle/preview");
    // A draft in it is told what to do instead, by the names of the buttons that do it.
    assert!(html.contains("open it and choose Archive.") && html.contains("choose Remove drafts from selected."), "{html}");
    let (_, _, list) = pilot.send(get("/catalog/catalog-items", Some("staff"))).await;
    assert!(list.contains("Remove drafts from selected"), "{list}");

    // An edit without the value it takes is the field's message, and the API is not asked.
    let pilot = Pilot::new().await;
    let (status, _, html) =
        pilot.send(form_get("/catalog/catalog-items/bulk", "action=assignBlueprint&mode=filter&blueprint_id=%20", true)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.contains("Enter a value.") && html.contains("disabled"), "{html}");
    assert!(pilot.catalog_writes().is_empty());
}

#[tokio::test]
async fn a_confirm_starts_the_operations_job_and_the_dialog_shows_its_outcome() {
    let pilot = Pilot::new().await;
    let (status, headers, _) = pilot
        .send(post("/catalog/catalog-items/bulk/confirm?status=draft", "action=publish&mode=ids&ids=cat_a&ids=cat_b", true))
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(headers["corten-location"], "/catalog/catalog-items?status=draft&job=job_publish");
    let sent = pilot.catalog_writes().remove(0);
    assert_eq!(
        (sent.path.as_str(), sent_json(&sent)),
        ("/api/catalog/items/bulk-publish/confirm", json!({ "itemIds": ["cat_a", "cat_b"] }))
    );

    let (_, _, html) = pilot.send(get("/catalog/catalog-items?job=job_publish", Some("staff"))).await;
    assert!(html.contains("Bulk Publish Result") && html.contains("1 published, 1 failed, 0 skipped."), "{html}");
    assert!(!html.contains("/catalog/jobs/job_publish/live"), "done: no stream: {html}");
    assert!(
        html.contains(r#"<input type="hidden" name="action" value="publish"><input type="hidden" name="mode" value="ids"><input type="hidden" name="ids" value="cat_b">"#)
            && html.contains("Retry items needing attention"),
        "the items to retry are previewed again: {html}"
    );

    let pilot = Pilot::new().await;
    let (_, headers, _) =
        pilot.send(post("/catalog/catalog-items/bulk/confirm", "action=mergeTags&mode=filter&tags=foil", true)).await;
    assert_eq!(headers["corten-location"], "/catalog/catalog-items?job=job_edit");
    let sent = pilot.catalog_writes().remove(0);
    assert_eq!(sent.path, "/api/catalog/items/bulk-edit/confirm");
    assert_eq!(
        sent_json(&sent),
        json!({ "operation": { "action": "mergeTags", "tags": ["foil"] }, "selection": { "mode": "filter", "query": {} } })
    );
    let (_, _, html) = pilot.send(get("/catalog/catalog-items?job=job_edit", Some("staff"))).await;
    assert!(
        html.contains("Bulk Merge Tags Result")
            && html.contains("1 updated, 0 skipped, 0 failed.")
            && html.contains(&labelled_cell("Tags", "featured, foil")),
        "{html}"
    );

    let pilot = Pilot::new().await;
    let (_, headers, _) =
        pilot.send(post("/catalog/catalog-items/bulk/confirm", "action=archive&mode=ids&ids=cat_b", true)).await;
    assert_eq!(headers["corten-location"], "/catalog/catalog-items?job=job_1");
    let sent = pilot.catalog_writes().remove(0);
    assert_eq!(sent_json(&sent), json!({ "action": "archive", "selection": { "mode": "ids", "ids": ["cat_b"] } }));
    let (_, _, html) = pilot.send(get("/catalog/catalog-items?job=job_1", Some("staff"))).await;
    // The stand-in's running job is a dimensions' deprecate: labelled by its own kind.
    assert!(html.contains("Bulk Deprecate Result") && html.contains(r#"<corten-live src="/catalog/jobs/job_1/live">"#), "{html}");
}

#[tokio::test]
async fn the_checked_rows_removal_is_the_apis_preview_and_job() {
    let pilot = Pilot::new().await;
    let (status, _, html) =
        pilot.send(form_get("/catalog/catalog-items/drafts?status=draft", "mode=ids&ids=cat_a&ids=cat_b", true)).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("Bulk Remove drafts Preview") && html.contains("1 ready, 1 blocked."), "{html}");
    assert!(html.contains("Only draft items can be removed."), "the API's reason: {html}");
    assert!(html.contains(r#"action="/catalog/catalog-items/drafts/confirm?status=draft""#), "{html}");
    assert!(
        html.contains(r#"<input type="hidden" name="ids" value="cat_a"><input type="hidden" name="ids" value="cat_b">"#),
        "{html}"
    );
    let sent = pilot.catalog_writes().remove(0);
    assert_eq!(sent.path, "/api/catalog/items/bulk-remove-drafts/preview");
    assert_eq!(sent_json(&sent), json!({ "selection": { "mode": "ids", "ids": ["cat_a", "cat_b"] } }));

    // None checked: the API's refusal, and nothing to confirm.
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(form_get("/catalog/catalog-items/drafts", "mode=ids", true)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(html.contains("Choose at least one Catalog Item to remove.") && html.contains("disabled"), "{html}");

    let pilot = Pilot::new().await;
    let (status, headers, _) =
        pilot.send(post("/catalog/catalog-items/drafts/confirm?status=draft", "ids=cat_a&ids=cat_b", true)).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(headers["corten-location"], "/catalog/catalog-items?status=draft&job=job_remove");
    let sent = pilot.catalog_writes().remove(0);
    assert_eq!(sent.path, "/api/catalog/items/bulk-remove-drafts/confirm");
    assert_eq!(sent_json(&sent), json!({ "selection": { "mode": "ids", "ids": ["cat_a", "cat_b"] } }));
    let (_, _, html) = pilot.send(get("/catalog/catalog-items?job=job_remove", Some("staff"))).await;
    assert!(html.contains("Bulk Remove drafts Result") && html.contains("1 succeeded, 1 skipped, 0 failed."), "{html}");
}

#[tokio::test]
async fn the_items_page_counts_changes_and_a_reload_draws_the_rows_and_a_new_stream() {
    let pilot = Pilot::new().await;
    let events = pilot.events_with_ids(get("/catalog/catalog-items/live?status=draft", Some("staff")), 2).await;
    assert_eq!(events.len(), 2, "{events:?}");
    let (event, id, data) = &events[0];
    assert_eq!((event.as_str(), id.as_str()), ("patch", "2.0.c2"), "the count rides on the cursor: {events:?}");
    assert!(data.starts_with(r#"<div id="catalog-changes""#) && data.contains("Changed Catalog Items: 2"), "{data}");
    assert!(data.contains(r#"<input type="hidden" name="status" value="draft">"#) && data.contains(">Reload</button>"), "{data}");
    assert_eq!(events[1].1, "2.0.c2", "the same records again after a reconnect: still two");
    assert_eq!(pilot.calls_to("/api/realtime/")[0].path, "/api/realtime/public/events?topic=catalog%3Aadmin%3Acatalog-items");
    assert!(pilot.catalog_calls().is_empty(), "a change is counted, not read");

    // The browser reconnects with the count it shows: it goes on from there.
    let mut req = get("/catalog/catalog-items/live", Some("staff"));
    req.headers_mut().insert("last-event-id", "5.0.c2".parse().unwrap());
    let resumed = pilot.events_with_ids(req, 1).await;
    assert!(resumed[0].2.contains("Changed Catalog Items: 7") && resumed[0].1 == "7.0.c2", "{resumed:?}");
    assert!(pilot.calls_to("/api/realtime/").iter().any(|c| c.path.ends_with("&cursor=c2")), "from its cursor");

    // Reload, with the script: the rows, and a new element to stream from, counting from none.
    let mut req = get("/catalog/catalog-items?status=draft", Some("staff"));
    req.headers_mut().insert("corten", "action".parse().unwrap());
    let (status, headers, html) = pilot.send(req).await;
    assert_eq!(status, StatusCode::OK);
    assert!(headers.contains_key("corten-patch"), "{headers:?}");
    assert!(html.starts_with(r#"<div data-scope="bulk-rows" id="catalog-rows""#), "{html}");
    assert!(
        html.contains(
            r#"<corten-live data-scope="live-status" id="catalog-live" src="/catalog/catalog-items/live?status=draft" data-on='connect:live_status.stale($c,@since,%["Stale since ","value",""],%{"#
        ),
        "the stream's connection status, in the element that streams: {html}"
    );
    // The stale time is written by the server's date format (`t.js().date_time`), in UTC.
    let live = &html[html.find("<corten-live").unwrap()..];
    let live = &live[..live.find('>').unwrap()];
    assert_eq!(live.matches(r#""u":"UTC""#).count(), 2, "on connect and on each status: {live}");
    assert!(
        html.contains(r#"<input type="hidden" name="status" value="draft"><button type="submit" class="live-status__reload">Reload</button>"#),
        "a stale stream's Reload keeps the filters: {html}"
    );
    assert!(
        html.contains(r#"<span class="badge__badge badge__info badge__soft live-status__live"><span class="status-dot__dot status-dot__live status-dot__text" aria-hidden="true"></span>Live</span>"#),
        "the Live badge's dot is the kit's LiveDot, in the badge's color: {html}"
    );
    assert!(
        html.contains(r#"<div id="catalog-changes" class="item-form__changes" role="status"></div></corten-live>"#),
        "{html}"
    );
    assert!(!html.contains(r#"role="search""#), "not the filters: {html}");
}

#[tokio::test]
async fn the_scopes_list_asks_the_api_and_shows_each_scopes_promotion_and_sync() {
    let pilot = Pilot::new().await;
    let (status, _, html) =
        pilot.send(get("/catalog/scopes?search=pal&status=active&product_domain=pokemon&page=2", Some("catalog-viewer"))).await;
    assert_eq!(status, StatusCode::OK, "catalog.view is enough: {html}");
    let calls = pilot.catalog_calls();
    assert!(
        calls
            .iter()
            .any(|c| c.path == "/api/catalog/scope-records?search=pal&status=active&productDomain=pokemon&limit=50&offset=50"),
        "{calls:?}"
    );
    assert!(html.contains("<strong>Paldean Fates</strong>") && html.contains(">PAF</span>"), "{html}");
    assert!(html.contains(&labelled_cell("Domain", "pokemon · expansion")) && html.contains("Editions (2): en, ja"), "{html}");
    assert!(html.contains(">Live</span>") && html.contains(">Fresh</span>"), "an active scope, changed lately: {html}");
    assert!(
        html.contains("No editions yet") && html.contains(">Unpublished</span>") && html.contains(">Stale sync</span>"),
        "{html}"
    );
    assert!(html.contains(r#"href="/catalog/scopes/scp_paf">View</a>"#), "the scope's page is the pilot's: {html}");
    assert!(
        html.contains(r#"href="/catalog/scopes?search=pal&amp;status=active&amp;product_domain=pokemon" rel="prev""#),
        "the pager keeps the filters: {html}"
    );
    assert!(
        html.contains(r#"<option value="pokemon" selected>pokemon</option>"#) && html.contains(r#"<option value="lorcana">"#),
        "{html}"
    );
    assert!(marks_current(&html, "/catalog/scopes"), "the nav's Scopes is the pilot's: {html}");
}

#[tokio::test]
async fn the_scopes_language_is_the_apis_filter_and_its_choices_the_apis_facets() {
    let pilot = Pilot::new().await;
    let (_, _, html) = pilot.send(get("/catalog/scopes?language=ja", Some("staff"))).await;
    assert!(
        pilot.catalog_calls().iter().any(|c| c.path == "/api/catalog/scope-records?languageEdition=ja&limit=50&offset=0"),
        "{:?}",
        pilot.catalog_calls()
    );
    assert!(html.contains("Paldean Fates") && !html.contains("Base Set"), "the API's rows: {html}");
    assert!(
        html.contains(r#"<option value="ja" selected>ja</option>"#) && html.contains(r#"<option value="fr">fr</option>"#),
        "every page's editions, not only this page's: {html}"
    );
}

#[tokio::test]
async fn a_scopes_list_the_api_cannot_read_is_its_banner_over_no_rows() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/scopes?search=broken", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "as admin-web's loader: {html}");
    assert!(html.contains(r#"role="alert""#) && html.contains("The scope list is unavailable."), "{html}");
    assert!(html.contains("No scopes found"), "{html}");
    let mut req = get("/catalog/scopes?search=broken", Some("staff"));
    req.headers_mut().insert(header::ACCEPT, "application/json".parse().unwrap());
    let (_, _, body) = pilot.send(req).await;
    let body: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(body["data"]["error"], "The scope list is unavailable.", "{body}");
    assert_eq!(body["data"]["items"], json!([]), "{body}");

    let (status, _, _) = pilot.send(get("/catalog/scopes", Some("reader"))).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "catalog.view is needed");
}

fn action_get(uri: &str) -> Request<Body> {
    let mut req = get(uri, Some("staff"));
    req.headers_mut().insert("corten", "action".parse().unwrap());
    req
}

#[tokio::test]
async fn the_attention_queue_sits_above_the_scopes_with_its_counts_and_items() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/scopes?status=active", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let (queue, list) = (html.find("data-attention-queue").unwrap(), html.find("Paldean Fates").unwrap());
    assert!(queue < list, "the queue is above the list");
    assert!(html.contains(">3 need you</span>") && html.contains("As of Oct 25, 2026, 9:20 AM UTC"), "{html}");
    assert!(
        html.contains("Unblock TCGplayer Magic Single Cards on tcgplayer")
            && html.contains("Blocked by credential · provider-retired"),
        "{html}"
    );
    assert!(html.contains("tcgdex · name · confidence 0.92"), "a keyword argument and a number: {html}");
    assert!(
        html.contains(r#"<form id="attention-open" method="get" action="/catalog/scopes/attention/review" data-patch><input type="hidden" name="status" value="active"></form>"#),
        "one Review form, keeping the filters: {html}"
    );
    assert!(html.contains(&format!(r#"form="attention-open" name="item" value="{HEALTH}">Review health</button>"#)), "{html}");
    let panel = html[queue..].split_once("</section>").unwrap().0;
    for hash in ["h1", "h2"] {
        assert!(
            panel.contains(&format!(r#"form="attention-open" name="item" value="alias-candidate:{hash}">Evidence</button>"#)),
            "inspect a proposed alias without accepting it: {panel}"
        );
    }
    assert_eq!(panel.matches(">Accept</button>").count(), 2, "only the actual alias commands say Accept");
    assert!(
        html.contains(r#"action="/catalog/scopes/attention/alias/reject?status=active" data-patch><input type="hidden" name="alias_hashes" value="h1"><input type="hidden" name="reason" value="Reject">"#),
        "a reject sends its label as the reason: {html}"
    );
    assert!(html.contains(r#"<dialog id="attention-sheet"></dialog>"#), "the sheet is drawn when opened: {html}");
    assert!(
        html.contains(r#"value="h1"><button type="submit" class="button__button button__outline button__sm">Accept</button>"#),
        "a candidate with its target: {html}"
    );
    assert!(
        html.contains(
            r#"value="h2"><button type="submit" class="button__button button__outline button__sm" disabled>Accept</button>"#
        ) && html.contains(
            r#"value="Reject"><button type="submit" class="button__button button__outline button__sm" disabled>Reject</button>"#
        ),
        "a candidate whose target is missing cannot be accepted or rejected: {html}"
    );
    let (_, orphan) = panel.split_once("Review alias Glurak").unwrap();
    assert!(
        orphan.contains(">Resolution unavailable: the target is missing or deleted.</span>")
            && panel.matches("data-attention-missing").count() == 1,
        "its row, and only its row, says why: {panel}"
    );

    let mut req = get("/catalog/scopes", Some("staff"));
    req.headers_mut().insert(header::ACCEPT, "application/json".parse().unwrap());
    let (_, _, body) = pilot.send(req).await;
    let body: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(body["data"]["attention"]["items"][0]["kind"], "provider-health", "{body}");
    assert_eq!(body["data"]["attention"]["items"][1]["resolution"]["mode"], "command", "{body}");

    let (_, _, html) = pilot.send(get("/catalog/scopes", Some("catalog-viewer"))).await;
    assert!(
        html.contains(r#"<button type="submit" class="button__button button__outline button__sm" disabled>Accept</button>"#),
        "a viewer may not act: {html}"
    );
}

/// admin-web's #11027 panel: counts are each kind's whole cohort, "at least" when the import jobs
/// could not all be checked; each kind says how much of it the window shows, with its pages; paging
/// one kind keeps the list's filters, and the list's pager keeps the queue's window.
#[tokio::test]
async fn the_attention_queue_counts_each_kinds_cohort_and_pages_one_kind() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/scopes?status=active", Some("queue-many"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains(">At least 2,336 need you</span>"), "a lower-bound total: {html}");
    assert!(
        html.contains(r#"<dd class="attention-panel__value">At least 1</dd>"#)
            && html.contains(r#"<dd class="attention-panel__value">At least 0</dd>"#)
            && html.contains(r#"<dd class="attention-panel__value">2,335</dd>"#),
        "a severity a lower-bound kind can produce is at least: {html}"
    );
    let kind = |name: &str| {
        let at = html.find(&format!(r#"data-attention-coverage-kind="{name}""#)).unwrap_or_else(|| panic!("{name}: {html}"));
        html[at..at + html[at..].find("</dd>").unwrap()].to_owned()
    };
    assert!(kind("provider-health").contains("Showing 1 of 1"), "{html}");
    let aliases = kind("alias-candidate");
    assert!(aliases.contains("Showing 2 of 2,335"), "{aliases}");
    assert!(
        aliases.contains(r#"href="/catalog/scopes?status=active&amp;attention_kind=alias-candidate&amp;attention_offset=2" data-attention-page="next">Next page</a>"#),
        "{aliases}"
    );
    let jobs = kind("import-job");
    assert!(jobs.contains("Some import jobs could not be checked.") && !jobs.contains("Showing"), "{jobs}");
    assert!(
        !html.contains(r#"data-attention-coverage-kind="unmapped-scope""#),
        "a kind with nothing counted is left out: {html}"
    );
    assert!(!html.contains(r#"data-attention-page="summary""#), "the summary has no Show all kinds: {html}");

    let page = "/catalog/scopes?status=active&attention_kind=alias-candidate&attention_offset=2";
    let (status, _, html) = pilot.send(get(page, Some("queue-many"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let at = html.find(r#"data-attention-coverage-kind="alias-candidate""#).unwrap();
    let aliases = &html[at..at + html[at..].find("</dd>").unwrap()];
    assert!(aliases.contains("Showing 3 to 3 of 2,335"), "{aliases}");
    assert!(
        aliases.contains(r#"href="/catalog/scopes?status=active&amp;attention_kind=alias-candidate" data-attention-page="previous">Previous page</a>"#)
            && aliases.contains(r#"href="/catalog/scopes?status=active&amp;attention_kind=alias-candidate&amp;attention_offset=3" data-attention-page="next">"#),
        "{aliases}"
    );
    let at = html.find(r#"data-attention-coverage-kind="provider-health""#).unwrap();
    let health = &html[at..at + html[at..].find("</dd>").unwrap()];
    assert!(
        health.contains("None of 1 on this page")
            && health.contains(
                r#"href="/catalog/scopes?status=active&amp;attention_kind=provider-health" data-attention-page="show">Show</a>"#
            ),
        "another kind opens from its own line: {health}"
    );
    assert!(html.contains(r#"href="/catalog/scopes?status=active" data-attention-page="summary">Show all kinds</a>"#), "{html}");
    assert!(
        html.contains(r#"<input type="hidden" name="attention_kind" value="alias-candidate"><input type="hidden" name="attention_offset" value="2">"#),
        "an item's Review keeps the window: {html}"
    );
    assert!(html.contains("Glurak") && !html.contains("Unblock TCGplayer"), "only the window's items: {html}");
    let calls: Vec<String> = pilot.calls_to("/api/catalog/attention-queue").into_iter().map(|c| c.path).collect();
    assert!(
        calls.iter().any(|path| path == "/api/catalog/attention-queue?kind=alias-candidate&offset=2"),
        "the API is asked for the window: {calls:?}"
    );

    let (_, _, html) =
        pilot.send(get("/catalog/scopes?status=active&attention_kind=everything&attention_offset=x", Some("queue-many"))).await;
    assert!(html.contains("Showing 2 of 2,335"), "an unknown kind is the summary: {html}");

    let (status, _, html) = pilot.send(get("/catalog/scopes", Some("queue-unknown"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains(">At least 0 need you</span>") && !html.contains("Nothing needs you"), "{html}");
    assert!(
        html.contains("<div data-attention-incomplete>") && html.contains("import jobs past the checked snapshot may"),
        "an incomplete zero is unknown work, not the empty state: {html}"
    );
}

/// Drafts that lack a required field are one line per set and field, with their number and a link
/// to the list that holds them.
#[tokio::test]
async fn the_attention_queue_names_a_required_field_that_a_sets_drafts_lack() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/scopes", Some("queue-missing-field"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("Rarity is missing in Evolving Skies"), "{html}");
    assert!(html.contains("Trading Card · drafts that can&#39;t be published: 1412"), "{html}");
    assert!(
        html.contains(&format!(r#"form="attention-open" name="item" value="{MISSING_FIELD}">Review drafts</button>"#)),
        "{html}"
    );
    assert!(html.contains(r#"data-attention-coverage-kind="missing-required-field""#), "{html}");

    let key = percent_encoding::utf8_percent_encode(MISSING_FIELD, percent_encoding::NON_ALPHANUMERIC).to_string();
    let mut req = action_get(&format!("/catalog/scopes/attention/review?item={key}"));
    req.headers_mut().insert(header::COOKIE, "chase_sets_session=queue-missing-field".parse().unwrap());
    let (status, _, sheet) = pilot.send(req).await;
    assert_eq!(status, StatusCode::OK, "{sheet}");
    assert!(sheet.contains("Missing field") && sheet.contains("fld_rarity"), "{sheet}");
    assert!(
        sheet.contains(r#"href="/catalog/catalog-items?status=draft&amp;missingRequiredFields=true&amp;hasSourceReferences=true&amp;blueprintId=bp_card&amp;search=Evolving+Skies""#),
        "the sheet links to the drafts: {sheet}"
    );

    let page = "/catalog/scopes?attention_kind=missing-required-field";
    let (status, _, html) = pilot.send(get(page, Some("queue-missing-field"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let calls: Vec<String> = pilot.calls_to("/api/catalog/attention-queue").into_iter().map(|c| c.path).collect();
    assert!(calls.iter().any(|path| path.contains("kind=missing-required-field")), "{calls:?}");
}

#[tokio::test]
async fn an_items_review_draws_its_sheet_with_its_evidence_and_park_forms() {
    let pilot = Pilot::new().await;
    let key = percent_encoding::utf8_percent_encode(HEALTH, percent_encoding::NON_ALPHANUMERIC).to_string();
    let (status, _, html) = pilot.send(action_get(&format!("/catalog/scopes/attention/review?status=active&item={key}"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(
        html.starts_with(
            r#"<dialog data-scope="catalog-dialog" class="catalog-dialog__dialog" id="attention-sheet" aria-labelledby="attention-sheet-title" open"#
        ),
        "{html}"
    );
    assert!(html.contains("<dt>Unit</dt><dd>tcgplayer:mtg:single-card:source-observation-import</dd>"), "{html}");
    assert!(
        html.contains(r#"href="/catalog/providers/tcgplayer?unitKey=tcgplayer%3Amtg%3Asingle-card%3Asource-observation-import""#),
        "the destination is the pilot's provider page: {html}"
    );
    assert!(
        html.contains(r#"id="attention-dismiss" method="post" action="/catalog/scopes/attention/dismiss?status=active""#),
        "{html}"
    );
    assert!(html.contains(r#"<input type="hidden" name="kind" value="provider-health">"#), "{html}");
    assert!(!html.contains("Paldean Fates"), "only the sheet: {html}");
    assert!(
        html.contains("ui.dialog.failed(")
            && html.contains(
                r#"<div role="alert" class="alert__region"><div data-ref="said" class="alert__alert alert__destructive alert__soft" hidden><p>That did not go through, and may not have been saved. Check and try again.</p></div></div>"#
            ),
        "a park that gets no answer is said in the sheet, hidden until then: {html}"
    );

    let (_, _, html) = pilot.send(action_get("/catalog/scopes/attention/review?item=gone")).await;
    // An item no longer in the queue: the empty sheet, then the area's stylesheets every patch
    // from it carries (corten-run/corten#1366).
    let links = html.strip_prefix(r#"<dialog id="attention-sheet"></dialog>"#).expect(&html);
    assert!(
        links.split_inclusive("data-corten-style>").all(|link| link.starts_with(r#"<link rel="stylesheet" href="/assets/"#)),
        "an item no longer in the queue: {html}"
    );

    // A command resolves in its row: its sheet opens no page and says nothing is missing, unless the
    // API says its target is.
    let (_, _, html) = pilot.send(action_get("/catalog/scopes/attention/review?item=alias-candidate%3Ah1")).await;
    assert!(
        html.contains("<dt>Target ID</dt><dd>cat_charizard</dd>")
            && html.contains("<dt>Target kind</dt><dd>Catalog item</dd>")
            && html.contains("<dt>Alias reference</dt><dd>h1</dd>")
            && html.contains("<dt>First needed attention</dt><dd>Oct 24, 2026, 4:09 AM UTC</dd>"),
        "its fields by name: {html}"
    );
    assert!(!html.contains("data-attention-destination") && !html.contains("Resolution unavailable"), "{html}");
    let (_, _, html) = pilot.send(action_get("/catalog/scopes/attention/review?item=alias-candidate%3Ah2")).await;
    assert!(html.contains("Resolution unavailable: the target is missing or deleted."), "{html}");
    assert!(html.contains("<dt>Target ID</dt><dd>None</dd>"), "a field without a value says so: {html}");
    assert!(
        html.contains(r#"<span class="attention-panel__label">Reason to dismiss</span>"#)
            && html.contains(r#"<span class="attention-panel__label">Reason to defer</span>"#),
        "the two reasons are told apart: {html}"
    );

    let (status, _, html) = pilot.send(get(&format!("/catalog/scopes/attention/review?item={key}"), Some("staff"))).await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        html.contains("Paldean Fates") && html.contains(r#"id="attention-sheet" aria-labelledby="attention-sheet-title" open"#),
        "{html}"
    );
}

#[tokio::test]
async fn parking_an_item_sends_its_reason_and_the_list_offers_restore() {
    let pilot = Pilot::new().await;
    let form = format!(
        "item_key={}&kind=provider-health&reason=Retired+provider",
        percent_encoding::utf8_percent_encode(HEALTH, percent_encoding::NON_ALPHANUMERIC)
    );
    let (status, headers, _) = pilot.send(post("/catalog/scopes/attention/dismiss?status=active", &form, true)).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let to = headers["corten-location"].to_str().unwrap().to_owned();
    assert!(to.starts_with("/catalog/scopes?status=active&afterWrite="), "{to}");
    assert!(
        to.ends_with(&format!(
            "&done=queued&parked={}",
            percent_encoding::utf8_percent_encode(HEALTH, percent_encoding::NON_ALPHANUMERIC)
        )) || to.contains("&done=queued&parked=provider-health"),
        "{to}"
    );
    let sent: Value = serde_json::from_str(&pilot.catalog_writes()[0].body).unwrap();
    assert_eq!(sent, json!({ "intent": "dismiss", "itemKey": HEALTH, "kind": "provider-health", "reason": "Retired provider" }));

    pilot.send(post("/catalog/scopes/attention/defer", &form, true)).await;
    let sent: Value = serde_json::from_str(&pilot.catalog_writes()[1].body).unwrap();
    assert_eq!((sent["intent"].as_str(), sent["deferHours"].as_u64()), (Some("defer"), Some(24)), "{sent}");

    let (_, _, html) = pilot.send(get(&to, Some("staff"))).await;
    assert!(html.contains("Command queued"), "{html}");
    assert!(
        html.contains(&format!(r#"action="/catalog/scopes/attention/restore?status=active" data-patch><input type="hidden" name="item_key" value="{HEALTH}">"#)),
        "{html}"
    );
    pilot
        .send(post(
            "/catalog/scopes/attention/restore",
            &format!("item_key={}", percent_encoding::utf8_percent_encode(HEALTH, percent_encoding::NON_ALPHANUMERIC)),
            true,
        ))
        .await;
    let sent: Value = serde_json::from_str(&pilot.catalog_writes()[2].body).unwrap();
    assert_eq!(sent, json!({ "intent": "restore", "itemKey": HEALTH }));
}

#[tokio::test]
async fn a_park_without_a_reason_or_refused_comes_back_in_its_sheet() {
    let pilot = Pilot::new().await;
    let key = percent_encoding::utf8_percent_encode(HEALTH, percent_encoding::NON_ALPHANUMERIC).to_string();
    let (status, _, html) = pilot
        .send(post("/catalog/scopes/attention/dismiss", &format!("item_key={key}&kind=provider-health&reason=+"), true))
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.starts_with(r#"<form class="attention-panel__park" id="attention-dismiss""#), "the form alone: {html}");
    assert!(html.contains(r#"id="attention-dismiss-reason-error""#) && html.contains("requires an operator reason"), "{html}");
    assert!(pilot.catalog_writes().is_empty(), "nothing sent");

    let (status, _, html) = pilot
        .send(post("/catalog/scopes/attention/defer", &format!("item_key={key}&kind=provider-health&reason=refuse"), false))
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(
        html.contains("Parking an attention item requires its kind.") && html.contains("Paldean Fates"),
        "the page, the sheet open: {html}"
    );
    assert!(html.contains(r#"id="attention-sheet" aria-labelledby="attention-sheet-title" open"#), "{html}");

    let (_, _, html) = pilot.send(post("/catalog/scopes/attention/dismiss", "item_key=x&kind=elsewhere&reason=r", true)).await;
    assert!(html.contains("role=\"alert\""), "a kind the queue does not have: {html}");
}

#[tokio::test]
async fn an_alias_candidates_accept_and_reject_post_the_alias_review() {
    let pilot = Pilot::new().await;
    let (status, headers, _) = pilot.send(post("/catalog/scopes/attention/alias/accept", "alias_hashes=h1", true)).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let to = headers["corten-location"].to_str().unwrap().to_owned();
    assert!(to.contains("done=alias_accepted"), "{to}");
    let (_, _, html) = pilot.send(get(&to, Some("staff"))).await;
    assert!(html.contains("Alias accepted") && html.contains("The selected alias candidates were accepted."), "{html}");
    pilot.send(post("/catalog/scopes/attention/alias/reject", "alias_hashes=h1&reason=Reject", true)).await;
    let writes = pilot.catalog_writes();
    assert_eq!(writes[0].path, "/api/catalog/alias-review/commands");
    let bodies: Vec<Value> = writes.iter().map(|w| serde_json::from_str(&w.body).unwrap()).collect();
    assert_eq!(
        bodies,
        [
            json!({ "intent": "accept", "aliasHashes": "h1" }),
            json!({ "intent": "reject", "aliasHashes": "h1", "reason": "Reject" })
        ]
    );

    let (_, headers, _) = pilot.send(post("/catalog/scopes/attention/alias/reject", "alias_hashes=h1", true)).await;
    let to = headers["corten-location"].to_str().unwrap().to_owned();
    assert!(to.ends_with("done=failed"), "a reject needs its reason: {to}");
    let (_, _, html) = pilot.send(get(&to, Some("staff"))).await;
    assert!(html.contains("Command needs attention"), "{html}");
}

#[tokio::test]
async fn each_alias_candidate_on_the_scopes_list_links_its_evidence_and_the_list_opens_the_timeline_it_resolves() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/scopes?status=active", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK);
    let link =
        |reference: &str| format!(r#"href="/catalog/scopes?status=active&amp;evidenceRef={reference}" data-alias-evidence>"#);
    for (reference, label) in [
        ("catalog-item%2Fcat_charizard", "Audit timeline: cat_charizard"),
        ("catalog-item%2Fcat_pikachu", "Audit timeline: cat_pikachu"),
        ("source-observation%2Fobs_2", "Audit timeline: obs_2"),
    ] {
        assert!(html.contains(&format!("{}{label}</a>", link(reference))), "{reference}: {html}");
    }
    assert!(integrations_calls(&pilot).is_empty(), "no surface is read without a reference");
    let reviews =
        |pilot: &Pilot| pilot.catalog_calls().iter().filter(|c| c.path == "/api/catalog/alias-review?limit=200").count();
    let before = reviews(&pilot);

    let (status, _, html) = pilot.send(get("/catalog/scopes?status=active&evidenceRef=candidate%2Fcand_1", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK);
    let calls = integrations_calls(&pilot);
    assert!(
        calls
            .iter()
            .any(|c| c.ends_with("/daily?location=%2Fcatalog%2Fscopes%3Fstatus%3Dactive%26evidenceRef%3Dcandidate%252Fcand_1")),
        "the API resolves it for the list's address: {calls:?}"
    );
    assert_eq!(reviews(&pilot), before, "the alias review comes with the surface");
    let drawer = html.find(r#"id="scopes-evidence-audit""#).expect("the timeline is drawn");
    assert!(drawer < html.find("data-attention-queue").unwrap(), "above the queue: {html}");
    assert!(html.contains("Candidate cand_1 reviewed."), "{html}");
    assert!(html.contains(r#"data-alias-review="all-scopes""#) && html.contains(&link("source-observation%2Fobs_2")), "{html}");
    assert!(!html.contains("evidenceRef=candidate%2Fcand_1&amp;evidenceRef="), "a link replaces the reference: {html}");

    let (status, _, html) = pilot.send(get("/catalog/scopes?evidenceRef=scope%2Fscp_down", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "the list still draws: {html}");
    assert!(html.contains("Audit projection is unavailable") && !html.contains(r#"id="scopes-evidence-audit""#), "{html}");
    assert!(html.contains(r#"data-alias-review="all-scopes""#) && html.contains("Paldean Fates"), "{html}");
}

#[tokio::test]
async fn the_all_scopes_alias_review_is_folded_under_the_queue_and_its_commands_post_the_alias_review() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/scopes?status=active", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK);
    assert!(pilot.catalog_calls().iter().any(|c| c.path == "/api/catalog/alias-review?limit=200"), "read with the page");
    let review = html.find(r#"data-alias-review="all-scopes""#).expect("the review is drawn");
    assert!(html.find("data-attention-queue").unwrap() < review, "under the queue: {html}");
    assert!(review < html.find("Paldean Fates").unwrap(), "above the list: {html}");
    let part = &html[review..];
    assert!(!part[..200].contains(" open"), "folded at first, as admin-web's is: {part}");
    assert!(part.contains("All-scopes alias review") && part.contains("1 pending alias candidates"), "{part}");
    assert!(part.contains("2 candidates") && part.contains("Cards with accepted English alias"), "{part}");
    assert!(
        part.contains(r#"<dd class="stats__value">3</dd>"#) && part.contains(r#"<dd class="stats__value">2</dd>"#),
        "the API's coverage counts: {part}"
    );
    assert!(part.contains("Generated translation") && part.contains("Low-confidence evidence"), "its warnings: {part}");
    assert!(part.contains("cardmarket · machine-translation"), "its source: {part}");
    assert!(part.contains("Evidence") && part.contains("<dt>Provider</dt><dd>cardmarket</dd>"), "its evidence: {part}");
    assert!(
        part.contains(r#"action="/catalog/scopes/aliases?status=active""#)
            && part.contains(r#"<input type="hidden" name="intent" value="alias.accept"><input type="hidden" name="alias_hashes" value="ah_glurak">"#),
        "each command keeps the list's filters: {part}"
    );
    assert!(part.contains(r#"value="alias.revoke"><input type="hidden" name="alias_hashes" value="ah_pika">"#), "{part}");

    let (status, headers, _) = pilot
        .send(post("/catalog/scopes/aliases?status=active", "intent=alias.accept&alias_hashes=ah_glurak,ah_glurak", false))
        .await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let to = headers[header::LOCATION].to_str().unwrap();
    assert!(to.starts_with("/catalog/scopes?status=active&afterWrite=") && to.ends_with("&done=alias_accepted"), "{to}");
    let (_, headers, _) =
        pilot.send(post("/catalog/scopes/aliases", "intent=alias.revoke&alias_hashes=ah_pika&reason=Wrong+card", false)).await;
    assert!(headers[header::LOCATION].to_str().unwrap().ends_with("&done=alias_revoked"), "{headers:?}");
    let bodies: Vec<Value> = pilot.catalog_writes().iter().map(|w| serde_json::from_str(&w.body).unwrap()).collect();
    assert_eq!(
        bodies,
        [
            json!({ "intent": "accept", "aliasHashes": "ah_glurak" }),
            json!({ "intent": "revoke", "aliasHashes": "ah_pika", "reason": "Wrong card" })
        ]
    );

    // Defer writes nothing; a revoke with no reason and an unknown intent are the failed banner.
    let (_, headers, _) = pilot.send(post("/catalog/scopes/aliases", "intent=alias.defer&alias_hashes=ah_glurak", false)).await;
    assert_eq!(headers[header::LOCATION], "/catalog/scopes?done=alias_deferred");
    let (_, _, html) = pilot.send(get("/catalog/scopes?done=alias_deferred", Some("staff"))).await;
    assert!(html.contains("Left for later") && html.contains("Nothing was recorded."), "{html}");
    for body in
        ["intent=alias.revoke&alias_hashes=ah_pika&reason=+", "intent=alias.forget&alias_hashes=ah_pika", "intent=alias.accept"]
    {
        let (_, headers, _) = pilot.send(post("/catalog/scopes/aliases", body, false)).await;
        assert_eq!(headers[header::LOCATION], "/catalog/scopes?done=failed", "{body}");
    }
    assert_eq!(pilot.catalog_writes().len(), 2, "none of those was sent");

    let (_, _, html) = pilot.send(get("/catalog/scopes", Some("catalog-viewer"))).await;
    let part = &html[html.find(r#"data-alias-review="all-scopes""#).unwrap()..];
    assert!(part.contains(r#"value="ah_glurak">"#) && part.contains("disabled"), "off for a viewer who may not write: {part}");
    let (status, _, _) = pilot
        .send(post_as("catalog-viewer", "/catalog/scopes/aliases", "intent=alias.accept&alias_hashes=ah_glurak", false))
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "catalog.manage is needed");
}

#[tokio::test]
async fn the_alias_reviews_bulk_bar_posts_the_checked_candidates_and_auto_accepts_only_the_eligible() {
    let pilot = Pilot::new().await;
    let (_, _, html) = pilot.send(get("/catalog/scopes?status=active", Some("staff"))).await;
    let part = &html[html.find(r#"data-alias-review="all-scopes""#).unwrap()..];
    let bar = &part[part.find("data-alias-review-bulk-actions").expect("a bulk bar while a candidate is pending")..];
    assert!(part.find(r#"id="alias-bulk""#).unwrap() < part.find("ah_glurak").unwrap(), "the bar above the candidates: {part}");
    assert!(bar.contains(r#"action="/catalog/scopes/aliases?status=active""#), "{bar}");
    // The reason and Reject first, so Enter in the reason rejects; the other buttons skip its check.
    let reject = bar.find(r#"value="alias.reject""#).unwrap();
    assert!(
        bar.find(r#"name="reason" required"#).unwrap() < reject && reject < bar.find(r#"value="alias.accept""#).unwrap(),
        "{bar}"
    );
    assert!(
        bar.contains(r#"value="alias.accept" formnovalidate"#) && bar.contains(r#"value="alias.defer" formnovalidate"#),
        "{bar}"
    );
    assert!(bar.contains(r#"value="alias.accept-eligible" formnovalidate"#), "a pending candidate is eligible: {bar}");
    assert!(bar.contains(r#"type="reset""#) && bar.contains("Clear selection"), "{bar}");
    // A box for each pending candidate in the bar's form, none for the accepted one.
    for hash in ["ah_glurak", "ah_dracaufeu"] {
        assert!(part.contains(&format!(r#"name="picked" value="{hash}" form="alias-bulk""#)), "{hash}: {part}");
    }
    assert!(!part.contains(r#"name="picked" value="ah_pika""#), "{part}");

    let at = "/catalog/scopes/aliases?status=active";
    let (status, headers, _) = pilot.send(post(at, "intent=alias.accept&picked=ah_glurak&picked=ah_dracaufeu", false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert!(headers[header::LOCATION].to_str().unwrap().ends_with("&done=alias_accepted"), "{headers:?}");
    pilot.send(post(at, "intent=alias.accept-eligible&picked=ah_glurak&picked=ah_dracaufeu", false)).await;
    let (_, headers, _) = pilot.send(post(at, "intent=alias.reject&picked=ah_glurak&reason=Machine+translation", false)).await;
    assert!(headers[header::LOCATION].to_str().unwrap().ends_with("&done=alias_rejected"), "{headers:?}");
    let bodies: Vec<Value> = pilot.catalog_writes().iter().map(|w| serde_json::from_str(&w.body).unwrap()).collect();
    assert_eq!(
        bodies,
        [
            json!({ "intent": "accept", "aliasHashes": "ah_glurak,ah_dracaufeu" }),
            json!({ "intent": "accept", "aliasHashes": "ah_glurak,ah_dracaufeu", "eligibleOnly": true }),
            json!({ "intent": "reject", "aliasHashes": "ah_glurak", "reason": "Machine translation" })
        ],
        "Auto-accept eligible sends the picked candidates and leaves the rule to Catalog"
    );

    // None checked, or a reject without its reason: the failed banner, nothing sent.
    for body in ["intent=alias.accept", "intent=alias.reject&picked=ah_glurak"] {
        let (_, headers, _) = pilot.send(post("/catalog/scopes/aliases", body, false)).await;
        assert_eq!(headers[header::LOCATION], "/catalog/scopes?done=failed", "{body}");
    }
    assert_eq!(pilot.catalog_writes().len(), 3);

    let (_, _, html) = pilot.send(get("/catalog/scopes", Some("catalog-viewer"))).await;
    let part = &html[html.find(r#"data-alias-review="all-scopes""#).unwrap()..];
    assert!(part.contains(r#"value="ah_glurak" form="alias-bulk" aria-label="Select row Charizard" disabled"#), "{part}");
}

#[tokio::test]
async fn a_queue_the_api_cannot_read_is_its_banner_and_the_list_still_shows() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/scopes", Some("queue-down"))).await;
    assert_eq!(status, StatusCode::OK);
    assert!(html.contains("Attention queue unavailable") && html.contains("Paldean Fates"), "{html}");
    assert!(!html.contains("data-attention-queue"), "{html}");
    let review = &html[html.find(r#"data-alias-review="all-scopes""#).expect("its banner")..];
    assert!(review.contains("Alias review") && review.contains("Unavailable") && !review[..300].contains("<details"), "{review}");

    let (status, _, _) =
        pilot.send(get(&format!("/catalog/scopes?afterWrite={}&done=queued", fresh_receipt()), Some("queue-down"))).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "after a park, a queue still catching up is the page's preparing answer");
}

// The Operations Attention queue.

/// The queue as the API answers it: `ops-empty` has nothing, `ops-down` fails, any other a
/// critical, a warning and an info item, with one source unavailable (`ops-reasons`: every source
/// unavailable, for each reason the API gives and one the page does not know).
fn operations_attention(cookie: &str) -> Response {
    if cookie.contains("chase_sets_session=ops-down") {
        return refusal(StatusCode::INTERNAL_SERVER_ERROR, "internal", "Failed.");
    }
    if cookie.contains("chase_sets_session=ops-reasons") {
        let source = |id: &str, reason: &str| json!({ "id": id, "status": "unavailable", "reason": reason });
        return Json(json!({
            "items": [],
            "rollup": { "total": 0, "bySeverity": { "critical": 0, "warning": 0, "info": 0 }, "bySource": {} },
            "sources": [
                source("projection-poison-event", "source unavailable"),
                source("wake-stalled-job", "wake status unavailable"),
                source("support-request-deadline", "source returned a non-conforming item"),
                source("platform-feedback-unreviewed", "not-mounted"),
                source("reported-content-response", "relation reported_content does not exist"),
            ],
            "degraded": true,
        }))
        .into_response();
    }
    let sources = |wake: Value| {
        json!([
            { "id": "projection-poison-event", "status": "available", "itemCount": 1, "total": "unknown" },
            wake,
            { "id": "support-request-deadline", "status": "available", "itemCount": 1, "total": 1 },
            { "id": "order-payment-overdue", "status": "available", "itemCount": 1, "total": 1 },
            { "id": "payment-fraud-signal", "status": "available", "itemCount": 3, "total": "unknown" },
            { "id": "platform-feedback-unreviewed", "status": "available", "itemCount": 1, "total": 1 },
            { "id": "reported-content-response", "status": "available", "itemCount": 1, "total": 1 },
        ])
    };
    if cookie.contains("chase_sets_session=ops-empty") {
        let missing = cookie.contains("ops-empty-partial");
        return Json(json!({
            "items": [],
            "rollup": { "total": 0, "bySeverity": { "critical": 0, "warning": 0, "info": 0 }, "bySource": {} },
            "sources": sources(if missing {
                json!({ "id": "wake-stalled-job", "status": "unavailable", "reason": "wake status unavailable" })
            } else {
                json!({ "id": "wake-stalled-job", "status": "available", "itemCount": 0, "total": "unknown" })
            }),
            "degraded": missing,
        }))
        .into_response();
    }
    Json(json!({
        "items": [
            {
                "id": "projection-poison-event:ordering-orders:evt_1",
                "source": "projection-poison-event",
                "entity": "poison-event",
                "severity": "critical",
                "summary": { "code": "poisonEvent", "params": { "eventType": "OrderPlaced", "projectionKey": "ordering-orders", "retryCount": 3 } },
                "deepLink": { "surface": "projection-operations", "href": "/platform/projections?tab=blocked" },
                "dueAt": null,
                "observedAt": "2026-10-25T09:20:00.000Z",
            },
            {
                "id": "support-request-deadline:req_1",
                "source": "support-request-deadline",
                "entity": "support-request",
                "severity": "warning",
                "summary": { "code": "supportRequest", "params": { "reference": "SR-1042" } },
                "deepLink": { "surface": "support-operations", "href": "/support/requests?requestId=req_1" },
                "dueAt": "2026-10-26T12:00:00.000Z",
                "observedAt": "2026-10-24 08:00:00+00",
            },
            {
                "id": "order-payment-overdue:ord_1",
                "source": "order-payment-overdue",
                "entity": "order",
                "severity": "warning",
                "summary": { "code": "orderPaymentOverdue", "params": { "reference": "ORD-A1B2C3D4" } },
                "deepLink": { "surface": "support-reference-lookup", "href": "/support/reference-lookup?reference=ord_1" },
                "dueAt": "2026-10-26T13:00:00.000Z",
                "observedAt": "2026-10-26T13:00:00.000Z",
            },
            {
                "id": "payment-fraud-signal:ord_2:evt_2",
                "source": "payment-fraud-signal",
                "entity": "payment",
                "severity": "critical",
                "summary": { "code": "fraudWarning", "params": { "payment": "pay_2", "orders": "ord_2, ord_3" } },
                "deepLink": { "surface": "support-reference-lookup", "href": "/support/reference-lookup?reference=ord_2" },
                "dueAt": null,
                "observedAt": "2026-10-28T11:00:00.000Z",
            },
            {
                "id": "payment-fraud-signal::evt_9",
                "source": "payment-fraud-signal",
                "entity": "payment",
                "severity": "critical",
                "summary": { "code": "fraudSignalUnreadable", "params": { "event": "evt_9" } },
                "deepLink": { "surface": "support-reference-lookup", "href": "/support/reference-lookup" },
                "dueAt": null,
                "observedAt": "2026-10-28T11:30:00.000Z",
            },
            {
                "id": "payment-fraud-signal::incomplete",
                "source": "payment-fraud-signal",
                "entity": "payment",
                "severity": "warning",
                "summary": { "code": "fraudSignalsIncomplete", "params": {} },
                "deepLink": { "surface": "support-reference-lookup", "href": "/support/reference-lookup" },
                "dueAt": null,
                "observedAt": "2026-10-28T11:30:00.000Z",
            },
            {
                "id": "reported-content-response:listing:lst_1",
                "source": "reported-content-response",
                "entity": "reported-content",
                "severity": "critical",
                "summary": { "code": "reportedContent", "params": { "severity": "critical", "role": "trust-and-safety" } },
                "deepLink": { "surface": "reported-content", "href": "/support/reported-content/listing/lst_1" },
                "dueAt": "2026-10-28T13:00:00.000Z",
                "observedAt": "2026-10-28T12:00:00.000Z",
            },
            {
                "id": "platform-feedback-unreviewed:pfb_1",
                "source": "platform-feedback-unreviewed",
                "entity": "platform-feedback",
                "severity": "info",
                "summary": { "code": "somethingNew", "params": {} },
                "deepLink": { "surface": "platform-feedback", "href": "/support/platform-feedback/pfb_1" },
                "observedAt": "2026-10-23T10:00:00.000Z",
            },
        ],
        "rollup": {
            "total": 8,
            "bySeverity": { "critical": 4, "warning": 3, "info": 1 },
            "bySource": {
                "projection-poison-event": 1, "support-request-deadline": 1, "platform-feedback-unreviewed": 1,
                "reported-content-response": 1, "order-payment-overdue": 1, "payment-fraud-signal": 3,
            },
        },
        "sources": sources(json!({ "id": "wake-stalled-job", "status": "unavailable", "itemCount": 0, "total": "unknown", "reason": "wake status unavailable" })),
        "degraded": true,
    }))
    .into_response()
}

#[tokio::test]
async fn the_attention_queue_draws_its_counts_its_missing_sources_and_its_items_in_the_apis_order() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/platform/operations-attention", Some("ops"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(
        html.contains("<title>Attention Queue | Chase Sets Admin</title>")
            && html.contains(r#"<h1 class="page-title__page-title">What needs you</h1>"#),
        "{html}"
    );
    for (label, count) in [("Total", 8), ("Critical", 4), ("Warning", 3), ("Info", 1)] {
        assert!(html.contains(&format!("<dt>{label}</dt><dd class=\"stats__value\">{count}</dd>")), "{label}: {html}");
    }
    assert!(
        html.contains("Some sources are unavailable")
            && html.contains("Wake work unavailable: The API host did not return push-wake status."),
        "{html}"
    );
    let rows = [
        "Poison event OrderPlaced on ordering-orders (retried 3)",
        "Support case SR-1042 needs review",
        "Order ORD-A1B2C3D4 is unpaid past its payment deadline.",
        "Fraud warning on payment pay_2, orders: ord_2, ord_3. Stop any shipment that has not left",
        "A fraud signal could not be read. Give engineering its event reference: evt_9.",
        "Only the newest fraud signals are listed.",
        "Reported Content: critical; accountable role: trust-and-safety",
        r#"<td data-label="Needs you" id="attention-item-7" class="attention-page__words">Platform feedback</td>"#,
    ];
    let at: Vec<usize> = rows.iter().map(|row| html.find(row).unwrap_or_else(|| panic!("{row}: {html}"))).collect();
    assert!(at.windows(2).all(|w| w[0] < w[1]), "in the API's order: {at:?}");
    assert!(!html.contains("platformOperations."), "no message key: {html}");
    assert!(
        html.contains("Oct 25, 2026, 9:20 AM UTC") && html.contains("Oct 24, 2026, 8:00 AM UTC"),
        "an ISO and a Postgres time: {html}"
    );
    assert!(html.contains("Oct 26, 2026, 12:00 PM UTC") && html.contains("No deadline"), "{html}");
    assert!(
        html.contains(r#"href="/platform/projections?tab=blocked">Open</a>"#),
        "the pilot serves the projections console: {html}"
    );
    assert!(html.contains(r#"href="/support/requests?requestId=req_1">Open</a>"#), "the pilot serves a request's sheet: {html}");
    assert!(
        html.contains(r#"href="/support/reference-lookup?reference=ord_1">Open</a>"#) && html.contains("Unpaid order"),
        "the pilot serves an order's lookup: {html}"
    );
    assert!(
        html.contains(r#"href="/support/reference-lookup?reference=ord_2">Open</a>"#) && html.contains("Fraud signal"),
        "a fraud signal opens its first order: {html}"
    );
    assert!(html.contains(r#"href="/support/platform-feedback/pfb_1">Open</a>"#), "the pilot serves a feedback's page: {html}");
    assert!(
        html.contains(r#"href="/support/reported-content/listing/lst_1">Open</a>"#) && html.contains("Reported Content response"),
        "the pilot serves a reported target's page: {html}"
    );
    assert!(html.contains(r#"id="attention-live" src="/platform/operations-attention/live""#), "{html}");
    assert!(html.contains(r#"<div id="attention-queue">"#), "{html}");
    assert!(html.contains(r#"data-surface-role="operations-queue""#), "the operations queue uses the process surface: {html}");
    assert!(
        html.contains(r#"href="/assets/"#) && html.contains("/sections/platform/operations-attention.css"),
        "the area's own stylesheet: {html}"
    );
    assert!(pilot.calls.lock().unwrap().iter().any(|c| c.path == "/api/platform/operations-attention"
        && c.headers.get(header::COOKIE).is_some_and(|v| v.to_str().unwrap().contains("chase_sets_session=ops"))));

    let mut req = get("/platform/operations-attention", Some("ops"));
    req.headers_mut().insert(header::ACCEPT, "application/json".parse().unwrap());
    let (_, _, body) = pilot.send(req).await;
    let body: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(body["data"]["queue"]["items"][0]["severity"], "critical", "{body}");
    assert_eq!(body["data"]["queue"]["sources"][1]["reason"], "wake status unavailable", "{body}");
}

#[tokio::test]
async fn the_attention_queue_is_for_staff_who_may_see_projection_operations() {
    let pilot = Pilot::new().await;
    for session in ["catalog-reader", "reader"] {
        let (status, _, _) = pilot.send(get("/platform/operations-attention", Some(session))).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{session}");
    }
    let (status, headers, _) = pilot.send(get("/platform/operations-attention", None)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert!(headers[header::LOCATION].to_str().unwrap().ends_with("/access/sign-in?returnTo=%2Fplatform%2Foperations-attention"));
    assert!(
        !pilot.calls.lock().unwrap().iter().any(|c| c.path == "/api/platform/operations-attention"),
        "refused before the read"
    );
}

#[tokio::test]
async fn a_source_that_cannot_be_read_says_why_in_words_and_keeps_a_reason_it_does_not_know() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/platform/operations-attention", Some("ops-reasons"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    for words in [
        "It could not be read. Reload to try again.",
        "The API host did not return push-wake status.",
        "The API refused what it sent, so none of its work is listed.",
        "The API host isn't set up to read it",
        "The API gave its own reason, below.",
    ] {
        assert!(html.replace("&#39;", "'").contains(words), "{words}: {html}");
    }
    for code in ["source unavailable", "non-conforming", "not-mounted", "wake status unavailable"] {
        assert!(!html.contains(code), "{code}, which the page has words for: {html}");
    }
    assert!(
        html.contains(
            r#"<small class="attention-page__code">Reason from the API: relation reported_content does not exist</small>"#
        ),
        "an unknown reason keeps the API's text: {html}"
    );
    assert_eq!(html.matches("Reason from the API").count(), 1, "{html}");
}

#[tokio::test]
async fn an_empty_queue_says_so_and_a_queue_the_api_cannot_read_is_an_error() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/platform/operations-attention", Some("ops-empty"))).await;
    assert_eq!(status, StatusCode::OK);
    assert!(html.contains("Nothing needs you") && html.contains(r#"<dt>Total</dt><dd class="stats__value">0</dd>"#), "{html}");
    assert!(!html.contains("Some sources are unavailable") && !html.contains("<table"), "{html}");
    let (status, _, html) = pilot.send(get("/platform/operations-attention", Some("ops-empty-partial"))).await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        html.contains("Some sources are unavailable") && html.contains("The API host did not return push-wake status."),
        "{html}"
    );
    assert!(!html.contains("Nothing needs you") && !html.contains("The queue is clear"), "{html}");
    let (status, _, _) = pilot.send(get("/platform/operations-attention", Some("ops-down"))).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
}

#[tokio::test]
async fn the_queue_is_drawn_again_on_a_change_and_stays_when_the_api_refuses_the_topic() {
    let pilot = Pilot::new().await;
    let events = pilot.events("/platform/operations-attention/live", "ops", 2).await;
    assert_eq!(events.len(), 2, "on the stream's opening and its change: {events:?}");
    for (event, data) in &events {
        assert_eq!(event, "patch");
        assert!(
            data.starts_with(r#"<div id="attention-queue">"#) && data.contains("Support case SR-1042 needs review"),
            "{data}"
        );
    }
    let topics: Vec<String> =
        pilot.calls.lock().unwrap().iter().filter(|c| c.path.starts_with("/api/realtime")).map(|c| c.path.clone()).collect();
    assert!(topics.iter().all(|p| p.contains("topic=platform-operations%3Aadmin%3Aoperations-attention")), "{topics:?}");

    let events = pilot.events("/platform/operations-attention/live", "ops-refused", 2).await;
    let kinds: Vec<_> = events.iter().map(|(event, _)| event.as_str()).collect();
    assert_eq!(kinds, ["end"], "the page's queue stays, and the element stops: {events:?}");
}

#[tokio::test]
async fn a_scopes_page_draws_its_journey_coverage_jobs_and_editions_from_the_catalog_api() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/scopes/scp_paf", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let calls: Vec<String> = pilot.catalog_calls().into_iter().map(|c| c.path).collect();
    for path in [
        "/api/catalog/scope-records/scp_paf/journey",
        "/api/catalog/provider-scope-mappings/coverage/scp_paf",
        "/api/catalog/source-observations/bulk-jobs/active?scopeRecordId=scp_paf",
        "/api/catalog/source-observations/bulk-jobs/active?scopeRecordId=scp_paf&status=completed",
        "/api/catalog/source-observations/merge-candidate-bulk-jobs/failed?scopeRecordId=scp_paf",
    ] {
        assert!(calls.iter().any(|c| c == path), "{path} in {calls:?}");
    }
    assert!(!calls.iter().any(|c| c.contains("alias-review")), "the API reads the editions' aliases: {calls:?}");
    assert!(html.contains("Paldean Fates") && html.contains(r#"href="/catalog/scopes""#), "{html}");
    // The journey: a pending Japanese alias is a conflict.
    assert!(html.contains(r#"data-status="current""#), "{html}");
    // The coverage: Confirm canonical record (a draft), Accept all available (map_1 only), each row.
    assert!(html.contains(r#"action="/catalog/scopes/scp_paf/publish""#), "{html}");
    assert!(
        html.contains(r#"<input type="hidden" name="mapping_ids" value="map_1"><input type="hidden" name="all" value="1">"#),
        "{html}"
    );
    assert!(html.contains("tcgplayer") && html.contains("pokemontcgio") && html.contains("cardmarket"), "{html}");
    assert!(html.contains(r#"<input type="hidden" name="intent" value="revoke">"#), "the mapped row can be revoked: {html}");
    // The jobs: running, failed with its reason, completed with its Catalog Item once, and the next page.
    assert!(html.contains(r#"data-candidate-review-job-id="job_run""#) && html.contains("The candidate moved."), "{html}");
    assert_eq!(html.matches(r#"data-promoted-catalog-item-id="itm_1""#).count(), 1, "{html}");
    // A running job says how many it has done of each, when its progress does, and lists nothing yet.
    assert!(html.contains("3 promoted · 0 deferred · 2 skipped · 1 failed"), "{html}");
    assert_eq!(html.matches("No outcome counts yet.").count(), 1, "{html}");
    assert_eq!(html.matches("Listed when the job ends.").count(), 2, "{html}");
    assert!(html.contains(r#"href="/catalog/scopes/scp_paf?jobs=c2" rel="next""#), "{html}");
    // The editions: English canonical, Japanese open with its candidate and its commands.
    assert_eq!(html.matches(r#"<details class="fold__fold" open>"#).count(), 1, "only what needs a decision is open: {html}");
    assert!(html.contains("Confidence is below high."), "{html}");
    assert!(html.contains(r#"data-language-edition-command="alias.defer""#), "{html}");
    // The import-to-promotion section: one read of the daily surface for the scope's own page, whose
    // journey the API composes from the Scope Record, its commands posting with the working set that
    // lands them back here.
    let daily = |location: &str| {
        format!("/api/catalog/source-observations/workbench-surfaces/daily?location={}", crate::api::segment(location))
    };
    let reads: Vec<&String> = calls.iter().filter(|c| c.contains("/workbench-surfaces/daily?")).collect();
    assert_eq!(reads, [&daily("/catalog/scopes/scp_paf")], "the journey's own read, and no other");
    assert!(html.contains("data-scope-workspace") && html.contains(r#"name="wb-stage""#), "the stages: {html}");
    assert!(html.contains(r#"action="/catalog/integrations/review?home=scp_paf""#), "a command carries the working set: {html}");
    assert!(!html.contains("data-import-context") && !html.contains("Run tcgdex"), "no import context bar or workset: {html}");
    assert!(!html.contains("The import-to-promotion workspace could not be read."), "the workspace is the pilot's: {html}");
    assert!(
        pilot.stylesheet(&html, "sections/catalog").await.is_some_and(|css| css.contains(".scope-page__stages")),
        "the page's stylesheet is the area's"
    );

    let (_, _, html) = pilot.send(get("/catalog/scopes/scp_paf?jobs=c2", Some("staff"))).await;
    assert!(pilot.catalog_calls().iter().any(|c| c.path.ends_with("&status=completed&cursor=c2")));
    assert!(html.contains(r#"href="/catalog/scopes/scp_paf">"#) && !html.contains("?jobs="), "first page, no next: {html}");
}

#[tokio::test]
async fn a_scopes_journey_says_what_its_candidates_wait_for() {
    let pilot = Pilot::new().await;
    // Blocked: how many, with a link to them, and what else waits.
    let (_, _, html) = pilot.send(get("/catalog/scopes/scp_blocked", Some("staff"))).await;
    for words in [
        "Needs review",
        "Candidates that can&#39;t be promoted until their conflicts are settled: 3",
        "Import this scope again to refresh them: 1",
        "Candidates ready to promote: 4",
        "Blocked: 3. Ready to promote: 4. Need a new import: 1",
        "Promoted: 22 of 30",
    ] {
        assert!(html.replace("&#x27;", "&#39;").contains(words), "{words}: {html}");
    }
    assert!(
        html.contains(
            r#"href="/catalog/scopes/scp_blocked?section=source-observation-review&amp;filter.status=has-conflicts#wb-candidates""#
        ),
        "{html}"
    );
    assert!(!html.contains("language-editions section below"), "it has no language link to review: {html}");

    // Every card promoted: complete, not ready to promote.
    let (_, _, html) = pilot.send(get("/catalog/scopes/scp_done", Some("staff"))).await;
    for words in ["This scope is complete", "Candidates promoted: 1547", "Nothing waits for review", "Promoted: 1547 of 1547"] {
        assert!(html.contains(words), "{words}: {html}");
    }
    assert!(!html.contains("This scope is ready to promote") && !html.contains("Show blocked candidates"), "{html}");

    // No card yet.
    let (_, _, html) = pilot.send(get("/catalog/scopes/scp_empty", Some("staff"))).await;
    assert!(html.contains("Nothing imported yet") && !html.contains("This scope is ready to promote"), "{html}");

    // A Catalog API that does not count them yet keeps its old words.
    let (_, _, html) = pilot.send(get("/catalog/scopes/scp_one", Some("staff"))).await;
    assert!(html.contains("No pending candidates") && html.contains("This scope is ready to promote"), "{html}");
}

#[tokio::test]
async fn a_scopes_running_review_job_can_be_cancelled_and_a_cancelled_one_says_what_it_left() {
    let pilot = Pilot::new().await;
    let action = |job: &str| format!("/catalog/scopes/scp_paf/review-jobs/{job}/cancel");
    let (_, _, html) = pilot.send(get("/catalog/scopes/scp_paf", Some("staff"))).await;
    // Only the jobs still running offer Cancel.
    for job in ["job_run", "job_counted"] {
        assert!(html.contains(&format!(r#"<form method="post" action="{}">"#, action(job))), "{html}");
    }
    assert!(html.contains("Cancel job") && html.matches("/review-jobs/").count() == 2, "{html}");
    assert!(html.contains("Cancelled: 1 processed, 2 left. A new job continues with what is left."), "{html}");
    assert!(html.contains("Cancelling a sync batch does not stop these jobs."), "{html}");

    let (status, headers, _) = pilot.send(post(&action("job_run"), "", false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let to = headers[header::LOCATION].to_str().unwrap().to_owned();
    assert!(to.starts_with("/catalog/scopes/scp_paf?") && to.contains("done=cancelled"), "{to}");
    let sent = pilot.catalog_writes();
    assert!(
        sent.iter().any(|c| c.path == "/api/catalog/source-observations/merge-candidate-bulk-jobs/job_run/cancel"),
        "{:?}",
        sent.iter().map(|c| &c.path).collect::<Vec<_>>()
    );

    // One that ended meanwhile: the page again, with the API's reason.
    let (status, _, html) = pilot.send(post(&action("job_done"), "", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.contains("This job already ended, so there was nothing to cancel."), "{html}");

    // A Catalog viewer sees the jobs without the command, and cannot send it.
    let before = pilot.catalog_writes().len();
    let (_, _, html) = pilot.send(get("/catalog/scopes/scp_paf", Some("catalog-viewer"))).await;
    assert!(html.contains(r#"data-candidate-review-job-id="job_run""#) && !html.contains("Cancel job"), "{html}");
    let (status, _, _) = pilot.send(post_as("catalog-viewer", &action("job_run"), "", false)).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "catalog.manage is needed");
    assert_eq!(pilot.catalog_writes().len(), before, "nothing was sent");
}

#[tokio::test]
async fn a_scopes_page_keeps_its_members_health_and_their_jobs_recovery() {
    let pilot = Pilot::new().await;
    let health = |html: &str| {
        let start = html.find(r#"data-catalog-scope-health="true""#).expect("the scope's health");
        let end = start + html[start..].find("</section>").expect("its end");
        html[start..end].to_owned()
    };
    let (status, _, html) = pilot.send(get("/catalog/scopes/scp_paf", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let part = health(&html);
    assert!(part.contains("Scope unit readiness and recovery") && part.contains("Degraded"), "{part}");
    // The member unit with its readiness and its provider's page; the Lorcast unit is not a member.
    assert!(part.contains(r#"data-catalog-health-unit="tcgplayer:pokemon:card""#), "{part}");
    assert!(!part.contains("lorcast:pokemon:card"), "{part}");
    assert!(part.contains("Add fixture coverage for this ingestion unit.") && part.contains("fixture_missing"), "{part}");
    assert!(
        part.contains(r#"href="/catalog/providers/tcgplayer?unitKey=tcgplayer%3Apokemon%3Acard""#)
            && part.contains("Provider setup: tcgplayer"),
        "{part}"
    );
    // The provenance of the scope's two reads, not the audit's.
    assert!(part.contains(r#"data-catalog-health-provenance="true""#), "{part}");
    assert!(part.contains("Unit readiness comes from the overview.") && part.contains("Job progress comes from durable jobs."));
    assert!(!part.contains("Audit projection is partial."), "{part}");
    // The member's job with its progress and recovery, posted with the working set; the job of
    // another scope is not drawn.
    assert!(part.contains(r#"data-catalog-scope-health-job="job_1""#) && part.contains("3/10 work units"), "{part}");
    assert!(!part.contains("job_other"), "{part}");
    assert!(part.contains(r#"action="/catalog/integrations/jobs/job_1?home=scp_paf""#), "{part}");
    assert!(part.contains(r#"value="retry""#) && part.contains(r#"value="cancel""#), "{part}");
    assert!(!part.contains("Resolution unavailable"), "{part}");

    // A job in the address that is not a member's: the resolution is unavailable.
    let (_, _, html) = pilot.send(get("/catalog/scopes/scp_paf?jobId=job_other", Some("staff"))).await;
    assert!(health(&html).contains("Resolution unavailable: the target is missing or deleted."), "{html}");

    // The member job's retry, posted as drawn, lands back on the scope with the job queued.
    let (status, headers, _) = pilot.send(post("/catalog/integrations/jobs/job_1?home=scp_paf", "command=retry", false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let to = headers[header::LOCATION].to_str().unwrap().to_owned();
    assert!(to.starts_with("/catalog/scopes/scp_paf?") && to.contains("done=queued"), "{to}");
    assert!(pilot.catalog_writes().iter().any(|c| c.path.contains("job_1")), "the retry reached the Catalog API");

    // A Catalog viewer sees the member's health without its commands, and cannot send one.
    let before = pilot.catalog_writes().len();
    let (_, _, html) = pilot.send(get("/catalog/scopes/scp_paf", Some("catalog-viewer"))).await;
    let part = health(&html);
    assert!(part.contains(r#"data-catalog-scope-health-job="job_1""#) && !part.contains(r#"value="retry""#), "{part}");
    let (status, _, _) =
        pilot.send(post_as("catalog-viewer", "/catalog/integrations/jobs/job_1?home=scp_paf", "command=retry", false)).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "catalog.manage is needed");
    assert_eq!(pilot.catalog_writes().len(), before, "nothing was sent");
}

#[tokio::test]
async fn a_scopes_journey_is_read_for_its_own_page_and_the_api_composes_it_from_the_scope_record() {
    let pilot = Pilot::new().await;
    // A provider or a hierarchy in the address is the scope's to choose; the API decides them. The
    // address's other keys pass through.
    let (status, _, html) =
        pilot.send(get("/catalog/scopes/scp_paf?languageCode=ja&providerKey=tcgplayer&seriesId=scp_other", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let reads: Vec<String> = pilot
        .calls
        .lock()
        .unwrap()
        .iter()
        .filter_map(|c| c.path.split_once("/workbench-surfaces/daily?location=").map(|(_, at)| at.to_owned()))
        .map(|at| percent_encoding::percent_decode_str(&at).decode_utf8_lossy().into_owned())
        .collect();
    assert_eq!(reads, ["/catalog/scopes/scp_paf?languageCode=ja"], "one read, with no hierarchy of the pilot's");
    assert!(html.contains("data-scope-workspace") && html.contains(r#"name="wb-stage""#), "the stages: {html}");
    assert!(
        html.contains(r#"action="/catalog/integrations/review?languageCode=ja&amp;home=scp_paf""#),
        "a command carries the page's working set: {html}"
    );

    let (status, headers, _) = pilot
        .send(post("/catalog/integrations/review?languageCode=ja&home=scp_paf", "action=defer&observation=obs_1", false))
        .await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let to = headers[header::LOCATION].to_str().unwrap().to_owned();
    assert!(to.starts_with("/catalog/scopes/scp_paf?languageCode=ja&") && to.contains("done=queued"), "{to}");
}

#[tokio::test]
async fn a_scopes_page_links_each_entitys_evidence_and_opens_the_timeline_the_api_resolved() {
    let pilot = Pilot::new().await;
    let drawer = |html: &str| {
        let at = html.find(r#"id="scope-evidence-audit""#)?;
        let tag = html[..at].rfind("<details")?;
        Some(html[tag..].split('>').next().unwrap().contains(" open"))
    };
    let (status, _, html) = pilot.send(get("/catalog/scopes/scp_paf", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("data-scope-evidence-links"), "{html}");
    for reference in ["scope%2Fscp_paf", "candidate%2Fcand_1", "source-observation%2Fobs_1", "import-job%2Fjob_1"] {
        assert!(html.contains(&format!(r#"href="/catalog/scopes/scp_paf?evidenceRef={reference}""#)), "{reference}: {html}");
    }
    assert!(!html.contains("evidenceRef=scope%2Fscp_paf&amp;home="), "a link is the page's, not the working set's: {html}");
    assert_eq!(drawer(&html), None, "no timeline without a reference: {html}");

    let (status, _, html) = pilot.send(get("/catalog/scopes/scp_paf?evidenceRef=candidate%2Fcand_1", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert_eq!(drawer(&html), Some(true), "a resolved reference opens it: {html}");
    assert!(html.contains("Candidate cand_1 reviewed."), "{html}");
    let read = pilot.calls.lock().unwrap().iter().rev().find(|c| c.path.contains("/workbench-surfaces/daily?")).cloned().unwrap();
    assert!(read.path.contains("evidenceRef%3Dcandidate%252Fcand_1"), "the API resolves it: {}", read.path);

    let (_, _, html) = pilot.send(get("/catalog/scopes/scp_paf?evidenceRef=import-job%2Fjob_gone", Some("staff"))).await;
    assert_eq!(drawer(&html), Some(false), "one the API did not find stays closed: {html}");
    assert!(html.contains("No associated evidence"), "{html}");
}
#[tokio::test]
async fn a_command_from_a_scopes_workspace_lands_back_on_the_scope_and_the_address_keeps_its_working_set() {
    let pilot = Pilot::new().await;
    // A provider in the address is the scope's to choose, as admin-web drops it; the review's page stays.
    let (status, _, html) = pilot.send(get("/catalog/scopes/scp_paf?providerKey=tcgplayer&reviewOffset=25", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let read = pilot.calls.lock().unwrap().iter().rev().find(|c| c.path.contains("/workbench-surfaces/daily?")).cloned().unwrap();
    let location =
        percent_encoding::percent_decode_str(read.path.split_once("location=").unwrap().1).decode_utf8_lossy().into_owned();
    assert_eq!(location, "/catalog/scopes/scp_paf?reviewOffset=25", "no provider, no hierarchy and no home");
    assert!(
        html.contains(r#"href="/catalog/scopes/scp_paf?productLineName=pokemon&amp;"#),
        "the review's status and page links stay on the scope: {html}"
    );

    let context = "home=scp_paf";
    let (status, headers, _) =
        pilot.send(post(&format!("/catalog/integrations/review?{context}"), "action=defer&observation=obs_1", false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let to = headers[header::LOCATION].to_str().unwrap().to_owned();
    assert!(to.starts_with("/catalog/scopes/scp_paf?") && to.contains("done=queued"), "{to}");
    let (status, _, html) = pilot.send(get(&to, Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("Command queued"), "the scope's toast: {html}");
    assert!(
        daily_writes(&pilot).iter().any(|c| c.path == "/api/catalog/source-observations/bulk-defer/jobs"),
        "the defer was sent"
    );

    // Refused without the runtime: the scope's page again for the same working set, with the API's
    // reason; with it, the reason is patched into the section's notice.
    let at = format!("/catalog/integrations/review?{context}");
    let (status, _, html) = pilot.send(post(&at, "action=reject&observation=obs_1", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(html.contains("A reason is required to reject observations."), "{html}");
    assert!(html.contains("data-scope-workspace") && html.contains(r#"name="wb-stage""#), "the scope's page: {html}");
    // The same working set: the page builds it from the address again.
    assert!(
        html.contains(&format!(r#"action="/catalog/integrations/review?{context}""#)),
        "its commands keep the working set: {html}"
    );
    // Nothing checked: the API refuses it, and the page says the API's reason.
    let bulk = |pilot: &Pilot| daily_writes(pilot).iter().filter(|c| c.path.contains("/bulk-")).count();
    let before = bulk(&pilot);
    for body in ["action=reject&reason=Duplicate", "action=defer"] {
        let (status, _, html) = pilot.send(post(&at, body, false)).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}: {html}");
        assert!(
            html.contains("Bulk review requires selected observations or an explicit review scope.")
                && html.contains("data-scope-workspace"),
            "{body}: {html}"
        );
    }
    assert_eq!(bulk(&pilot), before + 2, "each was sent, and the API refused it");
    // A command from the daily workbench itself, refused, is the daily workbench again.
    let daily = "productLineName=pokemon&productLineId=scp_pokemon&seriesId=scp_sv&expansionId=scp_paf\
                 &expansionName=Paldean%20Fates&scopeRecordId=scp_paf&languageCode=en";
    let (status, _, html) =
        pilot.send(post(&format!("/catalog/integrations/review?{daily}"), "action=reject&observation=obs_1", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(html.contains("A reason is required to reject observations.") && !html.contains("data-scope-workspace"), "{html}");
    let (status, _, patch) = pilot.send(post(&at, "action=reject&observation=obs_1", true)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{patch}");
    assert!(patch.contains("A reason is required to reject observations.") && !patch.contains("wb-stage"), "{patch}");
}

#[tokio::test]
async fn a_scope_with_one_edition_reads_no_alias_review_and_a_failed_read_is_its_sections_banner() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/scopes/scp_one", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK);
    assert!(!pilot.catalog_calls().iter().any(|c| c.path.contains("alias-review")), "the API reads the editions' aliases");
    assert!(!html.contains("scope-editions"), "{html}");

    let (status, _, html) = pilot.send(get("/catalog/scopes/scp_down", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "as admin-web's loader degrades them: {html}");
    assert!(html.matches(r#"role="status""#).count() >= 3, "the journey's and both banners: {html}");
    assert!(!html.contains("Accept all"), "no commands over a coverage that could not be read: {html}");
    assert!(
        html.contains("The import-to-promotion workspace could not be read.")
            && html.contains(r#"href="/catalog/scopes/scp_down">Read the workspace again</a>"#)
            && !html.contains(r#"name="wb-stage""#),
        "a workspace that cannot be read is its section's banner and a link to read it again: {html}"
    );

    let (status, _, _) = pilot.send(get("/catalog/scopes/scp_gone", Some("staff"))).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _, _) = pilot.send(get("/catalog/scopes/scp_paf", Some("reader"))).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "catalog.view is needed");
}

#[tokio::test]
async fn a_scopes_coverage_writes_send_the_commands_and_redirect_with_the_toast() {
    let pilot = Pilot::new().await;
    let (status, headers, _) =
        pilot.send(post("/catalog/scopes/scp_paf/coverage", "intent=accept&mapping_ids=map_1&all=1", false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let to = headers[header::LOCATION].to_str().unwrap().to_owned();
    assert!(to.starts_with("/catalog/scopes/scp_paf?afterWrite=") && to.ends_with("&done=available_accepted&count=1"), "{to}");
    pilot.send(post("/catalog/scopes/scp_paf/coverage", "intent=revoke&mapping_ids=map_2&reason=Wrong+set", true)).await;
    pilot
        .send(post(
            "/catalog/scopes/scp_paf/coverage/propose",
            "provider_key=tcgplayer&unit_key=sv&set_id=sv4pt5&set_name=&confidence=high&accept=1",
            true,
        ))
        .await;
    pilot.send(post("/catalog/scopes/scp_paf/publish", "", true)).await;
    let writes = pilot.catalog_writes();
    let sent: Vec<(String, Value)> =
        writes.iter().map(|w| (w.path.clone(), serde_json::from_str(&w.body).unwrap_or(Value::Null))).collect();
    assert_eq!(
        sent,
        [
            ("/api/catalog/provider-scope-mappings/commands".to_owned(), json!({ "intent": "accept", "mappingIds": ["map_1"] })),
            (
                "/api/catalog/provider-scope-mappings/commands".to_owned(),
                json!({ "intent": "revoke", "mappingIds": ["map_2"], "reason": "Wrong set" })
            ),
            (
                "/api/catalog/provider-scope-mappings/propose".to_owned(),
                json!({ "scopeRecordId": "scp_paf", "providerKey": "tcgplayer", "unitKey": "sv",
                        "coordinates": { "setId": "sv4pt5", "setName": null }, "confidence": "high", "autoAccept": true })
            ),
            ("/api/catalog/reference-records/scp_paf/publish".to_owned(), Value::Null),
        ]
    );
    let (_, _, html) = pilot.send(get(&to, Some("staff"))).await;
    assert!(html.contains("1 mappings accepted."), "the toast says how many: {html}");
}

#[tokio::test]
async fn a_scope_can_propose_and_accept_a_no_equivalent_mapping_without_set_coordinates() {
    let pilot = Pilot::new().await;
    let (status, headers, _) = pilot
        .send(post(
            "/catalog/scopes/scp_paf/coverage/propose",
            "provider_key=ygoprodeck&unit_key=card&disposition=no-equivalent&disposition_reason=OCG-only+set&accept=1",
            false,
        ))
        .await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert!(headers[header::LOCATION].to_str().unwrap().starts_with("/catalog/scopes/scp_paf?afterWrite="));
    let writes = pilot.catalog_writes();
    assert_eq!(writes.len(), 1);
    let body: Value = serde_json::from_str(&writes[0].body).unwrap();
    assert_eq!(
        body,
        json!({
            "scopeRecordId": "scp_paf",
            "providerKey": "ygoprodeck",
            "unitKey": "card",
            "confidence": "manual",
            "autoAccept": true,
            "disposition": "no-equivalent",
            "dispositionReason": "OCG-only set",
        })
    );
}

#[tokio::test]
async fn a_coverage_row_offers_no_equivalent_without_typed_provider_values_or_without_manage() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/scopes/scp_paf", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(
        html.contains(r#"action="/catalog/scopes/scp_paf/coverage/propose""#)
            && html.contains(r#"name="provider_key" value="tcgplayer""#)
            && html.contains(r#"name="unit_key" value="tcgplayer:pokemon:single-card:source-observation-import""#)
            && html.contains(r#"name="disposition" value="no-equivalent""#)
            && html.contains(r#"name="accept" value="1""#)
            && html.contains(r#"name="disposition_reason" required"#),
        "the coverage row supplies the provider and unit and asks only for the reason: {html}"
    );
    let (status, _, html) = pilot.send(get("/catalog/scopes/scp_paf", Some("catalog-viewer"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(!html.contains(r#"name="disposition" value="no-equivalent""#), "a viewer cannot propose it: {html}");
}

#[tokio::test]
async fn the_unmapped_scope_inbox_lists_what_waits_and_filters_by_domain() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/scope-coverage", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("<title>Unmapped Scope Inbox | Catalog Admin"), "{html}");
    assert!(html.contains("Scope records: 1. Pending proposals: 2, high-confidence: 1."), "{html}");
    assert!(
        html.contains("Paldean Fates") && html.contains("New canonical record") && html.contains("2 pending (1 high-confidence)")
    );
    assert!(html.contains(r#"href="/catalog/scope-coverage/scp_paf""#), "Review opens its coverage: {html}");
    assert!(html.contains(r#"aria-hidden="true">Pending proposals</span>"#), "a row is a card on a phone: {html}");

    let (status, _, html) = pilot.send(get("/catalog/scope-coverage?product_domain=magic", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK);
    assert!(html.contains("Nothing pending review") && html.contains(r#"<option value="magic" selected>"#), "{html}");
    let (status, _, _) = pilot.send(get("/catalog/scope-coverage", Some("reader"))).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "catalog.view is needed");
}

#[tokio::test]
async fn the_proposed_sets_are_listed_by_filter_and_page_with_fields_for_missing_facts() {
    let pilot = Pilot::new().await;
    let (_, _, html) = pilot.send(get("/catalog/scope-coverage", Some("staff"))).await;
    assert!(html.contains(r#"href="/catalog/scopes/proposed""#), "the inbox leads here: {html}");

    let uri = "/catalog/scopes/proposed?search=time&product_domain=magic&scope_kind=set";
    let (status, _, html) = pilot.send(get(uri, Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let read = "/api/catalog/provider-scope-discovery/canonical-scope-record-proposals?reviewStatus=proposed\
                &search=time&productDomain=magic&scopeKind=set&limit=50&offset=0";
    assert!(pilot.catalog_calls().iter().any(|c| c.path == read), "{:?}", pilot.catalog_calls());
    assert!(html.contains("51 proposed sets") && html.contains(r#"<option value="magic" selected>"#), "{html}");
    assert!(html.contains("2006-10-06") && !html.contains("Release date of Time Spiral"), "a known date is text: {html}");
    assert!(html.contains("Set code of Mystery Booster") && html.contains("Release date of Mystery Booster"), "{html}");
    assert_eq!(html.matches(r#"name="code""#).count(), 2, "each row sends one code, so the lists pair: {html}");
    assert_eq!(html.matches(r#"name="date""#).count(), 2, "{html}");
    assert!(html.contains("page=2"), "the next page: {html}");

    let (_, _, html) = pilot.send(get("/catalog/scopes/proposed", Some("catalog-viewer"))).await;
    assert!(html.contains("Mystery Booster") && html.contains("51 proposed sets"), "{html}");
    assert!(!html.contains(r#"name="ids""#) && !html.contains(r#"name="code""#), "a viewer cannot create: {html}");
    let (_, _, html) = pilot.send(get("/catalog/scopes/proposed?search=none", Some("staff"))).await;
    assert!(html.contains("No proposed sets") && !html.contains("Create chosen sets"), "{html}");
    let (_, _, html) = pilot.send(get("/catalog/scopes/proposed?page=9", Some("staff"))).await;
    assert!(html.contains("Alliances"), "past the last page is the last one: {html}");
    let (status, _, _) = pilot.send(get("/catalog/scopes/proposed?search=down", Some("staff"))).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
}

/// The bar's script rewrites only the buttons whose markup names the words to put there. Create is marked
/// as waiting for a checked row and names none, so it says what it does however many rows are checked.
#[tokio::test]
async fn the_button_that_creates_sets_gives_the_script_no_other_words_for_itself() {
    let pilot = Pilot::new().await;
    let (_, _, html) = pilot.send(get("/catalog/scopes/proposed", Some("staff"))).await;
    assert!(html.contains(r#"data-checked>Create chosen sets</button>"#), "{html}");
    assert!(!html.contains("data-checked=") && !html.contains("preview:@"), "{html}");
}

/// The same button in a browser, with the script and without it, from the first row checked to the answer.
#[tokio::test]
#[ignore = "requires Playwright Chromium; run explicitly for changes to the proposed sets or the bulk bar"]
async fn proposed_sets() {
    let calls = exercise_browser("../scripts/smoke-proposed-sets.mjs", "create").await;
    let calls = calls.lock().unwrap();
    let sent: Vec<Value> =
        calls.iter().filter(|c| c.method != Method::GET).map(|c| serde_json::from_str(&c.body).unwrap()).collect();
    let known = json!({ "proposals": [{ "proposalId": "prp_known" }] });
    assert_eq!(sent, [known.clone(), known.clone(), known], "one creation per window and mode, of the set checked");
}

#[tokio::test]
async fn creating_the_chosen_sets_says_what_became_of_each_and_offers_their_sync() {
    let pilot = Pilot::new().await;
    let form = "ids=prp_known&ids=prp_blank&row=prp_known&code=&date=&row=prp_blank&code=+MB1+&date=";
    let (status, _, html) = pilot.send(post_as("staff", "/catalog/scopes/proposed?product_domain=magic", form, false)).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let writes = pilot.catalog_writes();
    let sent: Value = serde_json::from_str(&writes.last().unwrap().body).unwrap();
    assert_eq!(
        sent,
        json!({ "proposals": [{ "proposalId": "prp_known" }, { "proposalId": "prp_blank", "officialSetCode": "MB1" }] })
    );
    assert!(html.contains("2 sets are in the Catalog.") && html.contains("4 sets were not created or not finished."), "{html}");
    assert!(html.contains(r#"href="/catalog/scopes/scp_tsp""#) && html.contains("2 provider sources accepted"), "{html}");
    assert!(html.contains("another set already uses this source.") && html.contains("Time Spiral Timeshifted"), "{html}");
    assert!(html.contains(r#"href="/catalog/scope-coverage/scp_tsp""#), "where to review it: {html}");
    assert!(html.contains("It needs a release date."), "what is missing, in words: {html}");
    assert!(html.contains(r#"href="/catalog/scopes/scp_chr""#), "the set it may already be: {html}");
    assert!(html.contains("Send the proposal again to finish it.") && html.contains("reached. Create it again."), "{html}");
    assert!(html.contains(r#"value="scp_tsp,scp_mir""#), "the sync preview takes the sets that exist: {html}");
    assert!(html.contains(r#"value="MB1""#), "what was typed stays on a set that is still proposed: {html}");
    assert!(html.contains(r#"product_domain=magic""#), "the list keeps its filter: {html}");
}

#[tokio::test]
async fn a_creation_that_is_not_sent_refused_or_unanswered_says_so_and_keeps_the_form() {
    let pilot = Pilot::new().await;
    let uri = "/catalog/scopes/proposed";
    let (status, _, html) = pilot.send(post_as("staff", uri, "row=prp_blank&code=MB1&date=", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.contains("Choose at least one set to create.") && html.contains(r#"value="MB1""#), "{html}");
    assert!(pilot.catalog_writes().is_empty(), "nothing was sent");

    let (status, _, html) = pilot.send(post_as("staff", uri, "ids=prp_busy", false)).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert!(html.contains("Another request is creating Scope Records."), "{html}");
    let (status, _, html) = pilot.send(post_as("staff", uri, "ids=prp_broken", false)).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert!(html.contains("nothing is created twice"), "it may have worked, and sending again is safe: {html}");

    // The answer outlives a list that cannot be read after it.
    let (status, _, html) = pilot.send(post_as("staff", "/catalog/scopes/proposed?search=down", "ids=prp_known", false)).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("2 sets are in the Catalog.") && html.contains("Reload the page to see them."), "{html}");
    assert!(!html.contains("No proposed sets"), "a list that failed is not an empty one: {html}");
}

#[tokio::test]
async fn a_scopes_coverage_page_writes_through_the_scope_routes_and_comes_back() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/scope-coverage/scp_paf", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains(r#"href="/catalog/scope-coverage">Unmapped Scope Inbox</a>"#), "the way back: {html}");
    assert!(html.contains(r#"action="/catalog/scopes/scp_paf/coverage?via=coverage""#), "{html}");
    assert!(
        html.contains(r#"action="/catalog/scopes/scp_paf/publish?via=coverage""#),
        "a draft's Confirm canonical record: {html}"
    );

    let (status, headers, _) =
        pilot.send(post("/catalog/scopes/scp_paf/coverage?via=coverage", "intent=accept&mapping_ids=map_1", false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let to = headers[header::LOCATION].to_str().unwrap().to_owned();
    assert!(to.starts_with("/catalog/scope-coverage/scp_paf?afterWrite=") && to.ends_with("&done=mapping_accepted"), "{to}");
    let (_, _, html) = pilot.send(get(&to, Some("staff"))).await;
    assert!(html.contains("Mapping accepted."), "the toast: {html}");

    let (status, _, html) = pilot
        .send(post("/catalog/scopes/scp_paf/coverage?via=coverage", "intent=reject&mapping_ids=map_1&reason=refuse", false))
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.contains("The mapping moved meanwhile.") && html.contains("Unmapped Scope Inbox</a>"), "refused, here: {html}");

    let (status, _, html) = pilot.send(get("/catalog/scope-coverage/scp_down", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "a coverage that cannot be read is a banner: {html}");
    assert!(main_of(&html).contains(r#"role="status""#) && !html.contains("Accept all"), "{html}");
    let (status, _, _) = pilot.send(get("/catalog/scope-coverage/scp_gone", Some("staff"))).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "an unknown scope");
}

#[tokio::test]
async fn a_scope_write_without_its_reason_or_refused_is_the_page_again_with_the_message() {
    let pilot = Pilot::new().await;
    let (status, _, html) =
        pilot.send(post("/catalog/scopes/scp_paf/coverage", "intent=reject&mapping_ids=map_1&reason=+", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.contains(r#"role="alert""#) && html.contains("Paldean Fates"), "{html}");
    assert!(pilot.catalog_writes().is_empty(), "nothing sent");

    let (status, _, html) =
        pilot.send(post("/catalog/scopes/scp_paf/coverage", "intent=reject&mapping_ids=map_1&reason=refuse", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.contains("The mapping moved meanwhile."), "the API's refusal: {html}");

    let (status, _, html) =
        pilot.send(post("/catalog/scopes/scp_paf/coverage/propose", "provider_key=tcgplayer&unit_key=", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.contains(r#"value="tcgplayer""#) && html.contains("Enter the provider, the unit"), "the dialog, open: {html}");
    let (status, _, html) = pilot
        .send(post("/catalog/scopes/scp_paf/coverage/propose", "provider_key=refuse&unit_key=u&set_name=Paldean", false))
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.contains("The mapping moved meanwhile.") && html.contains(r#"value="refuse""#), "{html}");

    let (status, _, _) = pilot.send(post("/catalog/scopes/scp_paf/coverage", "intent=forget&mapping_ids=map_1", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "an intent the form does not offer");
}

#[tokio::test]
async fn an_editions_alias_commands_post_the_alias_review_and_defer_writes_nothing() {
    let pilot = Pilot::new().await;
    let (status, headers, _) =
        pilot.send(post("/catalog/scopes/scp_paf/aliases", "intent=alias.defer&alias_hashes=ah_ja", true)).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let to = headers["corten-location"].to_str().unwrap().to_owned();
    assert_eq!(to, "/catalog/scopes/scp_paf?done=alias_deferred");
    assert!(pilot.catalog_writes().is_empty(), "defer has no command");
    let (_, _, html) = pilot.send(get(&to, Some("staff"))).await;
    assert!(html.contains("Left for later"), "admin-web's words for a defer: {html}");

    pilot.send(post("/catalog/scopes/scp_paf/aliases", "intent=alias.accept&alias_hashes=ah_ja", true)).await;
    pilot.send(post("/catalog/scopes/scp_paf/aliases", "intent=alias.reject&alias_hashes=ah_ja&reason=Not+this+set", true)).await;
    let (status, _, _) =
        pilot.send(post("/catalog/scopes/scp_paf/aliases", "intent=alias.revoke&alias_hashes=ah_ja", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "a revoke needs its reason");
    let bodies: Vec<Value> = pilot.catalog_writes().iter().map(|w| serde_json::from_str(&w.body).unwrap()).collect();
    assert_eq!(
        bodies,
        [
            json!({ "intent": "accept", "aliasHashes": "ah_ja" }),
            json!({ "intent": "reject", "aliasHashes": "ah_ja", "reason": "Not this set" }),
        ]
    );
}

#[tokio::test]
async fn a_catalog_viewer_sees_a_scope_without_its_commands_and_cannot_write() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/scopes/scp_paf", Some("catalog-viewer"))).await;
    assert_eq!(status, StatusCode::OK);
    assert!(!html.contains("/catalog/scopes/scp_paf/coverage") && !html.contains("/publish"), "{html}");
    assert!(html.contains(r#"data-language-edition-command="alias.accept""#), "{html}");
    assert!(html.contains(r#"<button type="submit" class="#) && html.contains(" disabled>"), "off, as admin-web's: {html}");
    let (status, _, _) = pilot.send(post_as("catalog-viewer", "/catalog/scopes/scp_paf/publish", "", false)).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "catalog.manage is needed");
    assert!(pilot.catalog_writes().is_empty());
}

// Catalog > a Source Observation (/catalog/source-observations/{id}).

#[tokio::test]
async fn a_source_observation_shows_its_values_and_offers_what_its_status_allows() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/source-observations/obs_card", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("<title>Pikachu | Catalog Admin</title>"), "{html}");
    assert!(
        html.contains("tcgdex-cards@3") && html.contains("Atsuko Nishida") && html.contains("<dd>Base</dd>"),
        "the expansion falls back to the set: {html}"
    );
    assert!(html.contains(r#"src="https://images.example/pikachu.png""#), "{html}");
    assert!(!html.contains("refused.example"), "only the picture the API allows: {html}");
    assert!(
        html.contains(r#"value="promote""#) && html.contains(r#"value="reject""#) && html.contains(r#"name="reason""#),
        "{html}"
    );
    assert!(html.contains(r#"href="/catalog/integrations?section=workbench""#), "the way back is the pilot's workbench: {html}");

    let (_, _, html) = pilot.send(get("/catalog/source-observations/obs_product", Some("staff"))).await;
    assert!(html.contains(r#"value="promote""#) && !html.contains(r#"value="reject""#), "a changed one is promoted only: {html}");
    assert!(html.contains("sku-1, sku-2") && html.contains("<dd>2</dd>") && !html.contains("Card Number"), "{html}");
    assert!(!html.contains("refused.example") && !html.contains(r#"width="180""#), "its picture is not allowed: {html}");

    let (_, _, html) = pilot.send(get("/catalog/source-observations/obs_done", Some("staff"))).await;
    assert!(!html.contains(r#"value="promote""#) && html.contains("cat_pika") && html.contains("pokemon-cards@2"), "{html}");

    // A set reference is stored without image URLs: its page draws with no image, as admin-web's.
    let (status, _, html) = pilot.send(get("/catalog/source-observations/obs_set", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("<title>Starter Deck Kaiba | Catalog Admin</title>"), "{html}");
    assert!(!html.contains(r#"width="180""#), "no image is drawn: {html}");

    let (_, _, html) = pilot.send(get("/catalog/source-observations/obs_card", Some("catalog-viewer"))).await;
    assert!(!html.contains(r#"value="promote""#), "a viewer reviews nothing: {html}");
    let (status, _, _) = pilot.send(get("/catalog/source-observations/obs_missing", Some("staff"))).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _, _) = pilot.send(get("/catalog/source-observations/obs_down", Some("staff"))).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
}

#[tokio::test]
async fn a_review_posts_the_api_its_body_and_a_refusal_is_the_forms_message() {
    let pilot = Pilot::new().await;
    let (status, headers, _) = pilot
        .send(post_as("staff", "/catalog/source-observations/obs_card", "action=reject&reason=&status=observed", false))
        .await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let to = headers[header::LOCATION].to_str().unwrap();
    assert!(to.starts_with("/catalog/source-observations/obs_card?") && to.contains("done=rejected"), "{to}");
    let (status, _, _) =
        pilot.send(post_as("staff", "/catalog/source-observations/obs_product", "action=promote&status=changed", false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let writes = pilot.catalog_writes();
    assert_eq!(writes.len(), 2, "{writes:?}");
    assert_eq!(writes[0].path, "/api/catalog/source-observations/obs_card/reject");
    assert_eq!(serde_json::from_str::<Value>(&writes[0].body).unwrap(), json!({ "reason": "Rejected during review." }));
    assert_eq!(writes[1].path, "/api/catalog/source-observations/obs_product/promote");
    assert_eq!(serde_json::from_str::<Value>(&writes[1].body).unwrap(), json!({ "promoteAsDraft": false }));

    let (_, _, html) = pilot.send(get("/catalog/source-observations/obs_card?done=rejected", Some("staff"))).await;
    assert!(html.contains("Source observation rejected"), "the toast: {html}");

    let (status, _, html) =
        pilot.send(post_as("staff", "/catalog/source-observations/obs_held", "action=promote&status=observed", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(
        html.contains("Promotion is paused for this provider.") && html.contains("<title>"),
        "the whole page without JavaScript: {html}"
    );
    let (status, _, html) =
        pilot.send(post_as("staff", "/catalog/source-observations/obs_held", "action=promote&status=observed", true)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(
        html.contains("Promotion is paused for this provider.")
            && !html.contains("<title>")
            && html.contains(r#"value="reject""#),
        "the form as a patch: {html}"
    );

    let before = pilot.catalog_writes().len();
    let (status, _, _) =
        pilot.send(post_as("catalog-viewer", "/catalog/source-observations/obs_card", "action=promote", false)).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "catalog.manage is needed");
    let (status, _, _) = pilot.send(post_as("staff", "/catalog/source-observations/obs_card", "action=archive", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "an action the form does not offer");
    assert_eq!(pilot.catalog_writes().len(), before);
}

// Projection Operations (/platform/projections).

const GROUP_KEY: &str = "settlement-fulfillment-source-projection:fulfillment:v2";

fn projection_operation(id: &str, kind: &str, state: &str, updated_at: &str) -> Value {
    json!({
        "operationId": id,
        "operationKind": kind,
        "state": state,
        "contextName": "settlement",
        "projectionName": "settlement-fulfillment-source-projection",
        "projectionKey": null,
        "streamId": null,
        "requestedByUserId": "usr_1",
        "claimOwnerId": null,
        "requestedAt": "2026-10-28T10:00:00.000Z",
        "startedAt": null,
        "updatedAt": updated_at,
        "completedAt": null,
        "error": if state == "failed" { json!({ "message": "Rebuild failed." }) } else { Value::Null },
    })
}

/// The console as the API answers it: a degraded group with blocked streams and poison events
/// (sent as counts only, as the API does: chase-sets/chase-sets#10710), a running operation and a
/// failed one, and the API's triage of them.
fn projections_console() -> Value {
    json!({
        "summary": { "status": "degraded", "totalGroups": 2, "caughtUpGroups": 1, "behindGroups": 0, "errorGroups": 0, "runningGroups": 0, "outstandingEventCount": "12345" },
        "projectionGroups": [
            {
                "projectionName": "settlement-fulfillment-source-projection",
                "projectionRevision": 2,
                "storedProjectionRevision": 1,
                "revisionStale": false,
                "targetContextName": "settlement",
                "sourceContextNames": ["fulfillment"],
                "ownedTables": ["settlement_order_fulfillment_sources"],
                "requiredDuringBootstrap": false,
                "initialized": true,
                "caughtUp": false,
                "state": "degraded",
                "lastError": null,
                "outstandingEventCount": "0",
                "sourceLagEventCount": "0",
                "applicableLagEstimate": "0",
                "blockedStreamCount": 1,
                "poisonEventCount": 1,
                "updatedAt": "2026-10-28T10:00:00.000Z",
                "subscriptions": [{
                    "checkpointKey": GROUP_KEY,
                    "sourceContextName": "fulfillment",
                    "targetContextName": "settlement",
                    "subscriptionVersion": 2,
                    "lastGlobalPosition": "47",
                    "sourceHeadGlobalPosition": "47",
                    "outstandingEventCount": "0",
                    "state": "degraded",
                    "lastError": null,
                    "blockedStreamCount": 1,
                    "poisonEventCount": 1
                }]
            },
            {
                "projectionName": "auth-session-projection",
                "projectionRevision": 1,
                "storedProjectionRevision": 1,
                "targetContextName": "auth",
                "state": "caught-up",
                "caughtUp": true,
                "initialized": true,
                "outstandingEventCount": "0",
                "blockedStreamCount": 0,
                "poisonEventCount": 0,
                "updatedAt": "2026-10-28T10:00:00.000Z",
                "subscriptions": []
            }
        ],
        "blockedProjections": [{ "projectionKey": GROUP_KEY, "blockedStreamCount": 1, "poisonEventCount": 1 }],
        "projectionStatusSource": "worker-snapshot",
        "workers": [{ "worker_id": "platform-worker-1", "worker_kind": "platform-worker", "worker_state": "active" }],
        "workerHeartbeatHistory": { "expiredWithinDiagnosticWindowCount": 16 },
        "runners": [],
        "operations": [
            projection_operation("op_run", "rebuild-projection-group", "running", "2026-10-28T10:01:00.000Z"),
            projection_operation("op_fail", "rebuild-context", "failed", "2026-10-28T09:00:00.000Z"),
        ],
        "operationSummary": { "queuedCount": "0", "runningCount": "1", "failedCount": "1", "cancelRequestedCount": "0", "oldestRunningAt": "2026-10-28T10:00:00.000Z" },
        "attentionItems": [
            { "id": "degraded-groups", "label": "Degraded projection groups", "detail": "One or more projection groups report degraded or error state.", "tone": "danger", "count": 1, "targetTab": "groups" },
            { "id": "failed-operations", "label": "Failed operations", "detail": "Projection work reached a terminal failure.", "tone": "danger", "count": 1, "targetTab": "operations" }
        ],
        "repairQueue": [
            { "kind": "operation", "targetId": "op_fail", "label": "rebuild-context", "detail": "settlement", "state": "failed", "tone": "danger", "contextName": "settlement" },
            { "kind": "projection-group", "targetId": "settlement:settlement-fulfillment-source-projection", "label": "settlement-fulfillment-source-projection", "detail": "settlement projection group; poison events: 1; blocked streams: 1", "state": "degraded", "tone": "warning", "contextName": "settlement", "projectionName": "settlement-fulfillment-source-projection" },
            { "kind": "blocked-stream", "targetId": format!("{GROUP_KEY}:fulfillment.shipment-shp_1"), "label": "fulfillment.shipment-shp_1", "detail": GROUP_KEY, "state": "blocked", "tone": "warning", "contextName": GROUP_KEY, "projectionName": GROUP_KEY, "projectionKey": GROUP_KEY, "streamId": "fulfillment.shipment-shp_1" },
            { "kind": "worker", "targetId": "platform-worker-2", "label": "platform-worker-2", "detail": "platform-worker", "state": "stale", "tone": "warning" }
        ],
        "activeWorkerCount": 1,
        "staleWorkerCount": 0
    })
}

/// The projections API. `projections-down` fails the console's read, `projections-nowake` the wake
/// read; staff who may only look are refused every write, as the API refuses them. A rebuild
/// without its confirm word is refused, as the API refuses it.
fn projections_api(method: &Method, rest: &str, cookie: &str, body: &str) -> Response {
    let view_only = !cookie.contains("chase_sets_session=projections-operator");
    let queued = |id: &str, kind: &str| {
        let operation = projection_operation(id, kind, "queued", "2026-10-28T10:10:00.000Z");
        (StatusCode::ACCEPTED, Json(json!({ "operation": operation }))).into_response()
    };
    match (method.clone(), rest) {
        (Method::GET, "") if cookie.contains("chase_sets_session=projections-down") => {
            refusal(StatusCode::INTERNAL_SERVER_ERROR, "internal", "Failed.")
        }
        (Method::GET, "") => Json(projections_console()).into_response(),
        (Method::GET, "/wake-status") if cookie.contains("chase_sets_session=projections-nowake") => {
            refusal(StatusCode::INTERNAL_SERVER_ERROR, "internal", "Failed.")
        }
        (Method::GET, "/wake-status") => Json(json!({
            "generatedAt": "2026-10-28T10:00:00.000Z",
            "attentionItems": [{ "id": "wake-failed", "label": "Failed wake intents", "detail": "Wake intents failed.", "tone": "warning", "targetTab": "wake" }]
        }))
        .into_response(),
        (Method::GET, "/settlement-fulfillment-source-projection%3Afulfillment%3Av2/blocked-streams") => Json(json!({
            "projectionKey": GROUP_KEY,
            "blockedStreams": [{
                "projectionKey": GROUP_KEY,
                "streamId": "fulfillment.shipment-shp_1",
                "firstBlockedGlobalPosition": "11",
                "firstBlockedStreamVersion": 5,
                "lastSeenGlobalPosition": "12",
                "deferredEventCount": 1,
                "state": "blocked"
            }],
            "poisonEvents": [{
                "projectionKey": GROUP_KEY,
                "eventId": "evt_1",
                "eventType": "fulfillment.shipment.label-attached",
                "streamId": "fulfillment.shipment-shp_1",
                "streamVersion": 5,
                "globalPosition": "11",
                "errorMessage": "Label postage activation was not read.",
                "retryCount": 0,
                "firstSeenAt": "2026-10-24T03:56:21.724Z",
                "lastSeenAt": "2026-10-24T03:56:21.724Z",
                "state": "blocked"
            }]
        }))
        .into_response(),
        (Method::GET, "/operations/op_run/events") => {
            let event = |id: u32, operation: Value| format!("id: {id}\nevent: job.progress\ndata: {operation}\n\n");
            let body = [
                event(1, projection_operation("op_run", "rebuild-projection-group", "running", "2026-10-28T10:01:00.000Z")),
                event(2, projection_operation("op_run", "rebuild-projection-group", "succeeded", "2026-10-28T10:05:00.000Z")),
            ]
            .concat();
            ([(header::CONTENT_TYPE, "text/event-stream")], body).into_response()
        }
        (Method::POST, _) if view_only => refusal(StatusCode::FORBIDDEN, "authorization_forbidden", "Forbidden."),
        (Method::POST, "/refresh") => Json(json!({ "summary": {}, "projectionGroups": [] })).into_response(),
        (Method::POST, "/settlement-fulfillment-source-projection%3Afulfillment%3Av2/blocked-streams/fulfillment.shipment-shp_1/retry") => {
            queued("op_retry", "retry-blocked-stream")
        }
        (Method::POST, "/groups/settlement/settlement-fulfillment-source-projection/rebuild") if body.contains(r#""confirm":"rebuild""#) => {
            queued("op_rebuild", "rebuild-projection-group")
        }
        (Method::POST, "/groups/settlement/rebuild") if body.contains(r#""confirm":"rebuild-all""#) => queued("op_context", "rebuild-context"),
        (Method::POST, "/operations/op_down/cancel") => refusal(StatusCode::INTERNAL_SERVER_ERROR, "internal", "Failed."),
        (Method::POST, "/operations/op_run/cancel") => Json(json!({ "result": { "cancelled": true } })).into_response(),
        (Method::POST, _) => refusal(StatusCode::BAD_REQUEST, "confirmation_required", "Confirm."),
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

impl Pilot {
    fn projection_calls(&self) -> Vec<Call> {
        self.calls.lock().unwrap().iter().filter(|c| c.path.starts_with("/api/platform/projections")).cloned().collect()
    }
}

/// The selected record's sheet.
fn sheet(html: &str) -> &str {
    let body = page_body(html);
    &body[body.find("<dialog").unwrap_or_else(|| panic!("no sheet: {html}"))..]
}

#[tokio::test]
async fn projection_operations_draws_the_apis_console_and_triage() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/platform/projections", Some("projections-operator"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(
        html.contains(r#"<h1 class="page-title__page-title">Projection Operations</h1>"#)
            && html.contains("<title>Projection Operations | Chase Sets Admin</title>"),
        "{html}"
    );
    assert!(marks_current(&html, "/platform/projections"), "the nav entry is the pilot's: {html}");
    assert!(html.contains("/sections/platform/projections.css"), "the area's own stylesheet: {html}");
    // The API's and the wake read's attention: a danger item makes the console Needs attention.
    for text in
        ["Needs attention", "Source: worker-snapshot", "Degraded projection groups", "Failed operations", "Failed wake intents"]
    {
        assert!(html.contains(text), "{text}: {html}");
    }
    // The counts: three attention items, the source lag grouped, the API's worker counts.
    assert!(html.contains(r#"<dt>Attention</dt><dd class="stats__value">3</dd>"#), "{html}");
    assert!(html.contains("12,345"), "grouped as admin-web's formatDecimalCount: {html}");
    assert!(html.contains(r#"<span class="numeric-value__words">1 active · 0 stale</span>"#), "{html}");
    assert!(html.contains("16 expired heartbeats in the last 7 days"), "{html}");
    // The API's repair queue in its order, and the operations most urgent first.
    let failed = html.find("rebuild-context").unwrap();
    let group = html.find("settlement projection group; poison events: 1; blocked streams: 1").unwrap();
    assert!(failed < group, "the API's order");
    assert!(html.contains(r#"href="/platform/projections?selected=op_fail""#), "{html}");
    assert!(
        html.contains(
            r#"href="/platform/projections/reference?context_name=settlement&amp;projection_name=settlement-fulfillment-source-projection""#
        ),
        "the group's place on the pilot's reference page: {html}"
    );
    assert!(html.contains(r#"href="/platform/projections/reference""#), "Settings and reference is the pilot's: {html}");
    let ops = &html[html.find("projections-operations-title").unwrap()..];
    assert!(ops.find("op_fail").unwrap() < ops.find("op_run").unwrap(), "failed before running");
    // Each row leads with what it is; its id is under that, to copy.
    for name in ["Blocked stream", "Worker"] {
        assert!(html.contains(&format!(r#"<span class="console-page__strong">{name}</span>"#)), "{name}: {html}");
    }
    assert_eq!(
        copied(page_body(&html)),
        ["op_fail", "fulfillment.shipment-shp_1", "platform-worker-2", "op_fail", "op_run"],
        "{html}"
    );
    // Staff who may operate get Refresh status, and the console follows the running operation.
    assert!(html.contains(r#"action="/platform/projections/refresh""#) && html.contains("Refresh status"), "{html}");
    assert!(html.contains(r#"src="/platform/projections/live""#), "{html}");
    assert!(
        html.contains(r#"href="/catalog/dimensions""#) && html.contains(r#"href="/access/accounts""#),
        "Catalog and Identity for who may see them, on the pilot"
    );
    assert!(!page_body(&html).contains("<dialog"), "nothing selected, no sheet");
    assert!(!pilot.projection_calls().iter().any(|c| c.path.contains("/blocked-streams")), "no detail read without a selection");

    // Staff who may only look: no Refresh, no Catalog.
    let (status, _, html) = pilot.send(get("/platform/projections", Some("ops"))).await;
    assert_eq!(status, StatusCode::OK);
    assert!(!html.contains("/platform/projections/refresh") && !html.contains(r#"href="/catalog/dimensions""#), "{html}");
}

#[tokio::test]
async fn projection_operations_is_for_staff_who_may_see_it_and_survives_a_failed_wake_read() {
    let pilot = Pilot::new().await;
    let (status, _, _) = pilot.send(get("/platform/projections", Some("staff"))).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "postage and catalog staff do not see projections");
    let (status, headers, _) = pilot.send(get("/platform/projections", None)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert!(headers[header::LOCATION].to_str().unwrap().ends_with("/access/sign-in?returnTo=%2Fplatform%2Fprojections"));
    let (status, _, html) = pilot.send(get("/platform/projections", Some("projections-nowake"))).await;
    assert_eq!(status, StatusCode::OK, "the console without the wake read's items, as admin-web: {html}");
    assert!(!html.contains("Failed wake intents") && html.contains("Degraded projection groups"), "{html}");
    let (status, _, _) = pilot.send(get("/platform/projections", Some("projections-down"))).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
}

#[tokio::test]
async fn projection_operations_filters_the_queue_and_the_operations() {
    let pilot = Pilot::new().await;
    let (_, _, html) = pilot.send(get("/platform/projections?state=failed", Some("ops"))).await;
    assert!(html.contains("State: failed"), "the applied filter as a chip: {html}");
    assert!(html.contains(r#"<option value="failed" selected>failed</option>"#), "{html}");
    assert!(!html.contains("settlement projection group;"), "the degraded group is filtered out: {html}");
    let ops = &html[html.find("projections-operations-title").unwrap()..];
    assert!(ops.contains("op_fail") && !ops.contains("op_run"), "{ops}");
    // The details link keeps the filters.
    assert!(html.contains(r#"href="/platform/projections?state=failed&amp;selected=op_fail""#), "{html}");
    let (_, _, html) = pilot.send(get("/platform/projections?search=AUTH&context_name=auth", Some("ops"))).await;
    assert!(html.contains("No attention signals") && html.contains("Search: AUTH") && html.contains("Context: auth"), "{html}");
    assert!(html.contains(r#"<option value="auth" selected>auth</option>"#), "the contexts are the groups': {html}");
}

#[tokio::test]
async fn a_selected_record_opens_its_sheet_with_the_repairs_the_viewer_may_make() {
    let pilot = Pilot::new().await;
    // A running operation: Cancel for staff who may operate.
    let (_, _, html) = pilot.send(get("/platform/projections?selected=op_run", Some("projections-operator"))).await;
    assert!(page_body(&html).contains("<dialog") && html.contains("rebuild-projection-group / running"), "{html}");
    assert!(html.contains("connect:ui.dialog.modalClosedBy($t,@back,$s)"), "Escape goes to the close link's address: {html}");
    assert!(
        html.contains(r#"action="/platform/projections/cancel?selected=op_run""#)
            && html.contains(r#"name="operation_id" value="op_run""#),
        "{html}"
    );
    assert!(html.contains(r#"href="/platform/projections" aria-label="Close projection detail""#), "closed by a link: {html}");
    let (_, _, html) = pilot.send(get("/platform/projections?selected=op_run", Some("ops"))).await;
    assert!(
        page_body(&html).contains("<dialog") && !html.contains("/platform/projections/cancel"),
        "no Cancel for who may only look: {html}"
    );
    assert!(!pilot.projection_calls().iter().any(|c| c.path.contains("/blocked-streams")), "an operation needs no detail read");

    // A group: Rebuild and Rebuild context, each confirmed in its dialog, and its blocked streams
    // and poison events, read from the projection's own read (chase-sets/chase-sets#10710).
    let group = "/platform/projections?selected=settlement%3Asettlement-fulfillment-source-projection";
    let (_, _, html) = pilot.send(get(group, Some("projections-operator"))).await;
    assert!(html.contains("settlement.settlement-fulfillment-source-projection"), "{html}");
    assert!(
        page_body(&html).contains(r#"command="show-modal""#)
            && html.contains("Queue rebuild")
            && html.contains(r#"action="/platform/projections/rebuild-context"#),
        "{html}"
    );
    assert!(html.contains("1 -&gt; 2") || html.contains("1 -> 2"), "the revision range: {html}");
    assert!(html.contains("selected=poison-event%3Aevt_1") && html.contains(">Blocked stream</a>"), "{html}");
    assert_eq!(copied(sheet(&html)), ["fulfillment.shipment-shp_1"], "{html}");
    assert!(pilot.projection_calls().iter().any(|c| c.path.ends_with("%3Afulfillment%3Av2/blocked-streams")));

    // A poison event: Retry its stream.
    let (_, _, html) = pilot.send(get("/platform/projections?selected=poison-event%3Aevt_1", Some("projections-operator"))).await;
    assert!(
        html.contains("Label postage activation was not read.") && html.contains(r#"action="/platform/projections/retry"#),
        "{html}"
    );
    assert!(html.contains(r#"name="stream_id" value="fulfillment.shipment-shp_1""#), "{html}");
    // A blocked stream, and a record that is gone.
    let blocked =
        "/platform/projections?selected=settlement-fulfillment-source-projection%3Afulfillment%3Av2%3Afulfillment.shipment-shp_1";
    let (_, _, html) = pilot.send(get(blocked, Some("projections-operator"))).await;
    assert!(
        page_body(&html).contains("<dialog")
            && html.contains(r#"name="projection_key" value="settlement-fulfillment-source-projection:fulfillment:v2""#),
        "{html}"
    );
    assert!(sheet(&html).contains(">Blocked stream</h2>"), "{html}");
    assert_eq!(copied(sheet(&html)), ["fulfillment.shipment-shp_1", GROUP_KEY], "{html}");
    // A subscription and a worker lead with their names too.
    let subscription = "/platform/projections?selected=settlement-fulfillment-source-projection%3Afulfillment%3Av2";
    let (_, _, html) = pilot.send(get(subscription, Some("ops"))).await;
    assert!(sheet(&html).contains(">settlement-fulfillment-source-projection from fulfillment</h2>"), "{html}");
    assert_eq!(copied(sheet(&html)), [GROUP_KEY], "{html}");
    let (_, _, html) = pilot.send(get("/platform/projections?selected=platform-worker-1", Some("ops"))).await;
    assert!(sheet(&html).contains(">Worker</h2>"), "{html}");
    assert_eq!(copied(sheet(&html)), ["platform-worker-1"], "{html}");
    let (status, _, html) = pilot.send(get("/platform/projections?selected=gone", Some("projections-operator"))).await;
    assert_eq!(status, StatusCode::OK);
    assert!(!page_body(&html).contains("<dialog"), "{html}");
}

#[tokio::test]
async fn each_projection_repair_goes_to_the_api_and_back_to_the_console_as_it_was() {
    let pilot = Pilot::new().await;
    let cases = [
        ("/platform/projections/refresh?state=failed", "", "/refresh", "{}"),
        (
            "/platform/projections/retry?selected=poison-event%3Aevt_1",
            "projection_key=settlement-fulfillment-source-projection%3Afulfillment%3Av2&stream_id=fulfillment.shipment-shp_1",
            "/settlement-fulfillment-source-projection%3Afulfillment%3Av2/blocked-streams/fulfillment.shipment-shp_1/retry",
            "{}",
        ),
        (
            "/platform/projections/rebuild?selected=settlement%3Asettlement-fulfillment-source-projection",
            "context_name=settlement&projection_name=settlement-fulfillment-source-projection",
            "/groups/settlement/settlement-fulfillment-source-projection/rebuild",
            r#"{"confirm":"rebuild"}"#,
        ),
        (
            "/platform/projections/rebuild-context",
            "context_name=settlement",
            "/groups/settlement/rebuild",
            r#"{"confirm":"rebuild-all"}"#,
        ),
        ("/platform/projections/cancel?selected=op_run", "operation_id=op_run", "/operations/op_run/cancel", "{}"),
    ];
    for (uri, body, api, sent) in cases {
        let (status, headers, html) = pilot.send(post_as("projections-operator", uri, body, false)).await;
        assert_eq!(status, StatusCode::SEE_OTHER, "{uri}: {html}");
        let back = uri.replacen(uri.split('?').next().unwrap(), "/platform/projections", 1);
        assert_eq!(headers[header::LOCATION], back.as_str(), "{uri}: back to the console as it was");
        let call = pilot.projection_calls().into_iter().rev().find(|c| c.method == Method::POST).unwrap();
        assert_eq!(call.path, format!("/api/platform/projections{api}"), "{uri}");
        assert_eq!(call.body, sent, "{uri}");
    }
    // The API refuses who may only look: the page says so.
    let (status, _, html) =
        pilot.send(post_as("ops", "/platform/projections/rebuild-context", "context_name=settlement", false)).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{html}");
    // A write that got no answer may have gone through: no Try again, with or without the script.
    for script in [false, true] {
        let cancel = post_as("projections-operator", "/platform/projections/cancel", "operation_id=op_down", script);
        let (status, _, html) = pilot.send(cancel).await;
        assert_eq!(status, StatusCode::BAD_GATEWAY, "{html}");
        assert!(html.contains("Your last action may not have been saved.") && !html.contains(">Try again</a>"), "{html}");
        assert!(html.contains(">Go to admin home</a>"), "{html}");
    }
}

#[tokio::test]
async fn the_reference_page_lists_groups_subscriptions_workers_wake_signals_and_diagnostics() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/platform/projections/reference", Some("ops"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(
        html.contains(r#"<h1 class="page-title__page-title">Projection settings and reference</h1>"#)
            && html.contains("<title>Projection Settings and Reference | Chase Sets Admin</title>"),
        "{html}"
    );
    assert!(html.contains("/sections/platform/projections.css"), "the area's stylesheet: {html}");
    assert!(html.contains(r#"href="/platform/projections""#) && html.contains("Back to projection operations"), "{html}");
    // The groups, the degraded one first, each with its issues and a Details link that stays here.
    let groups = &html[html.find("projections-groups-title").unwrap()..html.find("projections-subscriptions-title").unwrap()];
    assert!(groups.find("settlement-fulfillment-source-projection").unwrap() < groups.find("auth-session-projection").unwrap());
    assert!(groups.contains("1 blocked / 1 poison"), "{groups}");
    assert!(
        groups
            .contains(r#"href="/platform/projections/reference?selected=settlement%3Asettlement-fulfillment-source-projection""#),
        "{groups}"
    );
    // The subscription matrix: the checkpoint, its source and its positions.
    let matrix = &html[html.find("projections-subscriptions-title").unwrap()..html.find("projections-workers-title").unwrap()];
    assert!(
        matrix.contains("settlement-fulfillment-source-projection:fulfillment:v2") && matrix.contains("47 -&gt; 47"),
        "{matrix}"
    );
    // The workers, the wake pipeline's signals and the diagnostics.
    assert_eq!(copied(page_body(&html)), [GROUP_KEY, "platform-worker-1"], "{html}");
    assert!(html.contains("Failed wake intents") && html.contains("Wake intents failed."), "{html}");
    assert!(
        html.contains("<dt>Status source</dt><dd>worker-snapshot</dd>") && html.contains("<dt>Caught up</dt><dd>1</dd>"),
        "{html}"
    );
    assert!(html.contains("<dt>Oldest queued at</dt><dd>Not recorded</dd>"), "{html}");
    assert!(!page_body(&html).contains("<dialog"), "nothing selected, no sheet");

    // The filters keep only what they choose, and their form and Clear stay on this page.
    let (_, _, html) = pilot.send(get("/platform/projections/reference?context_name=auth", Some("ops"))).await;
    assert!(html.contains(r#"action="/platform/projections/reference""#) && html.contains("Context: auth"), "{html}");
    let groups = &html[html.find("projections-groups-title").unwrap()..html.find("projections-subscriptions-title").unwrap()];
    assert!(groups.contains("auth-session-projection") && !groups.contains("settlement-fulfillment"), "{groups}");
    assert!(
        html.contains("No subscriptions") && html.contains("No workers"),
        "a context hides the workers, as admin-web's: {html}"
    );

    // Without the wake read, the page says so.
    let (status, _, html) = pilot.send(get("/platform/projections/reference", Some("projections-nowake"))).await;
    assert_eq!(status, StatusCode::OK);
    assert!(html.contains("Push-wake status unavailable") && !html.contains("Failed wake intents"), "{html}");
    let (status, _, _) = pilot.send(get("/platform/projections/reference", Some("staff"))).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _, _) = pilot.send(get("/platform/projections/reference", Some("projections-down"))).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
}

#[tokio::test]
async fn a_repair_from_the_reference_page_comes_back_to_it() {
    let pilot = Pilot::new().await;
    let group = "/platform/projections/reference?selected=settlement%3Asettlement-fulfillment-source-projection";
    let (_, _, html) = pilot.send(get(group, Some("projections-operator"))).await;
    assert!(
        page_body(&html).contains("<dialog") && html.contains("settlement.settlement-fulfillment-source-projection"),
        "{html}"
    );
    assert!(
        html.contains(
            r#"action="/platform/projections/rebuild?selected=settlement%3Asettlement-fulfillment-source-projection&amp;via=reference""#
        ),
        "{html}"
    );
    assert!(
        html.contains(r#"href="/platform/projections/reference" aria-label="Close projection detail""#),
        "closed back to this page: {html}"
    );
    assert!(html.contains(r#"href="/platform/projections/reference?selected=poison-event%3Aevt_1""#), "{html}");
    let (status, headers, html) = pilot
        .send(post_as(
            "projections-operator",
            "/platform/projections/rebuild?selected=settlement%3Asettlement-fulfillment-source-projection&via=reference",
            "context_name=settlement&projection_name=settlement-fulfillment-source-projection",
            false,
        ))
        .await;
    assert_eq!(status, StatusCode::SEE_OTHER, "{html}");
    assert_eq!(
        headers[header::LOCATION],
        "/platform/projections/reference?selected=settlement%3Asettlement-fulfillment-source-projection"
    );
}

#[tokio::test]
async fn the_console_is_drawn_again_when_a_running_operation_changes_state() {
    let pilot = Pilot::new().await;
    // The stream's first record is the state the page has (running): nothing. The second
    // (succeeded) draws the health, the repair queue and the operations again from a new read.
    let events = pilot.events("/platform/projections/live", "projections-operator", 3).await;
    let patches: Vec<&(String, String)> = events.iter().filter(|(event, _)| event == "patch").collect();
    assert_eq!(patches.len(), 1, "{events:?}");
    let html = &patches[0].1;
    for id in [r#"id="projections-health""#, r#"id="projections-repair""#, r#"id="projections-operations""#] {
        assert!(html.contains(id), "{id}: {html}");
    }
    assert!(!html.contains(r#"method="get""#), "the filters are not drawn again: {html}");
    assert_eq!(events.last().unwrap().0, "end", "the stream ends once the operation is done: {events:?}");
}

#[tokio::test]
async fn access_is_an_area_each_list_needs_its_nav_entrys_permission() {
    let pilot = Pilot::new().await;
    let (status, headers, _) = pilot.send(get("/access/users", None)).await;
    assert_eq!(
        (status, &headers[header::LOCATION]),
        (StatusCode::SEE_OTHER, &"/access/sign-in?returnTo=%2Faccess%2Fusers".parse::<header::HeaderValue>().unwrap())
    );
    for (path, status) in [
        ("/access", StatusCode::OK),
        ("/access/accounts", StatusCode::OK),
        ("/access/users", StatusCode::FORBIDDEN),
        ("/access/api-keys", StatusCode::FORBIDDEN),
        ("/access/memberships", StatusCode::FORBIDDEN),
        ("/access/invitations", StatusCode::FORBIDDEN),
    ] {
        assert_eq!(pilot.send(get(path, Some("accounts-only"))).await.0, status, "{path}");
    }
    let (status, _, _) = pilot.send(get("/access", Some("reader"))).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "accounts.view is the section's fallback");
    for path in ["/access/users", "/access/api-keys", "/access/memberships", "/access/invitations"] {
        let (status, _, html) = pilot.send(get(path, Some("access-staff"))).await;
        assert_eq!(status, StatusCode::OK, "{path}: {html}");
        assert!(marks_current(&html, path), "the nav serves it: {html}");
    }
}

#[tokio::test]
async fn accesss_home_shows_each_attention_kind_and_searches_accounts() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/access?search=+acme+", Some("access-staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let calls = pilot.calls_to("/api/identity/");
    assert_eq!(calls.iter().map(|c| c.path.as_str()).collect::<Vec<_>>(), ["/api/identity/access-hub?search=acme"]);
    assert!(calls[0].headers[header::COOKIE] == "chase_sets_session=access-staff");
    for kind in ["Pending invitation", "API key rotation due", "Suspended account", "Membership awaiting review"] {
        assert!(html.contains(kind), "{kind}: {html}");
    }
    assert!(html.contains("new@example.test · Manager · "), "{html}");
    assert!(html.contains("Inventory sync · Dana · "), "{html}");
    assert!(html.contains("dana@example.test · Unrecognized"), "an unknown role is named as one: {html}");
    for href in [
        "/access/accounts/acc_1?tab=team&amp;invitation=inv_1",
        "/access/accounts/acc_1?tab=api-access&amp;apiKey=key_1",
        "/access/accounts/acc_1?tab=team&amp;membership=mem_1",
    ] {
        assert!(
            html.contains(&format!(r#"href="{href}""#)),
            "each attention row opens its record, as admin-web does: {href}: {html}"
        );
    }
    assert!(html.contains(r#"href="/access/accounts/acc_2""#), "the overview is the plain address: {html}");
    assert!(!html.contains("localhost:7752/access/accounts"), "nothing opens admin-web's workspace: {html}");
    assert!(html.contains("39 accounts found") && html.contains(r#"value="acme""#), "{html}");
    let section = pilot.stylesheet(&html, "sections/access").await.unwrap();
    assert!(section.contains(".access-page__filters") && !section.contains(".list-page__"), "{section}");

    let mut req = get("/access", Some("access-staff"));
    req.headers_mut().insert(header::ACCEPT, "application/json".parse().unwrap());
    let (_, _, body) = pilot.send(req).await;
    let screen: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(screen["data"]["home"]["account_total"], 39, "{body}");
}

#[tokio::test]
async fn an_access_list_asks_identity_as_admin_web_does_and_pages() {
    let pilot = Pilot::new().await;
    let (status, _, html) =
        pilot.send(get("/access/accounts?search=acme&status=suspended&offset=50", Some("access-staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let (_, _, _) = pilot.send(get("/access/users?status=bogus&limit=900", Some("access-staff"))).await;
    let paths: Vec<String> = pilot.calls_to("/api/identity/").into_iter().map(|c| c.path).collect();
    assert_eq!(
        paths,
        ["/api/identity/accounts?limit=50&offset=50&status=suspended&search=acme", "/api/identity/users?limit=500&offset=0",]
    );
    assert!(html.contains("Founding Account #007") && !html.contains("unknown-badge"), "{html}");
    assert!(html.contains(r#"href="/access/accounts?search=acme&amp;status=suspended" rel="prev""#), "{html}");
    assert!(html.contains(r#"href="/access/accounts?search=acme&amp;status=suspended&amp;offset=100" rel="next""#), "{html}");
    assert!(html.contains(r#"<option value="suspended" selected>"#), "{html}");

    let (_, _, html) = pilot.send(get("/access/users", Some("access-staff"))).await;
    assert!(html.contains("Password, Passkey"), "{html}");
    let (_, _, html) = pilot.send(get("/access/memberships", Some("access-staff"))).await;
    assert!(html.contains("dana@example.test") && html.contains("Acme Cards LLC"), "{html}");
    assert!(html.contains(r#"href="/access/accounts/acc_1?tab=team&amp;membership=mem_1""#), "{html}");
    let (_, _, html) = pilot.send(get("/access/api-keys", Some("access-staff"))).await;
    assert!(html.contains("<code>csk_abc</code>") && html.contains(r#"href="/access/api-keys/key_1""#), "{html}");
}

#[tokio::test]
async fn an_accounts_workspace_draws_each_tab_from_one_read() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/access/accounts/acc_1", Some("access-admin"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let paths: Vec<String> = pilot.calls_to("/api/identity/").into_iter().map(|c| c.path).collect();
    assert_eq!(paths, ["/api/identity/access-hub/accounts/acc_1"]);
    for words in ["Acme Cards", "Overview", "Team", "API Access", "Audit", "Suspend"] {
        assert!(html.contains(words), "{words}: {html}");
    }
    let (_, _, html) = pilot.send(get("/access/accounts/acc_1?tab=team", Some("access-admin"))).await;
    assert!(html.contains("dana@example.test") && html.contains("new@example.test"), "{html}");
    assert!(html.contains(r#"value="resend-invitation""#), "a manager may resend: {html}");
    let (_, _, html) = pilot.send(get("/access/accounts/acc_1?tab=api-access", Some("access-admin"))).await;
    assert!(html.contains("Inventory sync") && html.contains(r#"value="rotate-api-key""#), "{html}");
    let (_, _, html) = pilot.send(get("/access/accounts/acc_1?tab=audit", Some("access-admin"))).await;
    assert!(html.contains("acc_1 · usr_1"), "{html}");
    assert!(html.contains(r#"<div class="tabs__tabs">"#), "the kit's tabs wrap, so every tab is in view on a phone: {html}");

    let (status, _, html) = pilot.send(get("/access/accounts/acc_1?tab=team", Some("accounts-only"))).await;
    assert_eq!(status, StatusCode::OK, "accounts.view reads the workspace: {html}");
    for intent in ["suspend", "resend-invitation", "create-invitation"] {
        assert!(!html.contains(&format!(r#"value="{intent}""#)), "{intent} is not offered: {html}");
    }
    let (status, _, _) = pilot.send(post_as("accounts-only", "/access/accounts/acc_1", "intent=suspend", false)).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _, _) = pilot.send(post_as("access-admin", "/access/accounts/acc_1", "intent=bogus", false)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let writes = pilot.calls_to("/api/identity/").into_iter().filter(|c| c.method != Method::GET).count();
    assert_eq!(writes, 0, "a refused or unknown form writes nothing");
}

/// Identity gives the founding account's badge itself and refuses to assign or remove the manual
/// payout review one, which is a payout review hold in Settlement now. An account that has it
/// still says so.
#[tokio::test]
async fn an_accounts_workspace_offers_only_the_badge_an_admin_can_change() {
    let pilot = Pilot::new().await;
    let offered = |html: &str| {
        html.matches(r#"value="assign-account-badge""#).count() + html.matches(r#"value="remove-account-badge""#).count()
    };
    let (_, _, html) = pilot.send(get("/access/accounts/acc_1", Some("access-admin"))).await;
    assert!(html.contains("Assign Trusted Seller badge"), "{html}");
    assert_eq!(offered(&html), 1, "one badge to change: {html}");
    let (_, _, html) = pilot.send(get("/access/accounts/acc_closed", Some("access-admin"))).await;
    assert!(html.contains("Manual Payout Review"), "a badge from before is still named: {html}");
    assert_eq!(offered(&html), 0, "a closed account can be given no badge: {html}");
    let (_, _, html) = pilot.send(get("/access/accounts/acc_closed_trusted", Some("access-admin"))).await;
    assert!(html.contains("Remove Trusted Seller badge"), "a closed account's badge can be taken away: {html}");
    assert_eq!(offered(&html), 1, "{html}");
    assert!(!html.contains(r#"value="assign-account-badge""#), "{html}");
    let (_, _, html) = pilot.send(get("/access/accounts/acc_1", Some("access-staff"))).await;
    assert_eq!(offered(&html), 0, "only a platform admin changes badges: {html}");

    for (intent, key) in [
        ("assign-account-badge", "manual-payout-review"),
        ("remove-account-badge", "manual-payout-review"),
        ("remove-account-badge", "founding-account"),
    ] {
        let body = format!("intent={intent}&badgeKey={key}");
        let (status, _, _) = pilot.send(post_as("access-admin", "/access/accounts/acc_1", &body, false)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    }
    let body = "intent=assign-account-badge&badgeKey=trusted-seller";
    let (status, _, _) = pilot.send(post_as("access-admin", "/access/accounts/acc_1", body, false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let writes: Vec<Call> = pilot.calls_to("/api/identity/").into_iter().filter(|c| c.method != Method::GET).collect();
    assert_eq!(writes.iter().map(|c| c.path.as_str()).collect::<Vec<_>>(), ["/api/identity/accounts/acc_1/badges"]);
    assert_eq!(serde_json::from_str::<Value>(&writes[0].body).unwrap(), json!({ "badgeKey": "trusted-seller" }));
}

/// Each action that takes something away is sent only from the dialog that asks first.
#[tokio::test]
async fn what_takes_access_away_is_only_sent_from_its_confirm_dialog() {
    let pilot = Pilot::new().await;
    for (place, intents) in [
        ("", &["suspend", "close"][..]),
        ("?tab=team&user=usr_2", &["suspend-user", "revoke-membership", "cancel-invitation"][..]),
        ("?tab=api-access", &["revoke-api-key"][..]),
    ] {
        let (status, _, html) = pilot.send(get(&format!("/access/accounts/acc_1{place}"), Some("access-admin"))).await;
        assert_eq!(status, StatusCode::OK, "{html}");
        for intent in intents {
            let sent = format!(r#"value="{intent}""#);
            let opens = format!(r#"id="account-hub-{intent}-"#);
            let asked: usize = html
                .split("<dialog")
                .skip(1)
                .filter_map(|rest| rest.split("</dialog>").next())
                .filter(|dialog| dialog.contains(&opens))
                .map(|dialog| dialog.matches(&sent).count())
                .sum();
            assert!(asked > 0, "{intent} asks first: {html}");
            assert_eq!(html.matches(&sent).count(), asked, "{intent} is sent from nowhere else: {html}");
        }
    }
}

/// Closing an account first says what it still has to ship, for a viewer who may close it. The
/// count only warns: with orders, without any, or not read, the same form closes the account.
#[tokio::test]
async fn closing_an_account_says_what_it_still_has_to_ship() {
    const COUNT: &str = "/api/marketplace/operations/accounts/";
    let has_orders = "This account still has orders to ship:";
    let unknown = "count the orders this account still has to ship.";
    let none = "We found no orders waiting to ship.";
    let pilot = Pilot::new().await;
    let close_dialog = |html: &str| {
        let dialog = &html[html.find(r#"id="account-hub-close-"#).expect("the close dialog")..];
        dialog[..dialog.find("</dialog>").expect("the dialog's end")].to_owned()
    };
    for (account, session, says) in
        [("acc_1", "access-admin", has_orders), ("acc_big", "access-admin", none), ("acc_1", "lagging-admin", unknown)]
    {
        let (status, _, html) = pilot.send(get(&format!("/access/accounts/{account}"), Some(session))).await;
        assert_eq!(status, StatusCode::OK, "{html}");
        let dialog = close_dialog(&html);
        for words in [has_orders, none, unknown] {
            assert_eq!(dialog.contains(words), words == says, "{account} {session} {words}: {dialog}");
        }
        assert!(dialog.contains(r#"value="close""#) && dialog.contains("Confirm closure"), "it can still be closed: {dialog}");
        assert_eq!(html.matches(says).count(), 1, "only the close dialog says it: {html}");
        if says == has_orders {
            for words in ["eBay: 1 order<", "TCGplayer: 12 orders<", "Chase Sets: 2 shipments<", "are no longer available here"] {
                assert!(dialog.contains(words), "{words}: {dialog}");
            }
        }
    }
    let (status, _, _) = pilot.send(post_as("lagging-admin", "/access/accounts/acc_1", "intent=close", false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER, "an account whose orders cannot be counted still closes");
    let writes: Vec<String> =
        pilot.calls_to("/api/identity/").into_iter().filter(|c| c.method == Method::POST).map(|c| c.path).collect();
    assert_eq!(writes, ["/api/identity/accounts/acc_1/close"]);

    let counted = pilot.calls_to(COUNT).len();
    let (_, _, html) = pilot.send(get("/access/accounts/acc_1", Some("accounts-only"))).await;
    assert!(!html.contains(has_orders) && !html.contains(unknown), "{html}");
    assert_eq!(pilot.calls_to(COUNT).len(), counted, "a viewer who cannot close the account reads no count");
}

/// A platform admin says why an account closes, and Identity gets that reason: only an enforcement one
/// closes an account whose wallet is not empty. Identity's refusal is shown in its own words.
#[tokio::test]
async fn closing_an_account_sends_the_reason_and_shows_why_identity_refuses() {
    let pilot = Pilot::new().await;
    let dialog = |html: &str| {
        let dialog = &html[html.find(r#"id="account-hub-close-"#).expect("the close dialog")..];
        dialog[..dialog.find("</dialog>").expect("the dialog's end")].replace("&#39;", "'")
    };
    let (_, _, html) = pilot.send(get("/access/accounts/acc_1", Some("access-admin"))).await;
    let asked = dialog(&html);
    for words in [
        r#"name="closeReason" required"#,
        r#"<option value="">Choose a reason</option>"#,
        r#"<option value="policy-violation">They broke our policies</option>"#,
        r#"<option value="seller-requested">The seller asked us to</option>"#,
        "only the first four reasons close the account",
    ] {
        assert!(asked.contains(words), "{words}: {asked}");
    }
    let (_, _, html) = pilot.send(get("/access/accounts/acc_1", Some("accounts-manager"))).await;
    assert!(!dialog(&html).contains("closeReason"), "Identity takes a reason that matters from an admin only: {html}");

    let send = async |reason: &str| {
        let body = format!("intent=close&closeReason={reason}");
        pilot.send(post_as("access-admin", "/access/accounts/acc_1", &body, false)).await
    };
    assert_eq!(send("policy-violation").await.0, StatusCode::SEE_OTHER);
    assert_eq!(send("because").await.0, StatusCode::BAD_REQUEST);
    let (status, _, html) = send("seller-requested").await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert!(html.contains("The wallet has $12.50 from sales."), "{html}");
    let sent: Vec<Value> = pilot
        .calls_to("/api/identity/accounts/acc_1/close")
        .iter()
        .map(|call| serde_json::from_str(&call.body).unwrap())
        .collect();
    assert_eq!(
        sent,
        [json!({ "reason": "policy-violation", "reference": null }), json!({ "reason": "seller-requested", "reference": null })]
    );
}

/// A platform admin sees whether an account can ship what it sells and turns it on, or one label
/// choice on or off, always with a reason. Nobody else sees it or can send it.
#[tokio::test]
async fn a_platform_admin_turns_an_accounts_shipping_on_with_a_reason() {
    const CHANGE: &str = "/api/marketplace/operations/seller-shipping-support";
    let pilot = Pilot::new().await;
    let card = |html: &str| {
        let card = &html[html.find(">Shipping</h2>").expect("the shipping card")..];
        card[..card.find("</section>").expect("the card's end")].to_owned()
    };
    let (_, _, html) = pilot.send(get("/access/accounts/acc_1", Some("access-admin"))).await;
    let waiting = card(&html);
    for words in ["shipping turns on by itself the next time", "Use prepaid labels", "Turn shipping on", r#"value="initialize""#]
    {
        assert!(waiting.replace("&#39;", "'").contains(words), "{words}: {waiting}");
    }
    assert!(!waiting.contains("<select"), "there is one thing to do first: {waiting}");
    let operation = waiting.split_once(r#"name="operationId" value=""#).unwrap().1.split_once('"').unwrap().0.to_owned();
    assert!(operation.starts_with("ssp_"), "{operation}");

    let (_, _, html) = pilot.send(get("/access/accounts/acc_big", Some("access-admin"))).await;
    let some = card(&html);
    for words in
        ["can't confirm a sale until shipping is on", r#"value="enable:seller-label-later""#, r#"value="revoke:prepaid-label""#]
    {
        assert!(some.replace("&#39;", "'").contains(words), "{words}: {some}");
    }
    assert!(!some.contains(r#"value="initialize""#) && !some.contains(r#"value="enable:prepaid-label""#), "{some}");
    let (_, _, html) = pilot.send(get("/access/accounts/acc_closed", Some("access-admin"))).await;
    let closed = card(&html);
    assert!(closed.contains("Not saved yet") && !closed.contains("<form"), "a closed account is not turned on: {closed}");
    assert!(!closed.contains("Shipping turns on by itself"), "{closed}");
    let (_, _, html) = pilot.send(get("/access/accounts/acc_held", Some("access-admin"))).await;
    let unsaved = card(&html);
    assert!(unsaved.contains("Shipping turns on by itself when they do"), "{unsaved}");
    let (_, _, html) = pilot.send(get("/access/accounts/acc_closed_trusted", Some("access-admin"))).await;
    let already = card(&html);
    assert_eq!(already.matches("<dd>On</dd>").count(), 2, "{already}");
    assert!(!already.contains("Shipping turns on by itself"), "it is on already: {already}");
    let (status, _, html) = pilot.send(get("/access/accounts/acc_1", Some("lagging-admin"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let unread = card(&html);
    assert!(unread.contains("read this account") && !unread.contains("<form"), "nothing is changed unseen: {unread}");

    let body = format!("intent=change-shipping&shippingChange=initialize&reason=+Checked+their+address+&operationId={operation}");
    let (status, headers, _) = pilot.send(post_as("access-admin", "/access/accounts/acc_1", &body, false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert_eq!(headers[header::LOCATION], "/access/accounts/acc_1");
    let body = "intent=change-shipping&shippingChange=revoke:prepaid-label&reason=Moved+away&operationId=ssp_2";
    let (status, _, _) = pilot.send(post_as("access-admin", "/access/accounts/acc_big", body, false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let sent: Vec<Value> = pilot.calls_to(CHANGE).iter().map(|c| serde_json::from_str(&c.body).unwrap()).collect();
    assert_eq!(
        sent,
        [
            json!({ "owner": { "kind": "account", "accountId": "acc_1" }, "action": "initialize",
                "reason": "Checked their address", "operationId": operation }),
            json!({ "owner": { "kind": "account", "accountId": "acc_big" }, "action": "revoke",
                "labelPreference": "prepaid-label", "reason": "Moved away", "operationId": "ssp_2" }),
        ]
    );

    let start = "intent=change-shipping&shippingChange=initialize&operationId=ssp_3&reason=";
    let (status, _, html) =
        pilot.send(post_as("access-admin", "/access/accounts/acc_1", &format!("{start}Too+late"), false)).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert!(html.contains("has already been changed") && card(&html).contains(r#"value="Too late""#), "{html}");
    let writes = pilot.calls_to(CHANGE).len();
    for reason in ["+", &"a".repeat(501)] {
        let (status, _, html) =
            pilot.send(post_as("access-admin", "/access/accounts/acc_1", &format!("{start}{reason}"), false)).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
        assert!(html.contains("Give a reason of up to 500 characters."), "{html}");
    }
    for change in ["", "enable", "enable:carrier", "initialize:prepaid-label"] {
        let body = format!("intent=change-shipping&shippingChange={change}&reason=x&operationId=ssp_4");
        let (status, _, _) = pilot.send(post_as("access-admin", "/access/accounts/acc_1", &body, false)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{change}");
    }
    let (_, _, html) = pilot.send(get("/access/accounts/acc_1", Some("access-staff"))).await;
    assert!(!html.contains(">Shipping</h2>"), "{html}");
    let (status, _, _) = pilot.send(post_as("access-staff", "/access/accounts/acc_1", &format!("{start}x"), false)).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(pilot.calls_to(CHANGE).len(), writes, "nothing refused here reaches Fulfillment");
}

/// An address that names a user or a membership (as an access record's page and the access lists
/// link it) opens the team tab, read for that record so it is drawn with its forms wherever it
/// falls in the account's lists.
#[tokio::test]
async fn an_access_records_address_opens_the_team_tab_with_that_records_detail() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/access/accounts/acc_1?tab=team&user=usr_2", Some("access-admin"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    for words in ["<code>usr_2</code>", "Update Profile", r#"value="suspend-user""#] {
        assert!(html.contains(words), "the user's card: {words}: {html}");
    }
    let (status, _, html) = pilot.send(get("/access/accounts/acc_1?tab=team&membership=mem_1", Some("access-admin"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    for words in [r#"value="change-membership-role""#, r#"value="mem_1""#, r#"value="revoke-membership""#, "dana@example.test"] {
        assert!(html.contains(words), "the membership's row: {words}: {html}");
    }
    let paths: Vec<String> = pilot.calls_to("/api/identity/").into_iter().map(|c| c.path).collect();
    assert_eq!(
        paths,
        ["/api/identity/access-hub/accounts/acc_1?userId=usr_2", "/api/identity/access-hub/accounts/acc_1?membershipId=mem_1"],
        "the record's key is sent to Identity, which reads it beyond the first page"
    );
}

/// Identity answers an account's workspace a page at a time: the tabs count every membership,
/// pending invitation and active key, and each list with more says how many it shows of how many
/// and links the whole list kept to the account, for a viewer who may open it.
#[tokio::test]
async fn a_large_accounts_workspace_shows_its_first_page_and_links_the_rest() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/access/accounts/acc_big?tab=team", Some("access-admin"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("Team (13619)") && html.contains("API Access (2)"), "{html}");
    for line in ["Showing 1 of 7619.", "Showing 1 of 6100.", "Showing 1 of 7619 people."] {
        assert!(html.contains(line), "{line}: {html}");
    }
    assert!(html.contains(r#"href="/access/memberships?account=acc_big">See all memberships</a>"#), "{html}");
    assert!(html.contains(r#"href="/access/invitations?account=acc_big">See all invitations</a>"#), "{html}");
    let (_, _, html) = pilot.send(get("/access/accounts/acc_big?tab=api-access", Some("access-admin"))).await;
    assert!(html.contains("Showing 1 of 3."), "{html}");
    assert!(html.contains(r#"href="/access/api-keys?account=acc_big">See all API keys</a>"#), "{html}");

    let (status, _, html) = pilot.send(get("/access/accounts/acc_big?tab=team", Some("accounts-only"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("Showing 1 of 7619."), "{html}");
    assert!(!html.contains("?account=acc_big"), "no link to a list the viewer cannot open: {html}");
    assert!(!html.contains(" people."), "no people line for a viewer shown no one's card: {html}");

    let (_, _, html) = pilot.send(get("/access/accounts/acc_1?tab=team", Some("access-admin"))).await;
    assert!(!html.contains("Showing "), "a workspace that holds every row says nothing more: {html}");
}

/// What Identity withholds from the viewer is said to be withheld, never shown as an empty list.
#[tokio::test]
async fn a_workspace_says_which_lists_the_viewer_may_not_see() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/access/accounts/acc_held?tab=team", Some("accounts-only"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("Team (2)") && html.contains("Dana") && !html.contains("API Access ("), "{html}");
    assert!(html.contains("You need permission to manage members to see invitations."), "{html}");
    assert!(html.contains("You need permission to manage security to see API keys."), "{html}");
    assert!(!html.contains("No invitations yet") && !html.contains("No API keys yet"), "{html}");
}

/// A list of memberships without the people who were removed says so, instead of that there are none.
#[tokio::test]
async fn the_memberships_say_when_removed_people_are_left_out() {
    const LEFT_OUT: &str = "You need permission to manage members to see people who were removed.";
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/access/memberships?status=revoked", Some("access-staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains(LEFT_OUT), "{html}");
    let (_, _, html) = pilot.send(get("/access/memberships", Some("access-admin"))).await;
    assert!(html.contains("dana@example.test") && !html.contains(LEFT_OUT), "{html}");
}

/// A membership beyond the first page that the address names is read and drawn with its forms.
#[tokio::test]
async fn a_record_beyond_the_first_page_is_drawn_with_its_forms() {
    let pilot = Pilot::new().await;
    let uri = "/access/accounts/acc_big?tab=team&membership=mem_far";
    let (status, _, html) = pilot.send(get(uri, Some("access-admin"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let paths: Vec<String> = pilot.calls_to("/api/identity/").into_iter().map(|c| c.path).collect();
    assert_eq!(paths, ["/api/identity/access-hub/accounts/acc_big?membershipId=mem_far"]);
    for words in [r#"value="mem_far""#, "far@example.test", r#"value="change-membership-role""#, r#"value="revoke-membership""#] {
        assert!(html.contains(words), "{words}: {html}");
    }
    assert!(html.contains("Showing 2 of 7619."), "{html}");
}

/// A form's write comes back to the record it acted on, so a record beyond the first page stays
/// on the page; a key's new secret is drawn on a page read for that key.
#[tokio::test]
async fn a_records_write_comes_back_to_that_record() {
    let pilot = Pilot::new().await;
    for (body, to) in [
        ("intent=revoke-membership&membershipId=mem_far", "/access/accounts/acc_big?tab=team&membership=mem_far&afterWrite="),
        ("intent=suspend-user&userId=usr_far", "/access/accounts/acc_big?tab=team&user=usr_far&afterWrite="),
        ("intent=cancel-invitation&invitationId=inv_far", "/access/accounts/acc_big?tab=team&invitation=inv_far&afterWrite="),
        ("intent=revoke-api-key&apiKeyId=key_far", "/access/accounts/acc_big?tab=api-access&apiKey=key_far&afterWrite="),
    ] {
        let (status, headers, _) = pilot.send(post_as("access-admin", "/access/accounts/acc_big", body, false)).await;
        assert_eq!(status, StatusCode::SEE_OTHER, "{body}");
        let location = headers[header::LOCATION].to_str().unwrap();
        assert!(location.starts_with(to), "{body}: {location}");
    }

    let body = "intent=rotate-api-key&apiKeyId=key_1";
    let (status, _, html) = pilot.send(post_as("access-admin", "/access/accounts/acc_1", body, false)).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let reads: Vec<String> =
        pilot.calls_to("/api/identity/access-hub").into_iter().filter(|c| c.method == Method::GET).map(|c| c.path).collect();
    assert_eq!(reads, ["/api/identity/access-hub/accounts/acc_1?apiKeyId=key_1"]);
}

/// The memberships, invitations and API keys lists an account's workspace links ask Identity for
/// that account's rows and keep it through their filters and pages; the other lists have no such
/// filter.
#[tokio::test]
async fn a_list_kept_to_one_account_asks_identity_for_that_account_and_keeps_it() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/access/memberships?account=acc_big", Some("access-staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("Account: acc_big"), "{html}");
    assert!(html.contains(r#"name="account" value="acc_big""#), "the filter form keeps the account: {html}");
    assert!(html.contains(r#"href="/access/memberships?offset=50&amp;account=acc_big" rel="next""#), "{html}");
    pilot.send(get("/access/invitations?account=acc_big&status=pending", Some("access-staff"))).await;
    pilot.send(get("/access/api-keys?account=acc_big", Some("access-staff"))).await;
    let (_, _, html) = pilot.send(get("/access/users?account=acc_big", Some("access-staff"))).await;
    assert!(!html.contains("Account: acc_big"), "{html}");
    let paths: Vec<String> = pilot.calls_to("/api/identity/").into_iter().map(|c| c.path).collect();
    assert_eq!(
        paths,
        [
            "/api/identity/memberships?limit=50&offset=0&accountId=acc_big",
            "/api/identity/invitations?limit=50&offset=0&status=pending&accountId=acc_big",
            "/api/identity/api-keys?limit=50&offset=0&accountId=acc_big",
            "/api/identity/users?limit=50&offset=0",
        ]
    );
}

/// A membership whose role staff cannot grant shows that role as the current, unsubmittable choice,
/// so pressing Change Role without picking one never moves it to the first grantable role.
#[tokio::test]
async fn a_non_grantable_role_is_shown_but_never_submitted() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/access/accounts/acc_1?tab=team&membership=mem_1", Some("access-admin"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains(r#"<option value="custom-auditor" selected disabled>"#), "{html}");
    assert!(!html.contains(r#"<option value="owner" selected>"#), "{html}");

    for body in [
        "intent=change-membership-role&membershipId=mem_1",
        "intent=change-membership-role&membershipId=mem_1&roleKey=custom-auditor",
        "intent=change-membership-role&membershipId=mem_1&roleKey=platform-admin",
    ] {
        let (status, _, _) = pilot.send(post_as("access-admin", "/access/accounts/acc_1", body, false)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    }
    let writes = pilot.calls_to("/api/identity/").into_iter().filter(|c| c.method != Method::GET).count();
    assert_eq!(writes, 0, "a non-grantable role is refused before Identity");

    let body = "intent=change-membership-role&membershipId=mem_1&roleKey=manager";
    let (status, _, _) = pilot.send(post_as("access-admin", "/access/accounts/acc_1", body, false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let puts: Vec<String> =
        pilot.calls_to("/api/identity/").into_iter().filter(|c| c.method == Method::PUT).map(|c| c.path).collect();
    assert_eq!(puts, ["/api/identity/memberships/mem_1/role"]);
}

#[tokio::test]
async fn a_workspace_form_writes_to_identity_and_reads_the_page_after_it() {
    let pilot = Pilot::new().await;
    let (status, headers, _) = pilot.send(post_as("access-admin", "/access/accounts/acc_1", "intent=suspend", false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let to = headers[header::LOCATION].to_str().unwrap();
    assert!(to.starts_with("/access/accounts/acc_1?tab=overview&afterWrite="), "{to}");

    let body = "intent=create-invitation&email=new2%40example.test&roleKey=manager";
    let (status, headers, _) = pilot.send(post_as("access-admin", "/access/accounts/acc_1", body, false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert!(headers[header::LOCATION].to_str().unwrap().starts_with("/access/accounts/acc_1?tab=team&afterWrite="));
    let writes: Vec<Call> = pilot.calls_to("/api/identity/").into_iter().filter(|c| c.method == Method::POST).collect();
    assert_eq!(
        writes.iter().map(|c| c.path.as_str()).collect::<Vec<_>>(),
        ["/api/identity/accounts/acc_1/suspend", "/api/identity/invitations"]
    );
    let sent: Value = serde_json::from_str(&writes[1].body).unwrap();
    assert_eq!((sent["accountId"].as_str(), sent["roleKey"].as_str()), (Some("acc_1"), Some("manager")), "{sent}");
    let expires =
        time::OffsetDateTime::parse(sent["expiresAt"].as_str().unwrap(), &time::format_description::well_known::Rfc3339).unwrap();
    let hours = (expires - time::OffsetDateTime::now_utc()).whole_hours();
    assert!(
        (167..=168).contains(&hours) && expires.nanosecond().is_multiple_of(1_000_000),
        "seven days, to the millisecond: {sent}"
    );

    let body = "intent=create-invitation&email=taken%40example.test&roleKey=viewer";
    let (status, headers, html) = pilot.send(post_as("access-admin", "/access/accounts/acc_1", body, false)).await;
    assert_eq!(status, StatusCode::CONFLICT, "{html}");
    assert!(headers.get(header::LOCATION).is_none());
    assert!(html.contains("That email already has a pending invitation.") && html.contains(r#"role="alert""#), "{html}");

    let (status, headers, html) =
        pilot.send(post_as("access-admin", "/access/accounts/acc_1", "intent=rotate-api-key&apiKeyId=key_1", false)).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(headers.get(header::LOCATION).is_none(), "the secret is never put in an address");
    assert!(html.contains("API key secret rotated") && html.contains("csk_new_full_secret"), "{html}");
}

#[tokio::test]
async fn an_invitation_and_a_resend_are_each_emailed_once_identity_has_them() {
    let pilot = Pilot::new().await;
    let posts =
        |pilot: &Pilot| -> Vec<Call> { pilot.calls_to("/api/").into_iter().filter(|c| c.method == Method::POST).collect() };
    let json = |call: &Call| -> Value { serde_json::from_str(&call.body).unwrap() };

    let body = "intent=create-invitation&email=new2%40example.test&roleKey=manager";
    let mut req = post_as("access-admin", "/access/accounts/acc_1", body, false);
    let peer: std::net::SocketAddr = "203.0.113.9:50000".parse().unwrap();
    req.extensions_mut().insert(corten::PeerAddr(peer));
    let (status, headers, _) = pilot.send(req).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let to = headers[header::LOCATION].to_str().unwrap();
    assert!(to.starts_with("/access/accounts/acc_1?tab=team&afterWrite=") && !to.contains("unsent"), "{to}");
    let sent = posts(&pilot);
    assert_eq!(sent.iter().map(|c| c.path.as_str()).collect::<Vec<_>>(), ["/api/identity/invitations", LINK_API]);
    let invitation = json(&sent[0])["invitationId"].as_str().unwrap().to_owned();
    assert_eq!(json(&sent[1]), json!({ "invitationId": invitation, "landingPath": format!("/invite/{invitation}") }));
    assert!(sent[1].headers.contains_key("chase-sets-read-after-write"), "Auth reads the invitation after its write");
    assert_eq!(sent[1].headers["x-forwarded-for"], "203.0.113.9", "the browser's address, for Auth's limit");

    let body = "intent=resend-invitation&invitationId=inv_1";
    let (status, headers, _) = pilot.send(post_as("access-admin", "/access/accounts/acc_1", body, false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let to = headers[header::LOCATION].to_str().unwrap();
    assert!(to.starts_with("/access/accounts/acc_1?tab=team&invitation=inv_1&afterWrite=") && !to.contains("unsent"), "{to}");
    let sent = posts(&pilot);
    assert_eq!(
        sent[2..].iter().map(|c| c.path.as_str()).collect::<Vec<_>>(),
        ["/api/identity/invitations/inv_1/resend", LINK_API]
    );
    let expires = json(&sent[2])["expiresAt"].as_str().unwrap().to_owned();
    let expires = time::OffsetDateTime::parse(&expires, &time::format_description::well_known::Rfc3339).unwrap();
    assert!(expires > time::OffsetDateTime::now_utc() + time::Duration::days(6), "a new link gets a new week: {expires}");
    assert_eq!(json(&sent[3])["invitationId"], "inv_1");

    let body = "intent=create-invitation&email=taken%40example.test&roleKey=viewer";
    let (status, _, _) = pilot.send(post_as("access-admin", "/access/accounts/acc_1", body, false)).await;
    assert_eq!(status, StatusCode::CONFLICT);
    for intent in ["create-invitation&email=x%40example.test", "resend-invitation&invitationId=inv_1"] {
        let body = format!("intent={intent}");
        let (status, _, _) = pilot.send(post_as("access-staff", "/access/accounts/acc_1", &body, false)).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{intent}");
    }
    assert_eq!(pilot.calls_to(LINK_API).len(), 2, "an invitation Identity or the page refused is not emailed");
}

#[tokio::test]
async fn an_invitation_saved_but_not_emailed_says_so_and_offers_resend() {
    let pilot = Pilot::new().await;
    let session = "access-admin-mail-down";
    let body = "intent=create-invitation&email=new2%40example.test&roleKey=manager";
    let (status, headers, _) = pilot.send(post_as(session, "/access/accounts/acc_1", body, false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER, "the invitation is saved");
    let created = headers[header::LOCATION].to_str().unwrap().to_owned();
    assert!(created.contains("&invitation=ivt_") && created.contains("&unsent=unconfirmed"), "{created}");
    let (status, _, html) = pilot.send(get(&created, Some(session))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(
        html.contains("The invitation is saved, but we may not have emailed it. Choose Resend next to it once it appears below."),
        "not listed yet: {html}"
    );

    let body = "intent=resend-invitation&invitationId=inv_1";
    let (status, headers, _) = pilot.send(post_as(session, "/access/accounts/acc_1", body, false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let resent = headers[header::LOCATION].to_str().unwrap().to_owned();
    assert!(resent.contains("&invitation=inv_1") && resent.contains("&unsent=unconfirmed"), "{resent}");
    let (_, _, html) = pilot.send(get(&resent, Some(session))).await;
    let words = "The invitation is saved, but we may not have emailed it to new@example.test. Choose Resend to try again.";
    let notice = &html[html.find(words).unwrap_or_else(|| panic!("the page says so: {html}"))..];
    let notice = &notice[..notice.find("</form>").expect("a form in the notice")];
    assert!(notice.contains(r#"value="resend-invitation""#) && notice.contains(r#"value="inv_1""#), "{notice}");
    let expiry = r#"name="expiresAt" value="2026-11-05T12:00:00.000Z""#;
    assert!(notice.contains(expiry), "a server of the release before needs the expiry: {notice}");
    assert_eq!(html.matches(expiry).count(), 2, "the notice's form and the row's: {html}");

    let (_, _, html) = pilot.send(get(&resent, Some("accounts-only"))).await;
    assert!(!html.contains(words), "only who may resend is told to: {html}");
    let (_, _, html) = pilot.send(get("/access/accounts/acc_1?tab=team&invitation=inv_1", Some(session))).await;
    assert!(!html.contains(words), "{html}");
    let odd = "/access/accounts/acc_1?tab=team&invitation=inv_1&unsent=Call%20this%20number";
    let (_, _, html) = pilot.send(get(odd, Some(session))).await;
    assert!(!html.contains(words) && !html.contains("Call this number"), "the address only carries a code: {html}");
}

#[tokio::test]
async fn an_invitation_refused_an_email_for_now_says_when_to_try_again() {
    let pilot = Pilot::new().await;
    let session = "access-admin-mail-limited";
    let words = "we didn&#39;t email it. Too many invitation emails were asked for. Try again in an hour.";
    for form in ["create-invitation&email=new2%40example.test&roleKey=manager", "resend-invitation&invitationId=inv_1"] {
        let body = format!("intent={form}");
        let (status, headers, _) = pilot.send(post_as(session, "/access/accounts/acc_1", &body, false)).await;
        assert_eq!(status, StatusCode::SEE_OTHER, "the invitation is saved: {form}");
        let to = headers[header::LOCATION].to_str().unwrap().to_owned();
        assert!(to.contains("&unsent=limited"), "{to}");
        let (_, _, html) = pilot.send(get(&to, Some(session))).await;
        assert!(html.contains(words) && !html.contains("Choose Resend"), "{form}: {html}");
        assert_eq!(html.matches(r#"value="resend-invitation""#).count(), 1, "only the row's Resend: {html}");
    }
}

#[tokio::test]
async fn a_workspace_whose_write_is_not_readable_yet_is_read_without_it() {
    let pilot = Pilot::new().await;
    let uri = format!("/access/accounts/acc_1?tab=team&afterWrite={}", fresh_receipt());
    let (status, _, html) = pilot.send(get(&uri, Some("lagging-admin"))).await;
    assert_eq!(status, StatusCode::OK, "admin-web's onPending: {html}");
    assert!(html.contains("new@example.test") && says_saved(&html), "it says the change is on its way: {html}");
    let reads: Vec<bool> =
        pilot.calls_to("/api/identity/").iter().map(|c| c.headers.contains_key("chase-sets-read-after-write")).collect();
    assert_eq!(reads, [true, false], "the write's read, then the read without it");
}

#[tokio::test]
async fn sessions_list_and_page_read_auth_as_admin_web_does() {
    let pilot = Pilot::new().await;
    let (status, _, html) =
        pilot.send(get("/access/sessions?search=+dana+&status=revoked&offset=50", Some("access-staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let paths: Vec<String> = pilot.calls_to("/api/auth/sessions").into_iter().map(|c| c.path).collect();
    assert_eq!(paths, ["/api/auth/sessions?limit=50&offset=50&status=revoked&search=dana"]);
    assert!(html.contains("dana@example.test") && html.contains("Acme Cards") && html.contains("Magic link"), "{html}");
    assert!(html.contains(r#"href="/access/sessions/ses_1""#) && html.contains("Status: Revoked"), "{html}");
    assert!(marks_current(&html, "/access/sessions"), "the nav serves it: {html}");
    assert_eq!(pilot.send(get("/access/sessions", Some("accounts-only"))).await.0, StatusCode::FORBIDDEN);
    assert_eq!(pilot.send(get("/access/sessions/ses_1", Some("accounts-only"))).await.0, StatusCode::FORBIDDEN);

    let (status, _, html) = pilot.send(get("/access/sessions/ses_1", Some("access-staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("dana@example.test session") && html.contains("acc_1, acc_2"), "{html}");
    assert!(html.contains(r#"value="switch-account""#) && html.contains(r#"value="revoke""#), "{html}");
    assert!(html.contains("Switch to") && html.contains(r#"<option value="acc_2">acc_2</option>"#), "{html}");
    assert!(!html.contains(r#"<option value="acc_1""#), "the current account is not offered: {html}");
    let (_, _, html) = pilot.send(get("/access/sessions/ses_solo", Some("access-staff"))).await;
    assert!(!html.contains(r#"value="switch-account""#), "no other account, no switch: {html}");
    assert!(html.contains(r#"value="revoke""#), "{html}");
    let (_, _, html) = pilot.send(get("/access/sessions/ses_old", Some("access-staff"))).await;
    assert!(!html.contains(r#"value="revoke""#), "a revoked session has no forms: {html}");
    let (_, _, html) = pilot.send(get("/access/sessions/ses_new", Some("access-staff"))).await;
    assert!(html.contains("Unrecognized Session status: Paused By Staff"), "a status it does not know is readable: {html}");
    let (_, _, html) = pilot.send(get("/access/sessions/ses_odd", Some("access-staff"))).await;
    assert!(html.contains("Unrecognized Session status<") && !html.contains("token=abc"), "and never repeated raw: {html}");
    assert_eq!(pilot.send(get("/access/sessions/ses_none", Some("access-staff"))).await.0, StatusCode::NOT_FOUND);

    let (status, _, html) = pilot.send(get("/access/sessions?status=bogus", Some("access-staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let asked = pilot.calls_to("/api/auth/sessions").pop().unwrap().path;
    assert_eq!(asked, "/api/auth/sessions?limit=50&offset=0", "a status it does not list filters nothing");
}

/// A code is made readable up to 40 characters: a longer one is not a code anybody would read.
#[test]
fn a_code_too_long_to_read_is_not_made_readable() {
    assert_eq!(crate::access::humanized(&"a".repeat(40)).map(|words| words.len()), Some(40));
    assert_eq!(crate::access::humanized(&"a".repeat(41)), None);
}

#[tokio::test]
async fn a_sessions_switch_or_revoke_writes_to_auth_and_reads_the_page_after_it() {
    let pilot = Pilot::new().await;
    for (body, rest, sent) in [
        ("intent=switch-account&accountId=acc_2", "switch-account", r#"{"accountId":"acc_2"}"#),
        ("intent=revoke", "revoke", "{}"),
    ] {
        let (status, headers, _) = pilot.send(post_as("access-staff", "/access/sessions/ses_1", body, false)).await;
        assert_eq!(status, StatusCode::SEE_OTHER, "{body}");
        let to = headers[header::LOCATION].to_str().unwrap();
        assert!(to.starts_with("/access/sessions/ses_1?afterWrite="), "{to}");
        let write = pilot.calls_to("/api/auth/sessions").into_iter().last().unwrap();
        assert_eq!(
            (write.method, write.path.as_str(), write.body.as_str()),
            (Method::POST, &*format!("/api/auth/sessions/ses_1/{rest}"), sent)
        );
    }
    let (status, headers, _) = pilot.send(post_as("access-staff", "/access/sessions/ses_1", "intent=bogus", false)).await;
    assert_eq!(
        (status, &headers[header::LOCATION]),
        (StatusCode::SEE_OTHER, &"/access/sessions/ses_1".parse::<header::HeaderValue>().unwrap())
    );
    let body = "intent=switch-account&accountId=acc_gone";
    let (status, headers, html) = pilot.send(post_as("access-staff", "/access/sessions/ses_1", body, false)).await;
    assert_eq!(status, StatusCode::CONFLICT, "{html}");
    assert!(headers.get(header::LOCATION).is_none());
    assert!(html.contains("That account is not available to this session.") && html.contains(r#"role="alert""#), "{html}");
    let (status, _, _) = pilot.send(post_as("accounts-only", "/access/sessions/ses_1", "intent=revoke", false)).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let writes = pilot.calls_to("/api/auth/sessions").into_iter().filter(|c| c.method == Method::POST).count();
    assert_eq!(writes, 3, "the unknown intent and the forbidden one write nothing");
}

#[tokio::test]
async fn a_users_or_keys_page_opens_its_accounts_workspace_for_that_record() {
    let pilot = Pilot::new().await;
    for (path, to) in [
        ("/access/users/usr_2", "/access/accounts/acc_1?tab=team&user=usr_2"),
        ("/access/users/usr_9", "/access/users?search=usr_9"),
        ("/access/api-keys/key_1", "/access/accounts/acc_1?tab=api-access&apiKey=key_1"),
        ("/access/memberships/mem_1", "/access/accounts/acc_1?tab=team&membership=mem_1"),
        ("/access/invitations/inv_1", "/access/accounts/acc_1?tab=team&invitation=inv_1"),
    ] {
        let (status, headers, html) = pilot.send(get(path, Some("access-staff"))).await;
        assert_eq!(status, StatusCode::SEE_OTHER, "{path}: {html}");
        assert_eq!(headers[header::LOCATION], to, "{path}");
    }
    assert_eq!(pilot.send(get("/access/users/usr_2", Some("accounts-only"))).await.0, StatusCode::FORBIDDEN);
    assert_eq!(pilot.send(get("/access/memberships/mem_1", Some("accounts-only"))).await.0, StatusCode::FORBIDDEN);
    assert_eq!(pilot.send(get("/access/memberships/mem_gone", Some("access-staff"))).await.0, StatusCode::NOT_FOUND);
}

const REPORTED: &str = "/api/experience/reported-content";

/// The ids a part of a page offers to copy, in order: each `<code>` its copy button names.
fn copied(part: &str) -> Vec<&str> {
    part.split("<code ")
        .skip(1)
        .filter_map(|code| {
            let id = code.split(r#"id=""#).nth(1)?.split('"').next()?;
            assert_eq!(part.matches(&format!(r#"id="{id}""#)).count(), 1, "{id} is there once");
            let text = code.split('>').nth(1)?.split('<').next()?;
            code.contains(&format!(r#"copy($t,"{id}""#)).then_some(text)
        })
        .collect()
}

#[tokio::test]
async fn reported_content_reads_the_queue_and_its_counts_as_admin_web_does() {
    let pilot = Pilot::new().await;
    let (status, _, html) =
        pilot.send(get("/support/reported-content?status=needs-review&targetType=bogus", Some("moderator"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let mut paths: Vec<String> = pilot.calls_to(REPORTED).into_iter().map(|c| c.path).collect();
    paths.sort();
    assert_eq!(
        paths,
        [format!("{REPORTED}/metrics"), format!("{REPORTED}?limit=100&offset=0&status=needs-review")],
        "an unknown target type is all of them"
    );
    for text in [
        r#"<dd class="stats__value">12</dd>"#,
        r#"<dd class="stats__value">7</dd>"#,
        r#"<dd class="stats__value">3</dd>"#,
        r#"<span class="reported-page__strong">Listing</span>"#,
        "counterfeit (2)",
        "Showing 2 of 12",
        "Critical",
        "trust-and-safety",
        "Oct 28, 2026, 1:00 PM UTC",
        "Oct 29, 2026, 12:00 PM UTC",
    ] {
        assert!(html.contains(text), "{text}: {html}");
    }
    assert!(html.contains(r#"<option value="needs-review" selected>Needs review</option>"#), "{html}");
    assert!(html.contains(r#"<option value="all" selected>All targets</option>"#), "{html}");
    assert!(html.contains(r#"href="/support/reported-content/listing/lst_1""#), "{html}");
    assert!(
        html.contains(
            r#"<td class="reported-page__words"><span class="table__label" aria-hidden="true">Reasons</span>counterfeit (2)</td>"#
        ),
        "the queue stacks on a phone: {html}"
    );
    for (label, words) in [("Severity", "Standard"), ("Response state", "Open"), ("Response state", "Overdue")] {
        let cell = format!(r#"<span class="table__label" aria-hidden="true">{label}</span>{words}</td>"#);
        assert!(html.contains(&cell), "{cell}: {html}");
    }
    assert_eq!(copied(page_body(&html)), ["lst_1", "rev_1"], "each target's id, to copy: {html}");
    assert!(marks_current(&html, "/support/reported-content"), "the nav serves it: {html}");
    assert_eq!(pilot.send(get("/support/reported-content", Some("staff"))).await.0, StatusCode::FORBIDDEN);
    let (status, _, _) = pilot.send(get("/support/reported-content/listing/lst_1", Some("staff"))).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn a_reported_targets_page_offers_its_target_types_actions_and_its_reports() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/support/reported-content/listing/lst_1", Some("moderator"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    for action in ["dismiss", "contact-seller", "unlist", "escalate-account-suspension"] {
        assert!(html.contains(&format!(r#"value="{action}""#)), "{action}: {html}");
    }
    assert!(!html.contains(r#"value="withdraw-review""#), "{html}");
    assert!(html.contains(r#"<h1 class="page-title__page-title">Reported listing</h1>"#), "{html}");
    assert!(html.contains("<title>Listing lst_1 | Reported Content</title>"), "{html}");
    assert_eq!(copied(page_body(&html)), ["lst_1", "acc_seller"], "{html}");
    for text in [
        "Fake holo.",
        "No details provided.",
        "Visitor at",
        "Signed-in account at",
        "Latest moderation action: contact seller",
        "<dt>Severity</dt><dd>Critical</dd>",
        "<dt>Accountable role</dt><dd>trust-and-safety</dd>",
        "<dt>Response state</dt><dd>Open</dd>",
        "<dt>Response policy</dt><dd>rcp-2026-11</dd>",
        r#"value="acknowledge">Acknowledge</button>"#,
    ] {
        assert!(html.contains(text), "{text}: {html}");
    }
    // An account profile's id is its owner's too, and each has a button of its own.
    let (_, _, html) = pilot.send(get("/support/reported-content/account-profile/acc_seller", Some("moderator"))).await;
    assert!(html.contains(r#"<h1 class="page-title__page-title">Reported account profile</h1>"#), "{html}");
    assert_eq!(copied(page_body(&html)), ["acc_seller", "acc_seller"], "{html}");
    let (_, _, html) = pilot.send(get("/support/reported-content/review/rev_1", Some("moderator"))).await;
    assert!(html.contains(r#"<h1 class="page-title__page-title">Reported review</h1>"#), "{html}");
    assert!(html.contains(r#"value="withdraw-review""#) && html.contains(r#"value="withdraw-review-reply""#), "{html}");
    assert!(
        html.contains("<dt>Response state</dt><dd>Overdue</dd>")
            && html.contains("<dt>Response policy</dt><dd>policy-incomplete</dd>"),
        "{html}"
    );
    assert!(!html.contains(r#"value="acknowledge""#), "an acknowledged response is not offered again: {html}");
    let (status, _, _) = pilot.send(get("/support/reported-content/listing/lst_none", Some("moderator"))).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn a_moderation_action_is_sent_and_the_page_is_read_after_it() {
    let pilot = Pilot::new().await;
    let at = "/support/reported-content/listing/lst_1";
    let (status, headers, _) = pilot.send(post_as("moderator", at, "action=unlist&note=+Counterfeit+", false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let to = headers[header::LOCATION].to_str().unwrap();
    assert!(to.starts_with("/support/reported-content/listing/lst_1?afterWrite="), "{to}");
    let write = pilot.calls_to(REPORTED).into_iter().last().unwrap();
    assert_eq!(
        (write.method, write.path.as_str(), write.body.as_str()),
        (Method::POST, &*format!("{REPORTED}/listing/lst_1/actions"), r#"{"action":"unlist","note":"Counterfeit"}"#)
    );
    let (status, _, html) = pilot.send(get(to, Some("moderator"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let read = pilot.calls_to(REPORTED).into_iter().last().unwrap();
    assert!(read.headers.contains_key("chase-sets-read-after-write"), "the read waits for the action");

    let (status, _, _) = pilot.send(post_as("moderator", at, "action=bogus", false)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _, _) = pilot.send(post_as("staff", at, "action=dismiss", false)).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let review = "/support/reported-content/review/rev_1";
    let (status, headers, html) = pilot.send(post_as("moderator", review, "action=withdraw-review&note=+", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(headers.get(header::LOCATION).is_none());
    let refused =
        "Withdraw review was refused. This action needs a note. Write why you are doing it, then choose the action again.";
    assert!(html.contains(refused) && html.contains(r#"role="alert""#), "{html}");
    let writes: Vec<String> = pilot.calls_to(REPORTED).into_iter().filter(|c| c.method == Method::POST).map(|c| c.body).collect();
    assert_eq!(writes.len(), 2, "the unknown action and the forbidden one write nothing: {writes:?}");
    assert_eq!(writes[1], r#"{"action":"withdraw-review","note":null}"#);
}

/// The note field of a moderation (1000) or risk alert (500) page, holding `note`.
fn note_field(at: &str, note: &str) -> String {
    let max = if at.starts_with("/support/risk-alerts") { 500 } else { 1000 };
    format!(r#"<textarea name="note" rows="3" maxlength="{max}">{note}</textarea>"#)
}

#[tokio::test]
async fn a_refused_moderation_or_risk_action_keeps_its_note_and_starts_the_page_at_the_refusal() {
    let pilot = Pilot::new().await;
    let (review, alert) = ("/support/reported-content/review/rev_1", "/support/risk-alerts/ral_2");
    for at in [review, alert] {
        let (_, _, html) = pilot.send(get(at, Some("moderator"))).await;
        assert!(html.contains(&note_field(at, "")) && !html.contains(" autofocus"), "{html}");
        assert_eq!(html.contains("Up to 500 characters."), at == alert, "the limit is said before sending: {html}");
    }
    for (at, action, status, refused) in [
        (
            review,
            "withdraw-review",
            StatusCode::FORBIDDEN,
            "Withdraw review was refused. You don't have access to reported content.",
        ),
        (review, "acknowledge", StatusCode::UNPROCESSABLE_ENTITY, "Acknowledge was refused. The change was not made."),
        (
            alert,
            "request-manual-payout-review",
            StatusCode::UNPROCESSABLE_ENTITY,
            "Request manual payout review was refused. This alert doesn't qualify for a manual payout review. Acknowledge it instead.",
        ),
    ] {
        let body = format!("action={action}&note=Not+theirs%3A+%3Cb%3E%0D%0Asecond+line");
        let (answered, _, html) = pilot.send(post_as("moderator", at, &body, false)).await;
        assert_eq!(answered, status, "{action}: {html}");
        assert!(html.replace("&#39;", "'").contains(refused), "{action}: {html}");
        assert!(html.contains(&note_field(at, "Not theirs: &lt;b&gt;\r\nsecond line")), "{action} keeps the note: {html}");
        assert!(focused(&html).contains(r#"role="alert" tabindex="-1""#), "{action}: {html}");
    }
}

#[tokio::test]
async fn an_action_without_an_answer_keeps_its_note_and_is_not_called_refused_or_failed() {
    let pilot = Pilot::new().await;
    let (listing, alert) = ("/support/reported-content/listing/lst_1", "/support/risk-alerts/ral_1");
    for (at, action, name, note) in [
        (listing, "unlist", "Unlist", "No answer"),
        (listing, "dismiss", "Dismiss", "Cut short"),
        (alert, "request-manual-payout-review", "Request manual payout review", "No answer"),
        (alert, "acknowledge", "Acknowledge", "No answer"),
    ] {
        let writes = || {
            let calls = pilot.calls_to("/api/experience");
            calls.into_iter().filter(|c| c.method == Method::POST).count()
        };
        let before = writes();
        let body = format!("action={action}&note={}", note.replace(' ', "+"));
        let (status, _, html) = pilot.send(post_as("moderator", at, &body, false)).await;
        assert_eq!(status, StatusCode::BAD_GATEWAY, "{action}: {html}");
        assert_eq!(writes(), before + 1, "{action} is not sent again by itself");
        assert!(html.contains(&note_field(at, note)), "{action} keeps the note: {html}");
        let words = html.replace("&#39;", "'");
        let unknown = format!(
            "We don't know if {name} was saved. If it was, this page can take a moment to show it. Check the page again before you send it again."
        );
        assert!(words.contains(&unknown), "{action}: {html}");
        for wrong in ["was refused", "went wrong", "did not respond", "The change was not made"] {
            assert!(!words.contains(wrong), "{action} says {wrong}: {html}");
        }
        assert!(focused(&html).contains(r#"role="alert" tabindex="-1""#), "{action}: {html}");
        // The note stays where it was typed: the page to check opens beside it.
        assert!(html.contains(&format!(r#" href="{at}" target="_blank" rel="noreferrer">Check in a new tab</a>"#)), "{html}");
    }

    // When the page cannot be read either, the general page still says the result is not known.
    let down = "/support/reported-content/listing/lst_down";
    let (status, _, html) = pilot.send(post_as("moderator", down, "action=unlist&note=Fake", false)).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY, "{html}");
    assert!(html.contains("Your last action may not have been saved. Go back and check"), "{html}");
}

/// The id a moderation or risk alert page gives the action its form sends.
fn action_id(html: &str) -> String {
    let value = html.split(r#"<input type="hidden" name="action_id" value=""#).nth(1).unwrap_or_else(|| panic!("no id: {html}"));
    value.split('"').next().unwrap().to_owned()
}

#[tokio::test]
async fn an_action_keeps_its_id_until_it_is_answered_so_that_it_is_saved_once() {
    let pilot = Pilot::new().await;
    // The ids the API was sent, `None` where an action carried none.
    let sent = || -> Vec<Option<String>> {
        let writes = pilot.calls_to("/api/experience").into_iter().filter(|c| c.method == Method::POST);
        writes.map(|c| c.headers.get("idempotency-key").map(|id| id.to_str().unwrap().to_owned())).collect()
    };
    for (at, prefix, action, refused) in [
        (
            "/support/reported-content/listing/lst_1",
            "rca",
            "unlist",
            ("/support/reported-content/review/rev_1", "withdraw-review"),
        ),
        (
            "/support/risk-alerts/ral_1",
            "raa",
            "request-manual-payout-review",
            ("/support/risk-alerts/ral_2", "request-manual-payout-review"),
        ),
    ] {
        let before = sent().len();
        let (_, _, html) = pilot.send(get(at, Some("moderator"))).await;
        let id = action_id(&html);
        let ulid = id.strip_prefix(prefix).and_then(|id| id.strip_prefix('_')).unwrap_or_else(|| panic!("{id}"));
        assert_eq!(ulid::Ulid::from_string(ulid).unwrap().to_string(), ulid);

        // No answer, twice: the page drawn after each sends the same action again.
        let body = |id: &str, note: &str| format!("action_id={id}&action={action}&note={note}");
        let (status, _, html) = pilot.send(post_as("moderator", at, &body(&id, "No+answer"), false)).await;
        assert_eq!((status, action_id(&html)), (StatusCode::BAD_GATEWAY, id.clone()), "{html}");
        let (status, _, html) = pilot.send(post_as("moderator", at, &body(&action_id(&html), "No+answer"), false)).await;
        assert_eq!((status, action_id(&html)), (StatusCode::BAD_GATEWAY, id.clone()), "{html}");
        let (status, _, _) = pilot.send(post_as("moderator", at, &body(&action_id(&html), "Fake"), false)).await;
        assert_eq!(status, StatusCode::SEE_OTHER);
        assert_eq!(sent()[before..], [Some(id.clone()), Some(id.clone()), Some(id.clone())]);

        // Another page is another action, and so is the one chosen after a refusal, which saved nothing.
        let (_, _, html) = pilot.send(get(at, Some("moderator"))).await;
        let next = action_id(&html);
        assert_ne!(next, id);
        let (refusing, choice) = refused;
        let body = format!("action_id={next}&action={choice}&note=Not+theirs");
        let (status, _, html) = pilot.send(post_as("moderator", refusing, &body, false)).await;
        assert!(status.is_client_error(), "{status}: {html}");
        assert!(action_id(&html).starts_with(prefix) && action_id(&html) != next, "{html}");

        // A page from before the id sends none, and an id no page made is not sent on.
        let before = sent().len();
        let (status, _, _) = pilot.send(post_as("moderator", at, &format!("action={action}&note=Fake"), false)).await;
        assert_eq!(status, StatusCode::SEE_OTHER);
        assert_eq!(sent()[before..], [None]);
        for wrong in [format!("{prefix}_1"), id.to_lowercase(), format!("evt_{ulid}"), "%0D%0A".to_owned()] {
            let body = format!("action_id={wrong}&action={action}&note=Fake");
            let (status, _, _) = pilot.send(post_as("moderator", at, &body, false)).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{wrong}");
        }
        assert_eq!(sent().len(), before + 1);
    }
}

#[tokio::test]
async fn an_action_from_a_page_that_has_not_shown_the_latest_one_is_refused_with_who_did_what_and_when() {
    let pilot = Pilot::new().await;
    // What the API was told each action's page had shown, `None` where it was told nothing.
    let shown = || -> Vec<Option<String>> {
        let writes = pilot.calls_to("/api/experience").into_iter().filter(|c| c.method == Method::POST);
        writes.map(|c| c.headers.get("if-match").map(|at| at.to_str().unwrap().to_owned())).collect()
    };
    let field = |seen: &str| format!(r#"<input type="hidden" name="seen" value="{seen}">"#);
    for (at, action, name, seen, latest, note) in [
        (
            "/support/reported-content/listing/lst_1",
            "dismiss",
            "Dismiss",
            "2026-10-29T13:00:00.000Z",
            "usr_colleague chose Contact seller at Oct 29, 2026, 1:00 PM UTC",
            "Note: Asked for &lt;b&gt;proof&lt;/b&gt;.",
        ),
        (
            "/support/risk-alerts/ral_2",
            "acknowledge",
            "Acknowledge",
            "2026-10-29 13:00:00.5+00",
            "You chose Acknowledge at Oct 29, 2026, 1:00 PM UTC",
            "Note: Known seller.",
        ),
    ] {
        let (_, _, html) = pilot.send(get(at, Some("moderator"))).await;
        assert!(html.contains(&field(seen)), "{html}");
        let id = action_id(&html);
        let send = |seen: &str| {
            let seen = percent_encoding::utf8_percent_encode(seen, percent_encoding::NON_ALPHANUMERIC);
            post_as("moderator", at, &format!("action_id={id}&seen={seen}&action={action}&note=Overtaken"), false)
        };

        // The page had shown no action: the one it is drawn with now is the one it had not.
        let (status, _, html) = pilot.send(send("none")).await;
        assert_eq!(status, StatusCode::CONFLICT, "{html}");
        let refused = format!(
            "{name} was refused. {latest}, after you opened this page. Read the latest action, then choose again if you still want this one."
        );
        assert!(html.contains(&refused), "{html}");
        assert!(focused(&html).contains(r#"role="alert" tabindex="-1""#), "{html}");
        assert!(html.contains(&note_field(at, "Overtaken")) && html.contains(note), "both notes: {html}");
        assert!(html.contains(&field(seen)) && action_id(&html) != id, "the next action has seen it: {html}");

        // The latest action is not readable yet, so the page does not name the one before it.
        let (status, _, html) = pilot.send(send(seen)).await;
        assert_eq!(status, StatusCode::CONFLICT, "{html}");
        let refused = format!("{name} was refused. Someone took another action on this after you opened the page.");
        assert!(html.contains(&refused) && !html.contains(latest), "{html}");
        assert_eq!(
            shown().iter().rev().take(2).rev().cloned().collect::<Vec<_>>(),
            [Some(r#""none""#.to_owned()), Some(format!(r#""{seen}""#)),]
        );

        // A page from before this sends nothing, and what no page made is not sent on.
        let before = shown().len();
        let (status, _, _) = pilot.send(post_as("moderator", at, &format!("action={action}&note=Fine"), false)).await;
        assert_eq!(status, StatusCode::SEE_OTHER);
        assert_eq!(shown()[before..], [None]);
        for wrong in ["yesterday", "\"", "2026-10-29T13:00:00.000Z\r\nx: y"] {
            assert_eq!(pilot.send(send(wrong)).await.0, StatusCode::BAD_REQUEST, "{wrong}");
        }
        assert_eq!(shown().len(), before + 1);
    }
}

#[tokio::test]
async fn a_target_and_an_alert_show_their_latest_action_with_its_note_and_person() {
    let pilot = Pilot::new().await;
    for (at, words) in [
        (
            "/support/reported-content/listing/lst_1",
            ["Latest moderation action: contact seller", "Note: Asked for &lt;b&gt;proof&lt;/b&gt;.", "Chosen by: usr_colleague"],
        ),
        ("/support/reported-content/review/rev_1", ["contact seller at", "No note was added.", "Chosen by: Unknown person"]),
        ("/support/risk-alerts/ral_2", ["Latest action: Acknowledge at", "Note: Known seller.", "Chosen by: You"]),
    ] {
        let (_, _, html) = pilot.send(get(at, Some("moderator"))).await;
        for text in words {
            assert!(html.contains(text), "{text}: {html}");
        }
    }
    let (_, _, html) = pilot.send(get("/support/risk-alerts/ral_1", Some("moderator"))).await;
    assert!(!html.contains("Chosen by") && !html.contains("No note"), "nothing was done yet: {html}");
    assert!(html.contains(r#"<input type="hidden" name="seen" value="none">"#), "{html}");
}

#[tokio::test]
async fn a_target_read_after_an_action_that_is_not_readable_yet_is_read_without_it_and_says_so() {
    let pilot = Pilot::new().await;
    let at = format!("/support/reported-content/listing/lst_1?afterWrite={}", fresh_receipt());
    let (status, _, html) = pilot.send(get(&at, Some("moderator-lag"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(main_of(&html).contains(r#"role="status""#) && says_saved(&html), "{html}");
    let reads = pilot.calls_to(REPORTED);
    assert_eq!(reads.len(), 2, "with the receipt, then without it");
    assert!(!reads[1].headers.contains_key("chase-sets-read-after-write"));
}

#[tokio::test]
async fn acknowledging_a_response_posts_to_its_endpoint_and_a_refusal_draws_the_page_again() {
    let pilot = Pilot::new().await;
    let at = "/support/reported-content/listing/lst_1";
    let (status, headers, _) = pilot.send(post_as("moderator", at, "action=acknowledge&note=ignored", false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let write = pilot.calls_to(REPORTED).into_iter().last().unwrap();
    assert_eq!(
        (write.method, write.path.as_str(), write.body.as_str()),
        (Method::POST, &*format!("{REPORTED}/listing/lst_1/acknowledge"), ""),
        "no body and no note, as admin-web sends it"
    );
    let to = headers[header::LOCATION].to_str().unwrap().to_owned();
    assert!(to.starts_with("/support/reported-content/listing/lst_1?afterWrite="), "the section stays: {to}");
    let (status, _, html) = pilot.send(get(&to, Some("moderator"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let read = pilot.calls_to(REPORTED).into_iter().last().unwrap();
    assert!(read.headers.contains_key("chase-sets-read-after-write"), "the read waits for the acknowledgement");

    let review = "/support/reported-content/review/rev_1";
    let (status, headers, html) = pilot.send(post_as("moderator", review, "action=acknowledge", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(headers.get(header::LOCATION).is_none());
    assert!(html.contains("Acknowledge was refused. The change was not made.") && html.contains(r#"role="alert""#), "{html}");
    let (status, _, _) = pilot.send(post_as("staff", at, "action=acknowledge", false)).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let writes = pilot.calls_to(REPORTED).into_iter().filter(|c| c.method == Method::POST).count();
    assert_eq!(writes, 2, "the forbidden one writes nothing");
}

const RISK: &str = "/api/experience/risk-alerts";

#[tokio::test]
async fn risk_alerts_read_the_queue_and_an_alerts_page_as_admin_web_does() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/support/risk-alerts?status=all&alertKind=review-velocity", Some("moderator"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let mut paths: Vec<String> = pilot.calls_to(RISK).into_iter().map(|c| c.path).collect();
    paths.sort();
    assert_eq!(paths, [format!("{RISK}/metrics"), format!("{RISK}?limit=100&offset=0&alertKind=review-velocity")]);
    for text in
        ["Chargeback velocity", "chargebackCount: 3, windowDays: 30", "Showing 2 of 2", r#"href="/support/risk-alerts/ral_1""#]
    {
        assert!(html.contains(text), "{text}: {html}");
    }
    assert!(html.contains(r#"<option value="review-velocity" selected>Review velocity</option>"#), "{html}");
    assert!(marks_current(&html, "/support/risk-alerts"), "the nav serves it: {html}");
    assert_eq!(pilot.send(get("/support/risk-alerts", Some("staff"))).await.0, StatusCode::FORBIDDEN);

    let (status, _, html) = pilot.send(get("/support/risk-alerts/ral_1", Some("moderator"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains(r#"value="request-manual-payout-review""#) && html.contains(r#"value="acknowledge""#), "{html}");
    assert!(html.contains("<dt>minChargebacks</dt>") && html.contains("<dt>windowDays</dt>"), "{html}");
    let (_, _, html) = pilot.send(get("/support/risk-alerts/ral_2", Some("moderator"))).await;
    assert!(!html.contains(r#"value="request-manual-payout-review""#), "only a candidate is offered it: {html}");
    assert_eq!(pilot.send(get("/support/risk-alerts/ral_none", Some("moderator"))).await.0, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn a_risk_alert_response_is_sent_and_the_page_is_read_after_it() {
    let pilot = Pilot::new().await;
    let at = "/support/risk-alerts/ral_1";
    let (status, headers, _) = pilot.send(post_as("moderator", at, "action=acknowledge&note=+Known+seller+", false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let to = headers[header::LOCATION].to_str().unwrap().to_owned();
    assert!(to.starts_with("/support/risk-alerts/ral_1?afterWrite="), "{to}");
    let write = pilot.calls_to(RISK).into_iter().last().unwrap();
    assert_eq!(
        (write.method, write.path.as_str(), write.body.as_str()),
        (Method::POST, &*format!("{RISK}/ral_1/actions"), r#"{"action":"acknowledge","note":"Known seller"}"#)
    );
    // A browser counts a line break as one character and sends two: the API gets what was counted.
    let lines = "action=acknowledge&note=One%0D%0Atwo";
    assert_eq!(pilot.send(post_as("moderator", at, lines, false)).await.0, StatusCode::SEE_OTHER);
    assert_eq!(pilot.calls_to(RISK).last().unwrap().body, r#"{"action":"acknowledge","note":"One\ntwo"}"#);
    let (status, _, html) = pilot.send(get(&to, Some("moderator"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let read = pilot.calls_to(RISK).into_iter().last().unwrap();
    assert!(read.headers.contains_key("chase-sets-read-after-write"), "the read waits for the response");
    assert_eq!(pilot.send(post_as("moderator", at, "action=unlist", false)).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(pilot.send(post_as("staff", at, "action=acknowledge", false)).await.0, StatusCode::FORBIDDEN);
    let writes = pilot.calls_to(RISK).into_iter().filter(|c| c.method == Method::POST).count();
    assert_eq!(writes, 2, "the unknown response and the forbidden one write nothing");
}

const LOOKUP: &str = "/api/platform/support-reference-lookup";

#[tokio::test]
async fn reference_lookup_finds_the_record_a_reference_names_and_links_its_admin_page() {
    let pilot = Pilot::new().await;
    let search = "/support/reference-lookup?reference=+ORD-A1B2C3D4+";
    assert_eq!(pilot.send(get(search, Some("support-viewer"))).await.0, StatusCode::FORBIDDEN);
    assert!(pilot.calls_to(LOOKUP).is_empty(), "scoped support cannot query the platform lookup");

    let operator = Some("platform-support-operator");
    let (status, _, html) = pilot.send(get("/support/reference-lookup", operator)).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(pilot.calls_to(LOOKUP).is_empty(), "nothing is looked up before a search");
    assert!(!html.contains("No record found") && !html.contains("Result"), "{html}");
    assert!(marks_current(&html, "/support/reference-lookup"), "the nav serves it: {html}");

    let (status, _, html) = pilot.send(get(search, operator)).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert_eq!(pilot.calls_to(LOOKUP).last().unwrap().path, format!("{LOOKUP}/ORD-A1B2C3D4"));
    for text in
        ["Order for 2 items, $41.50", "ordering", "paid", r#"value="ORD-A1B2C3D4""#, "/commerce/orders/ord_1\">Open record"]
    {
        assert!(html.contains(text), "{text}: {html}");
    }
    let (_, _, html) = pilot.send(get("/support/reference-lookup?reference=ORD-OFFSITE", operator)).await;
    assert!(html.contains("Order for 2 items") && !html.contains("Open record"), "a link off this site is not drawn: {html}");

    let (status, _, html) = pilot.send(get("/support/reference-lookup?reference=ORD-NONE", operator)).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("No record found") && html.contains("ORD-NONE"), "{html}");
    let (status, _, html) = pilot.send(get("/support/reference-lookup?reference=ORD-DOWN", operator)).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY, "{html}");
    assert!(html.contains(r#"role="alert""#) && html.contains("Reference lookup request failed."), "{html}");
    assert_eq!(pilot.send(get("/support/reference-lookup", Some("moderator"))).await.0, StatusCode::FORBIDDEN);
}

const CSAT: &str = "/api/customer-feedback";

#[tokio::test]
async fn the_csat_dashboard_reads_customer_feedback_with_the_filters_admin_web_offers() {
    let pilot = Pilot::new().await;
    let at =
        "/support/csat?from=2026-10-01&to=oops&surveyVersion=csat.v1&outcomeCodes=order.delivered&customerRoles=pirate&ratings=4";
    let (status, _, html) = pilot.send(get(at, Some("feedback-viewer"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert_eq!(
        pilot.calls_to(CSAT).last().unwrap().path,
        format!("{CSAT}?from=2026-10-01&surveyVersion=csat.v1&outcomeCodes=order.delivered&ratings=4"),
        "what admin-web does not offer is left out"
    );
    for text in [
        r#"<dd class="stats__value"><span class="numeric-value__words">Insufficient sample</span></dd>"#,
        r#"<dd class="stats__value">86%</dd>"#,
        r#"<dd class="stats__value">25%</dd>"#,
        r#"<dd class="stats__value">7</dd>"#,
        r#"<dd class="stats__value">28</dd>"#,
        "csi_1",
        "Order delivered",
        "Transactional CSAT v1",
    ] {
        assert!(html.contains(text), "{text}: {html}");
    }
    assert!(html.contains(r#"<option value="csat.v1" selected>Transactional CSAT v1</option>"#), "{html}");
    assert!(html.contains(r#"<option value="order.delivered" selected>Order delivered</option>"#), "{html}");
    assert!(html.contains(r#"value="2026-10-01""#), "{html}");
    assert!(html.contains("cursor=c2&amp;direction=next") && html.contains("cursor=c0&amp;direction=previous"), "{html}");
    assert!(!html.contains("Export safe CSV"), "Export is left out until it works: {html}");
    assert!(marks_current(&html, "/support/csat"), "the nav serves it: {html}");

    pilot.send(get("/support/csat?cursor=c2&direction=next&ratings=4", Some("feedback-viewer"))).await;
    assert_eq!(pilot.calls_to(CSAT).last().unwrap().path, format!("{CSAT}?ratings=4&cursor=c2&direction=next"));
    assert_eq!(pilot.send(get("/support/csat", Some("support-agent"))).await.0, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn a_csat_read_that_fails_keeps_the_filters_on_the_page_with_a_banner() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/support/csat?from=2026-10-01&states=expired", Some("feedback-viewer"))).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY, "{html}");
    assert!(html.contains(r#"role="alert""#) && html.contains(r#"value="2026-10-01""#), "{html}");
    assert!(html.contains(r#"<option value="expired" selected>Expired</option>"#), "{html}");
    assert!(!html.contains("These filters can&#39;t be applied") && !html.contains("These filters can't be applied"), "{html}");
}

#[tokio::test]
async fn the_csat_export_creates_the_apis_export_for_its_reason_and_relays_the_file() {
    let pilot = Pilot::new().await;
    let (_, _, html) = pilot.send(get("/support/csat?ratings=4", Some("feedback-viewer"))).await;
    assert!(!html.contains("/support/csat/export"), "only an exporter is offered it: {html}");
    let (status, _, html) = pilot.send(get("/support/csat?ratings=4", Some("feedback-exporter"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains(r#"method="post" action="/support/csat/export?ratings=4""#), "{html}");
    assert!(html.contains(r#"<option value="quality-review">Quality review</option>"#), "{html}");

    let (status, headers, body) =
        pilot.send(post_as("feedback-exporter", "/support/csat/export?ratings=4", "reason=quality-review", false)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(headers[header::CONTENT_DISPOSITION], r#"attachment; filename="customer-feedback-export.csv""#);
    assert_eq!(headers[header::CACHE_CONTROL], "private, no-store");
    assert!(body.starts_with("invitation_id,state"), "{body}");
    let exports =
        |pilot: &Pilot| -> Vec<String> { pilot.calls_to("/api/customer-feedback/export").into_iter().map(|c| c.path).collect() };
    assert_eq!(
        exports(&pilot),
        ["/api/customer-feedback/export?ratings=4&reason=quality-review", "/api/customer-feedback/export/cse_1"]
    );

    let (status, headers, _) = pilot.send(post_as("feedback-exporter", "/support/csat/export?ratings=4", "reason=", false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER, "no reason: back to the dashboard");
    assert_eq!(headers[header::LOCATION], "/support/csat?ratings=4");
    let (status, _, _) = pilot.send(post_as("feedback-viewer", "/support/csat/export", "reason=case-review", false)).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "the export needs its own grant");
    assert_eq!(exports(&pilot).len(), 2, "neither created an export");
}

#[tokio::test]
async fn a_csat_filter_the_api_refuses_keeps_the_filters_and_says_why() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/support/csat?to=2099-01-01&states=issued", Some("feedback-viewer"))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{html}");
    assert!(html.contains(r#"value="2099-01-01""#), "{html}");
    assert!(html.contains(r#"<option value="issued" selected>Issued</option>"#), "{html}");
    let alert = html.split(r#"role="alert">"#).nth(1).unwrap_or_default();
    assert!(alert.contains("These filters can") && alert.contains("The To date can"), "{html}");
    assert!(alert.contains("be later than today."), "{html}");
    assert_eq!(html.matches(r#"role="alert""#).count(), 1, "one alert, the reason: {html}");
}

const FEEDBACK: &str = "/api/experience/platform-feedback";

#[tokio::test]
async fn platform_feedback_reads_the_queue_and_its_counts_with_the_filters_admin_web_offers() {
    let pilot = Pilot::new().await;
    let at = "/support/platform-feedback?status=new&topic=bogus&workflow=offer-submit";
    let (status, _, html) = pilot.send(get(at, Some("feedback-manager"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let mut paths: Vec<String> = pilot.calls_to(FEEDBACK).into_iter().map(|c| c.path).collect();
    paths.sort();
    assert_eq!(
        paths,
        [format!("{FEEDBACK}/metrics"), format!("{FEEDBACK}?limit=100&offset=0&status=new&workflow=offer-submit")],
        "an unknown topic is all of them"
    );
    for text in [
        r#"<dd class="stats__value">5</dd>"#,
        r#"<dd class="stats__value">3</dd>"#,
        r#"<dd class="stats__value">3.80</dd>"#,
        "\u{2605}\u{2605}\u{2605}\u{2605}\u{2606}",
        "4/5",
        "Ease of use",
        "Offer submission",
        "May 7, 2026, 6:00 PM UTC",
        "Showing 2 of 5",
    ] {
        assert!(html.contains(text), "{text}: {html}");
    }
    assert!(html.contains(r#"<option value="new" selected>New</option>"#), "{html}");
    assert!(html.contains(r#"<option value="all" selected>All topics</option>"#), "{html}");
    assert!(html.contains(r#"href="/support/platform-feedback/pfb_1""#), "{html}");
    assert!(html.contains(r#"name="feedbackIds" value="pfb_1""#), "a box on each row: {html}");
    assert!(html.contains(r#"value="bulk-review""#) && html.contains(r#"value="bulk-archive""#), "{html}");
    assert!(html.contains(r#"action="/support/platform-feedback?status=new&amp;workflow=offer-submit""#), "{html}");
    assert!(html.contains(r#"href="/support/platform-feedback/export?status=new&amp;workflow=offer-submit""#), "{html}");
    assert!(marks_current(&html, "/support/platform-feedback"), "the nav serves it: {html}");

    let (status, _, html) = pilot.send(get("/support/platform-feedback", Some("feedback-viewer"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(!html.contains("feedbackIds") && !html.contains("bulk-review"), "a viewer changes nothing: {html}");
    assert!(!html.contains("Export CSV"), "nor exports: {html}");
    assert_eq!(pilot.send(get("/support/platform-feedback", Some("support-agent"))).await.0, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn a_bulk_change_sends_the_ticked_rows_and_the_list_is_read_after_it() {
    let pilot = Pilot::new().await;
    let at = "/support/platform-feedback?status=new";
    let form = "intent=bulk-archive&feedbackIds=pfb_1&feedbackIds=pfb_2";
    let (status, headers, _) = pilot.send(post_as("feedback-manager", at, form, false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let to = headers[header::LOCATION].to_str().unwrap().to_owned();
    assert!(to.starts_with("/support/platform-feedback?status=new&afterWrite="), "{to}");
    let write = pilot.calls_to(FEEDBACK).into_iter().last().unwrap();
    assert_eq!(
        (write.method, write.path.as_str(), write.body.as_str()),
        (Method::POST, &*format!("{FEEDBACK}/bulk/archive"), r#"{"feedbackIds":["pfb_1","pfb_2"]}"#)
    );
    let (status, _, html) = pilot.send(get(&to, Some("feedback-manager"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(pilot.calls_to(FEEDBACK).into_iter().last().unwrap().headers.contains_key("chase-sets-read-after-write"));

    for form in ["intent=bulk-review", "intent=bogus&feedbackIds=pfb_1"] {
        let (status, headers, _) = pilot.send(post_as("feedback-manager", at, form, false)).await;
        assert_eq!(status, StatusCode::SEE_OTHER, "{form}");
        assert_eq!(headers[header::LOCATION], "/support/platform-feedback?status=new", "{form}");
    }
    let (status, _, _) = pilot.send(post_as("feedback-viewer", at, "intent=bulk-review&feedbackIds=pfb_1", false)).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let writes = pilot.calls_to(FEEDBACK).into_iter().filter(|c| c.method == Method::POST).count();
    assert_eq!(writes, 1, "no selection, an unknown intent and a viewer write nothing");
}

#[tokio::test]
async fn the_export_relays_the_apis_csv_to_staff_who_may_export() {
    let pilot = Pilot::new().await;
    let (status, headers, body) =
        pilot.send(get("/support/platform-feedback/export?status=new&topic=bogus", Some("feedback-manager"))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(headers[header::CONTENT_TYPE], "text/csv; charset=utf-8");
    assert_eq!(headers[header::CONTENT_DISPOSITION], r#"attachment; filename="chase-sets-platform-feedback.csv""#);
    assert!(body.starts_with("\"feedback_id\""), "{body}");
    assert_eq!(pilot.calls_to(FEEDBACK).last().unwrap().path, format!("{FEEDBACK}/export?status=new"));
    let (status, _, _) = pilot.send(get("/support/platform-feedback/export", Some("feedback-viewer"))).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn a_feedbacks_page_shows_it_and_offers_what_its_status_allows() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/support/platform-feedback/pfb_1", Some("feedback-viewer"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    for text in [
        "Feedback pfb_1",
        "Offer tracking is useful.",
        "/account/offers/submitted/off_1",
        "Asked the seller.",
        "usr_ops at May 8, 2026, 9:30 AM UTC",
        "offer: off_1",
        "mystery: x_1",
        "<dd>Yes</dd>",
    ] {
        assert!(html.contains(text), "{text}: {html}");
    }
    assert!(!html.contains(r#"value="review""#) && !html.contains("record-note"), "a viewer changes nothing: {html}");
    let (_, _, html) = pilot.send(get("/support/platform-feedback/pfb_1", Some("feedback-manager"))).await;
    assert!(html.contains(r#"value="review""#) && html.contains(r#"value="archive""#), "a new one: {html}");
    assert!(html.contains(r#"value="record-note""#), "{html}");
    let (_, _, html) = pilot.send(get("/support/platform-feedback/pfb_2", Some("feedback-manager"))).await;
    assert!(!html.contains(r#"value="review""#) && !html.contains(r#"value="archive""#), "an archived one: {html}");
    let (status, _, _) = pilot.send(get("/support/platform-feedback/pfb_none", Some("feedback-viewer"))).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn a_feedbacks_writes_are_sent_and_its_page_is_read_after_them() {
    let pilot = Pilot::new().await;
    let at = "/support/platform-feedback/pfb_1";
    let (status, headers, _) = pilot.send(post_as("feedback-manager", at, "intent=record-note&body=Called+back", false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let to = headers[header::LOCATION].to_str().unwrap().to_owned();
    assert!(to.starts_with("/support/platform-feedback/pfb_1?afterWrite="), "{to}");
    let write = pilot.calls_to(FEEDBACK).into_iter().last().unwrap();
    assert_eq!((write.path.as_str(), write.body.as_str()), (&*format!("{FEEDBACK}/pfb_1/notes"), r#"{"body":"Called back"}"#));
    let (_, headers, _) = pilot.send(post_as("feedback-manager", at, "intent=review", false)).await;
    assert!(headers[header::LOCATION].to_str().unwrap().starts_with("/support/platform-feedback/pfb_1?afterWrite="));
    let write = pilot.calls_to(FEEDBACK).into_iter().last().unwrap();
    assert_eq!((write.path.as_str(), write.body.as_str()), (&*format!("{FEEDBACK}/pfb_1/review"), "{}"));

    let (status, headers, html) = pilot.send(post_as("feedback-manager", at, "intent=record-note&body=+", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(headers.get(header::LOCATION).is_none());
    assert!(html.contains("Operator note is required.") && html.contains(r#"role="alert""#), "{html}");
    let (status, headers, _) = pilot.send(post_as("feedback-manager", at, "intent=bogus", false)).await;
    assert_eq!((status, headers[header::LOCATION].to_str().unwrap()), (StatusCode::SEE_OTHER, at));
    assert_eq!(pilot.send(post_as("feedback-viewer", at, "intent=review", false)).await.0, StatusCode::FORBIDDEN);

    let lagging = format!("{at}?afterWrite={}", fresh_receipt());
    let (status, _, html) = pilot.send(get(&lagging, Some("feedback-lag"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(main_of(&html).contains(r#"role="status""#) && says_saved(&html), "{html}");
}

#[tokio::test]
async fn support_requests_reads_the_queue_with_the_filters_admin_web_offers() {
    let pilot = Pilot::new().await;
    let at = "/support/requests?status=ready-for-support&priority=bogus&flowType=product-damaged";
    let (status, _, html) = pilot.send(get(at, Some("support-agent"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let mut paths: Vec<String> = pilot.calls_to(SUPPORT_REQUESTS).into_iter().map(|c| c.path).collect();
    paths.sort();
    assert_eq!(
        paths,
        [
            format!("{SUPPORT_REQUESTS}/flows"),
            format!("{SUPPORT_REQUESTS}/ops?limit=50&offset=0&status=ready-for-support&flowType=product-damaged"),
        ],
        "an unknown priority is all of them"
    );
    for text in ["SUP-1042", "req_2", "Damaged product", "Status: Ready for support", "1/2", "Showing 2 of 3"] {
        assert!(html.contains(text), "{text}: {html}");
    }
    assert!(html.contains(r#"<option value="product-damaged" selected>Damaged product</option>"#), "{html}");
    assert!(
        html.contains(r#"href="/support/requests?status=ready-for-support&amp;flowType=product-damaged&amp;requestId=req_1""#),
        "{html}"
    );
    assert!(html.contains(r#"aria-current="page">Ready for support</a>"#), "the status tab: {html}");
    assert!(marks_current(&html, "/support/requests"), "the nav serves it: {html}");
    assert!(!page_body(&html).contains("<dialog"), "no sheet without a request: {html}");
    // Nor does an account's own support person, who may open only that account's requests.
    let sent = pilot.calls_to(SUPPORT_REQUESTS).len();
    for other in ["feedback-viewer", "support-viewer"] {
        assert_eq!(pilot.send(get("/support/requests", Some(other))).await.0, StatusCode::FORBIDDEN, "{other}");
        assert_eq!(pilot.send(post_as(other, "/support/requests", "", false)).await.0, StatusCode::FORBIDDEN, "{other}");
        let act = post_as(other, "/support/requests/req_1", "intent=note&summary=Called", false);
        assert_eq!(pilot.send(act).await.0, StatusCode::FORBIDDEN, "{other}");
        let photo = get("/support/requests/req_1/attachments/sea_abc123", Some(other));
        assert_eq!(pilot.send(photo).await.0, StatusCode::FORBIDDEN, "{other}");
    }
    assert_eq!(pilot.calls_to(SUPPORT_REQUESTS).len(), sent);
}

#[tokio::test]
async fn a_requests_sheet_shows_the_case_and_recommends_what_admin_web_would() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/support/requests?requestId=req_1", Some("support-agent"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    for text in
        ["<dialog", "Crushed corner.", "Called the carrier.", "Packed in a toploader.", "Ten back.", "acc_buyer / acc_seller"]
    {
        assert!(page_body(&html).contains(text), "{text}: {html}");
    }
    assert!(html.contains(r#"name="intent" value="resolve""#), "ready for support recommends Resolve: {html}");
    assert!(!html.contains(r#"value="7.50""#), "an amount is typed for a partial refund, never there already: {html}");
    assert!(html.contains("41.20") && !html.contains("56.83"), "the API's ceiling: {html}");
    assert!(html.contains(r#"value="seller|product-damaged.seller-inadequate-packaging""#), "{html}");
    assert!(html.contains(r#"<option value="partial-refund">"#) && !html.contains(r#"<option value="replacement">"#), "{html}");
    assert!(html.contains(r#"src="/support/requests/req_1/attachments/sea_abc123""#), "{html}");
    assert_eq!(
        html.matches("/attachments/").count(),
        4,
        "one photo, twice (trail and position), each an image and a link: {html}"
    );
    assert!(html.contains(r#"value="cancel""#) && !html.contains(r#"value="close""#), "an open request: {html}");
    assert!(!html.contains("<dt>Return label</dt>"), "only an unused label's refused refund is told here: {html}");

    let (status, headers, _) = pilot.send(get("/support/requests/req_1?status=open", Some("support-agent"))).await;
    assert_eq!(
        (status, headers[header::LOCATION].to_str().unwrap()),
        (StatusCode::SEE_OTHER, "/support/requests?status=open&requestId=req_1")
    );

    let (status, _, html) = pilot.send(get("/support/requests?requestId=req_done", Some("support-agent"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("Refunded five.") && html.contains("Refund still settling"), "{html}");
    assert!(html.contains("<dt>Return label</dt>") && html.contains("refund a label that was bought for this return"), "{html}");
    let (_, _, other) = pilot.send(get("/support/requests?requestId=req_remedy", Some("support-agent"))).await;
    assert!(other.contains("Check in that account whether it was refunded, and request the refund if it"), "{other}");
    let (_, _, other) = pilot.send(get("/support/requests?requestId=req_unconfirmed", Some("support-agent"))).await;
    assert!(other.contains("Check in the account that was used then."), "{other}");
    assert!(html.contains(r#"value="close""#) && !html.contains(r#"value="cancel""#), "a resolved request: {html}");
    let origin = crate::app::admin_web_origin();
    assert!(html.contains(r#"value="preview-remedy""#), "a refund decision offers a remedy: {html}");
    assert!(!html.contains(&format!("{origin}/support/requests")), "the remedy is the pilot's, not admin-web's: {html}");

    let (status, _, html) = pilot.send(get("/support/requests?requestId=req_none", Some("support-agent"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(!page_body(&html).contains("<dialog") && html.contains(r#"role="alert""#), "{html}");
}

#[tokio::test]
async fn an_ended_return_tells_support_why_what_to_do_and_what_the_buyer_reads() {
    let pilot = Pilot::new().await;
    let cases: [(&str, [&str; 3]); 3] = [
        (
            "req_ended_propose",
            [
                "The return label couldn&#39;t be created, and this return can&#39;t get another one.",
                "To refund the buyer without a return, propose one under Remedy lifecycle before this case closes.",
                "The buyer is told to ask support about the refund.",
            ],
        ),
        (
            "req_ended_newer",
            [
                "The return ended before it had a label.",
                r#"href="/support/requests?requestId=req_1""#,
                "The buyer is told to follow the newer request.",
            ],
        ),
        (
            "req_ended_closed",
            [
                "The carrier didn&#39;t scan the package by May 22, 2026",
                "No refund has been sent, and one can&#39;t be started from this case.",
                "The buyer is told they can report the problem again until Jun 5, 2026",
            ],
        ),
    ];
    for (id, words) in cases {
        let (status, _, html) = pilot.send(get(&format!("/support/requests?requestId={id}"), Some("support-agent"))).await;
        assert_eq!(status, StatusCode::OK, "{html}");
        assert!(html.contains("<dt>Return ended</dt>"), "{id}: {html}");
        for text in words {
            assert!(html.contains(text), "{id}: {text}: {html}");
        }
    }
    let (_, _, html) = pilot.send(get("/support/requests?requestId=req_done", Some("support-agent"))).await;
    assert!(!html.contains("Return ended"), "only a return the refund waited for: {html}");
}

#[tokio::test]
async fn a_case_action_is_sent_and_the_sheet_is_read_after_it() {
    let pilot = Pilot::new().await;
    let at = "/support/requests/req_1?status=ready-for-support";
    let form = "intent=resolve&summary=Refund+the+damage&resolutionType=partial-refund&refundAmount=10.00&responsibilityFinding=seller%7Cproduct-damaged.seller-inadequate-packaging&evidenceBasisType=operator-finding";
    let (status, headers, _) = pilot.send(post_as("support-agent", at, form, false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let to = headers[header::LOCATION].to_str().unwrap().to_owned();
    assert!(to.starts_with("/support/requests?status=ready-for-support&requestId=req_1&action=resolve&afterWrite="), "{to}");
    let write = pilot.calls_to(SUPPORT_REQUESTS).into_iter().last().unwrap();
    assert_eq!(write.path, format!("{SUPPORT_REQUESTS}/ops/req_1/resolve"));
    assert_eq!(
        serde_json::from_str::<Value>(&write.body).unwrap(),
        json!({
            "resolutionType": "partial-refund", "summary": "Refund the damage", "refundAmount": "10.00",
            "responsibility": "seller", "responsibilityReasonCode": "product-damaged.seller-inadequate-packaging",
            "evidenceBasis": { "type": "operator-finding", "reference": "support-workbench.operator-adjudication.v1" },
        })
    );
    let (status, _, html) = pilot.send(get(&to, Some("support-agent"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(pilot.calls_to(SUPPORT_REQUESTS).iter().any(|c| c.headers.contains_key("chase-sets-read-after-write")));

    let (_, _, _) = pilot.send(post_as("support-agent", at, "intent=note&summary=Called", false)).await;
    let write = pilot.calls_to(SUPPORT_REQUESTS).into_iter().last().unwrap();
    assert_eq!(write.path, format!("{SUPPORT_REQUESTS}/ops/req_1/evidence"));
    assert_eq!(
        serde_json::from_str::<Value>(&write.body).unwrap(),
        json!({ "evidenceType": "support-note", "summary": "Called" })
    );

    let (status, headers, html) =
        pilot.send(post_as("support-agent", at, "intent=resolve&summary=+&resolutionType=full-refund", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(headers.get(header::LOCATION).is_none());
    assert!(
        html.contains("A resolution summary is required.") && page_body(&html).contains("<dialog"),
        "the sheet says why: {html}"
    );
    let writes = pilot.calls_to(SUPPORT_REQUESTS).into_iter().filter(|c| c.method == Method::POST).count();
    let (status, headers, _) = pilot.send(post_as("support-agent", at, "intent=remedy-approve", false)).await;
    assert_eq!(
        (status, headers[header::LOCATION].to_str().unwrap()),
        (StatusCode::SEE_OTHER, "/support/requests?status=ready-for-support&requestId=req_1")
    );
    assert_eq!(pilot.send(post_as("feedback-viewer", at, "intent=note&summary=x", false)).await.0, StatusCode::FORBIDDEN);
    assert_eq!(
        pilot.calls_to(SUPPORT_REQUESTS).into_iter().filter(|c| c.method == Method::POST).count(),
        writes,
        "nothing more written"
    );

    let lagging = format!("/support/requests?requestId=req_1&action=note&afterWrite={}", fresh_receipt());
    let (status, _, html) = pilot.send(get(&lagging, Some("support-lag"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("Called the carrier.") && says_saved(&html), "read without the receipt: {html}");
}

/// A full refund with a smaller amount beside it was once recorded as both. The amount is a partial refund's.
#[tokio::test]
async fn an_amount_with_another_outcome_than_a_partial_refund_is_not_sent_and_the_form_keeps_what_was_typed() {
    let pilot = Pilot::new().await;
    let at = "/support/requests/req_1";
    let form = "intent=resolve&summary=Ten+back&resolutionType=full-refund&refundAmount=10.00&responsibilityFinding=seller%7Cproduct-damaged.seller-inadequate-packaging&evidenceBasisType=insufficient-evidence";
    let (status, _, html) = pilot.send(post_as("support-agent", at, form, false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(html.contains("Only a partial refund takes an amount."), "{html}");
    for kept in [
        r#"<option value="full-refund" selected>"#,
        r#"name="refundAmount" inputmode="decimal" value="10.00""#,
        r#"<option value="insufficient-evidence" selected>"#,
        ">Ten back</textarea>",
    ] {
        assert!(html.contains(kept), "{kept}: {html}");
    }
    assert!(pilot.calls_to(SUPPORT_REQUESTS).iter().all(|c| c.method != Method::POST), "nothing was decided");

    // Without an amount it is sent. This stand-in refuses every full refund, and the form keeps what was typed then too.
    let (status, _, html) = pilot.send(post_as("support-agent", at, &form.replace("10.00", ""), false)).await;
    let sent = pilot.calls_to(SUPPORT_REQUESTS).into_iter().rfind(|c| c.method == Method::POST).unwrap();
    assert_eq!(sent.path, format!("{SUPPORT_REQUESTS}/ops/req_1/resolve"));
    let body: Value = serde_json::from_str(&sent.body).unwrap();
    assert_eq!((&body["resolutionType"], &body["refundAmount"]), (&json!("full-refund"), &Value::Null), "{body}");
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(html.contains(">Ten back</textarea>"), "{html}");
}

#[tokio::test]
async fn a_refund_decision_offers_a_remedy_proposal_previewed_before_it_is_requested() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/support/requests?requestId=req_done", Some("support-remedies"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains(r#"name="remedyAmount" inputmode="decimal" value="5.00""#), "the decided refund: {html}");
    assert!(html.contains(r#"name="currencyCode" value="usd""#), "the offered currency: {html}");
    assert!(html.contains(r#"<option value="published-goodwill">"#), "the active policy's reasons: {html}");
    assert!(!html.contains(r#"value="carrier-accepted""#), "not the launch policy's triggers: {html}");
    assert!(!html.contains(r#"<option value="split""#), "split funding the policy does not allow: {html}");
    assert!(html.contains(r#"value="req_done:platform-remedy-proposal""#), "{html}");
    assert!(html.contains(r#"value="preview-remedy">"#), "{html}");
    assert!(html.contains(r#"value="propose-remedy" disabled>"#), "no reservation before a preview: {html}");
    let (_, _, html) = pilot.send(get("/support/requests?requestId=req_done", Some("support-agent"))).await;
    assert!(html.contains(r#"value="preview-remedy" disabled>"#), "the read does not allow it: {html}");

    let at = "/support/requests/req_done?status=resolved";
    let form = "intent=preview-remedy&remedyKind=partial-refund&remedyAmount=5.00&currencyCode=usd&fundingKind=platform-funded\
        &sellerFundedAmount=0.00&platformFundedAmount=5.00&returnDirective=no-return&refundTrigger=immediate\
        &reasonCode=customer-protection&returnExceptionReasonCode=&rationale=Lost+in+transit&evidenceReferences=ev_1%0Aev_2\
        &idempotencyKey=req_done%3Aplatform-remedy-proposal";
    let (status, headers, html) = pilot.send(post_as("support-remedies", at, form, false)).await;
    assert_eq!(status, StatusCode::OK, "a preview is the sheet with it: {html}");
    assert!(headers.get(header::LOCATION).is_none());
    // The sheet is read again after the preview, so the preview is the last POST.
    let call = pilot.calls_to(SUPPORT_REQUESTS).into_iter().rfind(|c| c.method == Method::POST).unwrap();
    assert_eq!(call.path, format!("{SUPPORT_REQUESTS}/ops/req_done/remedy-proposals/preview"));
    let allocation = json!({ "sellerFundedAmount": "0.00", "platformFundedAmount": "5.00", "currencyCode": "usd", "fundingKind": "platform-funded" });
    assert_eq!(
        serde_json::from_str::<Value>(&call.body).unwrap(),
        json!({
            "remedy": { "kind": "partial-refund", "amount": "5.00", "currencyCode": "usd" }, "allocation": allocation,
            "returnDirective": "no-return", "refundTrigger": "immediate", "reasonCode": "customer-protection",
            "returnExceptionReasonCode": null, "rationale": "Lost in transit", "evidenceReferences": "ev_1\nev_2",
            "idempotencyKey": "req_done:platform-remedy-proposal",
        })
    );
    for text in ["Refund 5.00 usd now", "Reserve 5.00", "A documented return exception is required.", "Lost in transit"] {
        assert!(html.contains(text), "{text}: {html}");
    }
    assert!(html.contains(r#"<option value="partial-refund" selected>"#), "the proposal as it was filled in: {html}");
    assert!(html.contains(r#"value="propose-remedy">"#), "previewed, it can be requested: {html}");

    let propose = form.replace("intent=preview-remedy", "intent=propose-remedy");
    let (status, headers, _) = pilot.send(post_as("support-remedies", at, &propose, false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let to = headers[header::LOCATION].to_str().unwrap().to_owned();
    assert!(to.starts_with("/support/requests?status=resolved&requestId=req_done&action=remedy-proposed&afterWrite="), "{to}");
    let call = pilot.calls_to(SUPPORT_REQUESTS).into_iter().last().unwrap();
    assert_eq!(call.path, format!("{SUPPORT_REQUESTS}/ops/req_done/remedy-proposals"));

    let unexplained = form.replace("rationale=Lost+in+transit", "rationale=");
    let (status, _, html) = pilot.send(post_as("support-remedies", at, &unexplained, false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(html.contains("A remedy rationale is required."), "the sheet says why: {html}");
    assert!(html.contains(r#"<option value="partial-refund" selected>"#), "and keeps what was filled in: {html}");
    assert!(html.contains(r#"value="propose-remedy" disabled>"#), "{html}");
}

#[tokio::test]
async fn a_remedy_shows_its_workflow_and_the_recovery_admin_web_offers() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/support/requests?requestId=req_remedy", Some("support-remedies"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    for text in [
        "approval-pending",
        "12.00 usd · split",
        "no-return · operator-release",
        "1/2",
        "System/service",
        "acc_ops",
        "processor-timeout",
        r#"value="rmd_1:approval""#,
        r#"value="rmd_1:refund-execution:idem_3:retry""#,
        r#"value="rmd_1:buyer-notification:idem_4:waive""#,
        r#"value="rmd_1:operator-release""#,
        r#"value="rmd_1:correction""#,
        r#"value="approve-remedy">"#,
    ] {
        assert!(html.contains(text), "{text}: {html}");
    }
    assert_eq!(html.matches(r#"value="waive-remedy-effect""#).count(), 1, "a coverage reservation is never waived: {html}");
    assert!(!html.contains(r#"value="preview-remedy""#), "a workflow, not a proposal: {html}");
    let (_, _, html) = pilot.send(get("/support/requests?requestId=req_remedy", Some("support-agent"))).await;
    for intent in
        ["approve-remedy", "retry-remedy-effect", "waive-remedy-effect", "release-remedy-refund", "request-remedy-correction"]
    {
        assert!(html.contains(&format!(r#"value="{intent}" disabled>"#)), "{intent} the read does not allow: {html}");
    }

    let reasoned =
        |key: &str| json!({ "reasonCode": "r", "rationale": "Why", "evidenceReferences": "ev_1", "idempotencyKey": key });
    let writes = [
        (
            "intent=retry-remedy-effect&remedyId=rmd_1&effect=refund-execution&idempotencyKey=k1&reasonCode=r&rationale=Why",
            "/remedies/rmd_1/effects/refund-execution/retry",
            json!({ "reasonCode": "r", "rationale": "Why", "idempotencyKey": "k1" }),
            "remedy-retry-requested",
        ),
        (
            "intent=waive-remedy-effect&remedyId=rmd_1&effect=buyer-notification&idempotencyKey=k2&reasonCode=r&rationale=Why\
                &evidenceReferences=ev_1",
            "/remedies/rmd_1/effects/buyer-notification/override",
            reasoned("k2"),
            "remedy-effect-waived",
        ),
        (
            "intent=release-remedy-refund&remedyId=rmd_1&idempotencyKey=k3&reasonCode=r",
            "/remedies/rmd_1/effects",
            json!({ "reasonCode": "r", "idempotencyKey": "k3", "effect": "operator-release" }),
            "remedy-refund-released",
        ),
        (
            "intent=approve-remedy&idempotencyKey=k4&reasonCode=r&rationale=Why&evidenceReferences=ev_1",
            "/remedy-proposals/approve",
            reasoned("k4"),
            "remedy-approved",
        ),
        (
            "intent=request-remedy-correction&idempotencyKey=k5&reasonCode=r&rationale=Why&evidenceReferences=ev_1",
            "/remedy-corrections",
            reasoned("k5"),
            "remedy-correction-requested",
        ),
    ];
    for (form, path, body, action) in writes {
        let (status, headers, _) = pilot.send(post_as("support-remedies", "/support/requests/req_remedy", form, false)).await;
        assert_eq!(status, StatusCode::SEE_OTHER, "{form}");
        let to = headers[header::LOCATION].to_str().unwrap().to_owned();
        assert!(to.starts_with(&format!("/support/requests?requestId=req_remedy&action={action}&afterWrite=")), "{to}");
        let call = pilot.calls_to(SUPPORT_REQUESTS).into_iter().last().unwrap();
        assert_eq!(call.path, format!("{SUPPORT_REQUESTS}/ops/req_remedy{path}"));
        assert_eq!(serde_json::from_str::<Value>(&call.body).unwrap(), body, "{form}");
    }
    let (_, _, html) =
        pilot.send(get("/support/requests?requestId=req_remedy&action=remedy-refund-released", Some("support-remedies"))).await;
    assert!(html.contains("Operator refund trigger released."), "{html}");
}

#[tokio::test]
async fn escalate_overdue_reports_its_counts_on_the_queue() {
    let pilot = Pilot::new().await;
    let (status, headers, _) = pilot.send(post_as("support-agent", "/support/requests?status=open", "", false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let to = headers[header::LOCATION].to_str().unwrap().to_owned();
    assert!(to.starts_with("/support/requests?status=open&afterWrite="), "{to}");
    assert!(to.ends_with("&escalated=2&skipped=1&capped=true&escalationTotal=120"), "{to}");
    let write = pilot.calls_to(SUPPORT_REQUESTS).into_iter().last().unwrap();
    assert_eq!(
        (write.path.as_str(), write.body.as_str()),
        (&*format!("{SUPPORT_REQUESTS}/ops/escalate-overdue"), r#"{"limit":100}"#)
    );
    let (status, _, html) = pilot.send(get(&to, Some("support-agent"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(main_of(&html).contains(r#"role="status""#) && html.contains("120"), "{html}");
}

#[tokio::test]
async fn an_evidence_photo_is_relayed_to_staff() {
    let pilot = Pilot::new().await;
    let (status, headers, body) = pilot.send(get("/support/requests/req_1/attachments/sea_abc123", Some("support-agent"))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(headers[header::CONTENT_TYPE], "image/jpeg");
    assert_eq!(headers[header::CACHE_CONTROL], "private, max-age=300");
    assert_eq!(body, "jpeg");
    assert_eq!(
        pilot.send(get("/support/requests/req_1/attachments/sea_none", Some("support-agent"))).await.0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        pilot.send(get("/support/requests/req_1/attachments/sea_abc123", Some("feedback-viewer"))).await.0,
        StatusCode::FORBIDDEN
    );
}

#[tokio::test]
async fn the_ebay_lookup_shows_the_counts_and_a_user_ids_unexpired_receipts() {
    let pilot = Pilot::new().await;
    let (status, headers, html) = pilot.send(get("/support/ebay-account-deletion", Some("support-agent"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert_eq!(headers[header::CACHE_CONTROL], "private, no-store");
    assert!(html.contains("Non-disconnected connections: 2. Credential envelopes: 0."), "{html}");
    assert!(
        html.contains(r#"<form class="#) && html.contains(r#"method="post" action="/support/ebay-account-deletion""#),
        "{html}"
    );
    assert!(html.contains(r#"name="userId""#) && html.contains(r#"maxlength="1024""#), "{html}");
    assert!(!html.contains("Unexpired receipts") && !html.contains(r#"role="alert""#), "{html}");
    assert!(marks_current(&html, "/support/ebay-account-deletion"), "the nav serves it: {html}");

    let at = "/support/ebay-account-deletion";
    let (status, headers, html) = pilot.send(post_as("support-agent", at, "userId=ebay-user-1", false)).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert_eq!(headers[header::CACHE_CONTROL], "private, no-store");
    assert!(html.contains("ntf_1") && html.contains("Unexpired receipts") && html.contains("Credential envelopes: 0."), "{html}");
    assert!(!html.contains("ebay-user-1"), "the user ID is not echoed back: {html}");
    let lookup = pilot.calls_to(EBAY_DELETION).into_iter().find(|c| c.method == Method::POST).unwrap();
    assert_eq!(
        (lookup.path.as_str(), lookup.body.as_str()),
        (&*format!("{EBAY_DELETION}/lookup"), r#"{"userId":"ebay-user-1"}"#)
    );

    let (status, _, html) = pilot.send(post_as("support-agent", at, "userId=nobody", false)).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("No unexpired receipt matches"), "{html}");
    let (status, _, html) = pilot.send(post_as("support-agent", at, "userId=slow", false)).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY, "{html}");
    assert!(
        html.contains(r#"role="alert""#) && html.contains("Lookup unavailable") && html.contains("Credential envelopes"),
        "{html}"
    );
    let (status, _, html) = pilot.send(post_as("support-agent", at, "userId=", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");

    // A seller's own support permissions open neither the page nor the lookup.
    let sent = pilot.calls_to(EBAY_DELETION).len();
    for other in ["feedback-viewer", "support-viewer"] {
        assert_eq!(pilot.send(get(at, Some(other))).await.0, StatusCode::FORBIDDEN, "{other}");
        assert_eq!(pilot.send(post_as(other, at, "userId=ebay-user-1", false)).await.0, StatusCode::FORBIDDEN, "{other}");
    }
    assert_eq!(pilot.calls_to(EBAY_DELETION).len(), sent);
}

#[tokio::test]
async fn the_feedback_attention_queue_shows_its_figures_and_each_cases_sla() {
    let pilot = Pilot::new().await;
    let at = "/support/customer-feedback/attention";
    for scoped in ["support-viewer", "support-agent"] {
        assert_eq!(pilot.send(get(at, Some(scoped))).await.0, StatusCode::FORBIDDEN);
    }
    assert!(pilot.calls_to("/api/customer-feedback/attention").is_empty(), "scoped support cannot read platform attention");

    let (status, _, html) = pilot.send(get(at, Some("platform-support-viewer"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    for text in [
        r#"<dd class="stats__value">4</dd>"#,
        r#"<dd class="stats__value">1</dd>"#,
        r#"<dd class="stats__value">2 hours</dd>"#,
        r#"<dd class="stats__value">3</dd>"#,
        "fbcase_1",
        "1/5",
        "SLA breached",
        "Jan 1, 2099, 12:00 PM UTC",
        "usr_ops",
        "Unassigned",
        "sent / not-requested",
    ] {
        assert!(html.contains(text), "{text}: {html}");
    }
    assert_eq!(html.matches("SLA breached").count(), 1, "only the case the API says is overdue: {html}");
    assert!(
        html.contains(&labelled_cell("Rating", "1/5"))
            && html.contains(
                r#"<td class="feedback-attention-page__words"><span class="table__label" aria-hidden="true">Owner</span>Unassigned</td>"#
            ),
        "the queue stacks on a phone: {html}"
    );
    assert!(html.contains("May 8, 2026, 12:00 PM UTC"), "a case past its date by the clock is the API's not overdue: {html}");
    assert!(
        html.contains(r#"href="/support/customer-feedback/attention?caseId=fbcase_2">"#),
        "each case links to its own queue: {html}"
    );
    assert!(!html.contains("Show all cases"), "the whole queue needs no way back: {html}");
    assert!(marks_current(&html, "/support/customer-feedback/attention"), "the nav serves it: {html}");
    assert_eq!(pilot.calls_to("/api/customer-feedback/attention").len(), 1);

    assert_eq!(pilot.send(get(at, Some("attention-down"))).await.0, StatusCode::BAD_GATEWAY);
}

#[tokio::test]
async fn a_cases_link_opens_the_attention_queue_for_that_case_alone() {
    let pilot = Pilot::new().await;
    let viewer = Some("platform-support-viewer");
    let (status, _, html) = pilot.send(get("/support/customer-feedback/attention?caseId=fbcase_2", viewer)).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("Showing attention for case fbcase_2."), "{html}");
    assert!(html.contains(r#"href="/support/customer-feedback/attention">Show all cases</a>"#), "{html}");
    assert!(html.contains("usr_ops") && !html.contains("fbcase_1"), "only that case's items: {html}");
    assert_eq!(pilot.calls_to("/api/customer-feedback/attention?caseId=fbcase_2").len(), 1, "the API reads the case");

    let (status, _, html) = pilot.send(get("/support/customer-feedback/attention?caseId=fbcase_9", viewer)).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("Case fbcase_9 has no active attention."), "{html}");

    let at = "/support/customer-feedback/attention?caseId=case_1";
    assert_eq!(pilot.send(get(at, viewer)).await.0, StatusCode::BAD_REQUEST, "a malformed case ID is the API's 400");
}

const RETURN_INTAKE: &str = "/api/marketplace/operations/return-intake";
/// The key of the form that recorded the package facility `fac_2` lists.
const RECORDED_PACKAGE: &str = "01JZ6DKP7S7Z4AZ5N5E6K7M8N9";

/// Fulfillment's return intake for facility `fac_1`: a delivered package waiting, an unidentified
/// package awaiting reconciliation and one reconciled, and the figures. `RS-1` resolves to
/// `rsh_1` (version 3, not received), `RS-DONE` to `rsh_done` (quarantined), anything else to
/// nothing. A completion citing version 2 is stale; each photo answers an attachment named after
/// its file. Facility `fac_2` has only the unidentified package `RECORDED_PACKAGE`, and `rsh_sent`
/// was received by the form whose key is `rii_sent`.
fn return_intake(method: &Method, rest: &str, query: &str, body: &str) -> Response {
    let shipment = |id: &str, intake: Value| {
        json!({
            "return_shipment_id": id, "order_id": "ord_1", "status": "delivered", "tracking_identifier": "9400TRACK1",
            "delivered_at": "2026-10-29T15:00:00.000Z", "received_at": null,
            "expected_items": [
                { "item_title": "Sleeved Booster", "quantity": 2 },
                { "item_title": "Abra", "card_variant": "Parallel Set - Reverse Foil", "quantity": 1 },
                { "item_title": "Abra", "card_variant": null, "quantity": 3 },
            ],
            "package_requirements": { "weightOunces": 6, "lengthInches": 9, "widthInches": 6, "heightInches": 2 },
            "destination_snapshot": { "displayInstructions": "Hold sealed product at the cage." },
            "facility_intake": intake,
        })
    };
    match (method.clone(), rest) {
        (Method::GET, "") if query == "facilityId=fac_1" => Json(json!({
            "items": [shipment("rsh_1", Value::Null)],
            "unidentified": [
                { "unidentified_package_id": "uip_1", "custody_identifier": "CUST-UNK-1", "received_at": "2026-10-29T16:00:00.000Z",
                  "package_condition": "damaged", "return_shipment_id": null },
                { "unidentified_package_id": "uip_2", "custody_identifier": "CUST-UNK-2", "received_at": "2026-10-28T16:00:00.000Z",
                  "package_condition": "intact", "return_shipment_id": "rsh_old" },
            ],
            "metrics": {
                "delivered_not_intaken_count": 4, "oldest_delivered_not_intaken_age_seconds": 7200.0, "discrepancy_rate": 0.25,
                "unidentified_package_count": 1, "duplicate_scan_count": 3, "average_intake_latency_seconds": 150.0,
            },
        }))
        .into_response(),
        (Method::GET, "") if query == "facilityId=fac_2" => Json(json!({
            "items": [],
            "unidentified": [{
                "unidentified_package_id": format!("urp_{RECORDED_PACKAGE}"), "custody_identifier": "CUST-UNK-9",
                "received_at": "2026-10-30T14:05:00.000Z", "package_condition": "intact", "return_shipment_id": null,
            }],
            "metrics": {
                "delivered_not_intaken_count": 0, "oldest_delivered_not_intaken_age_seconds": 0.0, "discrepancy_rate": 0.0,
                "unidentified_package_count": 1, "duplicate_scan_count": 0, "average_intake_latency_seconds": 0.0,
            },
        }))
        .into_response(),
        (Method::GET, "/resolve") if query == "identifier=RS-1&facilityId=fac_1" => {
            Json(json!({ "shipment": shipment("rsh_1", Value::Null), "version": 3 })).into_response()
        }
        (Method::GET, "/resolve") if query == "identifier=RS-DONE&facilityId=fac_1" => Json(json!({
            "shipment": shipment("rsh_done", json!({ "custodyIdentifier": "CUST-77", "disposition": "quarantine" })),
            "version": 5,
        }))
        .into_response(),
        (Method::GET, "/resolve") if query == "identifier=rsh_sent&facilityId=fac_1" => {
            let intake = json!({ "custodyIdentifier": "CUST-1", "disposition": "completed", "idempotencyKey": "rii_sent" });
            Json(json!({ "shipment": shipment("rsh_sent", intake), "version": 4 })).into_response()
        }
        (Method::GET, "/resolve") => refusal(StatusCode::NOT_FOUND, "return_shipment_not_found", "No return shipment matched."),
        (Method::POST, "/evidence") => {
            let file = body.split("filename=\"").nth(1).and_then(|r| r.split('"').next()).unwrap_or("none");
            Json(json!({ "attachment": { "attachmentId": format!("att_{file}"), "fileName": file } })).into_response()
        }
        (Method::POST, "/rsh_1/complete") if body.contains(r#""expectedVersion":2"#) => {
            refusal(StatusCode::CONFLICT, "stale_intake", "Expected stream version does not match current version.")
        }
        (Method::POST, "/rsh_1/complete" | "/rsh_done/corrections" | "/unidentified")
            if body.contains(r#""custodyIdentifier":"CUST-REFUSED""#) =>
        {
            refusal(StatusCode::UNPROCESSABLE_ENTITY, "validation_failed", "Custody identifier is already in use.")
        }
        // Recorded, but the answer is lost on its way back.
        (Method::POST, "/unidentified") if body.contains(r#""custodyIdentifier":"CUST-LOST""#) => {
            StatusCode::BAD_GATEWAY.into_response()
        }
        (Method::POST, "/unidentified/uip_1/reconcile") if body.contains("rsh_moved") => {
            refusal(StatusCode::CONFLICT, "stale_intake", "Expected stream version does not match current version.")
        }
        (Method::POST, "/unidentified/uip_1/reconcile") if body.contains("rsh_elsewhere") => {
            refusal(StatusCode::CONFLICT, "reconciliation_conflict", "Return shipment is not expected at this facility.")
        }
        (Method::POST, "/rsh_1/complete" | "/rsh_done/corrections" | "/unidentified" | "/unidentified/uip_1/reconcile") => {
            written(StatusCode::OK, "rsh_1")
        }
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

// Catalog > Scope Sync Batches.

const QUOTE_ID: &str = "8d0f6a4e-4f1e-4c1f-9a51-3c2b9f0a7e11";

fn sync_preview(ready: bool) -> Value {
    json!({
        "previewVersion": "scope-sync-batch-preview-v1",
        "selection": { "mode": "matching-scope", "query": { "productDomain": "pokemon", "scopeKind": "set", "languageCode": "en" } },
        "budget": {
            "maxScopesPerTurn": 1, "defaultProviderConcurrency": 1, "providerConcurrency": { "scrydex": 1 },
            "providerRequestLimits": { "tcgdex": 1000, "scrydex": 1000 }, "creditedProviderRequestLimits": { "scrydex": 0 },
            "providerFailureThreshold": 3
        },
        "planFingerprint": "plan_abc",
        "status": if ready { "ready" } else { "blocked" },
        "confirmAllowed": ready,
        "counts": { "scopes": 2, "readyScopes": if ready { 2 } else { 1 }, "blockedScopes": if ready { 0 } else { 1 }, "providerUnits": 3 },
        "alreadyImportedScopes": 1,
        "providerUnitTotals": { "tcgdex": 2, "scrydex": 1 },
        "providerRequestEstimates": { "tcgdex": 40, "scrydex": null },
        "samples": [{
            "scopeRecordId": "scp_paf", "providerUnitCount": 2, "blockerCount": 0, "estimatedRequestCount": 40,
            "providerKeys": ["tcgdex", "scrydex"],
            "mappingVersions": [{ "mappingId": "map_1", "version": "3", "reviewStatus": "accepted" }],
            "profileVersions": [{ "providerKey": "tcgdex", "unitKey": "cards", "profileKey": "default", "profileVersion": "2" }]
        }],
        "blockers": if ready { json!([]) } else { json!([{ "code": "mapping-missing", "scopeRecordId": "scp_x", "providerKey": null, "message": "No accepted mapping." }]) },
        "excludedScopes": if ready { json!([{
            "scopeRecordId": "scp_dup", "scopeRecordVersion": "2026-10-31T12:00:00.000Z", "reason": "no-provider-work",
            "message": "Every provider unit this Catalog Scope Record requires has an accepted no-equivalent disposition, so it has no provider work and is excluded from the batch.",
            "noEquivalentUnitKeys": ["scrydex:pokemon:single-card:source-observation-import"],
            "mappingVersions": [{ "mappingId": "map_dup", "version": "4", "reviewStatus": "accepted" }]
        }]) } else { json!([]) },
        "resolvedAt": "2026-10-31T12:00:00.000Z"
    })
}

fn sync_batch(status: &str) -> Value {
    json!({
        "batchId": "ssb_1", "status": status, "fastNoOp": false, "circuitOpenProviders": if status == "running" { json!(["scrydex"]) } else { json!([]) },
        "counts": { "queued": 0, "running": 1, "completed": 1, "failed": 1, "cancelled": 0 },
        "units": [
            { "scopeRecordId": "scp_paf", "state": "completed", "syncRunId": "run_1", "providerKeys": ["tcgdex"], "attemptCount": 1, "errorMessage": null, "updatedAt": "2026-10-31T12:00:00.000Z", "providerUnitCount": 2, "skippedProviderUnitCount": 2 },
            { "scopeRecordId": "scp_sv1", "state": "failed", "syncRunId": null, "providerKeys": ["scrydex"], "attemptCount": 2, "errorMessage": "provider-response-unqualified", "updatedAt": "2026-10-31T12:00:00.000Z" },
            { "scopeRecordId": "scp_tm1", "state": "running", "syncRunId": "run_2", "providerKeys": ["tcgdex"], "attemptCount": 2, "errorMessage": "earlier-attempt-reason", "updatedAt": "2026-10-31T12:00:00.000Z", "providerUnitCount": 3, "skippedProviderUnitCount": 1 }
        ],
    })
}

fn sync_quote(state: &str) -> Value {
    json!({
        "quoteId": QUOTE_ID, "fingerprint": "f".repeat(64), "membershipFingerprint": "m",
        "selection": { "mode": "ids", "scopeRecordIds": ["scp_paf"] },
        "authority": { "fingerprint": "a", "headroom": 100, "allowed": true },
        "targets": [
            { "scopeRecordId": "scp_paf", "query": { "kind": "cards" }, "source": null, "blocked": false },
            { "scopeRecordId": "scp_paf", "query": { "kind": "sealed" }, "source": { "observedAt": "2026-10-30T00:00:00.000Z" }, "blocked": false }
        ],
        "plannedCredits": 1, "cap": 5, "expiresAt": "2026-10-31T13:00:00.000Z", "state": state
    })
}

/// The scope sync batch API. A count command without the browser's origin is refused, as the
/// API refuses one from another origin.
fn sync_batches_api(method: &Method, rest: &str, headers: &HeaderMap, body: &str) -> Response {
    let same_origin = headers.get(header::ORIGIN).is_some_and(|o| o == "http://localhost:7790");
    match (method.clone(), rest) {
        (Method::POST, "/preview") if body.contains("scp_down") => refusal(StatusCode::INTERNAL_SERVER_ERROR, "internal", "Failed."),
        (Method::POST, "/preview") if body.contains(r#""mode":"ids","scopeRecordIds":[]"#) => {
            refusal(StatusCode::BAD_REQUEST, "invalid_request", "Selection is empty.")
        }
        (Method::POST, "/preview") => {
            let mut preview = sync_preview(!body.contains("scp_x"));
            if body.contains(r#""importAgain":true"#) {
                preview["importAgain"] = json!(true);
            }
            Json(preview).into_response()
        }
        (Method::POST, "/confirm") if body.contains(r#""planFingerprint":"stale""#) => {
            refusal(StatusCode::CONFLICT, "scope_sync_batch_stale_preview", "The preview is stale.")
        }
        (Method::POST, "/confirm") => (StatusCode::ACCEPTED, Json(sync_batch("queued"))).into_response(),
        (Method::POST, "/counts/quote" | "/counts/acquire") if !same_origin => refusal(StatusCode::FORBIDDEN, "forbidden", ""),
        (Method::POST, "/counts/quote") => Json(sync_quote("quoted")).into_response(),
        (Method::POST, "/counts/acquire") => Json(sync_quote("complete")).into_response(),
        (Method::GET, path) if path == format!("/counts/quote/{QUOTE_ID}") => Json(sync_quote("quoted")).into_response(),
        (Method::POST, "/resolve-held-sets") => Json(json!({
            "resolved": [{ "scopeRecordId": "scp_paf", "productDomain": "pokemon", "scopeKind": "set", "productLine": "Pokemon", "setName": "Paldean Fates", "rowCount": 12 }],
            "unresolved": [{ "productLine": "Pokemon", "setName": "Mystery", "rowCount": 2, "reason": "set-unresolved", "productDomain": "pokemon" }],
            "totals": { "rows": 14, "distinctPairs": 2, "resolvedPairs": 1, "unresolvedPairs": 1, "resolvedRows": 12, "unresolvedRows": 2 }
        }))
        .into_response(),
        (Method::GET, "/ssb_1") => Json(sync_batch("running")).into_response(),
        (Method::GET, "/ssb_done") => Json(json!({ "batchId": "ssb_done", "status": "completed", "fastNoOp": true, "circuitOpenProviders": [], "counts": {}, "units": [] })).into_response(),
        (Method::POST, "/ssb_1/cancel" | "/ssb_1/resume" | "/ssb_1/units/scp_sv1/retry") => Json(sync_batch("cancelled")).into_response(),
        (_, _) => refusal(StatusCode::NOT_FOUND, "not_found", "Scope Sync Batch not found."),
    }
}

impl Pilot {
    fn sync_calls(&self) -> Vec<Call> {
        self.calls.lock().unwrap().iter().filter(|c| c.path.starts_with("/api/catalog/scope-sync-batches")).cloned().collect()
    }
}

#[tokio::test]
async fn the_sync_batch_page_offers_its_forms_to_who_may_write_and_follows_a_running_batch() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/scopes/sync-batches", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(
        html.contains("<h1")
            && html.contains("Scope Sync Batches")
            && html.contains("<title>Scope Sync Batches | Catalog admin</title>"),
        "{html}"
    );
    assert!(html.contains("/sections/catalog.css"), "the catalog area's stylesheet: {html}");
    assert!(
        html.contains(r#"action="/catalog/scopes/sync-batches?do=held_sets""#)
            && html.contains(r#"enctype="multipart/form-data""#),
        "{html}"
    );
    assert!(html.contains(r#"name="selectionMode""#) && html.contains(r#"<option value="matching-scope" selected>"#), "{html}");
    assert!(html.contains(r#"name="tcgdexRequestLimit" value="1000""#), "admin-web's defaults: {html}");
    assert!(pilot.sync_calls().is_empty(), "nothing is read without a batch or quote");

    // A running batch: its progress, Cancel, the circuit notice, Retry on the failed unit, and
    // the page read again in two seconds.
    let (status, _, html) = pilot.send(get("/catalog/scopes/sync-batches?batchId=ssb_1", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("1 completed · 1 failed · 1 running · 0 queued"), "{html}");
    assert!(html.contains(r#"name="intent" value="cancel""#) && html.contains("Cancel batch"), "{html}");
    assert!(html.contains("It does not stop a candidate promotion"), "{html}");
    assert!(html.contains("New work is paused for: scrydex."), "{html}");
    assert!(
        html.contains(r#"name="scopeRecordId" value="scp_sv1""#) && !html.contains(r#"name="scopeRecordId" value="scp_paf""#),
        "{html}"
    );
    assert!(html.contains(r#"http-equiv="refresh""#) || html.contains("corten-read-again"), "read again while it runs: {html}");
    // Why the failed unit ended, and no stale reason on one that is running again.
    assert!(html.contains("Reason: provider-response-unqualified"), "{html}");
    assert!(!html.contains("earlier-attempt-reason"), "{html}");
    // A scope whose units were all imported before says so, and one skipped in part says how many.
    assert_eq!(html.matches("Skipped: already imported, so no provider was asked.").count(), 1, "{html}");
    assert!(html.contains("1 of 3 provider units were already imported and skipped."), "{html}");

    // A settled batch: Already settled, nothing to cancel, not read again.
    let (_, _, html) = pilot.send(get("/catalog/scopes/sync-batches?batchId=ssb_done", Some("staff"))).await;
    assert!(html.contains("Already settled") && !html.contains("Cancel batch"), "{html}");
    assert!(!html.contains(r#"http-equiv="refresh""#) && !html.contains("corten-read-again"), "{html}");

    // A viewer sees the batch without the forms or its commands.
    let (status, _, html) = pilot.send(get("/catalog/scopes/sync-batches?batchId=ssb_1", Some("catalog-viewer"))).await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        !html.contains("held-sets")
            && !html.contains("do=held_sets")
            && !html.contains("Cancel batch")
            && !html.contains("Retry unit"),
        "{html}"
    );
    assert!(html.contains("Reason: provider-response-unqualified"), "a viewer still sees why: {html}");
    let (status, _, _) = pilot.send(get("/catalog/scopes/sync-batches?batchId=gone", Some("staff"))).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _, _) = pilot.send(get("/catalog/scopes/sync-batches", Some("reader"))).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn preview_shows_the_plan_and_confirm_sends_it_back_and_follows_the_batch() {
    let pilot = Pilot::new().await;
    let form = "intent=preview&selectionMode=matching-scope&productDomain=pokemon&scopeKind=set&languageCode=en&scopeRecordIds=                &maxScopesPerTurn=1&defaultProviderConcurrency=1&scrydexConcurrency=1&tcgdexRequestLimit=1000                &scrydexRateRequestLimit=1000&scrydexRequestLimit=0&providerFailureThreshold=3&countCap=0";
    let (status, _, html) = pilot.send(post_as("staff", "/catalog/scopes/sync-batches", form, false)).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let sent = pilot.sync_calls().pop().unwrap();
    assert_eq!(sent.path, "/api/catalog/scope-sync-batches/preview");
    let body: Value = serde_json::from_str(&sent.body).unwrap();
    assert_eq!(
        body["selection"],
        json!({ "mode": "matching-scope", "query": { "productDomain": "pokemon", "scopeKind": "set", "languageCode": "en" } })
    );
    assert_eq!(body["budget"]["providerRequestLimits"], json!({ "tcgdex": 1000, "scrydex": 1000 }));
    assert!(html.contains("Batch is ready") && html.contains("2 ready scopes, 0 blocked scopes, 3 provider units."), "{html}");
    assert!(
        html.contains("plan_abc")
            && html.contains("tcgdex units / requests")
            && html.contains("2 / 40")
            && html.contains("1 / Unavailable"),
        "{html}"
    );
    assert!(html.contains("map_1@3") && html.contains("tcgdex/default@2"), "{html}");
    // A scope with no provider work is shown with the API's reason and does not hold Confirm back.
    assert!(html.contains("scp_dup") && html.contains("so it has no provider work and is excluded from the batch."), "{html}");
    assert!(html.contains("Units with no equivalent: scrydex:pokemon:single-card:source-observation-import"), "{html}");
    assert!(
        html.contains(r#"name="intent" value="confirm""#) && html.contains(r#"name="planFingerprint" value="plan_abc""#),
        "{html}"
    );

    // Confirm sends the preview's selection, budget and plan, and goes to the batch.
    let confirm = "intent=confirm&planFingerprint=plan_abc&selectionMode=matching-scope&productDomain=pokemon&scopeKind=set                   &languageCode=en&maxScopesPerTurn=1&defaultProviderConcurrency=1&scrydexConcurrency=1                   &tcgdexRequestLimit=1000&scrydexRateRequestLimit=1000&scrydexRequestLimit=0&providerFailureThreshold=3";
    let (status, headers, html) = pilot.send(post_as("staff", "/catalog/scopes/sync-batches", confirm, false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER, "{html}");
    assert_eq!(headers[header::LOCATION], "/catalog/scopes/sync-batches?batchId=ssb_1");
    let sent = pilot.sync_calls().pop().unwrap();
    let body: Value = serde_json::from_str(&sent.body).unwrap();
    assert_eq!(
        (sent.path.as_str(), body["planFingerprint"].as_str()),
        ("/api/catalog/scope-sync-batches/confirm", Some("plan_abc"))
    );
    assert!(body.get("importAgain").is_none(), "an ordinary batch skips what is already imported: {body}");

    // A blocked preview: its blockers, no Confirm. A stale confirm is the banner, the form kept.
    let blocked = form
        .replace("selectionMode=matching-scope", "selectionMode=ids")
        .replace("scopeRecordIds=", "scopeRecordIds=scp_paf,scp_x");
    let (_, _, html) = pilot.send(post_as("staff", "/catalog/scopes/sync-batches", &blocked, false)).await;
    assert!(
        html.contains("Batch needs attention") && html.contains("mapping-missing") && !html.contains(r#"value="confirm""#),
        "{html}"
    );
    assert!(!html.contains("scp_dup"), "no excluded scope when the API names none: {html}");
    let stale = confirm.replace("plan_abc", "stale");
    let (status, _, html) = pilot.send(post_as("staff", "/catalog/scopes/sync-batches", &stale, false)).await;
    assert_eq!(status, StatusCode::CONFLICT, "{html}");
    assert!(html.contains("Batch command blocked") && html.contains("The preview is stale."), "{html}");
    // An empty selection is the API's message; a failed preview is a 502 with the pilot's words.
    let empty = form.replace("selectionMode=matching-scope", "selectionMode=ids");
    let (status, _, html) = pilot.send(post_as("staff", "/catalog/scopes/sync-batches", &empty, false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(
        html.contains("Selection is empty.") && html.contains(r#"<option value="ids" selected>"#),
        "the form as it was sent: {html}"
    );
    let down =
        form.replace("selectionMode=matching-scope", "selectionMode=ids").replace("scopeRecordIds=", "scopeRecordIds=scp_down");
    let (status, _, html) = pilot.send(post_as("staff", "/catalog/scopes/sync-batches", &down, false)).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY, "{html}");
    assert!(html.contains("could not run the scope sync batch command"), "{html}");
}

#[tokio::test]
async fn a_preview_says_what_is_already_imported_and_importing_it_again_is_chosen() {
    let pilot = Pilot::new().await;
    let form = "intent=preview&selectionMode=ids&scopeRecordIds=scp_paf,scp_sv1";
    let (_, _, html) = pilot.send(post_as("staff", "/catalog/scopes/sync-batches", form, false)).await;
    assert!(html.contains("1 of 2 scopes are already imported and will be skipped. The estimates still count them."), "{html}");
    assert!(html.contains(r#"type="checkbox" name="importAgain" value="true""#), "{html}");
    assert!(!html.contains(r#"type="hidden" name="importAgain""#), "{html}");
    let body: Value = serde_json::from_str(&pilot.sync_calls().pop().unwrap().body).unwrap();
    assert!(body.get("importAgain").is_none(), "{body}");

    // Chosen, the preview says it, the box stays checked, and Confirm carries the choice.
    let again = format!("{form}&importAgain=true");
    let (_, _, html) = pilot.send(post_as("staff", "/catalog/scopes/sync-batches", &again, false)).await;
    let body: Value = serde_json::from_str(&pilot.sync_calls().pop().unwrap().body).unwrap();
    assert_eq!(body["importAgain"], json!(true));
    assert!(html.contains("1 of 2 scopes are already imported and will be imported again. The estimates count them."), "{html}");
    assert!(html.contains(r#"type="checkbox" name="importAgain" value="true" checked"#), "{html}");
    assert!(html.contains(r#"type="hidden" name="importAgain" value="true""#), "{html}");
    // The time of the preview goes along, so a second press of Confirm is not a second import.
    assert!(html.contains(r#"type="hidden" name="previewedAt" value="2026-10-31T12:00:00.000Z""#), "{html}");
    let confirm = again.replace("intent=preview", "intent=confirm&planFingerprint=plan_abc&previewedAt=2026-10-31T12:00:00.000Z");
    let (status, _, _) = pilot.send(post_as("staff", "/catalog/scopes/sync-batches", &confirm, false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let body: Value = serde_json::from_str(&pilot.sync_calls().pop().unwrap().body).unwrap();
    assert_eq!((&body["importAgain"], &body["planFingerprint"]), (&json!(true), &json!("plan_abc")));
    assert_eq!(body["previewedAt"], "2026-10-31T12:00:00.000Z");
}

#[tokio::test]
async fn batch_commands_go_to_the_batch_and_count_commands_carry_the_browsers_origin() {
    let pilot = Pilot::new().await;
    for (fields, api) in [
        ("intent=cancel&batchId=ssb_1", "/ssb_1/cancel"),
        ("intent=resume&batchId=ssb_1", "/ssb_1/resume"),
        ("intent=retry-unit&batchId=ssb_1&scopeRecordId=scp_sv1", "/ssb_1/units/scp_sv1/retry"),
    ] {
        let (status, headers, html) = pilot.send(post_as("staff", "/catalog/scopes/sync-batches", fields, false)).await;
        assert_eq!(status, StatusCode::SEE_OTHER, "{fields}: {html}");
        assert_eq!(headers[header::LOCATION], "/catalog/scopes/sync-batches?batchId=ssb_1");
        assert_eq!(pilot.sync_calls().pop().unwrap().path, format!("/api/catalog/scope-sync-batches{api}"));
    }
    let (status, _, html) = pilot.send(post_as("staff", "/catalog/scopes/sync-batches", "intent=cancel", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.contains("Batch id is required."), "{html}");

    // Quote: the browser's origin goes along, and the quote is drawn with Approve.
    let quote = "intent=count-quote&selectionMode=ids&scopeRecordIds=scp_paf&countCap=5";
    let mut req = post_as("staff", "/catalog/scopes/sync-batches", quote, false);
    req.headers_mut().insert(header::ORIGIN, "http://localhost:7790".parse().unwrap());
    req.headers_mut().insert("sec-fetch-site", "same-origin".parse().unwrap());
    let (status, _, html) = pilot.send(req).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let sent = pilot.sync_calls().pop().unwrap();
    assert_eq!(sent.headers[header::ORIGIN], "http://localhost:7790");
    assert_eq!(sent.headers["sec-fetch-site"], "same-origin");
    assert_eq!(
        serde_json::from_str::<Value>(&sent.body).unwrap(),
        json!({ "selection": { "mode": "ids", "scopeRecordIds": ["scp_paf"] }, "cap": 5 })
    );
    assert!(html.contains("Scrydex count quote") && html.contains("Approve count acquisition"), "{html}");
    assert!(html.contains(&format!(r#"href="/catalog/scopes/sync-batches?quoteId={QUOTE_ID}""#)), "the retained quote: {html}");
    // Without the origin the API refuses it, and the page says so.
    let (status, _, html) = pilot.send(post_as("staff", "/catalog/scopes/sync-batches", quote, false)).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{html}");
    assert!(html.contains("Batch command blocked"), "{html}");
    // Approve, the command that spends credits: the quote it names, with the same two headers.
    let acquire = format!("intent=count-acquire&quoteId={QUOTE_ID}&countFingerprint=fp_1");
    let mut req = post_as("staff", "/catalog/scopes/sync-batches", &acquire, false);
    req.headers_mut().insert(header::ORIGIN, "http://localhost:7790".parse().unwrap());
    req.headers_mut().insert("sec-fetch-site", "same-origin".parse().unwrap());
    let (status, _, html) = pilot.send(req).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let sent = pilot.sync_calls().pop().unwrap();
    assert_eq!(sent.path, "/api/catalog/scope-sync-batches/counts/acquire");
    assert_eq!(serde_json::from_str::<Value>(&sent.body).unwrap(), json!({ "quoteId": QUOTE_ID, "fingerprint": "fp_1" }));
    assert_eq!(sent.headers[header::ORIGIN], "http://localhost:7790");
    assert_eq!(sent.headers["sec-fetch-site"], "same-origin");
    // The retained quote's address reads it.
    let (status, _, html) = pilot.send(get(&format!("/catalog/scopes/sync-batches?quoteId={QUOTE_ID}"), Some("staff"))).await;
    assert_eq!(status, StatusCode::OK);
    assert!(html.contains("Planned credits") && html.contains(r#"name="countFingerprint""#), "{html}");
}

#[tokio::test]
async fn a_held_set_export_is_sent_on_and_its_scopes_can_be_previewed() {
    let pilot = Pilot::new().await;
    let csv = b"Product Line,Set Name
Pokemon,Paldean Fates
";
    let req =
        post_multipart("/catalog/scopes/sync-batches?do=held_sets", "staff", None, &[], &[("file", "live.csv", "text/csv", csv)]);
    let (status, _, html) = pilot.send(req).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let sent = pilot.sync_calls().pop().unwrap();
    assert_eq!(sent.path, "/api/catalog/scope-sync-batches/resolve-held-sets");
    assert!(sent.headers[header::CONTENT_TYPE].to_str().unwrap().starts_with("multipart/form-data"), "{:?}", sent.headers);
    assert!(
        sent.body.contains(r#"name="file"; filename="live.csv""#) && sent.body.contains("Pokemon,Paldean Fates"),
        "{}",
        sent.body
    );
    assert!(html.contains("1 resolved pairs and 1 unresolved pairs across 14 rows."), "{html}");
    assert!(html.contains("Pokemon / Paldean Fates") && html.contains("set-unresolved"), "{html}");
    assert!(html.contains(r#"href="/catalog/scope-coverage?product_domain=pokemon""#), "the inbox for its domain: {html}");
    assert!(html.contains(r#"name="scopeRecordIds" value="scp_paf""#) && html.contains("Preview resolved sets"), "{html}");
    // No file: the page says to choose one.
    let req = post_multipart("/catalog/scopes/sync-batches?do=held_sets", "staff", None, &[], &[]);
    let (status, _, html) = pilot.send(req).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.contains("Choose a held-set export CSV."), "{html}");
}

/// A multipart form post, as a browser sends the station's forms: `fields`, then `files` as
/// (input name, filename, type, bytes), from a browser in `zone` when one is given.
fn post_multipart(
    uri: &str,
    session: &str,
    zone: Option<&str>,
    fields: &[(&str, &str)],
    files: &[(&str, &str, &str, &[u8])],
) -> Request<Body> {
    const BOUNDARY: &str = "pilotTestBoundary7MA4YWxkTrZu0gW";
    let mut body = Vec::new();
    for (name, value) in fields {
        body.extend_from_slice(
            format!("--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n").as_bytes(),
        );
    }
    for (name, filename, kind, bytes) in files {
        body.extend_from_slice(
            format!("--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"{name}\"; filename=\"{filename}\"\r\nContent-Type: {kind}\r\n\r\n").as_bytes(),
        );
        body.extend_from_slice(bytes);
        body.extend_from_slice(b"\r\n");
    }
    body.extend_from_slice(format!("--{BOUNDARY}--\r\n").as_bytes());
    let cookie = match zone {
        Some(zone) => format!("chase_sets_session={session}; corten-zone={zone}"),
        None => format!("chase_sets_session={session}"),
    };
    Request::post(uri)
        .header(header::HOST, "localhost:7790")
        .header(header::ACCEPT, BROWSER_ACCEPT)
        .header(header::COOKIE, cookie)
        .header(header::CONTENT_TYPE, format!("multipart/form-data; boundary={BOUNDARY}"))
        .body(Body::from(body))
        .unwrap()
}

/// A complete intake's fields for `rsh_1` at `version`, received at `received_at`.
/// Whether the input `marker` names is a search field: the kit's input group, with the search glyph before it.
fn in_search_group(html: &str, marker: &str) -> bool {
    let Some(input) = html.find(marker) else { return false };
    html[..input].rfind(r#"<span class="input-group__input-group search-box__field">"#).is_some_and(|group| {
        html[group..input].contains(r#"<span class="input-group__adornment" aria-hidden="true"><svg"#)
            && !html[group..input].contains("</span></span>")
    })
}

fn intake_fields<'a>(version: &'a str, received_at: &'a str, custody: &'a str) -> Vec<(&'a str, &'a str)> {
    vec![
        ("intent", "complete"),
        ("returnShipmentId", "rsh_1"),
        ("facilityId", "fac_1"),
        ("expectedVersion", version),
        ("idempotencyKey", "rii_1"),
        ("stationId", "dock-2"),
        ("receivedAt", received_at),
        ("packageCondition", "intact"),
        ("sealCondition", "intact"),
        ("measuredWeightOunces", "6.5"),
        ("custodyIdentifier", custody),
        ("discrepancyType", "expected"),
        ("disposition", "completed"),
        ("expectedItemReference", ""),
        ("observedItemReference", ""),
        ("quantity", "2"),
        ("owner", "Facility operations"),
        ("nextAction", "Complete custody handoff"),
        ("notes", ""),
        ("zone", "UTC"),
    ]
}

const STATION: &str = "/commerce/return-intake";

#[tokio::test]
async fn the_return_intake_station_opens_a_facility_and_resolves_a_scan() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get(STATION, Some("intake-viewer"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("Choose the assigned facility") && html.contains(r#"name="facilityId""#), "{html}");
    assert!(!html.contains("Record unidentified package"), "no unidentified form before a facility: {html}");
    assert!(pilot.calls_to(RETURN_INTAKE).is_empty(), "nothing is read before a facility is open");
    assert!(marks_current(&html, "/commerce/return-intake"), "the nav serves it: {html}");

    let (status, _, html) = pilot.send(get("/commerce/return-intake?facilityId=fac_1", Some("intake-viewer"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    for text in [
        r#"<dd class="stats__value">4</dd>"#,
        r#"<dd class="stats__value">2h</dd>"#,
        r#"<dd class="stats__value">25%</dd>"#,
        r#"<dd class="stats__value">3</dd>"#,
        r#"<dd class="stats__value">3m</dd>"#,
        "rsh_1",
        "9400TRACK1",
        "CUST-UNK-1",
        "rsh_old",
    ] {
        assert!(html.contains(text), "{text}: {html}");
    }
    assert!(html.contains("Record unidentified package"), "an open facility offers the unidentified form: {html}");
    assert!(in_search_group(&html, r#"name="identifier""#), "the scan is the design system's SearchInput: {html}");
    assert_eq!(html.matches(r#"value="reconcile""#).count(), 1, "only the unreconciled package takes Reconcile: {html}");
    assert!(html.contains(r#"enctype="multipart/form-data""#), "{html}");

    let (status, _, html) =
        pilot.send(get("/commerce/return-intake?facilityId=fac_1&identifier=RS-1", Some("intake-viewer"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    for text in [
        "Sleeved Booster \u{d7} 2; Abra, Parallel Set - Reverse Foil \u{d7} 1; Abra \u{d7} 3",
        "6 oz \u{b7} 9 \u{d7} 6 \u{d7} 2 in",
        "Hold sealed product at the cage.",
        "Complete facility intake",
    ] {
        assert!(html.contains(text), "{text}: {html}");
    }
    assert!(html.contains(r#"name="expectedVersion" value="3""#), "{html}");
    assert!(!html.contains("Record unidentified package"), "{html}");

    let (_, _, html) =
        pilot.send(get("/commerce/return-intake?facilityId=fac_1&identifier=RS-DONE", Some("intake-viewer"))).await;
    assert!(html.contains("Existing intake result") && html.contains("Record correction") && html.contains("CUST-77"), "{html}");
    assert!(html.contains("Intake routed to quarantine"), "{html}");
    assert!(!html.contains("Complete facility intake"), "a received package takes a correction, not a second intake: {html}");

    let (status, _, html) =
        pilot.send(get("/commerce/return-intake?facilityId=fac_1&identifier=NOPE", Some("intake-viewer"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("Record unidentified package"), "a scan that resolves nothing offers the unidentified form: {html}");

    assert_eq!(pilot.send(get(STATION, Some("reader"))).await.0, StatusCode::FORBIDDEN);
    assert_eq!(pilot.send(get(STATION, Some("support-viewer"))).await.0, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn completing_an_intake_sends_each_photo_then_cites_it_at_the_operators_time() {
    let pilot = Pilot::new().await;
    let at = "/commerce/return-intake?facilityId=fac_1&identifier=RS-1";
    let photos: [(&str, &str, &str, &[u8]); 2] =
        [("evidence", "front.jpg", "image/jpeg", b"front"), ("evidence", "label.png", "image/png", b"label")];
    let fields = intake_fields("3", "2026-10-30T14:05", "CUST-1");
    let fields: Vec<_> = fields.into_iter().map(|(k, v)| if k == "zone" { (k, "America/Chicago") } else { (k, v) }).collect();
    let (_, _, html) = pilot.send(get(at, Some("intake-manager; corten-zone=America/Chicago"))).await;
    assert!(
        html.contains(r#"<input type="hidden" name="zone" value="America/Chicago">"#)
            && html.contains("<small>America/Chicago</small>"),
        "the custody form sends its zone back and names it: {html}"
    );
    let (status, headers, html) =
        pilot.send(post_multipart(at, "intake-manager", Some("America/Chicago"), &fields, &photos)).await;
    assert_eq!(status, StatusCode::SEE_OTHER, "{html}");
    let location = headers[header::LOCATION].to_str().unwrap();
    assert!(location.starts_with("/commerce/return-intake?facilityId=fac_1&result=completed&afterWrite="), "{location}");
    assert!(!location.contains("identifier="), "the station again, without the scan: {location}");

    let calls = pilot.calls_to(RETURN_INTAKE);
    let evidence: Vec<_> = calls.iter().filter(|c| c.path.ends_with("/evidence")).collect();
    assert_eq!(evidence.len(), 2, "{calls:?}");
    assert!(evidence.iter().all(|c| c.body.contains("name=\"facilityId\"\r\n\r\nfac_1")), "{evidence:?}");
    assert!(evidence[0].body.contains("front.jpg") && evidence[1].body.contains("label.png"), "in order: {evidence:?}");
    let complete = calls.iter().find(|c| c.path.ends_with("/rsh_1/complete")).expect("the intake");
    let sent: Value = serde_json::from_str(&complete.body).unwrap();
    assert_eq!(sent["receivedAt"], "2026-10-30T19:05:00Z", "read in the operator's zone (chase-sets/chase-sets#10857)");
    assert_eq!(sent["evidence"][1]["attachmentId"], "att_label.png");
    assert_eq!(sent["discrepancies"][0]["evidenceAttachmentIds"], json!(["att_front.jpg", "att_label.png"]));
    assert_eq!(sent["discrepancies"][0]["quantity"], 2);
    assert_eq!(sent["measuredWeightOunces"], 6.5);
    assert_eq!(sent["expectedVersion"], 3);
    assert_eq!(sent["idempotencyKey"], "rii_1");

    let (status, _, html) = pilot.send(get(location, Some("intake-manager"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("Intake completed and platform custody is recorded."), "{html}");
}

#[tokio::test]
async fn a_refused_intake_redraws_the_station_and_sends_nothing_it_should_not() {
    let pilot = Pilot::new().await;
    let at = "/commerce/return-intake?facilityId=fac_1&identifier=RS-1";
    let photo: [(&str, &str, &str, &[u8]); 1] = [("evidence", "front.jpg", "image/jpeg", b"front")];

    let (status, _, html) =
        pilot.send(post_multipart(at, "intake-manager", None, &intake_fields("2", "2026-10-30T14:05", "CUST-1"), &photo)).await;
    assert_eq!(status, StatusCode::CONFLICT, "{html}");
    assert!(html.contains("This intake form is stale") && html.contains(r#"role="alert""#), "{html}");
    assert!(html.contains("Complete facility intake"), "the scanned package is drawn again: {html}");

    let (status, _, html) = pilot
        .send(post_multipart(at, "intake-manager", None, &intake_fields("3", "2026-10-30T14:05", "CUST-REFUSED"), &photo))
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(html.contains("Custody identifier is already in use."), "the API's words: {html}");

    let before = pilot.calls_to(RETURN_INTAKE).iter().filter(|c| c.path.ends_with("/evidence")).count();
    let (status, _, html) =
        pilot.send(post_multipart(at, "intake-manager", None, &intake_fields("3", "yesterday", "CUST-1"), &photo)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(html.contains("Enter the date and time the package was received."), "{html}");
    let after = pilot.calls_to(RETURN_INTAKE).iter().filter(|c| c.path.ends_with("/evidence")).count();
    assert_eq!(before, after, "no photo is sent for a time that cannot be read");
    let unzoned: Vec<_> = intake_fields("3", "2026-10-30T14:05", "CUST-1").into_iter().filter(|(k, _)| *k != "zone").collect();
    let (status, _, html) = pilot.send(post_multipart(at, "intake-manager", None, &unzoned, &photo)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(html.contains("did not say which time zone"), "a time without the form's zone: {html}");
    let after = pilot.calls_to(RETURN_INTAKE).iter().filter(|c| c.path.ends_with("/evidence")).count();
    assert_eq!(before, after, "no photo is sent without the zone");

    let many: Vec<(&str, &str, &str, &[u8])> = (0..11).map(|_| ("evidence", "p.jpg", "image/jpeg", b"p" as &[u8])).collect();
    let (status, _, html) =
        pilot.send(post_multipart(at, "intake-manager", None, &intake_fields("3", "2026-10-30T14:05", "CUST-1"), &many)).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE, "{html}");
    assert!(html.contains("Send up to 10 photos of 10 MB each."), "{html}");

    let (status, _, _) =
        pilot.send(post_multipart(at, "intake-viewer", None, &intake_fields("3", "2026-10-30T14:05", "CUST-1"), &photo)).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "writing needs return-intake.manage");
    assert!(
        pilot
            .calls_to(RETURN_INTAKE)
            .iter()
            .all(|c| !c.path.ends_with("/complete") || !c.body.contains("dock-2") || c.body.contains("CUST-"))
    );
}

/// The form of `html` that posts `intent`.
fn intake_form<'a>(html: &'a str, intent: &str) -> &'a str {
    let at = html.find(&format!(r#"name="intent" value="{intent}""#)).unwrap_or_else(|| panic!("no {intent} form: {html}"));
    let form = &html[html[..at].rfind("<form").unwrap()..];
    &form[..form.find("</form>").unwrap()]
}

#[tokio::test]
async fn a_refused_station_form_keeps_what_was_typed_and_asks_for_the_photos_again() {
    let pilot = Pilot::new().await;
    let photo: [(&str, &str, &str, &[u8]); 1] = [("evidence", "front.jpg", "image/jpeg", b"front")];
    let again = "Add the photos again. They were not kept.";
    let custody = [
        r#"name="stationId" value="dock-9""#,
        r#"name="zone" value="America/Chicago""#,
        r#"name="receivedAt" value="2026-10-28T09:05""#,
        "<small>America/Chicago</small>",
        r#"<option value="opened" selected>"#,
        r#"<option value="broken" selected>"#,
        r#"name="measuredWeightOunces" value="7.5""#,
        r#"name="custodyIdentifier" value="CUST-REFUSED""#,
        r#"name="owner" value="Night shift""#,
        r#"name="nextAction" value="Inspect the corner""#,
        "Corner &lt;crushed</textarea>",
    ];
    let typed = |intent, extra: &[(&'static str, &'static str)]| {
        let mut fields = vec![
            ("intent", intent),
            ("facilityId", "fac_1"),
            ("idempotencyKey", "rii_1"),
            ("stationId", "dock-9"),
            ("receivedAt", "2026-10-28T09:05"),
            ("zone", "America/Chicago"),
            ("packageCondition", "opened"),
            ("sealCondition", "broken"),
            ("measuredWeightOunces", "7.5"),
            ("custodyIdentifier", "CUST-REFUSED"),
            ("owner", "Night shift"),
            ("nextAction", "Inspect the corner"),
            ("notes", "Corner <crushed"),
        ];
        fields.extend_from_slice(extra);
        fields
    };

    let scanned = "/commerce/return-intake?facilityId=fac_1&identifier=RS-1";
    let complete = typed(
        "complete",
        &[
            ("returnShipmentId", "rsh_1"),
            ("expectedVersion", "3"),
            ("discrepancyType", "damaged"),
            ("disposition", "quarantine"),
            ("expectedItemReference", "line-1"),
            ("observedItemReference", "line-2"),
            ("quantity", "4"),
        ],
    );
    // The browser is in another zone by now: the time is drawn again in the zone it was typed in.
    let (status, _, html) = pilot.send(post_multipart(scanned, "intake-manager", Some("UTC"), &complete, &photo)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(html.contains("Custody identifier is already in use."), "{html}");
    let form = intake_form(&html, "complete");
    for text in custody.iter().chain(&[
        r#"<option value="damaged" selected>"#,
        r#"<option value="quarantine" selected>"#,
        r#"name="expectedItemReference" value="line-1""#,
        r#"name="observedItemReference" value="line-2""#,
        r#"name="expectedVersion" value="3""#,
        r#"value="4""#,
        again,
    ]) {
        assert!(form.contains(text), "{text}: {form}");
    }

    // Too many photos stop the form before anything is sent; it is kept the same.
    let many: Vec<(&str, &str, &str, &[u8])> = (0..11).map(|_| ("evidence", "p.jpg", "image/jpeg", b"p" as &[u8])).collect();
    let (status, _, html) = pilot.send(post_multipart(scanned, "intake-manager", None, &complete, &many)).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE, "{html}");
    let form = intake_form(&html, "complete");
    assert!(form.contains(r#"name="stationId" value="dock-9""#) && form.contains(again), "{form}");

    let station = "/commerce/return-intake?facilityId=fac_1";
    let unidentified = typed("unidentified", &[]);
    let (status, _, html) = pilot.send(post_multipart(station, "intake-manager", None, &unidentified, &photo)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    let form = intake_form(&html, "unidentified");
    for text in custody.iter().chain(&[again]) {
        assert!(form.contains(text), "{text}: {form}");
    }
    assert!(!intake_form(&html, "reconcile").contains("dock-9"), "{html}");

    let done = "/commerce/return-intake?facilityId=fac_1&identifier=RS-DONE";
    let correct = [
        ("intent", "correct"),
        ("facilityId", "fac_1"),
        ("returnShipmentId", "rsh_done"),
        ("expectedVersion", "5"),
        ("reason", "Label reprinted"),
        ("owner", "Night shift"),
        ("nextAction", "Reprint"),
        ("custodyIdentifier", "CUST-REFUSED"),
    ];
    let (status, _, html) = pilot.send(post_multipart(done, "intake-manager", None, &correct, &[])).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    let form = intake_form(&html, "correct");
    for text in [
        "Label reprinted</textarea>",
        r#"name="owner" value="Night shift""#,
        r#"name="nextAction" value="Reprint""#,
        r#"name="custodyIdentifier" value="CUST-REFUSED""#,
    ] {
        assert!(form.contains(text), "{text}: {form}");
    }

    let reconcile = [
        ("intent", "reconcile"),
        ("facilityId", "fac_1"),
        ("unidentifiedPackageId", "uip_1"),
        ("returnShipmentId", "rsh_elsewhere"),
        ("reason", "Label found"),
    ];
    let (status, _, html) = pilot.send(post_multipart(station, "intake-manager", None, &reconcile, &[])).await;
    assert_eq!(status, StatusCode::CONFLICT, "{html}");
    assert!(html.contains("Return shipment is not expected at this facility."), "the API's reason: {html}");
    assert!(!html.contains("This intake form is stale"), "nothing changed at another station: {html}");
    let form = intake_form(&html, "reconcile");
    assert!(form.contains(r#"name="returnShipmentId" value="rsh_elsewhere""#), "{form}");
    assert!(form.contains(r#"name="reason" value="Label found""#), "{form}");
    let form = intake_form(&html, "unidentified");
    assert!(form.contains(r#"name="owner" value="Fulfillment""#) && !form.contains(again), "a form not sent is new: {form}");

    let moved = reconcile.map(|(name, value)| (name, if value == "rsh_elsewhere" { "rsh_moved" } else { value }));
    let (status, _, html) = pilot.send(post_multipart(station, "intake-manager", None, &moved, &[])).await;
    assert_eq!(status, StatusCode::CONFLICT, "{html}");
    assert!(html.contains("This intake form is stale") && !html.contains("Expected stream version"), "{html}");
}

/// The key a station form sends with it.
fn form_key(form: &str) -> &str {
    let value = form.split(r#"name="idempotencyKey" value=""#).nth(1).unwrap_or_else(|| panic!("no key: {form}"));
    value.split('"').next().unwrap()
}

#[tokio::test]
async fn an_unidentified_package_sent_again_after_a_lost_answer_is_the_same_package() {
    let pilot = Pilot::new().await;
    let at = "/commerce/return-intake?facilityId=fac_1";
    let photo: [(&str, &str, &str, &[u8]); 1] = [("evidence", "box.jpg", "image/jpeg", b"box")];
    let package = |key: &str| {
        let mut fields = intake_fields("", "2026-10-30T14:05", "CUST-LOST");
        fields.retain(|(name, _)| !matches!(*name, "intent" | "idempotencyKey"));
        fields.extend([("intent", "unidentified"), ("idempotencyKey", key)]);
        post_multipart(at, "intake-manager", None, &fields, &photo)
    };
    let sent = || -> Vec<Value> {
        let calls = pilot.calls_to(RETURN_INTAKE).into_iter().filter(|c| c.path.ends_with("/unidentified"));
        calls.map(|c| serde_json::from_str::<Value>(&c.body).unwrap()["unidentifiedPackageId"].clone()).collect()
    };
    let (_, _, html) = pilot.send(get(at, Some("intake-manager"))).await;
    let key = form_key(intake_form(&html, "unidentified")).to_owned();

    // The page drawn after the lost answer sends the same package again.
    let (status, _, html) = pilot.send(package(&key)).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY, "{html}");
    let redrawn = form_key(intake_form(&html, "unidentified")).to_owned();
    assert_eq!(redrawn, key, "the refused form keeps its key");
    pilot.send(package(&redrawn)).await;
    let id = format!("urp_{}", key.strip_prefix("rii_").unwrap());
    assert_eq!(sent(), [json!(id), json!(id)]);

    // A new page is a new package, and a key the station did not make names none.
    let (_, _, html) = pilot.send(get(at, Some("intake-manager"))).await;
    assert_ne!(form_key(intake_form(&html, "unidentified")), key);
    let (_, _, html) = pilot.send(package("rii_/../x")).await;
    assert_eq!(sent()[2], Value::Null);
    assert_ne!(form_key(intake_form(&html, "unidentified")), "rii_/../x");
}

#[tokio::test]
async fn a_package_already_recorded_is_sent_again_without_storing_its_photos_again() {
    let photo: [(&str, &str, &str, &[u8]); 1] = [("evidence", "box.jpg", "image/jpeg", b"box")];
    let recorded = format!("rii_{RECORDED_PACKAGE}");
    // The package the facility lists, a new one, and one at a facility whose list cannot be read.
    for (facility, key, photos) in
        [("fac_2", recorded.as_str(), 0), ("fac_2", "rii_01JZ6DKP7S7Z4AZ5N5E6K7M8NA", 1), ("fac_3", recorded.as_str(), 1)]
    {
        let pilot = Pilot::new().await;
        let at = format!("/commerce/return-intake?facilityId={facility}");
        let mut fields = intake_fields("", "2026-10-30T14:05", "CUST-UNK-9");
        fields.retain(|(name, _)| !matches!(*name, "intent" | "idempotencyKey" | "facilityId"));
        fields.extend([("intent", "unidentified"), ("idempotencyKey", key), ("facilityId", facility)]);
        let (status, headers, html) = pilot.send(post_multipart(&at, "intake-manager", None, &fields, &photo)).await;
        assert_eq!(status, StatusCode::SEE_OTHER, "{facility} {key}: {html}");
        assert!(headers[header::LOCATION].to_str().unwrap().contains("result=unidentified"));
        let calls = pilot.calls_to(RETURN_INTAKE);
        let stored = calls.iter().filter(|c| c.path.ends_with("/evidence")).count();
        assert_eq!(stored, photos, "{facility} {key}");
        // Fulfillment still hears of it, and says whether it is the same package.
        let sent = calls.iter().find(|c| c.path.ends_with("/unidentified")).unwrap();
        let sent: Value = serde_json::from_str(&sent.body).unwrap();
        assert_eq!(sent["unidentifiedPackageId"], json!(key.replace("rii_", "urp_")));
        assert_eq!(sent["evidence"].as_array().unwrap().len(), photos, "{facility} {key}");
    }
}

#[tokio::test]
async fn an_intake_this_form_already_completed_does_not_store_its_photos_again() {
    let photo: [(&str, &str, &str, &[u8]); 1] = [("evidence", "box.jpg", "image/jpeg", b"box")];
    // The form that was saved, and another form for the same package.
    for (key, photos) in [("rii_sent", 0), ("rii_other", 1)] {
        let pilot = Pilot::new().await;
        let mut fields = intake_fields("3", "2026-10-30T14:05", "CUST-1");
        fields.retain(|(name, _)| !matches!(*name, "returnShipmentId" | "idempotencyKey"));
        fields.extend([("returnShipmentId", "rsh_sent"), ("idempotencyKey", key)]);
        let at = "/commerce/return-intake?facilityId=fac_1&identifier=RS-1";
        let (status, headers, html) = pilot.send(post_multipart(at, "intake-manager", None, &fields, &photo)).await;
        let sent = |end: &str| pilot.calls_to(RETURN_INTAKE).iter().filter(|c| c.path.ends_with(end)).count();
        assert_eq!((sent("/evidence"), sent("/rsh_sent/complete")), (photos, photos), "{key}: {html}");
        if photos == 0 {
            assert_eq!(status, StatusCode::SEE_OTHER, "{html}");
            assert!(headers[header::LOCATION].to_str().unwrap().contains("result=duplicate"));
        }
    }
}

/// The tag that starts the page's focus, and there is only one.
fn focused(html: &str) -> &str {
    assert_eq!(html.matches(" autofocus").count(), 1, "{html}");
    let at = html.find(" autofocus").unwrap();
    &html[html[..at].rfind('<').unwrap()..at]
}

#[tokio::test]
async fn a_refused_station_form_starts_the_page_at_its_refusal() {
    let pilot = Pilot::new().await;
    let photo: [(&str, &str, &str, &[u8]); 1] = [("evidence", "front.jpg", "image/jpeg", b"front")];
    let scanned = "/commerce/return-intake?facilityId=fac_1&identifier=RS-1";
    let (_, _, html) = pilot.send(get(STATION, Some("intake-manager"))).await;
    assert!(focused(&html).contains(r#"name="facilityId""#), "{html}");
    let (_, _, html) = pilot.send(get(scanned, Some("intake-manager"))).await;
    assert!(focused(&html).contains(r#"name="identifier""#), "ready for the next scan: {html}");

    let fields = intake_fields("3", "2026-10-30T14:05", "CUST-REFUSED");
    for at in [scanned, STATION] {
        let (status, _, html) = pilot.send(post_multipart(at, "intake-manager", None, &fields, &photo)).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
        assert!(focused(&html).contains(r#"role="alert" tabindex="-1""#), "{html}");
    }
}

#[tokio::test]
async fn a_station_form_past_its_whole_limit_says_that_nothing_was_kept() {
    let pilot = Pilot::new().await;
    let at = "/commerce/return-intake?facilityId=fac_1&identifier=RS-1";
    let photo: [(&str, &str, &str, &[u8]); 1] = [("evidence", "front.jpg", "image/jpeg", b"front")];
    let fields = intake_fields("3", "2026-10-30T14:05", "CUST-1");
    let (head, body) = post_multipart(at, "intake-manager", None, &fields, &photo).into_parts();
    let sent = body.collect().await.unwrap().to_bytes();
    // Without its last boundary the photo goes on, past where the form is read no further.
    let start = sent.slice(..sent.len() - 8);
    let more = std::iter::repeat_n(bytes::Bytes::from(vec![b'p'; 1 << 20]), 170);
    let pieces = std::iter::once(start).chain(more).map(Ok::<_, std::convert::Infallible>);
    let body = Body::from_stream(futures_util::stream::iter(pieces));

    let (status, _, html) = pilot.send(Request::from_parts(head, body)).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE, "{html}");
    let words = "The form was too large, so nothing you entered was kept. Fill it in again with up to 10 photos of 10 MB each.";
    assert!(html.contains(words) && !html.contains("The photos are too large together."), "{html}");
    assert!(focused(&html).contains(r#"role="alert""#), "{html}");
    assert!(intake_form(&html, "complete").contains(r#"name="stationId" value="""#), "{html}");
    assert!(!html.contains("Add the photos again."), "the whole form is to be filled in, not only its photos: {html}");
    assert!(pilot.calls_to(RETURN_INTAKE).iter().all(|c| c.method == Method::GET), "nothing is sent");
}

#[tokio::test]
async fn the_station_records_unidentified_packages_reconciles_them_and_corrects_an_intake() {
    let pilot = Pilot::new().await;
    let at = "/commerce/return-intake?facilityId=fac_1";
    let photo: [(&str, &str, &str, &[u8]); 1] = [("evidence", "box.jpg", "image/jpeg", b"box")];
    let unidentified = [
        ("intent", "unidentified"),
        ("facilityId", "fac_1"),
        ("idempotencyKey", "rii_2"),
        ("stationId", "dock-2"),
        ("receivedAt", "2026-10-30T14:05"),
        ("packageCondition", "damaged"),
        ("sealCondition", "broken"),
        ("measuredWeightOunces", ""),
        ("custodyIdentifier", "CUST-UNK-3"),
        ("owner", "Facility operations"),
        ("nextAction", "Hold for review"),
        ("notes", "No label"),
        ("zone", "UTC"),
    ];
    let (status, headers, html) = pilot.send(post_multipart(at, "intake-manager", None, &unidentified, &photo)).await;
    assert_eq!(status, StatusCode::SEE_OTHER, "{html}");
    assert!(headers[header::LOCATION].to_str().unwrap().contains("result=unidentified"));
    let calls = pilot.calls_to(RETURN_INTAKE);
    let sent: Value = serde_json::from_str(&calls.iter().find(|c| c.path.ends_with("/unidentified")).unwrap().body).unwrap();
    assert_eq!(sent["receivedAt"], "2026-10-30T14:05:00Z", "UTC when the browser has not said its zone");
    assert_eq!(sent["measuredWeightOunces"], Value::Null);
    assert_eq!(sent["evidence"][0]["attachmentId"], "att_box.jpg");

    let reconcile = [
        ("intent", "reconcile"),
        ("facilityId", "fac_1"),
        ("unidentifiedPackageId", "uip_1"),
        ("returnShipmentId", "rsh_1"),
        ("reason", "Label found"),
    ];
    let (status, headers, html) = pilot.send(post_multipart(at, "intake-manager", None, &reconcile, &[])).await;
    assert_eq!(status, StatusCode::SEE_OTHER, "{html}");
    assert!(headers[header::LOCATION].to_str().unwrap().contains("result=reconciled"));
    let calls = pilot.calls_to(RETURN_INTAKE);
    let sent: Value = serde_json::from_str(&calls.iter().find(|c| c.path.ends_with("/uip_1/reconcile")).unwrap().body).unwrap();
    assert_eq!(sent, json!({ "returnShipmentId": "rsh_1", "reason": "Label found" }));

    let correct = [
        ("intent", "correct"),
        ("facilityId", "fac_1"),
        ("returnShipmentId", "rsh_done"),
        ("expectedVersion", "5"),
        ("reason", "Wrong custody label"),
        ("owner", ""),
        ("nextAction", ""),
        ("custodyIdentifier", "CUST-78"),
    ];
    let (status, headers, html) = pilot.send(post_multipart(at, "intake-manager", None, &correct, &[])).await;
    assert_eq!(status, StatusCode::SEE_OTHER, "{html}");
    assert!(headers[header::LOCATION].to_str().unwrap().contains("result=corrected"));
    let calls = pilot.calls_to(RETURN_INTAKE);
    let sent: Value =
        serde_json::from_str(&calls.iter().find(|c| c.path.ends_with("/rsh_done/corrections")).unwrap().body).unwrap();
    assert_eq!(sent["expectedVersion"], 5);
    assert_eq!(sent["owner"], Value::Null);
    assert_eq!(sent["custodyIdentifier"], "CUST-78");

    let (status, _, html) =
        pilot.send(post_multipart(at, "intake-manager", None, &[("intent", "other"), ("facilityId", "fac_1")], &[])).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(html.contains("Choose an intake action and try again."), "{html}");
}

const RECOVERED: &str = "/api/inventory/recovered-items";

/// Inventory's recovered items: one quarantined item with two evidence references and one sellable,
/// and the figures. An action on `rci_1` records it sellable; `rci_bad` is refused with the API's
/// words, `rci_down` fails, and any other item is not found.
fn recovered_items(method: &Method, rest: &str, body: &str) -> Response {
    match (method.clone(), rest) {
        (Method::GET, "") => Json(json!({
            "items": [
                { "recovered_item_id": "rci_1", "status": "quarantined", "custody_identifier": "CUST-1", "catalog_item_id": null,
                  "condition_grade": null, "disposition": null, "received_at": "2026-10-29T15:00:00.000Z",
                  "evidence_references": ["ev_1", "ev_2"], "return_shipment_id": "rsh_1" },
                { "recovered_item_id": "rci_2", "status": "sellable", "custody_identifier": "CUST-2", "catalog_item_id": "cat_9",
                  "condition_grade": "near-mint", "disposition": "resell", "received_at": "2026-10-28T15:00:00.000Z",
                  "evidence_references": [] },
            ],
            "total": 2, "count": 2,
        }))
        .into_response(),
        (Method::GET, "/metrics") => Json(json!({
            "total_count": 2, "unidentified_count": 1, "quarantined_count": 1, "sellable_count": 1, "terminal_count": 0,
            "recovered_count": 1, "recovery_rate": 0.5, "average_age_hours": 30.4,
            "gross_value": "125.5", "disposition_cost": "4.25", "net_recovered_value": "121.25",
        }))
        .into_response(),
        (Method::POST, "/rci_1/actions") => {
            let receipt = percent_encoding::utf8_percent_encode(RECEIPT, percent_encoding::NON_ALPHANUMERIC).to_string();
            let status = if body.contains(r#""intent":"decide-disposition""#) { "sellable" } else { "quarantined" };
            let headers = [("chase-sets-commit-position", "42".to_owned()), ("chase-sets-commit-receipt", receipt)];
            (headers, Json(json!({ "recoveredItemId": "rci_1", "version": 4, "status": status }))).into_response()
        }
        (Method::POST, "/rci_bad/actions") => {
            refusal(StatusCode::BAD_REQUEST, "validation_failed", "Unsupported recovered value type.")
        }
        (Method::POST, "/rci_down/actions") => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
        _ => refusal(StatusCode::NOT_FOUND, "not_found", "Recovered item not found."),
    }
}

/// An action's form body: `fields` over admin-web's empty fields.
fn recovered_body(fields: &[(&str, &str)]) -> String {
    let names = [
        "recoveredItemId",
        "intent",
        "policyVersion",
        "evidenceReferences",
        "catalogItemId",
        "productId",
        "conditionGrade",
        "outcome",
        "reviewReference",
        "legalOwner",
        "authorityKind",
        "allowedDispositions",
        "disposition",
        "targetAccountId",
        "storageLocationId",
        "reasonCode",
        "recoveryType",
        "recoveryId",
        "grossAmount",
        "costAmount",
        "currencyCode",
        "correctedReturnShipmentId",
        "canonicalRecoveredItemId",
    ];
    names
        .iter()
        .map(|name| {
            let value = fields.iter().find(|(n, _)| n == name).map_or("", |(_, v)| v);
            format!("{name}={}", percent_encoding::utf8_percent_encode(value, percent_encoding::NON_ALPHANUMERIC))
        })
        .collect::<Vec<_>>()
        .join("&")
}

const RECOVERED_PAGE: &str = "/commerce/recovered-items";

#[tokio::test]
async fn recovered_returns_shows_the_figures_the_queue_and_the_action_form() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get(RECOVERED_PAGE, Some("recovery-viewer"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    for text in [
        "Recovered returns",
        "Recovery health",
        "50%",
        ">30<",
        "Gross recovery $125.50; disposition cost $4.25; net recovery $121.25.",
        "CUST-1",
        "cat_9",
        "near-mint",
        "2 references",
        "0 references",
        "Oct 29, 2026, 3:00 PM UTC",
        "Record a custody or disposition action",
        r#"value="USD""#,
        r#"<option value="merge""#,
    ] {
        assert!(html.contains(text), "{text}: {html}");
    }
    assert!(
        html.contains(&labelled_cell("Condition grade", "near-mint"))
            && html.contains(r#"<th scope="row"><span class="table__label" aria-hidden="true">Signal</span>Unidentified</th>"#),
        "the figures and the queue stack on a phone, each cell named by its column: {html}"
    );
    assert!(marks_current(&html, "/commerce/recovered-items"), "the nav serves it: {html}");
    assert_eq!(pilot.calls_to(RECOVERED).len(), 2, "the list and the figures");
    assert_eq!(pilot.send(get(RECOVERED_PAGE, Some("intake-viewer"))).await.0, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn a_recovered_item_action_posts_admin_webs_body_and_reports_the_new_status() {
    let pilot = Pilot::new().await;
    let fields = [
        ("recoveredItemId", "rci_1"),
        ("intent", "decide-disposition"),
        ("policyVersion", "recovery-v1"),
        ("evidenceReferences", "ev_1, ev_2"),
        ("disposition", "resell"),
        ("reasonCode", "inspected"),
        ("currencyCode", "USD"),
    ];
    let (status, headers, html) = pilot.send(post_as("recovery-manager", RECOVERED_PAGE, &recovered_body(&fields), false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER, "{html}");
    let location = headers[header::LOCATION].to_str().unwrap().to_owned();
    assert!(location.starts_with("/commerce/recovered-items?item=rci_1&status=sellable&afterWrite="), "{location}");
    let call = pilot.calls_to(RECOVERED).into_iter().find(|c| c.method == Method::POST).expect("the action");
    assert_eq!(call.path, "/api/inventory/recovered-items/rci_1/actions");
    let sent: Value = serde_json::from_str(&call.body).unwrap();
    assert_eq!(sent["intent"], "decide-disposition");
    assert_eq!(sent["evidenceReferences"], json!(["ev_1", "ev_2"]));
    assert_eq!(sent["reason"], "inspected");
    assert_eq!(sent["targetAccountId"], "");

    let (status, _, html) = pilot.send(get(&location, Some("recovery-manager"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("Recovered item rci_1 is now sellable."), "{html}");
    let (status, _, html) = pilot.send(get(&location, Some("recovery-lag"))).await;
    assert_eq!(status, StatusCode::OK, "the page is read again without the receipt: {html}");
    assert!(html.contains("Recovered item rci_1 is now sellable."), "{html}");
}

#[tokio::test]
async fn a_refused_recovered_item_action_keeps_the_form_and_says_why() {
    let pilot = Pilot::new().await;
    let refused = |id: &'static str| {
        recovered_body(&[("recoveredItemId", id), ("intent", "record-value"), ("recoveryType", "odd"), ("grossAmount", "9.99")])
    };
    let (status, _, html) = pilot.send(post_as("recovery-manager", RECOVERED_PAGE, &refused("rci_bad"), false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(html.contains("Unsupported recovered value type.") && html.contains(r#"role="alert""#), "{html}");
    assert!(html.contains(r#"value="rci_bad""#) && html.contains(r#"value="9.99""#), "the form keeps what was sent: {html}");
    assert!(html.contains(r#"<option value="record-value" selected"#), "{html}");

    let (status, _, html) = pilot.send(post_as("recovery-manager", RECOVERED_PAGE, &refused("rci_none"), false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(html.contains("Recovered item not found."), "{html}");

    let (status, _, html) = pilot.send(post_as("recovery-manager", RECOVERED_PAGE, &refused("rci_down"), false)).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY, "{html}");
    assert!(html.contains("The recovered item action could not be recorded."), "{html}");

    let before = pilot.calls_to(RECOVERED).iter().filter(|c| c.method == Method::POST).count();
    let (status, _, html) = pilot
        .send(post_as(
            "recovery-manager",
            RECOVERED_PAGE,
            &recovered_body(&[("recoveredItemId", "rci_1"), ("intent", "teleport")]),
            false,
        ))
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(html.contains("Choose a recovered item action."), "{html}");
    let (status, _, _) = pilot
        .send(post_as(
            "recovery-manager",
            RECOVERED_PAGE,
            &recovered_body(&[("recoveredItemId", " "), ("intent", "inspect")]),
            false,
        ))
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    let (status, _, _) = pilot
        .send(post_as(
            "recovery-viewer",
            RECOVERED_PAGE,
            &recovered_body(&[("recoveredItemId", "rci_1"), ("intent", "inspect")]),
            false,
        ))
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "writing needs recovered-inventory.manage");
    let after = pilot.calls_to(RECOVERED).iter().filter(|c| c.method == Method::POST).count();
    assert_eq!(before, after, "an unknown action, a missing item and a viewer reach no API");
}

const TERMS_API: &str = "/api/commercial-terms";

fn published_fee_schedule() -> Response {
    Json(json!({
        "value": {
            "label": "Standard seller terms", "marketplaceSalesFeePercentageBps": 500, "marketplaceSalesFeeFixedAmount": "0.00",
            "marketplaceSalesFeeCapAmount": "25.00", "shippingAllowancePercentageBps": 500,
        },
        "source": "policy", "documentId": "pol_1", "effectiveFrom": "2026-07-03T00:00:00.000Z", "resolvedAt": "2026-10-30T12:00:00.000Z",
    }))
    .into_response()
}

fn terms_schedule(id: &str, kind: &str, label: &str, bps: i64, from: &str, until: Option<&str>, status: &str) -> Value {
    json!({
        "schedule_id": id, "label": label, "account_type": kind, "marketplace_sales_fee_percentage_bps": bps,
        "marketplace_sales_fee_fixed_amount": "0.30", "shipping_allowance_percentage_bps": 400, "status": status,
        "effective_from": from, "effective_until": until, "created_at": from, "updated_at": from,
    })
}

/// Commercial Terms: a business schedule in effect, one scheduled for 2099, and an override for
/// `acc_1` that expires in 2099 and states no Shipping Allowance (null: it follows the schedule).
/// Every override's starting terms state none either, as the API answers them. The home read answers them as the
/// API works them out (the active terms in order with their phase, the comparison for `cts_next`,
/// the starting terms); the list reads are not served, since the page does not use them. Writes
/// answer the new ID; a label of "Refused" is refused, "Down" fails, and the viewer's writes are
/// forbidden (by cookie, upstream).
fn commercial_terms(method: &Method, rest: &str, query: &str, body: &str) -> Response {
    let in_effect = terms_schedule("cts_now", "business", "Business 2026", 650, "2026-01-01T00:00:00.000Z", None, "active");
    let scheduled = terms_schedule("cts_next", "business", "Business 2099", 600, "2099-01-01T00:00:00.000Z", None, "active");
    let agreement = json!({
        "agreement_id": "cag_1", "account_id": "acc_1", "account_name": "Card Vault", "account_display_name": "Vault",
        "account_type": "business", "label": "Vault override", "marketplace_sales_fee_percentage_bps": 425,
        "marketplace_sales_fee_fixed_amount": "0.05", "shipping_allowance_percentage_bps": null, "status": "active",
        "effective_from": "2026-03-01T00:00:00.000Z", "effective_until": "2099-06-01T00:00:00.000Z",
        "created_at": "2026-03-01T00:00:00.000Z", "updated_at": "2026-03-01T00:00:00.000Z",
        "history": [{ "history_id": "h1", "event_id": "e1", "event_type": "agreement.created", "actor_user_id": "usr_ops",
            "status": "active", "payload": {}, "effective_from": "2026-03-01T00:00:00.000Z", "effective_until": null,
            "recorded_at": "2026-03-01T09:00:00.000Z" }],
    });
    let written = |status: StatusCode, id: &str| {
        let receipt = percent_encoding::utf8_percent_encode(RECEIPT, percent_encoding::NON_ALPHANUMERIC).to_string();
        let headers = [("chase-sets-commit-position", "42".to_owned()), ("chase-sets-commit-receipt", receipt)];
        (status, headers, Json(json!({ "id": id, "version": 1 }))).into_response()
    };
    let refused_or = |ok: Response| {
        if body.contains(r#""label":"Refused""#) {
            refusal(StatusCode::BAD_REQUEST, "validation_failed", "Effective until must be after effective from.")
        } else if body.contains(r#""label":"Down""#) {
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        } else {
            ok
        }
    };
    let launch = |label: Value| {
        json!({ "label": label, "marketplace_sales_fee_percentage_bps": 850, "marketplace_sales_fee_fixed_amount": "0.10",
            "shipping_allowance_percentage_bps": null, "status": "active", "effective_from": "2026-10-30T12:00:00.000Z", "effective_until": null })
    };
    let from_business = json!({ "label": "Business 2026", "marketplace_sales_fee_percentage_bps": 650,
        "marketplace_sales_fee_fixed_amount": "0.30", "shipping_allowance_percentage_bps": 400, "status": "active",
        "effective_from": "2026-01-01T00:00:00.000Z", "effective_until": null });
    let mut override_from_business = from_business.clone();
    override_from_business["shipping_allowance_percentage_bps"] = Value::Null;
    match (method.clone(), rest) {
        (Method::GET, "/home") => Json(json!({
            "resolvedAt": "2026-10-30T12:00:00.000Z",
            "schedulesInEffect": { "personal": null, "business": in_effect, "enterprise": null },
            "activeTerms": [
                { "kind": "schedule", "id": "cts_next", "phase": "scheduled", "phaseAt": "2099-01-01T00:00:00.000Z", "item": scheduled },
                { "kind": "agreement", "id": "cag_1", "phase": "expiring", "phaseAt": "2099-06-01T00:00:00.000Z", "item": agreement },
                { "kind": "schedule", "id": "cts_now", "phase": "in_effect", "phaseAt": "2026-01-01T00:00:00.000Z", "item": in_effect },
            ],
            "startingTerms": {
                "schedule": from_business,
                "override": { "personal": launch(Value::Null), "business": override_from_business, "enterprise": launch(Value::Null), "default": launch(Value::Null) },
            },
            "scheduleComparison": if query == "schedule=cts_next" { in_effect.clone() } else { Value::Null },
        }))
        .into_response(),
        (Method::GET, "/agreements/account-options") => Json(json!({ "items": [
            { "account_id": "acc_personal", "account_name": "Binder", "display_name": "Binder Builder", "account_type": "personal" },
            { "account_id": "acc_1", "account_name": "Card Vault", "display_name": "Vault", "account_type": "business" },
        ] }))
        .into_response(),
        (Method::GET, "/schedules/cts_next") => {
            let mut s = scheduled;
            s["history"] = json!([]);
            Json(s).into_response()
        }
        (Method::GET, "/agreements/cag_1") => Json(agreement).into_response(),
        (Method::GET, "/agreements/cag_new" | "/schedules/cts_new") => {
            refusal(StatusCode::NOT_FOUND, "not_found", "Not found.")
        }
        (Method::GET, _) => refusal(StatusCode::NOT_FOUND, "not_found", "Commercial terms schedule not found."),
        (Method::POST, "/schedules") => refused_or(written(StatusCode::CREATED, "cts_new")),
        (Method::PUT, "/schedules/cts_next") => refused_or(written(StatusCode::OK, "cts_next")),
        (Method::POST, "/agreements") => refused_or(written(StatusCode::CREATED, "cag_new")),
        (Method::PUT, "/agreements/cag_1") => refused_or(written(StatusCode::OK, "cag_1")),
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

const TERMS: &str = "/commerce/terms";

fn terms_body(intent: &str, extra: &[(&str, &str)], label: &str) -> String {
    let mut fields = vec![
        ("intent", intent),
        ("label", label),
        ("marketplaceSalesFeePercentageBps", "725"),
        ("marketplaceSalesFeeFixedAmount", "0.25"),
        ("shippingAllowancePercentageBps", ""),
        ("status", "active"),
        ("effectiveFrom", "2026-11-01T00:00:00.000Z"),
        ("effectiveUntil", ""),
    ];
    fields.extend_from_slice(extra);
    fields
        .iter()
        .map(|(k, v)| format!("{k}={}", percent_encoding::utf8_percent_encode(v, percent_encoding::NON_ALPHANUMERIC)))
        .collect::<Vec<_>>()
        .join("&")
}

#[tokio::test]
async fn commercial_terms_lists_the_published_schedule_and_the_active_and_scheduled_terms_in_order() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get(TERMS, Some("terms-viewer"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    for text in [
        "Existing fee locks stay fixed",
        "Published policy",
        "Standard seller terms",
        r#"<span class="numeric-value__amount">5% + $0.00</span>"#,
        r#"<span class="numeric-value__amount">$25.00</span>"#,
        "Jul 3, 2026, 12:00 AM UTC",
        "Effective Jan 1, 2099, 12:00 AM UTC",
        "Override expires Jun 1, 2099, 12:00 AM UTC",
        "Effective since Jan 1, 2026, 12:00 AM UTC",
        "Schedule for business accounts",
        "Card Vault (Vault)",
        "4.25% + $0.05",
    ] {
        assert!(html.contains(text), "{text}: {html}");
    }
    let order: Vec<usize> = ["Business 2099", "Vault override", "Business 2026"].iter().map(|l| html.find(l).unwrap()).collect();
    assert!(order.windows(2).all(|w| w[0] < w[1]), "in the home read's order: {order:?}");
    // The status is a word on the page, never the code the API keeps it as.
    assert_eq!(html.matches(">Active</span>").count(), 3, "{html}");
    assert!(!html.contains(">active<"), "{html}");
    let reads: Vec<_> = pilot.calls_to(TERMS_API).into_iter().map(|c| c.path).collect();
    assert!(reads.iter().any(|p| p == "/api/commercial-terms/home"), "{reads:?}");
    assert!(!reads.iter().any(|p| p.contains("/schedules?") || p.contains("/agreements?")), "no list reads: {reads:?}");
    assert!(marks_current(&html, "/commerce/terms"), "the nav serves it: {html}");
    assert!(!page_body(&html).contains("<dialog"), "no sheet: {html}");
    assert_eq!(pilot.send(get(TERMS, Some("recovery-viewer"))).await.0, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn a_terms_sheet_compares_and_revises_and_the_old_addresses_open_it() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/commerce/terms?schedule=cts_next", Some("terms-viewer"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(page_body(&html).contains("<dialog") && html.contains("Compare with active schedule"), "{html}");
    assert!(html.contains("Business 2026") && html.contains("6.5% + $0.30"), "compared with the home read's comparison: {html}");
    assert!(
        pilot.calls_to(TERMS_API).iter().any(|c| c.path == "/api/commercial-terms/home?schedule=cts_next"),
        "the home read names the schedule"
    );
    assert!(html.contains(r#"value="revise-schedule""#) && html.contains(r#"value="cts_next""#), "{html}");
    assert!(html.contains("No revisions recorded yet."), "{html}");
    assert!(html.contains("<dd>Active</dd>") && html.contains("<dd>Business</dd>"), "{html}");

    let (status, _, html) = pilot.send(get("/commerce/terms?agreement=cag_1", Some("terms-viewer"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    for text in [
        "Compare with published seller terms",
        "Account override",
        "<dd>Active</dd>",
        "Created \u{b7} Active",
        "Changed by usr_ops",
        r#"value="425""#,
    ] {
        assert!(html.contains(text), "{text}: {html}");
    }

    let (status, _, html) = pilot.send(get("/commerce/terms?schedule=cts_missing", Some("terms-viewer"))).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{html}");
    assert!(html.contains("Commercial Terms unavailable") && html.contains("Commercial terms schedule not found."), "{html}");

    for (old, new) in [
        ("/commerce/terms/schedules?create=schedule", "/commerce/terms?create=schedule"),
        ("/commerce/terms/agreements", "/commerce/terms"),
        ("/commerce/terms/schedules/cts_next", "/commerce/terms?schedule=cts_next"),
        ("/commerce/terms/agreements/cag_1", "/commerce/terms?agreement=cag_1"),
        ("/commerce/terms/accounts/acc_1/agreements/new", "/commerce/terms?create=agreement&account=acc_1"),
    ] {
        let (status, headers, _) = pilot.send(get(old, Some("terms-viewer"))).await;
        assert!(status.is_redirection(), "{old}: {status}");
        assert_eq!(headers[header::LOCATION], new, "{old}");
    }
}

#[tokio::test]
async fn the_create_sheets_start_from_the_schedule_in_effect_and_write_what_admin_web_writes() {
    let pilot = Pilot::new().await;
    let (_, _, html) = pilot.send(get("/commerce/terms?create=schedule", Some("terms-viewer"))).await;
    assert!(
        html.contains(r#"value="Business 2026""#) && html.contains(r#"value="650""#),
        "the business schedule in effect: {html}"
    );
    let (_, _, html) = pilot.send(get("/commerce/terms?create=agreement", Some("terms-viewer"))).await;
    assert!(html.contains(r#"<option value="acc_personal" selected"#), "the first account: {html}");
    assert!(
        html.contains(r#"value="Account override""#) && html.contains(r#"value="850""#),
        "no personal schedule in effect: the API's launch terms and the page's label: {html}"
    );
    assert!(!html.contains(r#"type="hidden" name="accountId""#), "the account is the save form's select: {html}");
    let (_, _, html) = pilot.send(get("/commerce/terms?create=agreement&account=acc_1", Some("terms-viewer"))).await;
    assert!(html.contains(r#"<option value="acc_1" selected"#) && html.contains(r#"value="Business 2026""#), "{html}");

    let body = terms_body("create-agreement", &[("accountId", " acc_1 ")], "New override");
    let (status, headers, html) =
        pilot.send(post_as("terms-viewer", "/commerce/terms?create=agreement&account=acc_1", &body, false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER, "{html}");
    let location = headers[header::LOCATION].to_str().unwrap().to_owned();
    assert!(location.starts_with("/commerce/terms?agreement=cag_new&afterWrite="), "{location}");
    let call = pilot.calls_to(TERMS_API).into_iter().find(|c| c.method == Method::POST).expect("the create");
    let sent: Value = serde_json::from_str(&call.body).unwrap();
    assert_eq!(sent["accountId"], "acc_1");
    assert_eq!(sent["marketplaceSalesFeePercentageBps"], 725.0);
    assert!(
        sent.get("shippingAllowancePercentageBps").is_none(),
        "a blank allowance is left out, so it follows the schedule: {sent}"
    );
    assert_eq!(sent["effectiveUntil"], "");

    // The new override is not readable yet: the page says so and leaves its sheet closed.
    let (status, _, html) = pilot.send(get(&location, Some("terms-lag"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(says_saved(&html) && !page_body(&html).contains("<dialog"), "{html}");

    // The button that starts over re-opens the sheet on the account chosen, writing nothing.
    let (_, _, html) = pilot.send(get("/commerce/terms?create=agreement", Some("terms-viewer"))).await;
    assert!(html.contains("Start over from this account&#39;s fees") && html.contains("100 is 1%."), "{html}");
    let posts = pilot.calls_to(TERMS_API).into_iter().filter(|c| c.method == Method::POST).count();
    let body = terms_body("create-agreement", &[("accountId", "acc_personal"), ("review", "account")], "");
    let (status, headers, _) =
        pilot.send(post_as("terms-viewer", "/commerce/terms?create=agreement&account=acc_1", &body, false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert_eq!(headers[header::LOCATION], "/commerce/terms?create=agreement&account=acc_personal");
    assert_eq!(pilot.calls_to(TERMS_API).into_iter().filter(|c| c.method == Method::POST).count(), posts, "no write");

    let body = terms_body("create-schedule", &[("accountType", "enterprise")], "Enterprise");
    let (status, headers, _) = pilot.send(post_as("terms-viewer", "/commerce/terms?create=schedule", &body, false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert!(headers[header::LOCATION].to_str().unwrap().starts_with("/commerce/terms?schedule=cts_new&afterWrite="));
    let call = pilot.calls_to(TERMS_API).into_iter().filter(|c| c.method == Method::POST).nth(1).expect("the schedule");
    let sent: Value = serde_json::from_str(&call.body).unwrap();
    assert_eq!(sent["accountType"], "enterprise");
    assert_eq!(sent["shippingAllowancePercentageBps"], 0, "a schedule always states one: blank is 0, as admin-web's Number('')");
    assert_eq!(sent["effectiveFrom"], "2026-11-01T00:00:00.000Z", "an instant goes as it was sent");

    // The times are picked in UTC, and sent as instants.
    let times = [("accountId", "acc_1"), ("effectiveUntil", "2026-12-01T09:30")];
    let body = terms_body("create-agreement", &times, "Times").replacen("effectiveUntil=&", "", 1).replacen(
        "2026%2D11%2D01T00%3A00%3A00%2E000Z",
        "2026%2D11%2D01T08%3A15%3A00%2E5",
        1,
    );
    let (status, _, html) = pilot.send(post_as("terms-viewer", "/commerce/terms?create=agreement", &body, false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER, "{html}");
    let call = pilot.calls_to(TERMS_API).into_iter().filter(|c| c.method == Method::POST).last().expect("the override");
    let sent: Value = serde_json::from_str(&call.body).unwrap();
    assert_eq!(
        (&sent["effectiveFrom"], &sent["effectiveUntil"]),
        (&json!("2026-11-01T08:15:00.500Z"), &json!("2026-12-01T09:30:00.000Z"))
    );
}

#[tokio::test]
async fn an_override_with_no_shipping_allowance_follows_the_schedule() {
    let pilot = Pilot::new().await;
    // The home read answers null for the override cag_1's allowance and for every override's
    // starting terms: the page still draws.
    let (status, _, html) = pilot.send(get(TERMS, Some("terms-viewer"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("Vault override") && html.contains("4.25% + $0.05"), "{html}");

    // The override's sheet says it follows the schedule, and its revision field is blank and optional.
    let (status, _, html) = pilot.send(get("/commerce/terms?agreement=cag_1", Some("terms-viewer"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("Follows published schedule"), "{html}");
    assert!(html.contains("Leave blank to follow the published schedule."), "{html}");
    assert!(html.contains(r#"name="shippingAllowancePercentageBps" value="""#), "the revision starts blank: {html}");

    // A new override starts blank too; a new schedule's field stays required.
    let (status, _, html) = pilot.send(get("/commerce/terms?create=agreement&account=acc_1", Some("terms-viewer"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains(r#"name="shippingAllowancePercentageBps" value="""#), "{html}");
    assert!(html.contains("Leave blank to follow the published schedule."), "{html}");
    let (_, _, html) = pilot.send(get("/commerce/terms?create=schedule", Some("terms-viewer"))).await;
    assert!(html.contains(r#"value="400""#) && !html.contains("Leave blank to follow"), "{html}");

    // Revising it with an allowance states it; text that is not a number goes as typed, for the API to refuse.
    for (typed, expected) in [("250", json!(250.0)), (" 12 ", json!(12.0)), ("abc", json!("abc"))] {
        let before = pilot.calls_to(TERMS_API).into_iter().filter(|c| c.method == Method::PUT).count();
        let body =
            terms_body("revise-agreement", &[("id", "cag_1"), ("shippingAllowancePercentageBps", typed)], "Vault override");
        let body = body.replacen("shippingAllowancePercentageBps=&", "", 1);
        let (status, _, html) = pilot.send(post_as("terms-viewer", "/commerce/terms?agreement=cag_1", &body, false)).await;
        assert_eq!(status, StatusCode::SEE_OTHER, "{typed}: {html}");
        let calls: Vec<_> = pilot.calls_to(TERMS_API).into_iter().filter(|c| c.method == Method::PUT).collect();
        assert_eq!(calls.len(), before + 1, "{typed}");
        let sent: Value = serde_json::from_str(&calls[before].body).unwrap();
        assert_eq!(sent["shippingAllowancePercentageBps"], expected, "{typed}");
    }
}

#[tokio::test]
async fn a_refused_terms_write_keeps_its_sheet_and_what_was_sent() {
    let pilot = Pilot::new().await;
    let at = "/commerce/terms?schedule=cts_next";
    let body = terms_body("revise-schedule", &[("id", "cts_next")], "Refused");
    let (status, _, html) = pilot.send(post_as("terms-viewer", at, &body, false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(html.contains("Change not saved") && html.contains("Effective until must be after effective from."), "{html}");
    assert!(
        page_body(&html).contains("<dialog") && html.contains(r#"value="Refused""#) && html.contains(r#"value="725""#),
        "the sheet keeps what was sent: {html}"
    );
    // The sheet covers the page, so the refusal is in it, and once.
    let sheet = page_body(&html).split_once("<dialog").unwrap().1.split_once("</dialog>").unwrap().0;
    assert!(sheet.contains("Effective until must be after effective from."), "{html}");
    assert_eq!(html.matches(r#"role="alert" tabindex="-1" autofocus>"#).count(), 1, "{html}");
    assert!(sheet.contains(r#"name="effectiveFrom" value="2026-11-01T00:00:00.000""#), "{html}");
    let call = pilot.calls_to(TERMS_API).into_iter().find(|c| c.method == Method::PUT).expect("the revision");
    assert_eq!(call.path, "/api/commercial-terms/schedules/cts_next");

    let body = terms_body("revise-agreement", &[("id", "cag_1")], "Down");
    let (status, _, html) = pilot.send(post_as("terms-viewer", "/commerce/terms?agreement=cag_1", &body, false)).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY, "{html}");
    assert!(html.contains("Commercial Terms unavailable"), "{html}");

    let (status, _, html) = pilot.send(post_as("terms-viewer", TERMS, &terms_body("delete-everything", &[], "X"), false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(html.contains("Unknown Commercial Terms action."), "{html}");
}

const SETTLEMENT: &str = "/api/settlement";

/// A reconciliation row: Settlement works out its operations state and severity (`state`).
fn payout_row(id: &str, status: &str, reference: Option<&str>, retry: Option<&str>, retries: u32, state: (&str, &str)) -> Value {
    json!({
        "operations_state": state.0, "operations_severity": state.1,
        "payout_id": id, "account_id": "acc_1", "amount": "20.00", "requested_amount": "20.00", "fee_amount": "0.25",
        "net_amount": "19.75", "currency_code": "usd", "status": status, "provider_payout_reference": reference,
        "provider_status": null, "last_reconciled_at": "2026-03-24T11:10:00.000Z", "retry_count": retries,
        "next_retry_at": retry, "updated_at": "2026-03-24T11:10:00.000Z",
    })
}

fn reconciliation_job(status: &str, done: u64, result: Option<Value>) -> Value {
    json!({
        "jobId": "job_1", "jobKind": "payout-reconciliation", "status": status,
        "progress": { "phase": status, "completed": done, "total": 2, "message": null }, "result": result,
        "errorMessage": null, "createdAt": "2026-10-30T12:00:00.000Z", "updatedAt": "2026-10-30T12:00:01.000Z",
    })
}

/// Settlement gives the closed accounts only to a caller with `payouts.platform.view`.
fn with_closed_accounts(cookie: &str, mut health: Value) -> Value {
    if cookie.contains("payouts-viewer-unread") {
        health["closed_account_balances_status"] = json!("unavailable");
        health["closed_account_balances"] = Value::Null;
        health["closed_account_balances_total"] = Value::Null;
    } else if cookie.contains("payouts-viewer") {
        health["closed_account_balances_status"] = json!("ok");
        health["closed_account_balances"] = json!([{
            "account_id": "acc_gone", "currency_code": "usd", "available_balance_amount": "7.10",
            "pending_balance_amount": "3.20", "prepaid_balance_amount": "41.30", "updated_at": "2026-12-01T00:00:00.000Z",
        }]);
        health["closed_account_balances_total"] = json!(26);
    }
    health
}

/// Settlement: two payouts needing attention (one failed with a retry queued, one in transit),
/// one finished run, a run `job_1` still running whose stream finishes it, and a blocked
/// operator's run refused.
fn settlement(method: &Method, rest: &str, query: &str, cookie: &str) -> Response {
    let payouts = json!([
        payout_row("pyo_failed", "failed", None, Some("2026-03-24T11:25:00.000Z"), 1, ("retry-queued", "critical")),
        payout_row("pyo_transit", "in-transit", Some("po_1"), None, 0, ("ready-to-reconcile", "normal")),
    ]);
    match (method.clone(), rest) {
        (Method::GET, "/money-health") => Json(with_closed_accounts(cookie, json!({
            "payouts_needing_attention": payouts,
            "negative_balance_accounts": [{ "account_id": "acc_neg", "negative_balance_status": "collections",
                "available_balance_amount": "-12.50", "currency_code": "usd", "negative_balance_started_at": "2026-10-01T00:00:00.000Z",
                "collections_escalated_at": null }],
            "negative_balance_total": 1,
            "reconciliation_runs": [{ "reconciliation_run_id": "rec_1", "kind": "payouts", "checked_count": 2, "reconciled_count": 0,
                "ignored_count": 0, "skipped_count": 0, "error_count": 2, "status": "completed-with-errors",
                "started_at": "2026-10-30T11:00:00.000Z", "completed_at": "2026-10-30T11:00:01.000Z" }],
            "platform_balance_forecast": { "currency_code": "usd", "available_amount": "107.91",
                "pending_payout_demand_amount": "0.00", "forecast_after_pending_demand_amount": "107.91" },
            "provider_health": { "provider_name": "stripe", "adapter_mode": "provider", "webhook_signature_required": true,
                "webhook_failure_classes": ["signature-invalid", "unknown-event"], "platform_balance_supported": true,
                "connected_account_payouts_supported": false },
        })))
        .into_response(),
        (Method::GET, "/payouts/reconciliation") => {
            let items = if query == "filter=failed" { json!([payouts[0]]) } else { payouts };
            // Settlement's counts, which the page shows as they are (not worked out from the rows).
            let attention = json!({ "failed": 7, "missing_provider_reference": 6, "retry_queued": 5, "stale_reconciliation": 4,
                "stale_reconciliation_after_minutes": 30, "stale_requested_after_minutes": 20, "basis": "returned-items" });
            Json(json!({ "items": items, "attention": attention, "total": 2, "count": 2 })).into_response()
        }
        (Method::GET, "/payout-readiness") => Json(json!({
            "account_id": "acc_platform", "status": "restricted", "missing_requirements": ["external_account"],
            "provider_reference": "acct_1", "payout_destination_status": "missing", "updated_at": "2026-01-01T00:00:00.000Z",
            "setup_blocked": true, "setup_stale": false, "setup_stale_after_days": 30,
        }))
        .into_response(),
        (Method::GET, "/payouts/provider-idempotency") if query == "limit=10" => Json(json!({ "items": [{
            "operation_key": "op_1", "provider_name": "stripe", "operation_kind": "transfer", "account_id": "acc_1",
            "payout_id": "pyo_failed", "provider_object_reference": null, "idempotency_key": "secret-key", "created_at": "2026-03-24T11:00:00.000Z",
        }], "total": 1, "count": 1 }))
        .into_response(),
        (Method::GET, "/payouts/reconciliation/jobs/job_1") => Json(reconciliation_job("running", 1, None)).into_response(),
        (Method::GET, "/payouts/reconciliation/jobs/job_1/events") => {
            let done = json!({ "checked": 2, "reconciled": 1, "ignored": 0, "skipped": 0,
                "errors": [{ "payoutId": "pyo_failed", "message": "Payout setup must include a provider account." }] });
            let event = |id: u32, job: Value| format!("id: {id}\nevent: job.progress\ndata: {job}\n\n");
            let body = [
                event(1, reconciliation_job("running", 1, None)),
                event(2, reconciliation_job("running", 1, None)),
                event(3, reconciliation_job("completed", 2, Some(done))),
            ]
            .concat();
            ([(header::CONTENT_TYPE, "text/event-stream")], body).into_response()
        }
        (Method::GET, path) if path.starts_with("/payouts/reconciliation/jobs/") => {
            refusal(StatusCode::NOT_FOUND, "not_found", "Job not found.")
        }
        (Method::POST, "/payouts/reconciliation/run") if cookie.contains("payouts-blocked") => {
            refusal(StatusCode::CONFLICT, "reconciliation_running", "A reconciliation run is already in progress.")
        }
        (Method::POST, "/payouts/reconciliation/run") => (StatusCode::ACCEPTED, Json(reconciliation_job("queued", 0, None))).into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

impl Pilot {
    fn calls_to_path(&self, prefix: &str) -> Vec<Call> {
        self.calls.lock().unwrap().iter().filter(|c| c.path.starts_with(prefix)).cloned().collect()
    }
}

#[tokio::test]
async fn the_payout_pages_take_either_permission_and_a_run_takes_reconcile() {
    let pilot = Pilot::new().await;
    for path in ["/commerce/money-health", "/commerce/payout-operations"] {
        let (status, _, _) = pilot.send(get(path, Some("reader"))).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{path}");
        for session in ["payouts-viewer", "payouts-operator"] {
            let (status, _, html) = pilot.send(get(path, Some(session))).await;
            assert_eq!(status, StatusCode::OK, "{path} {session}: {html}");
        }
    }
    let (status, _, _) =
        pilot.send(post_as("payouts-viewer", "/commerce/payout-operations", "intent=run-reconciliation", false)).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(pilot.calls_to_path("/api/settlement/payouts/reconciliation/run").is_empty(), "a viewer's run reaches no API");
    // The nav shows both pages to a viewer with either permission.
    let (_, _, html) = pilot.send(get("/commerce/money-health", Some("payouts-viewer"))).await;
    assert!(html.contains(r#"href="/commerce/payout-operations""#), "{html}");
}

#[tokio::test]
async fn money_health_shows_its_one_read() {
    let pilot = Pilot::new().await;
    let (_, _, html) = pilot.send(get("/commerce/money-health", Some("payouts-viewer"))).await;
    assert!(html.contains("<title>Money Health | Settlement Admin"), "{html}");
    assert!(html.contains("$107.91 available") && html.contains("Pending payout demand: "), "{html}");
    for amount in ["$0.00", "$107.91", "-$12.50", "$20.00", "$0.25", "$19.75"] {
        assert!(html.contains(&format!(r#"<span class="numeric-value__amount">{amount}</span>"#)), "{html}");
    }
    assert!(html.contains("$107.91 available</p>"), "{html}");
    assert!(html.contains("signature-invalid, unknown-event") && html.contains(">Required<"), "{html}");
    assert!(html.contains(">Unavailable<"), "connected payouts unsupported: {html}");
    assert!(html.contains("acc_neg") && html.contains("-$12.50") && html.contains(">collections<"), "{html}");
    assert!(html.contains("pyo_failed") && html.contains("$19.75"), "{html}");
    assert!(html.contains("Checked 2; reconciled 0; errors 2"), "{html}");
    assert!(!html.contains("/account/desk/payouts/"), "no Marketplace origin, no links: {html}");
}

/// A closed account whose wallet still has or owes money is listed for an operator to settle. When
/// they could not be read the page says so, which is not the same as none.
#[tokio::test]
async fn money_health_lists_closed_accounts_with_money_to_settle() {
    let pilot = Pilot::new().await;
    let closed = |html: &str| {
        let section = &html[html.find(r#"id="mh-closed""#).expect("the closed accounts")..];
        section[..section.find("</section>").expect("the section's end")].replace("&#39;", "'")
    };
    let (_, _, html) = pilot.send(get("/commerce/money-health", Some("payouts-viewer"))).await;
    let listed = closed(&html);
    for words in ["acc_gone", ">$7.10<", ">$3.20<", ">$41.30<", "Showing 1 of 26.", "Nobody can sign in to a closed account."] {
        assert!(listed.contains(words), "{words}: {listed}");
    }
    assert!(!listed.contains("<a "), "a viewer who cannot open wallets gets no link: {listed}");

    let (_, _, html) = pilot.send(get("/commerce/money-health", Some("payouts-viewer-unread"))).await;
    let unread = closed(&html);
    assert!(unread.contains("We couldn't read which closed accounts still have money."), "{unread}");
    assert!(!unread.contains("No closed account has money left"), "{unread}");

    let (status, _, html) = pilot.send(get("/commerce/money-health", Some("payouts-operator"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(!html.contains(r#"id="mh-closed""#), "no section without `payouts.platform.view`: {html}");
}

#[tokio::test]
async fn payout_operations_forwards_the_filter_and_reads_the_rest_only_to_reconcile() {
    let pilot = Pilot::new().await;
    let (_, _, html) = pilot.send(get("/commerce/payout-operations?filter=failed", Some("payouts-viewer"))).await;
    let reads: Vec<String> = pilot.calls_to_path(SETTLEMENT).into_iter().map(|c| c.path).collect();
    assert_eq!(reads, ["/api/settlement/payouts/reconciliation?filter=failed"], "a viewer reads only the payouts");
    assert!(!html.contains("run-reconciliation") && !html.contains("Recent Provider Attempts"), "{html}");
    assert!(html.contains(r#"aria-current="page""#) && html.contains("Retry queued"), "{html}");
    assert!(html.contains("1 attempt; next "), "{html}");
    for amount in ["$20.00", "$0.25", "$19.75"] {
        assert!(html.contains(&format!(r#"<span class="numeric-value__amount">{amount}</span>"#)), "{html}");
    }
    assert!(html.contains("Older than 20 minutes"), "Settlement's age for a stale request: {html}");
    let failed = html.find("Failed payouts").unwrap();
    assert!(html[failed..].contains(r#">7</span>"#), "Settlement's count, not the rows': {html}");
    assert!(!html.contains("Payout setup blocked"), "the setup rows need payouts.reconcile: {html}");

    // `payouts.reconcile` alone, as a platform admin holds it: the attempts, not the seller's
    // payout setup, whose read needs `payouts.view` too.
    let (_, _, html) = pilot.send(get("/commerce/payout-operations?filter=nonsense", Some("payouts-operator"))).await;
    let reads: Vec<String> = pilot.calls_to_path(SETTLEMENT).into_iter().skip(1).map(|c| c.path).collect();
    assert!(reads.contains(&"/api/settlement/payouts/reconciliation".to_owned()), "an unknown filter is All: {reads:?}");
    assert!(!reads.contains(&"/api/settlement/payout-readiness".to_owned()), "{reads:?}");
    assert!(reads.contains(&"/api/settlement/payouts/provider-idempotency?limit=10".to_owned()));
    assert!(html.contains("Protected retry key") && !html.contains("Payout destination"), "no setup table: {html}");
    // As admin-web does, the setup's attention rows stay, counting nothing without the read.
    let blocked = html.find("Payout setup blocked").unwrap();
    assert!(html[blocked..].contains(r#">0</span>"#), "{html}");

    let seen = pilot.calls_to_path(SETTLEMENT).len();
    let (_, _, html) = pilot.send(get("/commerce/payout-operations?filter=nonsense", Some("payouts-readiness"))).await;
    let reads: Vec<String> = pilot.calls_to_path(SETTLEMENT).into_iter().skip(seen).map(|c| c.path).collect();
    assert!(reads.contains(&"/api/settlement/payout-readiness".to_owned()), "{reads:?}");
    assert!(reads.contains(&"/api/settlement/payouts/provider-idempotency?limit=10".to_owned()));
    assert!(html.contains("Payout destination"), "{html}");
    assert!(html.contains("Ready to reconcile") && !html.contains("Needs provider reference"), "{html}");
    assert!(html.contains("Protected retry key") && !html.contains("secret-key"), "the key itself is not shown: {html}");
    assert!(html.contains("Not checked in this session"), "{html}");
    // Settlement says the setup is blocked and not stale (though updated in January).
    let blocked = html.find("Payout setup blocked").unwrap();
    assert!(html[blocked..].contains(r#">1</span>"#), "{html}");
    let stale = html.find("Stale payout setup status").unwrap();
    assert!(html[stale..].contains(r#">0</span>"#), "{html}");
}

#[tokio::test]
async fn a_run_is_sent_shown_by_its_id_and_followed_until_it_is_done() {
    let pilot = Pilot::new().await;
    let (status, headers, _) = pilot
        .send(post_as("payouts-operator", "/commerce/payout-operations?filter=failed", "intent=run-reconciliation", false))
        .await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert_eq!(headers[header::LOCATION], "/commerce/payout-operations?filter=failed&job=job_1");
    let run = pilot.calls_to_path("/api/settlement/payouts/reconciliation/run").remove(0);
    assert_eq!(serde_json::from_str::<Value>(&run.body).unwrap(), json!({ "limit": 100 }));

    let (_, _, html) = pilot.send(get("/commerce/payout-operations?filter=failed&job=job_1", Some("payouts-operator"))).await;
    assert!(html.contains(">running<") && html.contains("Checked 1; reconciled 0; ignored 0; skipped 0."), "{html}");
    assert!(html.contains(r#"src="/commerce/payout-operations/live?filter=failed&amp;job=job_1""#), "{html}");
    assert!(html.contains("Check again"), "{html}");

    // The stream draws the run when it moves: the repeated record draws nothing.
    let events = pilot.events("/commerce/payout-operations/live?filter=failed&job=job_1", "payouts-operator", 3).await;
    let events: Vec<_> = events.into_iter().filter(|(event, _)| event == "patch").collect();
    assert_eq!(events.len(), 2, "two patches, then the stream ends: {events:?}");
    let (_, done) = &events[1];
    assert!(done.contains(">completed<") && done.contains("Checked 2; reconciled 1"), "{done}");
    assert!(done.contains("Errors: Payout setup must include a provider account.") && !done.contains("Check again"), "{done}");

    // An unknown run: an old address shows none.
    let (status, _, html) = pilot.send(get("/commerce/payout-operations?job=job_gone", Some("payouts-operator"))).await;
    assert_eq!(status, StatusCode::OK);
    assert!(html.contains("Not checked in this session"), "{html}");
}

#[tokio::test]
async fn a_refused_run_says_why_and_an_unknown_intent_does_nothing() {
    let pilot = Pilot::new().await;
    let (status, _, html) =
        pilot.send(post_as("payouts-blocked", "/commerce/payout-operations", "intent=run-reconciliation", true)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(html.contains(r#"role="alert"><p>A reconciliation run is already in progress.</p>"#), "the kit's alert: {html}");
    let (status, headers, _) =
        pilot.send(post_as("payouts-operator", "/commerce/payout-operations", "intent=other", false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert_eq!(headers[header::LOCATION], "/commerce/payout-operations");
    assert_eq!(pilot.calls_to_path("/api/settlement/payouts/reconciliation/run").len(), 1, "only the blocked one");
}

const WAITLIST_API: &str = "/api/public-presence/admin/waitlist";

/// Public Presence's waitlist: one referred seller who came through a UTM campaign, the figures,
/// and the export as CSV; `search=down` fails.
fn waitlist_api(rest: &str, query: &str) -> Response {
    if query.contains("search=down") {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    match rest {
        "" => Json(json!({ "items": [{
            "signup_id": "wls_1", "email": "seller@example.test", "role": "sell", "interests": ["bulk-listing", "pricing-tools"],
            "page_path": "/", "referrer": "https://ref.example", "utm_source": "discord", "referred_by_signup_id": "wls_0",
            "referral_count": 3, "updated_at": "2026-10-30T12:00:00.000Z",
        }], "total": 7, "count": 1 }))
        .into_response(),
        "/metrics" => Json(json!({ "total_count": 7, "buy_count": 2, "sell_count": 4, "both_count": 1, "wave_fill": [
            { "waveNumber": 1, "admittedCount": 3, "capacity": 100 }, { "waveNumber": 2, "admittedCount": 0, "capacity": 250 },
        ] }))
        .into_response(),
        "/export" => (
            [
                (header::CONTENT_TYPE, "text/csv; charset=utf-8"),
                (header::CONTENT_DISPOSITION, r#"attachment; filename="chase-sets-waitlist.csv""#),
            ],
            "\"email\",\"role\"\n\"seller@example.test\",\"sell\"",
        )
            .into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

#[tokio::test]
async fn the_waitlist_forwards_admin_webs_filters_and_shows_the_figures_and_signups() {
    let pilot = Pilot::new().await;
    let (status, _, _) = pilot.send(get("/growth/waitlist", Some("reader"))).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _, html) =
        pilot.send(get("/growth/waitlist?role=sell&interest=nonsense&sort=referrals&search=seller", Some("growth-viewer"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let reads: Vec<String> = pilot.calls_to_path(WAITLIST_API).into_iter().map(|c| c.path).collect();
    assert!(
        reads.contains(&format!("{WAITLIST_API}?limit=100&offset=0&role=sell&search=seller&sort=referrals")),
        "an interest admin-web does not offer is All: {reads:?}"
    );
    assert!(html.contains("<title>Waitlist | Experience Admin"), "{html}");
    assert!(html.contains(r#"<option value="sell" selected>List cards</option>"#), "{html}");
    assert!(in_search_group(&html, r#"name="search" value="seller""#), "the search is the design system's SearchInput: {html}");
    assert!(html.contains("Wave 1") && html.contains("3 of 100 admitted"), "{html}");
    assert!(html.contains("seller@example.test") && html.contains("Bulk listing") && html.contains(">discord<"), "{html}");
    assert!(html.contains(">Yes<") && html.contains("Showing 1 of 7"), "{html}");
    assert!(html.contains(&labelled_cell("Referred", "Yes")), "the signups stack on a phone: {html}");
    assert!(html.contains(r#"href="/growth/waitlist/export?search=seller&amp;role=sell&amp;sort=referrals""#), "{html}");

    let (status, _, _) = pilot.send(get("/growth/waitlist?search=down", Some("growth-viewer"))).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
}

#[tokio::test]
async fn the_waitlist_export_relays_the_apis_file_and_no_cache_keeps_it() {
    let pilot = Pilot::new().await;
    let (status, headers, body) = pilot.send(get("/growth/waitlist/export?role=buy", Some("growth-viewer"))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(headers[header::CONTENT_TYPE], "text/csv; charset=utf-8");
    assert_eq!(headers[header::CONTENT_DISPOSITION], r#"attachment; filename="chase-sets-waitlist.csv""#);
    assert_eq!(headers[header::CACHE_CONTROL], "private, no-store");
    assert!(body.starts_with("\"email\""), "{body}");
    assert!(
        pilot.calls_to_path(WAITLIST_API).iter().any(|c| c.path == format!("{WAITLIST_API}/export?limit=100&offset=0&role=buy"))
    );
    let (status, _, _) = pilot.send(get("/growth/waitlist/export", Some("reader"))).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

fn campaign_analytics() -> Response {
    Json(json!({
        "quality": { "totalSignups": 250, "sellerSignupCount": 80, "qualifiedSellerCount": 60, "storeLinkCount": 20, "storeLinkPercent": 25,
            "inventorySizeDistribution": { "under_100": 10, "100_to_500": 30, "500_to_2000": 15, "2000_plus": 5 },
            "qualifiedSellersByGame": { "pokemon": 40 } },
        "channelAttribution": [
            { "utm_source": "discord", "utm_medium": "social", "utm_campaign": null, "signup_count": 200, "seller_signup_count": 70, "qualified_seller_count": 55 },
            { "utm_source": null, "utm_medium": null, "utm_campaign": null, "signup_count": 50, "seller_signup_count": 10, "qualified_seller_count": 5 },
        ],
        "admissionBar": { "goals": { "minTotalSignups": 400, "minQualifiedSellers": 48, "minQualifiedSellersPerGame": 5 }, "totalSignups": 250, "qualifiedSellerCount": 60, "totalSignupsMet": false, "qualifiedSellersMet": true,
            "gameCoverage": [{ "game": "pokemon", "qualifiedSellerCount": 40, "covered": true }, { "game": "yu-gi-oh", "qualifiedSellerCount": 0, "covered": false }],
            "allGamesCovered": false, "admitted": false },
    }))
    .into_response()
}

#[tokio::test]
async fn campaign_analytics_shows_progress_toward_the_policys_goals() {
    let pilot = Pilot::new().await;
    let (status, _, _) = pilot.send(get("/growth/campaign-analytics", Some("reader"))).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _, html) = pilot.send(get("/growth/campaign-analytics", Some("growth-viewer"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("<title>") && html.contains("Wave 1 bar not yet met"), "{html}");
    assert!(
        html.contains("250 of 400") && html.contains(r#"max="100" value="62""#),
        "the read's signup goal, not the policy's 500: {html}"
    );
    assert!(html.contains("60 of 48") && html.contains(r#"value="100""#), "past the read's seller goal: {html}");
    assert!(html.contains("25%") && html.contains("Pok"), "{html}");
    assert!(html.contains("discord / social") && html.contains("Direct / no UTM"), "{html}");
    assert!(html.contains("/grafana/d/chase-sets-public-presence-waitlist/public-presence-waitlist-funnel"), "{html}");
}

const PROMO_API: &str = "/api/public-presence/admin/promo-bar-messages";

/// Public Presence's promo bar messages: one live with a marketplace link, one scheduled and one
/// inactive. A message titled `refuse` is refused as admin-web's API refuses a bad write.
fn promo_api(method: &Method, rest: &str, body: &str) -> Response {
    if method == Method::GET && rest.is_empty() {
        return Json(json!({ "items": [
            { "id": "pbm_live", "title": "Lower fees", "description": "Sell for less.", "href": "/sales-fees", "link_label": "See fees",
              "tone": "success", "is_active": true, "display_order": 10, "starts_at": null, "ends_at": null },
            { "id": "pbm_later", "title": "Holiday hours", "description": null, "href": null, "link_label": null,
              "tone": "warning", "is_active": true, "display_order": 20, "starts_at": "2099-01-01 00:00:00+00", "ends_at": null },
            { "id": "pbm_off", "title": "Old news", "description": null, "href": null, "link_label": null,
              "tone": "info", "is_active": false, "display_order": 30, "starts_at": "2026-11-10 15:00:00+00", "ends_at": null },
        ] }))
        .into_response();
    }
    if body.contains(r#""title":"refuse""#) {
        return refusal(StatusCode::UNPROCESSABLE_ENTITY, "invalid_promo_bar_message", "Title must be shorter.");
    }
    if method == Method::DELETE && !rest.ends_with("/pbm_off") {
        return refusal(StatusCode::CONFLICT, "promo_bar_message_changed", "This message just changed.");
    }
    Json(json!({})).into_response()
}

#[tokio::test]
async fn the_promo_bar_previews_live_messages_and_shows_each_messages_status() {
    let pilot = Pilot::new().await;
    let (status, _, _) = pilot.send(get("/growth/promo-bar", Some("reader"))).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _, html) = pilot.send(get("/growth/promo-bar", Some("growth-viewer"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("<title>Promo Bar | Experience Admin"), "{html}");
    assert_eq!(html.matches(r#"data-tone="success""#).count(), 1, "only the live message is previewed: {html}");
    assert!(html.contains("Sell for less.") && !html.contains("See fees"), "no marketplace origin, so no preview link: {html}");
    assert!(html.contains(r#"data-status="active""#) && html.contains(r#"data-status="scheduled""#), "{html}");
    assert!(html.contains(r#"data-status="inactive""#) && html.contains(">Deactivate<") && html.contains(">Activate<"), "{html}");
    assert!(
        html.contains(r#"href="/growth/promo-bar?edit=pbm_live""#) && html.contains(r#"href="/growth/promo-bar?delete=pbm_off""#),
        "{html}"
    );
    assert!(!page_body(&html).contains("<dialog"), "{html}");

    let (_, _, html) =
        pilot.send(get("/growth/promo-bar?edit=pbm_off", Some("growth-viewer; corten-zone=America/Chicago"))).await;
    assert!(
        page_body(&html).contains("<dialog") && html.contains(r#"value="2026-11-10T09:00""#),
        "the time in the operator's zone: {html}"
    );
    assert!(
        html.contains(r#"<input type="hidden" name="zone" value="America/Chicago">"#) && html.contains(">America/Chicago<"),
        "the form sends its zone back and names it: {html}"
    );
    let (_, _, html) = pilot.send(get("/growth/promo-bar", Some("growth-viewer"))).await;
    assert!(html.contains(r#"name="zone" value="UTC""#) && html.contains(">UTC<"), "UTC until the browser says: {html}");
    let (_, _, html) = pilot.send(get("/growth/promo-bar?delete=pbm_off", Some("growth-viewer"))).await;
    assert!(html.contains(r#"role="alertdialog""#) && html.contains("Old news"), "{html}");
}

#[tokio::test]
async fn promo_bar_writes_send_admin_webs_bodies_and_a_refusal_keeps_what_was_typed() {
    let pilot = Pilot::new().await;
    let session = "growth-viewer; corten-zone=America/Chicago";
    let create = "intent=create&title=New&description=&href=%2Fx&linkLabel=Go&tone=warning&isActive=true&displayOrder=5\
                  &startsAt=2026-11-10T09%3A00&endsAt=&zone=America%2FChicago";
    for script in [false, true] {
        let (status, _, body) = pilot.send(post_as(session, "/growth/promo-bar", create, script)).await;
        let expected = if script { StatusCode::NO_CONTENT } else { StatusCode::SEE_OTHER };
        assert_eq!(status, expected, "{body}");
    }
    let sent: Vec<Call> = pilot.calls_to_path(PROMO_API).into_iter().filter(|c| c.method == Method::POST).collect();
    let body: Value = serde_json::from_str(&sent[0].body).unwrap();
    assert_eq!(body["startsAt"], json!("2026-11-10T15:00:00Z"), "Chicago's 9:00 as its instant");
    assert_eq!((body["endsAt"].clone(), body["description"].clone()), (Value::Null, Value::Null));
    assert_eq!((body["displayOrder"].clone(), body["tone"].clone()), (json!(5.0), json!("warning")));

    // The times are read in the zone the form was drawn in, not the post's.
    let drawn_in_tokyo = create.replace("America%2FChicago", "Asia%2FTokyo");
    let (status, _, _) = pilot.send(post_as(session, "/growth/promo-bar", &drawn_in_tokyo, false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let sent: Vec<Call> = pilot.calls_to_path(PROMO_API).into_iter().filter(|c| c.method == Method::POST).collect();
    let body: Value = serde_json::from_str(&sent.last().unwrap().body).unwrap();
    assert_eq!(body["startsAt"], json!("2026-11-10T00:00:00Z"), "Tokyo's 9:00");
    let no_zone = create.replace("&zone=America%2FChicago", "");
    let (status, _, html) = pilot.send(post_as(session, "/growth/promo-bar", &no_zone, false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "times without the form's zone: {html}");
    assert!(html.contains("No promo bar change was applied."), "{html}");

    for (form, method, path) in [
        ("intent=activate&id=pbm_off", Method::POST, format!("{PROMO_API}/pbm_off/activate")),
        ("intent=deactivate&id=pbm_live", Method::POST, format!("{PROMO_API}/pbm_live/deactivate")),
        ("intent=delete&id=pbm_off", Method::DELETE, format!("{PROMO_API}/pbm_off")),
        ("intent=update&id=pbm_live&title=Lower&tone=info&displayOrder=10", Method::PUT, format!("{PROMO_API}/pbm_live")),
    ] {
        let (status, headers, _) = pilot.send(post_as("growth-viewer", "/growth/promo-bar", form, false)).await;
        assert_eq!(status, StatusCode::SEE_OTHER, "{form}");
        assert!(headers[header::LOCATION].to_str().unwrap().starts_with("/growth/promo-bar?done="), "{form}");
        assert!(pilot.calls_to_path(&path).iter().any(|c| c.method == method), "{form}");
    }
    let (_, _, html) = pilot.send(get("/growth/promo-bar?done=deleted", Some("growth-viewer"))).await;
    assert!(html.contains("Promo bar message deleted."), "{html}");

    let (status, _, html) = pilot
        .send(post_as("growth-viewer", "/growth/promo-bar", "intent=create&title=refuse&tone=info&displayOrder=1", false))
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(html.contains("Title must be shorter.") && html.contains(r#"value="refuse""#), "{html}");
    // A refused edit keeps its sheet, which says why itself: it covers the page.
    let edit = "intent=update&id=pbm_live&title=refuse&tone=info&displayOrder=10";
    let (status, _, html) = pilot.send(post_as("growth-viewer", "/growth/promo-bar", edit, false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    let (page, sheet) = page_body(&html).split_once("<dialog").expect("the edit sheet");
    assert!(!page.contains(r#"role="alert""#), "{page}");
    let sheet = sheet.split_once("</dialog>").unwrap().0;
    assert!(sheet.contains(r#"role="alert" tabindex="-1" autofocus"#) && sheet.contains("Title must be shorter."), "{sheet}");
    assert!(sheet.contains(r#"value="refuse""#), "{sheet}");
    // So does a refused deletion, unless its message is gone: then the page says it.
    for (id, asks_again) in [("pbm_live", true), ("pbm_gone", false)] {
        let delete = format!("intent=delete&id={id}");
        let (status, _, html) = pilot.send(post_as("growth-viewer", "/growth/promo-bar", &delete, false)).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
        let body = page_body(&html);
        let (page, sheet) = body.split_once("<dialog").unwrap_or((body, ""));
        assert_eq!(sheet.contains("This message just changed."), asks_again, "{id}: {body}");
        assert_eq!(page.contains("This message just changed."), !asks_again, "{id}: {body}");
    }
    let (status, _, html) = pilot.send(post_as("growth-viewer", "/growth/promo-bar", "intent=update", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.contains("No promo bar change was applied."), "{html}");
}

const SHOPPING_API: &str = "/api/marketplace/google-shopping";

fn shopping_row(id: &str, blocking: u64, reasons: &[&str]) -> Value {
    json!({
        "rowId": format!("google-shopping:listing:{id}"), "listingId": id, "title": format!("Box {id}"), "accountId": "acc_1",
        "catalogItemId": "cat_1", "productId": "cat_1::", "merchantOfferId": format!("cs-listing-{id}"), "externalSellerId": "cs-account-acc_1",
        "canonicalUrl": format!("https://marketplace.example/listings/{id}"), "targetCountry": "US", "contentLanguage": "en", "feedLabel": "US",
        "eligibilityStatus": if blocking > 0 { "excluded" } else { "eligible" }, "exclusionReasons": reasons,
        "imageEligibilityStatus": "excluded", "imageExclusionReasons": ["invalid-image-url"], "syncStatus": "never-submitted",
        "diagnosticStatus": null, "activeIssueCount": 0, "unknownIssueCodeCount": 0, "blockingIssueCount": blocking,
        "remediationOwners": ["Catalog"], "pendingDelete": false, "stale": false, "nearingRefresh": false, "payloadHash": null,
        "lastSubmittedPayloadHash": null, "lastSubmittedAt": null, "lastAcceptedAt": null, "lastSyncAttemptedAt": null,
        "lastSyncErrorCode": null, "lastSyncErrorMessage": null, "lastProviderOperation": null, "deleteSubmittedAt": null,
        "lastDiagnosticAt": null, "shippingPolicyUrl": null, "returnPolicyUrl": null, "returnPolicyLabel": null,
        "updatedAt": "2026-10-30T12:48:49.526Z",
    })
}

fn shopping_job(id: &str, status: &str) -> Value {
    json!({ "jobId": id, "jobKind": "google-shopping.full-sync", "status": status, "result": null, "errorMessage": null,
        "createdAt": "2026-10-31T06:00:00Z", "startedAt": null, "completedAt": null, "updatedAt": "2026-10-31T06:00:01Z",
        "progress": { "phase": "processing", "completed": 3, "total": 23, "currentRowId": "google-shopping:listing:lst_a",
            "submitted": 1, "skipped": 2, "deleted": 0, "failed": 0, "excluded": 20, "message": "Dry run in progress." } })
}

/// Discovery's Google Shopping operations: two rows (the second blocked, with a reason the page
/// has no words for), a running job `gsj_1`, and dry runs; a batch of 7 is refused.
fn shopping_api(method: &Method, rest: &str, query: &str, body: &str) -> Response {
    match (method.as_str(), rest) {
        ("GET", "/feed-rows") => Json(json!({
            "generatedAt": "2026-10-31T06:00:00Z", "filter": "all", "search": "", "limit": 100, "refreshWindowDays": 25,
            "refreshCutoff": "2026-10-06T06:00:00Z",
            "summary": { "totalRows": 2, "attentionRows": 1, "eligibleRows": 1, "excludedRows": 1, "failedRows": 0,
                "disapprovedRows": 0, "pendingDeleteRows": 0, "staleRows": 0, "nearingRefreshRows": 0, "pendingDiagnosticsRows": 0 },
            "rows": [shopping_row("lst_a", 0, &[]), shopping_row("lst_b", 2, &["missing-condition", "brand-new-reason"])],
            "echo": query,
        }))
        .into_response(),
        ("GET", "/sync-jobs/gsj_1") => Json(shopping_job("gsj_1", "running")).into_response(),
        ("GET", _) => StatusCode::NOT_FOUND.into_response(),
        (_, _) if body.contains(r#""batchSize":7"#) || body.contains(r#""limit":7"#) => {
            refusal(StatusCode::BAD_REQUEST, "validation_failed", "Batch size is too small.")
        }
        ("POST", "/sync-jobs") | ("POST", "/diagnostics/refresh-jobs") => (StatusCode::ACCEPTED, Json(shopping_job("gsj_2", "queued"))).into_response(),
        ("POST", "/maintenance/sync-jobs") => Json(json!({ "summary": { "total": 0 }, "job": null })).into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

#[tokio::test]
async fn google_shopping_shows_the_feed_and_inspect_and_close_keep_the_filters() {
    let pilot = Pilot::new().await;
    let (status, _, _) = pilot.send(get("/growth/google-shopping", Some("reader"))).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _, html) =
        pilot.send(get("/growth/google-shopping?search=box&filter=nonsense&limit=50", Some("shopping-viewer"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let reads: Vec<String> = pilot.calls_to_path(SHOPPING_API).into_iter().map(|c| c.path).collect();
    assert!(
        reads.contains(&format!("{SHOPPING_API}/feed-rows?filter=all&limit=50&refreshWindowDays=25&search=box")),
        "{reads:?}"
    );
    assert!(html.contains("<title>Google Shopping | Operations"), "{html}");
    assert!(html.contains("1 of 2 rows eligible; 1 excluded"), "{html}");
    for (id, elevation) in [("gs-readiness", "tinted"), ("gs-detail", "tinted"), ("gs-filters", "outlined"), ("gs-rows", "flush")]
    {
        assert!(
            html.contains(&format!(r#"surface__{elevation}" aria-labelledby="{id}" data-elevation-role="furniture""#)),
            "{html}"
        );
    }
    assert!(!html.contains(r#"data-elevation-role="entity""#), "no job, no elevated surface: {html}");
    assert!(html.contains("Missing condition") && html.contains("Unrecognized exclusion reason (brand-new-reason)"), "{html}");
    assert!(html.contains("Box lst_b"), "the first blocked row's detail opens: {html}");
    assert!(
        html.contains(r#"href="/growth/google-shopping?search=box&amp;filter=nonsense&amp;limit=50&amp;selected=none""#),
        "Close: {html}"
    );
    assert!(
        html.contains(r#"href="/growth/google-shopping?search=box&amp;filter=nonsense&amp;limit=50&amp;selected=google-shopping%3Alisting%3Alst_a""#),
        "Inspect keeps the filters: {html}"
    );
    assert!(html.contains(r#"href="/catalog/catalog-items/cat_1""#) && !html.contains("/access/accounts/acc_1"), "{html}");
    assert!(html.contains("Live full sync gated") && html.contains(" disabled"), "{html}");

    let (_, _, html) = pilot.send(get("/growth/google-shopping?search=box&selected=none", Some("shopping-viewer"))).await;
    assert!(!html.contains("gs-detail"), "closed: {html}");
    let (_, _, html) =
        pilot.send(get("/growth/google-shopping?selected=google-shopping%3Alisting%3Alst_a", Some("shopping-viewer"))).await;
    assert!(html.contains(r#"id="gs-detail">Box lst_a<"#), "{html}");
}

#[tokio::test]
async fn a_google_shopping_dry_run_is_queued_with_the_pages_limit_and_followed() {
    let pilot = Pilot::new().await;
    for script in [false, true] {
        let (status, headers, _) =
            pilot.send(post_as("shopping-viewer", "/growth/google-shopping?limit=50", "intent=dry-run-full-sync", script)).await;
        let expected = if script { StatusCode::NO_CONTENT } else { StatusCode::SEE_OTHER };
        assert_eq!(status, expected);
        if !script {
            assert_eq!(headers[header::LOCATION], "/growth/google-shopping?limit=50&job=gsj_2&queued=full-sync");
        }
    }
    let sent: Vec<Call> = pilot.calls_to_path(SHOPPING_API).into_iter().filter(|c| c.method == Method::POST).collect();
    let body: Value = serde_json::from_str(&sent[0].body).unwrap();
    assert_eq!(body, json!({ "mode": "dry-run", "batchSize": 50 }));

    let (status, headers, _) =
        pilot.send(post_as("shopping-viewer", "/growth/google-shopping", "intent=dry-run-maintenance-sync", false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert_eq!(headers[header::LOCATION], "/growth/google-shopping?queued=maintenance&total=0");
    let (_, _, html) = pilot.send(get("/growth/google-shopping?queued=maintenance&total=0", Some("shopping-viewer"))).await;
    assert!(html.contains("Maintenance dry-run found 0 candidate rows."), "{html}");

    let (status, headers, _) =
        pilot.send(post_as("shopping-viewer", "/growth/google-shopping", "intent=live-full-sync", false)).await;
    assert_eq!((status, headers[header::LOCATION].to_str().unwrap()), (StatusCode::SEE_OTHER, "/growth/google-shopping"));
    assert_eq!(
        pilot.calls_to_path(SHOPPING_API).iter().filter(|c| c.method == Method::POST).count(),
        3,
        "a live run queues nothing"
    );

    let (_, _, html) = pilot.send(get("/growth/google-shopping?job=gsj_1&queued=full-sync", Some("shopping-viewer"))).await;
    assert!(html.contains("Full sync dry-run queued as gsj_1.") && html.contains("3 of 23"), "{html}");
    assert!(html.contains(r#"surface__elevated" aria-labelledby="gs-job" data-elevation-role="entity""#), "{html}");
    assert!(html.contains("/growth/google-shopping/live?job=gsj_1"), "a running job is followed: {html}");

    let (status, _, html) = pilot
        .send(post_as("shopping-viewer", "/growth/google-shopping?limit=7", "intent=dry-run-diagnostics-refresh", false))
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.contains("Batch size is too small."), "{html}");
}

/// Platform Operations' provider connections: a Catalog provider with its page that the API says
/// is aging (its age is the API's, not worked out from the times), a stale seller channel, and a
/// section the API could only partly read.
fn provider_connections() -> Response {
    Json(json!({
        "evaluatedAt": "2026-10-31T07:05:00.000Z",
        "catalog": { "state": "available", "rows": [{
            "id": "lorcast", "provider": "lorcast", "capability": "catalog-integration", "owner": "catalog", "accountId": null,
            "credentialReadiness": "not-required", "health": "ready", "observedAt": "2026-10-31T07:04:55.000Z",
            "freshness": { "freshWithinSeconds": 15, "staleAfterSeconds": 60, "unavailableAfterSeconds": 300 },
            "freshnessState": "aging", "ageSeconds": 125,
            "destination": { "routeId": "provider-detail", "href": "/catalog/providers/lorcast" } }] },
        "channels": { "state": "partial", "rows": [{
            "id": "chc_1", "provider": "tcgplayer", "capability": "channel-connection", "owner": "channels", "accountId": "acc_9",
            "status": "paused", "credentialReadiness": "expired", "health": "failing", "observedAt": "2026-10-31T07:02:00.000Z",
            "freshness": { "freshWithinSeconds": 15, "staleAfterSeconds": 60, "unavailableAfterSeconds": 300 },
            "freshnessState": "stale", "ageSeconds": 180,
            "destination": { "routeId": "x", "href": "/account/channels/chc_1" } }] },
    }))
    .into_response()
}

/// The Catalog API's composed integrations surface (`GET /api/catalog/source-observations/
/// workbench-surfaces/{surface}?location=`): a TCGplayer context with a blocked unit, a degraded
/// provider, a rollout stop, a failed job and a partial audit projection. A location naming
/// `providerKey=down` is a read model built without the control-plane overview (its panels say
/// they are unavailable); `providerKey=broken` fails the read.
fn workbench_surface(surface: &str, query: &str, cookie: &str) -> Response {
    if !matches!(surface, "daily" | "daily/source-options" | "daily/import-preview" | "governance" | "health") {
        return refusal(
            StatusCode::NOT_FOUND,
            "invalid_workbench_surface",
            "The workbench surface must be daily, governance, or health.",
        );
    }
    let location =
        query.strip_prefix("location=").map(|l| percent_encoding::percent_decode_str(l).decode_utf8_lossy().into_owned());
    // A scope page's own address is composed for its Scope Record, as the Catalog API's
    // `catalogScopeDetailDailyLocation` does (its own tests cover the hierarchy by kind): here the
    // address's other keys, then the fixtures' product line, the scope as the expansion, its id and
    // its first edition unless the address names one. Any other location is read as sent.
    let composed = location.as_deref().and_then(|l| l.strip_prefix("/catalog/scopes/")).map(|rest| {
        let (id, query) = rest.split_once('?').unwrap_or((rest, ""));
        let decided = ["providerKey=", "unitKey=", "importScope=", "profileVersion=", "productLine", "series", "expansion"];
        let mut keys: Vec<String> =
            query.split('&').filter(|p| !p.is_empty() && !decided.iter().any(|k| p.starts_with(k))).map(str::to_owned).collect();
        keys.extend([format!("productLineName=pokemon&expansionId={id}"), format!("scopeRecordId={id}")]);
        if !query.split('&').any(|p| p.starts_with("languageCode=")) {
            keys.push("languageCode=en".into());
        }
        (id.to_owned(), format!("/catalog/integrations?{}", keys.join("&")))
    });
    let (scope, location) = match composed {
        Some((id, at)) => (Some(id), Some(at)),
        None => (None, location),
    };
    if location.as_deref().is_some_and(|l| l.contains("scopeRecordId=scp_down")) {
        return refusal(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", "The workbench surface is unavailable.");
    }
    let Some(location) = location.filter(|l| l.starts_with("/catalog/")) else {
        return refusal(
            StatusCode::BAD_REQUEST,
            "invalid_workbench_location",
            "The workbench location must be a Catalog admin path.",
        );
    };
    if location.contains("providerKey=broken") {
        return refusal(StatusCode::INTERNAL_SERVER_ERROR, "internal", "The read failed.");
    }
    if surface == "daily" {
        return daily_surface(&location, scope.as_deref());
    }
    if surface == "daily/source-options" {
        if location.contains("providerKey=nooptions") {
            return refusal(StatusCode::SERVICE_UNAVAILABLE, "provider_unavailable", "The provider options could not be read.");
        }
        return Json(source_options(true)).into_response();
    }
    if surface == "daily/import-preview" {
        return Json(import_preview(&location)).into_response();
    }
    if surface == "health" && location.starts_with("/catalog/providers/") {
        return provider_surface(&location, cookie);
    }
    let down = location.contains("providerKey=down");
    // The API resolves an `evidenceRef` against the records it loaded; here none resolves.
    let reference = location.split(['?', '&']).find_map(|p| p.strip_prefix("evidenceRef="));
    let link = |key: &str, label: &str, href: &str, kind: &str| {
        json!({ "key": key, "label": label, "href": href, "kind": kind, "summary": format!("{label} summary"),
            "redactionState": "redacted", "sourcePayloadAccess": "not-required", "profileSnapshotAccess": "not-required" })
    };
    let observation = link("obs", "Observation obs_1", "/catalog/source-observations/obs_1", "audit-event");
    let provider = link("provider", "Provider tcgplayer", "/catalog/providers/tcgplayer", "proof");
    // Without the overview there are no controls to read, which is not the same as none in force.
    let open = json!({ "controlId": "promotion", "status": "open", "severity": "info", "metricKey": "m", "message": "Open.",
        "providerKeys": [], "unitKeys": [], "nextAction": "None." });
    let controls = if down || location.contains("providerKey=scoped") {
        json!([])
    } else if location.contains("providerKey=clear") {
        json!([open])
    } else {
        json!([
                    { "controlId": "import-kill-switch", "status": "blocked", "severity": "error", "metricKey": "catalog_import_kill_switch",
                        "message": "Imports are stopped.", "providerKeys": ["tcgplayer"], "unitKeys": [], "nextAction": "Clear the stop." },
                    { "controlId": "one-piece-production-signoff-required", "status": "blocked", "severity": "error",
                        "metricKey": "catalog.integration.rollout.one_piece_production_signoff_required",
                        "message": "One Piece needs signoff.", "providerKeys": [], "unitKeys": [], "nextAction": "Record the signoff." },
                    { "controlId": "worker-lane-limited", "status": "degraded", "severity": "warning",
                        "metricKey": "catalog.integration.rollout.worker_lane_limited", "message": "Workers are lane-limited.",
                        "providerKeys": [], "unitKeys": [], "nextAction": "Check the lanes." },
                    { "controlId": "a-later-control", "status": "a-later-status", "severity": "warning", "metricKey": "later",
                        "message": "A control this page does not know.", "providerKeys": [], "unitKeys": [], "nextAction": "Look into it." },
                    open])
    };
    let stops = controls.as_array().unwrap().iter().filter(|control| control["status"] == "blocked").count();
    Json(json!({
        "readModelFailures": if down { json!(["control-plane-overview"]) } else { json!([]) },
        "catalogSyncScope": null,
        "readModel": {
            "sourceObservationReview": { "counts": { "observed": 12, "changed": 3, "promoted": 0, "rejected": 0, "blocked": 1, "eligible": 4 },
                "promotionReadyCount": 4 },
            "importJobs": { "freshness": "fresh", "activeJobCount": 2, "failedJobCount": 1 },
            "promotionPreview": { "destructiveCount": 7 },
            "healthTriage": {
                "status": if down { "unavailable" } else { "degraded" },
                "freshness": "fresh", "generatedAt": "2026-11-04T12:00:00.000Z",
                "returnToPrimaryHref": "/catalog/integrations?providerKey=tcgplayer",
                "summary": { "readyUnits": 1, "totalUnits": 2, "blockedUnits": 1, "degradedProviders": 1, "activeJobs": 2,
                    "rolloutStops": stops, "auditEntries": 1 },
                "readModels": [{ "queryKey": "provider-health", "freshness": "stale", "generatedAt": "2026-11-04T11:00:00.000Z",
                    "statusMessage": "Provider adapter transport readiness is derived separately.", "ownerMetricKey": "catalog_provider_health" }],
                "units": [{ "unitKey": "tcgplayer:pokemon:card", "providerKey": "tcgplayer", "displayName": "Pokemon singles",
                    "productDomain": "pokemon", "productForm": "card", "status": "blocked", "semanticReadiness": "blocked",
                    "credentialReadiness": "ready", "credentialReadinessState": "configured", "transportReadiness": "ready",
                    "fixtureValidationStatus": "blocked", "dryRunStatus": "blocked", "observationFacts": 12,
                    "diagnosticCounts": { "error": 2, "warning": 1, "info": 0 }, "diagnosticCodes": ["fixture_missing"],
                    "latestDiagnosticText": "Fixture coverage is missing for the set field.",
                    "affectedPrimaryAction": "observation.promote", "ownerMetricKey": "catalog_unit_readiness",
                    "nextAction": "Add fixture coverage for this ingestion unit before enabling provider pulls." }],
                "providers": [{ "providerKey": "tcgplayer", "adapterKey": "tcgplayer-catalog", "status": "degraded", "readiness": "degraded",
                    "credentialReadiness": "ready", "credentialReadinessState": "configured", "unitKeys": ["tcgplayer:pokemon:card"],
                    "apiReachability": "ready", "optionQueryHealth": "degraded", "rateLimitStatus": "ready", "payloadAcquisition": "ready",
                    "usageBudget": { "creditBalance": 40, "creditAllowance": 100, "creditUnit": "credits", "readiness": "degraded",
                        "freshness": "stale", "observedAt": "2026-11-04T11:30:00.000Z", "lagCategory": "beyond-provider-window",
                        "diagnosticCode": "usage_stale", "diagnostic": "Usage is older than its window.", "estimatedCalls": 12,
                        "estimatedScope": "one set" },
                    "countSpend": [{ "debitId": "d1", "quoteId": "q1", "kind": "cards", "credits": 1, "outcome": "complete",
                        "debitedAt": "2026-11-04T10:00:00.000Z", "observedAt": "2026-11-04T10:05:00.000Z", "expiresAt": null }],
                    "diagnosticCodes": [], "latestDiagnosticText": null, "ownerMetricKey": "catalog_provider_option_queries",
                    "nextAction": "Refresh provider option queries." }],
                "rolloutControls": controls,
                "recentJobs": [{ "jobId": "job_9", "providerKey": "tcgplayer", "unitKey": null, "operatorStatus": "Failed",
                    "phase": "failed", "progressLabel": "3/10 work units", "summary": "Pull stopped at page 3.",
                    "ownerMetricKey": "catalog_import_jobs", "nextAction": "Open the durable job evidence." }],
                "auditPreview": { "generatedAt": null, "projectionStatus": "partial", "statusMessage": "Some lifecycle events are missing.",
                    "entries": [{ "eventId": "evt_1", "occurredAt": "2026-11-04T09:00:00.000Z", "eventName": "profile-activated",
                        "category": "activation", "providerKey": "tcgplayer", "unitKey": null, "summary": "Profile 3 activated." }] }
            },
            "governanceControls": {
                "status": "blocked", "freshness": "fresh", "generatedAt": "2026-11-04T12:00:00.000Z",
                "returnToPrimaryHref": "/catalog/integrations?providerKey=tcgplayer", "auditEvidenceUrl": "/catalog/integrations/health",
                "summary": { "activeRolloutStops": 1, "deniedCommands": 2, "blockedCommands": 3, "degradedSignals": 1, "alertCount": 4,
                    "deletionEvidenceCount": 1 },
                "rolloutMode": { "label": "Staged rollout", "state": "stopped", "rolloutEnabled": true, "workerState": "paused",
                    "providerEmergencyStopCount": 1, "importKillSwitchActive": true, "promotionKillSwitchActive": false,
                    "reapplyKillSwitchActive": false },
                "controls": [{ "controlId": "import-kill-switch", "kind": "import-kill-switch", "label": "Import kill switch",
                    "status": "blocked", "metricKey": "catalog_import_kill_switch", "evidenceUrl": "/catalog/integrations/health",
                    "commandKeys": [], "blockers": ["kill-switch-active", "kill-switch-active", "permission-denied"],
                    "providerKeys": ["tcgplayer"], "unitKeys": [], "message": "Imports are stopped." }],
                "rbacMatrix": [{ "actionKey": "provider-import.start", "requiredPermission": "catalog.manage",
                    "routePattern": "/catalog/integrations", "state": "denied", "blockers": ["permission-denied"],
                    "confirmationRequired": true, "destructive": false, "deniedCopy": "Ask for catalog.manage." }],
                "observability": { "status": "degraded", "generatedAt": null, "signals": [{ "key": "job-failure-rate", "label": "Job failure rate",
                    "status": "degraded", "value": "12%", "threshold": "5%", "ownerMetricKey": "catalog_job_failures",
                    "evidenceUrl": "/catalog/integrations/health", "stale": true,
                    "alertLinks": [{ "label": "Failure alert",
                        "href": "https://grafana.chasesets.com/d/chase-sets-catalog-control-plane/jobs" }],
                    "runbookLinks": [{ "label": "Runbook",
                        "href": "https://github.com/chase-sets/chase-sets/blob/main/docs/runbooks/catalog-jobs.md" }] }] },
                "legacyRemovalEvidence": { "status": "removed", "requiredDisposition": "complete-removal",
                    "removedSurfaces": ["raw-json"], "forbiddenSupportPaths": [], "launchBlockerIfPresent": ["raw-json"],
                    "evidence": [{ "key": "raw-json", "label": "Raw JSON editor", "status": "removed",
                        "evidenceUrl": "/catalog/integrations/health", "detail": "Deleted." }] }
            },
            "auditEvidence": {
                "selection": match reference {
                    Some(r) => json!({ "reference": r, "state": "no-associated-evidence", "deepLinkOpen": false }),
                    None => json!({ "reference": null, "state": "not-requested", "deepLinkOpen": false }),
                },
                "status": if down { "unavailable" } else { "partial" }, "freshness": "fresh", "generatedAt": "2026-11-04T12:00:00.000Z",
                "returnToPrimaryHref": "/catalog/integrations?providerKey=tcgplayer",
                "summary": { "timelineEvents": 1, "redactedEvidenceLinks": 2, "partialProjectionCount": 1 },
                "filters": [{ "key": "provider", "label": "Provider", "value": "tcgplayer", "options": ["tcgplayer", "lorcast"], "active": true },
                    { "key": "job", "label": "Job", "value": null, "options": [], "active": false }],
                "projectionState": { "queryKey": "audit-evidence-timeline", "freshness": "fresh", "generatedAt": null,
                    "statusMessage": "Audit evidence timeline projection is unavailable.", "missingProjection": down, "partialProjection": !down },
                "redactionPolicy": { "sourcePayloadAccess": "not-required", "profileSnapshotAccess": "not-required",
                    "unsafeEvidenceBlocked": true, "governedDataClasses": [], "forbiddenEvidenceRequests": ["raw-payload"],
                    "summary": "Normal review uses redacted summaries." },
                "timeline": if reference.is_some() { json!([]) } else { json!([{ "eventId": "evt_1", "occurredAt": "2026-11-04T09:00:00.000Z", "eventName": "promotion-applied",
                    "category": "promotion", "actorLabel": "operator scope", "targetType": "source-observation", "targetId": "obs_1",
                    "providerKey": "tcgplayer", "unitKey": null, "profileVersion": null, "jobId": null, "observationId": "obs_1",
                    "catalogItemId": null, "summary": "Promoted to the Catalog.", "diagnosticCodes": [], "redactionState": "redacted",
                    "evidenceLinks": [observation.clone()] }]) },
                "evidenceLinks": if reference.is_some() { json!([]) } else { json!([observation, provider]) }
            }
        }
    }))
    .into_response()
}

/// The Catalog API's composed daily surface (`workbench-surfaces/daily?location=`): a Pokemon
/// card scope with one eligible unit and one blocked one, a failed job to retry, a page of 25 of 30
/// observations to review (one observed, one promoted), a merge candidate, a degraded provider
/// transport, and the defer and reject commands open. `providerKey=stopped` is a context behind
/// the import kill switch, with nothing to review; its location's `section` is the route's. A
/// `scope` is the Scope Record a scope page's address was composed for.
fn daily_surface(location: &str, scope: Option<&str>) -> Response {
    // The scopes list's address: the API reads the all-scopes alias review in with the timeline its
    // `evidenceRef` resolves. Here the surface for `scope/scp_down` cannot be read.
    let landing = location.starts_with("/catalog/scopes?");
    if landing && location.contains("evidenceRef=scope%2Fscp_down") {
        return refusal(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", "The workbench surface is unavailable.");
    }
    let stopped = location.contains("providerKey=stopped");
    let section = location.split(['?', '&']).find_map(|p| p.strip_prefix("section=")).unwrap_or_default();
    let status_filter = location.split(['?', '&']).find_map(|p| p.strip_prefix("filter.status="));
    let rows = if stopped {
        json!([])
    } else {
        json!([
            { "observationId": "obs_1", "providerKey": "tcgplayer", "externalKey": "sv1-001", "displayName": "Sprigatito",
              "status": "changed", "sourceUpdatedAt": null, "changedAt": "2026-11-04T09:00:00.000Z",
              "factSummaryPreview": ["number 001", "rarity common"], "payloadSummary": "12 fields", "redactionSummary": "no secrets",
              "duplicateCount": 1, "promotionReadiness": { "state": "eligible", "blockers": [] }, "actions": [] },
            { "observationId": "obs_2", "providerKey": "tcgplayer", "externalKey": "sv1-002", "displayName": "Floragato",
              "status": "promoted", "sourceUpdatedAt": "2026-11-03T09:00:00.000Z", "changedAt": "2026-11-03T09:00:00.000Z",
              "factSummaryPreview": [], "payloadSummary": "11 fields", "redactionSummary": "no secrets",
              "duplicateCount": 0, "promotionReadiness": { "state": "blocked", "blockers": ["promotion-conflict"] },
              "actions": [{ "key": "observation.reapply", "state": "available", "blockers": [] },
                  { "key": "observation.replay", "state": "blocked", "blockers": ["source-profile-retired"] }] }
        ])
    };
    // Built apart from the surface below so one `json!` stays inside the macro's recursion limit.
    // The alias review's narrowing is parsed from the location, as the API's route context is.
    let param = |key: &str| {
        let raw = location.split(['?', '&']).find_map(|p| p.strip_prefix(key)?.strip_prefix('='))?;
        Some(percent_encoding::percent_decode_str(raw).decode_utf8_lossy().into_owned())
    };
    let statuses: Vec<String> =
        param("reviewStatuses").map(|s| s.split(',').filter(|s| !s.is_empty()).map(str::to_owned).collect()).unwrap_or_default();
    let context = json!({
        "routeContext": { "section": section, "providerKey": "tcgplayer", "unitKey": "tcgplayer:pokemon:card",
            "scope": { "languageCode": "en", "expansionId": "sv1", "expansionName": "Scarlet & Violet" },
            "importScope": "en:sv1", "profileVersion": null, "aliasType": param("aliasType"), "reviewStatuses": statuses,
            "targetKind": param("targetKind"), "targetId": param("targetId") },
        "providerScope": { "providers": [
            { "providerKey": "lorcast", "displayName": "Lorcast", "units": [
                { "unitKey": "lorcast:pokemon:card", "productDomain": "pokemon", "productForm": "card", "activeProfile": null }] },
            { "providerKey": "tcgplayer", "displayName": "TCGplayer", "units": [
                { "unitKey": "tcgplayer:pokemon:card", "productDomain": "pokemon", "productForm": "card",
                  "activeProfile": { "profileVersion": "3" } },
                { "unitKey": "tcgplayer:pokemon:sealed", "productDomain": "pokemon", "productForm": "sealed", "activeProfile": null }] }
        ] },
        "sourceOptions": source_options(false),
        "sourceScopeWorkset": workset(stopped, location.contains("unitPreview=open"))
    });
    let mut surface = json!({
        "readModelFailures": [],
        "catalogSyncScope": { "scopeVersion": "catalog-sync-scope-v2", "productDomain": "pokemon", "productForm": "card",
            "languageCode": "en", "reference": { "kind": "expansion", "scopeRecordId": "sr_sv1" },
            "providerParticipation": { "requiredUnitKeys": [], "selectedUnitKeys": ["tcgplayer:pokemon:card"], "excludedUnitKeys": [] } },
        "readModel": {
            "readiness": {
                "freshness": "fresh",
                "blockers": if stopped { json!(["kill-switch-active"]) } else { json!([]) },
                "providerTransport": ["throttle"],
                "rolloutEnabled": !stopped, "rbacAllowed": true
            },
            "catalogSync": {
                "status": if stopped { "blocked" } else { "ready" },
                "scope": { "productDomain": "pokemon", "productForm": "card", "languageCode": "en",
                    "reference": { "kind": "expansion", "scopeRecordId": "sr_sv1" }, "label": "Pokemon cards, Scarlet & Violet",
                    "hasConcreteScope": true },
                "preview": { "status": "ready", "startAllowed": true, "explanation": "Pull the selected units for this set.",
                    "estimate": { "totalEstimatedRequestCount": 40, "estimateReason": null,
                        "creditConsumingProviders": [{ "providerKey": "tcgplayer", "displayName": "TCGplayer" }] },
                    "units": [
                        { "providerKey": "tcgplayer", "unitKey": "tcgplayer:pokemon:card", "displayName": "Pokemon singles",
                          "profileVersion": "3", "role": "primary", "requirement": "optional", "selected": true,
                          "eligibility": "eligible", "blockers": [] },
                        { "providerKey": "lorcast", "unitKey": "lorcast:pokemon:card", "displayName": "Lorcast cards",
                          "profileVersion": null, "role": "supplemental", "requirement": "optional", "selected": false,
                          "eligibility": "ineligible", "blockers": [{ "code": "active-profile-missing", "message": "No active profile." }] }
                    ] },
                "action": { "key": "scope.sync", "state": if stopped { "blocked" } else { "available" },
                    "blockers": if stopped { json!(["kill-switch-active"]) } else { json!([]) } }
            },
            "importJobs": { "freshness": "fresh", "activeJobCount": 1, "failedJobCount": 1,
                "selectedScope": { "readiness": { "adapterReadiness": "ready", "credentialReadiness": "not-required" } }, "jobs": [{
                "jobId": "job_1", "state": "failed", "operatorStatus": "failed", "summary": "Pull stopped at page 3.",
                "completed": 3, "total": 10, "progressPercent": 30, "unitKey": "tcgplayer:pokemon:card", "providerKey": "tcgplayer",
                "importScope": "sv1", "profileVersion": "3", "profileSnapshot": { "profileKey": "tcgplayer-cards", "profileVersion": "3" },
                "scopeMatchesRoute": true, "createdAt": "2026-11-04T08:00:00.000Z", "startedAt": "2026-11-04T08:01:00.000Z",
                "failureGroups": [{ "key": "transport", "label": "Transport", "count": 2, "severity": "error" }],
                "retryAvailable": true, "resumeAvailable": false, "cancelAvailable": true,
                "sourceObservationReviewHref": "/catalog/integrations?providerKey=tcgplayer&importJobId=job_1",
                "auditEvidenceUrl": "/catalog/integrations/health",
                "result": { "usage": { "actualRequestCount": 12, "pageCount": 3, "cacheHitCount": 4, "cacheMissCount": 8 } },
                "blockers": [] }] },
            "sourceObservationReview": {
                "freshness": "fresh",
                "counts": { "observed": 12, "changed": 3, "promoted": 14, "rejected": 1, "blocked": 1, "eligible": 4 },
                "promotionReadyCount": if stopped { 0 } else { 4 },
                "filters": [{ "key": "status", "label": "Status", "value": status_filter, "serverApplied": true },
                    { "key": "setId", "label": "Set", "value": "sv1", "serverApplied": true }],
                "pagination": { "limit": 25, "offset": 0, "total": if stopped { 0 } else { 30 } },
                "rows": rows
            },
            "mergeCandidateReview": { "freshness": "fresh", "counts": { "total": 1, "ready": 1, "conflict": 0 }, "rows": [{
                "candidateId": "cand_1", "identityFingerprint": "pokemon:sv1:001", "identityLabel": "Sprigatito 001",
                "sourceCount": 2, "sources": [{ "providerKey": "tcgplayer", "observationId": "obs_1", "externalKey": null }],
                "status": "ready", "conflicts": { "blocking": 0, "warnings": 1 },
                "promoteReadiness": { "state": "ready", "blockers": [] }, "proposedMapping": { "promotionIntent": "create" },
                "actions": [{ "key": "candidate.promote", "state": "available", "blockers": [] },
                    { "key": "candidate.ignore", "state": "available", "blockers": [] },
                    { "key": "candidate.defer", "state": "blocked", "blockers": ["source-projection-stale"] },
                    { "key": "candidate.split", "state": "available", "blockers": [], "commandPreview": {
                        "commandKind": "catalog-merge-candidate-split",
                        "body": { "reason": "Split from the scope-first Catalog sync workbench.", "expectedVersion": 4,
                            "splitObservationIds": ["obs_2"] } } }],
                "editForm": { "state": "available", "blockers": [], "candidateVersion": 4,
                    "promotionIntent": "create-catalog-item", "catalogItemId": null, "productIds": ["prd_1"],
                    "editableFacts": [{ "key": "name", "fieldPath": "catalogItem.name", "label": "name", "value": "Sprigatito" },
                        { "key": "rarity", "fieldPath": "catalogItem.rarity", "label": "rarity", "value": "Common" }],
                    "externalCatalogItemReferences": [{ "index": 0, "label": "tcgplayer:111" }],
                    "externalProductReferences": [] } }] },
            "promotionPreview": promotion_preview(location),
            "promotionResult": null,
            "actions": [{ "key": "observation.defer", "state": "available", "blockers": [] },
                { "key": "observation.reject", "state": "available", "blockers": [] },
                { "key": "observation.reapply", "state": "available", "blockers": [] },
                { "key": "observation.replay", "state": "available", "blockers": [] }]
        }
    });
    // `creditUnits=first` is a set whose Scrydex unit was never imported beside a free one, and `creditUnits=only`
    // one with nothing else to sync: a sync of the set is refused for it, so the read leaves it unselected.
    if location.contains("creditUnits=") {
        let sync = &mut surface["readModel"]["catalogSync"];
        sync["preview"]["estimate"]["creditConsumingProviders"] = json!([]);
        let scrydex = json!({ "providerKey": "scrydex", "unitKey": "scrydex:pokemon:card", "displayName": "Scrydex cards",
            "profileVersion": "2", "role": "supplementary", "requirement": "optional", "selected": false,
            "needsCreditLimit": true, "eligibility": "eligible", "blockers": [] });
        if location.contains("creditUnits=only") {
            sync["preview"]["units"] = json!([scrydex]);
            sync["action"] = json!({ "key": "scope.sync", "state": "blocked", "blockers": ["unit-selection-required"] });
        } else {
            sync["preview"]["units"].as_array_mut().unwrap().push(scrydex);
        }
    }
    // The candidate's detail sheet's lines (set apart, as one `json!` holding them passes its recursion limit).
    let candidate = &mut surface["readModel"]["mergeCandidateReview"]["rows"][0];
    candidate["conflicts"]["messages"] = json!(["Rarity differs between sources."]);
    candidate["proposedMapping"] = json!({ "promotionIntent": "create-catalog-item", "catalogItemId": null, "productIds": ["prd_1"],
        "externalCatalogItemReferences": ["tcgplayer:111"], "externalProductReferences": [] });
    candidate["sourceComparison"] = json!([{ "fieldPath": "catalogItem.name", "value": "Sprigatito", "providerKey": "tcgplayer",
        "observationId": "obs_1", "confidence": "exact" }]);
    candidate["fieldProvenance"] = json!([{ "fieldPath": "catalogItem.name", "providerKey": "tcgplayer",
        "sourceProfileVersion": "sv-2026", "confidence": "exact", "evidenceSummary": "name" }]);
    candidate["proposedFacts"] = json!([{ "key": "name", "value": "Sprigatito" }]);
    // `candidateConflicts=blocking` is a read whose candidate has a blocking conflict to resolve, its
    // promote blocked by it alone; `candidateConflicts=stale` one whose promote a stale projection
    // blocks as well.
    if location.contains("candidateConflicts=") {
        let stale = location.contains("candidateConflicts=stale");
        candidate["status"] = json!(if stale { "stale" } else { "has-conflicts" });
        candidate["conflicts"]["blocking"] = json!(1);
        candidate["conflicts"]["blockingConflicts"] = json!([{
            "code": "rarity-mismatch", "message": "Rarity differs between sources.", "fieldPath": "catalogItem.rarity",
            "existingValueDisplay": "Ultra Rare", "proposedValueDisplay": "Double Rare",
            "existingValueJson": "\"Ultra Rare\"", "proposedValueJson": "\"Double Rare\"",
            "observationIds": ["obs_1", "obs_2"] }]);
        let blockers =
            if stale { json!(["promotion-conflict", "source-projection-stale"]) } else { json!(["promotion-conflict"]) };
        candidate["promoteReadiness"] = json!({ "state": if stale { "stale" } else { "blocked" }, "blockers": blockers });
        candidate["actions"][0] = json!({ "key": "candidate.promote", "state": "blocked", "blockers": blockers,
            "commandPreview": { "commandKind": "promote-catalog-merge-candidate",
                "body": { "reason": "Promote from the scope-first Catalog sync workbench.", "expectedVersion": 4 } } });
    }
    candidate["actions"][3]["commandPreview"]["provenance"] =
        json!({ "membership": [{ "observationId": "obs_1" }, { "observationId": "obs_2" }], "externalProductReferences": [] });
    // A scope page's journey is its Scope Record's: its Catalog sync names the scope.
    if let Some(id) = scope {
        surface["readModel"]["catalogSync"]["scope"]["reference"] = json!({ "kind": "expansion", "scopeRecordId": id });
    }
    // `candidatePromote=versioned` is a read that offers a candidate's promote with the version it
    // read (the stand-in's other rows have none to offer).
    if location.contains("candidatePromote=versioned") {
        surface["readModel"]["mergeCandidateReview"]["rows"][0]["actions"][0]["commandPreview"] = json!({
            "commandKind": "promote-catalog-merge-candidate",
            "body": { "reason": "Promote from the scope-first Catalog sync workbench.", "expectedVersion": 4 } });
    }
    // The read builds the promotion's selection and confirmation; `providerKey=legacy` is a read
    // that does not offer the promotion.
    if !location.contains("providerKey=legacy") {
        let actions = surface["readModel"]["actions"].as_array_mut().expect("the actions are a list");
        actions.push(json!({ "key": "observation.promote", "state": "available", "blockers": [],
            "commandPreview": promotion_descriptor("tcgplayer:pokemon:card") }));
    }
    let serde_json::Value::Object(context) = context else { unreachable!("the context is an object") };
    surface["readModel"].as_object_mut().expect("the read model is an object").extend(context);
    // A scope page's own surface names its Scope Record and the job its address does, its job's
    // import scope is the TCGplayer unit's, and its health triage is the scope's members'.
    if let Some(id) = scope {
        let model = &mut surface["readModel"];
        model["routeContext"]["scopeRecordId"] = json!(id);
        model["routeContext"]["jobId"] = json!(param("jobId"));
        model["importJobs"]["jobs"][0]["importScope"] = json!("en:sv1");
        model["healthTriage"] = scope_health_json();
    }
    // What the API works out for this read (`flow`, `dailyStatus`, the review's links): it opens
    // on the section's stage, else Review (there are changes); a stop blocks Run sync and is the
    // governance banner; the throttled transport is a degraded health banner.
    let open = match section {
        "import-jobs" | "provider-scope-selection" | "readiness" => "run-sync",
        "promotion-preview" | "promotion-result" => "create-items",
        _ => "review-changes",
    };
    let order = ["run-sync", "review-changes", "create-items"];
    let at = |key: &str| order.iter().position(|k| *k == key);
    let stages: Vec<Value> = order
        .iter()
        .map(|key| {
            let state = if *key == "run-sync" && stopped {
                "blocked"
            } else if *key == open {
                "current"
            } else if at(key) < at(open) {
                "complete"
            } else {
                "upcoming"
            };
            json!({ "key": key, "state": state })
        })
        .collect();
    surface["readModel"]["flow"] = json!({ "openStage": open, "openStageWithHeldPreview": open, "stages": stages });
    surface["readModel"]["dailyStatus"] =
        json!({ "governance": if stopped { Some("stopped") } else { None }, "health": "degraded" });
    let kept: Vec<&str> = location
        .split_once('?')
        .map_or("", |(_, q)| q)
        .split('&')
        .filter(|p| !p.is_empty() && !["filter.status=", "reviewOffset=", "section=", "status="].iter().any(|k| p.starts_with(k)))
        .collect();
    let daily =
        |extra: &[&str]| format!("/catalog/integrations?{}", kept.iter().chain(extra).copied().collect::<Vec<_>>().join("&"));
    let review = &mut surface["readModel"]["sourceObservationReview"];
    review["statusFilters"] = json!([
        { "value": "all", "count": 30, "href": daily(&[]) },
        { "value": "observed", "count": 12, "href": daily(&["filter.status=observed"]) },
        { "value": "eligible", "count": 4, "href": daily(&["filter.status=eligible"]) },
        { "value": "promoted", "count": 14, "href": daily(&["filter.status=promoted"]) },
        { "value": "rejected", "count": 1, "href": daily(&["filter.status=rejected"]) }
    ]);
    if !stopped {
        review["pagination"]["previousHref"] = Value::Null;
        review["pagination"]["nextHref"] = json!(daily(&["reviewOffset=25", "section=source-observation-review"]));
    }
    // An evidence reference the address names: the scope's own and its candidate resolve, as the
    // API's membership check finds them; any other is not associated.
    if let Some(reference) = location.split(['?', '&']).find_map(|p| p.strip_prefix("evidenceRef=")) {
        let reference = percent_encoding::percent_decode_str(reference).decode_utf8_lossy().into_owned();
        let resolved = scope.is_some_and(|id| reference == format!("scope/{id}")) || reference == "candidate/cand_1";
        surface["readModel"]["auditEvidence"] = json!({
            "selection": { "reference": reference,
                "state": if resolved { "resolved" } else { "no-associated-evidence" }, "deepLinkOpen": resolved },
            "status": "ready", "freshness": "fresh",
            "summary": { "timelineEvents": 1, "redactedEvidenceLinks": 0, "partialProjectionCount": 0 },
            "filters": [], "projectionState": { "queryKey": "audit-evidence-timeline", "generatedAt": null, "statusMessage": "Ready." },
            "redactionPolicy": { "sourcePayloadAccess": "not-required", "profileSnapshotAccess": "not-required",
                "forbiddenEvidenceRequests": [], "summary": "Normal review uses redacted summaries." },
            "timeline": if resolved { json!([{ "eventId": "evt_c", "occurredAt": "2026-11-04T09:00:00.000Z",
                "eventName": "candidate-reviewed", "category": "promotion", "actorLabel": "operator", "targetType": "source-observation",
                "targetId": "obs_1", "providerKey": "tcgplayer", "summary": "Candidate cand_1 reviewed.", "diagnosticCodes": [],
                "redactionState": "redacted", "evidenceLinks": [] }]) } else { json!([]) },
            "evidenceLinks": []
        });
    }
    if landing && location.contains("evidenceRef=") {
        surface["aliasReview"] = all_scopes_alias_review_json();
    }
    Json(surface).into_response()
}

/// A scope page's health triage as the API composes it: the workset's TCGplayer unit and its
/// failed job, then a Lorcast unit and a job of another scope the page is not to draw, and the
/// read models the scope's provenance names beside one it does not.
fn scope_health_json() -> Value {
    let read_model = |key: &str, message: &str| {
        json!({ "queryKey": key, "freshness": "fresh", "generatedAt": "2026-11-04T12:00:00.000Z", "statusMessage": message,
            "ownerMetricKey": format!("metric_{key}") })
    };
    let unit = |key: &str, provider: &str| {
        json!({ "unitKey": key, "providerKey": provider, "displayName": key, "productDomain": "pokemon", "productForm": "card",
            "ingestionPurpose": "catalog-facts", "profileVersion": "3", "status": "blocked", "semanticReadiness": "blocked",
            "credentialReadiness": "ready", "credentialReadinessState": "configured", "transportReadiness": "ready",
            "fixtureValidationStatus": "blocked", "dryRunStatus": "blocked", "observationFacts": 12,
            "diagnosticCounts": { "error": 2, "warning": 1, "info": 0 }, "diagnosticCodes": ["fixture_missing"],
            "latestDiagnosticText": "Fixture coverage is missing for the set field.",
            "affectedPrimaryAction": "observation.promote", "ownerMetricKey": "catalog_unit_readiness",
            "nextAction": "Add fixture coverage for this ingestion unit." })
    };
    let job = |id: &str| {
        json!({ "jobId": id, "providerKey": "tcgplayer", "unitKey": "tcgplayer:pokemon:card", "operatorStatus": "Failed",
            "phase": "failed", "progressLabel": "3/10 work units", "summary": "Pull stopped at page 3.",
            "ownerMetricKey": "catalog_import_jobs", "nextAction": "Retry the failed pages." })
    };
    json!({ "status": "degraded", "freshness": "fresh", "generatedAt": "2026-11-04T12:00:00.000Z",
        "returnToPrimaryHref": "/catalog/integrations", "summary": {},
        "readModels": [read_model("integration-health-summary", "Unit readiness comes from the overview."),
            read_model("import-job-progress-summary", "Job progress comes from durable jobs."),
            read_model("audit-evidence-timeline", "Audit projection is partial.")],
        "providers": [], "rolloutControls": [], "auditPreview": { "projectionStatus": "ready", "statusMessage": "", "entries": [] },
        "units": [unit("tcgplayer:pokemon:card", "tcgplayer"), unit("lorcast:pokemon:card", "lorcast")],
        "recentJobs": [job("job_1"), job("job_other")] })
}

/// The daily surface's source options for TCGplayer cards: Language, then Expansion under it
/// (its English sets and one Japanese), and a Rarity kind no route field takes. `populated` is the
/// deferred read; without it, the skeleton the surface carries (the kinds and empty pages). Each
/// carries the scope selects the Catalog API works out for the location's English Scarlet & Violet:
/// the expansions narrowed to English, and without the populated read only what is chosen.
fn source_options(populated: bool) -> Value {
    let items = |list: Value| if populated { list } else { json!([]) };
    let page = |kind: &str, name: &str, scope: &str, list: Value, refresh: bool| {
        json!({ "queryKind": kind, "displayName": name, "scope": scope, "state": if populated { "cached" } else { "not-requested" },
            "actionState": "available", "degraded": false, "request": { "providerKey": "tcgplayer" },
            "page": { "count": list.as_array().map_or(0, Vec::len) }, "cache": { "diagnostics": [] }, "items": items(list),
            "refreshHref": refresh.then_some("/api/catalog/source-observations/integration-options?forceRefresh=true") })
    };
    let option = |value: &str, label: &str, parent: Option<&str>| json!({ "value": value, "label": label, "description": null, "parentValue": parent });
    let (languages, expansions) = if populated {
        (
            json!([option("en", "English", None), option("ja", "Japanese", None)]),
            json!([option("sv1", "Scarlet & Violet", Some("en")), option("sv2", "Paldea Evolved", Some("en"))]),
        )
    } else {
        (json!([option("en", "en", None)]), json!([option("sv1", "sv1", None)]))
    };
    let guided_fields = json!([
        { "queryKind": "languages", "scope": "language", "label": "Language", "fieldName": "languageCode",
          "labelFieldName": null, "options": languages, "selectedValue": "en", "selectedLabel": if populated { "English" } else { "en" },
          "parentMissing": false, "parentScope": null, "parentDiagnostic": null },
        { "queryKind": "expansions", "scope": "expansion", "label": "Expansion", "fieldName": "expansionId",
          "labelFieldName": "expansionName", "options": expansions, "selectedValue": "sv1", "selectedLabel": "Scarlet & Violet",
          "parentMissing": false, "parentScope": "language", "parentDiagnostic": null }
    ]);
    json!({
        "status": if populated { "ready" } else { "unavailable" },
        "guidedFields": guided_fields,
        "freeTextApplicable": false,
        "contextSummary": "tcgplayer · tcgplayer:pokemon:card · en/sv1",
        "summary": { "declaredKinds": 3, "loadedPages": if populated { 3 } else { 0 }, "availableOptions": if populated { 5 } else { 0 } },
        "optionKinds": [
            { "queryKind": "languages", "scope": "language", "parentScope": null, "parent": { "scope": null, "missing": false } },
            { "queryKind": "expansions", "scope": "expansion", "parentScope": "language",
              "parent": { "scope": "language", "selectedValue": "en", "missing": false } },
            { "queryKind": "rarities", "scope": "rarity", "parentScope": null, "parent": { "scope": null, "missing": false } }
        ],
        "pages": [
            page("languages", "Language", "language", json!([{ "value": "en", "label": "English" }, { "value": "ja", "label": "Japanese" }]), false),
            page("expansions", "Expansion", "expansion", json!([
                { "value": "sv1", "label": "Scarlet & Violet", "parentValue": "en" },
                { "value": "sv2", "label": "Paldea Evolved", "parentValue": "en" },
                { "value": "sv1a", "label": "Triplet Beat", "parentValue": "ja" }
            ]), true),
            page("rarities", "Rarity", "rarity", json!([]), false)
        ],
        "refresh": { "state": "available", "refreshAllHref": "/api/catalog/source-observations/integration-options?forceRefresh=true" }
    })
}

/// The import preflight the Catalog API answers for a daily location: two TCGplayer targets planned
/// bulk-first; `providerKey=slow` is a provider past the API's deadline, and `providerKey=nopreview`
/// a location the API plans no preflight for.
fn import_preview(location: &str) -> Value {
    if location.contains("providerKey=slow") {
        return json!({ "status": "unavailable" });
    }
    if location.contains("providerKey=nopreview") {
        return Value::Null;
    }
    let target = |id: &str, plan: &str, payloads: u64| {
        json!({ "targetId": id, "name": id, "languageCode": "en", "scopeKey": "en:sv1", "planKey": plan,
            "estimatedPayloads": payloads, "transportSteps": ["catalog-page", "price-page"], "usageEstimate": null })
    };
    json!({
        "status": "ready",
        "preview": { "action": "import", "providerKey": "tcgplayer",
            "scope": { "provider": "tcgplayer", "ingestionUnitKey": "tcgplayer:pokemon:card", "language": "en", "setId": "sv1" },
            "profileSnapshot": null, "targetCount": 2,
            "targets": [target("t1", "plan-cards", 120), target("t2", "plan-prices", 30)] },
        "usageSummary": { "requestStrategy": "bulk-first", "estimateState": "estimated", "estimatedRequestCount": 6,
            "estimateReason": null, "usageCheckState": "checked", "pageSize": 100, "selectedFields": ["name", "number"],
            "perRecordFallbackReason": null, "creditDiagnostic": null, "degradedDiagnostic": "Prices lag by an hour." }
    })
}

/// The Catalog sync run `run_1`: partial, one provider child completed and one failed.
fn sync_run() -> Response {
    Json(json!({ "syncRunId": "run_1", "status": "partial",
        "progress": { "childJobs": { "total": 2, "queued": 0, "running": 0, "completed": 1, "partial": 0, "failed": 1,
            "cancelled": 0, "stale": 0 }, "providerTargets": { "completed": 1, "total": 2 } },
        "childJobs": [
            { "providerKey": "tcgplayer", "unitKey": "tcgplayer:pokemon:card", "displayName": "Pokemon singles",
              "childJobId": "job_5", "status": "completed", "syncRunLinkState": "reused-settled-child-job", "errorMessage": null },
            { "providerKey": "lorcast", "unitKey": "lorcast:pokemon:card", "displayName": "Lorcast cards",
              "childJobId": null, "status": "failed", "syncRunLinkState": "child-enqueue-failed", "errorMessage": "No profile." }
        ] }))
    .into_response()
}

/// The scope's durable sync state for the daily surface's scope: one unit settled, one failed with
/// its last job; any other scope has none, and one without a scope is refused.
fn scope_sync_state(sent: &Value) -> Response {
    let scope = &sent["scope"];
    if scope.is_null() {
        return refusal(StatusCode::BAD_REQUEST, "invalid_scope", "Catalog sync scope is invalid.");
    }
    let items = if scope["reference"]["scopeRecordId"] == "sr_sv1" {
        json!([
            { "providerKey": "tcgplayer", "unitKey": "tcgplayer:pokemon:card", "displayName": "Pokemon singles", "role": "primary",
              "requirement": "optional", "state": "settled", "lastSyncRunId": "run_1", "lastJobId": "job_5",
              "observedCount": 40, "changedCount": 3, "lastCompletedAt": "2026-11-04T09:00:00.000Z", "updatedAt": "2026-11-04T09:00:00.000Z" },
            { "providerKey": "lorcast", "unitKey": "lorcast:pokemon:card", "displayName": "Lorcast cards", "role": "supplemental",
              "requirement": "optional", "state": "failed", "lastSyncRunId": "run_1", "lastJobId": "job_7",
              "observedCount": null, "changedCount": null, "lastCompletedAt": null, "updatedAt": "2026-11-04T09:00:00.000Z" }
        ])
    } else {
        json!([])
    };
    let total = items.as_array().map_or(0, Vec::len);
    Json(json!({ "items": items, "total": total, "count": total })).into_response()
}
/// The daily workbench's commands: a sync with no unit selected is refused, as is a job the API
/// no longer has (`job_gone`) and a reject without a reason; the rest are queued.
fn daily_command(method: &Method, path: &str, body: &str) -> Option<Response> {
    let rest = path.strip_prefix("/api/catalog/source-observations")?;
    if *method == Method::GET && rest == "/catalog-sync-scope/runs/run_1" {
        return Some(sync_run());
    }
    if *method != Method::POST {
        return None;
    }
    let sent: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    let answer = match rest {
        "/catalog-sync-scope/runs" => {
            let selected = &sent["scope"]["providerParticipation"]["selectedUnitKeys"];
            if selected.as_array().is_none_or(Vec::is_empty) {
                refusal(StatusCode::BAD_REQUEST, "invalid_scope", "Select at least one provider unit to sync.")
            } else if selected.to_string().contains("scrydex:") {
                refusal(StatusCode::CONFLICT, "credit_limit_required", "Preview a scope sync batch to import them.")
            } else {
                let receipt = percent_encoding::utf8_percent_encode(RECEIPT, percent_encoding::NON_ALPHANUMERIC).to_string();
                let headers = [("chase-sets-commit-position", "42".to_owned()), ("chase-sets-commit-receipt", receipt)];
                (StatusCode::ACCEPTED, headers, Json(json!({ "syncRunId": "run_1", "status": "queued" }))).into_response()
            }
        }
        "/catalog-sync-scope/state" => scope_sync_state(&sent),
        // A bulk defer or reject needs observations or a scope (the API's `selection_required`).
        "/bulk-defer/jobs" | "/bulk-reject/jobs"
            if sent["observationIds"]
                .as_array()
                .is_none_or(|ids| ids.iter().all(|id| id.as_str().is_none_or(|id| id.trim().is_empty())))
                && sent["scope"].is_null() =>
        {
            if rest == "/bulk-reject/jobs" && sent["reason"].as_str().is_none_or(str::is_empty) {
                refusal(StatusCode::BAD_REQUEST, "reason_required", "A reason is required to reject observations.")
            } else {
                refusal(
                    StatusCode::BAD_REQUEST,
                    "selection_required",
                    "Bulk review requires selected observations or an explicit review scope.",
                )
            }
        }
        "/bulk-defer/jobs" => written(StatusCode::ACCEPTED, "bulk_1"),
        // A scope's merge candidate review job (Promote all ready, Defer remainder).
        "/merge-candidate-bulk-jobs" => written(StatusCode::ACCEPTED, "mcj_1"),
        // A promotion's preview answers a token bound to the draft choice; its commit admits only
        // that token with the same choice (the API's `stale_promotion_preview` otherwise).
        "/bulk-promote/preview" if sent["confirmation"].is_object() => {
            let token = if sent["promoteAsDraft"] == json!(true) { "tok_draft" } else { "tok_1" };
            Json(json!({ "previewToken": token, "matched": 1, "eligible": 1 })).into_response()
        }
        "/bulk-promote/jobs" => {
            let draft = sent["promoteAsDraft"] == json!(true);
            match sent["previewToken"].as_str() {
                Some("tok_1") if !draft => queued("job_p1"),
                Some("tok_draft") if draft => queued("job_p2"),
                _ => refusal(
                    StatusCode::CONFLICT,
                    "stale_promotion_preview",
                    "The promotion preview is stale. Preview again before promoting.",
                ),
            }
        }
        // A workset unit's import and reapply.
        "/integration-jobs" => queued("job_9"),
        "/reapply" => queued("job_10"),
        "/admin/merge-candidates/cand_1/ignore" | "/admin/merge-candidates/cand_1/defer" => written(StatusCode::OK, "cand_1"),
        "/admin/merge-candidates/cand_1/split"
        | "/admin/merge-candidates/cand_1/update"
        | "/admin/merge-candidates/cand_1/promote" => {
            if sent["expectedVersion"] == json!(4) {
                written(StatusCode::OK, "cand_1")
            } else {
                refusal(StatusCode::CONFLICT, "stale_merge_candidate", "Catalog Merge Candidate changed.")
            }
        }
        "/admin/merge-candidates/cand_gone/ignore" => {
            refusal(StatusCode::NOT_FOUND, "candidate_not_found", "That merge candidate no longer exists.")
        }
        "/bulk-reject/jobs" => {
            if sent["reason"].as_str().is_none_or(str::is_empty) {
                refusal(StatusCode::BAD_REQUEST, "reason_required", "A reason is required to reject observations.")
            } else {
                written(StatusCode::ACCEPTED, "bulk_2")
            }
        }
        _ => {
            let job = rest.strip_prefix("/integration-jobs/")?;
            if job.starts_with("job_gone/") {
                refusal(StatusCode::NOT_FOUND, "job_not_found", "That import job no longer exists.")
            } else {
                written(StatusCode::ACCEPTED, "job_1")
            }
        }
    };
    Some(answer)
}

/// Provider detail's section groups (`profileAuthoring.sectionGroups`).
fn section_groups() -> Value {
    json!([{ "key": "profile-foundation", "label": "Profile foundation", "sections": ["basics", "fixtures"] }])
}

/// Two of provider detail's section workspaces: one the API lets be saved, one it does not.
fn section_workspaces() -> Value {
    json!([
        { "sectionKey": "basics", "displayName": "Basics", "groupLabel": "Profile foundation", "sectionFingerprint": "sha256:basics-read",
            "description": "The profile's name and scopes.", "domainConcept": "Provider profile", "status": "valid",
            "editable": true, "actionState": "available", "blockers": [], "dirtyState": "clean", "staleState": "fresh",
            "saveOutcome": "not-submitted", "anchorId": "profile-section-basics", "semanticChangeCount": 0,
            "readinessCheckCount": 2, "diagnostics": [],
            "fields": [
                { "key": "displayName", "label": "Display name", "value": "TCGplayer Pokemon Cards", "control": "text",
                    "required": true, "disabled": false, "helpText": null, "options": [] },
                { "key": "status", "label": "Status", "value": "active", "control": "select", "required": true,
                    "disabled": false, "helpText": null,
                    "options": [{ "value": "active", "label": "Active" }, { "value": "planned", "label": "Planned" }] },
                { "key": "capabilities", "label": "Capabilities", "value": "source-observation-import", "control": "tags",
                    "required": false, "disabled": true, "helpText": "Comma-separated.", "options": [] }
            ] },
        { "sectionKey": "fixtures", "displayName": "Fixtures", "groupLabel": "Profile foundation",
            "description": "Recorded provider payloads.", "domainConcept": "Fixture set", "status": "error",
            "editable": false, "actionState": "blocked", "blockers": ["profile-lifecycle-conflict"], "dirtyState": "clean",
            "staleState": "fresh", "saveOutcome": "not-submitted", "anchorId": "profile-section-fixtures",
            "semanticChangeCount": 1, "readinessCheckCount": 0,
            "diagnostics": [{ "path": "fixtures.coveredFlows", "diagnosticText": "The stale flow has no fixture.", "severity": "error" }],
            "fields": [
                { "key": "liveProviderCallsAllowed", "label": "Live provider calls", "value": "false", "control": "checkbox",
                    "required": false, "disabled": true, "helpText": null, "options": [] }
            ] }
    ])
}

/// The Catalog API's composed health surface for a provider's page (`location=/catalog/providers/
/// {key}?...`): TCGplayer with a degraded transport, an active profile that can become a draft,
/// two versions with rollback blocked and deprecate and retire offered, one unit, and a failed job.
/// The provider named by the path gets its own refresh schedule (TCGplayer's runs on its own,
/// Lorcast's is paused, `noschedule`'s could not be read), and a platform admin on TCGplayer is
/// offered the Operator session, as the API decides.
fn provider_surface(location: &str, cookie: &str) -> Response {
    let key = location.trim_start_matches("/catalog/providers/").split(['?', '/']).next().unwrap_or_default();
    let schedule = |paused: bool, status: &str| {
        json!({ "providerKey": key, "scheduleEnabled": true, "manualOnly": false, "intervalMs": 86_400_000, "paused": paused,
            "nextRunAt": "2026-11-05T12:00:00.000Z", "lastRunCompletedAt": "2026-11-04T12:00:00.000Z",
            "lastRunStatus": status, "lastRunError": null })
    };
    let schedules = match key {
        "tcgplayer" => json!([schedule(false, "succeeded")]),
        "lorcast" => json!([schedule(true, "failed")]),
        "noschedule" => Value::Null,
        _ => json!([]),
    };
    let operator_session = key == "tcgplayer" && cookie.contains("chase_sets_session=catalog-admin");
    let selected = if location.contains("profileVersion=2026.06.23") { "2026.06.23" } else { "2026.07.13" };
    let job = location.contains("jobId=job_9").then_some("job_9");
    let op = |operation: &str, label: &str, state: &str, blockers: &[&str]| {
        json!({ "operation": operation, "label": label, "description": format!("{label} description."),
            "commandKey": format!("provider-profile.{operation}"), "providerKey": "tcgplayer", "profileVersion": selected,
            "lifecycle": "active", "active": true, "state": state, "blockers": blockers,
            "impact": { "referencedObservationCount": 3, "impactedCatalogItemCount": 2, "externalReferenceCount": 1,
                "sampleObservationIds": ["obs_1"] } })
    };
    let version = |key: &str, version: &str, name: &str| {
        json!({ "providerKey": "tcgplayer", "profileKey": key, "profileVersion": version, "displayName": name,
            "lifecycle": "active", "active": true, "referenceCount": 4,
            "href": format!("/catalog/providers/tcgplayer?profileVersion={version}") })
    };
    // The page's own evidence links name the provider or a profile version of it; the API resolves
    // either, and nothing else, against this provider's records. Built apart from the surface
    // below so one json! stays inside the macro's recursion limit.
    let reference = location
        .split(['?', '&'])
        .find_map(|p| p.strip_prefix("evidenceRef="))
        .map(|r| percent_encoding::percent_decode_str(r).decode_utf8_lossy().into_owned());
    let resolved = reference.as_deref().map(|r| r == format!("provider/{key}") || r.ends_with(&format!("/{key}")));
    let audit = json!({
        "selection": { "reference": reference,
            "state": match resolved { Some(true) => "resolved", Some(false) => "no-associated-evidence", None => "not-requested" },
            "deepLinkOpen": resolved == Some(true) },
        "status": "ready", "freshness": "fresh", "summary": { "timelineEvents": 1, "redactedEvidenceLinks": 0, "partialProjectionCount": 0 },
        "filters": [], "projectionState": { "queryKey": "audit-evidence-timeline", "generatedAt": null, "statusMessage": "Ready." },
        "redactionPolicy": { "sourcePayloadAccess": "not-required", "profileSnapshotAccess": "not-required",
            "forbiddenEvidenceRequests": [], "summary": "Normal review uses redacted summaries." },
        "timeline": if resolved == Some(false) { json!([]) } else { json!([{ "eventId": "evt_p", "occurredAt": "2026-11-04T09:00:00.000Z",
            "eventName": "profile-activated", "category": "activation", "actorLabel": "operator", "targetType": "provider-profile",
            "targetId": "2026.07.13", "providerKey": key, "summary": "Profile 2026.07.13 activated.", "diagnosticCodes": [],
            "redactionState": "redacted", "evidenceLinks": [] }]) },
        "evidenceLinks": []
    });
    // The health triage: TCGplayer's row with its usage budget, its one unit's readiness, the failed
    // job's progress, and the read models each home names as its source.
    let read_model = |key: &str, message: &str| {
        json!({ "queryKey": key, "freshness": "fresh", "generatedAt": "2026-11-04T12:00:00.000Z", "statusMessage": message,
            "ownerMetricKey": format!("metric_{key}") })
    };
    let triage = json!({ "status": "degraded", "freshness": "fresh", "generatedAt": "2026-11-04T12:00:00.000Z",
        "readModels": [read_model("integration-health-summary", "Unit readiness comes from the overview."),
            read_model("provider-transport-readiness-summary", "Transport readiness is derived separately."),
            read_model("import-job-progress-summary", "Job progress comes from durable jobs."),
            read_model("audit-evidence-timeline", "Audit projection is partial.")],
        "providers": [{ "providerKey": "tcgplayer", "adapterKey": "tcgplayer-catalog", "status": "degraded", "readiness": "degraded",
            "credentialReadiness": "ready", "credentialReadinessState": "configured", "unitKeys": ["tcgplayer:pokemon:card"],
            "apiReachability": "ready", "optionQueryHealth": "degraded", "rateLimitStatus": "ready", "payloadAcquisition": "ready",
            "usageBudget": { "creditBalance": 40, "creditAllowance": null, "creditUnit": "credits", "readiness": "degraded",
                "freshness": "stale", "observedAt": null, "lagCategory": "beyond-provider-window", "diagnosticCode": "usage_stale",
                "diagnostic": "Usage is older than its window.", "estimatedCalls": null, "estimatedScope": null },
            "diagnosticCodes": ["option_query_slow"], "latestDiagnosticText": "Option queries are slow.",
            "ownerMetricKey": "catalog_provider_option_queries", "nextAction": "Refresh provider option queries." }],
        "units": [{ "unitKey": "tcgplayer:pokemon:card", "providerKey": "tcgplayer", "displayName": "Pokemon singles",
            "productDomain": "pokemon", "productForm": "card", "ingestionPurpose": "catalog-facts", "profileVersion": null,
            "status": "blocked", "semanticReadiness": "blocked", "credentialReadiness": "ready",
            "credentialReadinessState": "configured", "transportReadiness": "ready", "fixtureValidationStatus": "blocked",
            "dryRunStatus": "blocked", "observationFacts": 12, "diagnosticCounts": { "error": 2, "warning": 1, "info": 0 },
            "diagnosticCodes": ["fixture_missing"], "latestDiagnosticText": "Fixture coverage is missing for the set field.",
            "affectedPrimaryAction": "observation.promote", "ownerMetricKey": "catalog_unit_readiness",
            "nextAction": "Add fixture coverage for this ingestion unit." }],
        "recentJobs": [{ "jobId": "job_9", "providerKey": "tcgplayer", "unitKey": "tcgplayer:pokemon:card",
            "operatorStatus": "Failed", "phase": "failed", "progressLabel": "3/10 work units", "summary": "Pull stopped at page 3.",
            "ownerMetricKey": "catalog_import_jobs", "nextAction": "Open the durable job evidence." }] });
    let mut surface = json!({
        "readModelFailures": [],
        "providerRefreshSchedules": schedules,
        "operatorSession": operator_session,
        "operatorSessionActorKey": if operator_session { json!("usr_1:mem_1") } else { Value::Null },
        "readModel": {
            "generatedAt": "2026-11-05T12:00:00.000Z",
            "validationReadiness": validation_readiness(selected),
            "routeContext": { "providerKey": "tcgplayer", "unitKey": null, "jobId": job, "profileVersion": selected },
            "readiness": { "freshness": "fresh", "blockers": [], "providerTransport": [], "rolloutEnabled": true, "rbacAllowed": true },
            "healthTriage": null,
            "providerScope": { "providers": [{ "providerKey": "tcgplayer", "units": [{ "unitKey": "tcgplayer:pokemon:card",
                "productDomain": "pokemon", "productForm": "card", "importScopes": ["set-name"],
                "activeProfile": { "profileVersion": "2026.07.13" } }] }] },
            "profileAuthoring": {
                "selectedProfile": { "providerKey": "tcgplayer", "profileKey": "pokemon-card", "profileVersion": selected,
                    "displayName": "TCGplayer Pokemon Cards", "lifecycle": "active", "active": true,
                    "connectorKind": "tcgplayer-automation-client", "capabilities": ["source-observation-import"],
                    "supportedScopes": ["set-name", "product"], "languageOptions": ["en"], "mappingOutputKind": "pokemon-card",
                    "hasExecutableMappingContract": true, "mappingFingerprint": null,
                    "sourceContract": { "owner": "chase-sets/catalog", "repository": "chase-sets/chase-sets", "fixtureSetVersion": "v3" },
                    "fixtures": { "fixtureRoot": "fixtures/tcgplayer", "coveredFlows": ["normal", "partial"], "liveProviderCallsAllowed": false },
                    "validation": { "status": "valid", "latestDiagnosticText": null },
                    "migrationEvidence": { "state": "not-recorded", "recordedAt": null }, "authoringAudit": {} },
                "cloneDraft": { "sourceProviderKey": "tcgplayer", "sourceProfileVersion": selected,
                    "targetProfileVersion": format!("{selected}-draft"), "state": "available", "blockers": [] },
                "sectionGroups": section_groups(),
                "sectionWorkspaces": section_workspaces()
            },
            "lifecycleRecovery": { "freshness": "fresh",
                "summary": { "activeJobs": 0, "affectedReferences": 4, "downstreamProfileReferences": 1, "impactedCatalogItems": 2, "blockers": 1 },
                "profiles": [version("pokemon-card", "2026.07.13", "TCGplayer Pokemon Cards"),
                    version("one-piece-card", "2026.06.23", "TCGplayer One Piece Cards")],
                "operations": [op("activation", "Activation recovery", "available", &[]),
                    op("rollback", "Rollback profile", "blocked", &["profile-lifecycle-conflict"]),
                    op("deprecate", "Deprecate profile", "available", &[]), op("retire", "Retire profile", "available", &[])],
                "recentAuditEvents": [],
                "strictRetirement": { "requiredDisposition": "complete-removal", "forbiddenSupportPaths": ["raw-json"] } },
            "importJobs": { "freshness": "fresh", "activeJobCount": 0, "failedJobCount": 1,
                "selectedScope": { "readiness": { "adapterReadiness": "ready", "credentialReadiness": "not-required" } },
                "jobs": [{ "jobId": "job_9",
                "state": "failed", "operatorStatus": "Failed", "summary": "Pull stopped at page 3.", "completed": 3, "total": 10,
                "progressPercent": 30, "providerKey": "tcgplayer", "createdAt": "2026-11-04T09:00:00.000Z", "failureGroups": [],
                "unitKey": "tcgplayer:pokemon:card",
                "retryAvailable": true, "resumeAvailable": false, "cancelAvailable": false,
                "sourceObservationReviewHref": "/catalog/integrations?jobId=job_9", "auditEvidenceUrl": "/catalog/integrations/health",
                "result": { "observedCount": 12, "skippedCount": 1, "failedCount": 2 }, "blockers": [] }] }
        }
    });
    surface["readModel"]["auditEvidence"] = audit;
    surface["readModel"]["healthTriage"] = triage;
    // `nobudget` is a provider the triage has a row for, with no usage budget at all.
    if key == "nobudget" {
        let row = &mut surface["readModel"]["healthTriage"]["providers"][0];
        row["providerKey"] = json!(key);
        row["usageBudget"] = Value::Null;
    }
    Json(surface).into_response()
}

/// The validation readiness of the selected version: a fixture flow with a diagnostic, a dry run's
/// proof, a changed mapping section, an activation check that is blocked, and a decision that needs
/// migration evidence before it can activate (whose evidence can be saved).
fn validation_readiness(selected: &str) -> Value {
    json!({
        "status": "blocked",
        "summary": { "readyFixtureFlows": 1, "totalFixtureFlows": 2, "blockedFixtureFlows": 1, "dryRunEvidenceCount": 1,
            "semanticChangeCount": 1, "unchangedSectionCount": 1, "blockingReadinessChecks": 1, "auditEvidenceCount": 0 },
        "fixtureFlows": [
            { "flow": "normal", "label": "Normal", "status": "ready", "payloadFile": "normal.json", "payloadPath": "fixtures/tcgplayer/normal.json",
              "expectedStatus": "observed", "expectedDiagnosticPaths": [], "expectedHashEvidencePaths": ["card.hash"],
              "expectedMergeEvidencePaths": [], "expectedPromotionCommands": ["CreateCatalogItem"], "samplePayloadAvailable": true,
              "diagnostics": [], "actionState": "available", "blockers": [] },
            { "flow": "partial", "label": "Partial", "status": "blocked", "payloadFile": null, "payloadPath": null,
              "expectedStatus": null, "expectedDiagnosticPaths": ["card.number"], "expectedHashEvidencePaths": [],
              "expectedMergeEvidencePaths": [], "expectedPromotionCommands": [], "samplePayloadAvailable": false,
              "diagnostics": [{ "path": "card.number", "diagnosticText": "The partial fixture has no card number.", "severity": "error" }],
              "actionState": "blocked", "blockers": ["fixture-validation-blocked"] }
        ],
        "dryRunEvidence": [{ "externalKey": "sv1-001", "sourceUrl": "https://example.test/cards/sv1-001", "sourceHash": "sha256:abc",
            "status": "completed",
            "normalizedFacts": [{ "key": "name", "value": "Sprigatito" }, { "key": "number", "value": "001" },
                { "key": "rarity", "value": "common" }, { "key": "set", "value": "sv1" }, { "key": "language", "value": "en" }],
            "redactionSummary": [{ "label": "Payload body", "value": "not retained" }],
            "duplicateCandidates": [{ "key": "dup.0", "label": "Merge evidence 1", "path": "duplicatePrevention.0", "summary": "mergeIdentity",
                "owner": "catalog-merge-evidence", "uses": ["merge-identity"], "diagnostics": [] }],
            "selectedOptions": [],
            "promotionCommandPreview": [{ "commandName": "CreateCatalogItem", "inputs": [{ "key": "title", "label": "title",
                "path": "promotionCommandPlan.title", "summary": "card.name", "owner": null, "uses": [], "diagnostics": [] }] }],
            "diagnostics": [], "auditEvidence": [] }],
        "semanticCompare": {
            "mappingFingerprint": { "candidate": "fp_new", "active": "fp_old", "changed": true },
            "activationImpact": ["Card numbers map from a new path."],
            "fixtureCoverage": [{ "flow": "normal", "status": "ready" }, { "flow": "partial", "status": "blocked" }],
            "sections": [{ "sectionKey": "catalog-field-mapping", "domainConcept": "catalog field mapping", "status": "warning",
                "changeCount": 1, "changes": [{ "path": "fields.number", "label": "Card number", "candidateSummary": "card.localId",
                    "activeSummary": "card.number", "changed": true, "severity": "warning",
                    "activationImpact": "Card numbers map from a new path." }] }],
            "unchangedSections": [{ "sectionKey": "basics", "domainConcept": "profile identity" }]
        },
        "activationReadiness": { "status": "blocked", "requiresMigrationEvidence": true, "referenceCount": 4,
            "groups": [{ "domainConcept": "Migration Evidence", "status": "blocked", "checks": [{ "checkKey": "migration:evidence",
                "code": "activation-migration-evidence", "sectionKey": "migration-evidence", "status": "blocked",
                "path": "migrationEvidence.evidenceText",
                "diagnosticText": "Source Observation mapping fingerprint changes require explicit migration evidence before activation.",
                "severity": "error", "remediation": "Record migration evidence, then retry activation.",
                "blockingBehavior": "block", "flow": null }] }] },
        "activationDecision": { "status": "blocked", "actionState": "blocked", "blockers": ["migration-evidence-missing"],
            "saveEvidenceState": "available", "saveEvidenceBlockers": [],
            "activationCommandKey": "provider-profile.activate", "evidenceCommandKey": "provider-profile.edit-section",
            "evidenceSectionFingerprint": "sha256:migration-evidence-read",
            "workspaceHref": format!("/catalog/providers/tcgplayer?profileVersion={selected}"),
            "providerKey": "tcgplayer", "profileVersion": selected, "lifecycle": "draft", "importEligibility": "blocked",
            "affectedReferences": { "referenceCount": 4, "requiresMigrationEvidence": true,
                "replayImplications": ["4 existing references may need replay or reapply review after activation."] },
            "migrationEvidence": { "state": "required", "evidenceText": "", "fixtureRunId": null,
                "mappingFingerprintBefore": "fp_old", "mappingFingerprintAfter": "fp_new", "recordedAt": null, "recordedByUserId": null },
            "auditConsequences": { "auditEvidenceUrl": "/catalog/integrations/health?providerKey=tcgplayer",
                "eventNames": ["activation-readiness-evaluated", "profile-activated"],
                "summary": "Activation records readiness evaluation and profile activation audit evidence." } }
    })
}

/// Catalog's operator-session routes. A write without the page's own origin is refused, as the API
/// refuses one; the session `catalog-admin-old` stands for a sign-in older than ten minutes and
/// `catalog-admin-stale` for a grant record that changed before Disconnect ran.
fn operator_session_api(method: &Method, path: &str, headers: &HeaderMap) -> Option<Response> {
    let rest = path.strip_prefix("/api/catalog/operator-session")?;
    let origin = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()).unwrap_or_default();
    let cookie = headers.get(header::COOKIE).and_then(|v| v.to_str().ok()).unwrap_or_default();
    let flat = |status: StatusCode, code: &str| (status, Json(json!({ "code": code }))).into_response();
    Some(match (method.as_str(), rest) {
        ("GET", "") => Json(json!({ "revision": 2, "storedAt": null, "browserExpiresAt": null, "custodyAvailable": false,
            "grant": { "active": true, "createdAt": "2026-11-01T10:00:00.000Z", "idleExpiresAt": "2026-12-01T10:00:00.000Z",
                "lastUsedAt": "2026-11-04T10:00:00.000Z" } }))
        .into_response(),
        (_, "" | "/grant") if origin.is_empty() => flat(StatusCode::FORBIDDEN, "forbidden"),
        (_, "" | "/grant") if cookie.contains("=catalog-admin-old") => flat(StatusCode::BAD_REQUEST, "step_up_required"),
        ("POST", "/grant") => {
            Json(json!({ "grant": OPERATOR_GRANT, "idleExpiresAt": "2026-12-05T10:00:00.000Z" })).into_response()
        }
        ("DELETE", "") if cookie.contains("=catalog-admin-stale") => {
            (StatusCode::CONFLICT, Json(json!({ "outcome": "stale-revision", "revision": 4 }))).into_response()
        }
        ("DELETE", "") => Json(json!({ "outcome": "cleared", "revision": 3 })).into_response(),
        _ => flat(StatusCode::NOT_FOUND, "not-found"),
    })
}

/// The grant the operator-session mock mints: 43 base64url characters, as Catalog's.
const OPERATOR_GRANT: &str = "Q2hhc2VTZXRzT3BlcmF0b3JHcmFudEZvclRlc3RzXzA";

/// A provider's commands: Lorcast's refresh run fails at the provider (the API's 502); a rollback,
/// deprecate or retire without the confirmation of that command on that version is refused, as the
/// API refuses it, and a deprecate of 2026.06.23 is refused as a lifecycle conflict. Migration
/// evidence with a blank text is refused, as the API's section check does, and activating
/// 2026.06.23 is refused for its missing evidence.
fn provider_api(method: &Method, path: &str, headers: &HeaderMap, body: &str) -> Option<Response> {
    if let Some(rest) = path.strip_prefix("/api/catalog/provider-scope-discovery/refresh-schedule") {
        return Some(match (method.as_str(), rest) {
            ("POST", "/lorcast/run") => {
                refusal(StatusCode::BAD_GATEWAY, "provider_refresh_failed", "The provider refresh run failed.")
            }
            ("POST", "/tcgplayer/pause" | "/tcgplayer/run" | "/lorcast/resume") => written(StatusCode::OK, "schedule_1"),
            _ => refusal(StatusCode::NOT_FOUND, "not_found", "No such schedule command."),
        });
    }
    let rest = path.strip_prefix("/api/catalog/source-observations/provider-profiles/")?;
    // The API checks a section save against the revision its form was drawn from.
    let revision = headers.get(header::IF_MATCH).and_then(|v| v.to_str().ok()).unwrap_or_default();
    if *method == Method::PATCH && rest == "tcgplayer/2026.07.13/sections/basics" {
        return Some(match revision {
            r#""sha256:basics-read""# => written(StatusCode::OK, "profile_1"),
            "" | r#""""# => refusal(
                StatusCode::PRECONDITION_REQUIRED,
                "profile_section_fingerprint_required",
                "Saving a profile section needs the section revision it was read at. Read the profile again and resend the change.",
            ),
            _ => refusal(
                StatusCode::CONFLICT,
                "profile_section_changed",
                "This section changed after the page read it. Read the profile again before saving.",
            ),
        });
    }
    if *method == Method::PATCH && rest.ends_with("/sections/migration-evidence") {
        let sent: Value = serde_json::from_str(body).unwrap_or(Value::Null);
        let text = sent["fields"]["migrationEvidenceText"].as_str().unwrap_or_default();
        return Some(if text.trim().is_empty() {
            refusal(
                StatusCode::BAD_REQUEST,
                "invalid_profile_section_command",
                "migrationEvidence.evidenceText must be a non-empty string.",
            )
        } else {
            written(StatusCode::OK, "profile_1")
        });
    }
    if *method != Method::POST {
        return None;
    }
    if let [key, version, op @ ("rollback" | "deprecate" | "retire")] = rest.split('/').collect::<Vec<_>>()[..] {
        let sent: Value = serde_json::from_str(body).unwrap_or(Value::Null);
        if sent["lifecycleConfirmation"] != format!("confirm:provider-profile.{op}:{key}:{version}") {
            return Some(refusal(
                StatusCode::BAD_REQUEST,
                "lifecycle_confirmation_required",
                "Confirm the lifecycle impact and audit evidence before running this profile lifecycle action.",
            ));
        }
    }
    Some(match rest {
        "tcgplayer/2026.07.13/clone" => {
            let receipt = percent_encoding::utf8_percent_encode(RECEIPT, percent_encoding::NON_ALPHANUMERIC).to_string();
            let headers = [("chase-sets-commit-position", "43".to_owned()), ("chase-sets-commit-receipt", receipt)];
            let draft = json!({ "providerKey": "tcgplayer", "profileVersion": "2026.07.13-draft" });
            (StatusCode::CREATED, headers, Json(draft)).into_response()
        }
        "tcgplayer/2026.06.23/deprecate" => {
            refusal(StatusCode::CONFLICT, "profile_lifecycle_conflict", "That profile version is still referenced.")
        }
        "tcgplayer/2026.06.23/activate" => refusal(
            StatusCode::BAD_REQUEST,
            "profile_activation_blocked",
            "Source Observation mapping fingerprint changes require explicit migration evidence before activation.",
        ),
        _ => written(StatusCode::OK, "profile_1"),
    })
}

fn provider_writes(pilot: &Pilot) -> Vec<String> {
    let calls = pilot.calls.lock().unwrap();
    calls
        .iter()
        .filter(|c| c.method != Method::GET && (c.path.contains("/provider-profiles/") || c.path.contains("/refresh-schedule")))
        .map(|c| c.path.clone())
        .collect()
}

#[tokio::test]
async fn provider_detail_draws_the_apis_health_surface_for_the_provider_with_its_schedule_and_commands() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/providers/tcgplayer?profileVersion=2026.07.13", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(
        integrations_calls(&pilot).contains(
            &"/api/catalog/source-observations/workbench-surfaces/health?location=%2Fcatalog%2Fproviders%2Ftcgplayer%3FprofileVersion%3D2026.07.13"
                .to_owned()
        ),
        "the page's own address, whose path names the provider (chase-sets/chase-sets#11050): {:?}",
        integrations_calls(&pilot)
    );
    assert!(
        !pilot.calls.lock().unwrap().iter().any(|c| c.path.contains("/refresh-schedule")),
        "the schedule comes with the surface"
    );
    assert!(html.contains(r#"data-catalog-provider-detail="true""#) && html.contains("Option queries are slow."), "{html}");
    // Only this provider's schedule, with Pause and Run now for a manager.
    assert!(html.contains(r#"data-catalog-provider-refresh-schedule-row="tcgplayer""#), "{html}");
    assert!(!html.contains(r#"data-catalog-provider-refresh-schedule-row="lorcast""#), "another provider's: {html}");
    assert!(html.contains(r#"action="/catalog/providers/tcgplayer/refresh?profileVersion=2026.07.13""#), "{html}");
    assert!(
        html.contains(r#"value="pause""#) && html.contains(r#"value="run""#) && !html.contains(r#"value="resume""#),
        "{html}"
    );
    // The draft the API offers, from the selected version.
    assert!(html.contains(r#"data-catalog-primary-workbench-command="provider-profile.clone""#), "{html}");
    assert!(html.contains(r#"value="2026.07.13-draft""#), "{html}");
    // The history, and each lifecycle operation but activation, whose box confirms its own command.
    assert!(
        html.contains("TCGplayer One Piece Cards")
            && html.contains(r#"href="/catalog/providers/tcgplayer?profileVersion=2026.06.23""#),
        "{html}"
    );
    assert!(!html.contains(r#"data-catalog-lifecycle-command="activation""#), "activation is validation readiness's: {html}");
    for op in ["rollback", "deprecate", "retire"] {
        assert!(html.contains(&format!(r#"data-catalog-lifecycle-command="{op}""#)), "{op}: {html}");
    }
    assert!(html.contains(r#"value="confirm:provider-profile.retire:tcgplayer:2026.07.13""#), "{html}");
    let rollback = html.find(r#"value="confirm:provider-profile.rollback:tcgplayer:2026.07.13""#).unwrap();
    assert!(html[rollback..].split('>').next().unwrap().contains("disabled"), "a blocked rollback: {html}");
    // The unit, and the failed job with its counts and Retry.
    assert!(html.contains("tcgplayer:pokemon:card"), "{html}");
    assert!(html.contains(r#"data-catalog-provider-job-disclosure="job_9""#), "{html}");
    assert!(html.contains(r#"action="/catalog/providers/tcgplayer/jobs/job_9?profileVersion=2026.07.13""#), "{html}");
    assert!(html.contains(r#"value="retry""#) && !html.contains(r#"value="cancel""#), "{html}");
    // This viewer is not offered the Operator session.
    assert!(!html.contains("http://localhost:7752/catalog/providers"), "the provider page is the pilot's: {html}");
    assert!(!html.contains("Operator session"), "{html}");

    let section = pilot.stylesheet(&html, "sections/catalog").await.unwrap();
    assert!(section.contains(".provider-page__schedule-row") && section.contains(".provider-page__job-pair"), "{section}");
}

#[tokio::test]
async fn provider_detail_keeps_the_health_facts_at_their_homes() {
    // admin-web keeps each health fact where its entity is (chase-sets/chase-sets#9072): the
    // provider's in the header, a unit's on the unit, a job's on the job, each home naming the read
    // model it came from, and none of them the whole source's audit.
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/providers/tcgplayer", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains(r#"data-catalog-provider-health="tcgplayer""#), "{html}");
    for fact in ["tcgplayer-catalog", "option_query_slow", "catalog_provider_option_queries", "Refresh provider option queries."]
    {
        assert!(html.contains(fact), "the provider's {fact}: {html}");
    }
    // The usage budget: what was not reported says so, never zero.
    assert!(html.contains("40 / Not reported / credits") && html.contains("usage_stale"), "{html}");
    assert!(html.contains("Usage observed at") && html.contains("Estimated call scope"), "{html}");
    // A unit's readiness and recovery, on the unit.
    assert!(html.contains(r#"data-catalog-health-unit="tcgplayer:pokemon:card""#), "{html}");
    for fact in [
        "Pokemon singles / tcgplayer:pokemon:card",
        "catalog-facts",
        "0 / 1 / 2",
        "fixture_missing",
        "Add fixture coverage for this ingestion unit.",
    ] {
        assert!(html.contains(fact), "the unit's {fact}: {html}");
    }
    // A job's progress and recovery, on the job.
    assert!(html.contains("Job progress and recovery") && html.contains("3/10 work units"), "{html}");
    assert!(html.contains("Open the durable job evidence."), "{html}");
    // Each home's provenance names its own read model and not the audit's.
    assert_eq!(html.matches(r#"data-catalog-health-provenance="true""#).count(), 3, "{html}");
    for message in [
        "Transport readiness is derived separately.",
        "Unit readiness comes from the overview.",
        "Job progress comes from durable jobs.",
    ] {
        assert!(html.contains(message), "{message}: {html}");
    }
    assert!(!html.contains("Audit projection is partial."), "the source's audit is not the provider's: {html}");

    // A provider the triage has no row for reads unavailable, not healthy or an empty count.
    let (status, _, html) = pilot.send(get("/catalog/providers/lorcast", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("Provider readiness unavailable"), "{html}");
    assert!(html.contains("no healthy state or empty unit count is implied"), "{html}");
    assert!(!html.contains("Refresh provider option queries."), "another provider's facts: {html}");

    // A provider whose row has no usage budget reads each budget fact as not reported, never zero.
    let (status, _, html) = pilot.send(get("/catalog/providers/nobudget", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let start = html.find(r#"data-catalog-provider-health="nobudget""#).expect("the provider's header");
    let head = &html[start..start + html[start..].find("</section>").expect("its end")];
    for label in ["Credit balance / allowance / unit", "Usage observed at", "Estimated calls", "Estimated call scope"] {
        assert!(head.contains(&format!("<dt>{label}</dt><dd>Not reported</dd>")), "{label}: {head}");
    }
    assert!(head.contains("<dt>Budget readiness</dt><dd>unavailable</dd>"), "{head}");
    assert!(!head.contains("<dd>0</dd>") && !head.contains("<dd>0 /"), "no zero is made up: {head}");
}

#[tokio::test]
async fn provider_detail_links_its_own_evidence_and_opens_the_timeline_the_api_resolved() {
    let pilot = Pilot::new().await;
    let drawer = |html: &str| {
        let at = html.find(r#"id="pd-evidence-audit""#).expect("the audit timeline");
        let tag = html[..at].rfind("<details").expect("in a disclosure");
        html[tag..].split('>').next().unwrap().contains(" open")
    };
    let (status, _, html) = pilot.send(get("/catalog/providers/tcgplayer?profileVersion=2026.07.13", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(
        html.contains(r#"href="/catalog/providers/tcgplayer?profileVersion=2026.07.13&"#)
            && html.contains(r#"evidenceRef=provider%2Ftcgplayer""#)
            && html.contains("Audit timeline: tcgplayer"),
        "the provider's link: {html}"
    );
    assert!(
        html.contains("evidenceRef=provider-profile%2F2026.07.13%2Ftcgplayer") && html.contains("Audit timeline: 2026.07.13"),
        "the selected version's link: {html}"
    );
    assert!(!drawer(&html), "closed without a reference: {html}");

    let (status, _, html) = pilot.send(get("/catalog/providers/tcgplayer?evidenceRef=provider%2Ftcgplayer", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(drawer(&html) && html.contains("Profile 2026.07.13 activated."), "a resolved reference opens it: {html}");
    assert!(
        integrations_calls(&pilot).iter().any(|c| c.contains("evidenceRef%3Dprovider%252Ftcgplayer")),
        "the API resolves it: {:?}",
        integrations_calls(&pilot)
    );

    let (_, _, html) = pilot.send(get("/catalog/providers/tcgplayer?evidenceRef=scope%2Fsr_other", Some("staff"))).await;
    assert!(!drawer(&html) && html.contains("No associated evidence"), "one the API did not find stays closed: {html}");
}
#[tokio::test]
async fn a_reader_sees_provider_detail_without_its_commands_and_a_platform_admin_is_offered_the_session() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/providers/tcgplayer", Some("catalog-reader"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(!html.contains(r#"value="pause""#) && !html.contains(r#"value="retry""#), "{html}");
    let clone = html.find(r#"data-catalog-primary-workbench-command="provider-profile.clone""#);
    assert!(clone.is_none_or(|at| html[at..at + html[at..].find("</form>").unwrap()].contains("disabled")), "{html}");
    let retire = html.find(r#"value="confirm:provider-profile.retire:tcgplayer:2026.07.13""#).unwrap();
    assert!(html[retire..].split('>').next().unwrap().contains("disabled"), "{html}");
    let (status, _, _) =
        pilot.send(post_as("catalog-reader", "/catalog/providers/tcgplayer/refresh", "command=pause", false)).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "catalog.manage, as the API asks");
    assert!(provider_writes(&pilot).is_empty());

    let (status, _, html) = pilot.send(get("/catalog/providers/tcgplayer", Some("catalog-admin"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("Operator session"), "offered by the surface (chase-sets/chase-sets#11050): {html}");
    assert!(html.contains(r#"action="/catalog/providers/tcgplayer"><input type="hidden" name="intent" value="pair">"#), "{html}");
    let (status, _, html) = pilot.send(get("/catalog/providers/lorcast", Some("catalog-admin"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(!html.contains("Operator session"), "{html}");
    assert!(
        html.contains(r#"data-catalog-provider-refresh-schedule-row="lorcast""#) && html.contains(r#"value="resume""#),
        "{html}"
    );
    // A schedule the API could not read draws no panel.
    let (status, _, html) = pilot.send(get("/catalog/providers/noschedule", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(!html.contains(r#"data-catalog-provider-refresh-schedule="panel""#), "{html}");
}

#[tokio::test]
async fn each_provider_command_sends_the_apis_path_and_lands_on_the_page() {
    let pilot = Pilot::new().await;
    let at = "profileVersion=2026.07.13";
    let landed = |headers: &HeaderMap| headers[header::LOCATION].to_str().unwrap().to_owned();
    let (status, headers, _) =
        pilot.send(post(&format!("/catalog/providers/tcgplayer/refresh?{at}"), "command=pause", false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert!(
        landed(&headers).starts_with(&format!("/catalog/providers/tcgplayer?{at}&done=paused&afterWrite=")),
        "{}",
        landed(&headers)
    );
    let (_, headers, _) = pilot.send(post(&format!("/catalog/providers/tcgplayer/refresh?{at}"), "command=run", false)).await;
    assert!(landed(&headers).contains("done=ran"));
    let (status, headers, _) = pilot
        .send(post(
            &format!("/catalog/providers/tcgplayer/draft?{at}"),
            "sourceProfileVersion=2026.07.13&targetProfileVersion=",
            false,
        ))
        .await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert!(
        landed(&headers).starts_with("/catalog/providers/tcgplayer?profileVersion=2026.07.13-draft&done=drafted&afterWrite="),
        "the draft the API made, read after its write: {}",
        landed(&headers)
    );
    let confirm = "confirm%3Aprovider-profile.retire%3Atcgplayer%3A2026.07.13";
    let (status, headers, _) = pilot
        .send(post(
            &format!("/catalog/providers/tcgplayer/lifecycle?{at}"),
            &format!("operation=retire&profileVersion=2026.07.13&confirmation={confirm}"),
            false,
        ))
        .await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert!(landed(&headers).contains("done=retired"));
    let (_, headers, _) =
        pilot.send(post(&format!("/catalog/providers/tcgplayer/jobs/job_9?{at}"), "command=retry", false)).await;
    assert!(landed(&headers).contains("jobId=job_9") && landed(&headers).contains("done=queued"), "{}", landed(&headers));
    assert_eq!(
        provider_writes(&pilot),
        [
            "/api/catalog/provider-scope-discovery/refresh-schedule/tcgplayer/pause",
            "/api/catalog/provider-scope-discovery/refresh-schedule/tcgplayer/run",
            "/api/catalog/source-observations/provider-profiles/tcgplayer/2026.07.13/clone",
            "/api/catalog/source-observations/provider-profiles/tcgplayer/2026.07.13/retire",
        ]
    );
    let clone = pilot.calls.lock().unwrap().iter().find(|c| c.path.ends_with("/clone")).cloned().unwrap();
    assert_eq!(serde_json::from_str::<Value>(&clone.body).unwrap(), json!({ "targetProfileVersion": "", "lifecycle": "draft" }));
    let retire = pilot.calls.lock().unwrap().iter().find(|c| c.path.ends_with("/retire")).cloned().unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&retire.body).unwrap(),
        json!({ "lifecycleConfirmation": "confirm:provider-profile.retire:tcgplayer:2026.07.13" }),
        "the box's value, which the API checks"
    );

    // The page it lands on says so.
    let (status, _, html) = pilot.send(get(&format!("/catalog/providers/tcgplayer?{at}&done=retired"), Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(main_of(&html).contains(r#"role="status""#), "{html}");
}

/// Several profiles of a provider can carry the same version, so each profile command names the
/// profile the page showed, and the page's address stays its working set.
#[tokio::test]
async fn each_profile_command_names_the_profile_its_form_was_drawn_from() {
    let pilot = Pilot::new().await;
    let at = "profileVersion=2026.07.13&unitKey=tcgplayer%3Apokemon%3Acard";
    let (status, _, html) = pilot.send(get(&format!("/catalog/providers/tcgplayer?{at}"), Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let action = |form: &str| {
        let start = format!(r#"action="/catalog/providers/tcgplayer/{form}?"#);
        let found = html.find(&start).unwrap_or_else(|| panic!("the {form} form: {html}"));
        html[found + r#"action=""#.len()..].split('"').next().unwrap().replace("&amp;", "&")
    };
    for form in ["refresh", "jobs/job_9"] {
        assert!(!action(form).contains("profileKey"), "{}", action(form));
    }

    let confirm = "confirm%3Aprovider-profile.deprecate%3Atcgplayer%3A2026.07.13";
    let lifecycle = format!("operation=deprecate&profileVersion=2026.07.13&confirmation={confirm}");
    let forms = [
        ("draft", "clone", "sourceProfileVersion=2026.07.13&targetProfileVersion=next"),
        ("lifecycle", "deprecate", lifecycle.as_str()),
        ("sections/basics", "sections/basics", "profileVersion=2026.07.13&sectionFingerprint=sha256%3Abasics-read"),
        ("evidence", "sections/migration-evidence", "profileVersion=2026.07.13&migrationEvidenceText=Replayed"),
        ("activate", "activate", "profileVersion=2026.07.13"),
    ];
    for (form, _, body) in forms {
        let (status, headers, html) = pilot.send(post(&action(form), body, false)).await;
        assert_eq!(status, StatusCode::SEE_OTHER, "{form}: {html}");
        let landed = headers[header::LOCATION].to_str().unwrap();
        assert!(landed.contains("unitKey=tcgplayer%3Apokemon%3Acard") && !landed.contains("profileKey"), "{form}: {landed}");
    }
    let api = "/api/catalog/source-observations/provider-profiles/tcgplayer/2026.07.13";
    let named = forms.map(|(_, command, _)| format!("{api}/{command}?profileKey=pokemon-card"));
    assert_eq!(provider_writes(&pilot), named);
}

#[tokio::test]
async fn a_refused_provider_command_is_the_page_again_with_its_reason() {
    let pilot = Pilot::new().await;
    // Without its box, or with another version's, the API refuses a lifecycle command and the page
    // says why (chase-sets/chase-sets#11049).
    let at = "/catalog/providers/tcgplayer/lifecycle";
    let confirm_first = "Confirm the lifecycle impact and audit evidence before running this profile lifecycle action.";
    let (status, _, html) = pilot.send(post(at, "operation=retire&profileVersion=2026.07.13", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(html.contains(r#"data-catalog-provider-detail="true""#) && html.contains(r#"role="alert""#), "{html}");
    assert!(html.contains(confirm_first), "{html}");
    let other = "confirm%3Aprovider-profile.retire%3Atcgplayer%3A2026.06.23";
    let (status, _, patch) =
        pilot.send(post(at, &format!("operation=retire&profileVersion=2026.07.13&confirmation={other}"), true)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{patch}");
    assert!(!patch.contains("data-catalog-provider-detail") && patch.contains(confirm_first), "only the notice: {patch}");
    let refused = provider_writes(&pilot);
    let (status, _, _) = pilot.send(post(at, "operation=activate&profileVersion=2026.07.13", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "an operation the page does not offer");
    assert_eq!(provider_writes(&pilot), refused, "which does not reach the API");

    // The API's refusal, in its words.
    let confirm = "confirm%3Aprovider-profile.deprecate%3Atcgplayer%3A2026.06.23";
    let (status, _, html) = pilot
        .send(post(
            &format!("{at}?profileVersion=2026.06.23"),
            &format!("operation=deprecate&profileVersion=2026.06.23&confirmation={confirm}"),
            false,
        ))
        .await;
    assert_ne!(status, StatusCode::SEE_OTHER, "{html}");
    assert!(html.contains("That profile version is still referenced."), "{html}");
    // A run that fails at the provider is said, not dropped (chase-sets/chase-sets#11051).
    let (status, _, html) = pilot.send(post("/catalog/providers/lorcast/refresh", "command=run", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(html.contains(r#"role="alert""#), "{html}");
    let (status, _, _) = pilot.send(post("/catalog/providers/lorcast/refresh", "command=stop", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "a command the form does not offer");
}

#[tokio::test]
async fn provider_detail_draws_validation_readiness_and_its_activation_decision() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/providers/tcgplayer?profileVersion=2026.07.13", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains(r#"data-catalog-validation-readiness="true""#), "{html}");
    // Provider readiness from the selected scope, and each row's sheet a disclosure with its evidence.
    assert!(html.contains("Provider readiness is ready") && html.contains("Not Required"), "{html}");
    assert!(html.contains(r#"data-catalog-validation-fixture="partial""#), "{html}");
    assert!(html.contains("The partial fixture has no card number."), "a flow's diagnostic: {html}");
    assert!(html.contains(r#"data-catalog-validation-dry-run="sv1-001""#) && html.contains("1 more"), "{html}");
    assert!(html.contains(r#"data-catalog-validation-section="catalog-field-mapping""#), "{html}");
    assert!(html.contains("Card numbers map from a new path."), "{html}");
    // Each sheet is its cell's only content, with no phone label, so a stacked table gives it the row.
    for sheet in [
        r#"data-catalog-validation-fixture="partial""#,
        r#"data-catalog-validation-dry-run="sv1-001""#,
        r#"data-catalog-validation-section="catalog-field-mapping""#,
    ] {
        let at = html.find(sheet).unwrap();
        let cell = html[..at].rfind("<td").unwrap();
        assert!(html[cell..at].starts_with("<td><details "), "{}", &html[cell..at]);
    }
    assert!(html.contains("Record migration evidence, then retry activation."), "a check's remediation: {html}");
    // The decision: blocked on migration evidence, which can be saved; activation cannot run yet.
    assert!(html.contains("Activation decision is blocked"), "{html}");
    let evidence = html.find(r#"data-catalog-validation-evidence-form="true""#).unwrap();
    let form = &html[html[..evidence].rfind("<form").unwrap()..evidence + html[evidence..].find("</form>").unwrap()];
    assert!(
        form.contains(r#"action="/catalog/providers/tcgplayer/evidence?profileVersion=2026.07.13&amp;profileKey=pokemon-card""#),
        "{form}"
    );
    // Only the text and the fixture run: Catalog stamps the time, the author and the fingerprints.
    assert!(!form.contains("migrationRecordedAt") && !form.contains("migrationFingerprint"), "{form}");
    assert!(form.contains("required") && !form.contains("disabled"), "{form}");
    let activate = html.find(r#"data-catalog-activate-profile-form="true""#).unwrap();
    let form = &html[activate..activate + html[activate..].find("</form>").unwrap()];
    assert!(form.contains("disabled"), "a blocked activation: {form}");
    // The section's stylesheet is the area's.
    let section = pilot.stylesheet(&html, "sections/catalog").await.unwrap();
    assert!(section.contains(".validation__checklist") && section.contains(".validation__sheet"), "{section}");

    // A reader sees it all without a form to send.
    let (status, _, html) = pilot.send(get("/catalog/providers/tcgplayer", Some("catalog-reader"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let evidence = html.find(r#"data-catalog-validation-evidence-form="true""#).unwrap();
    assert!(html[evidence..evidence + html[evidence..].find("</form>").unwrap()].contains("disabled"), "{html}");
}

#[tokio::test]
async fn the_activation_decision_saves_evidence_and_activates_and_draws_the_apis_refusal() {
    let pilot = Pilot::new().await;
    let at = "profileVersion=2026.07.13";
    let landed = |headers: &HeaderMap| headers[header::LOCATION].to_str().unwrap().to_owned();
    let form = "profileVersion=2026.07.13&sectionFingerprint=sha256%3Amigration-evidence-read&migrationEvidenceText=Replayed+the+changed+fixtures.&migrationFixtureRunId=";
    let (status, headers, _) = pilot.send(post(&format!("/catalog/providers/tcgplayer/evidence?{at}"), form, false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert!(
        landed(&headers).starts_with(&format!("/catalog/providers/tcgplayer?{at}&done=evidence-saved&afterWrite=")),
        "{}",
        landed(&headers)
    );
    let sent = pilot.calls.lock().unwrap().iter().find(|c| c.path.ends_with("/sections/migration-evidence")).cloned().unwrap();
    assert_eq!(sent.method, Method::PATCH);
    assert_eq!(sent.headers[header::IF_MATCH], r#""sha256:migration-evidence-read""#);
    assert_eq!(
        serde_json::from_str::<Value>(&sent.body).unwrap(),
        json!({ "fields": { "migrationEvidenceText": "Replayed the changed fixtures.", "migrationFixtureRunId": "" } })
    );
    let (status, headers, _) =
        pilot.send(post(&format!("/catalog/providers/tcgplayer/activate?{at}"), "profileVersion=2026.07.13", false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert!(landed(&headers).contains("done=activated"), "{}", landed(&headers));
    assert_eq!(
        provider_writes(&pilot),
        [
            "/api/catalog/source-observations/provider-profiles/tcgplayer/2026.07.13/sections/migration-evidence",
            "/api/catalog/source-observations/provider-profiles/tcgplayer/2026.07.13/activate",
        ]
    );
    let (status, _, html) =
        pilot.send(get(&format!("/catalog/providers/tcgplayer?{at}&done=evidence-saved"), Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("Migration evidence saved"), "{html}");

    // A blank text is the API's to refuse, in its words (chase-sets/chase-sets#11068), and so is an
    // activation it will not run.
    let (status, _, html) = pilot
        .send(post(
            &format!("/catalog/providers/tcgplayer/evidence?{at}"),
            "profileVersion=2026.07.13&migrationEvidenceText=+++",
            false,
        ))
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(html.contains("migrationEvidence.evidenceText must be a non-empty string."), "{html}");
    let (status, _, patch) = pilot
        .send(post("/catalog/providers/tcgplayer/activate?profileVersion=2026.06.23", "profileVersion=2026.06.23", true))
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{patch}");
    assert!(patch.contains("require explicit migration evidence before activation"), "{patch}");
    assert!(!patch.contains("data-catalog-provider-detail"), "only the notice: {patch}");

    // Without a version, nothing is sent; a reader may not send either.
    let before = provider_writes(&pilot).len();
    let (status, _, _) = pilot.send(post("/catalog/providers/tcgplayer/activate", "profileVersion=", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    let (status, _, _) =
        pilot.send(post_as("catalog-reader", "/catalog/providers/tcgplayer/activate", "profileVersion=2026.07.13", false)).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(provider_writes(&pilot).len(), before);
}

fn integrations_calls(pilot: &Pilot) -> Vec<String> {
    pilot.calls.lock().unwrap().iter().filter(|c| c.path.contains("/workbench-surfaces/")).map(|c| c.path.clone()).collect()
}

#[tokio::test]
async fn integration_health_draws_the_apis_composed_surface_for_its_address() {
    let pilot = Pilot::new().await;
    let (status, _, html) =
        pilot.send(get("/catalog/integrations/health?providerKey=tcgplayer&unitKey=pokemon", Some("catalog-reader"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert_eq!(
        integrations_calls(&pilot),
        [
            "/api/catalog/source-observations/workbench-surfaces/health?location=%2Fcatalog%2Fintegrations%2Fhealth%3FproviderKey%3Dtcgplayer%26unitKey%3Dpokemon"
        ],
        "the page's own address is the surface's location, as the API reads it"
    );
    assert!(html.contains("<title>Integration Health | Catalog Integrations"), "{html}");
    assert!(html.contains("Provider imports"), "the shell: {html}");
    assert!(
        html.contains(">12<") && html.contains("3 changed") && html.contains("Draft Catalog Item updates"),
        "its metrics: {html}"
    );
    assert!(
        html.contains(r#"href="/catalog/integrations?providerKey=tcgplayer""#),
        "back to the import workbench, which the pilot serves: {html}"
    );
    assert!(html.contains("Integration health triage") && html.contains("Audit timeline"), "both workspaces: {html}");
    let audit = html.find("Audit timeline").unwrap();
    assert!(audit < html.find("Integration health triage").unwrap(), "the audit timeline first, as admin-web: {html}");
    let hook = html.find(r#"data-catalog-audit-evidence-workspace="true""#).expect("admin-web's workspace hook");
    let wrapped = &html[hook..];
    let (title, triage) = (wrapped.find("Audit timeline"), wrapped.find("Integration health triage"));
    assert!(title.is_some() && title < triage, "around the audit timeline, not the triage: {html}");
    assert!(html.contains(">1/2<") && html.contains("Pokemon singles") && html.contains("tcgplayer / pokemon/card"), "{html}");
    assert!(html.contains("Errors: 2. Warnings: 1. Info: 0.") && html.contains("Source Observation facts: 12"), "{html}");
    assert!(html.contains(">Preview promotion<"), "the unit's primary action: {html}");
    assert!(
        html.contains("40 of 100 credits") && html.contains("Usage is older than its window."),
        "a stale budget's reason: {html}"
    );
    assert!(html.contains("Beyond the provider") && html.contains("12 / one set"), "{html}");
    assert!(html.contains("cards: 1 / complete / Nov 4, 2026, 10:05 AM UTC / -"), "the count spend: {html}");
    assert!(
        html.contains("Imports are stopped.") && !html.contains(">promotion<"),
        "only the rollout stops that are not open: {html}"
    );
    assert!(html.contains("Pull stopped at page 3.") && html.contains("Audit lifecycle partial"), "{html}");
    assert!(html.contains(r#"href="/catalog/source-observations/obs_1""#), "the pilot's observation page: {html}");
    assert!(html.contains(r#"href="/catalog/providers/tcgplayer""#), "the pilot's provider page: {html}");
    assert!(html.contains(r#"aria-hidden="true">Ingestion unit</span>"#), "a stacked row names its cells: {html}");
    let stop = "<strong>Imports are stopped.</strong><p class=\"integrations-page__words\">The work it covers is stopped or \
                limited until someone clears it. Metric: catalog_import_kill_switch. Clear the stop.</p>";
    assert!(html.contains(stop), "a stop says what it means and what to do, in words that wrap: {html}");
    assert!(html.contains(">import-kill-switch</small>") && !html.contains("failing closed"), "its id is kept, small: {html}");
    // Only a blocked control stops work: a degraded one, or a status this page does not know, warns.
    let words = html.replace("&#39;", "'");
    for (message, metric, next) in [
        ("Workers are lane-limited.", "catalog.integration.rollout.worker_lane_limited", "Check the lanes."),
        ("A control this page does not know.", "later", "Look into it."),
    ] {
        let warning =
            format!("This control isn't fully open, so the work it covers may be limited. Metric: {metric}. {next}</p>");
        let at = words.find(&format!("<strong>{message}</strong>")).unwrap_or_else(|| panic!("{message}: {words}"));
        let after = &words[at..];
        let end = after.find("</small>").expect("its id");
        assert!(after[..end].contains(&warning) && !after[..end].contains("stopped"), "{message}: {}", &after[..end]);
    }
    assert_eq!(words.matches("stopped or limited until someone clears it").count(), 2, "the two blocked ones: {words}");
}

#[tokio::test]
async fn an_evidence_reference_with_no_association_says_so_instead_of_the_filters_empty_state() {
    let pilot = Pilot::new().await;
    let (status, _, html) =
        pilot.send(get("/catalog/integrations/health?evidenceRef=candidate%2Fcand_gone", Some("catalog-reader"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(
        html.contains("No associated evidence") && html.contains("has no supported association in the loaded records"),
        "the reference's own empty state: {html}"
    );
    assert!(!html.contains("No timeline events"), "not the filters' empty state: {html}");
    let calls = integrations_calls(&pilot);
    assert!(calls.iter().any(|c| c.contains("evidenceRef%3Dcandidate%252Fcand_gone")), "the API resolves it: {calls:?}");
    let (_, _, html) = pilot.send(get("/catalog/integrations/health", Some("catalog-reader"))).await;
    assert!(!html.contains("No associated evidence"), "without a reference, the timeline as before: {html}");
}
/// A section-nav entry nested under a group (Integrations' Import, Settings and Integration health)
/// is current on its own pages, as admin-web marks it: the deepest entry holding the page wins, so
/// Import is not current on Integration health.
#[tokio::test]
async fn a_nested_section_nav_entry_is_current_on_its_own_pages() {
    let pilot = Pilot::new().await;
    let cases = [
        ("/catalog/integrations/health", "/catalog/integrations/health", "/catalog/integrations"),
        ("/catalog/integrations/settings", "/catalog/integrations/settings", "/catalog/integrations"),
        ("/catalog/integrations?providerKey=tcgplayer", "/catalog/integrations", "/catalog/integrations/health"),
    ];
    for (path, current, other) in cases {
        let (status, _, html) = pilot.send(get(path, Some("catalog-reader"))).await;
        assert_eq!(status, StatusCode::OK, "{path}: {html}");
        let side = &html[html.find(r#"aria-label="Catalog pages""#).expect("the section's pages")..];
        let side = &side[..side.find("</nav>").unwrap()];
        assert!(marks_current(side, current), "{path}: {side}");
        assert!(!marks_current(side, other), "{path}: {side}");
    }
}
#[tokio::test]
async fn the_rail_trail_and_phone_bar_mark_settings_current_at_its_governance_alias() {
    let pilot = Pilot::new().await;
    let settings = "/catalog/integrations/settings";
    let governance = "/catalog/integrations/governance";
    for path in [governance, settings] {
        let (status, _, html) = pilot.send(get(path, Some("staff"))).await;
        assert_eq!(status, StatusCode::OK, "{path}: {html}");
        let side = &html[html.find(r#"aria-label="Catalog pages""#).expect("the section's pages")..];
        let side = &side[..side.find("</nav>").unwrap()];
        assert!(marks_current(side, settings), "{path}: Settings should be current: {side}");
        assert!(!marks_current(side, "/catalog/integrations"), "{path}: Import should not be current: {side}");
        let settings_link = side
            .split("<a ")
            .skip(1)
            .filter_map(|link| link.split_once('>').map(|(attrs, _)| attrs))
            .find(|attrs| attrs.contains(&format!(r#"href="{settings}""#)))
            .expect("the Settings link");
        assert!(settings_link.contains(&format!(r#"data-nav-also="{governance}""#)), "{path}: {settings_link}");

        let (_, trail) = html.split_once(r#"aria-label="Current section""#).expect("the section trail");
        let (trail, _) = trail.split_once("</nav>").unwrap();
        assert!(trail.contains(r#"<span aria-current="page">Settings</span>"#), "{path}: {trail}");

        let (_, bottom) = html.split_once("data-admin-bottom-nav").expect("the phone bar");
        let (shown, _) = bottom.split_once(r#"popovertarget="admin-more""#).expect("the phone bar overflows");
        assert!(marks_current(shown, settings), "{path}: Settings belongs outside More: {shown}");
        assert!(!shown.contains(r#"href="/catalog/integrations""#), "{path}: Import belongs inside More: {shown}");
    }
}
#[tokio::test]
async fn settings_and_governance_draw_the_governance_controls_with_their_evidence() {
    let pilot = Pilot::new().await;
    for path in ["/catalog/integrations/settings", "/catalog/integrations/governance"] {
        let (status, _, html) = pilot.send(get(path, Some("catalog-reader"))).await;
        assert_eq!(status, StatusCode::OK, "{path}: {html}");
        assert!(
            html.contains("Governance controls are blocking") && html.contains("Rollout and worker controls"),
            "{path}: {html}"
        );
        assert_eq!(html.matches(">Kill switch active<").count(), 1, "each blocker once: {html}");
        assert!(html.contains(">Permission denied<"), "a blocker's label: {html}");
        assert!(html.contains("Import kill switch") && html.contains(">active<") && html.contains(">clear<"), "{html}");
        assert!(html.contains("4 alert links") && html.contains(">1 actions<"), "{html}");
        assert!(html.contains(r#"href="https://grafana.chasesets.com/d/chase-sets-catalog-control-plane/jobs""#), "{html}");
        assert!(
            html.contains(r#"href="https://github.com/chase-sets/chase-sets/blob/main/docs/runbooks/catalog-jobs.md""#),
            "{html}"
        );
        assert!(html.contains("<details") && html.contains("Audit events"), "the evidence opens on the page: {html}");
        assert!(!html.contains("Integration health triage"), "{path}: {html}");
        // The health facts kept at Settings (chase-sets/chase-sets#9072): the triage's provenance
        // without a read model's row, each control's severity and next action, and the evidence
        // drawer's own projection facts.
        assert!(html.contains("Source health provenance (not entity readiness)"), "{path}: {html}");
        assert!(!html.contains("Provider adapter transport readiness is derived separately."), "no read model row: {html}");
        assert!(html.contains("Clear the stop.") && html.contains(">error<"), "the control's health: {html}");
        assert!(
            html.contains("Projection status message") && html.contains("catalog.integration.audit.generated_at"),
            "the drawer's provenance: {html}"
        );
    }
    let calls = integrations_calls(&pilot);
    assert!(
        calls.iter().all(|c| c.contains("/workbench-surfaces/governance?location=%2Fcatalog%2Fintegrations%2F")),
        "{calls:?}"
    );
}

#[tokio::test]
async fn an_unreadable_projection_says_so_in_its_panel_and_a_failed_read_is_the_error_page() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/integrations/health?providerKey=down", Some("catalog-reader"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("Health read model is unavailable") && html.contains("Audit projection is unavailable"), "{html}");
    assert!(!html.contains("Rollout controls are open"), "controls nobody could read are not called open: {html}");
    // One scope's facts come without the controls, and that is not the same as every control being open.
    for (provider, open) in [("scoped", false), ("clear", true)] {
        let path = format!("/catalog/integrations/health?providerKey={provider}");
        let (status, _, html) = pilot.send(get(&path, Some("catalog-reader"))).await;
        assert_eq!(status, StatusCode::OK, "{html}");
        assert_eq!(html.contains("Rollout controls are open"), open, "{provider}: {html}");
        // Nor is there a count to give: a 0 would say that none is in force.
        let stops = html.split("Rollout stops</dt>").nth(1).and_then(|rest| rest.split_once('>')).unwrap().1;
        let said = if open { "0<" } else { r#"<span class="numeric-value__words">Unavailable<"# };
        assert!(stops.starts_with(said), "{provider}: {html}");
    }
    let (status, _, _) = pilot.send(get("/catalog/integrations/health?providerKey=broken", Some("catalog-reader"))).await;
    assert_ne!(status, StatusCode::OK);
    let (status, _, _) = pilot.send(get("/catalog/integrations/health", Some("reader"))).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "catalog.view, as the API asks");
}

/// The promotion's selection and confirmation the read builds (`commandPreview`):
/// the working set's filter scope, and its unit, import scope and profile.
fn promotion_descriptor(unit: &str) -> Value {
    let scope = json!({ "provider": "tcgplayer", "language": "en", "setId": "sv1", "status": null });
    json!({ "scope": scope, "allowScopeSelection": true,
        "confirmation": { "unitKey": unit, "importScope": "en:sv1", "profileVersion": "3", "scope": scope } })
}

/// The promotion preview the read answers: none without a token; for `tok_1` or `tok_draft`, the
/// selection previewed again, fresh and fully validated (the draft one carrying an unresolved
/// identity as a draft); for `tok_stale`, one the API found stale; for `tok_blocked`, one an
/// unresolvable identity blocks.
fn promotion_preview(location: &str) -> Value {
    let token = location.split(['?', '&']).find_map(|p| p.strip_prefix("promotionPreviewId="));
    let Some(token) = token else {
        return json!({ "previewId": null, "blockers": [], "destructiveCount": 0, "freshness": "partial",
            "validation": { "promoteAsDraft": false, "coverage": "not-previewed", "coveredCount": 0,
                "identityDiagnostics": [], "otherBlockedObservationIds": [], "continuation": null },
            "executionSafeguards": { "previewFresh": false, "staleReasons": [] }, "previewCommittable": false });
    };
    let draft = token == "tok_draft";
    let stale = token == "tok_stale";
    let blocked = token == "tok_blocked";
    let diagnostics = if draft || blocked {
        json!([{ "observationId": "obs_1", "blocking": blocked, "templateReason": "unresolved-title-tokens",
            "diagnosticText": "The title needs a card number.", "missingTokens": ["number"], "templateKey": "card" }])
    } else {
        json!([])
    };
    json!({
        "previewId": token,
        "blockers": if blocked { json!(["display-identity-unresolvable"]) } else if stale { json!(["stale-promotion-preview"]) } else { json!([]) },
        "destructiveCount": 0,
        "freshness": if stale { "stale" } else { "fresh" },
        "scope": { "label": "Scarlet & Violet", "requestedCount": 1, "eligibleCount": 1,
            "selectedObservationIds": ["obs_1"], "filterSummary": ["set sv1", "language en"] },
        "outcomeCounts": { "eligible": 1, "blocked": 0, "skipped": 0, "conflicting": 0 },
        "commandPlanHash": format!("preview:{token}:explicit:requested:1:eligible:1"),
        "validation": { "promoteAsDraft": draft, "coverage": "complete", "coveredCount": 1,
            "identityDiagnostics": diagnostics, "otherBlockedObservationIds": [], "continuation": null },
        "executionSafeguards": { "previewFresh": !stale, "staleReasons": if stale { json!(["observations"]) } else { json!([]) } },
        "previewCommittable": !stale && !blocked
    })
}

/// The daily surface's source scope workset: the selected scope with one unit whose import and
/// reapply are open, with the scopes they post, and one blocked until a scope is chosen; none under
/// the kill switch.
fn workset(stopped: bool, unit_preview: bool) -> Value {
    let open = json!({ "key": "scope.import", "state": "available", "blockers": [] });
    let blocked = |key: &str| json!({ "key": key, "state": "disabled", "blockers": ["import-scope-required"] });
    json!({
        "status": if stopped { "not-configured" } else { "degraded" },
        "selectedScope": { "hasConcreteScope": true, "importScope": "en:sv1", "label": "tcgplayer / en / Scarlet & Violet" },
        "summary": { "unitCount": 2, "readyUnitCount": 1, "blockedUnitCount": 1, "activeImportCount": 1,
            "changedObservationCount": 4, "promotedObservationCount": 7 },
        "units": if stopped { json!([]) } else { json!([
            { "providerKey": "tcgplayer", "displayName": "TCGplayer singles", "unitKey": "tcgplayer:pokemon:card",
              "profileVersion": "3", "importScope": "en:sv1", "state": "changed",
              "counts": { "observed": 9, "changed": 4, "promoted": 7, "rejected": 0, "eligible": 2 },
              "currentWorkbenchHref": "/catalog/integrations?providerKey=tcgplayer&unitKey=tcgplayer%3Apokemon%3Acard&importScope=en%3Asv1",
              "commandContext": { "providerKey": "tcgplayer", "unitKey": "tcgplayer:pokemon:card", "importScope": "en:sv1" },
              "commandScopes": {
                  "import": { "provider": "tcgplayer", "ingestionUnitKey": "tcgplayer:pokemon:card", "language": "en", "setId": "sv1" },
                  "reapply": { "provider": "tcgplayer", "language": "en", "setId": "sv1", "ingestionUnitKey": "tcgplayer:pokemon:card" } },
              "actions": { "import": open,
                  "previewPromotion": if unit_preview {
                      json!({ "key": "observation.promote", "state": "available", "blockers": [],
                          "commandPreview": promotion_descriptor("tcgplayer:pokemon:card") })
                  } else {
                      json!({ "key": "observation.promote", "state": "disabled",
                          "blockers": ["no-promotion-eligible-observations"] })
                  },
                  "reapply": { "key": "observation.reapply", "state": "available", "blockers": [] } } },
            { "providerKey": "lorcast", "displayName": "Lorcast cards", "unitKey": null, "profileVersion": null,
              "state": "blocked", "counts": { "observed": 0, "changed": 0, "promoted": 0 },
              "currentWorkbenchHref": "/catalog/integrations?providerKey=lorcast", "commandScopes": null,
              "actions": { "import": blocked("scope.import"), "previewPromotion": blocked("observation.promote"),
                  "reapply": blocked("observation.reapply") } }
        ]) }
    })
}

/// The Catalog API's evidence for a Source Observation (`source-observations/{id}/evidence`): the
/// eligible `obs_1` with one product contents line, and none for any other.
fn observation_evidence(id: &str) -> Response {
    if id != "obs_1" {
        return refusal(StatusCode::NOT_FOUND, "not_found", "No evidence for that observation.");
    }
    Json(json!({
        "observationId": "obs_1",
        "detail": {
            "observationId": "obs_1", "providerKey": "tcgplayer", "externalKey": "tcgplayer:sv1-001", "displayName": "Sprigatito",
            "sourceUrl": "https://example.test/sv1-001", "sourceRecordHash": "sha256:abc", "sourceUpdatedAt": null,
            "observedAt": "2026-11-04T09:00:00.000Z", "changedAt": "2026-11-04T08:00:00.000Z", "sourceProfileVersion": "v3",
            "promotionProfileVersion": null, "payloadSummary": "12 fields", "redactionSummary": "Prices redacted",
            "normalizedFactSummaries": ["Rarity: Double Rare"],
            "productContentsEvidence": { "state": "matched", "summary": "One line matched.", "rows": [{
                "lineNumber": 1, "state": "matched", "contentTypeLabel": "Booster pack", "inclusionPolicyLabel": null,
                "quantity": 3.0, "targetSummary": "Paldean Fates booster", "containedSelectedOptionLabels": [],
                "provenanceSummary": ["tcgplayer"] }] },
            "duplicateEvidence": [], "conflictEvidence": ["Name differs from pokemontcgio"],
            "auditTrail": ["Observed by the nightly import"],
            "promotionReadiness": { "state": "eligible", "blockers": [] },
            "commandPreview": { "promotionPlanHash": null }
        }
    }))
    .into_response()
}

const EVIDENCE: &str = "/catalog/integrations/evidence";

#[tokio::test]
async fn a_review_rows_evidence_opens_the_apis_evidence_in_a_sheet() {
    let pilot = Pilot::new().await;
    let (_, _, page) = pilot.send(get("/catalog/integrations?providerKey=tcgplayer&unitKey=pokemon", Some("staff"))).await;
    assert!(
        page.contains(r#"<form id="wb-evidence-open" method="get" action="/catalog/integrations" data-patch><input type="hidden" name="providerKey" value="tcgplayer"><input type="hidden" name="unitKey" value="pokemon"></form>"#),
        "the rows' GET form: {page}"
    );
    assert!(page.contains(r#"formaction="/catalog/integrations/evidence/obs_1""#), "a row's Evidence: {page}");
    assert!(page.contains(r#"<dialog id="evidence-sheet"></dialog>"#), "the empty sheet an answer replaces: {page}");

    // With JavaScript the answer is the sheet alone, drawn open with the API's facts.
    let (status, _, html) = pilot.send(opened(&format!("{EVIDENCE}/obs_1?providerKey=tcgplayer&unitKey=pokemon"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(pilot.catalog_calls().iter().any(|c| c.path == "/api/catalog/source-observations/obs_1/evidence"));
    assert!(!html.contains("<title>"), "only the sheet: {html}");
    assert!(html.contains(r#"id="evidence-sheet""#) && html.contains(" open"), "{html}");
    assert!(html.contains(r#"data-catalog-observation-evidence="loaded""#) && html.contains("Sprigatito"), "{html}");
    assert!(
        html.contains("https://example.test/sv1-001")
            && html.contains("Rarity: Double Rare")
            && html.contains("Paldean Fates booster"),
        "{html}"
    );
    assert!(html.contains("Name differs from pokemontcgio") && html.contains("Observed by the nightly import"), "{html}");
    assert!(
        html.contains(r#"action="/catalog/integrations/promotion?providerKey=tcgplayer&amp;unitKey=pokemon""#)
            && html.contains(r#"<input type="hidden" name="observation" value="obs_1">"#)
            && html.contains(r#"value="preview-checked""#),
        "an eligible row's Preview promotion previews it: {html}"
    );
    assert!(!html.contains("disabled"), "{html}");

    // An observation the API has no evidence for is the sheet's error, its footer blocked.
    let (status, _, html) = pilot.send(opened(&format!("{EVIDENCE}/obs_missing?providerKey=tcgplayer&unitKey=pokemon"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains(r#"data-catalog-observation-evidence="error""#), "{html}");
    assert!(html.contains("disabled") && !html.contains("preview-checked"), "{html}");
}

#[tokio::test]
async fn a_candidates_promote_sends_the_version_read_once_the_api_checks_it() {
    let pilot = Pilot::new().await;
    // Before the API checks the version, Promote is admin-web's.
    let (_, _, html) = pilot.send(get("/catalog/integrations?providerKey=tcgplayer", Some("staff"))).await;
    assert!(!html.contains(r#"value="promote""#), "{html}");
    let at = "/catalog/integrations?providerKey=tcgplayer&candidatePromote=versioned";
    let (_, _, html) = pilot.send(get(at, Some("staff"))).await;
    assert!(
        html.contains(r#"data-catalog-primary-workbench-command="candidate-promote""#)
            && html.contains(r#"<input type="hidden" name="version" value="4">"#)
            && html.contains(r#"value="promote""#),
        "{html}"
    );
    let post_to = "/catalog/integrations/candidates/cand_1?providerKey=tcgplayer&candidatePromote=versioned";
    let reason = "reason=Promote+from+the+scope-first+Catalog+sync+workbench.";
    let (status, headers, _) = pilot.send(post(post_to, &format!("command=promote&version=4&{reason}"), false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert!(headers[header::LOCATION].to_str().unwrap().contains("done=queued"));
    assert_eq!(
        last_write(&pilot, "/admin/merge-candidates/cand_1/promote"),
        json!({ "reason": "Promote from the scope-first Catalog sync workbench.", "expectedVersion": 4, "conflictResolutions": [] })
    );
    // A candidate that moved since the read is admin-web's stale message; no version is not offered.
    let (status, _, html) = pilot.send(post(post_to, &format!("command=promote&version=3&{reason}"), false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.contains("The merge candidate changed after this page loaded it"), "{html}");
    let before = daily_writes(&pilot).len();
    let (status, _, _) = pilot.send(post(post_to, "command=promote", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(daily_writes(&pilot).len(), before);
}

/// The daily surface reads the address names, decoded: the last one.
fn last_daily_read(pilot: &Pilot) -> String {
    let calls = pilot.calls.lock().unwrap();
    let read = calls.iter().rev().find(|c| c.path.contains("/workbench-surfaces/daily?")).expect("a daily read");
    percent_encoding::percent_decode_str(read.path.split_once("location=").unwrap().1).decode_utf8_lossy().into_owned()
}

/// The body of the last write to `rest` under the Source Observations API.
fn last_write(pilot: &Pilot, rest: &str) -> Value {
    let path = format!("/api/catalog/source-observations{rest}");
    let write = daily_writes(pilot).into_iter().rev().find(|c| c.path == path).unwrap_or_else(|| panic!("no write to {path}"));
    serde_json::from_str(&write.body).unwrap()
}

#[tokio::test]
async fn preview_promotion_sends_the_reads_selection_and_confirmation_and_the_commit_presents_its_token() {
    let pilot = Pilot::new().await;
    let promotion = "/catalog/integrations/promotion?providerKey=tcgplayer";
    let (_, _, page) = pilot.send(get("/catalog/integrations?providerKey=tcgplayer", Some("staff"))).await;
    assert!(
        page.contains(r#"formaction="/catalog/integrations/promotion?providerKey=tcgplayer""#)
            && page.contains(r#"value="preview-checked""#),
        "the review bar's Preview promotion posts the checked rows to the pilot: {page}"
    );
    assert!(!page.contains("Preview on admin-web"), "{page}");
    let promotes = |pilot: &Pilot| daily_writes(pilot).iter().filter(|c| c.path.contains("/bulk-promote/")).count();

    // The checked row (the review form's other fields ride along), previewed with the read's confirmation.
    let (status, headers, _) = pilot.send(post(promotion, "phase=preview-checked&observation=obs_1&reason=", false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let to = headers[header::LOCATION].to_str().unwrap().to_owned();
    assert_eq!(
        to,
        "/catalog/integrations?providerKey=tcgplayer&section=promotion-preview&selectedObservationIds=obs_1&promotionPreviewId=tok_1"
    );
    let descriptor = promotion_descriptor("tcgplayer:pokemon:card");
    assert_eq!(
        last_write(&pilot, "/bulk-promote/preview"),
        json!({ "promoteAsDraft": false, "confirmation": descriptor["confirmation"], "observationIds": ["obs_1"] })
    );
    assert!(!last_daily_read(&pilot).contains("promotionPreviewId"), "the command's read does not preview again");

    // The landing previews again for the create stage: fresh, validated, the commit offered.
    let (status, _, html) = pilot.send(get(&to, Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(last_daily_read(&pilot).contains("promotionPreviewId=tok_1"), "the read previews the held token");
    assert!(html.contains(r#"data-catalog-promotion-preview="fresh""#), "{html}");
    assert!(html.contains("Validated every eligible observation (1) before any Catalog write."), "{html}");
    assert!(html.contains("I confirm this will promote the eligible observations from Scarlet &amp; Violet (1)."), "{html}");
    assert!(html.contains(r#"value="execute">"#), "the commit is not disabled: {html}");
    assert!(html.contains(r#"href="/catalog/catalog-items?source=tcgplayer""#), "the Catalog Items handoff: {html}");

    // A commit needs its box, and the draft choice the preview bound.
    let held = to.replace("/catalog/integrations?", "/catalog/integrations/promotion?");
    let before = promotes(&pilot);
    let (status, _, html) = pilot.send(post(&held, "phase=execute", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(html.contains("Confirm the previewed impact before creating or updating Catalog Items."), "{html}");
    let (status, _, html) = pilot.send(post(&held, "phase=execute&draft=true&confirm=true", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(html.contains("The promote-as-draft choice changed since this preview."), "{html}");
    assert_eq!(promotes(&pilot), before, "neither was sent");

    let (status, headers, _) = pilot.send(post(&held, "phase=execute&confirm=true", false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let landed = headers[header::LOCATION].to_str().unwrap().to_owned();
    assert!(
        landed.starts_with("/catalog/integrations?providerKey=tcgplayer&jobId=job_p1&section=promotion-result&done=queued"),
        "{landed}"
    );
    assert!(!landed.contains("promotionPreviewId") && !landed.contains("selectedObservationIds"), "{landed}");
    assert_eq!(
        last_write(&pilot, "/bulk-promote/jobs"),
        json!({ "promoteAsDraft": false, "confirmation": descriptor["confirmation"], "observationIds": ["obs_1"],
            "previewToken": "tok_1" })
    );

    // A token the API finds stale is its refusal, and the page asks for a preview again.
    let stale = "/catalog/integrations/promotion?providerKey=tcgplayer&section=promotion-preview\
                 &selectedObservationIds=obs_1&promotionPreviewId=tok_stale";
    let (status, _, html) = pilot.send(post(stale, "phase=execute&confirm=true", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(html.contains("The promotion preview is stale. Preview again before promoting."), "{html}");
    assert!(!html.contains("tok_stale"), "the refusal drops the token: {html}");
    let (_, _, html) = pilot.send(get(&stale.replace("/promotion?", "?"), Some("staff"))).await;
    assert!(html.contains(r#"data-catalog-promotion-preview="stale""#) && html.contains(r#"value="execute" disabled"#), "{html}");
    // An identity the preview cannot resolve blocks the commit.
    let (_, _, html) =
        pilot.send(get(&stale.replace("/promotion?", "?").replace("tok_stale", "tok_blocked"), Some("staff"))).await;
    assert!(html.contains(r#"value="execute" disabled"#) && html.contains("identity can&#39;t be resolved: 1."), "{html}");

    // The create stage's Preview: the working set's selection with the draft choice, or the scope.
    let (status, headers, _) = pilot.send(post(&held, "phase=preview&draft=true", false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let to = headers[header::LOCATION].to_str().unwrap().to_owned();
    assert!(to.ends_with("&selectedObservationIds=obs_1&promotionPreviewId=tok_draft&promoteAsDraft=true"), "{to}");
    assert_eq!(last_write(&pilot, "/bulk-promote/preview")["observationIds"], json!(["obs_1"]));
    let (_, _, html) = pilot.send(get(&to, Some("staff"))).await;
    assert!(html.contains("unresolved display identity: 1."), "{html}");
    let (status, headers, _) = pilot
        .send(post(
            &to.replace("/catalog/integrations?", "/catalog/integrations/promotion?"),
            "phase=execute&draft=true&confirm=true",
            false,
        ))
        .await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert!(headers[header::LOCATION].to_str().unwrap().contains("jobId=job_p2"));
    let (status, _, _) = pilot.send(post(promotion, "phase=preview", false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let sent = last_write(&pilot, "/bulk-promote/preview");
    assert!(sent["observationIds"].is_null() && sent["scope"] == descriptor["scope"], "the scope: {sent}");

    // Refused before any write: nothing checked from the review bar, more than the address carries, a phase it has not.
    let before = promotes(&pilot);
    let (status, _, html) = pilot.send(post(promotion, "phase=preview-checked&reason=", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.contains("no selected observation is eligible for promotion preview"), "{html}");
    let many: String = (0..51).map(|i| format!("&observation=obs_{i}")).collect();
    let (status, _, html) = pilot.send(post(promotion, &format!("phase=preview{many}"), false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.contains("Check at most 50 Source Observations to preview at once."), "{html}");
    let (status, _, _) = pilot.send(post(promotion, "phase=publish", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    let (status, _, _) = pilot.send(post_as("catalog-viewer", promotion, "phase=preview", false)).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "catalog.manage is needed");
    assert_eq!(promotes(&pilot), before);
}

#[tokio::test]
async fn a_units_preview_runs_on_its_own_working_set_and_a_read_without_the_promotion_offers_none() {
    let pilot = Pilot::new().await;
    let unit = "phase=preview-unit&unit=tcgplayer%3Apokemon%3Acard";
    // The unit's preview the read disables is not offered.
    let (status, _, html) = pilot.send(post("/catalog/integrations/promotion?providerKey=tcgplayer", unit, false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(html.contains("This action is not available here."), "{html}");
    // An open one previews the unit's scope with the unit's descriptor, and lands on its working set.
    let at = "/catalog/integrations/promotion?providerKey=tcgplayer&unitPreview=open";
    let (_, _, page) = pilot.send(get(&at.replace("/promotion?", "?"), Some("staff"))).await;
    assert!(page.contains(r#"value="preview-unit""#) && !page.contains("Preview TCGplayer singles on admin-web"), "{page}");
    let (status, headers, _) = pilot.send(post(at, unit, false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert_eq!(
        headers[header::LOCATION].to_str().unwrap(),
        "/catalog/integrations?providerKey=tcgplayer&unitKey=tcgplayer%3Apokemon%3Acard&importScope=en%3Asv1\
         &section=promotion-preview&promotionPreviewId=tok_1"
    );
    let sent = last_write(&pilot, "/bulk-promote/preview");
    let descriptor = promotion_descriptor("tcgplayer:pokemon:card");
    assert!(sent["observationIds"].is_null() && sent["confirmation"] == descriptor["confirmation"], "{sent}");

    // A read that does not offer the promotion: no preview or commit, here or on admin-web, and a post is refused.
    let (_, _, html) = pilot.send(get("/catalog/integrations?providerKey=legacy&section=promotion-preview", Some("staff"))).await;
    assert!(!html.contains("promotion preview on admin-web") && !html.contains(r#"value="execute""#), "{html}");
    let (_, _, html) = pilot.send(get("/catalog/integrations?providerKey=legacy", Some("staff"))).await;
    assert!(!html.contains("Preview on admin-web") && !html.contains(r#"value="preview-checked""#), "{html}");
    let before = daily_writes(&pilot).len();
    let (status, _, _) = pilot
        .send(post("/catalog/integrations/promotion?providerKey=legacy", "phase=preview-checked&observation=obs_1", false))
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(daily_writes(&pilot).len(), before);
}

#[tokio::test]
async fn without_javascript_a_rows_evidence_is_its_page_with_the_sheet_open() {
    let pilot = Pilot::new().await;
    let (status, _, html) =
        pilot.send(get(&format!("{EVIDENCE}/obs_1?providerKey=tcgplayer&unitKey=pokemon"), Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("<title>Catalog Integrations") && html.contains(r#"name="wb-stage""#), "the daily page: {html}");
    assert!(html.contains(r#"data-catalog-observation-evidence="loaded""#), "with the sheet open: {html}");

    // From a scope's workspace the page is the scope's.
    let (status, _, html) = pilot.send(get(&format!("{EVIDENCE}/obs_1?home=scp_paf"), Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("data-scope-workspace") && html.contains("Paldean Fates"), "the scope's page: {html}");
    assert!(html.contains(r#"data-catalog-observation-evidence="loaded""#), "{html}");
}

fn daily_writes(pilot: &Pilot) -> Vec<Call> {
    let calls = pilot.calls.lock().unwrap();
    calls
        .iter()
        .filter(|c| c.method == Method::POST && c.path.starts_with("/api/catalog/source-observations/"))
        .filter(|c| !c.path.ends_with("/catalog-sync-scope/state"))
        .cloned()
        .collect()
}

#[tokio::test]
async fn the_daily_workbench_draws_the_apis_read_with_its_stages_and_commands() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/integrations?providerKey=tcgplayer&unitKey=pokemon", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let mut calls = integrations_calls(&pilot);
    calls.sort();
    assert_eq!(
        calls,
        [
            "/api/catalog/source-observations/workbench-surfaces/daily/source-options?location=%2Fcatalog%2Fintegrations%3FproviderKey%3Dtcgplayer%26unitKey%3Dpokemon",
            "/api/catalog/source-observations/workbench-surfaces/daily?location=%2Fcatalog%2Fintegrations%3FproviderKey%3Dtcgplayer%26unitKey%3Dpokemon",
        ],
        "the page's own address is the surface's location, and the source options'"
    );
    assert!(html.contains("<title>Catalog Integrations"), "{html}");
    // The stages share a name, so one is open at a time; with rows to review, Review is.
    assert_eq!(html.matches(r#"name="wb-stage""#).count(), 3, "{html}");
    let review = html.find(r#"data-catalog-import-workflow-stage="review-changes""#).unwrap();
    let open = &html[html[..review].rfind("<details").unwrap()..review];
    assert!(open.contains(" open"), "the review stage opens: {open}");
    let sync = html.find(r#"data-catalog-import-workflow-stage="run-sync""#).unwrap();
    assert!(!html[html[..sync].rfind("<details").unwrap()..sync].contains(" open"), "{html}");
    assert!(html.contains(r#"aria-current="step""#), "the kit's steps mark the open one: {html}");
    assert!(html.contains(r#"data-catalog-daily-health-status="degraded""#), "a degraded transport: {html}");
    assert!(!html.contains("data-catalog-daily-governance-status"), "{html}");

    // Each command's form patches the page with JavaScript and posts without it.
    assert_eq!(
        page_body(&html).matches("data-patch").count(),
        10,
        "the sync's, a failed unit's retry, the job's, the candidate's, its split, the review's, its Evidence, a unit's Sync and Reapply and the create stage's: {html}"
    );
    // The sync's form carries the working set, the scope and every unit, the eligible one checked.
    assert!(html.contains(r#"action="/catalog/integrations/catalog-sync?providerKey=tcgplayer&amp;unitKey=pokemon""#), "{html}");
    assert!(
        html.contains(r#"name="units" value="tcgplayer:pokemon:card""#) && html.contains(r#"value="lorcast:pokemon:card""#),
        "{html}"
    );
    let eligible = html.find(r#"name="selected" value="tcgplayer:pokemon:card""#).unwrap();
    assert!(html[eligible..].split('>').next().unwrap().contains("checked"), "{html}");
    let blocked = html.find(r#"name="selected" value="lorcast:pokemon:card""#).unwrap();
    assert!(html[blocked..].split('>').next().unwrap().contains("disabled"), "an ineligible unit: {html}");
    assert!(html.contains("No active profile.") && html.contains("TCGplayer"), "its blocker and the credit provider: {html}");

    // The failed job offers what the API says it allows.
    assert!(html.contains(r#"action="/catalog/integrations/jobs/job_1?providerKey=tcgplayer&amp;unitKey=pokemon""#), "{html}");
    assert!(html.contains(r#"name="command" value="retry""#) && html.contains(r#"name="command" value="cancel""#), "{html}");
    assert!(!html.contains(r#"value="resume""#), "{html}");
    assert!(html.contains("3/10 work units, 30% complete") && html.contains("Cache: 4 hits, 8 misses"), "{html}");

    // Review: a box for the reviewable row only, the status links, the pager and the bulk actions.
    assert!(
        html.contains(r#"name="observation" value="obs_1""#) && !html.contains(r#"name="observation" value="obs_2""#),
        "{html}"
    );
    assert!(html.contains(r#"href="/catalog/source-observations/obs_1""#), "the pilot's observation page: {html}");
    assert!(
        html.contains(r#"href="/catalog/integrations?providerKey=tcgplayer&amp;unitKey=pokemon&amp;filter.status=observed""#),
        "a status link keeps the working set: {html}"
    );
    assert!(
        html.contains(
            r#"href="/catalog/integrations?providerKey=tcgplayer&amp;unitKey=pokemon&amp;reviewOffset=25&amp;section=source-observation-review" rel="next""#
        ),
        "the API's next page: {html}"
    );
    assert!(!html.contains(r#"rel="prev""#), "no previous page on the first: {html}");
    assert!(html.contains("1–25 of 30 (page 1 of 2)"), "{html}");
    assert!(html.contains(r#"name="action" value="defer""#) && html.contains(r#"name="action" value="reject""#), "{html}");
    assert!(html.contains(r#"name="reason""#), "{html}");
    assert!(!html.contains(r#"value="promote""#), "the read offers no candidate promote here: {html}");
    assert!(!html.contains("blocking conflicts runs on admin-web"), "no candidate has a blocking conflict: {html}");
    assert!(html.contains("Sprigatito 001"), "the merge candidate: {html}");

    let section = pilot.stylesheet(&html, "sections/catalog").await.unwrap();
    assert!(
        section.contains(".daily-page__stage-box") && section.contains(".steps__"),
        "the page's and the kit's rules: {section}"
    );
}

#[tokio::test]
async fn the_workset_draws_each_units_state_and_its_sync_and_reapply_and_opens_its_scope() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/integrations?providerKey=tcgplayer&unitKey=pokemon", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let start = html.find(r#"data-catalog-source-scope-workset="degraded""#).expect("the workset draws");
    let steps = html.find(r#"name="wb-stage""#).unwrap();
    assert!(start < steps, "above the steps, as admin-web has it");
    assert!(html[..start].contains(r#"data-catalog-import-context-bar="true""#), "below the context bar");
    let panel = &html[start..steps];
    assert!(panel.contains("tcgplayer / en / Scarlet &amp; Violet") && panel.contains("Degraded"), "{panel}");
    assert!(panel.contains("<dd>4</dd>") && panel.contains("<dd>7</dd>") && panel.contains("<dd>1</dd>"), "the counts: {panel}");
    // Each unit: who, its state and counts, its scope's working set on the pilot, and its commands' states.
    assert!(panel.contains(r#"data-catalog-source-scope-unit="tcgplayer:pokemon:card""#), "{panel}");
    assert!(panel.contains("9 observed · 4 changed · 7 promoted") && panel.contains("profile 3"), "{panel}");
    assert!(
        panel.contains(r#"href="/catalog/integrations?providerKey=tcgplayer&amp;unitKey=tcgplayer%3Apokemon%3Acard&amp;importScope=en%3Asv1""#),
        "the unit's scope opens on the pilot: {panel}"
    );
    // Sync and Reapply are the unit's own forms, posting the working set and naming the unit.
    assert_eq!(panel.matches("<form").count(), 2, "{panel}");
    assert!(
        panel.contains(r#"<form method="post" action="/catalog/integrations/units?providerKey=tcgplayer&amp;unitKey=pokemon" data-patch data-catalog-primary-workbench-command="scope.import" data-state="available">"#),
        "{panel}"
    );
    assert!(panel.contains(r#"<input type="hidden" name="unit" value="tcgplayer:pokemon:card">"#), "{panel}");
    assert!(panel.contains(r#"name="command" value="import">Sync TCGplayer singles</button>"#), "{panel}");
    assert!(panel.contains(r#"name="command" value="reapply">Reapply TCGplayer singles</button>"#), "{panel}");
    // Preview is closed here, so it is its state, with no way to it on admin-web.
    assert!(panel.contains(r#"data-catalog-primary-workbench-command="observation.promote" data-state="disabled""#), "{panel}");
    assert!(!panel.contains("on admin-web</a>"), "{panel}");
    // A unit without a key or profile says so, and why its commands are closed; with no scopes it
    // has no form.
    assert!(panel.contains(r#"data-catalog-source-scope-unit="lorcast""#) && panel.contains("No active unit"), "{panel}");
    assert!(panel.contains("No active profile") && !panel.contains(r#"value="lorcast""#), "{panel}");

    // A reader sees the workset without the way to run it.
    let (_, _, html) =
        pilot.send(get("/catalog/integrations?providerKey=tcgplayer&unitKey=pokemon", Some("catalog-reader"))).await;
    let start = html.find("data-catalog-source-scope-workset=").unwrap();
    let panel = &html[start..html.find(r#"name="wb-stage""#).unwrap()];
    assert!(panel.contains("Open source scope") && !panel.contains("<form"), "{panel}");

    // Without units nothing draws.
    let (_, _, html) = pilot.send(get("/catalog/integrations?providerKey=stopped", Some("staff"))).await;
    assert!(!html.contains("data-catalog-source-scope-workset"), "{html}");
}

#[tokio::test]
async fn the_review_stages_alias_review_is_narrowed_as_the_address_narrows_it() {
    let pilot = Pilot::new().await;
    let at = "providerKey=tcgplayer&unitKey=pokemon&aliasType=language-edition&reviewStatuses=rejected%2Cpending\
              &targetKind=catalog-item&targetId=cat_1";
    let (status, _, html) = pilot.send(get(&format!("/catalog/integrations?{at}"), Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let want = "/api/catalog/alias-review?providerKey=tcgplayer&aliasType=language-edition&reviewStatuses=rejected%2Cpending\
                &targetKind=catalog-item&targetId=cat_1";
    let reads: Vec<String> = pilot
        .calls
        .lock()
        .unwrap()
        .iter()
        .filter(|c| c.path.starts_with("/api/catalog/alias-review"))
        .map(|c| c.path.clone())
        .collect();
    assert_eq!(reads, [want], "read once, with the API's route context's narrowing");
    assert!(html.contains(r#"data-alias-review="all-scopes""#), "{html}");
}

#[tokio::test]
async fn the_review_stage_folds_the_providers_alias_review_and_its_commands_land_on_the_working_set() {
    let pilot = Pilot::new().await;
    let at = "providerKey=tcgplayer&unitKey=pokemon";
    let (status, _, html) = pilot.send(get(&format!("/catalog/integrations?{at}"), Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(
        pilot.calls.lock().unwrap().iter().any(|c| c.path == "/api/catalog/alias-review?providerKey=tcgplayer"),
        "read for the provider the surface names, as admin-web's selectedScopeAliasReview"
    );
    // Folded inside the review stage, after its status links and outside the review's own form.
    let review = html.find(r#"data-catalog-import-workflow-stage="review-changes""#).unwrap();
    let part = html.find(r#"data-alias-review="all-scopes""#).expect("the alias review draws");
    assert!(part > review && part > html.find("wb-review").unwrap(), "{html}");
    assert!(html[..part].rfind("<form").is_none_or(|f| html[f..part].contains("</form>")), "not inside a form: {html}");
    let part = &html[part..];
    assert!(part.contains("1 pending alias candidates") || part.contains("Charizard"), "{part}");
    assert!(part.contains(r#"action="/catalog/integrations/aliases?providerKey=tcgplayer&amp;unitKey=pokemon""#), "{part}");

    // Accept posts the alias review's command and lands on the working set, queued.
    let (status, headers, _) = pilot
        .send(post(&format!("/catalog/integrations/aliases?{at}"), "intent=alias.accept&alias_hashes=ah_glurak", false))
        .await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let to = headers[header::LOCATION].to_str().unwrap();
    assert!(
        to.starts_with("/catalog/integrations?providerKey=tcgplayer&unitKey=pokemon") && to.contains("done=alias-accepted"),
        "{to}"
    );
    let sent = |pilot: &Pilot| -> Vec<Value> {
        pilot
            .catalog_writes()
            .iter()
            .filter(|c| c.path == "/api/catalog/alias-review/commands")
            .map(|c| serde_json::from_str(&c.body).unwrap())
            .collect()
    };
    assert_eq!(sent(&pilot), [json!({ "intent": "accept", "aliasHashes": "ah_glurak" })]);

    // Auto-accept eligible leaves the rule to Catalog; defer writes nothing.
    let picked = "intent=alias.accept-eligible&picked=ah_glurak&picked=ah_dracaufeu";
    let (status, _, _) = pilot.send(post(&format!("/catalog/integrations/aliases?{at}"), picked, false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert_eq!(
        sent(&pilot).last().unwrap(),
        &json!({ "intent": "accept", "aliasHashes": "ah_glurak,ah_dracaufeu", "eligibleOnly": true })
    );
    let (status, headers, _) = pilot
        .send(post(&format!("/catalog/integrations/aliases?{at}"), "intent=alias.defer&alias_hashes=ah_glurak", false))
        .await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let to = headers[header::LOCATION].to_str().unwrap().to_owned();
    assert!(to.contains("done=alias-deferred"), "{to}");
    assert_eq!(sent(&pilot).len(), 2, "a defer writes nothing");
    let (_, _, html) = pilot.send(get(&to, Some("staff"))).await;
    assert!(html.contains("Left for later") && html.contains("Nothing was recorded."), "{html}");

    // A reject without its reason sends nothing and draws the page with the form's message.
    let (status, _, html) = pilot
        .send(post(&format!("/catalog/integrations/aliases?{at}"), "intent=alias.reject&alias_hashes=ah_glurak", false))
        .await;
    assert_ne!(status, StatusCode::SEE_OTHER, "{html}");
    assert!(html.contains(r#"data-catalog-import-workflow-stage="review-changes""#), "the workbench again: {html}");
    assert_eq!(sent(&pilot).len(), 2);

    // A reader sees the review with its commands off; a review that does not read draws nothing.
    let (_, _, html) = pilot.send(get(&format!("/catalog/integrations?{at}"), Some("catalog-reader"))).await;
    let part = &html[html.find(r#"data-alias-review="all-scopes""#).unwrap()..];
    assert!(part.contains("disabled"), "{part}");
    let (status, _, html) = pilot.send(get(&format!("/catalog/integrations?{at}"), Some("queue-down"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(!html.contains("data-alias-review"), "{html}");
}

#[tokio::test]
async fn the_import_context_draws_the_providers_units_and_scope_selects_from_the_source_options() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/integrations?providerKey=tcgplayer&unitKey=pokemon", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let start = html.find(r#"data-catalog-import-context-bar="true""#).unwrap();
    let bar = &html[html[..start].rfind("<details").unwrap()..];
    let bar = &bar[..bar.find("</details>").unwrap()];
    // A chosen scope: the bar is its one line, closed, and its form a GET of the workbench.
    assert!(!bar[..bar.find('>').unwrap()].contains(" open"), "{bar}");
    assert!(bar.contains("tcgplayer · tcgplayer:pokemon:card · en/sv1 — edit"), "{bar}");
    assert!(bar.contains(r#"<form method="get" action="/catalog/integrations""#), "{bar}");
    // The provider's units, the chosen one selected; a provider or unit change clears what hangs on it.
    assert!(bar.contains(r#"<option value="tcgplayer" selected>TCGplayer</option>"#), "{bar}");
    assert!(
        bar.contains(r#"<option value="tcgplayer:pokemon:card" selected>"#)
            && bar.contains(r#"value="tcgplayer:pokemon:sealed""#),
        "{bar}"
    );
    assert!(!bar.contains(r#"value="lorcast:pokemon:card""#), "another provider's unit: {bar}");
    assert!(bar.contains(r#"data-clears="unitKey profileVersion importScope productId"#), "{bar}");
    // A select per mapped option kind, the expansions narrowed to the chosen language.
    assert!(bar.contains(r#"name="languageCode""#) && bar.contains(r#"name="expansionId""#), "{bar}");
    assert!(bar.contains(r#"data-query-kind="expansions""#), "{bar}");
    assert!(!bar.contains(r#"data-query-kind="rarities""#), "a kind no route field takes gets no select: {bar}");
    assert!(bar.contains(r#"<option value="sv1" selected data-parent="en">"#) && bar.contains(r#"value="sv2""#), "{bar}");
    assert!(!bar.contains(r#"value="sv1a""#), "a Japanese set under English: {bar}");
    assert!(
        bar.contains(
            r#"<input type="hidden" name="expansionName" value="Scarlet &amp; Violet" disabled data-label-for="expansionId">"#
        ),
        "a level's name goes only with the script: {bar}"
    );
    assert!(!bar.contains(r#"name="importScope""#), "guided selects replace the text box: {bar}");
    assert!(bar.contains(r#"name="profileVersion" value="3""#), "the unit's active profile: {bar}");
    // The source options and their controls post to the pilot with the working set.
    assert!(
        bar.contains(r#"data-catalog-source-options-status="ready""#) && bar.contains("5 options · 3/3 groups loaded"),
        "{bar}"
    );
    let refresh = r#"action="/catalog/integrations/source-options?providerKey=tcgplayer&amp;unitKey=pokemon""#;
    assert_eq!(bar.matches(refresh).count(), 5, "Refresh all, three Reloads and the expansions' Force refresh: {bar}");
    assert!(bar.contains(r#"name="action" value="force-refresh-all""#), "{bar}");

    // Without the populated read, the skeleton's kinds still draw the selects, with what is chosen.
    let (status, _, html) = pilot.send(get("/catalog/integrations?providerKey=nooptions", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains(r#"<option value="sv1" selected>sv1</option>"#), "the chosen value, by itself: {html}");
    assert!(html.contains(r#"data-catalog-source-options-status="unavailable""#), "{html}");
}

#[tokio::test]
async fn the_jobs_stage_draws_a_loading_line_and_its_import_preflight_comes_once_it_is_read() {
    let pilot = Pilot::new().await;
    let at = "providerKey=tcgplayer&unitKey=pokemon";
    let preflight = "/api/catalog/source-observations/workbench-surfaces/daily/import-preview";
    let (status, _, html) = pilot.send(get(&format!("/catalog/integrations?{at}"), Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let part = &html[html.find("<corten-live src=\"/catalog/integrations/import-preview?").expect(&html)..];
    let part = &part[..part.find("</corten-live>").unwrap()];
    assert!(
        part.starts_with(r#"<corten-live src="/catalog/integrations/import-preview?providerKey=tcgplayer&amp;unitKey=pokemon">"#),
        "{part}"
    );
    assert!(part.contains("Loading import preflight"), "{part}");
    // Where no stream will bring it, the link to the page's own address with the preflight read in.
    assert!(
        part.contains(
            r#"href="/catalog/integrations?providerKey=tcgplayer&amp;unitKey=pokemon&amp;preflight=true" rel="nofollow">Read the import preflight</a>"#
        ) && !part.contains("<noscript>"),
        "{part}"
    );
    assert!(pilot.calls_to(preflight).is_empty(), "the page does not wait for the provider's plan");

    // The fragment: the preflight the API planned and summarized, for the same location.
    let events = pilot.events(&format!("/catalog/integrations/import-preview?{at}"), "staff", 2).await;
    let kinds: Vec<_> = events.iter().map(|(event, _)| event.as_str()).collect();
    assert_eq!(kinds, ["patch", "end"], "one fragment, then the stream ends: {events:?}");
    let fragment = &events[0].1;
    for text in [
        r#"data-catalog-import-preview="ready""#,
        r#"data-catalog-import-preview-unit="tcgplayer:pokemon:card""#,
        r#"data-catalog-import-preview-scope="en:sv1""#,
        r#"data-catalog-import-preview-strategy="bulk-first""#,
        "Targets: 2",
        "Bulk first strategy",
        "Checked usage check",
        "<dd>150</dd>",
        "<dd>catalog-page / price-page</dd>",
        "<dd>Prices lag by an hour.</dd>",
        "<dd>plan-cards, plan-prices</dd>",
    ] {
        assert!(fragment.contains(text), "{text}: {fragment}");
    }
    assert_eq!(
        pilot.calls_to(preflight).last().map(|c| c.path.clone()).unwrap_or_default(),
        format!("{preflight}?location=%2Fcatalog%2Fintegrations%3FproviderKey%3Dtcgplayer%26unitKey%3Dpokemon")
    );

    // A provider past the API's deadline says so; no preflight, or a read that fails, leaves nothing.
    let events = pilot.events("/catalog/integrations/import-preview?providerKey=slow", "staff", 1).await;
    assert!(
        events[0].1.contains(r#"data-catalog-deferred-panel="unavailable""#) && events[0].1.contains("Import preflight"),
        "{events:?}"
    );
    for at in ["providerKey=nopreview", "providerKey=broken"] {
        let events = pilot.events(&format!("/catalog/integrations/import-preview?{at}"), "staff", 1).await;
        assert!(!events[0].1.contains("Import preflight") && !events[0].1.contains("Loading"), "{at}: {events:?}");
    }
}

#[tokio::test]
async fn without_javascript_the_import_preflights_link_is_the_page_with_the_preflight_read_in() {
    let pilot = Pilot::new().await;
    let preflight = "/api/catalog/source-observations/workbench-surfaces/daily/import-preview";
    let at = "providerKey=tcgplayer&unitKey=pokemon";
    let (status, _, html) = pilot.send(get(&format!("/catalog/integrations?{at}&preflight=true"), Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("<title>Catalog Integrations") && html.contains(r#"name="wb-stage""#), "the daily page: {html}");
    assert!(
        html.contains(r#"data-catalog-import-preview="ready""#) && html.contains("Targets: 2") && html.contains("<dd>150</dd>"),
        "the preflight, drawn in the page: {html}"
    );
    assert!(!html.contains("/catalog/integrations/import-preview?") && !html.contains("Loading import preflight"), "{html}");
    assert_eq!(
        pilot.calls_to(preflight).last().map(|c| c.path.clone()).unwrap_or_default(),
        format!("{preflight}?location=%2Fcatalog%2Fintegrations%3FproviderKey%3Dtcgplayer%26unitKey%3Dpokemon")
    );

    // A provider past the API's deadline says so; no preflight, or a read that fails, leaves nothing.
    let (status, _, html) = pilot.send(get("/catalog/integrations?providerKey=slow&preflight=true", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains(r#"data-catalog-deferred-panel="unavailable""#) && html.contains("Import preflight"), "{html}");
    let (status, _, html) = pilot.send(get("/catalog/integrations?providerKey=nopreview&preflight=true", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(!html.contains("data-catalog-import-preview=") && !html.contains("Loading import preflight"), "{html}");

    // A command's forms do not carry the key: the working set is the page's, without it.
    const PREFLIGHT_KEY: &str = "preflight=";
    let (_, _, html) = pilot.send(get("/catalog/integrations?providerKey=tcgplayer&preflight=true", Some("staff"))).await;
    let actions: Vec<&str> = html.split("action=\"").skip(1).filter_map(|rest| rest.split('"').next()).collect();
    assert!(!actions.is_empty() && actions.iter().all(|action| !action.contains(PREFLIGHT_KEY)), "{actions:?}");

    // A scope's page reads it in for its own address, its link the scope's page.
    let (_, _, html) = pilot.send(get("/catalog/scopes/scp_paf?languageCode=ja", Some("staff"))).await;
    assert!(html.contains(r#"href="/catalog/scopes/scp_paf?languageCode=ja&amp;preflight=true" rel="nofollow""#), "{html}");
    let (status, _, html) = pilot.send(get("/catalog/scopes/scp_paf?preflight=true", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("data-scope-workspace") && html.contains("Paldean Fates"), "the scope's page: {html}");
    assert!(html.contains(r#"data-catalog-import-preview="ready""#), "{html}");
    assert!(
        pilot.calls_to(preflight).last().is_some_and(|c| c.path.ends_with("location=%2Fcatalog%2Fscopes%2Fscp_paf")),
        "the scope's location: {:?}",
        pilot.calls_to(preflight).last()
    );
}

#[tokio::test]
async fn every_page_has_one_toaster_the_layouts_or_the_catalog_pages_own() {
    let pilot = Pilot::new().await;
    // The layout's, outside <main>, where a page draws none of its own.
    let (_, _, html) = pilot.send(get("/catalog/integrations?providerKey=tcgplayer&unitKey=pokemon", Some("staff"))).await;
    assert_eq!(html.matches(r#"id="ui-toast""#).count(), 1, "{html}");
    let after = html.split_once("</main>").map_or("", |(_, after)| after);
    assert!(
        after.contains("That did not go through, and may not have been saved. Check and try again."),
        "the failed text: {after}"
    );
    // A catalog page with its own toaster (what the write before did) gets no second one.
    let (_, _, html) = pilot.send(get("/catalog/blueprints?has_components=true", Some("staff"))).await;
    assert_eq!(html.matches(r#"id="ui-toast""#).count(), 1, "{html}");
    let (main, after) = html.split_once("</main>").unwrap();
    assert!(main.contains(r#"id="ui-toast""#) && !after.contains(r#"id="ui-toast""#), "{html}");
}

#[tokio::test]
async fn a_source_options_control_reads_them_with_its_intent_and_lands_without_it() {
    let pilot = Pilot::new().await;
    let at = "providerKey=tcgplayer&unitKey=pokemon";
    let before = pilot.calls.lock().unwrap().len();
    let (status, headers, _) = pilot
        .send(post(&format!("/catalog/integrations/source-options?{at}"), "action=force-refresh&queryKind=expansions", false))
        .await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert_eq!(headers[header::LOCATION], format!("/catalog/integrations?{at}").as_str(), "no intent to send again on reload");
    let sent: Vec<String> = pilot.calls.lock().unwrap()[before..]
        .iter()
        .map(|c| c.path.clone())
        .filter(|path| path != "/api/auth/admin/session")
        .collect();
    assert_eq!(
        sent,
        [
            "/api/catalog/source-observations/workbench-surfaces/daily/source-options?location=%2Fcatalog%2Fintegrations%3FproviderKey%3Dtcgplayer%26unitKey%3Dpokemon%26sourceOptionAction%3Dforce-refresh%26sourceOptionQueryKind%3Dexpansions"
        ]
    );
    let before = pilot.calls.lock().unwrap().len();
    let (status, _, _) = pilot
        .send(post(&format!("/catalog/integrations/source-options?{at}"), "action=force-refresh-all&queryKind=expansions", false))
        .await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let sent = pilot.calls.lock().unwrap()[before..]
        .iter()
        .map(|c| c.path.clone())
        .find(|path| path.contains("/source-options?"))
        .unwrap_or_default();
    assert!(sent.ends_with("sourceOptionAction%3Dforce-refresh-all"), "refresh-all names no kind: {sent}");
    let before = pilot.calls.lock().unwrap().len();
    let (status, _, html) = pilot.send(post(&format!("/catalog/integrations/source-options?{at}"), "action=fetch", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(
        pilot.calls.lock().unwrap()[before..].iter().all(|c| !c.path.contains("sourceOptionAction")),
        "no read with an intent is sent"
    );
}

#[tokio::test]
async fn a_reader_sees_the_workbench_without_its_commands_and_a_stop_is_said() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/integrations?providerKey=tcgplayer", Some("catalog-reader"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(!html.contains(r#"name="observation""#) && !html.contains(r#"name="command""#), "{html}");
    let start = html.find(r#"data-catalog-primary-workbench-command="scope.sync""#).unwrap();
    let form = &html[start..start + html[start..].find("</form>").unwrap()];
    assert!(form.contains("disabled"), "Start is not the reader's: {form}");

    let (status, _, html) = pilot.send(get("/catalog/integrations?providerKey=stopped&section=import-jobs", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains(r#"data-catalog-daily-governance-status="stopped""#), "{html}");
    assert!(html.contains(r#"href="/catalog/integrations/settings?providerKey=stopped&amp;section=import-jobs""#), "{html}");
    let sync = html.find(r#"data-catalog-import-workflow-stage="run-sync""#).unwrap();
    assert!(html[html[..sync].rfind("<details").unwrap()..sync].contains(" open"), "the route's section: {html}");
    assert!(html.contains(">Kill switch active<"), "the flow's blocker: {html}");

    let (status, _, _) =
        pilot.send(post_as("catalog-reader", "/catalog/integrations/review", "action=defer&observation=obs_1", false)).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "catalog.manage, as the API asks");
    assert!(daily_writes(&pilot).is_empty());
}
#[tokio::test]
async fn tcgplayer_import_jobs_filter_by_operator_status_and_the_address_keeps_the_choice() {
    let pilot = Pilot::new().await;
    let at = "/catalog/integrations?providerKey=tcgplayer&section=import-jobs&jobStatus=failed";
    let (status, _, html) = pilot.send(get(at, Some("catalog-reader"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(
        integrations_calls(&pilot).iter().all(|call| !call.contains("jobStatus")),
        "the choice is the pilot's, never sent to the API: {:?}",
        integrations_calls(&pilot)
    );
    let start = html.find("data-catalog-import-job-status-filter=").expect("TCGplayer's jobs have the filter");
    let form = &html[html[..start].rfind("<form").unwrap()..start + html[start..].find("</form>").unwrap()];
    assert!(form.contains(r#"method="get" action="/catalog/integrations""#), "a GET form on the page itself: {form}");
    assert!(form.contains(r#"data-catalog-import-job-status-filter="failed""#), "the address's choice: {form}");
    assert!(
        form.contains(r#"<input type="hidden" name="providerKey" value="tcgplayer">"#)
            && form.contains(r#"<input type="hidden" name="section" value="import-jobs">"#)
            && !form.contains(r#"type="hidden" name="jobStatus""#),
        "Apply keeps the working set and sends the choice once: {form}"
    );
    assert!(
        form.contains(r#"name="jobStatus""#) && form.contains(r#"<option value="failed" selected>Failed</option>"#),
        "{form}"
    );
    let options: Vec<&str> =
        form.match_indices("<option").map(|(i, _)| &form[i..i + form[i..].find("</option>").unwrap()]).collect();
    let labels: Vec<&str> = options.iter().map(|o| &o[o.find('>').unwrap() + 1..]).collect();
    assert_eq!(
        labels,
        ["All statuses", "Queued", "Running", "Stale", "Retried", "Partial", "Failed", "Cancelled", "Completed"],
        "admin-web's options, in its order"
    );
    assert!(form.contains("<dt>Recent jobs</dt><dd>1</dd>") && form.contains("<dt>Failed</dt><dd>1</dd>"), "{form}");
    assert!(
        html.contains(r#"data-catalog-import-job-state="failed" data-catalog-import-job-operator-status="failed""#),
        "each row carries its status for the stylesheet: {html}"
    );
    assert!(
        html.contains("No Queued found") && !html.contains("No Failed found"),
        "an empty state for each status with no jobs: {html}"
    );

    let (_, _, html) =
        pilot.send(get("/catalog/integrations?providerKey=tcgplayer&jobStatus=bogus", Some("catalog-reader"))).await;
    assert!(html.contains(r#"data-catalog-import-job-status-filter="all""#), "an unknown status is all: {html}");
    assert!(html.contains(r#"<option value="all" selected>All statuses</option>"#), "{html}");
}

#[tokio::test]
async fn each_command_sends_the_apis_body_and_lands_on_the_working_set() {
    let pilot = Pilot::new().await;
    let at = "providerKey=tcgplayer&unitKey=pokemon";
    let body = "productDomain=pokemon&productForm=card&languageCode=en&referenceKind=expansion&scopeRecordId=sr_sv1\
        &units=tcgplayer%3Apokemon%3Acard&units=lorcast%3Apokemon%3Acard&selected=tcgplayer%3Apokemon%3Acard";
    let (status, headers, _) = pilot.send(post(&format!("/catalog/integrations/catalog-sync?{at}"), body, false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let landed = headers[header::LOCATION].to_str().unwrap().to_owned();
    assert!(
        landed.starts_with(&format!("/catalog/integrations?{at}&jobId=run_1&done=queued&afterWrite=")),
        "the run it queued: {landed}"
    );
    let sent: Value = serde_json::from_str(&daily_writes(&pilot)[0].body).unwrap();
    assert_eq!(daily_writes(&pilot)[0].path, "/api/catalog/source-observations/catalog-sync-scope/runs");
    let scope = &sent["scope"];
    assert_eq!(scope["scopeVersion"], "catalog-sync-scope-v2");
    assert_eq!(scope["providerParticipation"]["selectedUnitKeys"], json!(["tcgplayer:pokemon:card"]));
    assert_eq!(scope["providerParticipation"]["excludedUnitKeys"], json!(["lorcast:pokemon:card"]));
    assert_eq!(scope["reference"], json!({ "kind": "expansion", "scopeRecordId": "sr_sv1" }));
    assert!(sent.get("importAgain").is_none(), "{sent}");
    let again = format!("{body}&importAgain=true&previewedAt=2026-12-28T10:00:00Z");
    let other = Pilot::new().await;
    other.send(post(&format!("/catalog/integrations/catalog-sync?{at}"), &again, false)).await;
    let sent: Value = serde_json::from_str(&daily_writes(&other)[0].body).unwrap();
    assert_eq!((&sent["importAgain"], &sent["previewedAt"]), (&json!(true), &json!("2026-12-28T10:00:00Z")));

    // The page it lands on says so, and reads after the write.
    let before = pilot.calls.lock().unwrap().len();
    let (status, _, html) = pilot.send(get(&landed, Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(main_of(&html).contains(r#"role="status""#), "the outcome: {html}");
    let read =
        pilot.calls.lock().unwrap()[before..].iter().find(|c| c.path.contains("/workbench-surfaces/daily?")).cloned().unwrap();
    assert!(read.headers.contains_key("chase-sets-read-after-write"), "the receipt it carried: {:?}", read.headers);
    assert!(
        read.path.ends_with("%2Fcatalog%2Fintegrations%3FproviderKey%3Dtcgplayer%26unitKey%3Dpokemon%26jobId%3Drun_1"),
        "{}",
        read.path
    );

    let (status, headers, _) = pilot.send(post(&format!("/catalog/integrations/jobs/job_1?{at}"), "command=retry", false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert!(headers[header::LOCATION].to_str().unwrap().contains("done=queued"));
    let (_, headers, _) = pilot.send(post(&format!("/catalog/integrations/jobs/job_1?{at}"), "command=cancel", false)).await;
    assert!(headers[header::LOCATION].to_str().unwrap().contains("done=cancelled"));
    let (_, headers, _) =
        pilot.send(post(&format!("/catalog/integrations/review?{at}"), "action=defer&observation=obs_1", false)).await;
    assert!(headers[header::LOCATION].to_str().unwrap().contains("done=queued"));
    let (_, headers, _) = pilot
        .send(post(&format!("/catalog/integrations/review?{at}"), "action=reject&observation=obs_1&reason=Duplicate", false))
        .await;
    assert!(headers[header::LOCATION].to_str().unwrap().contains("done=queued"));
    let writes = daily_writes(&pilot);
    let paths: Vec<&str> = writes.iter().map(|c| c.path.as_str()).collect();
    assert_eq!(
        paths,
        [
            "/api/catalog/source-observations/catalog-sync-scope/runs",
            "/api/catalog/source-observations/integration-jobs/job_1/retry",
            "/api/catalog/source-observations/integration-jobs/job_1/cancel",
            "/api/catalog/source-observations/bulk-defer/jobs",
            "/api/catalog/source-observations/bulk-reject/jobs",
        ]
    );
    let defer: Value = serde_json::from_str(&writes[3].body).unwrap();
    assert_eq!(
        defer,
        json!({ "observationIds": ["obs_1"], "reason": "Deferred from the primary workbench; observation remains in review." })
    );
    let reject: Value = serde_json::from_str(&writes[4].body).unwrap();
    assert_eq!(reject, json!({ "observationIds": ["obs_1"], "reason": "Duplicate" }));
}

#[tokio::test]
async fn the_sync_draws_the_run_the_address_names_and_the_scopes_state_with_retry_for_a_failed_unit() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/integrations?providerKey=tcgplayer&jobId=run_1", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    // The run: its counts, and a child per provider unit, one with no child job.
    assert!(html.contains(r#"data-catalog-sync-run-id="run_1""#) && html.contains("Parent sync run run_1"), "{html}");
    assert!(html.contains(r#"data-catalog-sync-run-child="lorcast:pokemon:card""#) && html.contains("No child job"), "{html}");
    assert!(html.contains("Child enqueue failed") && html.contains("1/2"), "{html}");
    assert!(html.contains("Skipped: already imported") && !html.contains("Reused settled child job"), "{html}");
    assert!(html.contains(r#"type="checkbox" name="importAgain" value="true""#), "{html}");
    // A provider that spends credits is imported only in a batch, which has a credit limit: its preview is one press
    // away, also on the page a refused sync lands on. Importing again stays the operator's choice there.
    let refused = "productDomain=pokemon&referenceKind=expansion&scopeRecordId=sr_sv1&units=scrydex%3Apokemon%3Acard\
        &selected=scrydex%3Apokemon%3Acard";
    let (status, _, refused) = pilot.send(post("/catalog/integrations/catalog-sync?providerKey=tcgplayer", refused, false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{refused}");
    assert!(refused.contains("Preview a scope sync batch to import them."), "{refused}");
    for page in [&html, &refused] {
        let batch = page.split("data-catalog-sync-credit-batch").nth(1).and_then(|rest| rest.split("</form>").next());
        let batch = batch.unwrap_or_default();
        for field in [
            r#"name="scopeRecordIds" value="sr_sv1""#,
            r#"type="checkbox" name="importAgain" value="true""#,
            r#"name="intent" value="preview""#,
        ] {
            assert!(batch.contains(field), "{field}: {page}");
        }
        assert!(!batch.contains(r#"type="hidden" name="importAgain""#) && !batch.contains("checked"), "{batch}");
    }
    let read_at = html.split(r#"name="previewedAt" value=""#).nth(1).and_then(|rest| rest.split('"').next()).unwrap_or_default();
    assert!(read_at.parse::<jiff::Timestamp>().is_ok(), "when the page was read: {read_at:?}");
    // The scope's state, read with the scope the surface names; Retry provider only for the failed unit.
    let state = pilot.calls.lock().unwrap().iter().find(|c| c.path.ends_with("/catalog-sync-scope/state")).cloned().unwrap();
    let sent: Value = serde_json::from_str(&state.body).unwrap();
    assert_eq!(sent["scope"]["reference"]["scopeRecordId"], "sr_sv1");
    assert!(html.contains(r#"data-catalog-scope-sync-state-value="settled""#) && html.contains("Never completed"), "{html}");
    assert!(html.contains(r#"data-catalog-scope-sync-state-retry-unit="lorcast:pokemon:card""#), "{html}");
    assert!(!html.contains(r#"data-catalog-scope-sync-state-retry-unit="tcgplayer:pokemon:card""#), "{html}");
    let (status, headers, _) =
        pilot.send(post("/catalog/integrations/jobs/job_7?providerKey=tcgplayer&jobId=run_1", "command=retry", false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert!(headers[header::LOCATION].to_str().unwrap().contains("jobId=run_1"), "back on the run");
    assert_eq!(daily_writes(&pilot).last().unwrap().path, "/api/catalog/source-observations/integration-jobs/job_7/retry");

    // A reader sees the state without Retry provider; with no jobId there is no run.
    let (_, _, html) = pilot.send(get("/catalog/integrations?providerKey=tcgplayer", Some("catalog-reader"))).await;
    assert!(!html.contains("data-catalog-sync-run-id"), "{html}");
    assert!(html.contains("data-catalog-scope-sync-state-row"), "{html}");
    assert!(!html.contains("data-catalog-scope-sync-state-retry-unit"), "{html}");
    // A jobId that names no run (an import job's) draws none, and the page still answers.
    let (status, _, html) = pilot.send(get("/catalog/integrations?jobId=job_1", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(!html.contains("data-catalog-sync-run-id"), "{html}");
}

#[tokio::test]
async fn a_unit_the_sync_would_be_refused_for_starts_unchecked_with_its_reason() {
    let pilot = Pilot::new().await;
    let reason = "Spends credits and isn't imported with its current setup. Import it in a batch.";
    let tag = |html: &str, mark: &str| {
        let at = html.find(mark).unwrap_or_else(|| panic!("{mark}"));
        html[html[..at].rfind('<').unwrap()..].split('>').next().unwrap().to_owned()
    };
    let load = async |credits: &str| {
        let (status, _, html) =
            pilot.send(get(&format!("/catalog/integrations?providerKey=tcgplayer{credits}"), Some("staff"))).await;
        assert_eq!(status, StatusCode::OK);
        let start = html.find(r#"data-catalog-primary-workbench-command="scope.sync""#).expect("the sync's form");
        let form = html[start..].split("</form>").next().unwrap().to_owned();
        (html, form)
    };
    let scrydex = r#"name="selected" value="scrydex:pokemon:card""#;
    let tcgplayer = r#"name="selected" value="tcgplayer:pokemon:card""#;

    // Start as the page draws it syncs the rest of the set. The unit can still be checked: it may be imported by then.
    let (html, form) = load("&creditUnits=first").await;
    assert!(form.contains(&reason.replace('\'', "&#39;")) || form.contains(reason), "{form}");
    let (left_out, kept) = (tag(&form, scrydex), tag(&form, tcgplayer));
    assert!(!left_out.contains("checked") && !left_out.contains("disabled"), "{left_out}");
    assert!(left_out.contains("aria-describedby"), "{left_out}");
    assert!(kept.contains("checked") && !kept.contains("aria-describedby"), "{kept}");
    assert!(!tag(&form, r#"type="submit""#).contains("disabled"), "{form}");
    assert!(html.contains("data-catalog-sync-credit-batch"), "the batch is still offered");

    // With no other unit there is nothing this form can start, and the batch is the way on.
    let (html, form) = load("&creditUnits=only").await;
    assert!(tag(&form, scrydex).contains("disabled"), "{form}");
    assert!(tag(&form, r#"type="submit""#).contains("disabled"), "{form}");
    assert!(html.contains("data-catalog-sync-credit-batch"), "the batch is still offered");
    assert!(!html.contains("Unit selection required"), "a step the form does not offer");

    // An imported unit, or a read that does not say, stays as the read selected it, with no reason.
    let (_, form) = load("").await;
    assert!(tag(&form, tcgplayer).contains("checked") && !form.contains("Import it in a batch"), "{form}");
}

#[tokio::test]
async fn a_merge_candidate_is_ignored_or_deferred_with_admin_webs_reason() {
    let pilot = Pilot::new().await;
    let at = "providerKey=tcgplayer&unitKey=pokemon";
    let (status, _, html) = pilot.send(get(&format!("/catalog/integrations?{at}"), Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let start = html.find(r#"data-catalog-primary-workbench-command="candidate""#).unwrap();
    let form = &html[html[..start].rfind("<form").unwrap()..start + html[start..].find("</form>").unwrap()];
    assert!(
        form.contains(r#"action="/catalog/integrations/candidates/cand_1?providerKey=tcgplayer&amp;unitKey=pokemon""#),
        "{form}"
    );
    assert!(form.contains("data-patch"), "{form}");
    let ignore = form.find(r#"value="ignore""#).unwrap();
    assert!(!form[form[..ignore].rfind("<button").unwrap()..].split('>').next().unwrap().contains("disabled"), "{form}");
    assert!(form.contains(r#"aria-label="Ignore: Sprigatito 001""#), "{form}");
    let defer = form.find(r#"value="defer""#).unwrap();
    assert!(
        form[form[..defer].rfind("<button").unwrap()..].split('>').next().unwrap().contains("disabled"),
        "a blocked defer: {form}"
    );
    assert!(!form.contains(r#"value="promote""#), "the read offers no candidate promote here: {form}");

    let (status, _, html) = pilot.send(get(&format!("/catalog/integrations?{at}"), Some("catalog-reader"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(!html.contains(r#"data-catalog-primary-workbench-command="candidate""#), "not the reader's: {html}");
    let (status, _, _) =
        pilot.send(post_as("catalog-reader", "/catalog/integrations/candidates/cand_1", "command=ignore", false)).await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let (status, headers, _) =
        pilot.send(post(&format!("/catalog/integrations/candidates/cand_1?{at}"), "command=ignore", false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert!(headers[header::LOCATION].to_str().unwrap().starts_with(&format!("/catalog/integrations?{at}&done=queued")));
    let (_, headers, _) =
        pilot.send(post(&format!("/catalog/integrations/candidates/cand_1?{at}"), "command=defer", false)).await;
    assert!(headers[header::LOCATION].to_str().unwrap().contains("done=queued"));
    let writes = daily_writes(&pilot);
    let paths: Vec<&str> = writes.iter().map(|c| c.path.as_str()).collect();
    assert_eq!(
        paths,
        [
            "/api/catalog/source-observations/admin/merge-candidates/cand_1/ignore",
            "/api/catalog/source-observations/admin/merge-candidates/cand_1/defer",
        ]
    );
    let sent: Value = serde_json::from_str(&writes[0].body).unwrap();
    assert_eq!(sent, json!({ "reason": "Ignore from the scope-first Catalog sync workbench." }));
    let sent: Value = serde_json::from_str(&writes[1].body).unwrap();
    assert_eq!(sent, json!({ "reason": "Defer from the scope-first Catalog sync workbench." }));

    let (status, _, html) = pilot.send(post("/catalog/integrations/candidates/cand_gone", "command=ignore", false)).await;
    assert_ne!(status, StatusCode::SEE_OTHER, "{html}");
    assert!(html.contains("That merge candidate no longer exists."), "{html}");
    let before = daily_writes(&pilot).len();
    let (status, _, _) = pilot.send(post("/catalog/integrations/candidates/cand_1", "command=promote", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "a command the form does not offer");
    assert_eq!(daily_writes(&pilot).len(), before, "it does not reach the API");
}

#[tokio::test]
async fn a_scopes_review_actions_queue_one_job_over_the_scope_to_promote_or_defer() {
    let pilot = Pilot::new().await;
    let module = |html: &str| {
        let start = html.find(r#"id="wb-scope-review""#).expect("the scope review actions");
        let end = start + html[start..].find("</section>").expect("its end");
        html[start..end].to_owned()
    };
    let (status, _, html) = pilot.send(get("/catalog/scopes/scp_paf", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let part = module(&html);
    assert!(part.contains("Scope review actions") && part.contains("Promote all ready"), "{part}");
    assert!(part.contains(r#"data-catalog-merge-candidate-bulk-promote="true""#), "{part}");
    assert!(part.contains(r#"data-catalog-merge-candidate-bulk-defer="true""#), "{part}");
    assert!(part.contains(r#"action="/catalog/integrations/candidates?home=scp_paf""#), "{part}");
    assert!(part.contains(r#"name="scopeRecordId" value="scp_paf""#), "{part}");
    assert!(part.contains(r#"name="reason""#) && part.contains("required"), "{part}");

    // Promote all ready queues one job over the scope and lands back on it.
    let (status, headers, _) =
        pilot.send(post("/catalog/integrations/candidates?home=scp_paf", "intent=promote&scopeRecordId=scp_paf", false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let to = headers[header::LOCATION].to_str().unwrap().to_owned();
    assert!(to.starts_with("/catalog/scopes/scp_paf?") && to.contains("done=queued"), "{to}");
    assert_eq!(
        last_write(&pilot, "/merge-candidate-bulk-jobs"),
        json!({ "kind": "merge-candidate-promote", "scopeRecordId": "scp_paf", "reason": null })
    );

    // Defer remainder carries its reason.
    let (status, _, _) = pilot
        .send(post(
            "/catalog/integrations/candidates?home=scp_paf",
            "intent=defer&scopeRecordId=scp_paf&reason=Conflicts+need+a+source+check",
            false,
        ))
        .await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert_eq!(
        last_write(&pilot, "/merge-candidate-bulk-jobs"),
        json!({ "kind": "merge-candidate-defer", "scopeRecordId": "scp_paf", "reason": "Conflicts need a source check" })
    );

    // A defer without its reason, an intent the form does not offer and a missing scope never reach
    // the API.
    let before = daily_writes(&pilot).len();
    let (status, _, html) = pilot
        .send(post("/catalog/integrations/candidates?home=scp_paf", "intent=defer&scopeRecordId=scp_paf&reason=+", false))
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    for body in ["intent=reject&scopeRecordId=scp_paf", "intent=promote&scopeRecordId="] {
        let (status, _, _) = pilot.send(post("/catalog/integrations/candidates?home=scp_paf", body, false)).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}");
    }
    assert_eq!(daily_writes(&pilot).len(), before, "nothing was sent");

    // A Catalog viewer sees the actions disabled, as admin-web draws them, and cannot send one.
    let (_, _, html) = pilot.send(get("/catalog/scopes/scp_paf", Some("catalog-viewer"))).await;
    let part = module(&html);
    let promote = part.find("Promote all ready").expect("the promote button");
    assert!(part[part[..promote].rfind("<button").unwrap()..promote].contains("disabled"), "{part}");
    let (status, _, _) = pilot
        .send(post_as("catalog-viewer", "/catalog/integrations/candidates", "intent=promote&scopeRecordId=scp_paf", false))
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(daily_writes(&pilot).len(), before, "nothing was sent");

    // Off a scope's own page there is no scope to act on, so the actions are not drawn.
    let (_, _, html) = pilot.send(get("/catalog/integrations?providerKey=tcgplayer&unitKey=pokemon", Some("staff"))).await;
    assert!(!html.contains(r#"id="wb-scope-review""#), "{html}");
}

#[tokio::test]
async fn a_candidates_evidence_is_its_detail_sheet_from_the_row_the_read_gave() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/integrations?providerKey=tcgplayer&unitKey=pokemon", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let sheet = &html[html.find(r#"data-catalog-merge-candidate-detail="cand_1""#).expect(&html)..];
    let sheet = &sheet[..sheet.find("</dialog>").unwrap()];
    for text in [
        "Candidate detail: Sprigatito 001",
        "<dd>cand_1</dd>",
        "<dd>Create catalog item</dd>",
        "<dd>not selected</dd>",
        "<dd>prd_1</dd>",
        "tcgplayer obs_1 catalogItem.name: Sprigatito",
        "catalogItem.name: tcgplayer sv-2026 Exact",
        "tcgplayer:111",
        "name: Sprigatito",
        "Rarity differs between sources.",
        "Split: catalog-merge-candidate-split. Sources: 2. Product references: 0.",
    ] {
        assert!(sheet.contains(text), "{text}: {sheet}");
    }
    assert!(!sheet.contains("data-catalog-merge-candidate-conflicts"), "no blocking conflict to resolve: {sheet}");
    // Its trigger opens it without a read of its own, for a viewer who cannot manage too.
    assert!(
        html.contains(r#"command="show-modal" commandfor="#) && html.contains(r#"aria-label="Evidence: Sprigatito 001""#),
        "{html}"
    );
    // A candidate with a blocking conflict: its sheet resolves it, the catalog's value chosen until
    // the operator picks the source's, and the row offers no plain promote.
    let at = "providerKey=tcgplayer&unitKey=pokemon&candidateConflicts=blocking";
    let (_, _, html) = pilot.send(get(&format!("/catalog/integrations?{at}"), Some("staff"))).await;
    let sheet = &html[html.find(r#"data-catalog-merge-candidate-detail="cand_1""#).expect(&html)..];
    let sheet = &sheet[..sheet.find("</dialog>").unwrap()];
    let form = &sheet[sheet.find("data-catalog-merge-candidate-conflict-resolution-form").expect(sheet)..];
    assert!(
        sheet.contains(r#"<form method="post" action="/catalog/integrations/candidates/cand_1?providerKey=tcgplayer&amp;unitKey=pokemon&amp;candidateConflicts=blocking" class="#),
        "{sheet}"
    );
    for text in [
        r#"name="version" value="4""#,
        r#"data-catalog-conflict-code="rarity-mismatch""#,
        "Rarity differs between sources.",
        "Keep the catalog value: Ultra Rare",
        "Use the proposed source value: Double Rare",
        r#"name="conflict[rarity-mismatch].field" value="catalogItem.rarity""#,
        r#"name="conflict[rarity-mismatch].observation" value="obs_2""#,
        r#"name="conflict[rarity-mismatch].reason""#,
        "Resolve &amp; promote",
    ] {
        assert!(form.contains(text), "{text}: {form}");
    }
    let keep = &form[form.find(r#"name="conflict[rarity-mismatch].value""#).expect(form)..];
    let keep = &keep[..keep.find('>').unwrap()];
    assert!(keep.contains("Ultra Rare") && keep.contains("checked"), "the catalog's value is chosen first: {keep}");
    assert!(!html.contains("runs on admin-web"), "{html}");
    assert!(!html.contains(r#"data-catalog-primary-workbench-command="candidate-promote""#), "{html}");
    // A reader sees the conflict, not the form.
    let (_, _, viewer) = pilot.send(get(&format!("/catalog/integrations?{at}"), Some("catalog-reader"))).await;
    assert!(viewer.contains(r#"data-catalog-merge-candidate-conflicts="cand_1""#), "{viewer}");
    assert!(!viewer.contains("conflict-resolution-form"), "{viewer}");
    // While a stale projection blocks the promote too, the sheet names it instead of offering the form.
    let at = "providerKey=tcgplayer&unitKey=pokemon&candidateConflicts=stale";
    let (_, _, html) = pilot.send(get(&format!("/catalog/integrations?{at}"), Some("staff"))).await;
    let sheet = &html[html.find(r#"data-catalog-merge-candidate-conflicts="cand_1""#).expect(&html)..];
    assert!(sheet.contains("Other blockers remain") && !sheet.contains("conflict-resolution-form"), "{sheet}");

    let (_, _, viewer) =
        pilot.send(get("/catalog/integrations?providerKey=tcgplayer&unitKey=pokemon", Some("catalog-reader"))).await;
    assert!(viewer.contains(r#"data-catalog-merge-candidate-detail="cand_1""#), "{viewer}");
}

#[tokio::test]
async fn a_candidates_blocking_conflicts_resolve_with_its_promote_and_the_api_gets_each_choice() {
    let pilot = Pilot::new().await;
    let post_to = "/catalog/integrations/candidates/cand_1?providerKey=tcgplayer&unitKey=pokemon&candidateConflicts=blocking";
    let row = "conflict%5Brarity-mismatch%5D";
    let body = format!(
        "command=promote&version=4&reason=Checked+against+the+set+list\
         &{row}.field=catalogItem.rarity&{row}.observation=obs_1&{row}.observation=obs_2\
         &{row}.value=%22Double+Rare%22&{row}.reason=The+set+list+says+Double+Rare"
    );
    let (status, headers, html) = pilot.send(post(post_to, &body, false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER, "{html}");
    assert!(headers[header::LOCATION].to_str().unwrap().contains("done=queued"));
    assert_eq!(
        last_write(&pilot, "/admin/merge-candidates/cand_1/promote"),
        json!({ "reason": "Checked against the set list", "expectedVersion": 4, "conflictResolutions": [{
            "conflictCode": "rarity-mismatch", "fieldPath": "catalogItem.rarity", "chosenValue": "Double Rare",
            "reason": "The set list says Double Rare", "observationIds": ["obs_1", "obs_2"] }] })
    );
    // A resolution without its reason, a value that is not the JSON the read gave, or a promote
    // without its own reason writes nothing and says what the form needs.
    let before = daily_writes(&pilot).len();
    for refused in [
        body.replace("The+set+list+says+Double+Rare", "+"),
        body.replace("%22Double+Rare%22", "Double+Rare"),
        body.replace("Checked+against+the+set+list", ""),
    ] {
        let (status, _, html) = pilot.send(post(post_to, &refused, false)).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{refused}");
        assert!(html.contains("cannot promote until every blocking conflict below has a chosen value and a reason"), "{html}");
    }
    assert_eq!(daily_writes(&pilot).len(), before);
}

#[tokio::test]
async fn a_candidate_splits_and_is_edited_with_the_version_the_page_read_and_a_moved_one_says_so() {
    let pilot = Pilot::new().await;
    let at = "providerKey=tcgplayer&unitKey=pokemon";
    let (status, _, html) = pilot.send(get(&format!("/catalog/integrations?{at}"), Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let split = &html[html.find(r#"data-catalog-primary-workbench-command="candidate-split""#).expect(&html)..];
    let split = &split[..split.find("</form>").unwrap()];
    assert!(split.contains(r#"name="version" value="4""#) && split.contains(r#"name="split" value="obs_2""#), "{split}");
    assert!(split.contains(r#"aria-label="Split: Sprigatito 001""#), "{split}");
    let edit = &html[html.find(r#"data-catalog-merge-candidate-edit-form="true""#).expect(&html)..];
    let edit = &edit[..edit.find("</form>").unwrap()];
    assert!(edit.contains(r#"name="command" value="update""#) && edit.contains(r#"name="version" value="4""#), "{edit}");
    assert!(edit.contains(r#"value="create-catalog-item" checked"#), "the intent it has is chosen: {edit}");
    assert!(edit.contains(r#"name="product_ids" value="prd_1""#), "{edit}");
    assert!(
        edit.contains(r#"name="fact_value" value="Sprigatito""#) && edit.contains(r#"name="fact_shown" value="Common""#),
        "{edit}"
    );
    assert!(edit.contains("Remove tcgplayer:111") && edit.contains(r#"name="drop_catalog_ref" value="0""#), "{edit}");
    assert!(!edit.contains("data-patch"), "a refusal is the page again, not behind the dialog: {edit}");
    assert!(page_body(&html).contains(r#"command="show-modal""#), "Edit opens its dialog with no script: {html}");

    let (status, _, html) = pilot.send(get(&format!("/catalog/integrations?{at}"), Some("catalog-reader"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(
        !html.contains(r#"data-catalog-primary-workbench-command="candidate-split""#) && !html.contains("candidate-edit-form"),
        "not the reader's: {html}"
    );

    let (status, headers, _) = pilot
        .send(post(
            &format!("/catalog/integrations/candidates/cand_1?{at}"),
            "command=split&version=4&split=obs_2&reason=Split+from+the+scope-first+Catalog+sync+workbench.",
            false,
        ))
        .await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert!(headers[header::LOCATION].to_str().unwrap().contains("done=queued"));
    let edit = "command=update&version=4&intent=update-catalog-item&catalog_item_id=+cat_9+&product_ids=prd_1%2C+prd_2\
        &fact_key=name&fact_value=Sprigatito&fact_shown=Sprigatito&fact_key=rarity&fact_value=Rare&fact_shown=Common\
        &drop_catalog_ref=0&reason=Wrong+rarity";
    let (status, headers, _) = pilot.send(post(&format!("/catalog/integrations/candidates/cand_1?{at}"), edit, false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert!(headers[header::LOCATION].to_str().unwrap().contains("done=queued"));
    let writes = daily_writes(&pilot);
    let paths: Vec<&str> = writes.iter().map(|c| c.path.as_str()).collect();
    assert_eq!(
        paths,
        [
            "/api/catalog/source-observations/admin/merge-candidates/cand_1/split",
            "/api/catalog/source-observations/admin/merge-candidates/cand_1/update",
        ]
    );
    let sent: Value = serde_json::from_str(&writes[0].body).unwrap();
    assert_eq!(
        sent,
        json!({ "reason": "Split from the scope-first Catalog sync workbench.", "expectedVersion": 4, "splitObservationIds": ["obs_2"] })
    );
    let sent: Value = serde_json::from_str(&writes[1].body).unwrap();
    assert_eq!(
        sent,
        json!({ "reason": "Wrong rarity", "expectedVersion": 4, "edit": {
            "promotionIntent": "update-catalog-item", "catalogItemId": "cat_9", "productIds": ["prd_1", "prd_2"],
            "factOverrides": [{ "key": "rarity", "value": "Rare" }],
            "droppedExternalCatalogItemReferenceIndexes": [0], "droppedExternalProductReferenceIndexes": [] } }),
        "only the fact the operator changed is an override"
    );

    let stale = "command=update&version=3&reason=Wrong+rarity";
    let (status, _, html) = pilot.send(post(&format!("/catalog/integrations/candidates/cand_1?{at}"), stale, false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(html.contains("The merge candidate changed after this page loaded it, so nothing was saved."), "{html}");
    let before = daily_writes(&pilot).len();
    let (status, _, _) = pilot.send(post("/catalog/integrations/candidates/cand_1", "command=split&split=obs_2", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "a split without the version it read");
    assert_eq!(daily_writes(&pilot).len(), before, "it does not reach the API");
}

#[tokio::test]
async fn a_promoted_review_row_offers_reapply_and_replay_and_each_posts_its_one_observation() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/integrations?providerKey=tcgplayer", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let row = |id: &str| {
        let start = html.find(&format!(r#"data-catalog-observation-row="{id}""#)).expect("the row");
        html[start..start + html[start..].find("</tr>").unwrap()].to_owned()
    };
    let promoted = row("obs_2");
    assert!(
        promoted.contains(r#"name="reapply" value="obs_2" aria-label="Reapply: Floragato">Reapply</button>"#),
        "the offered reapply, runnable: {promoted}"
    );
    assert!(
        promoted.contains(r#"name="replay" value="obs_2" disabled aria-label="Replay: Floragato">Replay</button>"#),
        "a blocked replay is drawn disabled: {promoted}"
    );
    assert!(promoted.contains("source-profile-retired") || promoted.contains("Source profile retired"), "{promoted}");
    let changed = row("obs_1");
    assert!(
        !changed.contains(r#"name="reapply""#) && !changed.contains(r#"name="replay""#),
        "a row that offers neither: {changed}"
    );
    assert!(changed.contains(r#"data-catalog-observation-evidence-open="obs_1""#), "Evidence stays on every row: {changed}");
    // Without the catalog grant, the commands are not drawn.
    let (status, _, viewer) = pilot.send(get("/catalog/integrations?providerKey=tcgplayer", Some("catalog-reader"))).await;
    assert_eq!(status, StatusCode::OK, "{viewer}");
    assert!(!viewer.contains(r#"name="reapply""#), "{viewer}");

    // Each posts the one observation its button names, whatever else is checked, to admin-web's
    // reapply route: a replay with the observation's original source profile.
    let at = "/catalog/integrations/review?providerKey=tcgplayer";
    for body in ["reapply=obs_2&observation=obs_1", "replay=obs_2"] {
        let (status, headers, _) = pilot.send(post(at, body, false)).await;
        assert_eq!(status, StatusCode::SEE_OTHER, "{body}");
        let to = headers[header::LOCATION].to_str().unwrap();
        assert!(to.contains("jobId=job_10") && to.contains("done=queued"), "{body}: {to}");
    }
    let writes: Vec<Call> =
        daily_writes(&pilot).into_iter().filter(|c| c.path == "/api/catalog/source-observations/reapply").collect();
    let bodies: Vec<Value> = writes.iter().map(|c| serde_json::from_str(&c.body).unwrap()).collect();
    assert_eq!(
        bodies,
        [
            json!({ "observationIds": ["obs_2"] }),
            json!({ "observationIds": ["obs_2"], "reapplyProfileMode": "original-source-profile" })
        ]
    );
}

#[tokio::test]
async fn a_units_sync_and_reapply_post_the_scopes_the_api_built_and_land_on_its_working_set() {
    let pilot = Pilot::new().await;
    let at = "/catalog/integrations/units?providerKey=tcgplayer&unitKey=pokemon";
    let (status, headers, _) = pilot.send(post(at, "unit=tcgplayer%3Apokemon%3Acard&command=import", false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let landed = headers[header::LOCATION].to_str().unwrap().to_owned();
    assert!(
        landed.starts_with(
            "/catalog/integrations?providerKey=tcgplayer&unitKey=tcgplayer%3Apokemon%3Acard&importScope=en%3Asv1&jobId=job_9&done=queued&afterWrite="
        ),
        "the unit's working set, with the job it queued: {landed}"
    );
    let (status, headers, _) = pilot.send(post(at, "unit=tcgplayer%3Apokemon%3Acard&command=reapply", false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert!(headers[header::LOCATION].to_str().unwrap().contains("&jobId=job_10&done=queued"));
    let writes = daily_writes(&pilot);
    let paths: Vec<&str> = writes.iter().map(|c| c.path.as_str()).collect();
    assert_eq!(paths, ["/api/catalog/source-observations/integration-jobs", "/api/catalog/source-observations/reapply"]);
    let import: Value = serde_json::from_str(&writes[0].body).unwrap();
    assert_eq!(
        import,
        json!({ "action": "import", "scope": { "provider": "tcgplayer", "ingestionUnitKey": "tcgplayer:pokemon:card", "language": "en", "setId": "sv1" } }),
        "the read model's import scope, as it is"
    );
    let reapply: Value = serde_json::from_str(&writes[1].body).unwrap();
    assert_eq!(
        reapply,
        json!({ "scope": { "provider": "tcgplayer", "language": "en", "setId": "sv1", "ingestionUnitKey": "tcgplayer:pokemon:card" } })
    );
    // The scope comes from the surface read for the page's working set, not from the form.
    let reads = pilot.calls.lock().unwrap().iter().filter(|c| c.path.contains("/workbench-surfaces/daily?location=")).count();
    assert_eq!(reads, 2, "one read per command");

    // A unit without scopes, an unknown unit and a command the row does not offer reach nothing.
    for body in ["unit=lorcast&command=import", "unit=nobody&command=reapply", "unit=tcgplayer%3Apokemon%3Acard&command=promote"]
    {
        let (status, _, html) = pilot.send(post(at, body, false)).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}: {html}");
    }
    assert_eq!(daily_writes(&pilot).len(), 2, "none of them reaches the API");
}

#[tokio::test]
async fn a_refused_command_is_the_page_again_with_the_apis_reason() {
    let pilot = Pilot::new().await;
    let at = "/catalog/integrations/review?providerKey=tcgplayer";
    let (status, _, html) = pilot.send(post(at, "action=reject&observation=obs_1", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(html.contains("A reason is required to reject observations.") && html.contains(r#"name="wb-stage""#), "{html}");
    let (status, _, patch) = pilot.send(post(at, "action=reject&observation=obs_1", true)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{patch}");
    assert!(
        patch.contains("A reason is required to reject observations.") && !patch.contains("wb-stage"),
        "only the notice: {patch}"
    );
    assert_eq!(html.matches("A reason is required to reject observations.").count(), 1, "the refusal is said once: {html}");
    assert!(
        html.contains(r#"<div class="alert__alert alert__destructive alert__soft" role="alert"><p>A reason is required to reject observations.</p></div>"#),
        "in the kit's alert, its one live region: {html}"
    );

    let (status, _, html) = pilot.send(post("/catalog/integrations/catalog-sync?providerKey=tcgplayer", "units=a", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(html.contains("Select at least one provider unit to sync."), "{html}");
    let (status, _, html) =
        pilot.send(post("/catalog/integrations/jobs/job_gone?providerKey=tcgplayer", "command=retry", false)).await;
    assert_ne!(status, StatusCode::SEE_OTHER, "{html}");
    assert!(html.contains("That import job no longer exists."), "{html}");
    let before = daily_writes(&pilot).len();
    let (status, _, _) = pilot.send(post("/catalog/integrations/jobs/job_1", "command=promote", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "a command the form does not offer");
    let (status, _, _) = pilot.send(post("/catalog/integrations/review", "action=promote&observation=obs_1", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(daily_writes(&pilot).len(), before, "neither reaches the API");
}

#[tokio::test]
async fn provider_connections_need_a_platform_admin_and_show_each_connections_freshness() {
    let pilot = Pilot::new().await;
    let (status, _, _) = pilot.send(get("/platform/provider-connections", Some("providers-owner"))).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "the permission without the platform-admin role");
    let (status, _, html) = pilot.send(get("/platform/provider-connections", Some("providers-admin"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("<title>Provider Connections | Chase Sets Admin"), "{html}");
    assert!(html.contains(">Aging<") && html.contains("(2 min ago)") && !html.contains(">Fresh<"), "the API's: {html}");
    assert!(html.contains(">Stale<") && html.contains("(3 min ago)"), "{html}");
    assert!(html.contains("Seller account acc_9") && html.contains(">Expired<") && html.contains(">Paused<"), "{html}");
    assert!(html.contains(r#"href="/catalog/providers/lorcast""#) && !html.contains("/account/channels/chc_1"), "{html}");
    assert!(html.contains("Read-only; no operator action"), "{html}");
}

/// Every page the pilot serves is the nav's own, found from the routes rather than a list kept by
/// hand; a page it does not serve opens on admin-web.
#[tokio::test]
async fn the_nav_links_every_page_the_pilot_serves_to_the_pilot() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/growth/campaign-analytics", Some("growth-viewer"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    for path in ["/growth/waitlist", "/growth/promo-bar"] {
        assert!(html.contains(&format!(r#"href="{path}""#)), "{path}: {html}");
    }
    assert!(marks_current(&html, "/growth/campaign-analytics"), "{html}");
    let (status, _, html) = pilot.send(get("/platform/insights/offer-economics", Some("insights-viewer"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(marks_current(&html, "/platform/insights/offer-economics"), "{html}");
    assert!(!html.contains("localhost:7752/platform/insights/offer-economics"), "{html}");
}

/// Platform Operations' policy console: two contexts' policies (one on its compiled default), a
/// policy with a scheduled revision and its history, and revisions that the API refuses when the
/// value is negative.
fn policy_console(method: &Method, rest: &str, body: &str) -> Response {
    let current = json!({ "source": "policy", "documentId": "pol_1", "status": "active", "value": { "maximumDays": 14 },
        "effectiveFrom": "2026-07-14T00:00:00.000Z", "effectiveUntil": null });
    match (method.clone(), rest) {
        (Method::GET, "") => Json(json!({ "commercialTermsSchedulesHref": "/commerce/terms", "items": [
            { "policyKey": "settlement.clearance-window", "contextName": "settlement", "schemaSummary": "{ maximumDays }",
              "status": "active", "value": { "maximumDays": 14 }, "effectiveFrom": "2026-07-14T00:00:00.000Z", "effectiveUntil": null,
              "updatedAt": "2026-10-29T21:55:36.532Z" },
            { "policyKey": "platform-operations.rate-limits", "contextName": "platform-operations", "schemaSummary": "{ perMinute }",
              "status": "fallback", "value": { "perMinute": 60 }, "effectiveFrom": "", "effectiveUntil": null, "updatedAt": "" },
        ] }))
        .into_response(),
        (Method::GET, "/settlement.clearance-window") => Json(json!({
            "policyKey": "settlement.clearance-window", "contextName": "settlement", "schemaSummary": "{ maximumDays }",
            "current": current,
            "upcoming": [{ "documentId": "pol_9", "status": "active", "value": { "maximumDays": 10 },
                "effectiveFrom": "2026-12-01T06:00:00.000Z", "effectiveUntil": null }],
        }))
        .into_response(),
        (Method::GET, "/settlement.clearance-window/documents/pol_1") => Json(json!({ "document_id": "pol_1", "history": [
            { "history_id": "h_1", "event_type": "platform-policy.document.created", "actor_user_id": "usr_admin", "status": "active",
              "effective_from": "2026-07-14T00:00:00.000Z", "effective_until": null, "recorded_at": "2026-07-13T18:30:00.000Z" },
        ] }))
        .into_response(),
        (Method::POST, "/settlement.clearance-window/revisions") => {
            let sent: Value = serde_json::from_str(body).unwrap_or_default();
            if sent["value"]["maximumDays"].as_i64().is_some_and(|d| d < 0) {
                refusal(StatusCode::BAD_REQUEST, "validation_failed", "maximumDays must be at least 0.")
            } else {
                (StatusCode::CREATED, Json(json!({ "id": "pol_10", "version": 2, "scheduled": true }))).into_response()
            }
        }
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

#[tokio::test]
async fn the_policy_console_lists_by_context_and_a_reader_cannot_write() {
    let pilot = Pilot::new().await;
    let (status, _, _) = pilot.send(get("/platform/policy-console", Some("reader"))).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _, html) = pilot.send(get("/platform/policy-console", Some("policy-viewer; corten-zone=America/Chicago"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("<title>Policy Console | Chase Sets Admin"), "{html}");
    let (operations, settlement) = (html.find(">Platform Operations<").unwrap(), html.find(">Settlement<").unwrap());
    assert!(operations < settlement, "the contexts in name order: {html}");
    assert!(html.contains(r#"href="/platform/policy-console/settlement.clearance-window""#), "{html}");
    assert!(html.contains("Fallback (compiled default)") && html.contains(">Not set<"), "{html}");
    assert!(html.contains("Oct 29, 2026, 4:55 PM"), "a time in the operator's zone: {html}");
    assert!(html.contains(r#"href="/commerce/terms?schedule=cts_1""#), "the attention link is the pilot's terms page: {html}");
    assert!(html.contains("Seller fees") && html.contains("11 days"), "{html}");
    assert!(!html.contains("Confirm current"), "a viewer cannot confirm: {html}");
    let (status, _, _) = pilot.send(post_as("policy-viewer", "/platform/policy-console", "locale=en", false)).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "nor post");

    let (_, _, html) = pilot.send(get("/platform/policy-console", Some("policy-manager"))).await;
    assert!(html.contains("Confirm current"), "{html}");
    let confirm = "locale=en&articleSlug=fees&policyKey=settlement.payout-fee";
    let (status, headers, _) = pilot.send(post_as("policy-manager", "/platform/policy-console", confirm, false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert!(headers[header::LOCATION].to_str().unwrap().starts_with("/platform/policy-console"));
    assert!(
        pilot
            .calls_to_path("/api/platform/public-doc-reviews/en/fees/settlement.payout-fee/confirm")
            .iter()
            .any(|c| c.method == Method::POST),
        "the confirmation was sent"
    );
    let (status, _, html) =
        pilot.send(post_as("policy-manager", "/platform/policy-console", "locale=en&articleSlug=gone&policyKey=x", false)).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{html}");
    assert!(html.contains("No review is waiting for that article."), "the refusal on the console: {html}");
}

#[tokio::test]
async fn a_policy_revision_is_sent_in_the_operators_zone_and_a_refusal_keeps_what_was_typed() {
    let pilot = Pilot::new().await;
    let page = "/platform/policy-console/settlement.clearance-window";
    let (status, _, html) = pilot.send(get(page, Some("policy-viewer"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("<title>settlement.clearance-window</title>"), "{html}");
    assert!(html.contains("Scheduled for Dec 1, 2026, 6:00 AM") && html.contains("platform-policy.document.created"), "{html}");
    assert!(!html.contains("<textarea"), "a viewer has no form: {html}");

    let session = "policy-manager; corten-zone=America/Chicago";
    let (_, _, html) = pilot.send(get(page, Some(session))).await;
    assert!(html.contains("Scheduled for Dec 1, 2026, 12:00 AM"), "in Chicago: {html}");
    assert!(html.contains("&quot;maximumDays&quot;: 14"), "the value, indented, to edit: {html}");
    assert!(
        html.contains(r#"<input type="hidden" name="zone" value="America/Chicago">"#)
            && html.contains("<small>America/Chicago</small>"),
        "the form sends its zone back and names it: {html}"
    );
    let revise = "value=%7B%22maximumDays%22%3A10%7D&status=active&effectiveFrom=2026-12-01T00%3A00&effectiveUntil=&zone=America%2FChicago";
    for script in [false, true] {
        let (status, _, body) = pilot.send(post_as(session, page, revise, script)).await;
        let expected = if script { StatusCode::NO_CONTENT } else { StatusCode::SEE_OTHER };
        assert_eq!(status, expected, "{body}");
    }
    let sent = pilot.calls_to_path("/api/platform/policy-console/settlement.clearance-window/revisions");
    let body: Value = serde_json::from_str(&sent[0].body).unwrap();
    assert_eq!(
        body,
        json!({ "value": { "maximumDays": 10 }, "status": "active", "effectiveFrom": "2026-12-01T06:00:00Z", "effectiveUntil": null }),
        "midnight in Chicago as its instant"
    );

    let (status, _, html) = pilot.send(post_as(session, page, "value=%7Bnope&status=inactive", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(html.contains("The value must be valid JSON.") && html.contains(">{nope</textarea>"), "{html}");
    assert!(html.contains(r#"<option value="inactive" selected>"#), "the status as chosen: {html}");
    let calls = pilot.calls_to_path("/api/platform/policy-console/settlement.clearance-window/revisions").len();
    assert_eq!(calls, 2, "nothing sent for JSON that does not read");

    let unzoned = "value=%7B%22maximumDays%22%3A10%7D&status=active&effectiveFrom=2026-12-01T00%3A00";
    let (status, _, html) = pilot.send(post_as(session, page, unzoned, false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(html.contains("did not say which time zone"), "times without the form's zone: {html}");
    let calls = pilot.calls_to_path("/api/platform/policy-console/settlement.clearance-window/revisions").len();
    assert_eq!(calls, 2, "nothing sent without the zone");

    // Read in the zone the form was drawn in, and drawn again in it.
    let negative = "value=%7B%22maximumDays%22%3A-1%7D&status=active&effectiveFrom=2026-12-01T00%3A00&zone=Asia%2FTokyo";
    let (status, _, html) = pilot.send(post_as(session, page, negative, false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(html.contains("maximumDays must be at least 0.") && html.contains(r#"value="2026-12-01T00:00""#), "{html}");
    assert!(html.contains(r#"name="zone" value="Asia/Tokyo""#), "drawn again in the posted zone: {html}");
    let sent = pilot.calls_to_path("/api/platform/policy-console/settlement.clearance-window/revisions");
    let body: Value = serde_json::from_str(&sent.last().unwrap().body).unwrap();
    assert_eq!(body["effectiveFrom"], json!("2026-11-30T15:00:00Z"), "midnight in Tokyo");
}

/// Marketplace's Listing Evidence Policy: the compiled fallback in effect, an active, a draft and a
/// validated version, a category and an option to select, a draft that does not validate, and a
/// draft name the API refuses.
fn listing_evidence_policy(method: &Method, rest: &str, body: &str) -> Response {
    let version = |id: &str, version: u64, lifecycle: &str| json!({ "policyId": id, "version": version, "lifecycle": lifecycle, "hash": format!("sha256:{id}") });
    match (method.clone(), rest) {
        (Method::GET, "") => Json(json!({
            "current": { "policyId": null, "version": null, "hash": "sha256:fallback", "effectiveFrom": null, "effectiveUntil": null,
                "value": { "rules": [{ "ruleId": "a" }, { "ruleId": "b" }] } },
            "documents": [version("lep_1", 1, "active"), version("lep_2", 2, "draft"), version("lep_3", 3, "validated"),
                version("lep_bad", 4, "draft")],
        }))
        .into_response(),
        (Method::GET, "/selectors") => Json(json!({
            "categories": [{ "id": "cat_1", "label": "Trading cards" }],
            "options": [{ "id": "opt_mint", "label": "Mint", "parentId": "dim_condition" }],
        }))
        .into_response(),
        (Method::POST, "/drafts") => {
            let sent: Value = serde_json::from_str(body).unwrap_or_default();
            if sent["policyName"] == "refuse" {
                refusal(StatusCode::BAD_REQUEST, "validation_failed", "The policy name is taken.")
            } else {
                (StatusCode::CREATED, Json(version("lep_5", 5, "draft"))).into_response()
            }
        }
        (Method::POST, "/drafts/lep_bad/validate") => (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({ "valid": false, "documentId": "lep_bad",
                "diagnostics": [{ "path": "rules[0].priority", "code": "duplicate", "message": "Priority 100 is used twice." }],
                "semanticDiff": { "addedRuleIds": [], "changedRuleIds": [], "removedRuleIds": [] },
                "impactPreview": { "impactedListingCount": 0, "previewHash": "" } })),
        )
            .into_response(),
        (Method::POST, "/drafts/lep_2/validate" | "/drafts/lep_3/validate") => Json(json!({
            "valid": true, "documentId": rest.trim_start_matches("/drafts/").trim_end_matches("/validate"), "diagnostics": [],
            "semanticDiff": { "addedRuleIds": ["rule-2"], "changedRuleIds": [], "removedRuleIds": ["a"] },
            "impactPreview": { "impactedListingCount": 4, "previewHash": "impact_1" },
        }))
        .into_response(),
        (Method::POST, "/drafts/lep_2/reject" | "/drafts/lep_3/activate" | "/documents/lep_1/rollback-draft") => {
            Json(version("lep_3", 3, "scheduled")).into_response()
        }
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

/// One rule as the guided form posts it.
const EVIDENCE_RULE: &str = "ruleId=rule-1&explanationCode=listing-evidence.configured-rule&priority=100&selectorKind=category\
    &selectorValue=cat_1&minimumPrice=&maximumPrice=&minimumPhotoCount=2&viewSet=condition&minimumWidthPixels=800\
    &minimumHeightPixels=&maximumAgeHours=&minimumTrustReviews=0&acceptedBadgeKey=";

#[tokio::test]
async fn the_listing_evidence_policy_shows_what_is_in_effect_and_a_viewer_cannot_write() {
    let pilot = Pilot::new().await;
    let page = "/platform/listing-evidence-policy";
    let (status, _, _) = pilot.send(get(page, Some("reader"))).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _, html) = pilot.send(get(page, Some("evidence-viewer"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("<title>Listing Evidence Policy | Platform"), "{html}");
    assert!(
        html.contains(">Compiled fallback<") && html.contains("2 configured rules") && html.contains(">Open ended<"),
        "{html}"
    );
    assert!(html.contains("lep_2 v2") && html.contains(r#"data-tone="good">Active<"#), "{html}");
    assert!(!html.contains(">Validate<") && !html.contains(">Reject<") && !html.contains("Guided policy draft"), "{html}");
    let (status, _, _) = pilot.send(post_as("evidence-viewer", page, "intent=reject&policyId=lep_2", false)).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "nor post");
    assert!(pilot.calls_to_path("/api/marketplace/listing-evidence-policy/drafts").is_empty());

    let (_, _, html) = pilot.send(get(page, Some("evidence-drafter"))).await;
    assert!(
        html.contains(">Reject<") && html.contains(">Create rollback draft<") && html.contains("Guided policy draft"),
        "{html}"
    );
    assert!(!html.contains(">Validate<"), "a drafter cannot validate: {html}");
    let (status, _, _) = pilot.send(post_as("evidence-drafter", page, "intent=validate&policyId=lep_2", false)).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "nor post to");
    let (status, headers, _) = pilot.send(post_as("evidence-drafter", page, "intent=reject&policyId=lep_2", false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert!(headers[header::LOCATION].to_str().unwrap().starts_with(page), "back under /platform");
}

#[tokio::test]
async fn a_guided_draft_is_drawn_again_without_writing_and_sent_as_admin_web_writes_it() {
    let pilot = Pilot::new().await;
    let page = "/platform/listing-evidence-policy";
    let (_, _, html) = pilot.send(get(page, Some("evidence-manager"))).await;
    assert!(html.contains(r#"value="Marketplace Listing Evidence Policy revision""#), "{html}");
    assert!(
        html.contains(r#"name="ruleId" value="rule-1""#) && !html.contains(">Remove rule<"),
        "one rule, not removable: {html}"
    );

    let one = format!("policyName=Slabs&{EVIDENCE_RULE}&buyerAcknowledgment=0");
    let (status, _, html) = pilot.send(post_as("evidence-manager", page, &format!("{one}&rerow=add"), false)).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains(r#"name="ruleId" value="rule-2""#) && html.contains(">Remove rule<"), "{html}");
    assert!(html.contains(r#"<option value="cat_1" selected>Trading cards</option>"#), "the category kept: {html}");
    assert!(html.contains(r#"name="buyerAcknowledgment" value="0" checked"#), "the box kept: {html}");
    assert!(pilot.calls_to_path("/api/marketplace/listing-evidence-policy/drafts").is_empty(), "nothing written");

    let option = one.replace("selectorKind=category", "selectorKind=option");
    let (_, _, html) = pilot.send(post_as("evidence-manager", page, &format!("{option}&rerow=refresh"), false)).await;
    assert!(html.contains(r#"<option value="opt_mint">Mint (opt_mint)</option>"#), "the option's values: {html}");

    let (status, headers, _) = pilot.send(post_as("evidence-manager", page, &format!("intent=create-draft&{one}"), false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert!(headers[header::LOCATION].to_str().unwrap().starts_with(page));
    let sent = pilot.calls_to_path("/api/marketplace/listing-evidence-policy/drafts");
    let body: Value = serde_json::from_str(&sent[0].body).unwrap();
    assert_eq!(body["policyName"], json!("Slabs"));
    let rule = &body["rules"][0];
    assert_eq!(rule["selector"]["categoryIds"], json!(["cat_1"]));
    assert_eq!(rule["outcome"]["minimumPhotoCount"], json!(2.0));
    assert_eq!(rule["outcome"]["requiredSlots"][0]["minimumWidthPixels"], json!(800.0));
    assert_eq!(rule["outcome"]["buyerAcknowledgment"], json!("required"));

    let refused = one.replace("policyName=Slabs", "policyName=refuse");
    let (status, _, html) = pilot.send(post_as("evidence-manager", page, &format!("intent=create-draft&{refused}"), false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "the API's 400 is the form again: {html}");
    assert!(html.contains("The policy name is taken.") && html.contains(r#"value="refuse""#), "the draft as typed: {html}");
}

#[tokio::test]
async fn a_draft_that_does_not_validate_shows_why_and_activation_is_sent_in_the_operators_zone() {
    let pilot = Pilot::new().await;
    let page = "/platform/listing-evidence-policy";
    let session = "evidence-manager; corten-zone=America/Chicago";
    let (_, _, html) = pilot.send(get(page, Some(session))).await;
    assert_eq!(html.matches(">Validate<").count(), 3, "a draft or a validated version can be validated: {html}");

    let (status, _, html) = pilot.send(post_as(session, page, "intent=validate&policyId=lep_bad", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(html.contains("rules[0].priority: Priority 100 is used twice."), "the diagnostics: {html}");
    assert!(!html.contains("Activate policy version"), "{html}");

    let (status, _, html) = pilot.send(post_as(session, page, "intent=validate&policyId=lep_3", false)).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("4 listings would receive changed requirements."), "{html}");
    assert!(html.contains("Added: rule-2") && html.contains("Removed: a"), "{html}");
    assert!(html.contains(r#"name="policyId" value="lep_3""#) && html.contains(r#"value="impact_1""#), "{html}");
    assert!(
        html.contains(r#"<input type="hidden" name="zone" value="America/Chicago">"#) && html.contains(">America/Chicago<"),
        "the Activate form sends its zone back and names it: {html}"
    );

    let activate = "intent=activate&policyId=lep_3&impactAcknowledgmentHash=impact_1&effectiveFrom=2026-12-01T00%3A00&effectiveUntil=&zone=America%2FChicago";
    let (status, _, html) = pilot.send(post_as(session, page, activate, false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(html.contains("Review and acknowledge the current Policy Impact Preview."), "{html}");
    let (status, _, html) =
        pilot.send(post_as(session, page, "intent=activate&policyId=lep_3&impactAcknowledged=yes&effectiveFrom=", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(html.contains("Choose a valid effective time before activation."), "{html}");
    let unzoned = activate.replace("&zone=America%2FChicago", "&impactAcknowledged=yes");
    let (status, _, html) = pilot.send(post_as(session, page, &unzoned, false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(html.contains("did not say which time zone"), "times without the form's zone: {html}");
    assert!(pilot.calls_to_path("/api/marketplace/listing-evidence-policy/drafts/lep_3/activate").is_empty());

    let (status, headers, _) = pilot.send(post_as(session, page, &format!("{activate}&impactAcknowledged=yes"), false)).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert!(headers[header::LOCATION].to_str().unwrap().starts_with(page));
    let sent = pilot.calls_to_path("/api/marketplace/listing-evidence-policy/drafts/lep_3/activate");
    let body: Value = serde_json::from_str(&sent[0].body).unwrap();
    assert_eq!(
        body,
        json!({ "effectiveFrom": "2026-12-01T06:00:00Z", "effectiveUntil": null, "impactAcknowledgmentHash": "impact_1" }),
        "midnight in Chicago as its instant"
    );
}

/// Every write on the console is a `data-patch` form: the runtime sends it, marks it busy until its
/// answer is drawn, and sends nothing for a second press of the same form while the first is on its
/// way, so a double click makes one draft. Each still answers the runtime as it answers a browser:
/// a write's redirect, or the page drawn again with what was typed.
#[tokio::test]
async fn every_listing_evidence_policy_form_is_sent_by_the_runtime_one_submit_at_a_time() {
    let pilot = Pilot::new().await;
    let page = "/platform/listing-evidence-policy";
    let session = "evidence-manager; corten-zone=America/Chicago";
    let plain = r#"method="post" action="/platform/listing-evidence-policy">"#;
    let patched = r#"method="post" action="/platform/listing-evidence-policy" data-patch>"#;
    let (_, _, html) = pilot.send(get(page, Some(session))).await;
    assert_eq!(html.matches(plain).count(), 0, "no plain post: {html}");
    // Validate and Reject for each of the three drafts or validated versions, the active version's
    // rollback, and the guided draft.
    assert_eq!(html.matches(patched).count(), 8, "{html}");

    let (status, _, html) = pilot.send(post_as(session, page, "intent=validate&policyId=lep_3", true)).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("Activate policy version"), "{html}");
    assert_eq!((html.matches(plain).count(), html.matches(patched).count()), (0, 9), "the Activate form too: {html}");

    let one = format!("policyName=Slabs&{EVIDENCE_RULE}&buyerAcknowledgment=0");
    let (status, headers, _) = pilot.send(post_as(session, page, &format!("intent=create-draft&{one}"), true)).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(headers["corten-location"].to_str().unwrap().starts_with(page), "{headers:?}");
    let drafts = || {
        pilot
            .calls_to_path("/api/marketplace/listing-evidence-policy/drafts")
            .into_iter()
            .filter(|c| c.path.ends_with("/drafts"))
            .count()
    };
    assert_eq!(drafts(), 1, "one draft");

    let refused = one.replace("policyName=Slabs", "policyName=refuse");
    let (status, _, html) = pilot.send(post_as(session, page, &format!("intent=create-draft&{refused}"), true)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(html.contains("The policy name is taken.") && html.contains(r#"value="refuse""#), "the draft as typed: {html}");
    assert!(html.contains(patched) && !html.contains(plain), "drawn again as a data-patch form: {html}");

    let activate = "intent=activate&policyId=lep_3&impactAcknowledgmentHash=impact_1&effectiveFrom=2026-12-01T00%3A00&effectiveUntil=&zone=America%2FChicago&impactAcknowledged=yes";
    let (status, headers, _) = pilot.send(post_as(session, page, activate, true)).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(headers["corten-location"].to_str().unwrap().starts_with(page), "{headers:?}");
    assert_eq!(pilot.calls_to_path("/api/marketplace/listing-evidence-policy/drafts/lep_3/activate").len(), 1);
}

/// Platform Operations' ops dashboard: two days of GMV, one top item without a title, and a
/// drift alarm with a ratio and an OK run without one. The summary echoes the window it was asked.
fn ops_dashboard(rest: &str, query: &str) -> Response {
    let param = |name: &str| query.split('&').find_map(|p| p.strip_prefix(&format!("{name}="))).unwrap_or("").to_owned();
    match rest {
        "summary" => Json(json!({
            "from": param("from"), "to": param("to"),
            "summary": { "gmvAmount": "1406.95", "tradeCount": 12, "orderCount": 11, "unitVolume": 14, "verifiedTradeCount": 3,
                "activeBuyerCount": 9, "activeSellerCount": 4 },
            "liquidity": { "asOfDay": param("to"), "sellThroughRate": "0.0444", "medianSpreadAmount": null, "spreadSampleCount": 5 },
            "topCatalogItems": [{ "catalogItemId": "cat_untitled", "title": null, "gmvAmount": "389.00", "tradeCount": 1, "unitVolume": 1 }],
        }))
        .into_response(),
        "series" => Json(json!({
            "from": param("from"), "to": param("to"), "granularity": param("granularity"),
            "series": [
                { "day": "2026-10-29", "gmvAmount": "1000.00", "tradeCount": 10, "unitVolume": 12, "orderCount": 9, "verifiedTradeCount": 3 },
                { "day": "2026-10-30", "gmvAmount": "406.95", "tradeCount": 2, "unitVolume": 2, "orderCount": 2, "verifiedTradeCount": 0 },
            ],
        }))
        .into_response(),
        "reconciliation-runs" => Json(json!({ "items": [
            { "reconciliationRunId": "gmvrec_1", "yearMonth": "2026-09", "tapeGmvAmount": "100.00", "ledgerSaleAmount": "80.00",
              "deltaAmount": "20.00", "deltaRatio": "0.2", "status": "drift-alarm",
              "startedAt": "2026-10-30T22:01:42.751Z", "completedAt": "2026-10-30T22:01:42.751Z" },
            { "reconciliationRunId": "gmvrec_2", "yearMonth": "2026-08", "tapeGmvAmount": "0.00", "ledgerSaleAmount": "0.00",
              "deltaAmount": "0.00", "deltaRatio": null, "status": "ok",
              "startedAt": "2026-09-30T22:01:42.751Z", "completedAt": "2026-09-30T22:01:42.751Z" },
        ], "count": 2 }))
        .into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

#[tokio::test]
async fn the_ops_dashboard_reads_the_range_asked_and_draws_the_trend() {
    let pilot = Pilot::new().await;
    let (status, _, _) = pilot.send(get("/platform/insights/ops-dashboard", Some("reader"))).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _, html) =
        pilot.send(get("/platform/insights/ops-dashboard?rangeDays=7&granularity=weekly", Some("insights-viewer"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let calls = pilot.calls_to_path("/api/platform/insights/ops/");
    let today = jiff::Timestamp::now().to_zoned_datetime(jiff::tz::TimeZone::UTC).date();
    let from = today.checked_sub(jiff::ToSpan::days(6)).unwrap();
    assert!(calls.iter().any(|c| c.path == format!("/api/platform/insights/ops/summary?from={from}&to={today}")), "{calls:?}");
    assert!(
        calls.iter().any(|c| c.path == format!("/api/platform/insights/ops/series?from={from}&to={today}&granularity=weekly")),
        "{calls:?}"
    );
    assert!(calls.iter().any(|c| c.path == "/api/platform/insights/ops/reconciliation-runs?limit=12"), "{calls:?}");
    assert!(html.contains("<title>Ops Dashboard | Chase Sets Admin"), "{html}");
    assert!(
        html.contains(r#"<option value="7" selected>Last 7 days"#) && html.contains(r#"<option value="weekly" selected>Weekly"#),
        "{html}"
    );
    assert!(html.contains(r#"name="rangeDays""#) && html.contains(r#"type="submit""#), "the range can be applied: {html}");
    assert!(html.contains("$1,406.95") && html.contains("4.4%") && html.contains(">Not available<"), "{html}");
    assert!(html.contains(r#"<path d="M12.0,"#) && html.contains("Oct 29, 2026: $1,000.00"), "the line and its points: {html}");
    assert!(html.contains(">cat_untitled<") && html.contains("$389.00"), "an item without a title is its id: {html}");
    assert!(html.contains(">Drift alarm<") && html.contains("$20.00 (20.0%)") && html.contains(">OK<"), "{html}");
    // Anything else is admin-web's default: the last 30 days, by day.
    let (status, _, html) =
        pilot.send(get("/platform/insights/ops-dashboard?rangeDays=14&granularity=hourly", Some("insights-viewer"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains(r#"<option value="30" selected>"#) && html.contains(r#"<option value="daily" selected>"#), "{html}");
}

/// Platform Operations' offer economics: one week of sell-through, a share of the platform's GMV,
/// and the reserve not available in this profile; the window echoes what was asked.
fn offer_economics(query: &str) -> Response {
    let from = query.split('&').find_map(|p| p.strip_prefix("from=")).unwrap_or("2026-09-02");
    Json(json!({ "snapshot": {
        "from": from, "to": "2026-10-31", "listingsCreatedCount": 12, "lockedSellerAccountCount": 3, "lockedGmvAmount": "1234.50",
        "lockedTradeCount": 9, "platformGmvAmount": "4000.00", "lockedGmvShareRatio": "0.3086", "standardFeePercentageBps": 650,
        "standardFeeFixedAmount": "0.30", "standardScheduleSource": { "scheduleId": "pol_1", "scheduleLabel": "Standard seller terms" },
        "foregoneFeeEstimateAmount": "82.94",
        "weeklySellThrough": [{ "weekStart": "2026-10-26", "listingsCreatedCount": 4, "cumulativeListingsCreatedCount": 12,
            "tradeCount": 2, "cumulativeTradeCount": 9, "sellThroughRate": "0.75" }],
        "protectionReserve": { "available": false, "reason": "Settlement protection-reserve contribution data is unavailable in this runtime profile." },
    } }))
    .into_response()
}

#[tokio::test]
async fn offer_economics_writes_the_apis_figures_for_the_window_asked() {
    let pilot = Pilot::new().await;
    let (status, _, _) = pilot.send(get("/platform/insights/offer-economics", Some("reader"))).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _, html) =
        pilot.send(get("/platform/insights/offer-economics?from=2026-10-01&to=nonsense", Some("insights-viewer"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(
        pilot
            .calls_to_path("/api/platform/insights/offer-economics")
            .iter()
            .any(|c| c.path.ends_with("/summary?from=2026-10-01")),
        "a date the API cannot read is not sent"
    );
    assert!(html.contains("<title>Offer Economics | Chase Sets Admin") && html.contains("Oct 1, 2026 to Oct 31, 2026"), "{html}");
    assert!(html.contains("$1,234.50") && html.contains("30.9%") && html.contains("$82.94"), "{html}");
    assert!(html.contains("Standard seller terms published schedule: 6.50% + $0.30 per sale."), "{html}");
    assert!(html.contains("Oct 26, 2026") && html.contains("75.0%"), "{html}");
    assert!(html.contains("Not available yet") && html.contains("unavailable in this runtime profile"), "{html}");
}

const WALLET_API: &str = "/api/settlement/wallet-adjustments";

fn wallet_adjustment(id: &str, status: &str, requested_by: &str, elevation_required: bool) -> Value {
    json!({
        "adjustment_id": id, "status": status, "target_account_id": "acc_1", "display_reference": "WAD-1",
        "direction": "credit", "amount": "25.00", "currency_code": "USD", "reason_code": "fee-correction",
        "explanation": "Refund of a double fee", "evidence_references": ["ord_1"], "reversal_of_adjustment_id": null,
        "reversed_by_adjustment_id": null, "requested_by": requested_by, "requested_at": "2026-10-30T15:00:00.000Z",
        "self_benefiting": false, "approved_by": null, "approved_at": null, "elevation_required": elevation_required,
        "elevation_reasons": [], "elevation_approved_by": null, "rejected_by": null, "rejected_at": null,
        "rejection_reason": null, "posted_at": if status == "posted" { json!("2026-10-30T16:00:00.000Z") } else { Value::Null },
        "available_balance_before": null, "available_balance_after": if status == "posted" { json!("125.00") } else { Value::Null },
        "updated_at": "2026-10-30T16:00:00.000Z"
    })
}

/// Settlement's wallet adjustment API, as far as the workbench uses it.
fn wallet_api(method: &Method, rest: &str, cookie: &str, body: &str) -> Response {
    let sent: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    let path = rest.split('?').next().unwrap_or_default();
    let receipt = || {
        let receipt = percent_encoding::utf8_percent_encode(RECEIPT, percent_encoding::NON_ALPHANUMERIC).to_string();
        [("chase-sets-commit-position", "42".to_owned()), ("chase-sets-commit-receipt", receipt)]
    };
    match (method.clone(), path) {
        (Method::GET, "/accounts/acc_1/summary") => Json(json!({
            "account_id": "acc_1", "currency_code": "USD", "pending_balance_amount": "10.00",
            "available_balance_amount": "-4.50", "total_credited_amount": "300.00", "total_debited_amount": "304.50",
            "negative_balance_status": "negative", "negative_balance_started_at": null, "collections_escalated_at": null,
            "opened_at": "2026-01-01T00:00:00.000Z", "updated_at": "2026-10-30T16:00:00.000Z"
        }))
        .into_response(),
        (Method::GET, "/accounts/acc_down/summary") => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
        (Method::GET, p) if p.ends_with("/summary") => refusal(StatusCode::NOT_FOUND, "not_found", "Account wallet not found."),
        (Method::GET, "/accounts/acc_1/adjustments") => Json(json!({
            "items": [wallet_adjustment("wad_req", "requested", "usr_2", true), wallet_adjustment("wad_post", "posted", "usr_2", false),
                wallet_adjustment("wad_mine", "requested", "usr_1", false)],
            "total": 45, "count": 3
        }))
        .into_response(),
        (Method::GET, "/accounts/acc_1/ledger") => Json(json!({
            "items": [{ "ledger_entry_id": "led_1", "account_id": "acc_1", "kind": "payout", "direction": "debit", "amount": "50.00",
                "currency_code": "USD", "funds_status": "available", "order_id": null, "payment_id": null, "payout_id": "pay_1",
                "description": "Weekly payout", "posted_at": "2026-10-29T12:00:00.000Z", "available_at": null,
                "updated_at": "2026-10-29T12:00:00.000Z" }],
            "total": 1, "count": 1
        }))
        .into_response(),
        (Method::POST, "/preview") if sent["amount"] == "0" => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": { "code": "validation_failed", "message": "Amount must be a positive money value.",
                "details": [{ "field": "amount", "code": "invalid_amount", "message": "Amount must be a positive money value." }] } })),
        )
            .into_response(),
        (Method::POST, "/preview") => Json(json!({
            "target_account_id": "acc_1", "direction": sent["direction"], "amount": sent["amount"], "currency_code": "USD",
            "reason_code": sent["reasonCode"], "balance_revision": "rev_7", "available_balance_before": "-4.50",
            "available_balance_after": "-1004.50", "pending_balance_amount": "10.00", "cash_equivalent": true, "spendable": false,
            "payoutable": false, "negative_balance_status": "negative", "creates_or_increases_negative_balance": true,
            "high_value": true, "self_benefiting": sent["amount"] == "666",
            "blocked_reason": if sent["amount"] == "666" { json!("self-benefiting") } else { Value::Null },
            "requires_second_approval": true, "elevation_reasons": ["high-value", "negative-balance"],
            "controls": { "high_value_credit_threshold_amount": "500.00", "high_value_debit_threshold_amount": "500.00",
                "recent_auth_max_age_minutes": 15 }
        }))
        .into_response(),
        (Method::POST, "") if cookie.contains("wallet-stepup") => {
            refusal(StatusCode::UNAUTHORIZED, "step_up_required", "Sign in again to make this change.")
        }
        (Method::POST, "") if sent["expectedBalanceRevision"] == "stale" => (
            StatusCode::CONFLICT,
            Json(json!({ "error": { "code": "conflict", "message": "The wallet balance changed since the preview.",
                "details": [{ "code": "stale_balance_revision", "message": "The wallet balance changed since the preview." }] } })),
        )
            .into_response(),
        (Method::POST, "") => (StatusCode::CREATED, receipt(), Json(wallet_adjustment("wad_new", "requested", "usr_1", true))).into_response(),
        (Method::POST, "/wad_req/approve") if sent.get("elevationApprovedByUserId").is_none() => (
            StatusCode::CONFLICT,
            Json(json!({ "error": { "code": "conflict", "message": "This Wallet Adjustment requires a second, elevated approval.",
                "details": [{ "code": "elevated_approval_required", "message": "This Wallet Adjustment requires a second, elevated approval." }] } })),
        )
            .into_response(),
        (Method::POST, "/wad_req/approve") => (receipt(), Json(wallet_adjustment("wad_req", "posted", "usr_2", true))).into_response(),
        (Method::POST, "/wad_req/reject") => (receipt(), Json(wallet_adjustment("wad_req", "rejected", "usr_2", true))).into_response(),
        (Method::POST, "/wad_post/reverse") => {
            let mut reversal = wallet_adjustment("wad_rev", "posted", "usr_1", true);
            reversal["reversal_of_adjustment_id"] = json!("wad_post");
            let mut original = wallet_adjustment("wad_post", "reversed", "usr_2", false);
            original["reversed_by_adjustment_id"] = json!("wad_rev");
            (StatusCode::CREATED, receipt(), Json(json!({ "original": original, "reversal": reversal }))).into_response()
        }
        (Method::POST, "/wad_down/approve") => StatusCode::BAD_GATEWAY.into_response(),
        _ => refusal(StatusCode::NOT_FOUND, "not_found", "Wallet Adjustment not found."),
    }
}

const WALLET_PAGE: &str = "/commerce/wallet-workbench/acc_1";

#[tokio::test]
async fn the_wallet_workbench_shows_the_balance_the_history_with_its_commands_and_the_ledger() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get(&format!("{WALLET_PAGE}?accountName=Card%20Vault"), Some("wallet-admin"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    // Someone who only adjusts wallets has no section or other Commerce page to open: no empty rail or row.
    assert!(!html.contains(r#"aria-label="Commerce pages""#) && !html.contains(r#"aria-label="Admin sections""#), "{html}");
    for text in [
        "<title>Wallet Workbench | Settlement Admin</title>",
        "Wallet for Card Vault",
        "Account: acc_1",
        "-$4.50",
        "$300.00",
        "Negative balance",
        "Payouts restricted",
        "Request adjustment",
        "Request preview",
        "Fee correction",
        "Refund of a double fee",
        "Requested by usr_2",
        "$125.00",
        "Weekly payout",
        r#"name="direction" value="credit" checked"#,
        r#"<option value="transaction-correction" selected"#,
    ] {
        assert!(html.contains(text), "{text}: {html}");
    }
    for amount in ["$25.00", "$125.00", "$50.00"] {
        assert!(html.contains(&format!(r#"<span class="numeric-value__amount">{amount}</span>"#)), "{html}");
    }
    // The balance's four are the kit's figures, whose place already has the numeric face.
    for amount in ["-$4.50", "$10.00", "$300.00", "$304.50"] {
        assert!(html.contains(&format!(r#"<dd class="stats__value">{amount}</dd>"#)), "{amount}: {html}");
    }
    assert!(!html.contains("<span class=\"numeric-value__amount\">\u{2014}</span>"), "{html}");
    // A requested adjustment that needs an elevated approver asks for one in its Approve dialog;
    // the operator's own request cannot be approved by them.
    assert!(
        html.contains(r#"commandfor="wallet-approve-wad_req""#) && html.contains(r#"name="elevationApprovedByUserId""#),
        "{html}"
    );
    assert!(html.contains("You requested this adjustment"), "{html}");
    assert!(html.contains(r#"command="show-modal" commandfor="wallet-approve-wad_mine" disabled"#), "{html}");
    assert!(html.contains(r#"id="wallet-approve-wad_mine" role="alertdialog""#), "the confirmation is an alertdialog: {html}");
    assert!(html.contains(r#"commandfor="wallet-reverse-wad_post""#) && html.contains(r#"name="approvedByUserId""#), "{html}");
    // The filters and the pager keep the account's name.
    assert!(html.contains(r#"href="/commerce/wallet-workbench/acc_1?accountName=Card%20Vault&amp;status=posted""#), "{html}");
    assert!(
        html.contains(r#"href="/commerce/wallet-workbench/acc_1?accountName=Card%20Vault&amp;adjustmentsOffset=20""#),
        "{html}"
    );
    assert!(!html.contains("View payout"), "no payout link without marketplace's origin, as on admin-web: {html}");
    assert!(html.contains(r#"<nav class="wallet-page__buttons" aria-label="Adjustment history">"#), "{html}");
    let reads: Vec<String> = pilot.calls_to(WALLET_API).into_iter().map(|c| c.path).collect();
    assert!(reads.contains(&format!("{WALLET_API}/accounts/acc_1/adjustments?limit=20&offset=0")), "{reads:?}");
    assert!(reads.contains(&format!("{WALLET_API}/accounts/acc_1/ledger?limit=20&offset=0")), "{reads:?}");

    // A viewer sees the wallet without the form or the commands.
    let (status, _, html) = pilot.send(get(WALLET_PAGE, Some("wallet-viewer"))).await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        html.contains("Wallet Workbench") && !html.contains("Request preview") && !page_body(&html).contains("show-modal"),
        "{html}"
    );
    let (status, _, html) = pilot.send(get("/commerce/wallet-workbench/acc_none", Some("wallet-viewer"))).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(html.contains("Account wallet not found") && html.contains("acc_none"), "{html}");
    assert!(page_body(&html).contains(r#"role="alert""#), "said as it arrives: {html}");
    let (status, _, html) = pilot.send(get("/commerce/wallet-workbench/acc_down", Some("wallet-viewer"))).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert!(html.contains("Wallet workbench unavailable"), "{html}");
    assert_eq!(pilot.send(get(WALLET_PAGE, Some("reader"))).await.0, StatusCode::FORBIDDEN);
    let (status, _, _) = pilot.send(post_as("wallet-viewer", WALLET_PAGE, "intent=preview-adjustment&amount=5", false)).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "a command needs its own permission");
    let (status, _, _) = pilot.send(post_as("wallet-admin", WALLET_PAGE, "intent=teleport", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
}

#[tokio::test]
async fn a_preview_offers_confirm_and_submit_with_its_balance_revision_and_a_request_shows_its_snapshot() {
    let pilot = Pilot::new().await;
    let form = "intent=preview-adjustment&direction=debit&amount=1000.00&reasonCode=fraud-recovery&explanation=&evidenceReferences=ord_9";
    let (status, _, html) = pilot.send(post_as("wallet-admin", WALLET_PAGE, form, false)).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let sent: Value =
        serde_json::from_str(&pilot.calls_to(WALLET_API).into_iter().find(|c| c.method == Method::POST).unwrap().body).unwrap();
    assert_eq!(
        sent,
        json!({ "targetAccountId": "acc_1", "direction": "debit", "amount": "1000.00", "reasonCode": "fraud-recovery" })
    );
    for text in [
        "Available balance after",
        "-$1,004.50",
        "High-value amount; Creates or deepens a negative balance",
        r#"commandfor="wallet-confirm""#,
        r#"name="expectedBalanceRevision" value="rev_7""#,
        r#"name="evidenceReferences" value="ord_9""#,
        r#"name="direction" value="debit" checked"#,
        r#"aria-current="step""#,
    ] {
        assert!(html.contains(text), "{text}: {html}");
    }
    for amount in ["-$4.50", "-$1,004.50"] {
        assert!(html.contains(&format!(r#"<dd><span class="numeric-value__amount">{amount}</span></dd>"#)), "{html}");
    }
    let (_, _, html) = pilot.send(post_as("wallet-admin", WALLET_PAGE, &form.replace("1000.00", "666"), false)).await;
    assert!(
        html.contains("role=\"alert\"") && !html.contains(r#"commandfor="wallet-confirm""#),
        "a self-benefiting preview is blocked: {html}"
    );

    // A field the API refuses keeps the form and names the field.
    let (status, _, html) = pilot.send(post_as("wallet-admin", WALLET_PAGE, &form.replace("1000.00", "0"), false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(
        html.contains("Check the adjustment details") && html.contains("<li>Amount must be a positive money value.</li>"),
        "{html}"
    );
    assert!(html.contains(r#"<option value="fraud-recovery" selected"#), "{html}");

    // Confirm & submit: the snapshot is drawn first, read with the write's receipt.
    let request = "intent=request-adjustment&direction=credit&amount=25.00&reasonCode=fee-correction&explanation=Refund&evidenceReferences=ord_1,%20ord_2&expectedBalanceRevision=rev_7";
    let (status, _, html) = pilot.send(post_as("wallet-admin", WALLET_PAGE, request, false)).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let calls = pilot.calls_to(WALLET_API);
    let sent: Value = serde_json::from_str(&calls.iter().rev().find(|c| c.method == Method::POST).unwrap().body).unwrap();
    assert_eq!(sent["evidenceReferences"], json!(["ord_1", "ord_2"]));
    assert_eq!((sent["explanation"].as_str(), sent["expectedBalanceRevision"].as_str()), (Some("Refund"), Some("rev_7")));
    assert!(calls.last().unwrap().headers.contains_key("chase-sets-read-after-write"), "read after the write");
    assert!(html.contains("Projection catching up") && html.contains("wad_new"), "{html}");
    assert!(html.contains(r#"<option value="transaction-correction" selected"#), "the form starts again: {html}");

    // A stale preview and a session too old for the command are said where they were made.
    let (status, _, html) = pilot.send(post_as("wallet-admin", WALLET_PAGE, &request.replace("rev_7", "stale"), false)).await;
    assert_eq!(status, StatusCode::CONFLICT, "{html}");
    assert!(html.contains("Balance changed since preview") && html.contains(">Refund</textarea>"), "{html}");
    let (status, _, html) = pilot.send(post_as("wallet-stepup", WALLET_PAGE, request, false)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{html}");
    assert!(html.contains("Reauthentication required") && html.contains("Sign in again in a new tab"), "{html}");
    assert!(
        html.contains(r#"href="/access/sign-in?returnTo=%2Fcommerce%2Fwallet-workbench%2Facc_1" target="_blank""#),
        "the pilot's own sign-in, whose session the command needs: {html}"
    );
}

#[tokio::test]
async fn approve_reject_and_reverse_answer_with_their_snapshots_and_refusals_stay_on_their_row() {
    let pilot = Pilot::new().await;
    let (status, _, html) =
        pilot.send(post_as("wallet-admin", WALLET_PAGE, "intent=approve-adjustment&adjustmentId=wad_req", false)).await;
    assert_eq!(status, StatusCode::CONFLICT, "{html}");
    assert!(html.contains("Second approval required") && html.contains("requires a second, elevated approval"), "{html}");

    let approve = "intent=approve-adjustment&adjustmentId=wad_req&elevationApprovedByUserId=usr_9";
    let (status, _, html) = pilot.send(post_as("wallet-admin", WALLET_PAGE, approve, false)).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let sent = pilot.calls_to(WALLET_API).into_iter().rev().find(|c| c.method == Method::POST).unwrap();
    assert_eq!(
        (sent.path.as_str(), sent.body.as_str()),
        ("/api/settlement/wallet-adjustments/wad_req/approve", r#"{"elevationApprovedByUserId":"usr_9"}"#)
    );
    assert!(
        html.contains("Projection catching up") && !html.contains(r#"commandfor="wallet-approve-wad_req""#),
        "posted now: {html}"
    );

    let (status, _, html) = pilot
        .send(post_as("wallet-admin", WALLET_PAGE, "intent=reject-adjustment&adjustmentId=wad_req&rejectionReason=", false))
        .await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("Rejected"), "{html}");

    let reverse = "intent=reverse-adjustment&adjustmentId=wad_post&approvedByUserId=usr_8&elevationApprovedByUserId=usr_9&explanation=Wrong%20account";
    let (status, _, html) = pilot.send(post_as("wallet-admin", WALLET_PAGE, reverse, false)).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let sent: Value =
        serde_json::from_str(&pilot.calls_to(WALLET_API).into_iter().rev().find(|c| c.method == Method::POST).unwrap().body)
            .unwrap();
    assert_eq!(
        sent,
        json!({ "approvedByUserId": "usr_8", "elevationApprovedByUserId": "usr_9", "explanation": "Wrong account" })
    );
    assert!(html.contains("Reversed by wad_rev") && html.contains("Reverses wad_post"), "{html}");

    let (status, _, html) =
        pilot.send(post_as("wallet-admin", WALLET_PAGE, "intent=approve-adjustment&adjustmentId=wad_down", false)).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY, "{html}");
    assert!(html.contains("Something went wrong") && html.contains("Approval could not be completed."), "{html}");
}

#[tokio::test]
async fn the_site_files_are_admin_webs() {
    let pilot = Pilot::new().await;
    for path in ["/favicon.svg", "/favicon.ico"] {
        let (status, headers, body) = pilot.send(get(path, None)).await;
        assert_eq!(status, StatusCode::OK, "{path}");
        assert_eq!(headers[header::CONTENT_TYPE], "image/svg+xml; charset=utf-8");
        assert!(body.contains("<svg xmlns=\"http://www.w3.org/2000/svg\""), "{body}");
    }

    // The manifest: admin-web's names, description, colors and four icons, at their versioned URLs.
    let (status, headers, manifest) = pilot.send(get("/manifest.webmanifest", None)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers[header::CACHE_CONTROL], "public, max-age=3600");
    let manifest: Value = serde_json::from_str(&manifest).unwrap();
    assert_eq!(manifest["name"], "Chase Sets Admin");
    assert_eq!(manifest["short_name"], "CS Admin");
    assert_eq!(manifest["theme_color"], "#0f766e");
    assert_eq!((&manifest["orientation"], &manifest["categories"]), (&json!("any"), &json!(["business", "productivity"])));
    assert!(manifest["description"].as_str().unwrap().starts_with("Manage Chase Sets catalog"));
    let icons = manifest["icons"].as_array().unwrap();
    assert_eq!(icons.len(), 4);
    for icon in icons {
        let src = icon["src"].as_str().unwrap();
        assert!(src.contains("/icons/chase-sets-admin-"), "{src}");
        let res = pilot.router.clone().oneshot(get(src, None)).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK, "{src}");
        assert_eq!(res.headers()[header::CONTENT_TYPE], "image/png", "{src}");
    }

    // The worker leaves admin-web's sign-in and the API to the network.
    let (status, _, worker) = pilot.send(get("/service-worker.js", None)).await;
    assert_eq!(status, StatusCode::OK);
    for prefix in ["/access/sign-in", "/sign-in", "/api/", "/health/"] {
        assert!(worker.contains(&format!("\"{prefix}\"")), "{prefix}: {worker}");
    }
}

#[tokio::test]
async fn the_offline_page_is_the_same_for_everyone() {
    let pilot = Pilot::new().await;
    let mut light = get("/offline", None);
    light.headers_mut().insert(header::COOKIE, "chase_sets_color_mode=light".parse().unwrap());
    let (_, _, offline) = pilot.send(light).await;
    assert!(offline.contains(r#"data-theme="dark""#), "do not precache one browser's choice");
    for session in [None, Some("staff")] {
        let before = pilot.calls.lock().unwrap().len();
        let (status, headers, page) = pilot.send(get("/offline", session)).await;
        assert_eq!(status, StatusCode::OK, "{page}");
        // A request with a cookie is answered privately (Corten's rule for every `Public` answer).
        let cache = headers[header::CACHE_CONTROL].to_str().unwrap();
        assert!(if session.is_none() { cache.starts_with("public, max-age=0") } else { cache.starts_with("private") }, "{cache}");
        assert!(page.contains("<title>Offline | Chase Sets Admin</title>"), "{page}");
        assert!(page.contains("Admin is offline"), "{page}");
        assert!(page.contains(r#"href="" data-reload>Try again</a>"#), "{page}");
        assert!(page.contains(r#"<link rel="manifest" href="/manifest.webmanifest">"#), "{page}");
        // No staff member's nav, and nothing asked of the API.
        assert!(!page.contains("<nav"), "{page}");
        assert_eq!(pilot.calls.lock().unwrap().len(), before);
    }
}

#[tokio::test]
async fn a_profile_section_is_drawn_from_its_workspace_and_saved_over_the_stored_profile() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/providers/tcgplayer?profileVersion=2026.07.13", Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("Profile foundation") && !html.contains("Profile sections are edited on admin-web."), "{html}");
    let section = |key: &str| {
        let at = html.find(&format!(r#"data-catalog-profile-section-workspace="{key}""#)).unwrap();
        html[at..at + html[at..].find("</details>").unwrap()].to_owned()
    };
    let basics = section("basics");
    assert!(
        basics.contains(
            r#"action="/catalog/providers/tcgplayer/sections/basics?profileVersion=2026.07.13&amp;profileKey=pokemon-card""#
        ),
        "{basics}"
    );
    assert!(basics.contains(r#"name="profileVersion" value="2026.07.13""#), "{basics}");
    assert!(basics.contains(r#"name="sectionFingerprint" value="sha256:basics-read""#), "{basics}");
    assert!(basics.contains(r#"name="displayName" value="TCGplayer Pokemon Cards" required"#), "{basics}");
    assert!(basics.contains(r#"<option value="active" selected>Active</option>"#), "{basics}");
    // A field the API disables is disabled, so it is not sent and its stored value stays.
    let tags = &basics[basics.find(r#"name="capabilities""#).unwrap()..];
    assert!(tags[..tags.find('>').unwrap()].contains("disabled"), "{basics}");
    assert!(basics.contains("Comma-separated."), "{basics}");
    let save = &basics[basics.find(r#"type="submit""#).unwrap()..];
    assert!(!save[..save.find('>').unwrap()].contains("disabled"), "{basics}");
    // A section the API will not take has every control and its save disabled, and says why.
    let fixtures = section("fixtures");
    assert!(fixtures.contains("The stale flow has no fixture.") && fixtures.contains("fixtures.coveredFlows"), "{fixtures}");
    assert!(fixtures.contains(r#"type="checkbox" name="liveProviderCallsAllowed" value="true" disabled"#), "{fixtures}");
    let save = &fixtures[fixtures.find(r#"type="submit""#).unwrap()..];
    assert!(save[..save.find('>').unwrap()].contains("disabled"), "{fixtures}");

    // A save sends only the fields the form posted, as typed, checked against the revision the form
    // was drawn from; Catalog composes them over the stored section (chase-sets/chase-sets#11074).
    let at = "profileVersion=2026.07.13";
    let (status, headers, _) = pilot
        .send(post(
            &format!("/catalog/providers/tcgplayer/sections/basics?{at}"),
            "profileVersion=2026.07.13&sectionFingerprint=sha256%3Abasics-read&displayName=+Pokemon+Singles+&status=planned",
            false,
        ))
        .await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    let landed = headers[header::LOCATION].to_str().unwrap().to_owned();
    assert!(landed.starts_with(&format!("/catalog/providers/tcgplayer?{at}&done=section-saved&afterWrite=")), "{landed}");
    let sent = pilot.calls.lock().unwrap().iter().find(|c| c.path.ends_with("/sections/basics")).cloned().unwrap();
    assert_eq!(sent.method, Method::PATCH);
    assert_eq!(sent.headers[header::IF_MATCH], r#""sha256:basics-read""#);
    assert_eq!(
        serde_json::from_str::<Value>(&sent.body).unwrap(),
        json!({ "fields": { "displayName": " Pokemon Singles ", "status": "planned" } })
    );
    assert!(!pilot.calls.lock().unwrap().iter().any(|c| c.path.ends_with("/authoring")), "the save reads nothing first");
    let (status, _, html) =
        pilot.send(get(&format!("/catalog/providers/tcgplayer?{at}&done=section-saved"), Some("staff"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("Profile section saved"), "{html}");

    // A form drawn from a revision another save replaced is the API's to refuse, and its refusal is
    // the page's notice, patched in place.
    let (status, _, patch) = pilot
        .send(post(
            &format!("/catalog/providers/tcgplayer/sections/basics?{at}"),
            "profileVersion=2026.07.13&sectionFingerprint=sha256%3Aolder&displayName=Stale",
            true,
        ))
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{patch}");
    assert!(patch.contains("This section changed after the page read it."), "{patch}");

    // A section the command does not take, or no version, sends nothing; a reader may not save.
    let before = provider_writes(&pilot).len();
    let (status, _, _) =
        pilot.send(post("/catalog/providers/tcgplayer/sections/operator-session", "profileVersion=2026.07.13", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    let (status, _, _) = pilot.send(post("/catalog/providers/tcgplayer/sections/basics", "profileVersion=", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    let (status, _, _) = pilot
        .send(post_as("catalog-reader", "/catalog/providers/tcgplayer/sections/basics", "profileVersion=2026.07.13", false))
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(provider_writes(&pilot).len(), before);
}

#[tokio::test]
async fn the_operator_session_pairs_once_with_the_browsers_origin_and_disconnects_behind_its_box() {
    let pilot = Pilot::new().await;
    let (status, _, html) = pilot.send(get("/catalog/providers/tcgplayer", Some("catalog-admin"))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    let panel = &html[html.find(r#"data-catalog-operator-session-panel="true""#).unwrap()..];
    let panel = &panel[..panel.find("</section>").unwrap()];
    assert!(panel.contains("Extension grant") && panel.contains("Active") && panel.contains("Revision"), "{panel}");
    assert!(!panel.contains("Stored at") && !panel.contains("Browser expiry"), "custody instants are never drawn: {panel}");
    assert!(panel.contains(r#"name="intent" value="disconnect">"#), "the forms post to the page, naming their write: {panel}");
    assert!(panel.contains(r#"name="confirmed" value="disconnect" required"#), "{panel}");

    // Pair: the browser's origin goes along, and the answer is the page with the grant, kept by nothing.
    let mut req = post_as("catalog-admin", "/catalog/providers/tcgplayer", "intent=pair", false);
    req.headers_mut().insert(header::ORIGIN, "http://localhost:7790".parse().unwrap());
    req.headers_mut().insert("sec-fetch-site", "same-origin".parse().unwrap());
    let (status, headers, html) = pilot.send(req).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(headers[header::CACHE_CONTROL].to_str().unwrap().contains("no-store"), "{headers:?}");
    let sent =
        pilot.calls.lock().unwrap().iter().rev().find(|c| c.path == "/api/catalog/operator-session/grant").cloned().unwrap();
    assert_eq!(sent.method, Method::POST);
    assert_eq!(sent.headers[header::ORIGIN], "http://localhost:7790");
    assert_eq!(sent.headers["sec-fetch-site"], "same-origin");
    assert!(html.contains(&format!(r#"<code id="operator-grant">{OPERATOR_GRANT}</code>"#)), "{html}");
    assert!(html.contains(r#"data-pending="true""#) && html.contains("operator_session.handoff"), "the script's handoff: {html}");
    assert!(html.contains("This grant is shown once."), "{html}");

    // A sign-in that is too old is refused before anything is minted, with Sign in again.
    let mut req = post_as("catalog-admin-old", "/catalog/providers/tcgplayer", "intent=pair", false);
    req.headers_mut().insert(header::ORIGIN, "http://localhost:7790".parse().unwrap());
    let (status, _, html) = pilot.send(req).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{html}");
    assert!(html.contains("This action needs a recent sign-in.") && html.contains("Sign in again"), "{html}");
    assert!(!html.contains(OPERATOR_GRANT), "{html}");

    // Disconnect needs its box; then it says what the API did, and a changed record is a conflict.
    let before = pilot.calls.lock().unwrap().iter().filter(|c| c.method == Method::DELETE).count();
    let (status, _, _) = pilot.send(post_as("catalog-admin", "/catalog/providers/tcgplayer", "intent=disconnect", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(pilot.calls.lock().unwrap().iter().filter(|c| c.method == Method::DELETE).count(), before);
    let mut req = post_as("catalog-admin", "/catalog/providers/tcgplayer", "intent=disconnect&confirmed=disconnect", false);
    req.headers_mut().insert(header::ORIGIN, "http://localhost:7790".parse().unwrap());
    let (status, _, html) = pilot.send(req).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains("Extension grant revoked. The record is now revision 3."), "{html}");
    assert!(!html.contains("data-catalog-operator-session-disconnect"), "an answered Disconnect is not offered again: {html}");
    let mut req = post_as("catalog-admin-stale", "/catalog/providers/tcgplayer", "intent=disconnect&confirmed=disconnect", false);
    req.headers_mut().insert(header::ORIGIN, "http://localhost:7790".parse().unwrap());
    let (status, _, html) = pilot.send(req).await;
    assert_eq!(status, StatusCode::CONFLICT, "{html}");
    assert!(html.contains("it is now revision 4"), "{html}");
    assert!(html.contains("data-catalog-operator-session-disconnect"), "a conflict can be tried again: {html}");

    // Only where the surface offers it (a platform admin on TCGplayer): another write sends nothing.
    let before = pilot.calls.lock().unwrap().len();
    let (status, _, _) = pilot.send(post_as("catalog-admin", "/catalog/providers/lorcast", "intent=pair", false)).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert!(pilot.calls.lock().unwrap()[before..].iter().all(|c| !c.path.starts_with("/api/catalog/operator-session")));
}

/// The page before the layout's toaster (`</main>` on), or all of an answer that has no `<main>`
/// (a patch): where a page's own `role="status"` is looked for.
fn main_of(html: &str) -> &str {
    html.split_once("</main>").map_or(html, |(main, _)| main)
}

/// What a page draws inside its `<main>`, without the shell's navigation, Sections sheet and menus.
fn page_body(html: &str) -> &str {
    let start = html.find("<main ").expect("a page has a <main>");
    html[start..].split_once("</main>").map_or(&html[start..], |(main, _)| main)
}

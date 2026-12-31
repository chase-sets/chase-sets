//! What registering, authorizing and refreshing decide without a database.

use crate::{
    CONTEXT, Fields, Lifetimes,
    clients::{self, Client},
    consents, grants,
    limits::{AUTHORIZE, CONSENT, REGISTER, TOKEN},
    webhooks,
};
use serde_json::{Value, json};
use tokio::{sync::Semaphore, time::Instant};

const HOME: &str = "https://agent.example.test/callback";

fn fields(value: Value) -> Fields {
    value.as_object().unwrap().clone()
}

/// A registration with this changed. A null takes the field out.
fn with(changes: Value) -> Fields {
    let mut sent = fields(json!({ "client_name": "Agent", "redirect_uris": [HOME] }));
    for (name, value) in fields(changes) {
        if value.is_null() {
            sent.remove(&name);
        } else {
            sent.insert(name, value);
        }
    }
    sent
}

#[test]
fn a_client_says_little_of_itself() {
    let expected = Client {
        name: Some("Agent".into()),
        uri: None,
        profile: "https://agent.example.test".into(),
        redirects: vec![HOME.into()],
        scopes: vec!["catalog:read".into(), "dev.ucp.shopping.order:read".into()],
        grants: vec!["authorization_code".into(), "refresh_token".into()],
        responses: vec!["code".into()],
    };
    assert_eq!(clients::read(&with(json!({})), true), Ok(expected));
    // A document has to say whose it is.
    assert!(clients::read(&with(json!({})), false).is_err());

    let sent = with(json!({
        "client_uri": " https://agent.example.test/about ",
        "redirect_uris": [" http://localhost:3000/b ", HOME, 5, "", HOME],
        "scope": "offers:read  catalog:read offers:read",
        "grant_types": ["authorization_code"],
        "token_endpoint_auth_method": "none",
    }));
    let client = clients::read(&sent, false).unwrap();
    assert_eq!(client.profile, "https://agent.example.test/about");
    assert_eq!(client.redirects, ["http://localhost:3000/b", HOME]);
    assert_eq!(client.grants, ["authorization_code"]);
    assert_eq!(client.scopes.len(), 2);
}

#[test]
fn a_client_that_says_anything_else_is_refused() {
    let long = format!("https://agent.example.test/{}", "a".repeat(2_048));
    let many: Vec<String> = (0..11).map(|n| format!("{HOME}/{n}")).collect();
    for changes in [
        json!({ "client_secret": "s" }),
        json!({ "jwks_uri": "https://agent.example.test/keys" }),
        json!({ "jwks": {} }),
        json!({ "token_endpoint_auth_method": "client_secret_basic" }),
        json!({ "grant_types": ["authorization_code", "implicit"] }),
        json!({ "grant_types": ["refresh_token"] }),
        json!({ "grant_types": [] }),
        json!({ "response_types": ["token"] }),
        json!({ "response_types": ["code", "token"] }),
        json!({ "redirect_uris": null }),
        json!({ "redirect_uris": HOME }),
        json!({ "redirect_uris": many }),
        json!({ "redirect_uris": [long] }),
        json!({ "redirect_uris": ["http://agent.example.test/"] }),
        json!({ "redirect_uris": ["agent"] }),
        json!({ "redirect_uris": [format!("{HOME}#here")] }),
        json!({ "scope": "catalog:read everything" }),
        json!({ "client_name": "n".repeat(121) }),
        json!({ "platform_profile_url": "" }),
        json!({ "platform_profile_url": "http://agent.example.test/" }),
        json!({ "platform_profile_url": long }),
        json!({ "platform_profile_url": HOME, "client_uri": "ftp://agent.example.test/" }),
    ] {
        assert!(
            clients::read(&with(changes.clone()), true).is_err(),
            "{changes}"
        );
    }
    // Said to be nothing, or of another kind, is not said.
    for changes in [
        json!({ "client_secret": " " }),
        json!({ "jwks": [] }),
        json!({ "redirect_uris": [format!("{HOME}#")] }),
        json!({ "scope": 5 }),
        json!({ "grant_types": "implicit" }),
        json!({ "client_name": "n".repeat(120) }),
    ] {
        assert!(
            clients::read(&with(changes.clone()), true).is_ok(),
            "{changes}"
        );
    }
}

#[test]
fn a_document_is_at_the_address_that_is_the_id() {
    for (id, is_one) in [
        ("https://agent.example.test/agent.json", true),
        ("https://agent.example.test", true),
        ("http://agent.example.test/agent.json", false),
        ("https://localhost/agent.json", false),
        ("https://agent.localhost/agent.json", false),
        ("https://127.0.0.1/agent.json", false),
        ("ocl_01J00000000000000000000000", false),
        ("", false),
    ] {
        assert_eq!(clients::is_document(id), is_one, "{id}");
    }
    let id = "https://agent.example.test/agent.json";
    let document = |changes: Value| {
        let mut sent = with(json!({ "client_uri": "https://agent.example.test/" }));
        sent.extend(fields(changes));
        Value::Object(sent).to_string()
    };
    assert!(clients::described(id, document(json!({})).as_bytes()).is_some());
    assert!(clients::described(id, document(json!({ "client_id": id })).as_bytes()).is_some());
    let other = document(json!({ "client_id": format!("{id}/") }));
    assert!(clients::described(id, other.as_bytes()).is_none());
    for document in ["", "{", "[]", "null", "{}"] {
        assert!(clients::described(id, document.as_bytes()).is_none());
    }
}

#[test]
fn an_address_for_orders_may_be_registered_too() {
    let of = |sent: Value| webhooks::registered(&fields(sent)).map(|it| it.map(str::to_owned));
    let hook = "https://agent.example.test/orders";
    for sent in [
        json!({ "webhook_callback_url": hook }),
        json!({ "webhook": { "callback_url": hook, "url": "x" } }),
        json!({ "webhook": { "url": format!(" {hook} ") } }),
        json!({ "webhook": { "callback_url": null, "url": hook } }),
        json!({ "webhook_callback_url": " ", "webhook": { "url": hook } }),
    ] {
        assert_eq!(of(sent.clone()), Ok(Some(hook.into())), "{sent}");
    }
    for sent in [
        json!({}),
        json!({ "webhook": hook }),
        json!({ "webhook": { "callback_url": 5, "url": hook } }),
        json!({ "webhook": {} }),
    ] {
        assert_eq!(of(sent.clone()), Ok(None), "{sent}");
    }
    assert!(of(json!({ "webhook_callback_url": "http://agent.example.test/" })).is_err());
}

#[test]
fn a_person_is_sent_back_with_what_came_of_it() {
    let code = ("code", "c d");
    for (redirect, state, expected) in [
        (HOME, None, "?code=c+d"),
        (HOME, Some("a&b"), "?state=a%26b&code=c+d"),
        (
            "https://agent.example.test/callback?state=1&a=%20&code=2&error=3&state=4",
            Some("5"),
            "?state=5&a=+&code=c+d",
        ),
        (
            "https://agent.example.test/callback?state=1&code=2",
            None,
            "?state=1&code=c+d",
        ),
    ] {
        let answered = consents::answered(redirect, state, code).unwrap();
        assert_eq!(answered, format!("{HOME}{expected}"));
    }
}

/// A document that is read keeps its place, and who finds none is told so after five seconds.
#[tokio::test(start_paused = true)]
async fn only_so_many_documents_are_read_at_once() {
    let places = Semaphore::new(clients::DOCUMENTS);
    let mut taken = Vec::new();
    for _ in 0..clients::DOCUMENTS {
        taken.push(clients::place(&places).await.unwrap());
    }
    let began = Instant::now();
    assert!(clients::place(&places).await.is_none());
    assert!(began.elapsed() >= clients::DOCUMENT_LIMIT);
    let (next, _) = tokio::join!(clients::place(&places), async { drop(taken.pop()) });
    assert!(next.is_some());

    let told = clients::busy();
    assert_eq!(told.status.as_u16(), 503);
    assert_eq!(told.headers.first().unwrap().1, "5");
}

#[test]
fn a_person_comes_back_to_what_was_asked() {
    for (raw, expected) in [
        ("", "/ucp/oauth/authorize"),
        ("a=b&state=x%20y", "/ucp/oauth/authorize?a=b&state=x%20y"),
        ("a='\"<>", "/ucp/oauth/authorize?a=%27%22%3C%3E"),
    ] {
        assert_eq!(consents::back_to(raw), expected);
    }
}

#[test]
fn a_challenge_has_the_length_and_the_letters_of_one() {
    assert!(consents::is_challenge(&"aZ0-._~".repeat(7)));
    assert!(consents::is_challenge(&"a".repeat(43)));
    assert!(consents::is_challenge(&"a".repeat(128)));
    for challenge in [
        "a".repeat(42),
        "a".repeat(129),
        format!("{}+", "a".repeat(43)),
    ] {
        assert!(!consents::is_challenge(&challenge));
    }
}

#[test]
fn the_marketplace_is_named_by_a_whole_address() {
    let site = |setting| consents::site(Some(setting));
    assert_eq!(consents::site(None), None);
    let shop = Some("https://shop.example.test".into());
    assert_eq!(site(" https://shop.example.test/a?b "), shop);
    let local = Some("http://localhost:3000".into());
    assert_eq!(site("http://localhost:3000"), local);
    for setting in ["", "shop.example.test", "http://shop.example.test"] {
        assert_eq!(site(setting), None, "{setting}");
    }
}

#[test]
fn what_is_given_lasts_as_long_as_the_settings_say() {
    let of =
        |name: &str, value: &'static str| Lifetimes::of(|asked| (asked == name).then_some(value));
    let usual = Lifetimes {
        access_ms: 3_600_000,
        refresh_ms: 2_592_000_000,
        code_ms: 300_000,
    };
    assert_eq!(Lifetimes::of(|_| None), Some(usual));
    for (name, value, access_ms) in [
        (crate::ACCESS_LASTS, " ", 3_600_000),
        (crate::ACCESS_LASTS, " 300000 ", 300_000),
        (crate::ACCESS_LASTS, "8.64e7", 86_400_000),
    ] {
        let expected = Lifetimes { access_ms, ..usual };
        assert_eq!(of(name, value), Some(expected), "{value}");
    }
    for (name, value) in [
        (crate::ACCESS_LASTS, "299999"),
        (crate::ACCESS_LASTS, "86400001"),
        (crate::ACCESS_LASTS, "an hour"),
        (crate::REFRESH_LASTS, "3600000"),
        (crate::CODE_LASTS, "900001"),
        (crate::CODE_LASTS, "-1"),
    ] {
        assert_eq!(of(name, value), None, "{name} {value}");
    }
}

/// A host is given a setting only where the mount names it.
#[test]
fn each_limit_can_be_set() {
    for surface in [REGISTER, AUTHORIZE, CONSENT, TOKEN] {
        let key = surface.name.to_uppercase().replace(['.', '-'], "_");
        assert_eq!(surface.key, key);
        for what in ["MAX", "WINDOW_MS", "DISABLED"] {
            let name = format!("CHASE_SETS_RATE_LIMIT_{key}_{what}");
            assert!(CONTEXT.settings.iter().any(|it| it.name == name), "{name}");
        }
    }
}

#[test]
fn what_an_operator_gives_is_known() {
    let is_known = |scope: &&str| grants::SCOPES.contains(scope);
    assert!(consents::OPERATING.iter().all(is_known));
    let operating = |scope: &&&str| scope.starts_with("operations:");
    assert_eq!(grants::SCOPES.iter().filter(operating).count(), 2);
}

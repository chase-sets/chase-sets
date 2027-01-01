//! A seller who signs in at eBay.
use super::*;

/// What eBay says to a code that is good.
const GIVEN: &str = r#"{"access_token":"synthetic-access","expires_in":7200,"refresh_token":"synthetic-refresh","refresh_token_expires_in":47304000,"token_type":"User Access Token"}"#;
const USER: &str = r#"{"username":"a","userId":"synthetic-user","accountType":"BUSINESS"}"#;

/// Whom eBay says a code is for, or why it says none, and what it was asked.
async fn signed_in(replies: &[Option<(u16, &str)>]) -> (Result<String, Unanswered>, Vec<String>) {
    let (ebay, listener) = stand_in().await;
    let (told, requests) = tokio::join!(ebay.sign_in("a b+c", "r&n"), answer(listener, replies));
    let told = told.map(|(tokens, user)| {
        assert!(matches!(tokens.refresh, Refresh::Present { .. }));
        format!("{} {}", tokens.access_token.as_str(), user.as_str())
    });
    (told, requests)
}

#[tokio::test]
async fn a_code_is_exchanged_once_and_its_seller_asked_for() {
    let (told, requests) = signed_in(&[Some((200, GIVEN)), Some((200, USER))]).await;
    assert_eq!(told.as_deref(), Ok("synthetic-access synthetic-user"));
    assert_eq!(
        asked(&requests[0], "/identity/v1/oauth2/token"),
        "grant_type=authorization_code&code=a+b%2Bc&redirect_uri=r%26n"
    );
    let identity = requests[1].to_ascii_lowercase();
    assert!(identity.starts_with("get /commerce/identity/v1/user/ http/1.1\r\n"));
    assert!(identity.contains("\r\nauthorization: bearer synthetic-access\r\n"));

    let padded = |length: usize| format!("{GIVEN}{}", " ".repeat(length - GIVEN.len()));
    let longer = padded(ANSWER + 1);
    use Unanswered::{Invalid, Unavailable};
    for (reply, why) in [
        (None, Unavailable),
        (Some((302, GIVEN)), Unavailable),
        (Some((400, GIVEN)), Unavailable),
        (Some((500, GIVEN)), Unavailable),
        (Some((204, "")), Unavailable),
        (Some((200, "")), Invalid),
        (Some((200, "{}")), Invalid),
        (Some((200, longer.as_str())), Invalid),
        // Without a refresh token the seller would have to come again within hours.
        (Some((200, RENEWED)), Invalid),
    ] {
        assert_eq!(signed_in(&[reply]).await.0, Err(why), "{reply:?}");
    }
    let long = format!(r#"{{"userId":"{}"}}"#, "a".repeat(1025));
    for (reply, why) in [
        (None, Unavailable),
        (Some((403, USER)), Unavailable),
        (Some((200, "[\"a\"]")), Invalid),
        (Some((200, "{}")), Invalid),
        (Some((200, r#"{"userId":1}"#)), Invalid),
        (Some((200, r#"{"userId":""}"#)), Invalid),
        (Some((200, r#"{"userId":"a\u0001"}"#)), Invalid),
        (Some((200, long.as_str())), Invalid),
    ] {
        let told = signed_in(&[Some((200, GIVEN)), reply]).await.0;
        assert_eq!(told, Err(why), "{reply:?}");
    }

    let provider = flat(PROVIDER_TS);
    let from = provider.find("async exchange(").unwrap();
    let to = provider.find("async revoke(").unwrap();
    assert_eq!(
        sha256(&provider[from..to]),
        "a36517884823c577ff4ae662eca12989c49f77ea212fcbc4c339231a5d4e218c"
    );
    let oauth = flat(OAUTH_TS);
    let from = oauth.find("export function parseIdentity(").unwrap();
    let to = oauth.find("export function parseRefreshResponse(").unwrap();
    assert_eq!(
        sha256(&oauth[from..to]),
        "4a460490346ada033b71861614a7924cef160ceba1b0e421f42404e8c68ebb65"
    );
}

#[test]
fn a_seller_is_sent_to_the_ebay_of_the_deployment() {
    let (id, secret, name) = (Some("i d"), Some("s"), Some("r"));
    for (environment, host) in [
        (Environment::Sandbox, "auth.sandbox.ebay.com"),
        (Environment::Production, "auth.ebay.com"),
    ] {
        let ebay = Ebay::read(environment, id, secret, name, true).unwrap();
        assert_eq!(
            ebay.unwrap()
                .consent("r&n", &["https://a/b", "https://a/c"], "st-_"),
            format!(
                "https://{host}/oauth2/authorize?client_id=i+d&redirect_uri=r%26n&response_type=code&scope=https%3A%2F%2Fa%2Fb+https%3A%2F%2Fa%2Fc&state=st-_"
            )
        );
        assert!(CONFIGURATION_TS.contains(&format!("consent: \"https://{host}\"")));
        let identity = host.replace("auth", "apiz");
        assert!(CONFIGURATION_TS.contains(&format!("identity: \"https://{identity}\"")));
    }
}

#[test]
fn no_two_sign_ins_are_known_by_one_word() {
    let (one, two) = (sign_in_state().unwrap(), sign_in_state().unwrap());
    assert_ne!(one, two);
    assert_eq!(one.len(), 43);
    assert!(OAUTH_TS.contains("randomBytes(32).toString(\"base64url\")"));
}

//! The three documents under `/.well-known` that tell an agent where it can shop here and how it
//! signs in, and the form of every answer it gets when it shops. README.md says what each is made of.

pub mod envelope;
#[cfg(test)]
mod incumbent_tests;
mod keys;

pub use keys::PublicKeys;

use chase_sets_api_mounts::{
    Access, Answer, Answering, Answers, Call, Context, Hosted, Mount, Refusals, Rule, Setting,
    Waits, origin,
};
use http::{HeaderValue, Method, header};
use serde_json::Value;
use std::sync::{Arc, LazyLock};

/// The mount. It is no bounded context and has no database.
pub const NAME: &str = "agent-documents";

/// The keys this business signs with, as a JSON array of public JWKs, which is empty where it has none. None
/// of them is a secret, and the host does not start on one that is.
pub const SIGNING_KEYS: &str = "UCP_BUSINESS_SIGNING_PUBLIC_JWKS";

const PROFILE: &str = "/.well-known/ucp";
const SIGN_IN: &str = "/.well-known/oauth-authorization-server";
/// `MCP_OAUTH_PROTECTED_RESOURCE_METADATA_PATH`
pub const RESOURCE: &str = "/.well-known/oauth-protected-resource";

/// Stands for the origin a caller used wherever a document names it.
const ORIGIN: &str = "https://origin.invalid";
/// The documents as the TypeScript API answers them, by their paths.
static DOCUMENTS: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("documents.json")).expect("the documents are JSON")
});

const fn open(path: &'static str) -> Rule {
    Rule {
        method: Method::GET,
        path,
        access: Access::Open,
        refusals: Refusals {
            signed_out: None,
            forbidden: None,
        },
        waits: Waits::None,
    }
}

pub const SETTINGS: &[Setting] = &[
    Setting {
        name: SIGNING_KEYS,
        is_needed: false,
    },
    Setting {
        name: origin::TRUST_FORWARDED,
        is_needed: false,
    },
];

/// The versions in which this business offers a capability, as its profile says.
pub fn versions(capability: &str) -> impl Iterator<Item = &'static str> {
    let offered = DOCUMENTS[PROFILE]["body"]["ucp"]["capabilities"][capability].as_array();
    let offered = offered.into_iter().flatten();
    offered.filter_map(|one| one["version"].as_str())
}

pub static CONTEXT: Context = Context {
    mount: &Mount {
        name: NAME,
        rules: &[open(PROFILE), open(SIGN_IN), open(RESOURCE)],
        relayed: &[],
        projections: &[],
    },
    reads: &[],
    settings: SETTINGS,
    answers: |hosted| Arc::new(Documents::new(hosted)),
};

/// The documents of a host.
pub struct Documents {
    keys: Option<PublicKeys>,
    trusts_forwarded: bool,
}

impl Documents {
    /// The host's [`SETTINGS`] say what they are made of.
    pub fn new(hosted: &Hosted) -> Self {
        let keys = hosted.setting(SIGNING_KEYS);
        Self {
            keys: keys.and_then(|keys| PublicKeys::read(keys).ok()),
            trusts_forwarded: origin::trusts_forwarded(|name| hosted.setting(name)),
        }
    }

    /// What this business can do for an agent. None is for the TypeScript API to answer.
    pub fn profile(&self, header: impl Fn(&str) -> Option<String>) -> Option<Answer> {
        self.document(PROFILE, header)
    }

    /// None for what only the TypeScript API can answer: a profile whose keys this host was not
    /// given, and a caller whose host is no host's name.
    fn document(&self, path: &str, header: impl Fn(&str) -> Option<String>) -> Option<Answer> {
        let mut document = DOCUMENTS.get(path)?.clone();
        let mut body = document["body"].take();
        name_origin(&mut body, &origin::of(header, self.trusts_forwarded)?);
        if path == PROFILE
            && let Some(keys) = self.keys.as_ref()?.published()
        {
            body["keys"] = keys;
        }
        let mut answer = Answer::ok(body);
        if let Some(kept) = document["cacheControl"].as_str() {
            let kept = HeaderValue::from_str(kept).ok()?;
            answer.headers.push((header::CACHE_CONTROL, kept));
        }
        Some(answer)
    }
}

impl Answers for Documents {
    fn answer(self: Arc<Self>, rule: &'static Rule, call: Call) -> Answering {
        Box::pin(async move {
            let document = self.document(rule.path, |name| call.header(name));
            Ok(document.unwrap_or_else(Answer::relayed))
        })
    }
}

fn name_origin(value: &mut Value, origin: &str) {
    match value {
        Value::String(text) => {
            if let Some(rest) = text.strip_prefix(ORIGIN) {
                *text = format!("{origin}{rest}");
            }
        }
        Value::Array(values) => values.iter_mut().for_each(|one| name_origin(one, origin)),
        Value::Object(fields) => fields.values_mut().for_each(|one| name_origin(one, origin)),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keys::tests::key;
    use serde_json::json;

    fn from(host: &'static str) -> impl Fn(&str) -> Option<String> {
        move |name| (name == "host").then(|| host.to_owned())
    }

    fn documents(keys: Option<Value>) -> Documents {
        Documents {
            keys: keys.map(|keys| PublicKeys::read(&keys.to_string()).unwrap()),
            trusts_forwarded: false,
        }
    }

    #[test]
    fn every_rule_has_its_document_and_none_is_left_over() {
        let written: Vec<_> = DOCUMENTS.as_object().unwrap().keys().collect();
        let rules: Vec<_> = CONTEXT.mount.rules.iter().map(|rule| rule.path).collect();
        assert_eq!(written, rules);
    }

    #[test]
    fn a_document_names_the_host_it_was_asked_at() {
        let ready = documents(Some(json!([key("P-256")])));
        for (path, at, named) in [
            (
                PROFILE,
                "/ucp/capabilities/dev.ucp.common.identity_linking/0/config/oauth_authorization_server",
                "/.well-known/oauth-authorization-server",
            ),
            (SIGN_IN, "/issuer", ""),
            (SIGN_IN, "/token_endpoint", "/ucp/oauth/token"),
            (RESOURCE, "/resource", "/mcp"),
            (RESOURCE, "/authorization_servers/0", ""),
        ] {
            let answer = ready.document(path, from("shop.example")).unwrap();
            let expected = format!("https://shop.example{named}");
            assert_eq!(
                answer.body.pointer(at),
                Some(&expected.into()),
                "{path} {at}"
            );
            assert!(!answer.body.to_string().contains(ORIGIN), "{path}");
        }
        // No other text of a document may hide an origin.
        let written = DOCUMENTS.to_string();
        let named = format!("\"{ORIGIN}");
        assert_eq!(
            written.matches(ORIGIN).count(),
            written.matches(&named).count()
        );
    }

    #[test]
    fn a_profile_shows_the_keys_and_waits_for_them() {
        let keys = json!([key("P-256"), key("P-384")]);
        let told = documents(Some(keys.clone())).document(PROFILE, from("shop.example"));
        let told = told.unwrap();
        assert_eq!(told.body["keys"], keys);
        let kept = (
            header::CACHE_CONTROL,
            HeaderValue::from_static("public, max-age=300"),
        );
        assert_eq!(told.headers, [kept]);

        // A business that signs with none, which is not the same as not to have been told.
        let none = documents(Some(json!([])));
        let told = none.document(PROFILE, from("shop.example")).unwrap();
        assert!(told.body.get("keys").is_none());
        assert!(told.body.get("ucp").is_some());

        let without = documents(None);
        assert_eq!(without.document(PROFILE, from("shop.example")), None);
        for path in [SIGN_IN, RESOURCE] {
            let answer = without.document(path, from("shop.example")).unwrap();
            assert!(answer.headers.is_empty(), "{path}");
        }
    }

    #[test]
    fn a_caller_at_no_host_is_left_to_the_typescript_api() {
        let ready = documents(Some(json!([key("P-256")])));
        for path in [PROFILE, SIGN_IN, RESOURCE] {
            assert_eq!(ready.document(path, |_| None), None);
            assert_eq!(ready.document(path, from("shop.example/a\"b")), None);
        }
    }
}

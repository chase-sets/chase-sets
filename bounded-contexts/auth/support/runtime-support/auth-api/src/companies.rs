//! What the other companies are asked when somebody signs in with their login there: where a browser is sent, and
//! who came back. `support/social-login-support/providers.ts`.
//!
//! What a company calls somebody, their address and what shows that they were there are secrets or personal. They
//! are in no failure and in nothing that is written down.

use chase_sets_api_mounts::{Failed, Hosted, Setting};
use chase_sets_projection_runner::js;
use reqwest::{Client, RequestBuilder, redirect::Policy};
use serde_json::Value;
use std::time::Duration;
use url::Url;

/// Where a stand-in for the companies is, which may only be on this machine: what goes to it holds our secrets. No
/// deployment names one.
pub const STAND_IN: &str = "NATIVE_SOCIAL_LOGIN_BASE_URL";

/// The longest a company may take for each of the two answers it gives.
const LIMIT: Duration = Duration::from_secs(10);
/// Far above what any of them says of a person.
const LARGEST: usize = 256 * 1024;

/// A company, and what it says of somebody.
struct Company {
    name: &'static str,
    id: &'static str,
    secret: &'static str,
    /// Where the browser is sent.
    page: &'static str,
    token: &'static str,
    profile: &'static str,
    scopes: &'static str,
    /// What it calls their id, their given name and their family name.
    names: [&'static str; 3],
}

const COMPANIES: [Company; 2] = [
    Company {
        name: "google",
        id: "GOOGLE_SOCIAL_LOGIN_CLIENT_ID",
        secret: "GOOGLE_SOCIAL_LOGIN_CLIENT_SECRET",
        page: "https://accounts.google.com/o/oauth2/v2/auth",
        token: "https://oauth2.googleapis.com/token",
        profile: "https://openidconnect.googleapis.com/v1/userinfo",
        scopes: "openid email profile",
        names: ["sub", "given_name", "family_name"],
    },
    Company {
        name: "facebook",
        id: "FACEBOOK_SOCIAL_LOGIN_CLIENT_ID",
        secret: "FACEBOOK_SOCIAL_LOGIN_CLIENT_SECRET",
        page: "https://www.facebook.com/v20.0/dialog/oauth",
        token: "https://graph.facebook.com/v20.0/oauth/access_token",
        profile: "https://graph.facebook.com/me?fields=id,name,email,first_name,last_name",
        scopes: "email public_profile",
        names: ["id", "first_name", "last_name"],
    },
];

const fn optional(name: &'static str) -> Setting {
    Setting {
        name,
        is_needed: false,
    }
}

/// What is secret of each. What is not is among the settings of `providers.rs`.
pub const SECRETS: [Setting; 3] = [
    optional(COMPANIES[0].secret),
    optional(COMPANIES[1].secret),
    optional(STAND_IN),
];

/// Who came back, as the company says.
pub struct Profile {
    pub subject: String,
    pub email: Option<String>,
    /// Whether the company says that the address is theirs.
    pub is_verified: bool,
    /// The workspace they belong to there, in small letters.
    pub workspace: String,
    pub name: String,
    pub given: String,
    pub family: String,
}

/// One that is on, with what it knows us by.
pub struct Known {
    company: &'static Company,
    id: String,
    /// None where this host is not told it. Then only the TypeScript API can ask.
    secret: Option<String>,
}

pub struct Companies {
    client: Option<Client>,
    on: Vec<Known>,
    stand_in: Option<String>,
}

impl Companies {
    pub fn of(hosted: &Hosted) -> Self {
        let known = |company: &'static Company| {
            Some(Known {
                company,
                id: hosted.setting(company.id)?.to_owned(),
                secret: hosted.setting(company.secret).map(str::to_owned),
            })
        };
        let client = Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .timeout(LIMIT);
        let stand_in = hosted.setting(STAND_IN);
        let is_usable = stand_in.is_none_or(is_here);
        Self {
            // A stand-in elsewhere would be told our secrets, so then nobody is asked.
            client: client.build().ok().filter(|_| is_usable),
            on: COMPANIES.iter().filter_map(known).collect(),
            stand_in: stand_in.map(str::to_owned),
        }
    }

    pub fn known(&self, name: &str) -> Option<&Known> {
        self.on.iter().find(|known| known.company.name == name)
    }

    /// `exchangeCallback`: who the company says came back with this code to the address `back`.
    pub async fn who(&self, known: &Known, code: &str, back: &str) -> Result<Profile, Failed> {
        let client = self.client.as_ref();
        let client = client.ok_or_else(|| Failed("nobody can be asked over TLS".into()))?;
        let secret = known.secret.as_deref().ok_or_else(|| no("secret"))?;
        let company = known.company;
        let asked = form(&[
            ("client_id", &known.id),
            ("client_secret", secret),
            ("code", code),
            ("grant_type", "authorization_code"),
            ("redirect_uri", back),
        ]);
        let token = client
            .post(self.at(company.token))
            .header("content-type", "application/x-www-form-urlencoded")
            .body(asked);
        let token = told(token).await?;
        let access = said(&token["access_token"]).ok_or_else(|| no("token"))?;
        let profile = client.get(self.at(company.profile)).bearer_auth(access);
        company.read(&told(profile).await?, &token)
    }

    fn at(&self, address: &str) -> String {
        match &self.stand_in {
            Some(stand_in) => address.replacen("https:/", stand_in.trim_end_matches('/'), 1),
            None => address.to_owned(),
        }
    }
}

impl Known {
    pub fn name(&self) -> &'static str {
        self.company.name
    }

    pub fn can_ask(&self) -> bool {
        self.secret.is_some()
    }

    /// `createAuthorizationUrl`: where a browser shows who it is, and comes back from with `state`.
    pub fn page(&self, state: &str, back: &str, workspace: Option<&str>) -> String {
        let mut asked = vec![
            ("client_id", self.id.as_str()),
            ("redirect_uri", back),
            ("response_type", "code"),
            ("scope", self.company.scopes),
            ("state", state),
        ];
        asked.extend(workspace.map(|workspace| ("hd", workspace)));
        format!("{}?{}", self.company.page, form(&asked))
    }
}

impl Company {
    /// `profileMapper`
    fn read(&self, profile: &Value, token: &Value) -> Result<Profile, Failed> {
        let [subject, given, family] = self.names;
        let text = |name: &str| profile[name].as_str().map(js::trim).unwrap_or_default();
        let is_google = self.name == "google";
        let workspace = || {
            let shown = claims(&token["id_token"]);
            let workspace = said(&shown["hd"]).or_else(|| said(&profile["hd"]));
            workspace.map(|workspace| js::trim(&workspace.to_lowercase()).to_owned())
        };
        let email = profile["email"].as_str().filter(|email| !email.is_empty());
        Ok(Profile {
            subject: said(&profile[subject]).ok_or_else(|| no("id"))?.to_owned(),
            email: email.map(str::to_owned),
            is_verified: is_google && profile["email_verified"] == true,
            workspace: is_google.then(workspace).flatten().unwrap_or_default(),
            name: text("name").to_owned(),
            given: text(given).to_owned(),
            family: text(family).to_owned(),
        })
    }
}

/// `decodeJwtPayload`: what a token says. It came from the company itself over TLS, so who signed it is not asked.
fn claims(token: &Value) -> Value {
    use base64::{Engine, prelude::BASE64_URL_SAFE_NO_PAD};
    let payload = said(token).and_then(|token| token.split('.').nth(1));
    let payload = payload.map(|payload| payload.trim_end_matches('='));
    let payload = payload.and_then(|payload| BASE64_URL_SAFE_NO_PAD.decode(payload).ok());
    let told = payload.and_then(|payload| serde_json::from_slice(&payload).ok());
    told.unwrap_or_default()
}

/// `readString`
fn said(value: &Value) -> Option<&str> {
    let text = js::trim(value.as_str()?);
    (!text.is_empty()).then_some(text)
}

fn no(what: &str) -> Failed {
    Failed(format!("a login with another company has no {what}"))
}

/// Nothing here is what the company wrote: it may quote what it was sent.
async fn told(asked: RequestBuilder) -> Result<Value, Failed> {
    let unanswered = || Failed("another company did not answer".into());
    let mut reply = asked.send().await.map_err(|_| unanswered())?;
    if !reply.status().is_success() {
        let status = reply.status().as_u16();
        return Err(Failed(format!("another company answered {status}")));
    }
    let mut body = Vec::new();
    while let Some(part) = reply.chunk().await.map_err(|_| unanswered())? {
        if body.len() + part.len() > LARGEST {
            return Err(Failed("another company said too much".into()));
        }
        body.extend_from_slice(&part);
    }
    Ok(serde_json::from_slice(&body).unwrap_or_default())
}

/// As `URLSearchParams` writes it.
fn form(pairs: &[(&str, &str)]) -> String {
    let mut form = url::form_urlencoded::Serializer::new(String::new());
    form.extend_pairs(pairs).finish()
}

fn is_here(address: &str) -> bool {
    let url = Url::parse(address).ok();
    let host = url.as_ref().and_then(Url::host_str);
    host.is_some_and(|host| ["localhost", "127.0.0.1", "[::1]"].contains(&host))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn known(name: &str) -> Known {
        Known {
            company: COMPANIES.iter().find(|it| it.name == name).unwrap(),
            id: "us & them".into(),
            secret: None,
        }
    }

    #[test]
    fn a_browser_is_sent_with_what_the_company_asks_for() {
        let back = "https://shop.example/api/auth/social/google/callback";
        assert_eq!(
            known("google").page("social_1", back, None),
            "https://accounts.google.com/o/oauth2/v2/auth?client_id=us+%26+them\
             &redirect_uri=https%3A%2F%2Fshop.example%2Fapi%2Fauth%2Fsocial%2Fgoogle%2Fcallback\
             &response_type=code&scope=openid+email+profile&state=social_1"
        );
        let page = known("google").page("social_1", back, Some("*"));
        assert!(page.ends_with("&state=social_1&hd=*"));
        let page = known("facebook").page("social_1", back, None);
        assert!(page.starts_with("https://www.facebook.com/v20.0/dialog/oauth?client_id="));
        assert!(page.contains("&scope=email+public_profile&"));
    }

    #[test]
    fn a_profile_is_read_as_each_company_writes_it() {
        let read =
            |name: &str, profile: Value, token: Value| known(name).company.read(&profile, &token);
        let google = json!({ "sub": " 1 ", "email": "A@example.test", "email_verified": true, "hd": "other.test",
            "name": " Ada ", "given_name": "A", "family_name": 7, "id": "2" });
        // `{"hd":" Shop.Test "}`
        let token = json!({ "id_token": "x.eyJoZCI6IiBTaG9wLlRlc3QgIn0.y" });
        let read_by = read("google", google.clone(), token).ok().unwrap();
        assert_eq!([&*read_by.subject, &*read_by.workspace], ["1", "shop.test"]);
        assert_eq!(
            [&*read_by.name, &*read_by.given, &*read_by.family],
            ["Ada", "A", ""]
        );
        assert_eq!(read_by.email.as_deref(), Some("A@example.test"));
        assert!(read_by.is_verified);
        for token in [
            json!({}),
            json!({ "id_token": "x" }),
            json!({ "id_token": "x.!.y" }),
            json!(null),
        ] {
            let read = read("google", google.clone(), token).ok().unwrap();
            assert_eq!(read.workspace, "other.test");
        }
        let facebook = json!({ "id": "2", "email": "", "email_verified": true, "hd": "other.test",
            "first_name": "B", "last_name": "C" });
        let read_by = read("facebook", facebook, json!({})).ok().unwrap();
        assert_eq!(
            [&*read_by.subject, &*read_by.given, &*read_by.family],
            ["2", "B", "C"]
        );
        assert!(read_by.email.is_none() && !read_by.is_verified && read_by.workspace.is_empty());
        let unproven = json!({ "sub": "1", "email": "a@example.test", "email_verified": "true" });
        assert!(
            !read("google", unproven, json!({}))
                .ok()
                .unwrap()
                .is_verified
        );
        for nobody in [
            json!({}),
            json!(null),
            json!({ "sub": 1 }),
            json!({ "sub": " " }),
        ] {
            assert!(read("google", nobody, json!({})).is_err());
        }
    }

    #[test]
    fn our_secrets_leave_this_machine_for_the_companies_alone() {
        for here in [
            "http://127.0.0.1:4000",
            "http://localhost",
            "http://[::1]:1",
        ] {
            assert!(is_here(here));
        }
        for elsewhere in [
            "",
            "127.0.0.1",
            "http://127.0.0.1.example.test",
            "https://example.test/127.0.0.1",
        ] {
            assert!(!is_here(elsewhere), "{elsewhere}");
        }
        let companies = |stand_in: Option<&str>| Companies {
            client: None,
            on: vec![],
            stand_in: stand_in.map(str::to_owned),
        };
        let token = COMPANIES[0].token;
        assert_eq!(companies(None).at(token), token);
        assert_eq!(
            companies(Some("http://127.0.0.1:4000")).at(token),
            "http://127.0.0.1:4000/oauth2.googleapis.com/token"
        );
    }
}

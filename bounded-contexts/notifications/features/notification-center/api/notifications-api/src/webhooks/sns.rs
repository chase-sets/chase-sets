//! What Amazon SNS sends: that it did, by the signature, and what it holds.
//! `verifySnsNotificationEnvelope` and what the email gateway does before it reads an event.

use super::{Stop, topic::Topic};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use chase_sets_api_mounts::coerce;
use chase_sets_projection_runner::js;
use reqwest::{Client, Url, redirect::Policy};
use ring::signature::{
    RSA_PKCS1_2048_8192_SHA1_FOR_LEGACY_USE_ONLY as SHA1, RSA_PKCS1_2048_8192_SHA256 as SHA256,
    RsaParameters, UnparsedPublicKey,
};
use serde_json::Value;
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex, PoisonError},
    time::{Duration, Instant},
};
use tokio::{
    sync::{Semaphore, SemaphorePermit},
    time::timeout,
};
use x509_cert::{Certificate, der::Decode};

/// The longest one request to SNS may take, its answer included.
const LONGEST: Duration = Duration::from_secs(5);
/// How many of them are made at once, and how long another waits for its turn.
const PLACES: usize = 4;
const WAIT: Duration = Duration::from_secs(5);
/// A certificate of SNS is about 2 KB.
const LARGEST: usize = 64 * 1024;
/// SNS signs with one certificate for months, and names another file when it changes.
const KEPT: usize = 4;
const KEPT_FOR: Duration = Duration::from_secs(24 * 60 * 60);

/// The bytes of a public key, by the address of its certificate.
struct Key {
    from: String,
    bytes: Arc<[u8]>,
    since: Instant,
}

pub struct Sns {
    client: Client,
    /// Asked in place of every address of SNS.
    stand_in: Option<Url>,
    topic: Topic,
    places: Semaphore,
    /// Only keys that a message was signed with, the newest last.
    keys: Mutex<VecDeque<Key>>,
}

impl Sns {
    /// # Panics
    /// Where no HTTPS client can be made, which does not depend on what this is given.
    pub fn new(stand_in: Option<Url>, topic: Option<String>) -> Self {
        let client = Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .timeout(LONGEST)
            .pool_max_idle_per_host(0)
            .build();
        Self {
            client: client.expect("an HTTPS client with the roots it is built with"),
            stand_in,
            topic: Topic::new(topic),
            places: Semaphore::new(PLACES),
            keys: Mutex::default(),
        }
    }

    /// The message of a notification. None when SNS asked whether it may send any, and was told so.
    pub async fn message(&self, sent: &[u8]) -> Result<Option<String>, Stop> {
        let envelope = coerce::parse(sent)
            .ok_or_else(|| Stop::refused("The request body is not JSON this host can read."))?;
        let (Some(kind), Some(message)) = (envelope["Type"].as_str(), envelope["Message"].as_str())
        else {
            return Err(Stop::refused(
                "SES email webhooks must be delivered through a signed SNS notification.",
            ));
        };
        self.topic.refuse_others(&envelope["TopicArn"])?;
        let from = certificate_address(text(&envelope, "SigningCertURL")?)?;
        let signed_with = algorithm(text(&envelope, "SignatureVersion")?)?;
        let signed = signed(&envelope, kind)?;
        let signature = STANDARD.decode(text(&envelope, "Signature")?);
        let is_signed = |key: &[u8]| {
            let key = UnparsedPublicKey::new(signed_with, key);
            let signature = signature.as_ref();
            signature.is_ok_and(|it| key.verify(signed.as_bytes(), it).is_ok())
        };
        let (key, is_new) = self.key(&from).await?;
        if !is_signed(&key) {
            return Err(Stop::refused(
                "SNS notification signature verification failed.",
            ));
        }
        if is_new {
            self.keep(from.into(), key);
        }
        self.topic
            .tell_while_none_is_set(text(&envelope, "TopicArn")?);
        if kind == "SubscriptionConfirmation" {
            let confirm = subscription_address(text(&envelope, "SubscribeURL")?)?;
            let place = self.place().await?;
            self.ask(confirm, "subscription", place).await?;
            return Ok(None);
        }
        Ok(Some(message.to_owned()))
    }

    #[cfg(test)]
    pub fn takes_only(&mut self, topic: &str) {
        self.topic = Topic::new(Some(topic.to_owned()));
    }

    /// The key of a certificate, and whether it was asked for now.
    async fn key(&self, from: &Url) -> Result<(Arc<[u8]>, bool), Stop> {
        if let Some(key) = self.known(from.as_str()) {
            return Ok((key, false));
        }
        let place = self.place().await?;
        // Another request may have got it while this one waited.
        if let Some(key) = self.known(from.as_str()) {
            return Ok((key, false));
        }
        let file = self.ask(from.clone(), "certificate", place).await?;
        Ok((public_key(&file)?, true))
    }

    fn known(&self, from: &str) -> Option<Arc<[u8]>> {
        let mut keys = self.keys.lock().unwrap_or_else(PoisonError::into_inner);
        keys.retain(|key| key.since.elapsed() < KEPT_FOR);
        let known = keys.iter().find(|key| key.from == from);
        known.map(|key| key.bytes.clone())
    }

    fn keep(&self, from: String, bytes: Arc<[u8]>) {
        let mut keys = self.keys.lock().unwrap_or_else(PoisonError::into_inner);
        keys.retain(|key| key.from != from);
        if keys.len() == KEPT {
            keys.pop_front();
        }
        let since = Instant::now();
        keys.push_back(Key { from, bytes, since });
    }

    async fn place(&self) -> Result<SemaphorePermit<'_>, Stop> {
        let place = timeout(WAIT, self.places.acquire()).await;
        place.ok().and_then(Result::ok).ok_or(Stop::Busy)
    }

    /// What SNS answers at one of its addresses.
    async fn ask(
        &self,
        address: Url,
        what: &str,
        _place: SemaphorePermit<'_>,
    ) -> Result<Vec<u8>, Stop> {
        let unreachable = |_| Stop::Failed(format!("the {what} of SNS could not be asked for"));
        let mut answer = self
            .client
            .get(self.reached(address))
            .send()
            .await
            .map_err(unreachable)?;
        let status = answer.status();
        if !status.is_success() {
            let status = status.as_u16();
            return Err(Stop::Failed(format!(
                "the {what} of SNS was answered {status}"
            )));
        }
        let mut body = Vec::new();
        while let Some(part) = answer.chunk().await.map_err(unreachable)? {
            if body.len() + part.len() > LARGEST {
                return Err(Stop::Failed(format!("the {what} of SNS is too large")));
            }
            body.extend_from_slice(&part);
        }
        Ok(body)
    }

    fn reached(&self, address: Url) -> Url {
        let Some(stand_in) = &self.stand_in else {
            return address;
        };
        let mut reached = stand_in.clone();
        reached.set_path(address.path());
        reached.set_query(address.query());
        reached
    }
}

/// An origin on this machine, in plaintext.
pub fn stand_in(given: &str) -> Option<Url> {
    let url = Url::parse(given).ok()?;
    let is_here = matches!(url.host_str()?, "localhost" | "127.0.0.1" | "[::1]");
    let is_origin = url.path() == "/"
        && url.query().is_none()
        && url.fragment().is_none()
        && url.username().is_empty()
        && url.password().is_none();
    (url.scheme() == "http" && is_here && is_origin).then_some(url)
}

/// `assertSnsString`
fn text<'a>(envelope: &'a Value, field: &str) -> Result<&'a str, Stop> {
    let text = envelope[field].as_str().filter(|text| !text.is_empty());
    text.ok_or_else(|| Stop::Refused(format!("SNS notification field '{field}' is required.")))
}

fn algorithm(version: &str) -> Result<&'static RsaParameters, Stop> {
    match version {
        "1" => Ok(&SHA1),
        "2" => Ok(&SHA256),
        _ => Err(Stop::refused("The SNS signature version is not supported.")),
    }
}

/// `buildSnsStringToSign`
fn signed(envelope: &Value, kind: &str) -> Result<String, Stop> {
    let fields: &[&str] = match (kind, envelope["Subject"].is_string()) {
        ("Notification", true) => &[
            "Message",
            "MessageId",
            "Subject",
            "Timestamp",
            "TopicArn",
            "Type",
        ],
        ("Notification", false) => &["Message", "MessageId", "Timestamp", "TopicArn", "Type"],
        _ => &[
            "Message",
            "MessageId",
            "SubscribeURL",
            "Timestamp",
            "Token",
            "TopicArn",
            "Type",
        ],
    };
    let mut signed = String::new();
    for field in fields {
        for part in [field, "\n", text(envelope, field)?, "\n"] {
            signed.push_str(part);
        }
    }
    Ok(signed)
}

/// What follows the host and its `/` in an address of SNS itself, which is written in this one way.
fn at_sns(given: &str) -> Option<&str> {
    let (host, rest) = given.strip_prefix("https://sns.")?.split_once('/')?;
    let host = host.strip_suffix(".cn").unwrap_or(host);
    let region: Vec<_> = host.strip_suffix(".amazonaws.com")?.split('-').collect();
    let [first, middle @ .., last] = &region[..] else {
        return None;
    };
    let is_word = |part: &&str| !part.is_empty() && part.bytes().all(|it| it.is_ascii_lowercase());
    let is_region = first.len() == 2
        && is_word(first)
        && !middle.is_empty()
        && middle.iter().all(is_word)
        && matches!(last.len(), 1 | 2)
        && last.bytes().all(|byte| byte.is_ascii_digit());
    is_region.then_some(rest)
}

/// The file SNS keeps a certificate in, and nothing else it may answer.
fn certificate_address(given: &str) -> Result<Url, Stop> {
    let is_file = |rest: &str| {
        let name = rest.strip_prefix("SimpleNotificationService-");
        let number = name.and_then(|name| name.strip_suffix(".pem"));
        let is_hex = |byte: u8| matches!(byte, b'0'..=b'9' | b'a'..=b'f');
        number.is_some_and(|it| !it.is_empty() && it.bytes().all(is_hex))
    };
    let url = at_sns(given).filter(|rest| is_file(rest));
    url.and_then(|_| Url::parse(given).ok())
        .ok_or_else(|| Stop::refused("SNS notification signing certificate URL is not trusted."))
}

fn subscription_address(given: &str) -> Result<Url, Stop> {
    let is_query = |rest: &&str| {
        let query = rest.strip_prefix('?').unwrap_or_default();
        !query.is_empty() && !query.contains(|it| matches!(it, '#' | '\\') || js::is_whitespace(it))
    };
    let confirms = |url: &Url| {
        let mut actions = url.query_pairs().filter(|(name, _)| name == "Action");
        actions
            .next()
            .is_some_and(|(_, it)| it == "ConfirmSubscription")
            && actions.next().is_none()
    };
    let url = at_sns(given).filter(is_query);
    url.and_then(|_| Url::parse(given).ok())
        .filter(confirms)
        .ok_or_else(|| Stop::refused("SNS subscription confirmation URL is not trusted."))
}

/// The key of the one certificate a file holds, with nothing beside it. Whose it is, its address says.
fn public_key(pem: &[u8]) -> Result<Arc<[u8]>, Stop> {
    let read = || {
        let pem = std::str::from_utf8(pem).ok()?.trim_ascii();
        let written = pem.strip_prefix("-----BEGIN CERTIFICATE-----")?;
        let written = written.strip_suffix("-----END CERTIFICATE-----")?;
        let written: String = written.split_ascii_whitespace().collect();
        let certificate = Certificate::from_der(&STANDARD.decode(written).ok()?).ok()?;
        let key = certificate.tbs_certificate.subject_public_key_info;
        Some(key.subject_public_key.as_bytes()?.into())
    };
    read().ok_or_else(|| Stop::Failed("the certificate of SNS cannot be read".to_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// A file SNS keeps for everyone, as it was in December 2026, and its key as another library reads it.
    #[test]
    fn a_certificate_is_read_as_sns_writes_it() {
        let Ok(key) = public_key(include_bytes!("tests/sns.pem")) else {
            panic!("the file of SNS was not read");
        };
        assert_eq!(key.len(), 270);
        let digest = ring::digest::digest(&ring::digest::SHA256, &key);
        let digest: String = digest
            .as_ref()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        assert_eq!(
            digest,
            "8c5ed1f9ff55ca4677c13dbf42d28ea78056c0e19d9032bf64e34f159ff4cd7d"
        );
    }

    #[test]
    fn only_an_address_of_sns_is_asked() {
        let file = "SimpleNotificationService-0af9.pem";
        for (before, after, is_trusted) in [
            ("https://sns.us-east-1.amazonaws.com/", "", true),
            ("https://sns.cn-north-1.amazonaws.com.cn/", "", true),
            ("https://sns.us-gov-west-1.amazonaws.com/", "", true),
            ("https://sns.ap-southeast-12.amazonaws.com/", "", true),
            ("https://SNS.us-east-1.amazonaws.com/", "", false),
            ("HTTPS://sns.us-east-1.amazonaws.com/", "", false),
            ("https://sns.us-east-123.amazonaws.com/", "", false),
            ("https://sns.us-east.amazonaws.com/", "", false),
            ("https://sns.us--1.amazonaws.com/", "", false),
            ("https://sns.us-1.amazonaws.com/", "", false),
            ("https://sns.usa-east-1.amazonaws.com/", "", false),
            (" https://sns.us-east-1.amazonaws.com/", "", false),
            ("https://sns.us-east-1.amazonaws.com/", "\n", false),
            ("https://sns.us-east-1.amazonaws.com:443/", "", false),
            ("http://sns.us-east-1.amazonaws.com/", "", false),
            ("https://sns.us-east-1.amazonaws.com/", ".txt", false),
            ("https://sns.us-east-1.amazonaws.com/", "?", false),
            ("https://sns.us-east-1.amazonaws.com/", "?a=b", false),
            ("https://sns.us-east-1.amazonaws.com/", "#", false),
            ("https://sns.us-east-1.amazonaws.com/?a=", "", false),
            ("https://sns.us-east-1.amazonaws.com/a/", "", false),
            ("https://sns.us-east-1.amazonaws.com//", "", false),
            ("https://sns.us-east-1.amazonaws.com.example/", "", false),
            ("https://sns.us-east-1.amazonaws.com.cn.example/", "", false),
            ("https://sns.a.b.amazonaws.com/", "", false),
            ("https://sns..amazonaws.com/", "", false),
            ("https://sns.amazonaws.com/", "", false),
            ("https://xsns.us-east-1.amazonaws.com/", "", false),
            ("https://sns.us_east.amazonaws.com/", "", false),
            ("https://sns.us-east-1.amazonaws.com:8443/", "", false),
            ("https://a@sns.us-east-1.amazonaws.com/", "", false),
            (
                "https://sns.us-east-1.amazonaws.com@example.test/",
                "",
                false,
            ),
            ("", "", false),
        ] {
            let address = format!("{before}{file}{after}");
            assert_eq!(
                certificate_address(&address).is_ok(),
                is_trusted,
                "{address}"
            );
        }
        for name in [
            "a.pem",
            "SimpleNotificationService-.pem",
            "SimpleNotificationService-0g.pem",
            "SimpleNotificationService-0A.pem",
            "SimpleNotificationService-0a%2e.pem",
            "SimpleNotificationService-0a.PEM",
            "simplenotificationservice-0a.pem",
        ] {
            let address = format!("https://sns.us-east-1.amazonaws.com/{name}");
            assert!(certificate_address(&address).is_err(), "{name}");
        }
    }

    #[test]
    fn a_file_holds_one_certificate_and_nothing_else() {
        let one = include_str!("tests/certificate.pem");
        assert!(public_key(one.as_bytes()).is_ok());
        assert!(public_key(format!("\n{one}\r\n").as_bytes()).is_ok());
        for other in [
            format!("a\n{one}"),
            format!("{one}a"),
            format!("{one}{one}"),
            format!("<a>{one}</a>"),
            one.replace("CERTIFICATE", "PUBLIC KEY"),
        ] {
            assert!(public_key(other.as_bytes()).is_err());
        }
    }

    #[test]
    fn only_a_confirmation_is_confirmed() {
        let at = "https://sns.us-east-1.amazonaws.com/";
        for (query, is_trusted) in [
            ("?Action=ConfirmSubscription&Token=a", true),
            ("?Token=a&Action=Confirm%53ubscription", true),
            ("?Action=DeleteTopic&Action=ConfirmSubscription", false),
            ("?Action=ConfirmSubscription&Action=DeleteTopic", false),
            ("?Action=ConfirmSubscription&Token=a#", false),
            ("?Action=ConfirmSubscription&Token=a b", false),
            ("?Action=ConfirmSubscription&Token=\\", false),
            ("a?Action=ConfirmSubscription", false),
            ("?", false),
            ("?action=ConfirmSubscription", false),
            ("", false),
        ] {
            let told = subscription_address(&format!("{at}{query}"));
            assert_eq!(told.is_ok(), is_trusted, "{query}");
        }
    }

    #[test]
    fn a_stand_in_is_on_this_machine() {
        for (address, is_here) in [
            ("http://127.0.0.1:9", true),
            ("http://localhost:9/", true),
            ("http://[::1]:9", true),
            ("https://127.0.0.1:9", false),
            ("http://127.0.0.1.example.test", false),
            ("http://127.0.0.1:9/a", false),
            ("http://a@127.0.0.1:9", false),
            ("127.0.0.1:9", false),
        ] {
            assert_eq!(stand_in(address).is_some(), is_here, "{address}");
        }
        let sns = Sns::new(stand_in("http://127.0.0.1:9"), None);
        let asked = Url::parse("https://sns.a.amazonaws.com/b.pem?c=d").unwrap();
        assert_eq!(sns.reached(asked).as_str(), "http://127.0.0.1:9/b.pem?c=d");
    }

    #[test]
    fn what_is_signed_depends_on_the_type() {
        let mut envelope = json!({
            "Type": "Notification", "Message": "m\n", "MessageId": "1", "Timestamp": "t",
            "TopicArn": "arn", "Token": "k", "SubscribeURL": "u",
        });
        let told = |envelope: &Value| signed(envelope, envelope["Type"].as_str().unwrap());
        let plain = "Message\nm\n\nMessageId\n1\nTimestamp\nt\nTopicArn\narn\nType\nNotification\n";
        assert_eq!(told(&envelope).unwrap(), plain);
        envelope["Subject"] = Value::Null;
        assert_eq!(told(&envelope).unwrap(), plain);
        envelope["Subject"] = "s".into();
        assert!(
            told(&envelope)
                .unwrap()
                .contains("\nSubject\ns\nTimestamp\n")
        );
        envelope["Subject"] = "".into();
        assert!(told(&envelope).is_err());
        envelope["Type"] = "SubscriptionConfirmation".into();
        assert_eq!(
            told(&envelope).unwrap(),
            "Message\nm\n\nMessageId\n1\nSubscribeURL\nu\nTimestamp\nt\nToken\nk\nTopicArn\narn\nType\nSubscriptionConfirmation\n"
        );
    }

    #[test]
    fn the_newest_keys_are_kept() {
        let sns = Sns::new(None, None);
        for number in 0..=KEPT {
            sns.keep(number.to_string(), Arc::from([0]));
        }
        assert!(sns.known("0").is_none());
        sns.keep("1".into(), Arc::from([1]));
        assert_eq!(sns.known("1").as_deref(), Some(&[1][..]));
        assert!(sns.known("2").is_some());
    }
}

//! Which Amazon SNS topic our email events come from: `createTopicCheck`.

use super::Stop;
use serde_json::Value;
use std::{
    collections::BTreeSet,
    sync::{Mutex, MutexGuard, PoisonError},
    time::{Duration, Instant},
};

/// How often the log tells that another topic was refused.
const BETWEEN: Duration = Duration::from_secs(60 * 60);
/// How many topics the log is told of while none is set.
const TOLD: usize = 20;

pub struct Topic {
    /// None takes every topic, and tells which there are.
    wanted: Option<String>,
    told: Mutex<Told>,
}

#[derive(Default)]
struct Told {
    refused: Option<Instant>,
    topics: BTreeSet<String>,
}

impl Topic {
    pub fn new(wanted: Option<String>) -> Self {
        let told = Mutex::default();
        Self { wanted, told }
    }

    fn told(&self) -> MutexGuard<'_, Told> {
        self.told.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Before anything is asked for because of a request.
    pub fn refuse_others(&self, named: &Value) -> Result<(), Stop> {
        let Some(wanted) = self.wanted.as_deref() else {
            return Ok(());
        };
        if named.as_str() == Some(wanted) {
            return Ok(());
        }
        if self.is_to_be_told() {
            let topic = named.as_str().filter(|topic| is_one(topic));
            tracing::warn!(
                topicArn = topic,
                "An email notice from another topic than SES_EVENT_TOPIC_ARN was refused."
            );
        }
        Err(Stop::refused("The email notice is from another topic."))
    }

    fn is_to_be_told(&self) -> bool {
        let last = &mut self.told().refused;
        let is_due = last.is_none_or(|last| last.elapsed() >= BETWEEN);
        if is_due {
            *last = Some(Instant::now());
        }
        is_due
    }

    /// Once a request is known to be from SNS.
    pub fn tell_while_none_is_set(&self, named: &str) {
        if self.is_new(named) {
            tracing::warn!(
                topicArn = named,
                "SES_EVENT_TOPIC_ARN is not set. Email events arrive from this topic."
            );
        }
    }

    fn is_new(&self, named: &str) -> bool {
        if self.wanted.is_some() || !is_one(named) {
            return false;
        }
        let topics = &mut self.told().topics;
        topics.len() < TOLD && topics.insert(named.to_owned())
    }
}

/// `isSnsTopicArn`
pub fn is_one(named: &str) -> bool {
    let parts: Vec<_> = named.split(':').collect();
    let ["arn", partition, "sns", region, account, name] = parts[..] else {
        return false;
    };
    let partition = partition.strip_prefix("aws");
    let name = name.strip_suffix(".fifo").unwrap_or(name);
    let is_lower = |byte: u8| byte.is_ascii_lowercase() || byte == b'-';
    partition.is_some_and(|rest| rest.bytes().all(is_lower))
        && !region.is_empty()
        && (region.bytes()).all(|byte| is_lower(byte) || byte.is_ascii_digit())
        && account.len() == 12
        && account.bytes().all(|byte| byte.is_ascii_digit())
        && (1..=256).contains(&name.len())
        && (name.bytes()).all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const OURS: &str = "arn:aws:sns:us-east-1:000000000000:mail";

    #[test]
    fn a_topic_has_a_full_arn() {
        for named in [
            OURS,
            "arn:aws-us-gov:sns:us-gov-west-1:012345678901:A_b-1",
            "arn:aws-cn:sns:cn-north-1:012345678901:mail.fifo",
            &format!("arn:aws:sns:a:012345678901:{}", "a".repeat(256)),
        ] {
            assert!(is_one(named), "{named}");
        }
        for named in [
            "",
            "mail",
            " arn:aws:sns:us-east-1:000000000000:mail",
            "arn:aws:sns:us-east-1:000000000000:mail\n",
            "arn:aws:sns:us-east-1:000000000000:mail:0a",
            "arn:aws:sns:us-east-1:000000000000:.fifo",
            "arn:aws:sns:us-east-1:000000000000:ma.il",
            "arn:aws:sns:us-east-1:00000000000:mail",
            "arn:aws:sns:US-EAST-1:000000000000:mail",
            "arn:aws:sns::000000000000:mail",
            "arn:aws1:sns:us-east-1:000000000000:mail",
            "arn:other:sns:us-east-1:000000000000:mail",
            "arn:aws:sqs:us-east-1:000000000000:mail",
            &format!("arn:aws:sns:a:012345678901:{}", "a".repeat(257)),
        ] {
            assert!(!is_one(named), "{named}");
        }
    }

    #[test]
    fn only_the_topic_that_is_set_is_taken() {
        let ours = Topic::new(Some(OURS.to_owned()));
        assert_eq!(ours.refuse_others(&json!(OURS)), Ok(()));
        for named in [
            json!(format!("{OURS}s")),
            json!(""),
            json!(null),
            json!([OURS]),
        ] {
            assert!(
                matches!(ours.refuse_others(&named), Err(Stop::Refused(_))),
                "{named}"
            );
        }
        assert!(!ours.is_new(OURS));
        let any = Topic::new(None);
        for named in [json!("other"), json!(null)] {
            assert_eq!(any.refuse_others(&named), Ok(()));
        }
    }

    #[test]
    fn the_log_is_not_told_of_every_request() {
        let topic = Topic::new(Some(OURS.to_owned()));
        assert!(topic.is_to_be_told());
        assert!(!topic.is_to_be_told());
        let topic = Topic::new(None);
        assert!(!topic.is_new("other"));
        for number in 0..=TOLD {
            let named = format!("{OURS}{number}");
            assert_eq!(topic.is_new(&named), number < TOLD, "{named}");
            assert!(!topic.is_new(&named), "{named}");
        }
    }
}

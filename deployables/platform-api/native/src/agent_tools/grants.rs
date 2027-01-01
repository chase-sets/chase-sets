//! How often an agent changes something under one grant: `createAgentGrantRateLimiter`. Each server counts
//! the calls it answers, and a tool is answered by one of them.

use super::admission::Asker;
use chase_sets_api_mounts::{Limit, Limiter, coerce};

/// The TypeScript API's own three, and those every limit has.
pub const SETTINGS: [&str; 7] = [
    "AGENT_GRANT_WRITE_RATE_LIMIT_MAX",
    "AGENT_GRANT_WRITE_RATE_LIMIT_WINDOW_MS",
    "AGENT_GRANT_WRITE_RATE_LIMIT_DISABLED",
    "CHASE_SETS_RATE_LIMITS_DISABLED",
    "CHASE_SETS_RATE_LIMIT_AGENT_GRANT_WRITE_MAX",
    "CHASE_SETS_RATE_LIMIT_AGENT_GRANT_WRITE_WINDOW_MS",
    "CHASE_SETS_RATE_LIMIT_AGENT_GRANT_WRITE_DISABLED",
];
const SURFACE: &str = "agent-grant.write";
const KEY: &str = "AGENT_GRANT_WRITE";

/// `DEFAULT_AGENT_GRANT_RATE_LIMIT_RULE`
const USUAL: Limit = Limit {
    max: 60,
    window_ms: 60_000,
    disabled: false,
};
pub const TOO_OFTEN: &str =
    "This agent grant is sending writes too quickly. Retry after the rate-limit window.";

/// The rule as the host's settings have it. One it cannot use is refused by its name, and why.
pub fn rule<'a>(
    setting: impl Fn(&str) -> Option<&'a str>,
) -> Result<Limit, (&'static str, &'static str)> {
    let [most, window, off, ..] = SETTINGS;
    let number = |name| match setting(name) {
        None => Ok(None),
        Some(told) => {
            let number = coerce::number_of(told);
            let is_one = number.is_finite() && number > 0.0;
            is_one
                .then_some(Some(number))
                .ok_or((name, "must be a positive number"))
        }
    };
    let is_off = match setting(off).map(str::to_lowercase).as_deref() {
        None | Some("0" | "false" | "no" | "off") => false,
        Some("1" | "true" | "yes" | "on") => true,
        Some(_) => return Err((off, "must be true or false")),
    };
    let own = Limit {
        // A count is past a fraction when it is past what is whole of it.
        max: number(most)?.map_or(USUAL.max, |most| most as u32),
        window_ms: number(window)?.map_or(USUAL.window_ms, |window| window as i64),
        disabled: is_off,
    };
    Ok(own.configured(KEY, setting))
}

pub struct Grants(Limiter);

impl Grants {
    pub fn new(rule: Limit) -> Self {
        Self(Limiter::new(SURFACE, rule))
    }

    /// Counts a change. Somebody who comes without a grant is not counted.
    pub fn refuse(&self, asker: Option<Asker<'_>>, tool: &str) -> bool {
        let grant = asker.and_then(|asker| asker.acting.grant_id.as_deref());
        grant.is_some_and(|grant| {
            let key = format!("grant:{grant}:operation:{tool}");
            self.0.limited_as_made(&key).is_some()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_api_mounts::{Acting, Caller};

    #[test]
    fn the_settings_are_read_as_the_typescript_reads_them() {
        let of = |told: &[(&str, &'static str)]| {
            rule(|name| {
                told.iter()
                    .find(|(it, _)| *it == name)
                    .map(|(_, value)| *value)
            })
        };
        assert_eq!(of(&[]), Ok(USUAL));
        let own = [
            (SETTINGS[0], "2.5"),
            (SETTINGS[1], "1e3"),
            (SETTINGS[2], "Yes"),
        ];
        let expected = Limit {
            max: 2,
            window_ms: 1_000,
            disabled: true,
        };
        assert_eq!(of(&own), Ok(expected));
        // Those every limit has come last.
        let all = [
            (SETTINGS[0], "2"),
            (SETTINGS[4], "7"),
            (SETTINGS[3], "true"),
        ];
        let expected = Limit {
            max: 7,
            disabled: true,
            ..USUAL
        };
        assert_eq!(of(&all), Ok(expected));
        for (at, wrong) in [(0, "0"), (0, "many"), (1, "-1"), (2, "maybe")] {
            assert_eq!(of(&[(SETTINGS[at], wrong)]).unwrap_err().0, SETTINGS[at]);
        }
    }

    #[test]
    fn each_grant_has_its_own_count_for_each_tool() {
        let caller = Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            permissions: vec![],
        };
        let acting = |grant: Option<&str>| Acting {
            membership_id: "mem_1".into(),
            role_key: "account-owner".into(),
            session_id: None,
            withheld: vec![],
            grant_id: grant.map(str::to_owned),
            signed_in_at: None,
            scopes: None,
        };
        let grants = Grants::new(Limit { max: 1, ..USUAL });
        let refuses = |grant: Option<&str>, tool: &str| {
            let acting = &acting(grant);
            let caller = &caller;
            grants.refuse(Some(Asker { caller, acting }), tool)
        };
        assert!(!refuses(Some("grt_1"), "lists.add"));
        assert!(refuses(Some("grt_1"), "lists.add"));
        assert!(!refuses(Some("grt_1"), "lists.remove"));
        assert!(!refuses(Some("grt_2"), "lists.add"));
        for _ in 0..3 {
            assert!(!refuses(None, "lists.add"));
            assert!(!grants.refuse(None, "lists.add"));
        }
    }
}

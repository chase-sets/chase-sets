//! What wallet adjustments go by: `wallet-adjustment-controls-policy.ts`, which says when a second approval and a
//! recent sign-in are needed, and `wallet-adjustment-limits-policy.ts`, which says how much may be moved and
//! whether anything may.

use crate::{NAME, Stop, cents, conflict};
use chase_sets_api_mounts::{Answer, Failed, coerce, money};
use chase_sets_event_store::Pool;
use chase_sets_policy_documents::{
    Definition,
    reads::{self, Wrong},
};
use serde_json::{Value, json};

pub const PAST_ALL_MONEY: &str = "Money cents must be between -999999999999 and 999999999999.";

#[derive(Clone, Copy, Debug)]
pub enum Rules {
    Controls,
    Limits,
}

impl reads::Policy for Rules {
    fn definition(self) -> Definition {
        let (key, schema) = match self {
            Self::Controls => (
                "settlement.wallet-adjustment-controls",
                "{ highValueCreditThresholdAmount: decimal string >= 0, highValueDebitThresholdAmount: decimal string >= 0, recentAuthMaxAgeMinutes: integer > 0 }",
            ),
            Self::Limits => (
                "settlement.wallet-adjustment-limits",
                "{ haltNewActions: boolean, perAdjustmentMaxAmount: decimal string >= 0, perAccountWindowMaxAmount: decimal string >= 0, perAccountWindowMaxCount: integer 1-100000, perOperatorWindowMaxAmount: decimal string >= 0, perOperatorWindowMaxCount: integer 1-100000, windowHours: integer 1-720 }",
            ),
        };
        Definition {
            context: NAME,
            key,
            schema,
            source: NAME,
        }
    }

    fn launch(self) -> Value {
        match self {
            Self::Controls => json!({
                "highValueCreditThresholdAmount": "500.00",
                "highValueDebitThresholdAmount": "500.00",
                "recentAuthMaxAgeMinutes": 15,
            }),
            Self::Limits => json!({
                "haltNewActions": false,
                "perAdjustmentMaxAmount": "1000000.00",
                "perAccountWindowMaxAmount": "2000.00",
                "perAccountWindowMaxCount": 5,
                "perOperatorWindowMaxAmount": "10000.00",
                "perOperatorWindowMaxCount": 20,
                "windowHours": 24,
            }),
        }
    }

    fn decode(self, stored: Value) -> Result<Value, Wrong> {
        let Some(stored) = stored.as_object() else {
            let which = match self {
                Self::Controls => "controls",
                Self::Limits => "limits",
            };
            return Err(Wrong::Refused(format!(
                "Wallet Adjustment {which} policy value must be an object."
            )));
        };
        let text = |name| coerce::text(stored.get(name)).ok_or(Wrong::Unread);
        let number = |name| {
            let given = stored.get(name).map_or(Some(f64::NAN), coerce::number);
            given.ok_or(Wrong::Unread)
        };
        match self {
            Self::Controls => {
                let credit = text("highValueCreditThresholdAmount")?;
                let debit = text("highValueDebitThresholdAmount")?;
                let minutes = number("recentAuthMaxAgeMinutes")?;
                if minutes.fract() != 0.0 || minutes <= 0.0 {
                    return Err(Wrong::Refused(
                        "Recent-authentication window must be a whole number of minutes greater than zero."
                            .into(),
                    ));
                }
                let amount = |text: &str, field| {
                    let cents = cents(text, field, true).map_err(Wrong::Refused)?;
                    Ok(money::amount(cents))
                };
                Ok(json!({
                    "highValueCreditThresholdAmount": amount(&credit, "High-value credit threshold amount")?,
                    "highValueDebitThresholdAmount": amount(&debit, "High-value debit threshold amount")?,
                    "recentAuthMaxAgeMinutes": minutes,
                }))
            }
            Self::Limits => {
                let halts = match stored.get("haltNewActions") {
                    None | Some(Value::Null) => Some(false),
                    Some(halts) => halts.as_bool(),
                };
                let each = text("perAdjustmentMaxAmount")?;
                let of_account = text("perAccountWindowMaxAmount")?;
                let times_of_account = number("perAccountWindowMaxCount")?;
                let of_operator = text("perOperatorWindowMaxAmount")?;
                let times_of_operator = number("perOperatorWindowMaxCount")?;
                let hours = number("windowHours")?;
                let Some(halts) = halts else {
                    return Err(Wrong::Refused(
                        "Wallet Adjustment limits 'haltNewActions' must be a boolean.".into(),
                    ));
                };
                let whole = |number: f64, name, most: f64| {
                    if number.fract() == 0.0 && (1.0..=most).contains(&number) {
                        return Ok(number);
                    }
                    Err(Wrong::Refused(format!(
                        "Wallet Adjustment limits '{name}' must be a whole number between 1 and {most}."
                    )))
                };
                let hours = whole(hours, "windowHours", 720.0)?;
                let times_of_account =
                    whole(times_of_account, "perAccountWindowMaxCount", 100_000.0)?;
                let times_of_operator =
                    whole(times_of_operator, "perOperatorWindowMaxCount", 100_000.0)?;
                let amount = |text: &str, which| {
                    let field = format!("Wallet Adjustment {which} maximum amount");
                    let cents = cents(text, &field, false).map_err(Wrong::Refused)?;
                    Ok(money::amount(cents))
                };
                Ok(json!({
                    "haltNewActions": halts,
                    "perAdjustmentMaxAmount": amount(&each, "per-adjustment")?,
                    "perAccountWindowMaxAmount": amount(&of_account, "per-account window")?,
                    "perAccountWindowMaxCount": times_of_account,
                    "perOperatorWindowMaxAmount": amount(&of_operator, "per-operator window")?,
                    "perOperatorWindowMaxCount": times_of_operator,
                    "windowHours": hours,
                }))
            }
        }
    }
}

fn unread() -> Failed {
    Failed("a policy of wallet adjustments could not be read".into())
}

fn stored_cents(value: &Value, name: &str) -> Result<i64, Failed> {
    let text = value[name].as_str().ok_or_else(unread)?;
    money::cents(text).ok_or_else(unread)
}

fn stored_number(value: &Value, name: &str) -> Result<f64, Failed> {
    value[name].as_f64().ok_or_else(unread)
}

/// `WalletAdjustmentControls`
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Controls {
    /// From how many cents on a credit needs a second approval, and a debit.
    pub credit: i64,
    pub debit: i64,
    /// How long ago an operator may have signed in.
    pub minutes: f64,
}

impl Controls {
    pub fn of(value: &Value) -> Result<Self, Failed> {
        Ok(Self {
            credit: stored_cents(value, "highValueCreditThresholdAmount")?,
            debit: stored_cents(value, "highValueDebitThresholdAmount")?,
            minutes: stored_number(value, "recentAuthMaxAgeMinutes")?,
        })
    }

    /// The ones in force, or what is said of a document that holds none.
    pub async fn in_force(db: &Pool) -> Result<Result<Self, Answer>, Failed> {
        Ok(match reads::in_force(db, Rules::Controls).await? {
            Ok(value) => Ok(Self::of(&value)?),
            Err(refused) => Err(refused),
        })
    }

    pub fn is_high(&self, is_credit: bool, cents: i64) -> bool {
        cents >= if is_credit { self.credit } else { self.debit }
    }

    /// The minutes as JSON has them, which are whole.
    pub fn minutes(&self) -> Value {
        if self.minutes < 9e15 {
            (self.minutes as i64).into()
        } else {
            self.minutes.into()
        }
    }

    /// `WalletAdjustmentControls`, as an approval keeps them.
    pub fn told(&self) -> Value {
        json!({
            "highValueCreditThresholdAmount": money::amount(self.credit),
            "highValueDebitThresholdAmount": money::amount(self.debit),
            "recentAuthMaxAgeMinutes": self.minutes(),
        })
    }
}

/// `WalletAdjustmentActivityWindow`: the cents that were moved or still may be, and how often somebody asked to.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Activity {
    pub cents: i64,
    pub times: i64,
}

/// `WalletAdjustmentLimitsPolicyValue`
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Limits {
    pub is_halted: bool,
    /// The most cents of one adjustment.
    each: i64,
    account: Activity,
    operator: Activity,
    pub hours: i64,
}

impl Limits {
    fn of(value: &Value) -> Result<Self, Failed> {
        let most = |cents, times| -> Result<Activity, Failed> {
            Ok(Activity {
                cents: stored_cents(value, cents)?,
                times: stored_number(value, times)? as i64,
            })
        };
        Ok(Self {
            is_halted: value["haltNewActions"].as_bool().ok_or_else(unread)?,
            each: stored_cents(value, "perAdjustmentMaxAmount")?,
            account: most("perAccountWindowMaxAmount", "perAccountWindowMaxCount")?,
            operator: most("perOperatorWindowMaxAmount", "perOperatorWindowMaxCount")?,
            hours: stored_number(value, "windowHours")? as i64,
        })
    }

    pub async fn in_force(db: &Pool) -> Result<Result<Self, Answer>, Failed> {
        Ok(match reads::in_force(db, Rules::Limits).await? {
            Ok(value) => Ok(Self::of(&value)?),
            Err(refused) => Err(refused),
        })
    }

    /// `evaluateWalletAdjustmentLimits`: every limit that one more adjustment would break.
    pub fn broken(
        &self,
        cents: i64,
        account: Activity,
        operator: Activity,
    ) -> Result<Vec<(&'static str, String)>, Stop> {
        let mut broken = Vec::new();
        if cents > self.each {
            broken.push((
                "per-adjustment-max-amount",
                format!(
                    "Amount exceeds the per-adjustment maximum of {}.",
                    money::amount(self.each)
                ),
            ));
        }
        let hours = self.hours;
        for (who, most, done, amount, count) in [
            (
                "Target account",
                self.account,
                account,
                "per-account-window-max-amount",
                "per-account-window-max-count",
            ),
            (
                "Requesting operator",
                self.operator,
                operator,
                "per-operator-window-max-amount",
                "per-operator-window-max-count",
            ),
        ] {
            let moved =
                money::within(done.cents + cents).ok_or_else(|| conflict(PAST_ALL_MONEY))?;
            if moved > most.cents {
                let most = money::amount(most.cents);
                let told = format!("{who} would exceed the {hours}-hour window maximum of {most}.");
                broken.push((amount, told));
            }
            if done.times + 1 > most.times {
                let most = most.times;
                let told = format!(
                    "{who} would exceed the {hours}-hour window request count maximum of {most}."
                );
                broken.push((count, told));
            }
        }
        Ok(broken)
    }
}

/// What a route answers that found no such policy while it was deciding: every error is a conflict there.
pub fn while_deciding(refused: Answer) -> Stop {
    let message = refused.body["error"]["message"]
        .as_str()
        .unwrap_or_default();
    conflict(message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_policy_documents::reads::Policy as _;
    use chase_sets_projection_runner::js;

    fn with(rules: Rules, change: Value) -> Result<Value, Wrong> {
        let mut value = rules.launch();
        for (name, given) in change.as_object().unwrap() {
            value[name] = given.clone();
        }
        rules.decode(value)
    }

    #[test]
    fn what_holds_at_launch_is_such_a_policy() {
        for rules in [Rules::Controls, Rules::Limits] {
            let told = rules.decode(rules.launch()).unwrap();
            assert_eq!(js::stringify(&told), js::stringify(&rules.launch()));
        }
        let controls = Controls::of(&Rules::Controls.launch()).unwrap();
        assert_eq!(
            controls,
            Controls {
                credit: 50_000,
                debit: 50_000,
                minutes: 15.0
            }
        );
        let limits = Limits::of(&Rules::Limits.launch()).unwrap();
        assert_eq!((limits.is_halted, limits.hours), (false, 24));
    }

    #[test]
    fn a_document_is_read_as_in_javascript() {
        let odd = json!({
            "highValueCreditThresholdAmount": 5,
            "highValueDebitThresholdAmount": [" 7.5"],
            "recentAuthMaxAgeMinutes": "0x10",
        });
        let told = with(Rules::Controls, odd).unwrap();
        assert_eq!(
            js::stringify(&told),
            r#"{"highValueCreditThresholdAmount":"5.00","highValueDebitThresholdAmount":"7.50","recentAuthMaxAgeMinutes":16}"#
        );
        let told = with(Rules::Limits, json!({ "haltNewActions": null })).unwrap();
        assert_eq!(told["haltNewActions"], false);

        let number = |name| {
            let most = if name == "windowHours" { 720 } else { 100_000 };
            format!(
                "Wallet Adjustment limits '{name}' must be a whole number between 1 and {most}."
            )
        };
        let minutes =
            "Recent-authentication window must be a whole number of minutes greater than zero.";
        for (rules, change, message) in [
            (
                Rules::Controls,
                json!({ "recentAuthMaxAgeMinutes": 0 }),
                minutes,
            ),
            (
                Rules::Controls,
                json!({ "recentAuthMaxAgeMinutes": 1.5 }),
                minutes,
            ),
            (
                Rules::Controls,
                json!({ "recentAuthMaxAgeMinutes": "x" }),
                minutes,
            ),
            (
                Rules::Controls,
                json!({ "highValueCreditThresholdAmount": null, "highValueDebitThresholdAmount": "-1" }),
                "High-value credit threshold amount must be a valid decimal.",
            ),
            (
                Rules::Controls,
                json!({ "highValueDebitThresholdAmount": "-1" }),
                "High-value debit threshold amount must be a valid decimal.",
            ),
            (
                Rules::Limits,
                json!({ "haltNewActions": "true", "windowHours": 0 }),
                "Wallet Adjustment limits 'haltNewActions' must be a boolean.",
            ),
            (
                Rules::Limits,
                json!({ "windowHours": 721, "perAccountWindowMaxCount": 0 }),
                &*number("windowHours"),
            ),
            (
                Rules::Limits,
                json!({ "perOperatorWindowMaxCount": 100_001, "perAccountWindowMaxCount": 0.5 }),
                &*number("perAccountWindowMaxCount"),
            ),
            (
                Rules::Limits,
                json!({ "perOperatorWindowMaxCount": 100_001, "perAdjustmentMaxAmount": "0" }),
                &*number("perOperatorWindowMaxCount"),
            ),
            (
                Rules::Limits,
                json!({ "perAdjustmentMaxAmount": "0", "perAccountWindowMaxAmount": "x" }),
                "Wallet Adjustment per-adjustment maximum amount must be greater than zero.",
            ),
            (
                Rules::Limits,
                json!({ "perAccountWindowMaxAmount": "x" }),
                "Wallet Adjustment per-account window maximum amount must be a valid decimal.",
            ),
            (
                Rules::Limits,
                json!({ "perOperatorWindowMaxAmount": 0 }),
                "Wallet Adjustment per-operator window maximum amount must be greater than zero.",
            ),
        ] {
            let told = with(rules, change.clone());
            assert_eq!(told, Err(Wrong::Refused(message.into())), "{change}");
        }
        for (rules, which) in [(Rules::Controls, "controls"), (Rules::Limits, "limits")] {
            let told = Err(Wrong::Refused(format!(
                "Wallet Adjustment {which} policy value must be an object."
            )));
            for odd in [json!(null), json!([]), json!("x")] {
                assert_eq!(rules.decode(odd), told);
            }
        }
        // It is of no use before anything else is said of it.
        let odd = json!({ "toString": 1 });
        for (rules, change) in [
            (
                Rules::Controls,
                json!({ "recentAuthMaxAgeMinutes": 0, "highValueDebitThresholdAmount": odd }),
            ),
            (
                Rules::Limits,
                json!({ "haltNewActions": 1, "windowHours": odd }),
            ),
        ] {
            assert_eq!(with(rules, change), Err(Wrong::Unread));
        }
    }

    #[test]
    fn every_limit_that_is_broken_is_told() {
        let limits = Limits::of(&Rules::Limits.launch()).unwrap();
        let none = Activity { cents: 0, times: 0 };
        let broken = |cents, account, operator| limits.broken(cents, account, operator).unwrap();
        assert_eq!(broken(200_000, none, none), []);
        let times = |times| Activity { cents: 0, times };
        assert_eq!(broken(1, times(4), times(19)), []);
        let moved = |cents| Activity { cents, times: 0 };
        assert_eq!(broken(1, moved(199_999), moved(999_999)), []);

        let full = Activity {
            cents: 1_000_000,
            times: 20,
        };
        let told = broken(100_000_001, full, full);
        assert_eq!(
            told,
            [
                (
                    "per-adjustment-max-amount",
                    "Amount exceeds the per-adjustment maximum of 1000000.00."
                ),
                (
                    "per-account-window-max-amount",
                    "Target account would exceed the 24-hour window maximum of 2000.00."
                ),
                (
                    "per-account-window-max-count",
                    "Target account would exceed the 24-hour window request count maximum of 5."
                ),
                (
                    "per-operator-window-max-amount",
                    "Requesting operator would exceed the 24-hour window maximum of 10000.00."
                ),
                (
                    "per-operator-window-max-count",
                    "Requesting operator would exceed the 24-hour window request count maximum of 20."
                ),
            ]
            .map(|(code, told)| (code, told.to_owned()))
        );
        let past = limits.broken(1, moved(999_999_999_999), none);
        let Err(Stop::Refused(refused)) = past else {
            panic!("money past all there is");
        };
        assert_eq!(refused.body["error"]["message"], PAST_ALL_MONEY);
    }
}

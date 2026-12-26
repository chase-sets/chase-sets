use std::{cmp::Ordering, collections::HashMap, sync::LazyLock};

use chase_sets_pricing_js_math::log;
use icu_collator::{Collator, CollatorBorrowed, options::CollatorOptions};
use icu_locale_core::locale;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{
    Refused, Result,
    fact::{fact, named},
    instant::Instant,
    policy::{DAY_MS, Policy},
};

/// A row of `pricing_inventory_acquisition_lots` whose time is known.
#[derive(Debug, Deserialize)]
pub(crate) struct Acquisition {
    pub inventory_item_id: String,
    pub quantity: i64,
    pub acquired_at: String,
    pub last_source_event_id: String,
}

/// A row of `pricing_market_trades` that sold and was not excluded.
#[derive(Debug, Deserialize)]
pub(crate) struct Sale {
    pub order_id: String,
    pub line_id: String,
    pub inventory_item_id: Option<String>,
    pub quantity: i64,
    pub sold_at: String,
}

/// `CapitalCycleObservations`: how long a seller's stock waits to sell, and
/// their money to buy stock again.
#[derive(Debug)]
pub(crate) struct Cycle {
    hold: Observed,
    turnaround: Observed,
}

#[derive(Debug)]
struct Observed {
    statistic: Option<Statistic>,
    /// Units, with those that took longer than the policy counts.
    candidates: i64,
    excluded: i64,
}

/// `CycleStatistic`: the median over units.
#[derive(Debug)]
struct Statistic {
    days: f64,
    units: i64,
    observed_at: Instant,
    samples: Vec<Sample>,
}

#[derive(Debug)]
struct Sample {
    id: String,
    days: f64,
    units: i64,
    since: Instant,
}

/// Units bought, or sold, at one time.
struct Batch {
    id: String,
    item: Option<String>,
    at: Instant,
    units: i64,
}

/// Batches given out unit by unit, the oldest first.
#[derive(Default)]
struct Queue<'a> {
    batches: Vec<(&'a Batch, i64)>,
    /// Those before this one are used up.
    next: usize,
}

/// What a sale leaves its seller of what it cost them, both in cents.
pub(crate) struct Margin {
    pub net: i128,
    pub cost: f64,
}

/// `CycleFacts`.
pub(crate) struct CycleFacts {
    pub turnaround: Value,
    pub hurdle: Value,
    pub observed_hold_days: Option<f64>,
    pub capital_cycle_days: Option<f64>,
    /// Why the hurdle is the policy's.
    pub default_reason: Option<&'static str>,
}

impl Cycle {
    /// `observeCapitalCycle`. The rows are one seller's.
    pub fn observe(
        policy: &Policy,
        at: &Instant,
        acquisitions: &[Acquisition],
        sales: &[Sale],
    ) -> Result<Self> {
        let since = policy.observed_since(at);
        let lots = batches(acquisitions.iter().map(Batch::bought), since, at)?;
        let sales = batches(sales.iter().map(Batch::sold), since, at)?;

        let mut stock: HashMap<_, Queue<'_>> = HashMap::new();
        for lot in &lots {
            let queue = stock.entry(lot.item.as_deref()).or_default();
            queue.batches.push((lot, lot.units));
        }
        let mut held = Vec::new();
        for sale in sales.iter().filter(|sale| sale.item.is_some()) {
            if let Some(queue) = stock.get_mut(&sale.item.as_deref()) {
                queue.give(sale, "hold", &mut held);
            }
        }
        let mut proceeds = Queue {
            batches: sales.iter().map(|sale| (sale, sale.units)).collect(),
            next: 0,
        };
        let mut turned = Vec::new();
        for lot in &lots {
            proceeds.give(lot, "turnaround", &mut turned);
        }

        let longest = policy.value.maximum_observation_duration_days;
        Ok(Self {
            hold: Observed::of(held, policy.value.minimum_hold_samples, longest),
            turnaround: Observed::of(turned, policy.value.minimum_turnaround_samples, longest),
        })
    }

    /// `deriveCycleFacts`, or `deriveUnavailableCycleFacts` when there is no
    /// margin to derive a hurdle from.
    pub fn facts(
        &self,
        policy: &Policy,
        margin: std::result::Result<Margin, &'static str>,
    ) -> CycleFacts {
        let (hold, turnaround) = (&self.hold.statistic, &self.turnaround.statistic);
        let derived = margin.and_then(|margin| {
            let (Some(hold), Some(turnaround)) = (hold, turnaround) else {
                return Err("insufficient-observed-history");
            };
            let hurdle = margin.daily_return(hold.days + turnaround.days)?;
            let units = hold.units + turnaround.units;
            let observed_at = if hold.observed_at.ms() <= turnaround.observed_at.ms() {
                &hold.observed_at
            } else {
                &turnaround.observed_at
            };
            Ok(fact(hurdle, policy.observes(units), observed_at))
        });
        let (hurdle, default_reason) = match derived {
            Ok(hurdle) => (hurdle, None),
            Err(reason) => (
                policy.defaults(policy.value.default_daily_return_hurdle, reason),
                Some(reason),
            ),
        };
        CycleFacts {
            turnaround: match turnaround {
                Some(own) => fact(own.days, policy.observes(own.units), &own.observed_at),
                None => policy.defaults(
                    policy.value.default_turnaround_days,
                    "insufficient-observed-history",
                ),
            },
            hurdle,
            observed_hold_days: hold.as_ref().map(|hold| hold.days),
            capital_cycle_days: hold
                .as_ref()
                .zip(turnaround.as_ref())
                .map(|(hold, turnaround)| hold.days + turnaround.days),
            default_reason,
        }
    }

    /// What a resolved answer's revision covers of the observations.
    pub fn material(&self, policy: &Policy) -> Value {
        let material = |own: &Observed| own.statistic.as_ref().map(|own| own.json(policy));
        json!({ "hold": material(&self.hold), "turnaround": material(&self.turnaround) })
    }

    /// `CapitalCycleObservations` whole, which an unavailable answer's revision
    /// covers.
    pub fn json(&self, policy: &Policy) -> Value {
        let whole = |own: &Observed| {
            own.statistic.as_ref().map(|statistic| {
                let mut json = statistic.json(policy);
                json["excludedDurationCount"] = own.excluded.into();
                json
            })
        };
        json!({
            "observedHold": whole(&self.hold),
            "observedTurnaround": whole(&self.turnaround),
            "diagnostics": {
                "holdCandidateCount": self.hold.candidates,
                "holdExcludedDurationCount": self.hold.excluded,
                "turnaroundCandidateCount": self.turnaround.candidates,
                "turnaroundExcludedDurationCount": self.turnaround.excluded,
            },
        })
    }
}

impl Margin {
    /// The return each day of a cycle has to earn, or why there is none.
    fn daily_return(&self, days: f64) -> std::result::Result<f64, &'static str> {
        if self.net <= 0 {
            return Err("non-positive-net-proceeds");
        }
        if self.cost <= 0.0 {
            return Err("non-positive-cost");
        }
        if days <= 0.0 {
            return Err("non-positive-cycle");
        }
        let hurdle = log(self.net as f64 / self.cost) / days;
        hurdle
            .is_finite()
            .then_some(hurdle)
            .ok_or("non-positive-cycle")
    }
}

impl Batch {
    fn bought(row: &Acquisition) -> Option<Self> {
        let at = Instant::stored(&row.acquired_at)?;
        named(&row.last_source_event_id).then(|| Self {
            id: row.last_source_event_id.clone(),
            item: Some(row.inventory_item_id.clone()),
            at,
            units: row.quantity,
        })
    }

    fn sold(row: &Sale) -> Option<Self> {
        let at = Instant::stored(&row.sold_at)?;
        (named(&row.order_id) && named(&row.line_id)).then(|| Self {
            id: format!("{}:{}", row.order_id, row.line_id),
            item: row.inventory_item_id.clone(),
            at,
            units: row.quantity,
        })
    }
}

/// The batches inside the policy's window, the oldest first.
fn batches(
    rows: impl Iterator<Item = Option<Batch>>,
    since: i64,
    at: &Instant,
) -> Result<Vec<Batch>> {
    let readable = |batch: &Batch| batch.units > 0 && batch.item.as_deref().is_none_or(named);
    let mut batches = rows
        .map(|row| row.filter(readable).ok_or(Refused("history")))
        .collect::<Result<Vec<_>>>()?;
    batches.retain(|batch| (since..=at.ms()).contains(&batch.at.ms()));
    batches.sort_by(|a, b| {
        a.at.ms()
            .cmp(&b.at.ms())
            .then_with(|| collate(&a.id, &b.id))
    });
    Ok(batches)
}

impl Queue<'_> {
    /// Gives a taker up to all of its units, from batches no younger than it.
    fn give(&mut self, taker: &Batch, name: &str, samples: &mut Vec<Sample>) {
        let mut wanted = taker.units;
        while wanted > 0 {
            let Some((batch, left)) = self.batches.get_mut(self.next) else {
                return;
            };
            if batch.at.ms() > taker.at.ms() {
                return;
            }
            let units = wanted.min(*left);
            samples.push(Sample {
                id: format!("{name}:{}:{}", batch.id, taker.id),
                days: (taker.at.ms() - batch.at.ms()) as f64 / DAY_MS as f64,
                units,
                since: batch.at.clone(),
            });
            wanted -= units;
            *left -= units;
            if *left == 0 {
                self.next += 1;
            }
        }
    }
}

impl Observed {
    /// `statistic`.
    fn of(mut samples: Vec<Sample>, fewest: i64, longest: i64) -> Self {
        let units = |samples: &[Sample]| samples.iter().map(|sample| sample.units).sum::<i64>();
        let candidates = units(&samples);
        samples.retain(|sample| sample.days <= longest as f64);
        let counted = units(&samples);
        Self {
            statistic: (counted >= fewest)
                .then(|| Statistic::of(samples, counted))
                .flatten(),
            candidates,
            excluded: candidates - counted,
        }
    }
}

impl Statistic {
    fn of(mut samples: Vec<Sample>, units: i64) -> Option<Self> {
        samples.sort_by(|a, b| {
            a.days
                .total_cmp(&b.days)
                .then_with(|| collate(&a.id, &b.id))
        });
        let day_of = |position: i64| {
            let mut passed = 0;
            samples
                .iter()
                .find(|sample| {
                    passed += sample.units;
                    position < passed
                })
                .map(|sample| sample.days)
        };
        let days = (day_of((units - 1) / 2)? + day_of(units / 2)?) / 2.0;
        let oldest = samples.iter().min_by_key(|sample| sample.since.ms())?;
        Some(Self {
            days,
            units,
            observed_at: oldest.since.clone(),
            samples,
        })
    }

    fn json(&self, policy: &Policy) -> Value {
        let samples: Vec<_> = self
            .samples
            .iter()
            .map(|sample| {
                json!({
                    "sampleId": sample.id,
                    "days": sample.days,
                    "quantity": sample.units,
                    "oldestObservationAt": sample.since,
                })
            })
            .collect();
        json!({
            "value": self.days,
            "sampleCount": self.units,
            "observedAt": self.observed_at,
            "policyRevision": policy.policy_revision,
            "samples": samples,
        })
    }
}

/// `localeCompare` as Node's default locale answers it.
fn collate(left: &str, right: &str) -> Ordering {
    static COLLATOR: LazyLock<CollatorBorrowed<'static>> = LazyLock::new(|| {
        Collator::try_new(locale!("en-US").into(), CollatorOptions::default())
            .expect("the collation is compiled in")
    });
    COLLATOR.compare(left, right)
}

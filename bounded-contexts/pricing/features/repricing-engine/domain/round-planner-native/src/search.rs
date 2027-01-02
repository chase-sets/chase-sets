//! The horizon searches goals and portfolios share, from `portfolio/search.ts`.

use chase_sets_pricing_js_math::pow;

use crate::{Result, number};

/// Log-spaced horizons a portfolio samples before it bisects.
pub(crate) const HORIZON_SAMPLES: usize = 24;
/// Bisection steps between two samples that straddle a target.
pub(crate) const BISECTION_STEPS: usize = 16;
const REFINEMENT_ITERATIONS: usize = 24;

#[derive(Clone, Copy, Debug)]
pub(crate) struct Range {
    pub minimum_days: f64,
    pub maximum_days: f64,
}

/// A horizon and its value.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Candidate {
    pub horizon_days: f64,
    pub value: f64,
}

/// `logSpacedHorizons`.
pub(crate) fn log_spaced(range: Range, count: usize) -> Vec<f64> {
    let Range {
        minimum_days,
        maximum_days,
    } = range;
    let last = count - 1;
    (0..count)
        .map(|index| match index {
            0 => minimum_days,
            _ if index == last => maximum_days,
            _ => minimum_days * pow(maximum_days / minimum_days, index as f64 / last as f64),
        })
        .collect()
}

/// `maximizeOverCandidates`: every candidate is scored, then a golden-section
/// search sharpens between the best one's neighbours. None when a score is not
/// a number.
pub(crate) fn maximize(
    candidates: &[f64],
    score: impl Fn(f64) -> Result<f64>,
) -> Result<Option<Candidate>> {
    let scores = candidates
        .iter()
        .map(|candidate| score(*candidate))
        .collect::<Result<Vec<_>>>()?;
    let highest = scores.iter().copied().fold(f64::NEG_INFINITY, number::max);
    let Some(index) = scores.iter().position(|score| *score == highest) else {
        return Ok(None);
    };
    let best = Candidate {
        horizon_days: candidates[index],
        value: highest,
    };
    let mut low = candidates[index.saturating_sub(1)];
    let mut high = candidates[(index + 1).min(candidates.len() - 1)];
    if low == high {
        return Ok(Some(best));
    }
    let golden = (5_f64.sqrt() - 1.0) / 2.0;
    let mut lower = high - golden * (high - low);
    let mut upper = low + golden * (high - low);
    let mut lower_score = score(lower)?;
    let mut upper_score = score(upper)?;
    for _ in 0..REFINEMENT_ITERATIONS {
        if lower_score < upper_score {
            low = lower;
            lower = upper;
            lower_score = upper_score;
            upper = low + golden * (high - low);
            upper_score = score(upper)?;
        } else {
            high = upper;
            upper = lower;
            upper_score = lower_score;
            lower = high - golden * (high - low);
            lower_score = score(lower)?;
        }
    }
    let horizon_days = (low + high) / 2.0;
    let refined = Candidate {
        horizon_days,
        value: score(horizon_days)?,
    };
    Ok(Some(if refined.value > best.value {
        refined
    } else {
        best
    }))
}

/// Evaluates the sampled horizons of a range.
fn sampled(range: Range, evaluate: impl Fn(f64) -> Result<Candidate>) -> Result<Vec<Candidate>> {
    log_spaced(range, HORIZON_SAMPLES)
        .into_iter()
        .map(evaluate)
        .collect()
}

/// `closestHorizon`: the horizon whose value is closest to the target. Every
/// pair of samples that straddles the target is bisected, not only the first.
pub(crate) fn closest(
    range: Range,
    value: impl Fn(f64) -> Result<f64>,
    target: f64,
) -> Result<(Candidate, Vec<Candidate>)> {
    let evaluate = |horizon_days: f64| -> Result<Candidate> {
        Ok(Candidate {
            horizon_days,
            value: value(horizon_days)?,
        })
    };
    let distance = |candidate: &Candidate| (candidate.value - target).abs();
    let samples = sampled(range, evaluate)?;
    let mut best = samples[0];
    for candidate in &samples[1..] {
        if distance(candidate) < distance(&best) {
            best = *candidate;
        }
    }
    for pair in samples.windows(2) {
        if best.value == target {
            break;
        }
        let (mut left, mut right) = (pair[0], pair[1]);
        if (left.value - target) * (right.value - target) >= 0.0 {
            continue;
        }
        for _ in 0..BISECTION_STEPS {
            let middle = evaluate((left.horizon_days * right.horizon_days).sqrt())?;
            if distance(&middle) < distance(&best) {
                best = middle;
            }
            if (left.value - target) * (middle.value - target) <= 0.0 {
                right = middle;
            } else {
                left = middle;
            }
        }
    }
    Ok((best, samples))
}

/// `longestHorizonMeeting`: the last sample whose value is at least `least`,
/// bisected against the sample after it.
pub(crate) fn longest(
    range: Range,
    value: impl Fn(f64) -> Result<f64>,
    least: f64,
) -> Result<(Option<Candidate>, Vec<Candidate>)> {
    let evaluate = |horizon_days: f64| -> Result<Candidate> {
        Ok(Candidate {
            horizon_days,
            value: value(horizon_days)?,
        })
    };
    let samples = sampled(range, evaluate)?;
    let Some(last) = samples.iter().rposition(|sample| sample.value >= least) else {
        return Ok((None, samples));
    };
    let mut best = samples[last];
    if let Some(mut missed) = samples.get(last + 1).copied() {
        for _ in 0..BISECTION_STEPS {
            let middle = evaluate((best.horizon_days * missed.horizon_days).sqrt())?;
            if middle.value >= least {
                best = middle;
            } else {
                missed = middle;
            }
        }
    }
    Ok((Some(best), samples))
}

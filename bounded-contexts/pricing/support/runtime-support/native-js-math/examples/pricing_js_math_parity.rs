//! Answers `support/runtime-support/js-math-native-parity.test.ts`: the function
//! its argument names, over the doubles on stdin, eight little-endian bytes each.

use std::{
    env,
    error::Error,
    io::{self, Read, Write},
};

use chase_sets_pricing_js_math::{exp, log, pow};

fn main() -> Result<(), Box<dyn Error>> {
    let mut bytes = Vec::new();
    io::stdin().lock().read_to_end(&mut bytes)?;
    let numbers: Vec<_> = bytes
        .as_chunks()
        .0
        .iter()
        .map(|bytes| f64::from_le_bytes(*bytes))
        .collect();
    let answers: Vec<_> = match env::args().nth(1).as_deref() {
        Some("exp") => numbers.into_iter().map(exp).collect(),
        Some("log") => numbers.into_iter().map(log).collect(),
        Some("pow") => numbers
            .as_chunks()
            .0
            .iter()
            .map(|&[x, y]| pow(x, y))
            .collect(),
        _ => return Err("Name exp, log or pow.".into()),
    };
    let answers: Vec<_> = answers.into_iter().flat_map(f64::to_le_bytes).collect();
    Ok(io::stdout().lock().write_all(&answers)?)
}

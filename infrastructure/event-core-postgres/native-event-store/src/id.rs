use std::time::{SystemTime, UNIX_EPOCH};

const DIGITS: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/// `createId(prefix)`: a ULID of the time and 80 random bits.
///
/// # Panics
/// When the system has no clock or no source of randomness.
pub fn create_id(prefix: &str) -> String {
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("a clock past 1970")
        .as_millis();
    let mut random = [0; 10];
    getrandom::fill(&mut random).expect("a source of randomness");
    format!(
        "{prefix}_{}",
        ulid(
            u64::try_from(ms).expect("a clock before the year 10889"),
            random
        )
    )
}

/// `parseStrictTypedUlid`: whether a text is a whole id of this kind, as `create_id` writes one.
pub fn is_id(prefix: &str, text: &str) -> bool {
    let kind = text.strip_prefix(prefix);
    kind.and_then(|rest| rest.strip_prefix('_'))
        .is_some_and(|ulid| {
            // A time has 48 bits, which leaves three of them for the first digit.
            ulid.len() == 26
                && ulid.starts_with(|first| first <= '7')
                && ulid.bytes().all(|byte| DIGITS.contains(&byte))
        })
}

fn ulid(ms: u64, random: [u8; 10]) -> String {
    let low = random
        .iter()
        .fold(0_u128, |value, byte| (value << 8) | u128::from(*byte));
    let value = (u128::from(ms) << 80) | low;
    (0..26)
        .rev()
        .map(|place| char::from(DIGITS[((value >> (place * 5)) & 31) as usize]))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The first ten characters are `ulid`'s own encoding of the time.
    #[test]
    fn an_id_is_a_ulid_of_the_time_and_the_random_bits() {
        assert_eq!(
            ulid(1_469_918_176_385, [0; 10]),
            "01ARYZ6S410000000000000000"
        );
        assert_eq!(
            ulid(1_469_918_176_385, [255; 10]),
            "01ARYZ6S41ZZZZZZZZZZZZZZZZ"
        );
        let (first, second) = (create_id("evt"), create_id("evt"));
        assert!(first.starts_with("evt_0") && first.len() == 30, "{first}");
        assert_ne!(first, second);
        assert!(is_id("evt", &first) && !is_id("evts", &first) && !is_id("ev", &first));
    }

    #[test]
    fn an_id_is_whole_and_of_its_kind() {
        assert!(is_id("svl", "svl_01H00000000000000000000001"));
        assert!(is_id("svl", "svl_7ZZZZZZZZZZZZZZZZZZZZZZZZZ"));
        for other in [
            "",
            "svl",
            "svl_",
            "svl_1",
            "sll_01H00000000000000000000001",
            "01H00000000000000000000001",
            " svl_01H00000000000000000000001",
            "svl_01H00000000000000000000001\n",
            "svl_01H0000000000000000000001",
            "svl_01H000000000000000000000001",
            "svl_01h00000000000000000000001",
            "svl_01H0000000000000000000000I",
            "svl_01H0000000000000000000000L",
            "svl_01H0000000000000000000000O",
            "svl_01H0000000000000000000000U",
            "svl_01H000000000000000000000\u{e9}1",
            "svl_80000000000000000000000000",
            "svl_-1H00000000000000000000001",
        ] {
            assert!(!is_id("svl", other), "{other:?}");
        }
    }
}

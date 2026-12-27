//! Money in whole cents.

use chase_sets_event_store::DbError;

/// `MONEY_AMOUNT_MAX_CENTS`
const MOST: i64 = 999_999_999_999;

/// An amount no larger than money can be.
pub fn within(cents: i64) -> Option<i64> {
    (-MOST..=MOST).contains(&cents).then_some(cents)
}

/// `trySignedMoneyToCents` of a text the database wrote.
pub fn cents(text: &str) -> Option<i64> {
    let unsigned = text.strip_prefix('-').unwrap_or(text);
    let (whole, part) = unsigned.split_once('.').unwrap_or((unsigned, "0"));
    let number = |digits: &str| -> Option<i64> {
        let is_number = digits.bytes().all(|byte| byte.is_ascii_digit());
        digits.parse().ok().filter(|_| is_number)
    };
    let part = match part.len() {
        1 => number(part)? * 10,
        2 => number(part)?,
        _ => return None,
    };
    let cents = number(whole)?.checked_mul(100)?.checked_add(part)?;
    within(if text.starts_with('-') { -cents } else { cents })
}

/// An amount that a column of money has to hold.
pub fn stored(text: &str) -> Result<i64, DbError> {
    cents(text).ok_or(DbError::Column)
}

/// `subtractMoney`: what is left has to be money as well.
pub fn less(cents: i64, other: i64) -> Result<i64, DbError> {
    within(cents - other).ok_or(DbError::Column)
}

/// `formatCents`
pub fn amount(cents: i64) -> String {
    let sign = if cents < 0 { "-" } else { "" };
    let cents = cents.unsigned_abs();
    format!("{sign}{}.{:02}", cents / 100, cents % 100)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn money_is_read_to_the_cent_or_not_at_all() {
        for (text, read) in [
            ("0", 0),
            ("0.00", 0),
            ("-0.00", 0),
            ("12.3", 1230),
            ("12.34", 1234),
            ("-0.01", -1),
            ("9999999999.99", MOST),
            ("-9999999999.99", -MOST),
        ] {
            assert_eq!(cents(text), Some(read), "{text}");
        }
        for refused in [
            "",
            "-",
            ".5",
            "5.",
            "5.001",
            "+5",
            "--5",
            "5.+1",
            "1e3",
            "NaN",
            "10000000000.00",
            "99999999999999999999",
        ] {
            assert_eq!(cents(refused), None, "{refused}");
        }
    }

    #[test]
    fn money_has_a_largest_amount_either_way() {
        assert_eq!([within(MOST), within(-MOST)], [Some(MOST), Some(-MOST)]);
        assert_eq!([within(MOST + 1), within(-MOST - 1)], [None, None]);
    }

    #[test]
    fn what_is_left_of_money_is_money() {
        assert_eq!(less(5, 7).ok(), Some(-2));
        assert_eq!(less(MOST, 2 * MOST).ok(), Some(-MOST));
        assert_eq!(less(-MOST, 1).ok(), None);
    }

    #[test]
    fn money_is_written_with_two_decimals() {
        for (cents, text) in [
            (0, "0.00"),
            (5, "0.05"),
            (-5, "-0.05"),
            (-1234, "-12.34"),
            (MOST, "9999999999.99"),
        ] {
            assert_eq!(amount(cents), text);
        }
    }
}

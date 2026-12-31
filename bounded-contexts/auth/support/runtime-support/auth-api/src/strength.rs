//! Which passwords nobody may choose: `features/sign-in/domain/password-strength.ts`. One that is stored already is
//! never asked.

use icu_normalizer::ComposingNormalizerBorrowed;
use icu_properties::{
    CodePointMapData,
    props::{GeneralCategory, GeneralCategoryGroup},
};

/// `PASSWORD_MIN_LENGTH`, in characters.
pub const FEWEST: usize = 12;
const SHORTEST_RUN: usize = 3;
/// How much of a password may be left without its runs, for it to be nothing but runs.
const LITTLE: usize = 3;

/// `COMMON_PASSWORD_WORDS`
pub const WORDS: &str = include_str!("common_passwords.txt");

/// What fingers run along, one way. They run back as well.
pub const RUNS: [&str; 14] = [
    "12345678901234567890",
    "qwertyuiop[]",
    "qwertzuiop",
    "azertyuiop",
    "asdfghjkl;'",
    "zxcvbnm,./",
    "abcdefghijklmnopqrstuvwxyz",
    "1qaz2wsx3edc4rfv5tgb6yhn7ujm8ik,9ol.0p;/",
    "qazwsxedcrfvtgbyhnujmikolp",
    "1q2w3e4r5t6y7u8i9o0p",
    "q1w2e3r4t5y6u7i8o9p0",
    "1a2b3c4d5e6f7g8h9i",
    "a1b2c3d4e5f6g7h8i9",
    "147258369",
];

/// `PasswordWeakness`
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Weakness {
    TooShort,
    TooCommon,
}

/// `passwordWeakness`
pub fn weakness(password: &str) -> Option<Weakness> {
    if password.chars().count() < FEWEST {
        return Some(Weakness::TooShort);
    }
    let normal = ComposingNormalizerBorrowed::new_nfkc().normalize(password);
    is_common(&normal.to_lowercase()).then_some(Weakness::TooCommon)
}

fn is_common(password: &str) -> bool {
    let kinds = CodePointMapData::<GeneralCategory>::new();
    let is_letter = |c: &char| GeneralCategoryGroup::Letter.contains(kinds.get(*c));
    let letters: String = password.chars().filter(is_letter).collect();
    if WORDS.split_whitespace().any(|word| word == letters) {
        return true;
    }
    let mut chars: Vec<char> = password.chars().collect();
    let repeats = |length: usize| {
        let mut pieces = chars.chunks(length);
        chars.len() >= 2 * length && pieces.all(|piece| piece == &chars[..length])
    };
    if (1..=8).any(repeats) {
        return true;
    }
    // A key held down counts once.
    chars.dedup();
    without_runs(&String::from_iter(chars)) <= LITTLE
}

/// How long the rest is, as JavaScript counts it.
fn without_runs(text: &str) -> usize {
    let text: Vec<u16> = text.encode_utf16().collect();
    let runs = RUNS.map(|run| run.encode_utf16().collect::<Vec<u16>>());
    let back = runs.clone().map(|mut run| {
        run.reverse();
        run
    });
    let is_run = |piece: &[u16]| {
        let mut runs = runs.iter().chain(&back);
        runs.any(|run| run.windows(piece.len()).any(|of| of == piece))
    };
    let (mut rest, mut at) = (0, 0);
    while at < text.len() {
        let mut end = at + SHORTEST_RUN;
        while end <= text.len() && is_run(&text[at..end]) {
            end += 1;
        }
        let length = end - 1 - at;
        if length < SHORTEST_RUN {
            rest += 1;
            at += 1;
        } else {
            at += length;
        }
    }
    rest
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_password_is_as_long_as_it_is_read() {
        assert_eq!(weakness("vk7 rjq mbx"), Some(Weakness::TooShort));
        assert_eq!(weakness("vk7 rjq mbxz"), None);
        // Each of these is two units of JavaScript, and one character.
        let cards = "\u{1f0a1}\u{1f0b2}\u{1f0c3}\u{1f0d4}\u{1f0a5}\u{1f0b6}";
        assert_eq!(weakness(cards), Some(Weakness::TooShort));
        assert_eq!(weakness(&format!("{cards}{cards}x")), None);
    }

    #[test]
    fn what_everybody_chooses_is_refused() {
        for common in [
            "password1234",
            "P a s s w o r d !!!",
            "\u{ff30}\u{ff21}\u{ff33}\u{ff33}word2030",
            "Chase Sets 2030",
            "123123123123",
            "abcabcabcabcabc",
            "zzzzzzzzzzzz",
            "qwerty123456",
            "112233445566",
            "0987654321ab",
            "1qaz2wsx3edc",
            "asdfghjkl;'xyz",
            "abcabcabcabcabcd e",
        ] {
            assert_eq!(weakness(common), Some(Weakness::TooCommon), "{common}");
        }
        for fine in [
            "correct horse battery",
            "password of a heron",
            "123 lanterns fold",
            "abcabcabcabcabcd elm",
        ] {
            assert_eq!(weakness(fine), None, "{fine}");
        }
    }
}

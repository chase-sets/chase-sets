//! How a card's printing or edition ("Nonfoil", "Parallel Set - Reverse Foil") is said beside its title, so that two
//! printings with one title are told apart. Both apps say it the same way.

/// The printing, unless the line above it already says it.
pub fn unsaid<'a>(printing: Option<&'a str>, line: Option<&str>) -> Option<&'a str> {
    let printing = printing.map(str::trim).filter(|printing| !printing.is_empty())?;
    let (line, words) = (line.unwrap_or_default().to_lowercase(), printing.to_lowercase());
    // Whole words: a line that says "Nonfoil" does not say "Foil".
    let ends = |c: Option<char>| !c.is_some_and(char::is_alphanumeric);
    let said = line
        .match_indices(&words)
        .any(|(at, _)| ends(line[..at].chars().next_back()) && ends(line[at + words.len()..].chars().next()));
    (!said).then_some(printing)
}

/// The item in words, where only its title is said: "Acidic Slime, Foil".
pub fn named(title: &str, printing: Option<&str>) -> String {
    match unsaid(printing, Some(title)) {
        Some(printing) => format!("{title}, {printing}"),
        None => title.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_printing_is_left_out_only_where_the_line_says_all_of_it() {
        assert_eq!(unsaid(Some("Foil"), Some("Magic 2011 #161")), Some("Foil"));
        assert_eq!(unsaid(Some("Foil"), None), Some("Foil"));
        assert_eq!(unsaid(Some("Foil"), Some("Magic 2011 Nonfoil Rare")), Some("Foil"));
        assert_eq!(unsaid(Some("Standard Set Foil"), Some("Base Standard Set Rare")), Some("Standard Set Foil"));
        assert_eq!(unsaid(Some("Foil"), Some("Magic 2011 foil Rare")), None);
        assert_eq!(unsaid(Some("1st Edition"), Some("Base Set, 1st Edition")), None);
        assert_eq!(unsaid(Some("  "), Some("Magic 2011")), None);
        assert_eq!(unsaid(None, Some("Magic 2011")), None);
    }

    #[test]
    fn a_name_says_the_printing_once() {
        assert_eq!(named("Acidic Slime", Some("Foil")), "Acidic Slime, Foil");
        assert_eq!(named("Acidic Slime (Foil)", Some("Foil")), "Acidic Slime (Foil)");
        assert_eq!(named("Acidic Slime", None), "Acidic Slime");
    }
}

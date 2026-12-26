use corten::prelude::*;

/// The design system's numeric role, for a figure that stands alone: a price, a total, a count, a
/// rating. An amount inside a sentence keeps the sentence's face.
#[component(css)]
pub fn NumericValue(value: &str) -> impl Render {
    html! { <span class={Amount}>{value}</span> }
}

/// A figure said with its unit ("$10.00 each"): the figure has the numeric role and the words around
/// it do not. `figure` is the text of the figure as `words` has it.
#[component(css = NumericValue)]
pub fn UnitValue<'a>(words: &'a str, figure: &'a str) -> impl Render {
    let around = words.split_once(figure).filter(|_| !figure.is_empty());
    html! {
        match around {
            Some((before, after)) => {
                {before}
                <NumericValue value={figure} />
                {after}
            }
            None => { {words} }
        }
    }
}

/// The value of a `Stat`, whose place is already in the numeric role: a figure as it is, and words
/// where one would stand ("None scheduled") in the face headings have.
#[component(css = NumericValue)]
pub fn StatValue(value: &MoneyDisplay) -> impl Render {
    html! {
        match value {
            MoneyDisplay::Formatted(figure) => { {figure} }
            MoneyDisplay::Fallback(words) => { <span class={Words}>{words}</span> }
        }
    }
}

/// A price display keeps track of whether formatting succeeded, so fallback text never
/// inherits the numeric role and text-only destinations can keep the same copy.
pub enum MoneyDisplay {
    Formatted(String),
    Fallback(String),
}

impl MoneyDisplay {
    pub fn text(&self) -> &str {
        match self {
            Self::Formatted(text) | Self::Fallback(text) => text,
        }
    }

    pub fn into_text(self) -> String {
        match self {
            Self::Formatted(text) | Self::Fallback(text) => text,
        }
    }
}

/// A figure that is always known.
impl From<String> for MoneyDisplay {
    fn from(figure: String) -> Self {
        Self::Formatted(figure)
    }
}

impl Render for MoneyDisplay {
    fn render(&self, out: &mut String) {
        match self {
            Self::Formatted(value) => html! { <NumericValue value={value} /> }.render(out),
            Self::Fallback(text) => text.render(out),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_only_the_amount_and_keeps_copy_escaped() {
        let amount = MoneyDisplay::Formatted("$12.50".to_owned());
        let fallback = MoneyDisplay::Fallback("Pending <review>".to_owned());

        assert_eq!(amount.to_html(), r#"<span class="numeric-value__amount">$12.50</span>"#);
        assert_eq!(fallback.to_html(), "Pending &lt;review&gt;");
        assert_eq!(fallback.text(), "Pending <review>");
        assert_eq!(html! { <StatValue value={&amount} /> }.to_html(), "$12.50");
        assert_eq!(
            html! { <StatValue value={&fallback} /> }.to_html(),
            r#"<span class="numeric-value__words">Pending &lt;review&gt;</span>"#
        );
        assert_eq!(
            html! { <UnitValue words="$12.50 each" figure="$12.50" /> }.to_html(),
            r#"<span class="numeric-value__amount">$12.50</span> each"#
        );
        for figure in ["", "$12.50"] {
            assert_eq!(html! { <UnitValue words="Not set" figure={figure} /> }.to_html(), "Not set");
        }
    }
}

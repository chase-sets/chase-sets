//! Places an account keeps: where a seller ships from (storage locations) and where a buyer has orders
//! sent (shipping addresses). Both pages draw them the same way: a list of cards, each with its name,
//! its address as it is written on a label and what can be done with it, and the same labelled fields
//! to add or change one.
use corten::{form::Within, prelude::*, view::Id};

/// Places under their title, one card each. `id` names the list for the page's outline.
#[component(css = PlaceCard)]
pub fn PlaceList<'a, C: Render>(id: &'a str, title: &'a str, children: C) -> impl Render {
    html! {
        <section class={Places} aria-labelledby={id}>
            <h2 id={id} class={ListTitle}>{title}</h2>
            <ul class={List}>{children}</ul>
        </section>
    }
}

/// One place: its name, its badges beside it, then what the page says and offers about it. One that
/// is `retired` is drawn back from the ones in use.
#[component(css)]
pub fn PlaceCard<'a, B: Render, C: Render>(name: &'a str, retired: bool, badges: B, children: C) -> impl Render {
    html! {
        <li class={Card} data-archived={retired.then_some("")}>
            <div class={Head}>
                <p class={Name}>{name}</p>
                {badges}
            </div>
            {children}
        </li>
    }
}

/// A place's address, one line each.
#[component(css = PlaceCard)]
pub fn PlaceLines(lines: Vec<String>) -> impl Render {
    html! {
        <address class={Lines}>
            for line in lines {
                <span>{line}</span>
            }
        </address>
    }
}

/// The lines an address is written in, without the empty ones.
pub fn written(
    name: &str,
    company: Option<&str>,
    line1: &str,
    line2: Option<&str>,
    (city, state, postal_code): (&str, &str, &str),
    country: &str,
) -> Vec<String> {
    let place = if city.trim().is_empty() { String::new() } else { format!("{city}, {state} {postal_code}") };
    [name, company.unwrap_or_default(), line1, line2.unwrap_or_default(), &place, country]
        .into_iter()
        .filter(|line| !line.trim().is_empty())
        .map(str::to_owned)
        .collect()
}

/// Fields side by side where there is room for two.
#[component(css = PlaceCard)]
pub fn PlaceFields<C: Render>(children: C) -> impl Render {
    html! { <div class={Fields}>{children}</div> }
}

/// Fields that belong together, under their own title.
#[component(css = PlaceCard)]
pub fn PlaceGroup<'a, C: Render>(title: &'a str, children: C) -> impl Render {
    html! {
        <fieldset class={Group}>
            <legend class={Legend}>{title}</legend>
            <PlaceFields>{children}</PlaceFields>
        </fieldset>
    }
}

/// How an input takes its text.
#[derive(Clone, Copy)]
pub enum Kind {
    Text,
    Email,
    Tel,
    Area,
}

/// A labelled input, its error next to it. The error is outside the label, so it is not part of
/// the input's name (it describes it).
#[component(css = PlaceCard)]
pub fn PlaceField<'a, I: Id>(
    label: &'a str,
    name: FieldName<String>,
    value: &'a str,
    kind: Kind,
    auto: &'a str,
    required: bool,
    hint: Option<&'a str>,
    errors: &'a Within<'a, I>,
) -> impl Render {
    let input = match kind {
        Kind::Email => "email",
        Kind::Tel => "tel",
        Kind::Text | Kind::Area => "text",
    };
    html! {
        <div class={Field}>
            <label class={Field}>
                <span class={Label}>{label}</span>
                if matches!(kind, Kind::Area) {
                    <textarea name={name} rows="2" required={required} {..errors.aria(name)}>{value}</textarea>
                } else {
                    <input type={input} name={name} value={value} autocomplete={auto} required={required} {..errors.aria(name)}>
                }
                if let Some(hint) = hint {
                    <span class={Hint}>{hint}</span>
                }
            </label>
            {errors.message(name)}
        </div>
    }
}

/// A labelled choice, its options written inside.
#[component(css = PlaceCard)]
pub fn PlaceChoice<'a, I: Id, C: Render>(
    label: &'a str,
    name: FieldName<String>,
    auto: &'a str,
    errors: &'a Within<'a, I>,
    children: C,
) -> impl Render {
    html! {
        <div class={Field}>
            <label class={Field}>
                <span class={Label}>{label}</span>
                <select name={name} autocomplete={auto} required {..errors.aria(name)}>{children}</select>
            </label>
            {errors.message(name)}
        </div>
    }
}

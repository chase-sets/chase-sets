//! Ink & Foil: cross-marketplace compositions, not a second UI kit.
//! Register COMPONENTS after theme::TOKENS, ui::COMPONENTS and NumericValue.
//! Supply translated, already-authorized display data. Keep form and live-update hooks on the page.
use corten::{Component, prelude::*};

use crate::{
    numeric_value::MoneyDisplay,
    ui::{
        accordion::Accordion,
        badge::{Badge, BadgeEmphasis, BadgeTone},
        button::{Button, ButtonSize, ButtonVariant},
        motion::{Effect, Motion},
        status_dot::{StatusDot, StatusTone},
    },
};

/// One stylesheet for the family, including the looks that use its classes.
pub const COMPONENTS: &[Component] = &[FoilPanel];

/// Density changes the space between records, not the target size of actions.
#[derive(Clone, Copy)]
pub enum Density {
    Browse,
    Work,
}

/// A surface look. The caller owns the semantic element, heading level, id and form.
#[component(css)]
pub fn FoilPanel(density: Density) -> impl ClassList {
    let spacing = match density {
        Density::Browse => Browse,
        Density::Work => Work,
    };
    (Panel, spacing)
}

/// An action look, including the UI kit's busy, disabled and forced-color behavior.
/// The caller owns the actual link or submit button and the permission to show it.
#[component(css = FoilPanel)]
pub fn FoilAction(variant: ButtonVariant) -> impl ClassList {
    (Button { variant, size: ButtonSize::Md }, Action)
}

/// A wrapping action group. Leave a review description before, outside, the group.
#[component(css = FoilPanel)]
pub fn ActionRow() -> impl ClassList {
    (Actions, Motion { effect: Effect::Controls })
}

/// A status always includes visible words; it never infers permission or availability.
#[derive(Clone, Copy)]
pub enum Signal<'a> {
    Neutral(&'a str),
    Working(&'a str),
    Confirmed(&'a str),
    Attention(&'a str),
    Blocked(&'a str),
}

#[component(css = FoilPanel)]
pub fn StateLabel<'a>(state: Signal<'a>) -> impl Render {
    let (tone, label) = match state {
        Signal::Neutral(s) => (BadgeTone::Neutral, s),
        Signal::Working(s) => (BadgeTone::Info, s),
        Signal::Confirmed(s) => (BadgeTone::Success, s),
        Signal::Attention(s) => (BadgeTone::Warning, s),
        Signal::Blocked(s) => (BadgeTone::Destructive, s),
    };
    html! {
        <span class={(Badge { tone, emphasis: BadgeEmphasis::Soft }, SignalTag)}>
            <StatusDot tone={StatusTone::Text} />
            {label}
        </span>
    }
}

/// A print, not an offer. Keep the set AND printed number in `reference`.
/// Image markup (and its URL policy) belongs to the caller; the identity survives a missing image.
pub struct Print<'a> {
    pub name: &'a str,
    pub reference: &'a str,
    pub finish: &'a str,
    pub language: &'a str,
}

#[component(css = FoilPanel)]
pub fn PrintIdentity<'a, C: Render>(print: &'a Print<'a>, children: C) -> impl Render {
    html! {
        <ProductIdentity
            name={print.name}
            reference={print.reference}
            variant={html! { {print.finish}" · "{print.language} }}
        >
            {children}
        </ProductIdentity>
    }
}

/// Catalog-owned identity. Variant text follows the product's own dimensions;
/// condition, seller terms and evidence about an individual copy live outside.
#[component(css = FoilPanel)]
pub fn ProductIdentity<'a, V: Render, C: Render>(name: &'a str, reference: &'a str, variant: V, children: C) -> impl Render {
    html! {
        <div class={Identity}>
            <div class={Sleeve}>{children}</div>
            <div class={Copy}>
                <strong>{name}</strong>
                if !reference.is_empty() { <span class={Reference}>{reference}</span> }
                <small>{variant}</small>
            </div>
        </div>
    }
}

/// Separates a context-specific state from identity. Use for a selected listing,
/// stock position, exception or policy decision; action controls are siblings.
#[component(css = FoilPanel)]
pub fn WorkRow<'a>(title: &'a str, detail: &'a str, state: Signal<'a>) -> impl Render {
    html! {
        <div class={Record}>
            <div class={Copy}>
                <strong>{title}</strong>
                <small>{detail}</small>
            </div>
            <StateLabel state={state} />
        </div>
    }
}

/// Display values are supplied by the owning projection. No addition, rounding or
/// implicit zeroes: a withheld amount stays an explicit MoneyDisplay::Fallback.
pub struct AmountLine<'a> {
    pub label: &'a str,
    pub value: MoneyDisplay,
}

/// For carts and checkouts that patch individual amounts and own their data attributes.
#[component(css = FoilPanel)]
pub fn AmountList() -> impl ClassList {
    Amounts
}

/// The page supplies the label: an item subtotal is not a delivered quote.
#[component(css = FoilPanel)]
pub fn AmountConclusion() -> impl ClassList {
    Total
}

#[component(css = FoilPanel)]
pub fn AmountBreakdown<'a>(lines: &'a [AmountLine<'a>], total: &'a AmountLine<'a>) -> impl Render {
    html! {
        <dl class={AmountList {}}>
            for line in lines {
                <div>
                    <dt>{line.label}</dt>
                    <dd>{&line.value}</dd>
                </div>
            }
            <div class={AmountConclusion {}}>
                <dt>{total.label}</dt>
                <dd>{&total.value}</dd>
            </div>
        </dl>
    }
}

/// Read-only evidence behind a decision. A native disclosure works without a script.
pub struct Fact<'a> {
    pub label: &'a str,
    pub value: &'a str,
}

#[component(css = FoilPanel)]
pub fn Evidence<'a>(summary: &'a str, facts: &'a [Fact<'a>]) -> impl Render {
    html! {
        <details class={(Accordion {}, EvidenceList)}>
            <summary>{summary}</summary>
            <dl class={Facts}>
                for fact in facts {
                    <div>
                        <dt>{fact.label}</dt>
                        <dd>{fact.value}</dd>
                    </div>
                }
            </dl>
        </details>
    }
}

/// One durable outcome. A proposal is not a receipt. Scope, actor, timestamp and
/// result are independent, so approval never masquerades as completed execution.
#[component(css = FoilPanel)]
pub fn ActionReceipt<'a>(
    actor: &'a str,
    authority: &'a str,
    timestamp: &'a str,
    outcome: &'a str,
    reason: &'a str,
) -> impl Render {
    html! {
        <div class={Receipt}>
            <div class={Attribution}>
                <strong>{actor}</strong>
                <span>{authority}</span>
                <span>{timestamp}</span>
            </div>
            <div class={Copy}>
                <strong>{outcome}</strong>
                <small>{reason}</small>
            </div>
        </div>
    }
}

#[cfg(test)]
mod tests;

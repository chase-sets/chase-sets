//! A policy document's page (`PolicyArtifactPage`): the eyebrow and title with Print, the banner while
//! it is not in effect, the text before its first section, its version, the contents and the
//! sections, each with its counsel badge, its text and the canonical claims' disclosures. Only that
//! renders; the review manifest is for counsel's packet.
//!
//! Print is the one thing that needs a script: the button is hidden until the shell's script
//! (`home.js`, which every page in this layout loads) shows it, so a visitor without one sees no
//! button that does nothing (the browser's own print works). Its two handlers are in that file
//! because every policy page loads it for the shell anyway: a module of their own would be one
//! more request for a page that is otherwise only text.
use std::time::SystemTime;

use corten::{
    i18n::{DateStyle, Visitor, parse_timestamp},
    prelude::*,
};
use platform::{
    callout::Callout,
    heading::{Eyebrow, LeadTitle, PartTitle, ReadingTitle},
    ui::badge::{Badge, BadgeEmphasis, BadgeTone},
};

use crate::{
    policy::{Block, Doc, Inline, Policy},
    text::PolicyMsg,
};

use super::home_page::handlers;

/// The words that differ between the terms and the other documents.
struct Words {
    print: &'static str,
    pending_title: &'static str,
    pending_description: &'static str,
    metadata_label: &'static str,
    metadata_title: &'static str,
    version: String,
    effective_pending: &'static str,
    locale: String,
    toc_label: &'static str,
    toc_title: &'static str,
    counsel_required: &'static str,
}

impl Words {
    fn of(t: PolicyMsg, doc: Doc, policy: &Policy) -> Words {
        if doc.is_terms() {
            Words {
                print: t.terms_print(),
                pending_title: t.terms_counsel_pending_title(),
                pending_description: t.terms_counsel_pending_description(),
                metadata_label: t.terms_metadata_label(),
                metadata_title: t.terms_metadata_title(),
                version: t.terms_metadata_version(&policy.version).to_string(),
                effective_pending: t.terms_metadata_effective_pending(),
                locale: t.terms_metadata_locale(&policy.locale).to_string(),
                toc_label: t.terms_toc_label(),
                toc_title: t.terms_toc_title(),
                counsel_required: t.terms_section_counsel_required(),
            }
        } else {
            Words {
                print: t.policies_print(),
                pending_title: t.policies_counsel_pending_title(),
                pending_description: t.policies_counsel_pending_description(),
                metadata_label: t.policies_metadata_label(),
                metadata_title: t.policies_metadata_title(),
                version: t.policies_metadata_version(&policy.version).to_string(),
                effective_pending: t.policies_metadata_effective_pending(),
                locale: t.policies_metadata_locale(&policy.locale).to_string(),
                toc_label: t.policies_toc_label(),
                toc_title: t.policies_toc_title(),
                counsel_required: t.policies_section_counsel_required(),
            }
        }
    }
}

fn effective_date(t: PolicyMsg, at: SystemTime) -> String {
    t.date(at, DateStyle::Long).zone(Visitor::named("America/Chicago")).to_string()
}

#[component(css)]
pub fn PolicyPage<'a>(t: PolicyMsg, doc: Doc, policy: &'a Policy, now: SystemTime) -> impl Render + 'a {
    let mut words = Words::of(t, doc, policy);
    if policy.approved {
        words.pending_title = t.policies_approved_title();
        words.pending_description = t.policies_approved_description();
        words.effective_pending = t.policies_approved_effective_pending();
    }
    // The publisher checks every instant. Its calendar day is Wichita's, not the visitor's.
    let date = policy.effective_at.as_deref().map(|at| (at, parse_timestamp(at).expect("validated policy effective date")));
    let effective = match date {
        Some((_, at)) if now < at => t.policies_metadata_scheduled(),
        Some(_) => t.policies_metadata_effective(),
        None => words.effective_pending,
    };
    html! {
        <div
            class={Page}
            data-policy-key={&policy.key}
            data-policy-version={&policy.version}
            data-policy-publication-status={policy.status()}
            data-policy-effective-at={policy.effective_at.as_deref().unwrap_or("")}
        >
            <header class={Header}>
                <div class={Heading}>
                    <p class={Eyebrow {}}>{doc.eyebrow(t)}</p>
                    <h1 class={ReadingTitle {}}>{&policy.title}</h1>
                </div>
                <button
                    class={Print}
                    type="button"
                    hidden
                    on:connect={handlers::reveal(target)}
                    on:click={handlers::print(event)}
                >
                    {words.print}
                </button>
            </header>
            if policy.effective_at.is_none() {
                <div class={Callout::WARNING} role="alert">
                    <p class={PendingTitle}>{words.pending_title}</p>
                    <p>{words.pending_description}</p>
                </div>
            }
            <div class={Intro}>
                <Blocks blocks={&policy.intro} />
            </div>
            <section class={Card} aria-label={words.metadata_label}>
                <h2 class={PartTitle {}}>{words.metadata_title}</h2>
                <p>{&words.version}</p>
                <p>
                    {effective}
                    if let Some((iso, at)) = date {
                        " " <time datetime={iso}>{effective_date(t, at)}</time> "."
                    }
                </p>
                <p>{&words.locale}</p>
            </section>
            <nav class={Card} aria-label={words.toc_label}>
                <h2 class={PartTitle {}}>{words.toc_title}</h2>
                <ul class={Contents}>
                    for section in &policy.sections {
                        <li><a href={format!("#{}", section.id)}>{&section.title}</a></li>
                    }
                </ul>
            </nav>
            <article class={Sections}>
                for section in &policy.sections {
                    <section class={Part} aria-labelledby={&section.id}>
                        <h2 class={LeadTitle {}} id={&section.id}>{&section.title}</h2>
                        if section.counsel_required {
                            <span class={Badge { tone: BadgeTone::Warning, emphasis: BadgeEmphasis::Soft }}>
                                {words.counsel_required}
                            </span>
                        }
                        <Blocks blocks={&section.body} />
                        for disclosure in &section.disclosures {
                            <p class={Text}>{disclosure}</p>
                        }
                    </section>
                }
            </article>
        </div>
    }
}

/// A document's text: a clause leads with its number.
#[component(css = PolicyPage)]
fn Blocks<'a>(blocks: &'a [Block]) -> impl Render + 'a {
    html! {
        for block in blocks {
            match block {
                Block::Paragraph { number, content } => {
                    <p class={Text}>
                        if let Some(number) = number {
                            <span class={Number}>{number}</span>
                            {" "}
                        }
                        <Inlines content={content} />
                    </p>
                }
                Block::List { items } => {
                    <ul class={(Text, List)}>
                        for item in items {
                            <li><Inlines content={item} /></li>
                        }
                    </ul>
                }
                Block::Table { head, rows } => { <Rows head={head} rows={rows} /> }
            }
        }
    }
}

/// A table of a document. On a phone each row is a block, its first cell the heading and each other
/// cell led by its column's name. The roles are written out because a table drawn as blocks loses
/// them in some browsers; the repeated column names are only for the eye.
#[component(css = PolicyPage)]
fn Rows<'a>(head: &'a [Vec<Inline>], rows: &'a [Vec<Vec<Inline>>]) -> impl Render + 'a {
    html! {
        <table class={Table} role="table">
            <thead role="rowgroup">
                <tr role="row">
                    for cell in head {
                        <th scope="col" role="columnheader"><Inlines content={cell} /></th>
                    }
                </tr>
            </thead>
            <tbody role="rowgroup">
                for row in rows {
                    <tr role="row">
                        for (index, cell) in row.iter().enumerate() {
                            if index == 0 {
                                <th scope="row" role="rowheader"><Inlines content={cell} /></th>
                            } else {
                                <td role="cell">
                                    <span class={Column} aria-hidden="true"><Inlines content={&head[index]} /></span>
                                    <Inlines content={cell} />
                                </td>
                            }
                        }
                    </tr>
                }
            </tbody>
        </table>
    }
}

#[component(css = PolicyPage)]
fn Inlines<'a>(content: &'a [Inline]) -> impl Render + 'a {
    html! {
        for inline in content {
            match inline {
                Inline::Text { text } => { {text} }
                Inline::Strong { text } => { <strong>{text}</strong> }
                Inline::Link { text, href } => { <a href={href}>{text}</a> }
            }
        }
    }
}

#[test]
fn the_effective_date_is_the_day_in_wichita_even_when_utc_is_a_day_ahead() {
    use corten::i18n::Messages as _;

    let t = PolicyMsg::for_locale("en");
    let at = parse_timestamp("2027-01-03T05:59:00.000Z").unwrap();
    assert_eq!(effective_date(t, at), "January 2, 2027");
}

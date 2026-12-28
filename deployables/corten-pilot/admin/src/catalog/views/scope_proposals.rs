//! Proposed sets: what the last creation came to, the filters, and a row per proposal with the
//! facts its provider left out as fields. Creating is a plain form the rows' fields belong to, so the
//! page works without JavaScript; on a phone each row is a block.
use corten::prelude::*;
use platform::{
    buttons::outline,
    callout::Callout,
    heading::{BackLink, HeadStack, PageTitle, PartTitle},
    ui::table::{CellLabel, TableLayout},
};

use super::{
    BulkRows, Create, Empty, Filters, Pager, Pick, PickRow, Search, Table, Tone, TonePill, ids, pages_around,
    sync_batches::Carried, value,
};
use crate::{
    catalog::{
        coverage,
        scope::url::ScopePage,
        scope_proposals::{CreateInput, Created, Creation, Entries, Entry, Outcome, Proposal, Review, Screen, url},
        scopes,
        sync_batches::{BatchInput, url::SyncBatches},
    },
    text::{Cat, Pilot},
};

/// The page. `entries` are the rows as the form sent them; `manage`: the viewer may create sets
/// (`catalog.manage`), so the boxes, the fields and the button are offered.
pub fn proposed_sets<'a>(
    t: Cat,
    p: Pilot,
    query: &'a url::ProposedQuery,
    screen: &'a Screen,
    entries: &'a Entries,
    manage: bool,
) -> impl Render + 'a {
    let inbox = coverage::url::Inbox { query: Default::default() }.href();
    let list = &screen.list;
    let title = p.proposed_title();
    let filters = url::Proposed::default().href();
    let domains: Vec<(&str, &str)> = scopes::product_domains().iter().map(|d| (d.as_str(), d.as_str())).collect();
    let kinds = ["product-line", "series", "expansion", "set"].map(|kind| (kind, kind));
    let f = url::ProposedQuery::FIELDS;
    let filtered = query.search.is_some() || query.product_domain.is_some() || query.scope_kind.is_some();
    let empty = if filtered { t.list_try_adjusting_your_filters() } else { p.proposed_none_text() };
    let (previous, next) = pages_around(list, |page| url::Proposed::at(query, page).href());
    let action = url::Proposed::at(query, list.page).href();
    let matching = p.proposed_waiting(list.total).to_string();
    let head = [p.proposed_set(), p.proposed_game(), p.proposed_kind(), p.proposed_code(), p.proposed_date()];
    let none = Entry::default();
    html! {
        <ProposedSets>
            <header class={HeadStack {}}>
                <BackLink href={&inbox} label={t.inbox_unmapped_scope_inbox()} />
                <h1 class={PageTitle {}}>{title}</h1>
                <Lede text={p.proposed_lead()} />
                if manage {
                    <Lede text={p.proposed_facts()} />
                }
            </header>
            if let Some(error) = &screen.error {
                <div class={Callout::DANGER} role="alert">
                    <p>{error}</p>
                </div>
            }
            if let Some(creation) = &screen.creation {
                <Outcomes p={p} creation={creation} />
            }
            <Filters t={t} action={&filters}>
                <Search t={t} name={f.search} title={title} value={value(&query.search)} />
                <Pick
                    label={t.scopes_filter_product_domain()}
                    name={f.product_domain}
                    all={t.scopes_filter_all_domains()}
                    options={&domains}
                    value={value(&query.product_domain)}
                />
                <Pick
                    label={t.ssb_ui_page_scope_kind()}
                    name={f.scope_kind}
                    all={p.proposed_all_kinds()}
                    options={&kinds}
                    value={value(&query.scope_kind)}
                />
            </Filters>
            if screen.list_failed {
                <div class={Callout::WARNING} role="status">
                    <p>{p.proposed_list_failed()}</p>
                </div>
            } else if list.items.is_empty() {
                <Empty title={p.proposed_none()} description={empty} />
            } else {
                let body = html! {
                    <Table label={title} head={&head} all={manage.then_some(p)} layout={TableLayout::Stack}>
                        for row in &list.items {
                            <Row p={p} row={row} head={&head} entry={entries.get(&row.proposal_id).unwrap_or(&none)} manage={manage} />
                        }
                    </Table>
                    <Pager p={p} page={list.page} pages={list.pages} previous={previous.as_deref()} next={next.as_deref()} />
                };
                if manage {
                    let bar = Create { entity: title, action: &action, matching: &matching, submit: p.proposed_create() };
                    <BulkRows t={t} p={p} bar={bar.into()} fields={()} more={()}>{body}</BulkRows>
                } else {
                    <Waiting text={&matching} />
                    {body}
                }
            }
        </ProposedSets>
    }
}

/// The page's frame, with its stylesheet.
#[component(css)]
pub fn ProposedSets<C: Render>(children: C) -> impl Render {
    html! { <div class={Page}>{children}</div> }
}

/// What the page is for.
#[component(css = ProposedSets)]
fn Lede<'a>(text: &'a str) -> impl Render {
    html! { <p class={Lead}>{text}</p> }
}

/// How many proposals there are, for a viewer who has no bar to say it.
#[component(css = ProposedSets)]
fn Waiting<'a>(text: &'a str) -> impl Render {
    html! { <p class={Count}>{text}</p> }
}

/// A proposal. For staff who may create it, a fact it lacks is a field, and a fact it has is sent
/// blank to keep the form's lists in step.
#[component(css = ProposedSets)]
fn Row<'a>(p: Pilot, row: &'a Proposal, head: &'a [&'a str; 5], entry: &'a Entry, manage: bool) -> impl Render {
    let f = CreateInput::FIELDS;
    let languages = row.language_editions.join(", ");
    let choose = p.proposed_choose(&row.name).to_string();
    let (code_label, date_label) = (p.proposed_code_of(&row.name).to_string(), p.proposed_date_of(&row.name).to_string());
    html! {
        <tr>
            if manage {
                <td>
                    <PickRow id={&row.proposal_id} label={&choose} checked={entry.chosen} />
                    <input type="hidden" name={f.row} value={&row.proposal_id} form={ids::BULK}>
                </td>
            }
            <td>
                <CellLabel>{head[0]}</CellLabel>
                <div class={Name}>
                    <strong>{&row.name}</strong>
                    if !languages.is_empty() {
                        <span class={Muted}>{&languages}</span>
                    }
                </div>
            </td>
            <td>
                <CellLabel>{head[1]}</CellLabel>
                {&row.product_domain}
            </td>
            <td>
                <CellLabel>{head[2]}</CellLabel>
                {&row.scope_kind}
            </td>
            <td>
                <CellLabel>{head[3]}</CellLabel>
                <Fact
                    known={row.official_set_code.as_deref()}
                    name={f.code}
                    typed={&entry.code}
                    kind="text"
                    label={&code_label}
                    manage={manage}
                />
            </td>
            <td>
                <CellLabel>{head[4]}</CellLabel>
                <Fact
                    known={row.release_date.as_deref()}
                    name={f.date}
                    typed={&entry.date}
                    kind="date"
                    label={&date_label}
                    manage={manage}
                />
            </td>
        </tr>
    }
}

/// A fact of a proposal: the provider's, or a field for the one it left out.
#[component(css = ProposedSets)]
fn Fact<'a>(
    known: Option<&'a str>,
    name: FieldName<String>,
    typed: &'a str,
    kind: &'a str,
    label: &'a str,
    manage: bool,
) -> impl Render {
    html! {
        if let Some(known) = known {
            {known}
            if manage {
                <input type="hidden" name={name} value="" form={ids::BULK}>
            }
        } else if manage {
            <input type={kind} class={Typed} name={name} value={typed} form={ids::BULK} aria-label={label} autocomplete="off">
        } else {
            "\u{2014}"
        }
    }
}

/// What a creation came to: how many sets there are now, the ones that need something first, then
/// the created ones with their sync preview.
#[component(css = ProposedSets)]
fn Outcomes<'a>(p: Pilot, creation: &'a Creation) -> impl Render {
    let (created, stopped): (Vec<&Created>, Vec<&Created>) = creation.items.iter().partition(|item| item.scope().is_some());
    let scopes: Vec<&str> = created.iter().filter_map(|item| item.scope()).collect();
    let hue = match (created.is_empty(), stopped.is_empty()) {
        (_, true) => Callout::SUCCESS,
        (false, false) => Callout::WARNING,
        (true, false) => Callout::DANGER,
    };
    let preview = BatchInput::for_scopes(&scopes);
    let f = BatchInput::FIELDS;
    html! {
        <section class={Part} aria-labelledby="proposed-result">
            <h2 class={PartTitle {}} id="proposed-result">{p.proposed_result()}</h2>
            <div class={hue} role="status">
                if !created.is_empty() {
                    <p>{p.proposed_created_count(created.len())}</p>
                }
                if !stopped.is_empty() {
                    <p>{p.proposed_stopped_count(stopped.len())}</p>
                }
            </div>
            if !stopped.is_empty() {
                <ul class={Items}>
                    for item in &stopped {
                        <Stopped p={p} item={item} />
                    }
                </ul>
            }
            if !created.is_empty() {
                <form method="post" action={SyncBatches::default().href()}>
                    <Carried input={&preview} />
                    <button type="submit" class={outline()} name={f.intent} value="preview">{p.proposed_preview()}</button>
                </form>
                <ul class={Items}>
                    for item in &created {
                        <CreatedSet p={p} item={item} />
                    }
                </ul>
            }
        </section>
    }
}

/// A set that was not created, why, and what to do about it.
#[component(css = ProposedSets)]
fn Stopped<'a>(p: Pilot, item: &'a Created) -> impl Render {
    let (text, tone) = match item.outcome {
        Outcome::NotStarted => (p.proposed_not_started(), Tone::Warning),
        Outcome::Failed => (p.proposed_failed(), Tone::Danger),
        _ => (p.proposed_refused(), Tone::Danger),
    };
    let missing = item.error.as_ref().and_then(|error| error.details.attribute_key.as_deref());
    let why = match (missing, &item.error) {
        (Some("official-set-code"), _) => p.proposed_missing_code(),
        (Some("release-date"), _) => p.proposed_missing_date(),
        (_, Some(error)) => error.message.as_str(),
        (_, None) => p.proposed_send_again(),
    };
    html! {
        <li class={Item}>
            <div class={Line}>
                <strong>{item.title()}</strong>
                <TonePill text={text} tone={tone} />
            </div>
            <p class={Muted}>{why}</p>
            if let Some(error) = &item.error {
                for candidate in &error.details.candidates {
                    <a href={ScopePage::of(&candidate.scope_record_id)}>{&candidate.name}</a>
                }
            }
        </li>
    }
}

/// A set that has a Scope Record now, and what of it still needs a person.
#[component(css = ProposedSets)]
fn CreatedSet<'a>(p: Pilot, item: &'a Created) -> impl Render {
    let id = item.scope().unwrap_or_default();
    let (text, tone) = if item.outcome == Outcome::Created {
        (p.proposed_created(), Tone::Success)
    } else {
        (p.proposed_already_created(), Tone::Neutral)
    };
    let others = item.other_names.join(", ");
    html! {
        <li class={Item}>
            <div class={Line}>
                <a href={ScopePage::of(id)}>{item.title()}</a>
                <TonePill text={text} tone={tone} />
                <span class={Muted}>{p.proposed_sources(item.mappings_accepted)}</span>
            </div>
            for review in &item.mappings_needing_review {
                <p class={Muted}>
                    {&review.provider_key}": "{why_waiting(p, review)}" "
                    <a href={coverage::url::CoveragePage { id, at: Default::default() }}>{p.proposed_review()}</a>
                </p>
            }
            if !others.is_empty() {
                <p class={Muted}>{p.proposed_other_names(&others)}</p>
            }
        </li>
    }
}

/// Why a provider's set was left for a person to accept.
fn why_waiting(p: Pilot, review: &Review) -> &str {
    match review.reason.as_str() {
        "mapped-by-someone-else" => p.proposed_review_someone_else(),
        "matched-by-release-date" => p.proposed_review_release_date(),
        "provider-names-differ" => p.proposed_review_names_differ(),
        "provider-set-differs" => p.proposed_review_set_differs(),
        "provider-set-used-elsewhere" => p.proposed_review_used_elsewhere(),
        other => other,
    }
}

//! Buy labels (Fulfillment's channel postage). Choose ready orders, with any unfinished batch first,
//! then one review: the package count and total first, the funding line, each service's subtotal,
//! why each parcel is not a letter, what cannot get a label and why, and one button that buys them
//! all. Each package's service and price fold under the total, and so do the links to each order's
//! ship-to address, where the seller corrects it before buying.
//! A review of many packages first gets its rates, a few hundred at a time: it says how many have
//! one so far and continues by itself, or with Continue, until it can show the total.
//! Then the batch's progress: how many are bought, how many are waiting, buying, being checked or
//! not bought, each problem once with its next step, the
//! packages that need the seller, and the bought labels folded below. Every action is a form that
//! works without a script; with one, an unfinished batch continues by itself. One column on a
//! phone, with the confirm button kept in reach at the bottom.
//!
//! When the wallet does not cover the batch, the review says how much to add and the button buys only
//! what it covers. Where the account can add funds, Add funds goes there for that amount and comes back
//! to the same review; Review with my new balance asks again here. Weights come from each package's contents; under Package weights the seller may enter
//! what the scale reads, typed or read from a USB scale, one package after another. The weights are
//! fields of the same form as Buy, so Buy always sends what the fields hold and a weight changed
//! since the review asks for a new one. Enter in a weight updates the total. Under each package the
//! seller may choose another service it can be sent with, a field of the same form for the same reason.
//!
//! One more label for an order that has one is reviewed here too, on its own: the review says it
//! is a new purchase, why it is bought, its price and what the sales channel is told, and its one
//! button buys that label. Its reason rides in every form, so a retry or Continue never becomes
//! another purchase. Its batch never continues by itself: one confirmed and never started says that
//! nothing was bought, and the seller buys it, sees its price again once that is old, or drops it.
use corten::{
    i18n::{Currency, Decimal},
    prelude::*,
};
use platform::{
    buttons::{outline, primary},
    callout::Callout,
    heading::{BackLink, HeadRow, HeadStack, PageTitle, PartTitle},
    ui::{
        badge::{Badge, BadgeEmphasis, BadgeTone},
        button::{Button, ButtonSize, ButtonVariant},
        input::Input,
        input_group::Adornment,
        progress::{Progress, ProgressSize, ProgressTone},
        select::Select,
    },
    unit_box::UnitBox,
};

use super::Fold;
use crate::{
    app::url,
    picks::Ready,
    postage::{
        Abilities, Batch, BatchPackage, Choice, Funds as Funding, OrderRef, Package, PostageInput, Preview, Quoting, Screen,
    },
    text::{Pilot, pilot},
};

#[derive(Id)]
pub struct PostagePageId;

/// Cents in US dollars, in the request's locale; the API prices every label in USD.
pub fn dollars(t: Pilot, cents: i64) -> String {
    t.money(Decimal::new(i128::from(cents), 2), Currency::parse("USD").expect("USD")).to_string()
}

/// The service's name as a seller reads it; an unknown one as the API sent it.
fn service(t: Pilot, code: &str) -> String {
    match code {
        "First" => t.postage_first().to_owned(),
        "GroundAdvantage" => t.postage_ground().to_owned(),
        "Priority" => t.postage_priority().to_owned(),
        other => other.to_owned(),
    }
}

/// A package as the seller reads it: its first order, with any orders it also holds.
fn package_name(t: Pilot, package: &Package) -> String {
    let others: Vec<&str> = package.orders.iter().skip(1).map(|order| order.external_order_reference.as_str()).collect();
    if others.is_empty() {
        return package.external_order_reference.clone();
    }
    t.postage_with_orders(pilot::PostageWithOrders { order: &package.external_order_reference, others: others.join(", ") })
        .to_string()
}

/// One line for a reviewed or bought package: its order, service and price.
fn package_line(t: Pilot, order: &str, code: &str, cents: i64) -> String {
    t.postage_package_line(pilot::PostagePackageLine { order, service: service(t, code), price: dollars(t, cents) }).to_string()
}

/// A batch's orders as a seller scans them: up to three by reference, then how many more.
pub(super) fn orders(t: Pilot, references: &[String]) -> String {
    if references.len() <= 3 {
        return t.postage_orders(&references.join(", ")).to_string();
    }
    t.postage_orders_more(pilot::PostageOrdersMore { list: references[..2].join(", "), count: references.len() as u64 - 2 })
        .to_string()
}

fn recovery(t: Pilot, reason: &str, action: &str) -> String {
    t.postage_recovery(pilot::PostageRecovery { reason, action }).to_string()
}

/// Ounces as the seller types them: at most two decimal places, without trailing zeros.
pub fn trim_ounces(value: f64) -> String {
    let text = format!("{value:.2}");
    text.trim_end_matches('0').trim_end_matches('.').to_owned()
}

#[component(css, js)]
pub fn PostagePage<'a>(t: Pilot, input: &'a PostageInput, screen: &'a Screen, can: Abilities) -> impl Patch {
    html! {
        <section id={PostagePageId} class={Page}>
            <header class={HeadRow {}}>
                <div class={HeadStack {}}>
                    <BackLink href={&url::SaleShipments::default().href()} label={t.postage_back()} />
                    <h1 class={PageTitle {}}>{t.postage_title()}</h1>
                </div>
                <a class={outline()} href={url::PostageSettings{saved:None}}>{t.postage_settings_title()}</a>
                if can.buy { <a class={outline()} href={url::ReturnLabel{order:None,number:None}}>{t.postage_return_title()}</a> }
            </header>
            match screen {
                Screen::Choose(choice,can_buy) => { <Choose t={t} input={input} choice={choice} can_buy={*can_buy} /> }
                Screen::Review(preview,notice) => {
                    if let Some(quoting) = &preview.quoting {
                        <Rating t={t} input={input} preview={preview} quoting={quoting} notice={notice.as_deref()} />
                    } else {
                        <Review t={t} preview={preview} notice={notice.as_deref()} can={can} />
                    }
                }
                Screen::Progress(batch) => { <Track t={t} batch={batch} can={can} /> }
                // Another label is only bought by its own button, so its page is opened, not continued.
                Screen::Unconfirmed if !input.another.is_empty() && !input.batch.is_empty() => {
                    <div role="alert" class={Callout::WARNING}><p>{t.postage_another_unconfirmed()}</p></div>
                    <div class={Tools}>
                        <a class={outline()} href={url::Postage{batch:Some(&input.batch)}}>{t.postage_another_check()}</a>
                    </div>
                }
                Screen::Unconfirmed => {
                    <div role="alert" class={Callout::WARNING}><p>{t.postage_unconfirmed()}</p></div>
                    if !input.batch.is_empty() {
                        <form method="post" action={url::Postage{batch:None}} data-patch>
                            <Confirmation input={input} />
                            <button class={primary()} type="submit" name={PostageInput::FIELDS.step} value="buy">
                                {t.postage_continue()}
                            </button>
                        </form>
                    }
                }
                Screen::Undropped => {
                    <div role="alert" class={Callout::WARNING}><p>{t.postage_another_unsettled()}</p></div>
                    <form method="post" action={url::Postage{batch:None}} data-patch>
                        <Confirmation input={input} />
                        <button
                            class={primary()}
                            type="submit"
                            name={PostageInput::FIELDS.step}
                            value={&input.step}
                        >
                            {t.postage_another_try_again()}
                        </button>
                    </form>
                }
                Screen::Unavailable(message) => {
                    <div role="alert" class={Callout::WARNING}><p>{message}</p></div>
                    <a href={url::Postage{batch:None}}>{t.postage_start_over()}</a>
                }
            }
        </section>
    }
}

/// What a step sent again names, whichever step it is: the same orders, attempt and digest.
#[component(css = PostagePage)]
fn Confirmation<'a>(input: &'a PostageInput) -> impl Render {
    let f = PostageInput::FIELDS;
    html! {
        for id in &input.order { <input type="hidden" name={f.order} value={id}> }
        for id in &input.separate { <input type="hidden" name={f.separate} value={id}> }
        for (id, weight) in input.weighed.iter().zip(&input.weight) {
            <input type="hidden" name={f.weighed} value={id}>
            <input type="hidden" name={f.weight} value={weight}>
        }
        if !input.another.is_empty() { <input type="hidden" name={f.another} value={&input.another}> }
        for choice in &input.service { <input type="hidden" name={f.service} value={choice}> }
        <input type="hidden" name={f.batch} value={&input.batch}>
        <input type="hidden" name={f.digest} value={&input.digest}>
    }
}

/// A review still getting rates: how many packages have one, and the same review sent again to
/// continue, by itself after a moment with a script or with Continue without one. The orders, those
/// apart, the weights and the services go with it as they were sent, under the review's attempt.
#[component(css = PostagePage, js = PostagePage)]
fn Rating<'a>(
    t: Pilot,
    input: &'a PostageInput,
    preview: &'a Preview,
    quoting: &'a Quoting,
    notice: Option<&'a str>,
) -> impl Render {
    let f = PostageInput::FIELDS;
    let status =
        t.postage_quoting(pilot::PostageQuoting { quoted: quoting.quoted_count, total: quoting.package_count }).to_string();
    html! {
        if let Some(notice) = notice { <div role="alert" class={Callout::WARNING}><p>{notice}</p></div> }
        <div class={Panel}>
            <strong role="status">{status}</strong>
            <progress
                class={Progress {size:ProgressSize::Md,tone:ProgressTone::Primary}}
                max={quoting.package_count}
                value={quoting.quoted_count}
                aria-label={t.postage_quoting_label()}
            ></progress>
            <p class={Muted}>{t.postage_quoting_help()}</p>
            <form method="post" action={url::Postage{batch:None}} data-patch on:connect={js::resume(target,signal)}>
                <input type="hidden" name={f.batch} value={&preview.attempt}>
                // A kept review is continued by its attempt alone: the API has its orders and weights.
                if input.step == "resume" {
                    <input type="hidden" name={f.step} value="resume">
                } else {
                    for id in &preview.record_ids { <input type="hidden" name={f.order} value={id}> }
                    for id in &preview.separate { <input type="hidden" name={f.separate} value={id}> }
                    for (id, weight) in input.weighed.iter().zip(&input.weight) {
                        <input type="hidden" name={f.weighed} value={id}>
                        <input type="hidden" name={f.weight} value={weight}>
                    }
                    for choice in &input.service { <input type="hidden" name={f.service} value={choice}> }
                    if let Some(another) = &preview.another {
                        <input type="hidden" name={f.another} value={&another.reason}>
                    }
                    <input type="hidden" name={f.quoting} value="1">
                    <input type="hidden" name={f.step} value="review">
                }
                <button class={primary()} type="submit">
                    {t.postage_continue()}
                </button>
            </form>
        </div>
        <a href={url::Postage{batch:None}}>{t.postage_change()}</a>
    }
}

/// The review's confirmation form. Reviewing again after adding funds submits it too, so the
/// weights in its fields go with it, edited or not.
#[derive(Id, Clone, Copy)]
struct ReviewFormId;

/// The weights and services the seller chose for these packages, sent again as they were.
#[component(css = PostagePage)]
fn Kept<'a>(packages: Vec<&'a Package>) -> impl Render {
    let f = PostageInput::FIELDS;
    let weighed: Vec<(&String, String)> = packages
        .iter()
        .filter(|package| package.weighed)
        .filter_map(|package| Some((&package.record_id, trim_ounces(package.weight_ounces?))))
        .collect();
    html! {
        for (id, weight) in &weighed {
            <input type="hidden" name={f.weighed} value={*id}>
            <input type="hidden" name={f.weight} value={weight}>
        }
        for package in packages.iter().filter(|package| package.chosen) {
            <input type="hidden" name={f.service} value={choice(package, &package.service)}>
        }
    }
}

#[component(css = PostagePage)]
fn Choose<'a>(t: Pilot, input: &'a PostageInput, choice: &'a Choice, can_buy: bool) -> impl Render {
    let f = PostageInput::FIELDS;
    let ready: &Ready = &choice.ready;
    // Orders chosen on earlier pages stay chosen; this page's own boxes decide the rest.
    let carried: Vec<&String> =
        input.order.iter().filter(|id| !ready.items.iter().any(|order| &order.record_id == *id)).collect();
    html! {
        if !choice.unfinished.is_empty() {
            <section class={Panel}>
                <h2 class={PartTitle {}}>{t.postage_unfinished(choice.unfinished.len() as u64)}</h2>
                for batch in &choice.unfinished {
                    <div class={Row}>
                        <strong>{orders(t, &batch.orders)}</strong>
                        <span>
                            {t.postage_progress(pilot::PostageProgress{bought:batch.bought_count,total:batch.package_count}).to_string()}
                        </span>
                        if batch.checking_count > 0 {
                            <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>
                                {t.postage_checking_count(batch.checking_count)}
                            </span>
                        }
                        <div class={Tools}>
                            if can_buy && batch.to_ship_count > 0 {
                                <a
                                    href={url::PostageDocuments{batch:Some(&batch.attempt),format:None}.at(super::batch_documents_page::ShipPackagesId)}
                                >
                                    {t.postage_to_ship(batch.to_ship_count)}
                                </a>
                            }
                            <a href={url::Postage{batch:Some(&batch.attempt)}}>{t.postage_open_batch()}</a>
                        </div>
                    </div>
                }
            </section>
        }
        <form method="post" action={url::Postage{batch:None}} class={Panel}>
            <h2 class={PartTitle {}}>{t.postage_ready(&ready.order_count.to_string())}</h2>
            <p class={Muted}>{t.postage_scope()}</p>
            for id in &carried { <input type="hidden" name={f.order} value={*id}> }
            if !carried.is_empty() { <p class={Muted}>{t.postage_carried(carried.len() as u64)}</p> }
            if ready.items.is_empty() && carried.is_empty() {
                <p>{t.postage_empty()}</p>
            } else {
                <p class={Muted}>{t.postage_choose()}</p>
                for order in &ready.items {
                    <label class={Choice}>
                        <input type="checkbox" name={f.order} value={&order.record_id} checked>
                        <span>{t.postage_order(&order.external_order_reference)}</span>
                    </label>
                }
                if can_buy {
                    <div class={Confirm}>
                        <button
                            class={primary()}
                            type="submit"
                            name={f.step}
                            value="review"
                        >
                            {t.postage_review()}
                        </button>
                        if let Some(next) = &ready.next_cursor {
                            <input type="hidden" name={f.cursor} value={next}>
                            <button
                                class={outline()}
                                type="submit"
                                name={f.step}
                                value="more"
                            >
                                {t.postage_more_orders()}
                            </button>
                        }
                    </div>
                } else {
                    <p class={Callout::WARNING}>{t.postage_ask_owner()}</p>
                }
            }
        </form>
    }
}

#[component(css = PostagePage, js = PostagePage)]
fn Review<'a>(t: Pilot, preview: &'a Preview, notice: Option<&'a str>, can: Abilities) -> impl Render {
    let f = PostageInput::FIELDS;
    let total = dollars(t, preview.total_cents);
    // One more label for an order that has one is named as that, with the order and its price.
    let another = preview.another.as_ref();
    let headline = match (another, preview.packages.first()) {
        (Some(_), Some(package)) => t
            .postage_another_headline(pilot::PostageAnotherHeadline { order: &package.external_order_reference, total: &total })
            .to_string(),
        (Some(_), None) => t.postage_another_title().to_owned(),
        _ => t.postage_headline(pilot::PostageHeadline { count: preview.package_count, total: &total }).to_string(),
    };
    // The button says exactly what it buys: every package, or only those the wallet covers.
    let short = preview.funding.covers_count.zip(preview.funding.shortfall_cents);
    let (count, cost) = match (short, preview.funding.covers_cents) {
        (Some((covered, _)), Some(cents)) => (covered, dollars(t, cents)),
        _ => (preview.package_count, total.clone()),
    };
    let buy = if another.is_some() {
        t.postage_another_buy(&cost).to_string()
    } else {
        t.postage_buy(pilot::PostageBuy { count, total: &cost }).to_string()
    };
    let excluded = t.postage_excluded(preview.excluded.len() as u64).to_string();
    let notes: Vec<&String> = preview.packages.iter().flat_map(|package| package.notes.iter()).collect();
    let combined: Vec<&Package> = preview.packages.iter().filter(|package| package.combined).collect();
    let funding = match (preview.funding.kind.as_str(), preview.funding.balance_after_cents) {
        _ if preview.packages.is_empty() && another.is_some() => None,
        ("test", _) => Some(t.postage_test_funding().to_owned()),
        ("wallet", Some(after)) if after >= 0 => Some(t.postage_balance_after(&dollars(t, after)).to_string()),
        _ => None,
    };
    // Every order whose address the seller can check or correct before buying.
    let addressed: Vec<&OrderRef> = preview
        .packages
        .iter()
        .flat_map(|package| package.orders.iter())
        .filter(|order| order.can_correct_address && !order.record_id.is_empty())
        .collect();
    let choices = preview.packages.iter().any(|package| package.service_choices.len() > 1);
    let weighed = preview.packages.iter().filter(|package| package.weighed).count() as u64;
    let weights = if weighed > 0 {
        t.postage_weighed(pilot::PostageWeighed { weighed, total: preview.package_count }).to_string()
    } else {
        t.postage_weights_contents().to_owned()
    };
    html! {
        if let Some(notice) = notice { <div role="alert" class={Callout::WARNING}><p>{notice}</p></div> }
        if let Some((covered, shortfall)) = short {
            <div role="alert" class={(Callout::WARNING, Funds)}>
                <p>
                    {t.postage_covers_prompt(pilot::PostageCoversPrompt{covered,total:preview.package_count,amount:dollars(t,shortfall)})}
                </p>
                if can.funds == Funding::AskOwner { <p class={Muted}>{t.postage_funds_ask()}</p> }
                <div class={Actions}>
                    // First of the form's buttons, so Enter in a weight reviews again, never leaves.
                    <button
                        class={outline()}
                        type="submit"
                        form={ReviewFormId}
                        name={f.step}
                        value="review"
                    >
                        {t.postage_funds_again()}
                    </button>
                    if can.funds == Funding::Offered {
                        <button
                            class={Button {variant:ButtonVariant::Primary,size:ButtonSize::Md}}
                            type="submit"
                            form={ReviewFormId}
                            name={f.step}
                            value="funds"
                        >
                            {t.add_funds_link()}
                        </button>
                    }
                </div>
            </div>
        }
        <form id={ReviewFormId} method="post" action={url::Postage{batch:None}} data-patch class={Panel}>
            <h2 class={PartTitle {}} role="status">{headline}</h2>
            if let Some(another) = another {
                if !preview.packages.is_empty() {
                    <p>
                        {if another.reason == "replacement" {
                            t.postage_another_why_replacement()
                        } else {
                            t.postage_another_why_box()
                        }}
                    </p>
                }
                if !another.notes.is_empty() {
                    <ul class={Lines}>
                        for note in &another.notes { <li>{note}</li> }
                    </ul>
                }
            }
            if let Some(funding) = funding { <p>{funding}</p> }
            if preview.combined_package_count > 0 {
                <p>
                    {t.postage_combined(pilot::PostageCombined{count:preview.combined_package_count,orders:preview.combined_order_count})}
                </p>
            }
            <ul class={Lines}>
                for line in &preview.by_service {
                    <li>
                        {t.postage_service_line(pilot::PostageServiceLine{service:service(t,&line.service),count:line.count,total:dollars(t,line.total_cents)}).to_string()}
                    </li>
                }
            </ul>
            if !notes.is_empty() {
                <ul class={Lines}>
                    for note in &notes { <li>{*note}</li> }
                </ul>
            }
            if !preview.packages.is_empty() {
                // First of the form's buttons, so Enter in a weight updates the total, never buys.
                <Fold title={t.postage_weigh()} note={Some(weights.as_str())} open={weighed > 0}>
                    <div class={Weigh}>
                        <p class={Muted}>{t.postage_weigh_help()}</p>
                        <button
                            class={Button {variant:ButtonVariant::Outline,size:ButtonSize::Sm}}
                            type="button"
                            hidden
                            on:connect={js::offerScale(target, f.weight.as_str())}
                            on:click={js::readScale(event, f.weight.as_str())}
                        >
                            {t.postage_scale()}
                        </button>
                        for package in &preview.packages {
                            <WeighRow t={t} package={package} />
                        }
                        <div class={Confirm}>
                            <button
                                class={outline()}
                                type="submit"
                                name={f.step}
                                value="review"
                            >
                                {t.postage_weigh_update()}
                            </button>
                        </div>
                    </div>
                </Fold>
            }
            if !combined.is_empty() {
                <Fold title={t.postage_combined_packages()} note={None} open={false}>
                    <ul class={Lines}>
                        for package in &combined {
                            <li class={Together}>
                                <span>{together(t, package)}</span>
                                <button
                                    class={Button {variant:ButtonVariant::Outline,size:ButtonSize::Sm}}
                                    type="submit"
                                    name={f.split}
                                    value={&package.record_id}
                                >
                                    {t.postage_ship_separately()}
                                </button>
                            </li>
                        }
                    </ul>
                </Fold>
            }
            if !preview.packages.is_empty() {
                <Fold
                    title={if choices { t.postage_packages_services() } else { t.postage_packages() }}
                    note={None}
                    open={preview.packages.iter().any(|package| package.chosen)}
                >
                    <div class={Weigh}>
                        if choices { <p class={Muted}>{t.postage_service_help()}</p> }
                        <ul class={Lines}>
                            for package in &preview.packages { <ServiceRow t={t} package={package} /> }
                        </ul>
                        if choices {
                            <div class={Actions}>
                                <button class={outline()} type="submit" name={f.step} value="review">
                                    {t.postage_weigh_update()}
                                </button>
                            </div>
                        }
                    </div>
                </Fold>
            }
            if !addressed.is_empty() {
                <Fold title={t.postage_address_orders()} note={None} open={false}>
                    <ul class={Lines}>
                        for order in &addressed {
                            <li>
                                <a href={url::PostageAddress{order:Some(&order.record_id),saved:None}}>
                                    if order.address_corrected {
                                        {t.postage_address_order_corrected(&order.external_order_reference)}
                                    } else {
                                        {t.postage_order(&order.external_order_reference)}
                                    }
                                </a>
                            </li>
                        }
                    </ul>
                </Fold>
            }
            for id in &preview.record_ids { <input type="hidden" name={f.order} value={id}> }
            for id in &preview.separate { <input type="hidden" name={f.separate} value={id}> }
            if let Some(another) = another { <input type="hidden" name={f.another} value={&another.reason}> }
            <input type="hidden" name={f.batch} value={&preview.attempt}>
            <input type="hidden" name={f.digest} value={&preview.digest}>
            if let Some(blocker) = &preview.blocker {
                <p class={Callout::WARNING}>{recovery(t,&blocker.reason,&blocker.next_action)}</p>
            } else if preview.can_buy {
                <div class={Confirm}>
                    <button
                        class={primary()}
                        type="submit"
                        name={f.step}
                        value="buy"
                    >
                        {buy}
                    </button>
                </div>
            }
        </form>
        if !preview.excluded.is_empty() {
            <section class={Panel}>
                <h2 class={PartTitle {}}>{excluded}</h2>
                for exclusion in &preview.excluded {
                    <div class={Callout::WARNING}>
                        <strong>{t.postage_order(&exclusion.external_order_reference)}</strong>
                        <p>{recovery(t,&exclusion.reason,&exclusion.next_action)}</p>
                        if exclusion.can_correct_address && !exclusion.record_id.is_empty() {
                            <a href={url::PostageAddress{order:Some(&exclusion.record_id),saved:None}}>
                                if exclusion.code == "address-changed" || exclusion.code == "address-expired" {
                                    {t.postage_address_choose()}
                                } else {
                                    {t.postage_address_fix()}
                                }
                            </a>
                        }
                    </div>
                }
            </section>
        }
        if another.is_none() { <a href={url::Postage{batch:None}}>{t.postage_change()}</a> }
    }
}

/// A package's service as the form sends it.
fn choice(package: &Package, service: &str) -> String {
    format!("{}:{service}", package.record_id)
}

/// One package's service and price, and the other services it can be sent with. The first option
/// sends it as planned; a service the seller chose stays chosen even once the plan names it too.
#[component(css = PostagePage)]
fn ServiceRow<'a>(t: Pilot, package: &'a Package) -> impl Render {
    let f = PostageInput::FIELDS;
    let name = package_name(t, package);
    let planned = package.planned_service.as_deref().unwrap_or(&package.service);
    let chosen = |code: &str| package.chosen && package.service == code;
    let others: Vec<&str> =
        package.service_choices.iter().map(String::as_str).filter(|code| *code != planned || chosen(code)).collect();
    html! {
        <li class={Together}>
            <span>{package_line(t, &name, &package.service, package.amount_cents)}</span>
            if package.service_choices.len() > 1 {
                <select class={Select {}} name={f.service} aria-label={t.postage_service_label(&name)}>
                    <option value="" selected={!package.chosen}>{t.postage_service_planned(&service(t, planned))}</option>
                    for code in &others {
                        <option value={choice(package, code)} selected={chosen(code)}>{service(t, code)}</option>
                    }
                </select>
            }
        </li>
    }
}

/// One package's weight: blank for what its contents weigh, which shows beside it, or what the
/// seller entered. Enter moves to the next package, so a scale that types can weigh them in turn.
#[component(css = PostagePage, js = PostagePage)]
fn WeighRow<'a>(t: Pilot, package: &'a Package) -> impl Render {
    let f = PostageInput::FIELDS;
    let name = package_name(t, package);
    let value = if package.weighed { package.weight_ounces.map(trim_ounces).unwrap_or_default() } else { String::new() };
    let source = match (package.weighed, package.weight_ounces) {
        (true, _) => t.postage_weight_yours().to_owned(),
        (false, Some(weight)) => t.postage_weight_contents(&trim_ounces(weight)).to_string(),
        (false, None) => String::new(),
    };
    let placeholder = package.weight_ounces.filter(|_| !package.weighed).map(trim_ounces).unwrap_or_default();
    html! {
        <label class={WeightRow}>
            <span>{t.postage_order(&name)}</span>
            <input type="hidden" name={f.weighed} value={&package.record_id}>
            <span class={(UnitBox {}, WeightField)}>
                <input
                    class={Input {}}
                    type="text"
                    inputmode="decimal"
                    autocomplete="off"
                    name={f.weight}
                    value={value}
                    placeholder={placeholder}
                    aria-label={t.postage_weight_label(&name)}
                    on:keydown={js::advance(event, f.weight.as_str())}
                >
                <Adornment>{t.postage_ounces()}</Adornment>
            </span>
            <span class={Muted}>{source}</span>
        </label>
    }
}

#[component(css = PostagePage, js = PostagePage)]
fn Track<'a>(t: Pilot, batch: &'a Batch, can: Abilities) -> impl Render {
    let f = PostageInput::FIELDS;
    // Another label confirmed and never started: whether its price still holds. Its one package is
    // neither bought nor being bought, whatever is on record, so only that is said of it.
    let unstarted = batch.another.as_ref().and_then(|another| another.unstarted.as_deref());
    let (attention, bought): (Vec<&BatchPackage>, Vec<&BatchPackage>) = batch
        .packages
        .iter()
        .filter(|package| package.state != "waiting" && unstarted.is_none())
        .partition(|package| package.state != "bought");
    let retry: Vec<&BatchPackage> = batch.packages.iter().filter(|package| package.state == "not-bought").collect();
    // A package not bought is reviewed again with every order it held, and any of them the seller
    // chose to ship on their own stays that way.
    let retry_orders: Vec<&str> = retry.iter().flat_map(|package| members(&package.package)).collect();
    let retry_apart: Vec<&String> = batch.separate.iter().filter(|id| retry_orders.contains(&id.as_str())).collect();
    let all = batch.done && batch.bought_count == batch.package_count;
    let status = if all {
        t.postage_all(batch.package_count).to_string()
    } else {
        t.postage_progress(pilot::PostageProgress { bought: batch.bought_count, total: batch.package_count }).to_string()
    };
    let notices: Vec<String> = batch
        .notices
        .iter()
        .filter(|notice| notice.code != "funding-insufficient")
        .map(|notice| match &notice.next_action {
            Some(action) => recovery(t, &notice.message, action),
            None => notice.message.clone(),
        })
        .collect();
    let funding = batch.notices.iter().find(|notice| notice.code == "funding-insufficient");
    let rest = if batch.another.is_some() {
        t.postage_another_redo().to_owned()
    } else {
        t.postage_review_rest(retry.len() as u64).to_string()
    };
    let labels = t.postage_labels(&bought.len().to_string()).to_string();
    // Beside the bar, how the rest of the batch stands, so a long batch reads without a script.
    let counts: Vec<String> = [
        ("waiting", batch.waiting_count),
        ("buying", batch.buying_count),
        ("checking", batch.checking_count),
        ("not-bought", batch.not_bought_count),
    ]
    .into_iter()
    .filter(|(_, count)| *count > 0)
    .map(|(code, count)| t.postage_state_count(pilot::PostageStateCount { state: &state(t, code), count }).to_string())
    .collect();
    let tone = if all {
        ProgressTone::Success
    } else if batch.done {
        ProgressTone::Warning
    } else {
        ProgressTone::Primary
    };
    html! {
        <div class={Panel}>
            if unstarted.is_some() {
                <strong role="status">{t.postage_another_unstarted()}</strong>
            } else {
                <strong role="status">{status}</strong>
                <progress
                    class={Progress {size:ProgressSize::Md,tone}}
                    max={batch.package_count}
                    value={batch.bought_count}
                    aria-label={t.postage_progress_label()}
                ></progress>
                if !counts.is_empty() {
                    <ul class={Counts}>
                        for count in &counts { <li>{count}</li> }
                    </ul>
                }
            }
            if batch.paid_cents > 0 { <span>{t.postage_paid(&dollars(t, batch.paid_cents))}</span> }
            if let Some(another) = &batch.another {
                <p>
                    {if another.reason == "replacement" {
                        t.postage_another_batch_replacement()
                    } else {
                        t.postage_another_batch_box()
                    }}
                </p>
                if all && another.reason == "replacement" { <p class={Muted}>{t.postage_another_void_first()}</p> }
            }
            if let Some(price) = unstarted {
                <Unstarted t={t} batch={batch} current={price == "current"} can_buy={can.buy} />
            } else if !batch.done && batch.another.is_some() {
                <p class={Muted}>{t.postage_another_buying()}</p>
                if let Some(package) = batch.packages.first().filter(|_| can.buy) {
                    // Checking never buys one that did not start. It charges a label whose request
                    // stopped right after it was bought.
                    <Check batch={batch} package={package} label={t.postage_another_check()} />
                } else {
                    <div class={Tools}>
                        <a class={outline()} href={url::Postage{batch:Some(&batch.attempt)}}>{t.postage_another_check()}</a>
                    </div>
                }
            } else if !batch.done {
                <p class={Muted}>{t.postage_buying()}</p>
                <form method="post" action={url::Postage{batch:None}} data-patch on:connect={js::resume(target,signal)}>
                    for id in &batch.record_ids { <input type="hidden" name={f.order} value={id}> }
                    for id in &batch.separate { <input type="hidden" name={f.separate} value={id}> }
                    <input type="hidden" name={f.batch} value={&batch.attempt}>
                    <input type="hidden" name={f.digest} value={&batch.digest}>
                    <input type="hidden" name={f.step} value="buy">
                    <button class={primary()} type="submit">
                        {t.postage_continue()}
                    </button>
                </form>
            }
        </div>
        for notice in &notices {
            <div role="alert" class={Callout::WARNING}><p>{notice}</p></div>
        }
        if let Some(notice) = funding {
            <div role="alert" class={(Callout::WARNING, Funds)}>
                <p>{recovery(t, &notice.message, notice.next_action.as_deref().unwrap_or_default())}</p>
                if can.funds == Funding::AskOwner { <p class={Muted}>{t.postage_funds_ask()}</p> }
                if can.funds == Funding::Offered {
                    <div class={Actions}>
                        <a
                            class={Button {variant:ButtonVariant::Primary,size:ButtonSize::Md}}
                            href={url::AddFunds{place:crate::add_funds::Place{labels:Some(batch.attempt.clone()),..Default::default()}}}
                        >
                            {t.add_funds_link()}
                        </a>
                    </div>
                }
            </div>
        }
        if !attention.is_empty() {
            <section class={Panel}>
                for package in attention {
                    <div class={Row}>
                        <strong>{t.postage_order(&package_name(t, &package.package))}</strong>
                        <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>
                            {state(t, &package.state)}
                        </span>
                        if let Some(message) = &package.message { <p>{message}</p> }
                        if package.state == "checking" {
                            <Check batch={batch} package={package} label={t.postage_check()} />
                            if let Some((reference, draft)) = can.support.then(||help(t,&package.package)).flatten() {
                                <a href={&draft}>{t.postage_support(reference)}</a>
                            }
                        } else if let Some(action) = &package.next_action {
                            <p class={Muted}>{action}</p>
                        }
                    </div>
                }
            </section>
        }
        // Seeing another label's price again closes its old purchase first, which only a buyer may do.
        if batch.done && !retry.is_empty() && (batch.another.is_none() || can.buy) {
            <form method="post" action={url::Postage{batch:None}} data-patch>
                for id in &retry_orders { <input type="hidden" name={f.order} value={*id}> }
                for id in &retry_apart { <input type="hidden" name={f.separate} value={*id}> }
                <Kept packages={retry.iter().map(|package| &package.package).collect()} />
                // One more label not bought is reviewed again as that, never as a first label, and only
                // once its old purchase has closed: until then nothing is bought in its place.
                if let Some(another) = &batch.another {
                    <input type="hidden" name={f.another} value={&another.reason}>
                    <input type="hidden" name={f.batch} value={&batch.attempt}>
                    <input type="hidden" name={f.digest} value={&batch.digest}>
                }
                <input type="hidden" name={f.step} value={if batch.another.is_some() { "redo" } else { "review" }}>
                <button class={outline()} type="submit">
                    {rest}
                </button>
            </form>
        }
        if !bought.is_empty() {
            <Fold title={&labels} note={None} open={all}>
                <ul class={Lines}>
                    for package in bought {
                        <li>
                            <span>
                                {package_line(t,&package_name(t,&package.package),&package.package.service,package.package.amount_cents)}
                            </span>
                            if let Some(tracking) = &package.tracking_identifier {
                                <span class={Muted}>{t.postage_tracking(tracking)}</span>
                            }
                            if let Some(href) = &package.label_url {
                                <a href={href} target="_blank" rel="noopener">{t.postage_open_label()}</a>
                            }
                        </li>
                    }
                </ul>
            </Fold>
        }
        <div class={Tools}>
            if batch.bought_count > 0 {
                <a
                    class={primary()}
                    href={url::PostageDocuments{batch:Some(&batch.attempt),format:None}}
                >
                    {t.postage_documents()}
                </a>
            }
            <a href={url::Postage{batch:Some(&batch.attempt)}}>{t.postage_link()}</a>
            <a href={url::Postage{batch:None}}>{t.postage_start_over()}</a>
        </div>
    }
}

/// Asks how one package's purchase stands.
#[component(css = PostagePage)]
fn Check<'a>(batch: &'a Batch, package: &'a BatchPackage, label: &'a str) -> impl Render {
    let f = PostageInput::FIELDS;
    html! {
        <form method="post" action={url::Postage{batch:None}} data-patch>
            for id in &batch.record_ids { <input type="hidden" name={f.order} value={id}> }
            if let Some(another) = &batch.another { <input type="hidden" name={f.another} value={&another.reason}> }
            <input type="hidden" name={f.batch} value={&batch.attempt}>
            <input type="hidden" name={f.digest} value={&batch.digest}>
            <input type="hidden" name={f.record} value={&package.package.record_id}>
            <input type="hidden" name={f.step} value="check">
            <button class={outline()} type="submit">{label}</button>
        </form>
    }
}

/// Another label that was confirmed and never started: buy it at the price confirmed while that
/// holds, see its price again once it is old, or drop it. Nothing here continues by itself.
#[component(css = PostagePage)]
fn Unstarted<'a>(t: Pilot, batch: &'a Batch, current: bool, can_buy: bool) -> impl Render {
    let f = PostageInput::FIELDS;
    let price = dollars(t, batch.packages.iter().map(|package| package.package.amount_cents).sum());
    html! {
        <p>
            {if current { t.postage_another_unstarted_current() } else { t.postage_another_unstarted_expired() }}
        </p>
        if can_buy {
            <form method="post" action={url::Postage{batch:None}} data-patch class={Tools}>
                for id in &batch.record_ids { <input type="hidden" name={f.order} value={id}> }
                if let Some(another) = &batch.another {
                    <input type="hidden" name={f.another} value={&another.reason}>
                }
                <input type="hidden" name={f.batch} value={&batch.attempt}>
                <input type="hidden" name={f.digest} value={&batch.digest}>
                if current {
                    <button class={primary()} type="submit" name={f.step} value="buy">
                        {t.postage_another_buy(&price)}
                    </button>
                } else {
                    // The weight and service the seller chose are kept for the new review.
                    <Kept packages={batch.packages.iter().map(|package| &package.package).collect()} />
                    <button class={primary()} type="submit" name={f.step} value="redo">
                        {t.postage_another_redo()}
                    </button>
                }
                <button class={outline()} type="submit" name={f.step} value="drop">
                    {t.postage_another_drop()}
                </button>
            </form>
        }
    }
}

/// Which orders a combined package holds, as one sentence.
fn together(t: Pilot, package: &Package) -> String {
    let list: Vec<&str> = package.orders.iter().map(|order| order.external_order_reference.as_str()).collect();
    t.postage_ships_together(&list.join(", ")).to_string()
}

/// A draft email to support about a label that stays unconfirmed: checking never ends by itself.
/// A combined package is asked about by its first order, whose label it is.
/// Every order a package holds, by id, the first one first.
fn members(package: &Package) -> Vec<&str> {
    let ids: Vec<&str> = package.orders.iter().map(|order| order.record_id.as_str()).filter(|id| !id.is_empty()).collect();
    if ids.is_empty() { vec![package.record_id.as_str()] } else { ids }
}

fn help(t: Pilot, package: &Package) -> Option<(&str, String)> {
    let reference =
        package.orders.first().map_or(package.external_order_reference.as_str(), |order| &order.external_order_reference);
    Some((reference, super::pick_page::support_mailto(reference, &t.postage_mail_subject(reference).to_string())?))
}

fn state(t: Pilot, code: &str) -> String {
    match code {
        "bought" => t.postage_state_bought(),
        "buying" => t.postage_state_buying(),
        "checking" => t.postage_state_checking(),
        "not-bought" => t.postage_state_not_bought(),
        _ => t.postage_state_waiting(),
    }
    .to_owned()
}

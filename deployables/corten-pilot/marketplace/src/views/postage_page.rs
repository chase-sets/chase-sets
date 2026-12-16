//! Buy labels (Fulfillment's channel postage). Choose ready orders, with any unfinished batch first,
//! then one review: the package count and total first, the funding line, each service's subtotal,
//! why each parcel is not a letter, what cannot get a label and why, and one button that buys them
//! all. Each package's service and price fold under the total.
//! Then the batch's progress: how many are bought, each problem once with its next step, the
//! packages that need the seller, and the bought labels folded below. Every action is a form that
//! works without a script; with one, an unfinished batch continues by itself. One column on a
//! phone, with the confirm button kept in reach at the bottom.
use corten::{
    i18n::{Currency, Decimal},
    prelude::*,
};
use platform::ui::{
    button::{Button, ButtonSize, ButtonVariant},
    progress::{Progress, ProgressSize, ProgressTone},
};

use crate::{
    app::url,
    picks::Ready,
    postage::{Batch, BatchPackage, Choice, Package, PostageInput, Preview, Screen},
    text::{Pilot, pilot},
};

#[derive(Id)]
pub struct PostagePageId;

/// Cents in US dollars, in the request's locale; the API prices every label in USD.
fn dollars(t: Pilot, cents: i64) -> String {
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
fn orders(t: Pilot, references: &[String]) -> String {
    if references.len() <= 3 {
        return t.postage_orders(&references.join(", ")).to_string();
    }
    t.postage_orders_more(pilot::PostageOrdersMore { list: references[..2].join(", "), count: references.len() as u64 - 2 })
        .to_string()
}

fn recovery(t: Pilot, reason: &str, action: &str) -> String {
    t.postage_recovery(pilot::PostageRecovery { reason, action }).to_string()
}

#[component(css, js)]
pub fn PostagePage<'a>(t: Pilot, input: &'a PostageInput, screen: &'a Screen, support: bool) -> impl Patch {
    html! {
        <section id={PostagePageId} class={Page}>
            <div class={Tools}><a href={url::SaleShipments::default()}>{t.postage_back()}</a></div>
            <h1 class={Title}>{t.postage_title()}</h1>
            match screen {
                Screen::Choose(choice,can_buy) => { <Choose t={t} input={input} choice={choice} can_buy={*can_buy} /> }
                Screen::Review(preview,notice) => { <Review t={t} preview={preview} notice={notice.as_deref()} /> }
                Screen::Progress(batch) => { <Track t={t} batch={batch} support={support} /> }
                Screen::Unconfirmed => {
                    <div role="alert" class={Warning}><p>{t.postage_unconfirmed()}</p></div>
                    if !input.batch.is_empty() {
                        <form method="post" action={url::Postage{batch:None}} data-patch>
                            <Confirmation input={input} />
                            <button class={Button {variant:ButtonVariant::Primary,size:ButtonSize::Md}} type="submit">
                                {t.postage_continue()}
                            </button>
                        </form>
                    }
                }
                Screen::Unavailable(message) => {
                    <div role="alert" class={Warning}><p>{message}</p></div>
                    <a href={url::Postage{batch:None}}>{t.postage_start_over()}</a>
                }
            }
        </section>
    }
}

/// The confirmation a Continue or Check label resends: the same orders, attempt and digest.
#[component(css = PostagePage)]
fn Confirmation<'a>(input: &'a PostageInput) -> impl Render {
    let f = PostageInput::FIELDS;
    html! {
        for id in &input.order { <input type="hidden" name={f.order} value={id}> }
        for id in &input.separate { <input type="hidden" name={f.separate} value={id}> }
        <input type="hidden" name={f.batch} value={&input.batch}>
        <input type="hidden" name={f.digest} value={&input.digest}>
        <input type="hidden" name={f.step} value="buy">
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
                <h2>{t.postage_unfinished(choice.unfinished.len() as u64)}</h2>
                for batch in &choice.unfinished {
                    <div class={Row}>
                        <strong>{orders(t, &batch.orders)}</strong>
                        <span>
                            {t.postage_progress(pilot::PostageProgress{bought:batch.bought_count,total:batch.package_count}).to_string()}
                        </span>
                        if batch.checking_count > 0 {
                            <span class={Badge}>{t.postage_checking_count(batch.checking_count)}</span>
                        }
                        <a href={url::Postage{batch:Some(&batch.attempt)}}>{t.postage_open_batch()}</a>
                    </div>
                }
            </section>
        }
        <form method="post" action={url::Postage{batch:None}} class={Panel}>
            <h2>{t.postage_ready(&ready.order_count.to_string())}</h2>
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
                            class={Button {variant:ButtonVariant::Primary,size:ButtonSize::Md}}
                            type="submit"
                            name={f.step}
                            value="review"
                        >
                            {t.postage_review()}
                        </button>
                        if let Some(next) = &ready.next_cursor {
                            <input type="hidden" name={f.cursor} value={next}>
                            <button
                                class={Button {variant:ButtonVariant::Secondary,size:ButtonSize::Md}}
                                type="submit"
                                name={f.step}
                                value="more"
                            >
                                {t.postage_more_orders()}
                            </button>
                        }
                    </div>
                } else {
                    <p class={Warning}>{t.postage_ask_owner()}</p>
                }
            }
        </form>
    }
}

#[component(css = PostagePage)]
fn Review<'a>(t: Pilot, preview: &'a Preview, notice: Option<&'a str>) -> impl Render {
    let f = PostageInput::FIELDS;
    let total = dollars(t, preview.total_cents);
    let headline = t.postage_headline(pilot::PostageHeadline { count: preview.package_count, total: &total }).to_string();
    let buy = t.postage_buy(pilot::PostageBuy { count: preview.package_count, total: &total }).to_string();
    let excluded = t.postage_excluded(preview.excluded.len() as u64).to_string();
    let notes: Vec<&String> = preview.packages.iter().flat_map(|package| package.notes.iter()).collect();
    let combined: Vec<&Package> = preview.packages.iter().filter(|package| package.combined).collect();
    let funding = match (preview.funding.kind.as_str(), preview.funding.balance_after_cents) {
        ("test", _) => Some(t.postage_test_funding().to_owned()),
        ("wallet", Some(after)) if after >= 0 => Some(t.postage_balance_after(&dollars(t, after)).to_string()),
        _ => None,
    };
    html! {
        if let Some(notice) = notice { <div role="alert" class={Warning}><p>{notice}</p></div> }
        <form method="post" action={url::Postage{batch:None}} data-patch class={Panel}>
            <h2 role="status">{headline}</h2>
            if let Some(funding) = funding { <p>{funding}</p> }
            if let Some(covered) = preview.funding.covers_count {
                <p class={Warning}>
                    {t.postage_covers(pilot::PostageCovers{covered,total:preview.package_count})}
                </p>
            }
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
            if !combined.is_empty() {
                <details class={Packages}>
                    <summary>{t.postage_combined_packages()}</summary>
                    <ul class={Lines}>
                        for package in &combined {
                            <li class={Together}>
                                <span>{together(t, package)}</span>
                                <button
                                    class={Button {variant:ButtonVariant::Secondary,size:ButtonSize::Sm}}
                                    type="submit"
                                    name={f.split}
                                    value={&package.record_id}
                                >
                                    {t.postage_ship_separately()}
                                </button>
                            </li>
                        }
                    </ul>
                </details>
            }
            if !preview.packages.is_empty() {
                <details class={Packages}>
                    <summary>{t.postage_packages()}</summary>
                    <ul class={Lines}>
                        for package in &preview.packages {
                            <li>
                                {package_line(t,&package_name(t,package),&package.service,package.amount_cents)}
                            </li>
                        }
                    </ul>
                </details>
            }
            for id in &preview.record_ids { <input type="hidden" name={f.order} value={id}> }
            for id in &preview.separate { <input type="hidden" name={f.separate} value={id}> }
            <input type="hidden" name={f.batch} value={&preview.attempt}>
            <input type="hidden" name={f.digest} value={&preview.digest}>
            <input type="hidden" name={f.step} value="buy">
            if let Some(blocker) = &preview.blocker {
                <p class={Warning}>{recovery(t,&blocker.reason,&blocker.next_action)}</p>
            } else if preview.can_buy {
                <div class={Confirm}>
                    <button class={Button {variant:ButtonVariant::Primary,size:ButtonSize::Md}} type="submit">
                        {buy}
                    </button>
                </div>
            }
        </form>
        if !preview.excluded.is_empty() {
            <section class={Panel}>
                <h2>{excluded}</h2>
                for exclusion in &preview.excluded {
                    <div class={Warning}>
                        <strong>{t.postage_order(&exclusion.external_order_reference)}</strong>
                        <p>{recovery(t,&exclusion.reason,&exclusion.next_action)}</p>
                    </div>
                }
            </section>
        }
        <a href={url::Postage{batch:None}}>{t.postage_change()}</a>
    }
}

#[component(css = PostagePage, js = PostagePage)]
fn Track<'a>(t: Pilot, batch: &'a Batch, support: bool) -> impl Render {
    let f = PostageInput::FIELDS;
    let (attention, bought): (Vec<&BatchPackage>, Vec<&BatchPackage>) =
        batch.packages.iter().filter(|package| package.state != "waiting").partition(|package| package.state != "bought");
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
        .map(|notice| match &notice.next_action {
            Some(action) => recovery(t, &notice.message, action),
            None => notice.message.clone(),
        })
        .collect();
    let rest = t.postage_review_rest(retry.len() as u64).to_string();
    let tone = if all {
        ProgressTone::Success
    } else if batch.done {
        ProgressTone::Warning
    } else {
        ProgressTone::Primary
    };
    html! {
        <div class={Panel}>
            <strong role="status">{status}</strong>
            <progress
                class={Progress {size:ProgressSize::Md,tone}}
                max={batch.package_count}
                value={batch.bought_count}
                aria-label={t.postage_progress_label()}
            ></progress>
            if batch.paid_cents > 0 { <span>{t.postage_paid(&dollars(t, batch.paid_cents))}</span> }
            if !batch.done {
                <p class={Muted}>{t.postage_buying()}</p>
                <form method="post" action={url::Postage{batch:None}} data-patch on:connect={js::resume(target,signal)}>
                    for id in &batch.record_ids { <input type="hidden" name={f.order} value={id}> }
                    for id in &batch.separate { <input type="hidden" name={f.separate} value={id}> }
                    <input type="hidden" name={f.batch} value={&batch.attempt}>
                    <input type="hidden" name={f.digest} value={&batch.digest}>
                    <input type="hidden" name={f.step} value="buy">
                    <button class={Button {variant:ButtonVariant::Primary,size:ButtonSize::Md}} type="submit">
                        {t.postage_continue()}
                    </button>
                </form>
            }
        </div>
        for notice in &notices {
            <div role="alert" class={Warning}><p>{notice}</p></div>
        }
        if !attention.is_empty() {
            <section class={Panel}>
                for package in attention {
                    <div class={Row}>
                        <strong>{t.postage_order(&package_name(t, &package.package))}</strong>
                        <span class={Badge}>{state(t, &package.state)}</span>
                        if let Some(message) = &package.message { <p>{message}</p> }
                        if package.state == "checking" {
                            <form method="post" action={url::Postage{batch:None}} data-patch>
                                for id in &batch.record_ids { <input type="hidden" name={f.order} value={id}> }
                                <input type="hidden" name={f.batch} value={&batch.attempt}>
                                <input type="hidden" name={f.digest} value={&batch.digest}>
                                <input type="hidden" name={f.record} value={&package.package.record_id}>
                                <input type="hidden" name={f.step} value="check">
                                <button class={Button {variant:ButtonVariant::Secondary,size:ButtonSize::Md}} type="submit">
                                    {t.postage_check()}
                                </button>
                            </form>
                            if let Some((reference, draft)) = support.then(||help(t,&package.package)).flatten() {
                                <a href={&draft}>{t.postage_support(reference)}</a>
                            }
                        } else if let Some(action) = &package.next_action {
                            <p class={Muted}>{action}</p>
                        }
                    </div>
                }
            </section>
        }
        if batch.done && !retry.is_empty() {
            <form method="post" action={url::Postage{batch:None}} data-patch>
                for id in &retry_orders { <input type="hidden" name={f.order} value={*id}> }
                for id in &retry_apart { <input type="hidden" name={f.separate} value={*id}> }
                <input type="hidden" name={f.step} value="review">
                <button class={Button {variant:ButtonVariant::Secondary,size:ButtonSize::Md}} type="submit">
                    {rest}
                </button>
            </form>
        }
        if !bought.is_empty() {
            <details class={Packages} open={all}>
                <summary>{t.postage_labels(&bought.len().to_string())}</summary>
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
            </details>
        }
        <div class={Tools}>
            if batch.bought_count > 0 {
                <a
                    class={Button {variant:ButtonVariant::Primary,size:ButtonSize::Md}}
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

//! Buy labels (Fulfillment's channel postage). Choose ready orders, then one review: the package
//! count and total first, the funding line, each service's subtotal, what cannot get a label and
//! why, and one button that buys them all. Each package's service and price fold under the total.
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
    postage::{Batch, BatchPackage, PostageInput, Preview, Screen},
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

/// One line for a reviewed or bought package: its order, service and price.
fn package_line(t: Pilot, order: &str, code: &str, cents: i64) -> String {
    t.postage_package_line(pilot::PostagePackageLine { order, service: service(t, code), price: dollars(t, cents) }).to_string()
}

fn recovery(t: Pilot, reason: &str, action: &str) -> String {
    t.postage_recovery(pilot::PostageRecovery { reason, action }).to_string()
}

#[component(css, js)]
pub fn PostagePage<'a>(t: Pilot, input: &'a PostageInput, screen: &'a Screen) -> impl Patch {
    html! {
        <section id={PostagePageId} class={Page}>
            <div class={Tools}><a href={url::SaleShipments::default()}>{t.postage_back()}</a></div>
            <h1 class={Title}>{t.postage_title()}</h1>
            match screen {
                Screen::Choose(ready,can_buy) => { <Choose t={t} ready={ready} can_buy={*can_buy} /> }
                Screen::Review(preview,notice) => { <Review t={t} preview={preview} notice={notice.as_deref()} /> }
                Screen::Progress(batch) => { <Track t={t} batch={batch} /> }
                Screen::Unconfirmed => {
                    <div role="alert" class={Warning}><p>{t.postage_unconfirmed()}</p></div>
                    if !input.attempt.is_empty() {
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
        <input type="hidden" name={f.attempt} value={&input.attempt}>
        <input type="hidden" name={f.digest} value={&input.digest}>
        <input type="hidden" name={f.step} value="buy">
    }
}

#[component(css = PostagePage)]
fn Choose<'a>(t: Pilot, ready: &'a Ready, can_buy: bool) -> impl Render {
    let f = PostageInput::FIELDS;
    html! {
        <form method="post" action={url::Postage{batch:None}} class={Panel}>
            <h2>{t.postage_ready(&ready.order_count.to_string())}</h2>
            if ready.items.is_empty() {
                <p>{t.postage_empty()}</p>
            } else {
                <p class={Muted}>{t.postage_choose()}</p>
                for order in &ready.items {
                    <label class={Choice}>
                        <input type="checkbox" name={f.order} value={&order.record_id} checked>
                        <span>{t.postage_order(&order.external_order_reference)}</span>
                    </label>
                }
                <input type="hidden" name={f.step} value="review">
                if can_buy {
                    <div class={Confirm}>
                        <button class={Button {variant:ButtonVariant::Primary,size:ButtonSize::Md}} type="submit">
                            {t.postage_review()}
                        </button>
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
            <ul class={Lines}>
                for line in &preview.by_service {
                    <li>
                        {t.postage_service_line(pilot::PostageServiceLine{service:service(t,&line.service),count:line.count,total:dollars(t,line.total_cents)}).to_string()}
                    </li>
                }
            </ul>
            if !preview.packages.is_empty() {
                <details class={Packages}>
                    <summary>{t.postage_packages()}</summary>
                    <ul class={Lines}>
                        for package in &preview.packages {
                            <li>
                                <span>
                                    {package_line(t,&package.external_order_reference,&package.service,package.amount_cents)}
                                </span>
                                for note in &package.notes { <span class={Muted}>{note}</span> }
                            </li>
                        }
                    </ul>
                </details>
            }
            for id in &preview.record_ids { <input type="hidden" name={f.order} value={id}> }
            <input type="hidden" name={f.attempt} value={&preview.attempt}>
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
fn Track<'a>(t: Pilot, batch: &'a Batch) -> impl Render {
    let f = PostageInput::FIELDS;
    let (attention, bought): (Vec<&BatchPackage>, Vec<&BatchPackage>) =
        batch.packages.iter().filter(|package| package.state != "waiting").partition(|package| package.state != "bought");
    let retry: Vec<&BatchPackage> = batch.packages.iter().filter(|package| package.state == "not-bought").collect();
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
                    <input type="hidden" name={f.attempt} value={&batch.attempt}>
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
                        <strong>{t.postage_order(&package.package.external_order_reference)}</strong>
                        <span class={Badge}>{state(t, &package.state)}</span>
                        if let Some(message) = &package.message { <p>{message}</p> }
                        if package.state == "checking" {
                            <form method="post" action={url::Postage{batch:None}} data-patch>
                                for id in &batch.record_ids { <input type="hidden" name={f.order} value={id}> }
                                <input type="hidden" name={f.attempt} value={&batch.attempt}>
                                <input type="hidden" name={f.digest} value={&batch.digest}>
                                <input type="hidden" name={f.record} value={&package.package.record_id}>
                                <input type="hidden" name={f.step} value="check">
                                <button class={Button {variant:ButtonVariant::Secondary,size:ButtonSize::Md}} type="submit">
                                    {t.postage_check()}
                                </button>
                            </form>
                        } else if let Some(action) = &package.next_action {
                            <p class={Muted}>{action}</p>
                        }
                    </div>
                }
            </section>
        }
        if batch.done && !retry.is_empty() {
            <form method="post" action={url::Postage{batch:None}} data-patch>
                for package in &retry { <input type="hidden" name={f.order} value={&package.package.record_id}> }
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
                                {package_line(t,&package.package.external_order_reference,&package.package.service,package.package.amount_cents)}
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
            <a href={url::Postage{batch:Some(&batch.attempt)}}>{t.postage_link()}</a>
            <a href={url::Postage{batch:None}}>{t.postage_start_over()}</a>
        </div>
    }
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

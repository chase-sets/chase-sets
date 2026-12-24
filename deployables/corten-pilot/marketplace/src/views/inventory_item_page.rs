//! An inventory item's page (marketplace's `InventoryItemDetailPage`): the header with the item's
//! options, Create listing and Back to inventory, what the last write and the last sale did, how
//! many are in stock, on hold and available, Record a sale, Change quantity, Put on hold, the holds
//! (a manual hold's Release) and the stock history with its filter as links that switch in place on
//! a plain item read. The API's codes and fixed reasons are said in words, or left out where the
//! row's own title already says them.
//!
//! Every action works without JavaScript; each form is a `data-patch` form, so with a script a
//! refused one is drawn again in place. One column on a phone; from 64rem the writes are a column
//! beside the item, its holds and its ledger.
use std::time::{Duration, SystemTime};

use corten::{
    i18n::{DateStyle, TimeStyle, parse_timestamp},
    prelude::*,
    view::Id,
};
use platform::{
    glyphs,
    surface::{Elevation, Surface},
    ui::{
        badge::{Badge, BadgeEmphasis, BadgeTone},
        button::{Button, ButtonSize, ButtonVariant},
        icon::Icon,
        motion::{Effect, Motion},
    },
};

use super::{
    WriteForm,
    inventory_page::{SaleForm, SaleOutcome, language},
    product_options::options,
};
use crate::{
    api::{Hold, LedgerEntry, segment, source_order},
    app::url,
    auth::Viewer,
    inventory_item::{AdjustInput, Drafts, HoldInput, ItemScreen, REASONS, ReleaseInput},
    recovery::{Check, Family},
    text::{InventoryMsg, Msg, Pilot},
};

/// Change quantity's form: a refused adjustment's patch replaces it.
#[derive(Id, Clone, Copy)]
pub struct AdjustFormId;
/// Put on hold's form.
#[derive(Id, Clone, Copy)]
pub struct HoldFormId;
/// A manual hold's Release form.
#[derive(Id, Clone, Copy)]
pub struct ReleaseFormId<'a>(pub &'a str);
/// Record sale's section: a refused sale's patch replaces its form inside.
#[derive(Id)]
pub struct ItemSaleId;

#[derive(Id)]
struct LedgerAll;

#[derive(Id)]
struct LedgerKind<'a>(&'a str);

/// A hold's purpose (`holdPurposeLabel`).
fn purpose(t: InventoryMsg, purpose: &str) -> String {
    match purpose {
        "order" => t.item_hold_purpose_order().to_owned(),
        "manual" => t.item_hold_purpose_manual().to_owned(),
        "checkout" => t.item_hold_purpose_checkout().to_owned(),
        "pos" => t.item_hold_purpose_pos().to_owned(),
        "channel" => t.item_hold_purpose_channel().to_owned(),
        "transfer" => t.item_hold_purpose_transfer().to_owned(),
        other => other.to_owned(),
    }
}

/// An adjustment's reason (`adjustmentReasonLabel`).
fn reason(t: InventoryMsg, code: &str) -> String {
    match code {
        "sold-offline" => t.item_adjustment_reason_sold_offline().to_owned(),
        "sold-external-channel" => t.item_adjustment_reason_sold_external_channel().to_owned(),
        "damaged" => t.item_adjustment_reason_damaged().to_owned(),
        "lost" => t.item_adjustment_reason_lost().to_owned(),
        "found" => t.item_adjustment_reason_found().to_owned(),
        "correction" => t.item_adjustment_reason_correction().to_owned(),
        "intake" => t.item_adjustment_reason_intake().to_owned(),
        "return-restocked" => t.item_adjustment_reason_return_restocked().to_owned(),
        "sale-consumed" => t.item_adjustment_reason_sale_consumed().to_owned(),
        other => other.to_owned(),
    }
}

/// A movement's kind (`ledgerKindLabel`).
fn kind(t: InventoryMsg, kind: &str) -> String {
    match kind {
        "created" => t.item_ledger_created().to_owned(),
        "adjusted" => t.item_ledger_adjusted().to_owned(),
        "offline-sale" => t.item_adjustment_reason_sold_offline().to_owned(),
        "hold-placed" => t.item_ledger_hold_placed().to_owned(),
        "hold-converted" => t.item_ledger_hold_converted().to_owned(),
        "hold-consumed" => t.item_ledger_hold_consumed().to_owned(),
        "hold-released" => t.item_ledger_hold_released().to_owned(),
        "hold-expired" => t.item_ledger_hold_expired().to_owned(),
        "restock-decision" => t.item_ledger_restock_decision().to_owned(),
        other => other.to_owned(),
    }
}

/// A time the API sent, as `formatDateTime` writes it; as sent when it is not one.
fn when(t: InventoryMsg, at: &str) -> String {
    parse_timestamp(at).map_or_else(|| at.to_owned(), |at| t.date_time(at, DateStyle::Medium, TimeStyle::Short).to_string())
}

/// How long an active hold has left (`countdownLabel`), as of this answer.
fn countdown(t: InventoryMsg, p: Pilot, expires: &str) -> Option<String> {
    let at = parse_timestamp(expires)?;
    let left = at.duration_since(SystemTime::now()).unwrap_or(Duration::ZERO);
    if left.is_zero() {
        return Some(t.item_expired().to_owned());
    }
    let minutes = left.as_secs().div_ceil(60);
    Some(match minutes {
        0..60 => t.item_expires_in_minutes(minutes).to_string(),
        60..2880 => t.item_expires_in_hours(minutes.div_ceil(60)).to_string(),
        _ => p.inventory_expires_in_days(minutes.div_ceil(1440)).to_string(),
    })
}

/// A hold's state.
fn state(t: InventoryMsg, status: &str) -> String {
    match status {
        "active" => t.item_active_hold().to_owned(),
        "consumed" => t.item_adjustment_reason_sale_consumed().to_owned(),
        "expired" => t.item_expired().to_owned(),
        _ => t.item_released_hold().to_owned(),
    }
}

/// The reason Inventory recorded, in words: a seller's own text as typed, a code as what happened,
/// and nothing for the fixed text Inventory writes when the movement's kind already says it all.
fn said(t: InventoryMsg, p: Pilot, recorded: &str) -> Option<String> {
    Some(match recorded.trim() {
        ""
        | "manual"
        | "superseded"
        | "Inventory item created"
        | "Offline sale"
        | "External channel sale"
        | "Ordering commitment"
        | "Checkout reservation"
        | "Stock consumed"
        | "Hold converted"
        | "Hold released"
        | "Hold expired" => return None,
        "order-cancelled" => p.inventory_why_order_cancelled().to_owned(),
        "checkout-cancelled" => p.inventory_why_checkout_cancelled().to_owned(),
        "checkout-expired" => p.inventory_why_checkout_expired().to_owned(),
        "payment-deadline" => p.inventory_why_payment_deadline().to_owned(),
        "hold-collision" => p.inventory_why_collision().to_owned(),
        "written-off" => p.inventory_why_written_off().to_owned(),
        "return-restocked" => t.item_adjustment_reason_return_restocked().to_owned(),
        "Automatic listing stock" => p.inventory_why_listing().to_owned(),
        typed => typed.to_owned(),
    })
}

/// Why a movement happened, each thing once: what the held stock was for, the reason chosen, the
/// reason recorded and the note.
fn why(t: InventoryMsg, p: Pilot, entry: &LedgerEntry) -> Vec<String> {
    let title = kind(t, &entry.kind);
    let mut lines: Vec<String> = Vec::new();
    let known = [
        entry.purpose.as_deref().filter(|code| !code.is_empty() && *code != "manual").map(|code| purpose(t, code)),
        entry.reason_code.as_deref().filter(|code| !code.is_empty()).map(|code| reason(t, code)),
        said(t, p, &entry.reason),
        entry.note.as_deref().map(str::trim).filter(|note| !note.is_empty()).map(str::to_owned),
    ];
    for line in known.into_iter().flatten() {
        if line != title && !lines.contains(&line) {
            lines.push(line);
        }
    }
    lines
}

/// How much a movement added or removed, signed; or how many a hold or a returned item was for.
fn amount(t: InventoryMsg, p: Pilot, entry: &LedgerEntry) -> Option<String> {
    match (entry.quantity_delta, entry.hold_quantity) {
        (Some(delta), _) if delta > 0 => Some(format!("+{}", t.number(delta))),
        (Some(delta), _) if delta < 0 => Some(format!("\u{2212}{}", t.number(delta.unsigned_abs()))),
        (_, Some(held)) => Some(p.inventory_count(held).to_string()),
        _ => None,
    }
}

/// The page.
#[component(css, js)]
pub fn InventoryItemPage<'a>(
    t: InventoryMsg,
    p: Pilot,
    m: Msg,
    viewer: &'a Viewer,
    screen: &'a ItemScreen,
    drafts: &'a Drafts,
    again: &'a url::StockItem<'a>,
) -> impl Render {
    let item = &screen.item.item;
    let id = item.item_id.as_str();
    let here = url::StockItem { id, place: Default::default(), check: Default::default() }.href();
    let listing = format!("{}?inventoryItemId={}", url::NewListing.href(), segment(id));
    let title = item.item_title.as_deref().unwrap_or(&item.catalog_catalog_item_id);
    let sale = drafts.sale();
    html! {
        <header class={(Header, Motion {effect: Effect::Controls})}>
            <div class={Heading}>
                <p class={Eyebrow}>
                    <Icon glyph={glyphs::STORE} />
                    {t.item_seller()}
                </p>
                <h1 class={Title}>{title}</h1>
                if let Some(subtitle) = &item.item_subtitle {
                    <p class={Muted}>{subtitle}</p>
                }
                if item.language_code.is_some() || item.product_summary.is_some() {
                    <p class={Row}>
                        for option in options(item.product_summary.as_deref()) {
                            <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>{option}</span>
                        }
                        if let Some(code) = &item.language_code {
                            <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>
                                {language(t, code)}
                            </span>
                        }
                    </p>
                }
            </div>
            <p class={Row}>
                if screen.can_manage && item.available_quantity > 0 {
                    <a class={Button { variant: ButtonVariant::Primary, size: ButtonSize::Md }} href={&listing}>
                        {t.list_create_listing()}
                    </a>
                }
                <a class={Button { variant: ButtonVariant::Secondary, size: ButtonSize::Md }} href={url::Inventory::default()}>
                    {t.item_back_to_inventory()}
                </a>
            </p>
        </header>
        <super::Recovery t={m} viewer={viewer} status={&screen.status} check={&again.check} again={&again.href()} list={&here} />
        if let Some(notice) = &screen.notice {
            <p class={Notice} role="alert" tabindex="-1" autofocus>{notice}</p>
        }
        if let Some(outcome) = &screen.outcome {
            <SaleOutcome t={t} outcome={outcome} verified={screen.verified} />
        }
        <div class={(Layout, Motion {effect: Effect::Controls})}>
            <section class={(Section, Position)} aria-labelledby="item-summary-title">
                <h2 id="item-summary-title" class={PartTitle}>{t.item_inventory_item_summary()}</h2>
                <dl class={(Panel, Facts, Surface { elevation: Elevation::Elevated })} data-elevation-role="entity">
                    <StockPosition t={t} screen={screen} />
                    <div>
                        <dt>{t.item_location()}</dt>
                        <dd>{format!("{} ({})", item.storage_location_name, screen.item.ship_from_code)}</dd>
                    </div>
                </dl>
            </section>
            if screen.can_manage {
                <div class={Aside}>
                    <details id={ItemSaleId} class={Tool} open={drafts.sale.is_some()}>
                        <summary>
                            <Icon glyph={glyphs::DOLLAR} />
                            <h2>{t.sale_title()}</h2>
                            <Icon glyph={glyphs::CHEVRON_DOWN} />
                        </summary>
                        <div class={(Panel, Surface { elevation: Elevation::Tinted })} data-elevation-role="furniture">
                            <SaleForm
                                t={t}
                                p={p}
                                action={url::StockSale { id }}
                                draft={sale}
                                can_honor={screen.can_honor}
                                autofocus={false}
                            />
                        </div>
                    </details>
                    <details class={Tool} open={drafts.adjust.is_some()}>
                        <summary>
                            <Icon glyph={glyphs::PLUS} />
                            <h2>{t.item_adjust_quantity()}</h2>
                            <Icon glyph={glyphs::CHEVRON_DOWN} />
                        </summary>
                        <div class={(Panel, Surface { elevation: Elevation::Tinted })} data-elevation-role="furniture">
                            <AdjustForm t={t} p={p} m={m} viewer={viewer} screen={screen} drafts={drafts} />
                        </div>
                    </details>
                    <details class={Tool} open={drafts.hold.is_some()}>
                        <summary>
                            <Icon glyph={glyphs::SHIELD} />
                            <h2>{t.item_create_hold()}</h2>
                            <Icon glyph={glyphs::CHEVRON_DOWN} />
                        </summary>
                        <div class={(Panel, Surface { elevation: Elevation::Tinted })} data-elevation-role="furniture">
                            <HoldForm t={t} p={p} m={m} viewer={viewer} screen={screen} drafts={drafts} />
                        </div>
                    </details>
                </div>
            }
            <div class={Main}>
                <section class={Section} aria-labelledby="item-holds-title">
                    <h2 id="item-holds-title" class={PartTitle}>{t.item_hold_history()}</h2>
                    if screen.item.holds.is_empty() {
                        <p class={(Panel, Surface { elevation: Elevation::Tinted })} data-elevation-role="furniture">
                            {t.item_no_holds_have_been_created_for()}
                        </p>
                    } else {
                        <ul class={Holds}>
                            for hold in &screen.item.holds {
                                <HoldCard t={t} p={p} m={m} viewer={viewer} screen={screen} hold={hold} drafts={drafts} />
                            }
                        </ul>
                    }
                </section>
                <Ledger t={t} p={p} screen={screen} />
            </div>
        </div>
    }
}

/// All three quantities are the inventory projection's, never inferred from visible holds.
#[component(css = InventoryItemPage)]
fn StockPosition<'a>(t: InventoryMsg, screen: &'a ItemScreen) -> impl Render {
    let item = &screen.item.item;
    html! {
        <div class={Quantity}>
            <dt>{t.item_total_quantity()}</dt>
            <dd class={Number}>{item.total_quantity}</dd>
        </div>
        <div class={Quantity} data-held={(item.held_quantity > 0).then_some("")}>
            <dt>{t.item_held_quantity()}</dt>
            <dd class={Number}>{item.held_quantity}</dd>
        </div>
        <div class={Quantity}>
            <dt>{t.item_available_quantity()}</dt>
            <dd class={Number}>{item.available_quantity}</dd>
        </div>
    }
}

/// Change quantity: a signed whole number, a reason code, the reason and a note.
#[component(css = InventoryItemPage)]
pub fn AdjustForm<'a>(
    t: InventoryMsg,
    p: Pilot,
    m: Msg,
    viewer: &'a Viewer,
    screen: &'a ItemScreen,
    drafts: &'a Drafts,
) -> impl Patch {
    let f = AdjustInput::FIELDS;
    let id = screen.item.item.item_id.as_str();
    let (input, errors) = drafts.adjust();
    let e = errors.within(AdjustFormId);
    html! {
        <WriteForm
            t={m}
            id={AdjustFormId}
            action={url::StockItem { id, place: Default::default(), check: Default::default() }}
            viewer={viewer}
            family={Family::ItemAdjust}
            target={id}
            attempt={f.inventory_mutation_attempt_id}
            errors={errors}
            enabled={screen.status.writes()}
        >
            <div class={Form}>
                <div class={Field}>
                    <label class={Field}>
                        <span class={Label}>{t.item_quantity_delta()}</span>
                        <input
                            type="number"
                            name={f.quantity_delta}
                            value={&input.quantity_delta}
                            step="1"
                            required
                            {..e.aria(f.quantity_delta)}
                        >
                        <span class={Hint}>{p.inventory_delta_hint()}</span>
                    </label>
                    {e.message(f.quantity_delta)}
                </div>
                <div class={Field}>
                    <label class={Field}>
                        <span class={Label}>{t.item_adjustment_reason_code()}</span>
                        <select name={f.reason_code} required {..e.aria(f.reason_code)}>
                            <option value="" selected={input.reason_code.is_empty()}>
                                {t.item_adjustment_reason_placeholder()}
                            </option>
                            for code in REASONS {
                                <option value={code} selected={input.reason_code == code}>{reason(t, code)}</option>
                            }
                        </select>
                    </label>
                    {e.message(f.reason_code)}
                </div>
                <div class={Field}>
                    <label class={Field}>
                        <span class={Label}>{t.item_reason()}</span>
                        <input type="text" name={f.reason} value={&input.reason} required {..e.aria(f.reason)}>
                    </label>
                    {e.message(f.reason)}
                </div>
                <label class={Field}>
                    <span class={Label}>{t.item_adjustment_note()}</span>
                    <textarea name={f.note} rows="3">{&input.note}</textarea>
                </label>
                <p class={Row}>
                    <button class={Button { variant: ButtonVariant::Primary, size: ButtonSize::Md }} type="submit">
                        {t.item_apply_adjustment()}
                    </button>
                </p>
            </div>
        </WriteForm>
    }
}

/// Put on hold: a manual hold of some of the item's stock.
#[component(css = InventoryItemPage)]
pub fn HoldForm<'a>(
    t: InventoryMsg,
    p: Pilot,
    m: Msg,
    viewer: &'a Viewer,
    screen: &'a ItemScreen,
    drafts: &'a Drafts,
) -> impl Patch {
    let f = HoldInput::FIELDS;
    let id = screen.item.item.item_id.as_str();
    let (input, errors) = drafts.hold();
    let e = errors.within(HoldFormId);
    html! {
        <WriteForm
            t={m}
            id={HoldFormId}
            action={url::StockHold { id }}
            viewer={viewer}
            family={Family::HoldCreate}
            target={id}
            attempt={f.inventory_mutation_attempt_id}
            errors={errors}
            enabled={screen.status.writes()}
        >
            <div class={Form}>
                <p class={Hint}>{p.inventory_hold_hint()}</p>
                <div class={Field}>
                    <label class={Field}>
                        <span class={Label}>{t.item_hold_quantity()}</span>
                        <input
                            type="number"
                            name={f.quantity}
                            value={&input.quantity}
                            min="1"
                            step="1"
                            inputmode="numeric"
                            required
                            {..e.aria(f.quantity)}
                        >
                    </label>
                    {e.message(f.quantity)}
                </div>
                <div class={Field}>
                    <label class={Field}>
                        <span class={Label}>{t.item_reason_2()}</span>
                        <input type="text" name={f.reason} value={&input.reason} required {..e.aria(f.reason)}>
                    </label>
                    {e.message(f.reason)}
                </div>
                <label class={Field}>
                    <span class={Label}>{t.item_notes()}</span>
                    <textarea name={f.notes} rows="3">{&input.notes}</textarea>
                </label>
                <p class={Row}>
                    <button class={Button { variant: ButtonVariant::Primary, size: ButtonSize::Md }} type="submit">
                        {t.item_create_hold_2()}
                    </button>
                </p>
            </div>
        </WriteForm>
    }
}

/// A hold: its reason and quantity, status, purpose, time left, order and notes, and Release for an
/// active manual hold. A hold without a reason of its own is titled with its purpose.
#[component(css = InventoryItemPage)]
fn HoldCard<'a>(
    t: InventoryMsg,
    p: Pilot,
    m: Msg,
    viewer: &'a Viewer,
    screen: &'a ItemScreen,
    hold: &'a Hold,
    drafts: &'a Drafts,
) -> impl Render {
    let active = hold.status == "active";
    let order = source_order(hold.source_ref.as_ref());
    let own = said(t, p, &hold.reason);
    let left = if active { hold.expires_at.as_deref().and_then(|at| countdown(t, p, at)) } else { None };
    html! {
        <li
            data-active={active.then_some("")}
            class={(Panel, Surface { elevation: Elevation::Tinted })}
            data-elevation-role="furniture"
        >
            <p class={(Row, Lead)}>
                <span class={Strong}>{own.clone().unwrap_or_else(|| purpose(t, &hold.purpose))}</span>
                <span class={Strong}>{p.inventory_count(hold.quantity)}</span>
            </p>
            <p class={Row}>
                <span
                    class={Badge { tone: if active { BadgeTone::Warning } else { BadgeTone::Neutral }, emphasis: BadgeEmphasis::Soft }}
                >
                    {state(t, &hold.status)}
                </span>
                if own.is_some() {
                    <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>
                        {purpose(t, &hold.purpose)}
                    </span>
                }
                if let Some(left) = &left {
                    <span class={Badge { tone: BadgeTone::Warning, emphasis: BadgeEmphasis::Soft }}>{left}</span>
                }
            </p>
            if let Some(notes) = hold.notes.as_deref().filter(|n| !n.trim().is_empty()) {
                <p>{notes}</p>
            }
            <p class={Hint}>{format!("{}{}", t.item_created(), when(t, &hold.created_at))}</p>
            if let Some(order) = order {
                <p class={Row}>
                    <a
                        class={Button { variant: ButtonVariant::Secondary, size: ButtonSize::Sm }}
                        href={url::Sale { id: order, after: Default::default() }}
                    >
                        {t.item_view_order(order)}
                    </a>
                </p>
            }
            if active && hold.purpose == "manual" && screen.can_manage {
                <ReleaseForm t={t} m={m} viewer={viewer} screen={screen} hold={&hold.hold_id} drafts={drafts} />
            }
        </li>
    }
}

/// Release hold, for an active manual hold.
#[component(css = InventoryItemPage)]
pub fn ReleaseForm<'a>(
    t: InventoryMsg,
    m: Msg,
    viewer: &'a Viewer,
    screen: &'a ItemScreen,
    hold: &'a str,
    drafts: &'a Drafts,
) -> impl Patch {
    let f = ReleaseInput::FIELDS;
    let id = screen.item.item.item_id.as_str();
    let errors = drafts.release(hold);
    html! {
        <WriteForm
            t={m}
            id={ReleaseFormId(hold)}
            action={url::StockRelease { id, hold }}
            viewer={viewer}
            family={Family::HoldRelease}
            target={hold}
            attempt={f.inventory_mutation_attempt_id}
            errors={errors}
            enabled={screen.status.writes()}
        >
            <p class={Row}>
                <button class={Button { variant: ButtonVariant::Secondary, size: ButtonSize::Md }} type="submit">
                    {t.item_release_hold()}
                </button>
            </p>
        </WriteForm>
    }
}

/// The stock history: its kinds as links (All first), and the movements, each with how much it
/// changed, why, when and by whom.
#[component(css = InventoryItemPage, js = InventoryItemPage)]
fn Ledger<'a>(t: InventoryMsg, p: Pilot, screen: &'a ItemScreen) -> impl Render {
    let (filter, row, timeline, empty) = refs();
    let id = screen.item.item.item_id.as_str();
    let selected = screen.place.kind();
    let local = screen.can_filter_ledger_in_place;
    let link = |kind: Option<&str>| url::StockItem { id, place: screen.place.filtered(kind), check: Check::default() };
    let visible = move |entry: &LedgerEntry| selected.is_none_or(|kind| entry.kind == kind);
    let has_matches = screen.item.ledger.iter().any(visible);
    html! {
        <section class={Section} aria-labelledby="item-ledger-title">
            <h2 id="item-ledger-title" class={PartTitle}>{t.item_stock_ledger()}</h2>
            <nav
                class={Row}
                aria-label={t.item_stock_ledger()}
                data-keep-place
                data-no-prefetch={local}
                on:click={js::filter(event, filter.closest(), filter, row, timeline, empty, local)}
            >
                <a
                    id={LedgerAll}
                    class={(Button { variant: ButtonVariant::Secondary, size: ButtonSize::Sm }, Choice)}
                    href={link(None)}
                    aria-current={selected.is_none().then_some("page")}
                    ref={filter.with("")}
                >
                    {t.item_all_movements()}
                </a>
                for k in screen.kinds() {
                    <a
                        id={LedgerKind(k)}
                        class={(Button { variant: ButtonVariant::Secondary, size: ButtonSize::Sm }, Choice)}
                        href={link(Some(k))}
                        aria-current={(selected == Some(k)).then_some("page")}
                        ref={filter.with(k)}
                    >
                        {kind(t, k)}
                    </a>
                }
            </nav>
            <p
                class={(Panel, Surface { elevation: Elevation::Tinted })}
                data-elevation-role="furniture"
                ref={empty}
                hidden={has_matches}
            >
                {t.item_no_stock_movements()}
            </p>
            <ol class={Timeline} ref={timeline} hidden={!has_matches}>
                for entry in &screen.item.ledger {
                    let shown = visible(entry);
                    if local || shown {
                        <li
                            class={Step}
                            ref={row.with(entry.kind.as_str())}
                            hidden={!shown}
                            data-status={if entry.kind == "hold-expired" || entry.reason == "written-off" { "issue" } else { "complete" }}
                        >
                            <p class={(Row, Lead)}>
                                <span class={Strong}>{kind(t, &entry.kind)}</span>
                                if let Some(amount) = amount(t, p, entry) {
                                    <span class={Strong}>{amount}</span>
                                }
                            </p>
                            for line in why(t, p, entry) {
                                <p class={Why}>{line}</p>
                            }
                            <p class={(Row, Hint)}>
                                <span>{when(t, &entry.occurred_at)}</span>
                                <span>{if entry.actor == "seller" { t.item_actor_seller() } else { t.item_actor_system() }}</span>
                            </p>
                            if let Some(order) = source_order(entry.source_ref.as_ref()) {
                                <a
                                    class={Button { variant: ButtonVariant::Secondary, size: ButtonSize::Sm }}
                                    href={url::Sale { id: order, after: Default::default() }}
                                >
                                    {t.item_view_order(order)}
                                </a>
                            }
                        </li>
                    }
                }
            </ol>
        </section>
    }
}

/// A refused write's patch: the status that settles its attempt, and the form again.
pub fn refused_stock<'a>(
    t: InventoryMsg,
    p: Pilot,
    m: Msg,
    viewer: &'a Viewer,
    screen: &'a ItemScreen,
    drafts: &'a Drafts,
) -> impl Patch + 'a {
    let id = screen.item.item.item_id.as_str();
    let here = url::StockItem { id, place: Default::default(), check: Default::default() }.href();
    let check = Check::default();
    html! {
        <super::Recovery t={m} viewer={viewer} status={&screen.status} check={&check} again={&here} list={&here} />
        if let Some(draft) = &drafts.sale {
            <SaleForm t={t} p={p} action={url::StockSale { id }} draft={draft} can_honor={screen.can_honor} autofocus={false} />
        }
        if drafts.adjust.is_some() {
            <AdjustForm t={t} p={p} m={m} viewer={viewer} screen={screen} drafts={drafts} />
        }
        if drafts.hold.is_some() {
            <HoldForm t={t} p={p} m={m} viewer={viewer} screen={screen} drafts={drafts} />
        }
        if let Some((hold, _)) = &drafts.release {
            <ReleaseForm t={t} m={m} viewer={viewer} screen={screen} hold={hold.as_str()} drafts={drafts} />
        }
    }
}

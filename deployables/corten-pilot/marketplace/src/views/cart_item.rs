//! The cart page's parts, after marketplace's design-system ones: a line (`MarketplaceCartLineItem`),
//! the page's one notice (`CheckoutNoticeStack`), the totals (`CheckoutTotals`), the checkout bar
//! (`StickyCtaBar`) and the empty cart (`MarketplaceEmptyState`).
use corten::script::ElementId;
use corten::{prelude::*, view::AttrValue};
use corten_ui::{Number, NumberField};
use platform::{
    buttons::{ghost, outline},
    callout::Callout,
    heading::{PageTitle, SubTitle},
    ink_foil::{AmountConclusion, AmountList},
    numeric_value::MoneyDisplay,
    surface::{Elevation, Surface},
    theme::gap_4,
    ui::motion::{Effect, Motion},
    ui::{
        badge::{Badge, BadgeEmphasis, BadgeTone},
        button::{Button, ButtonSize, ButtonVariant},
        empty_state::EmptyState,
        missing_picture::MissingPicture,
        stack::{Gap, Stack as KitStack},
        stepper::Stepper,
    },
};

use super::{marketplace, printing_line::PrintingLine, product_options::options, product_picture, srcset_on_marketplace};
use crate::{
    api::{DeliveredQuote, QuoteFigure, Snapshot, segment},
    app::url,
    cart::{
        AttemptNotice, CartScreen, CheckoutInput, Comparison as CartComparison, Delivery, Line, LineInput, Price, QUANTITY,
        Reason, Seller, Write,
    },
    cart_attempt::State,
    printing::named,
    text::{CartMsg, Pilot},
};

corten::script::script!(pub mod handlers = "cart_item.js");

/// A line's card, where Review items goes for the first line that holds up the checkout.
#[derive(Id, Clone, Copy)]
struct CartLineId<'a>(&'a str);

/// A line's quantity form, by the first line it holds: a write's answer redraws it, and the
/// runtime sends a step made while the write was out from the form the answer drew.
#[derive(Id, Clone, Copy)]
pub struct LineQuantityFormId<'a>(pub &'a str);

/// A line's quantity field, which its label names.
#[derive(Id, Clone, Copy)]
pub struct LineQuantityId<'a>(pub &'a str);

/// A marketplace page's address, or none when the origin is not a URL.
pub fn link(path: &str) -> String {
    marketplace(path).map(|u| u.to_string()).unwrap_or_default()
}

/// A language code's label (`formatLanguageCodeLabel`): English, Japanese, or the code.
fn language(t: CartMsg, code: &str) -> &str {
    match code.trim().to_ascii_lowercase().as_str() {
        "en" => t.language_en(),
        "ja" => t.language_ja(),
        _ => code.trim(),
    }
}

/// An amount the API sent, in the request's locale (`formatMoney`), or `<amount> <CODE>` when it
/// is not money.
pub fn money(t: CartMsg, amount: &str, currency: &str) -> MoneyDisplay {
    match (platform::money::decimal(amount), corten::i18n::Currency::parse(currency.trim())) {
        (Some(amount), Some(currency)) => MoneyDisplay::Formatted(t.money(amount, currency).to_string()),
        _ => MoneyDisplay::Fallback(format!("{amount} {}", currency.trim().to_ascii_uppercase()).trim().to_owned()),
    }
}

/// A line's badge: what it needs, in marketplace's words.
fn reason(t: CartMsg, reason: Reason) -> &'static str {
    match reason {
        Reason::Ready => t.page_ready(),
        Reason::UnassignedFulfillment => t.page_needs_fulfillment(),
        Reason::Unavailable => t.page_unavailable(),
        Reason::WaitingForSupply => t.page_waiting_for_supply(),
        Reason::ShippingMeasureMissing => t.page_shipping_measure_missing(),
        Reason::Changed | Reason::CurrencyMismatch | Reason::Other => t.page_needs_review(),
    }
}

/// A filled cart has a direct path back to shopping alongside the title.
#[component(css = CartItem)]
pub fn CartHeading<'a>(t: CartMsg, search: &'a str) -> impl Render {
    html! {
        <header
            class={(Section, Surface { elevation: Elevation::Flush }, Motion { effect: Effect::Controls })}
            data-surface-role="cart-overview"
        >
            <h1 class={PageTitle {}}>{t.page_your_cart()}</h1>
            <a href={search}>
                {t.page_keep_shopping()}
                <platform::ui::icon::Icon glyph={platform::glyphs::CHEVRON_RIGHT} />
            </a>
        </header>
    }
}

/// One reading order, with space for a separate checkout column on wide screens.
#[component(css = CartItem)]
pub fn CartStack<C: Render>(children: C) -> impl Render {
    html! { <div class={Stack}>{children}</div> }
}

#[component(css = CartItem)]
pub fn CartReview<C: Render>(children: C) -> impl Render {
    html! { <div class={(KitStack { gap: Gap::App }, gap_4(), Review)}>{children}</div> }
}

#[derive(Id)]
struct OrderSummaryId;

// The patch root is display:contents on phones. Target the visible result, not its wrapper.
#[derive(Id)]
struct CartCostsId;

/// What says that a cart change was not confirmed, so Check out did not go on.
#[derive(Id)]
struct CartUnconfirmedId;

#[component(css = CartItem)]
pub fn ChangedSummary(t: CartMsg) -> impl Patch {
    html! {
        <div id={OrderSummaryId} class={(Summary, Motion { effect: Effect::Controls })}>
            <p class={Muted} role="status">{t.page_delivery_changed()}</p>
            <a class={outline()} href={url::DeliveredCart::default().at(CartCostsId)} data-reload rel="nofollow">
                {t.page_delivery_compare()}
            </a>
        </div>
    }
}

/// The cart's totals and its way on. `paused` offers no checkout while a change is not known to have
/// applied, as it may still land after the checkout started: the way on is the cart, read again.
#[component(css = CartItem)]
pub fn OrderSummary<'a>(t: CartMsg, screen: &'a CartScreen, paused: bool, document: bool) -> impl Patch {
    let readiness = screen.readiness.as_ref();
    let subtotal = readiness.and_then(|r| r.estimated_subtotal.as_ref());
    let checkout = readiness.map(|r| &r.declined).filter(|s| s.status == "ready");
    let quote = match &screen.delivery {
        Delivery::Quoted(q) => Some(q.as_ref()),
        _ => None,
    };
    let delivered = quote.filter(|q| q.current.complete()).map(|q| &q.current.delivered_total);
    let total = match (delivered.and_then(QuoteFigure::amount), subtotal) {
        (Some(amount), _) => money(t, amount, "USD"),
        (_, Some(m)) => money(t, &m.amount, &m.currency),
        _ => MoneyDisplay::Fallback(t.page_priced_at_checkout().to_owned()),
    };
    html! {
        <div id={OrderSummaryId} class={(Summary, Motion { effect: Effect::Controls })}>
            if let Some(q) = quote {
                <CostComparison t={t} quote={q} screen={screen} focus={document} />
            } else {
                <CartTotals
                    t={t}
                    items={screen.item_count()}
                    total={&total}
                    known={subtotal.is_some()}
                    focus={document && matches!(screen.delivery, Delivery::Failed)}
                />
            }
            if let (Delivery::Deferred, Some(r)) = (&screen.delivery, readiness) {
                <p class={Finding} role="status">{t.page_delivery_finding()}</p>
                <p class={Unavailable} role="status">{t.page_delivery_unknown()}</p>
                <a class={(outline(), Compare)} href={url::DeliveredCart::default().at(CartCostsId)} data-reload rel="nofollow">
                    {t.page_delivery_compare()}
                </a>
                {ReadAgain::now(url::DeliveredCart { comparison: CartComparison {
                    snapshot: Some(r.loaded.snapshot_id.clone()), revision: Some(r.loaded.source_revision.clone()),
                } })}
            } else if matches!(screen.delivery, Delivery::CompareAgain) {
                <a class={outline()} href={url::DeliveredCart::default().at(CartCostsId)} data-reload rel="nofollow">
                    {t.page_delivery_compare()}
                </a>
            } else if matches!(screen.delivery, Delivery::Failed) {
                <p class={Muted} role="status">{t.page_delivery_unknown()}</p>
                <a class={outline()} href={url::DeliveredCart::default()} data-reload rel="nofollow">
                    {t.page_delivery_update()}
                </a>
            }
            <CheckoutBar
                t={t}
                p={Pilot::default()}
                total={&total}
                delivered={delivered}
                review={readiness.is_some() && !screen.ready()}
                primary={html! {
                    if paused {
                        <CheckoutLink href={&url::Cart::default().href()} label={t.page_refresh_cart()} primary />
                    } else if let Some(snapshot) = checkout {
                        <CheckoutForm
                            snapshot={(!matches!(screen.delivery, Delivery::Failed)).then_some(snapshot)}
                            label={t.page_check_out()} primary quoted={quote.is_some()}
                        />
                    } else if let Some(line) = screen.first_unready() {
                        <a class={action(true)} href={CartLineId(&line.line.line_id).fragment()}>{t.page_review_items()}</a>
                    } else {
                        <CheckoutLink href={&url::CheckoutStart.href()} label={t.page_resolve_fulfillment()} primary />
                    }
                }}
            />
        </div>
    }
}

#[component(css = CartItem)]
fn CostComparison<'a>(t: CartMsg, quote: &'a DeliveredQuote, screen: &'a CartScreen, focus: bool) -> impl Render {
    let current = &quote.current;
    let alternative = quote.alternative.as_ref();
    // The quote's fees are the Marketplace Checkout Fee, so the row has the name checkout and the payment give it.
    let p = Pilot::default();
    let rows = [
        (t.page_delivery_items(), &current.items, alternative.map(|a| &a.items)),
        (t.page_delivery_shipping(), &current.shipping, alternative.map(|a| &a.shipping)),
        (t.page_delivery_tax(), &current.tax, alternative.map(|a| &a.tax)),
        (p.cart_fee(), &current.fees, alternative.map(|a| &a.fees)),
        (t.page_delivery_total(), &current.delivered_total, alternative.map(|a| &a.delivered_total)),
    ];
    let switch = screen.readiness.as_ref().and_then(|r| r.accepted.as_ref());
    // Without an address nothing failed: checkout asks for it and works the costs out.
    let unaddressed = current.unavailable_reason.as_deref() == Some("destination-required");
    let unknown = if unaddressed { t.page_delivery_at_checkout() } else { t.page_delivery_unavailable() };
    html! {
        <section
            id={CartCostsId}
            class={Quote}
            aria-label={t.page_delivery_compare()}
            aria-live="polite"
            tabindex="-1"
            autofocus={focus}
        >
            <table>
                <thead>
                    <tr>
                        <th scope="col">{t.page_items()} " · " <span data-items>{screen.item_count()}</span></th>
                        <th scope="col">{t.page_delivery_current()}</th>
                        if alternative.is_some() { <th scope="col">{t.page_delivery_alternative()}</th> }
                    </tr>
                </thead>
                <tbody>
                    for (index, (label, value, other)) in rows.into_iter().enumerate() {
                        <tr>
                            <th scope="row">{label}</th>
                            <Figure t={t} figure={value} subtotal={index == 0} unknown={unknown} />
                            if let Some(other) = other { <Figure t={t} figure={other} subtotal={false} unknown={unknown} /> }
                        </tr>
                    }
                </tbody>
            </table>
            <div class={QuoteTerms}>
                <div>
                    if quote.destination == "first-saved" {
                        <p class={Muted}>{t.page_delivery_basis()}</p>
                    }
                    if unaddressed {
                        <p class={Muted}>{t.page_delivery_address()}</p>
                    } else if !current.complete() || quote.comparison == "unavailable" {
                        <p class={Muted}>{t.page_delivery_unknown()}</p>
                    }
                </div>
                // A same-document fragment would only scroll. Refresh needs a new GET every time.
                <a class={RefreshQuote} href={url::DeliveredCart::default()} data-reload rel="nofollow">
                    {t.page_delivery_update()}
                </a>
            </div>
            if let (Some(snapshot), Some(savings)) = (switch, quote.savings.amount()) {
                <div class={Switch}>
                    <strong>{t.page_delivery_lower(money(t, savings, &quote.currency).text())}</strong>
                    if let Some(line) = screen.offered_line() {
                        <span>
                            {named(&line.line.item_title, line.line.card_variant.as_deref())}
                            if let Some(seller) = screen.offered().and_then(|s| s.seller_display_name.as_deref()) {
                                " · " {seller}
                            }
                        </span>
                    }
                    <CheckoutForm snapshot={Some(snapshot)} label={t.page_delivery_switch()} primary={false} quoted />
                </div>
            }
        </section>
    }
}

#[component(css = CartItem)]
fn Figure<'a>(t: CartMsg, figure: &'a QuoteFigure, subtotal: bool, unknown: &'a str) -> impl Render {
    html! {
        <td>
            if let Some(amount) = figure.amount() {
                <span data-total={subtotal}>{money(t, amount, "USD")}</span>
                <small>
                    {if matches!(figure, QuoteFigure::Exact(_)) { t.page_delivery_exact() } else { t.page_delivery_estimate() }}
                </small>
            } else {
                <small>{unknown}</small>
            }
        </td>
    }
}

/// The cart's lines, one card each.
#[component(css = CartItem)]
pub fn CartList<C: Render>(children: C) -> impl Render {
    html! { <ul class={List}>{children}</ul> }
}

/// One line: its picture, item, badges, options, listing, seller and price, its quantity and its
/// writes. `paused` turns the writes off while one is not known to have applied.
///
/// The quantity is the kit's `NumberField` in its `Stepper`, as marketplace's `QuantityStepper`:
/// stepped or typed, it is sent when it changes (`cart_item.js`), and steps made while a write is
/// out go as one write of where the buyer ended, as marketplace coalesces them. Without the script
/// the input is the control and Update quantity sends it; with it the button is put away, unless
/// the page is one drawn after a write that did not apply (`unsaved`) or a write gets no answer.
#[component(css)]
pub fn CartItem<'a>(t: CartMsg, p: Pilot, line: &'a Line, paused: bool, unsaved: bool) -> impl Render {
    let l = &line.line;
    let f = LineInput::FIELDS;
    let key = line.line_ids.first().map_or(l.line_id.as_str(), String::as_str);
    let quantity_id = LineQuantityId(key);
    let quantity = Number {
        value: l.quantity.into(),
        disabled: paused,
        attrs: &[("data-quantity", true)],
        ..Number::new(quantity_id, f.quantity, QUANTITY, t.page_decrease(), t.page_increase())
    };
    // The line keeps the picture as the add sent it, a card back's site-relative to marketplace.
    let image = product_picture(l.item_image_url.as_deref());
    let srcset = l.item_image_srcset.as_deref().map(srcset_on_marketplace);
    let options = options(l.product_summary.as_deref());
    let name = named(&l.item_title, l.card_variant.as_deref());
    // Ready in the success color only for a line the API presented as ready with a way to be
    // fulfilled, and Find alternatives only for one it presented with none (marketplace's
    // `readinessTone` and `alternativesAction`).
    let ready = line.ready();
    let fulfillable = line.fulfillment_available != Some(false);
    let alternatives = link(&format!("/search?q={}", segment(&l.item_title)));
    let locked = (l.fulfillment_mode == "locked-listing").then_some(l.locked_listing_id.as_deref()).flatten();
    let preferred = if locked.is_none() { l.seller_preference_id.as_deref() } else { None };
    let seller = line.seller();
    html! {
        <li
            id={CartLineId(&l.line_id)}
            class={(CartItem, Motion { effect: Effect::Controls })}
            data-cart-line={&l.line_id}
            tabindex={(!ready).then_some("-1")}
        >
            <div class={Media}>
                <div class={Thumb}>
                    match &image {
                        Some(image) => {
                            <img
                                src={image}
                                srcset={srcset.as_deref()}
                                sizes="6rem"
                                alt={t.page_product_image_alt(&name)}
                                loading="lazy"
                                decoding="async"
                            >
                        }
                        None => { <MissingPicture caption={None} /> }
                    }
                </div>
                <LineForm action={url::CartRemove} line={line} paused={paused}>
                    <button type="submit" class={ghost()} data-write="remove" aria-label={format!("{}: {name}", t.page_remove())}>
                        {t.page_remove()}
                    </button>
                </LineForm>
            </div>
            <div class={Body}>
                <div class={Identity}>
                    <div class={Heading}>
                        <p class={SubTitle {}}>{&l.item_title}</p>
                        if let Some(subtitle) = &l.item_subtitle {
                            <p class={Subtitle}>{subtitle}</p>
                        }
                        <PrintingLine printing={l.card_variant.as_deref()} said={l.item_subtitle.as_deref()} lead={false} />
                    </div>
                    match &line.price {
                        Price::Exact { amount, currency } => { <p class={Price} data-price>{money(t, amount, currency)}</p> }
                        Price::From { amount, currency } => {
                            <p class={Price} data-price>
                                <span class={From}>{t.page_from()}</span> " " {money(t, amount, currency)}
                            </p>
                        }
                        Price::Deferred => { <p class={Muted} data-price>{t.page_priced_at_checkout()}</p> }
                    }
                </div>
                <div class={Badges}>
                    if let Some(code) = l.item_language_code.as_deref().filter(|c| !c.trim().is_empty()) {
                        <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>{language(t, code)}</span>
                    }
                    <span
                        class={Badge { tone: if ready { BadgeTone::Success } else { BadgeTone::Warning }, emphasis: BadgeEmphasis::Soft }}
                        data-reason
                    >
                        {reason(t, line.reason)}
                    </span>
                    if options.is_empty() {
                        <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>{t.page_standard()}</span>
                    } else {
                        for option in &options {
                            <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>{*option}</span>
                        }
                    }
                </div>
                if locked.is_some() {
                    <p class={Muted}>{t.page_locked_listing_summary()}</p>
                } else if let Some(id) = preferred {
                    <p class={Badges}>
                        <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>
                            {t.page_preferred_listing()}
                        </span>
                    </p>
                    <p class={Muted}>
                        if let Some(seller) = line.listing_seller(id) {
                            {t.page_preferred_listing_summary(seller)}
                        } else {
                            {t.page_preferred_listing_summary_unnamed()}
                        }
                    </p>
                }
                if let Some(seller) = &seller {
                    <Reputation t={t} seller={seller} />
                }
            </div>
            <div class={Foot}>
                <form
                    class={(Post, Quantity)}
                    id={LineQuantityFormId(key)}
                    method="post"
                    action={url::CartQuantity}
                    data-patch
                    data-unsaved={unsaved}
                    on:connect={handlers::sendsItself(target)}
                    on:change={handlers::commit(event)}
                    on:submit={handlers::inTurn(event, target)}
                    on:corten:error={handlers::unsent(target)}
                >
                    {SubmitKey::field(f.attempt)}
                    for id in &line.line_ids {
                        <input type="hidden" name={f.line_id} value={id}>
                    }
                    <label class={Label} for={quantity_id}>{t.page_quantity()}</label>
                    <fieldset class={Controls} disabled={paused}>
                        <Stepper><NumberField field={&quantity} /></Stepper>
                        <button type="submit" class={(outline(), Update)}>{p.cart_update()}</button>
                    </fieldset>
                </form>
                if preferred.is_some() || !fulfillable {
                    <div class={Actions}>
                        if let Some(preference) = preferred {
                            <LineForm action={url::CartLock} line={line} paused={paused}>
                                <input type="hidden" name={LineInput::FIELDS.preference} value={preference}>
                                <button type="submit" class={outline()} data-write="lock">{t.page_lock_this_listing()}</button>
                            </LineForm>
                        }
                        if !fulfillable {
                            <a class={outline()} href={alternatives}>{t.page_find_alternatives()}</a>
                        }
                    </div>
                }
            </div>
        </li>
    }
}

/// A line write's form: a new attempt (`SubmitKey`), every line merged into the one shown, and
/// the controls, off while `paused`. A `data-patch` form: the runtime posts it and follows the
/// redirect to the cart, read after the write, in place (and reads it again while it is behind);
/// without the script the browser does the same.
#[component(css = CartItem)]
pub fn LineForm<'a, A: AttrValue, C: Render>(action: A, line: &'a Line, paused: bool, children: C) -> impl Render {
    let f = LineInput::FIELDS;
    html! {
        <form class={Post} method="post" action={action} data-patch>
            {SubmitKey::field(f.attempt)}
            for id in &line.line_ids {
                <input type="hidden" name={f.line_id} value={id}>
            }
            <fieldset class={Controls} disabled={paused}>{children}</fieldset>
        </form>
    }
}

/// A line write that did not fully apply (the cart page's attempt notice): what happened, the
/// lines not updated, and for a write not known to have applied, Send the same change again (the
/// same attempt, so it cannot apply twice) and Refresh cart.
#[component(css = CartItem)]
pub fn AttemptBanner<'a>(t: CartMsg, notice: &'a AttemptNotice) -> impl Render {
    let (title, description) = match notice.state {
        State::Partial => (t.page_attempt_partial_title(), t.page_attempt_partial_description()),
        State::Ambiguous => (t.page_attempt_ambiguous_title(), t.page_attempt_ambiguous_description()),
        State::FailedSafe | State::Succeeded => {
            (t.page_attempt_failed_safe_title(), notice.message.as_deref().unwrap_or(t.page_attempt_failed_safe_description()))
        }
    };
    let lines = if notice.state == State::Partial { notice.not_applied.as_slice() } else { &[] };
    let f = LineInput::FIELDS;
    let refresh = url::Cart::default().href();
    html! {
        <section class={Callout::WARNING} aria-labelledby="cart-attempt" data-attempt={notice.state.as_str()}>
            <h2 class={NoticeTitle} id="cart-attempt" tabindex="-1" autofocus>{title}</h2>
            <p role="status">{description}</p>
            if !lines.is_empty() {
                <ul class={NotApplied}>
                    for message in lines {
                        <li>{message.as_deref().unwrap_or(t.page_attempt_line_not_applied())}</li>
                    }
                </ul>
            }
            if let Some((write, input)) = &notice.resend {
                <div class={Resend}>
                    <form class={Post} method="post" action={write_action(*write)} data-patch>
                        <input type="hidden" name={f.attempt} value={crate::recovery::attempt_text(&input.attempt)}>
                        for id in &input.line_id {
                            <input type="hidden" name={f.line_id} value={id}>
                        }
                        <input type="hidden" name={f.quantity} value={&input.quantity}>
                        <input type="hidden" name={f.preference} value={&input.preference}>
                        <button type="submit" class={outline()}>{t.page_attempt_resend()}</button>
                    </form>
                    <a class={outline()} href={&refresh}>{t.page_refresh_cart()}</a>
                </div>
            }
        </section>
    }
}

/// Where a line write posts.
fn write_action(write: Write) -> String {
    match write {
        Write::Quantity => url::CartQuantity.href(),
        Write::Remove => url::CartRemove.href(),
        Write::Lock => url::CartLock.href(),
    }
}

/// A seller and its reviews (`AccountReputationSummary`): the rating and count, or "No reviews
/// yet".
#[component(css = CartItem)]
pub fn Reputation<'a>(t: CartMsg, seller: &'a Seller<'a>) -> impl Render {
    html! {
        <p class={Seller}>
            <span class={Name}>{seller.name}</span>
            match seller.rating {
                Some((rating, count)) => {
                    <span class={Rating} role="group" aria-label={t.page_seller_reputation_label()}>
                        <span aria-hidden="true">"\u{2605}"</span> " "
                        <strong>{format!("{rating:.1}")}</strong> " " {format!("({count})")}
                    </span>
                }
                None => { <span class={Rating}>{t.page_seller_reputation_empty()}</span> }
            }
        </p>
    }
}

/// An alternative, not a receipt: the API's accepted snapshot travels with this offer.
#[component(css = CartItem)]
pub fn SavingsOffer<'a>(
    title: &'a str,
    description: &'a str,
    t: CartMsg,
    snapshot: Option<&'a Snapshot>,
    seller: Option<&'a Seller<'a>>,
) -> impl Render {
    html! {
        <div class={(Savings, Motion { effect: Effect::Controls })}>
            if let Some(seller) = seller {
                <details class={Comparison}>
                    <summary class={SavingsTitle}>
                        <platform::ui::icon::Icon glyph={platform::glyphs::TAG} />
                        <span>{title}</span>
                        <platform::ui::icon::Icon glyph={platform::glyphs::CHEVRON_DOWN} />
                    </summary>
                    <Reputation t={t} seller={seller} />
                </details>
            } else {
                <p class={(Comparison, SavingsTitle)}>
                    <platform::ui::icon::Icon glyph={platform::glyphs::TAG} />
                    <span>{title}</span>
                </p>
            }
            <p class={Muted}>{description}</p>
            if let Some(snapshot) = snapshot {
                <CheckoutForm snapshot={Some(snapshot)} label={t.page_use_lower_fulfillment()} primary={false} quoted={false} />
            }
        </div>
    }
}

/// What needs attention before the cart can proceed.
#[component(css = CartItem)]
pub fn CartNotice<'a, C: Render>(title: &'a str, warning: bool, children: C) -> impl Render {
    html! {
        <div class={if warning { Callout::WARNING } else { Callout::INFO }} role="note">
            <p class={NoticeTitle}>{title}</p>
            {children}
        </div>
    }
}

/// Why checkout did not start (the cart page's "Checkout issue"): the API's reason.
#[component(css = CartItem)]
pub fn CartIssue<'a>(title: &'a str, text: &'a str) -> impl Render {
    html! {
        <div class={Callout::DANGER} role="alert">
            <p class={NoticeTitle}>{title}</p>
            <p>{text}</p>
        </div>
    }
}

/// The API's item subtotal is not a delivered quote.
#[component(css = CartItem)]
pub fn CartTotals<'a>(t: CartMsg, items: u64, total: &'a MoneyDisplay, known: bool, focus: bool) -> impl Render {
    html! {
        <dl
            id={CartCostsId}
            tabindex="-1"
            autofocus={focus}
            class={(Totals, AmountList {})}
        >
            <div>
                <dt>{t.page_items()}</dt>
                <dd data-items>{items}</dd>
            </div>
            <div>
                <dt class={Muted}>{t.page_shipping_and_tax()}</dt>
                <dd>{t.page_calculated_at_checkout()}</dd>
            </div>
            <div class={(Total, AmountConclusion {})}>
                <dt>{t.page_estimated_total()}</dt>
                <dd class={(known.then_some(Amount), (!known).then_some(Quiet))} data-total>{total}</dd>
                <dd class={Caption}>{t.page_final_total_confirmed()}</dd>
            </div>
        </dl>
        <p class={Secure}>{t.page_no_payment_until_checkout()}</p>
    }
}

/// The checkout bar (`StickyCtaBar`): the total, what checkout will add, and the actions.
/// The script shows that a change was not confirmed (`cart_item.js`), which the server cannot know.
#[component(css = CartItem)]
pub fn CheckoutBar<'a, A: Render>(
    t: CartMsg,
    p: Pilot,
    total: &'a MoneyDisplay,
    delivered: Option<&'a QuoteFigure>,
    review: bool,
    primary: A,
) -> impl Render {
    html! {
        <section class={(Bar, Motion { effect: Effect::Controls })} aria-label={t.page_check_out()}>
            <div class={BarTotal} data-review={review}>
                <p class={Label}>
                    if let Some(figure) = delivered {
                        {if matches!(figure, QuoteFigure::Exact(_)) { t.page_delivery_exact() } else { t.page_delivery_estimate() }}
                        " · " {t.page_delivery_total()}
                    } else {
                        {t.page_estimated_total()}
                    }
                </p>
                <p class={(BarAmount, matches!(total, MoneyDisplay::Fallback(_)).then_some(Unpriced))}>{total}</p>
                <p class={Muted}>
                    {if review { t.page_resolve_before_payment() } else if delivered.is_some() { t.page_delivery_review() } else { t.page_taxes_and_shipping_calculated() }}
                </p>
            </div>
            <div class={BarActions}>{primary}</div>
            <p class={BarSaid} role="status">
                <span id={CartUnconfirmedId} hidden>
                    {p.cart_unconfirmed()} " " <a href={url::Cart::default()}>{t.page_refresh_cart()}</a>
                </span>
            </p>
        </section>
    }
}

/// The cart's one way on is the large button; every other action is an outline.
fn action(primary: bool) -> Button {
    if primary { Button { variant: ButtonVariant::Primary, size: ButtonSize::Lg } } else { outline() }
}

/// A link styled as a button, to a marketplace page: Keep shopping, and Continue to checkout for a
/// cart that is not ready (marketplace's `LinkButton`s).
#[component(css = CartItem)]
pub fn CheckoutLink<'a>(href: &'a str, label: &'a str, primary: bool) -> impl Render {
    html! { <a class={action(primary)} href={href}>{label}</a> }
}

/// Check out, or Use lower price (marketplace's `CheckoutForm`): posts the offer's decision as
/// `snapshot` was read with it. The pilot starts the checkout session and the browser follows the
/// redirect to marketplace's checkout, which the app's policy allows (`form_action`). A plain
/// form, so the browser leaves the page whether or not the script runs; with it, once the cart's
/// writes that are out are in (`cart_item.js`).
#[component(css = CartItem)]
pub fn CheckoutForm<'a>(snapshot: Option<&'a Snapshot>, label: &'a str, primary: bool, quoted: bool) -> impl Render {
    let input = snapshot.map(CheckoutInput::of).unwrap_or_default();
    let f = CheckoutInput::FIELDS;
    html! {
        <form
            class={Post}
            method="post"
            action={url::CartCheckout}
            data-checks-out
            on:submit={handlers::checkOut(event, target, ElementId::of(&CartUnconfirmedId))}
        >
            if let (true, Some(snapshot)) = (quoted, snapshot) {
                <input type="hidden" name={f.snapshot} value={&snapshot.snapshot_id}>
            }
            <input type="hidden" name={f.offer} value={&input.offer}>
            <input type="hidden" name={f.line} value={&input.line}>
            <input type="hidden" name={f.listing} value={&input.listing}>
            <button type="submit" class={action(primary)}>{label}</button>
        </form>
    }
}

/// No line in the cart (`MarketplaceEmptyState` with its trust cue), or none yet after an add whose
/// receipt expired (`missing`: the page says the add may be missing, with Refresh cart).
#[component(css = CartItem)]
pub fn EmptyCart(t: CartMsg, missing: bool) -> impl Render {
    html! {
        <div id={CartCostsId} class={CartEmpty}>
            <EmptyState title={t.page_your_cart_is_empty()}>
                if missing {
                    <p class={Muted}>{t.route_cart_missing_after_fresh_write()}</p>
                    <p><CheckoutLink href={&url::Cart::default().href()} label={t.page_refresh_cart()} primary={false} /></p>
                } else {
                    <p class={Muted}>{t.page_browse_the_marketplace_and_add_a()}</p>
                    <div class={Cue}>
                        <p class={NoticeTitle}>{t.page_empty_cart_protection_title()}</p>
                        <p class={Muted}>{t.page_empty_cart_protection_description()}</p>
                    </div>
                }
                <p><CheckoutLink href={&link("/search")} label={t.page_keep_shopping()} primary /></p>
            </EmptyState>
        </div>
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn an_unnamed_alternative_has_no_empty_seller_disclosure() {
        use super::SavingsOffer;
        use corten::{i18n::Messages as _, prelude::*};
        let t = crate::text::CartMsg::for_locale("en");
        let offer = html! {
            <SavingsOffer t={t} title="Item savings" description="Check shipping" snapshot={None} seller={None} />
        }
        .to_html();
        assert!(offer.contains("Item savings") && offer.contains("Check shipping"));
        assert!(!offer.contains("<details") && !offer.contains("<summary"));
    }

    /// Corten writes money as Chase Sets' `formatMoney` does in `en`: its own cases
    /// (contracts/localization/money.test.ts), and Intl's forms for other currencies.
    #[test]
    fn money_is_written_as_chase_sets_writes_it() {
        use corten::i18n::Messages as _;
        let t = crate::text::CartMsg::for_locale("en");
        let money = |amount: &str, currency: &str| super::money(t, amount, currency).into_text();
        assert_eq!(money("145.00", "USD"), "$145.00");
        assert_eq!(money("12.34", "usd"), "$12.34");
        assert_eq!(money("12.3", "USD"), "$12.30");
        assert_eq!(money("12", "USD"), "$12.00");
        assert_eq!(money("1234567.89", "USD"), "$1,234,567.89");
        assert_eq!(money("-42.50", "USD"), "-$42.50");
        assert_eq!(money("0.00", "USD"), "$0.00");
        assert_eq!(money("9999999999.99", "USD"), "$9,999,999,999.99");
        assert_eq!(money("pending", "USD"), "pending USD");
        assert_eq!(money("1234.5", "EUR"), "\u{20ac}1,234.50");
        assert_eq!(money("1234.5", "CAD"), "CA$1,234.50");
        assert_eq!(money("1234.5", "CHF"), "CHF\u{a0}1,234.50");
    }
}

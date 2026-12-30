//! Add matching products to Buy Cart's sheet (marketplace's `CommerceSheet` on the search page):
//! what the add would put in the cart, or what it came to, and Add eligible products. The search
//! page draws it empty, and the preview's answer replaces it (`bulk_cart`); without JavaScript the
//! search page is drawn with it open.
use corten::prelude::*;
use platform::{
    buttons::{outline, primary},
    callout::Callout,
    heading::PartTitle,
    ui::{
        icon::Icon,
        motion::{Effect, Motion},
    },
};

use super::{on_marketplace, printing_line::PrintingLine, product_options::options_text, srcset_on_marketplace};
use crate::{
    api::{BulkCartLine, BulkCartSkipped},
    app::url,
    bulk_cart::{BulkFields, NotAdded, Sheet},
    buying::cart_href,
    text::{
        Pilot, SearchMsg,
        search_msg::{PageBulkAddedSummary, PageBulkFailedLine, PageBulkPreviewDescription},
    },
};

/// The sheet, which the preview's answer replaces.
#[derive(Id)]
pub struct BulkCartId;

/// The sheet's heading, and the heading of an add that did not settle.
const TITLE: &str = "bulk-cart-title";
const RESULT: &str = "search-bulk-add-result";

/// The sheet, or with no `sheet` the empty one the preview fills. `pairs` are the search's
/// parameters its forms send again. Drawn `open`, so it is in
/// front of the buyer without JavaScript, and `corten_ui::dialog::modal` makes it modal when it
/// joins the page.
#[component(css)]
pub fn BulkCartSheet<'a>(t: SearchMsg, sheet: Option<&'a Sheet>, pairs: &'a [(String, String)]) -> impl Patch {
    let action = url::SearchCart.href();
    let preview = sheet.and_then(Sheet::preview);
    let partial = match sheet {
        Some(Sheet::Partial { added, merged, not_added, .. }) => Some((*added, *merged, not_added.as_slice())),
        _ => None,
    };
    let unsettled = match sheet {
        Some(Sheet::Ambiguous { attempt, .. }) => {
            Some((t.page_bulk_ambiguous_title(), t.page_bulk_ambiguous_description().to_owned(), Some(attempt.as_str())))
        }
        Some(Sheet::NotApplied { message, .. }) => Some((
            t.page_bulk_not_applied_title(),
            message.clone().unwrap_or_else(|| t.page_bulk_not_applied_description().to_owned()),
            None,
        )),
        _ => None,
    };
    let can_add = sheet.is_some_and(Sheet::can_add);
    let cart = cart_href("");
    // After a definite refusal the buyer can still review before trying again.
    // Never present a partial or uncertain attempt's original lines as a receipt.
    let review = matches!(sheet, Some(Sheet::Preview(_) | Sheet::NotApplied { .. }));
    html! {
        match sheet {
            None => <dialog id={BulkCartId} class={Dialog}></dialog>,
            Some(sheet) => {
                <dialog
                    class={(Dialog, Motion { effect: Effect::Sheet })}
                    id={BulkCartId}
                    aria-labelledby={TITLE}
                    open
                    on:connect={corten_ui::dialog::modal(target, signal)}
                >
                    <div class={Scroll}>
                        <div class={Head}>
                            <h2 class={PartTitle {}} id={TITLE} tabindex="-1" autofocus>
                                if partial.is_some() { {t.page_bulk_added_title()} } else { {t.page_bulk_preview_title()} }
                            </h2>
                            if let Some(p) = preview.filter(|_| review) {
                                <p class={Muted}>
                                    {t.page_bulk_preview_description(PageBulkPreviewDescription { eligible: p.eligible_count, skipped: p.skipped_count })}
                                </p>
                            }
                        </div>
                        if matches!(sheet, Sheet::Failed) {
                            <div class={Callout::DANGER} role="alert">
                                <p class={Strong}>{t.page_bulk_error_title()}</p>
                                <p>{t.page_bulk_error_description()}</p>
                            </div>
                        }
                        if let Some(p) = preview.filter(|p| review && p.over_limit) {
                            <div class={Callout::WARNING} role="status">
                                <p class={Strong}>{t.page_bulk_over_limit_title()}</p>
                                <p>{t.page_bulk_over_limit_description(p.limit)}</p>
                            </div>
                        }
                        if let Some((title, text, resend)) = &unsettled {
                            <div class={Result}>
                                <h3 class={Subtitle} id={RESULT}>{*title}</h3>
                                <p class={Muted} role="alert">{text}</p>
                                if let Some(attempt) = resend {
                                    <form class={Actions} method="post" action={&action} data-patch>
                                        for (name, value) in pairs {
                                            <input type="hidden" name={name} value={value}>
                                        }
                                        <input type="hidden" name={BulkFields::FIELDS.attempt} value={*attempt}>
                                        <button type="submit" class={outline()}>{t.page_bulk_resend()}</button>
                                        <a class={outline()} href={&cart}>{t.page_review_cart()}</a>
                                    </form>
                                }
                            </div>
                        }
                        if let Some((added, merged, not_added)) = partial {
                            <div
                                class={if not_added.is_empty() { Callout::SUCCESS } else { Callout::WARNING }}
                                role="status"
                            >
                                <p class={Strong}>{t.page_bulk_added_summary(PageBulkAddedSummary { added, merged })}</p>
                                <p>{t.page_bulk_added_description(not_added.len())}</p>
                            </div>
                            <NotAddedLines t={t} lines={not_added} />
                        }
                        if let Some(p) = preview.filter(|p| review && !p.over_limit) {
                            <dl class={Stats}>
                                <div>
                                    <dt>{t.page_bulk_matches()}</dt>
                                    <dd>{p.total_matches.unwrap_or(p.eligible_count + p.skipped_count)}</dd>
                                </div>
                                <div>
                                    <dt>{t.page_bulk_ready()}</dt>
                                    <dd>{p.eligible_count}</dd>
                                </div>
                                <div>
                                    <dt>{t.page_bulk_need_options()}</dt>
                                    <dd>{p.skipped_count}</dd>
                                </div>
                            </dl>
                            if !p.skipped_items.is_empty() {
                                <OptionsNeeded t={t} items={&p.skipped_items} />
                            }
                            if !p.lines.is_empty() {
                                <PreviewLines lines={&p.lines} />
                            }
                        }
                        if let Some(p) = preview.filter(|p| partial.is_some() && !p.skipped_items.is_empty()) {
                            <OptionsNeeded t={t} items={&p.skipped_items} />
                        }
                    </div>
                    <div class={Actions}>
                        if can_add {
                            <p class={(Muted, Recheck)}>{Pilot::default().match_review_notice()}</p>
                        }
                        <button type="button" class={outline()} command="close" commandfor={BulkCartId}>{t.page_close()}</button>
                        if partial.is_some() {
                            <a class={primary()} href={&cart}>{t.page_review_cart()}</a>
                        } else if preview.is_some() && unsettled.as_ref().is_none_or(|(_, _, resend)| resend.is_none()) {
                            <form class={Add} method="post" action={&action} data-patch>
                                {SubmitKey::field(BulkFields::FIELDS.attempt)}
                                for (name, value) in pairs {
                                    <input type="hidden" name={name} value={value}>
                                }
                                <button type="submit" class={primary()} disabled={!can_add}>
                                    {t.page_add_eligible_products()}
                                </button>
                            </form>
                        }
                    </div>
                </dialog>
            }
        }
    }
}

/// The product the search resolved, not a listing or an offer from a seller.
#[component(css = BulkCartSheet)]
fn PreviewLines<'a>(lines: &'a [BulkCartLine]) -> impl Render {
    let p = Pilot::default();
    html! {
        <section class={Review}>
            <h3 class={Subtitle}>{p.match_review_title()}</h3>
            <p class={Muted}>{p.evidence_catalog()}</p>
            <ul class={Products}>
                for line in lines {
                    <li>
                        <span class={Art}>
                            if let Some(src) = line.image_url.as_deref().filter(|s| !s.trim().is_empty()) {
                                <img
                                    src={on_marketplace(src)}
                                    srcset={line.image_srcset.as_deref().map(srcset_on_marketplace)}
                                    sizes="3rem"
                                    alt=""
                                    decoding="async"
                                    loading="lazy"
                                >
                            } else {
                                <Icon glyph={platform::glyphs::IMAGE} />
                            }
                        </span>
                        <div>
                            <strong>{&line.title}</strong>
                            if let Some(text) = &line.subtitle { <p class={Muted}>{text}</p> }
                            <PrintingLine
                                printing={line.card_variant.as_deref()}
                                said={line.subtitle.as_deref()}
                                lead={false}
                            />
                            if let Some(summary) = &options_text(line.product_summary.as_deref()) {
                                <p class={Variant}>{summary}</p>
                            }
                        </div>
                        <span class={Quantity}>{p.match_review_quantity(line.quantity)}</span>
                    </li>
                }
            </ul>
        </section>
    }
}

#[component(css = BulkCartSheet)]
fn OptionsNeeded<'a>(t: SearchMsg, items: &'a [BulkCartSkipped]) -> impl Render {
    html! {
        <section class={Decisions}>
            <h3 class={Subtitle}>{t.page_bulk_skipped_title()}</h3>
            <ul>
                for item in items {
                    <li>
                        if let Some(slug) = item.slug.as_deref().map(str::trim).filter(|s| !matches!(*s, "" | "." | "..")) {
                            <a class={Choice} href={url::Item { slug, state: Default::default(), after: Default::default() }}>
                                <Reason item={item} />
                                <Icon glyph={platform::glyphs::CHEVRON_RIGHT} />
                            </a>
                        } else {
                            <Reason item={item} />
                        }
                    </li>
                }
            </ul>
        </section>
    }
}

#[component(css = BulkCartSheet)]
fn Reason<'a>(item: &'a BulkCartSkipped) -> impl Render {
    html! {
        <span>
            if let Some(title) = &item.title { <strong>{title}</strong> }
            <PrintingLine printing={item.card_variant.as_deref()} said={item.title.as_deref()} lead={false} />
            <span class={Muted}>{&item.message}</span>
        </span>
    }
}

/// Each line the add did not put in the cart, with the API's reason.
#[component(css = BulkCartSheet)]
fn NotAddedLines<'a>(t: SearchMsg, lines: &'a [NotAdded]) -> impl Render {
    html! {
        if !lines.is_empty() {
            <ul class={Lines}>
                for line in lines {
                    <li>
                        if let Some(message) = &line.message {
                            {t.page_bulk_failed_line(PageBulkFailedLine { title: &line.title, message })}
                        } else {
                            {&line.title}
                        }
                    </li>
                }
            </ul>
        }
    }
}

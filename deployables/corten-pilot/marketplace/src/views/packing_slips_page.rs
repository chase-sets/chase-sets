//! Packing slips to print: the toolbar (Seller, Packing slips, how many are ready, the format
//! chooser and Print), then a slip per shipment: its order and shipment references, Ship to and
//! Ship from, and its items with no prices.
//!
//! On screen each slip is a sheet the shape of its paper; on a phone it is one column whose rows
//! stack, each with its quantity labelled. Printed, the top bar and the toolbar are left out and
//! each slip is a page of its own size (`@page packing-slips-page-letter` or
//! `@page packing-slips-page-thermal`). Print is corten-ui's `PrintButton`, in the toolbar, which
//! print hides.
use corten::prelude::*;
use corten_ui::PrintButton;
use platform::{
    buttons::{outline, primary},
    heading::{Eyebrow, PageTitle},
};

use super::{
    order_page::display_reference, packing_page::address_lines, printing_line::PrintingLine, product_options::options_text,
};
use crate::{
    api::ShipmentDetail,
    app::url,
    packing_slips::{Format, SlipsScreen},
    text::ShipmentsMsg,
};

#[derive(Fields)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct FormatFields {
    #[serde(default)]
    shipment_ids: Vec<String>,
    format: String,
}

/// The page.
#[component(css, js)]
pub fn PackingSlipsPage<'a>(t: ShipmentsMsg, screen: &'a SlipsScreen, shipment_ids: &'a [String]) -> impl Render {
    let (form, format, sheets) = refs();
    let fields = FormatFields::FIELDS;
    let action = url::PackingSlips { shipment_ids: &[], format: None };
    html! {
        <div class={Page}>
            <div class={Toolbar}>
                <div class={Copy}>
                    <p class={Eyebrow {}}>{t.slip_seller()}</p>
                    <h1 class={PageTitle {}}>{t.slip_packing_slips()}</h1>
                    <p class={Muted}>{t.slip_ready_to_print(screen.slips.len())}</p>
                </div>
                <div class={Actions}>
                    <form
                        ref={form}
                        class={Chooser}
                        method="get"
                        action={action}
                        on:submit={js::choose(event, target, format, sheets)}
                    >
                        for id in shipment_ids {
                            <input type="hidden" name={fields.shipment_ids} value={id}>
                        }
                        <label class={Field}>
                            <span class={Label}>{t.slip_format()}</span>
                            <select
                                ref={format}
                                name={fields.format}
                                on:change={js::apply(form)}
                            >
                                <option value={Format::Letter.as_str()} selected={screen.format == Format::Letter}>
                                    {t.slip_letter()}
                                </option>
                                <option value={Format::Thermal.as_str()} selected={screen.format == Format::Thermal}>
                                    {t.slip_thermal_4x6()}
                                </option>
                            </select>
                        </label>
                        <button type="submit" class={outline()}>{t.slip_change_format()}</button>
                    </form>
                    <PrintButton label={t.slip_print()} class={primary()} />
                </div>
            </div>
            <div ref={sheets} class={Sheets} data-format={screen.format.as_str()}>
                for slip in &screen.slips {
                    <Slip t={t} slip={slip} />
                }
            </div>
        </div>
    }
}

/// One shipment's slip.
#[component(css = PackingSlipsPage)]
fn Slip<'a>(t: ShipmentsMsg, slip: &'a ShipmentDetail) -> impl Render {
    let to = slip.shipping_destination_snapshot.as_ref().map(address_lines).unwrap_or_default();
    let from = slip.shipping_origin_snapshot.as_ref().map(address_lines);
    html! {
        <article class={Sheet} data-theme="light" data-packing-slip-page>
            <header class={SheetHeader}>
                <div>
                    <h2 class={SheetTitle}>{t.slip_packing_slip()}</h2>
                    <div class={Line}>{t.slip_order()}": "{display_reference(&slip.order_id)}</div>
                </div>
                <div class={Reference}>
                    <div>{t.slip_shipment()}</div>
                    <div>{&slip.display_reference}</div>
                </div>
            </header>
            <section class={Addresses}>
                <div>
                    <h3 class={SectionTitle}>{t.slip_ship_to()}</h3>
                    for line in &to {
                        <div class={Line}>{line}</div>
                    }
                </div>
                if let Some(from) = &from {
                    <div>
                        <h3 class={SectionTitle}>{t.slip_ship_from()}</h3>
                        for line in from {
                            <div class={Line}>{line}</div>
                        }
                    </div>
                }
            </section>
            <section>
                <table class={Items}>
                    // Print repeats the head on every sheet a long slip takes, so each says whose order it is.
                    <thead>
                        <tr>
                            <th colspan="3" class={SectionTitle}>
                                {t.slip_items()}" \u{b7} "{t.slip_order()}": "{display_reference(&slip.order_id)}
                            </th>
                        </tr>
                        <tr>
                            <th scope="col">{t.slip_item()}</th>
                            <th scope="col">{t.slip_product()}</th>
                            <th scope="col" class={Qty}>{t.slip_qty()}</th>
                        </tr>
                    </thead>
                    <tbody>
                        for line in &slip.lines {
                            <tr>
                                <td>
                                    <strong>{&line.item_title}</strong>
                                    if let Some(subtitle) = &line.item_subtitle {
                                        <div>{subtitle}</div>
                                    }
                                    <PrintingLine
                                        printing={line.card_variant.as_deref()}
                                        said={line.item_subtitle.as_deref()}
                                        lead={false}
                                    />
                                </td>
                                <td>
                                    {options_text(line.product_summary.as_deref()).unwrap_or_else(|| t.slip_standard().to_owned())}
                                </td>
                                <td class={Qty}><span class={QtyLabel}>{t.slip_qty()}": "</span>{line.quantity}</td>
                            </tr>
                        }
                    </tbody>
                </table>
            </section>
            <footer>
                <p class={Footer}>{t.slip_no_prices()}</p>
            </footer>
        </article>
    }
}

//! Offer Economics (`OfferEconomicsAdminPage`). Top to bottom: the header, the reporting window,
//! the figures (one column on a phone, two from 40rem, three from 64rem), the standard schedule the
//! foregone fee is measured against, the weekly sell-through (a table that stacks on a phone, a row a
//! block of labelled lines) and the order protection reserve.
use corten::prelude::*;
use platform::{
    heading::{Eyebrow, HeadStack, PageTitle, PartTitle},
    numeric_value::{MoneyDisplay, StatValue},
    ui::{
        badge::BadgeTone,
        stats::{Stat, StatTone, Stats as KitStats, StatsSurface},
        table::{CellLabel, Table as KitTable, TableLayout},
    },
};

use super::{date, usd};
use crate::{
    insights::{Snapshot, ratio_percent},
    text::Ops,
    views::toned,
};

#[component(css = OfferEconomicsPage)]
fn Figure<'a>(label: &'a str, value: MoneyDisplay) -> impl Render {
    html! { <Stat label={label} value={html! { <StatValue value={value} /> }} note="" tone={StatTone::Neutral} /> }
}

#[component(css)]
pub fn OfferEconomicsPage<'a>(o: Ops, snapshot: &'a Snapshot) -> impl Render {
    let s = snapshot;
    let n = |v: u64| o.number(v).to_string();
    let share = ratio_percent(s.locked_gmv_share_ratio.as_deref())
        .map_or_else(|| MoneyDisplay::Fallback(o.oe_not_available().to_owned()), MoneyDisplay::Formatted);
    let schedule = match &s.standard_schedule_source.schedule_label {
        Some(label) => o
            .oe_standard_schedule_description(crate::text::ops::OeStandardScheduleDescription {
                label,
                percent: &format!("{:.2}", s.standard_fee_percentage_bps as f64 / 100.0),
                fixed: &usd(o, &s.standard_fee_fixed_amount),
            })
            .to_string(),
        None => o.oe_standard_schedule_unavailable().to_owned(),
    };
    let reserve = &s.protection_reserve;
    html! {
        <div class={Page}>
            <header class={HeadStack {}}>
                <p class={Eyebrow {}}>{o.oe_eyebrow()}</p>
                <h1 class={PageTitle {}}>{o.oe_title()}</h1>
                <p class={Muted}>{o.oe_description()}</p>
            </header>
            <section class={Card} aria-labelledby="oe-window">
                <h2 class={PartTitle {}} id="oe-window">{o.oe_window()}</h2>
                <p class={Muted}>
                    {o.oe_window_range(crate::text::ops::OeWindowRange { from: &date(o, &s.from), to: &date(o, &s.to) }).to_string()}
                </p>
            </section>
            <dl class={KitStats { surface: StatsSurface::Cards }}>
                <Figure label={o.oe_listings_created()} value={n(s.listings_created_count).into()} />
                <Figure label={o.oe_locked_seller_account_count()} value={n(s.locked_seller_account_count).into()} />
                <Figure label={o.oe_locked_gmv()} value={usd(o, &s.locked_gmv_amount).into()} />
                <Figure label={o.oe_locked_gmv_share()} value={share} />
                <Figure label={o.oe_foregone_fee_estimate()} value={usd(o, &s.foregone_fee_estimate_amount).into()} />
                <Figure label={o.oe_platform_gmv()} value={usd(o, &s.platform_gmv_amount).into()} />
            </dl>
            <section class={Card} aria-labelledby="oe-schedule">
                <h2 class={PartTitle {}} id="oe-schedule">{o.oe_standard_schedule()}</h2>
                <p class={Muted}>{schedule}</p>
            </section>
            <section class={Card} aria-labelledby="oe-trend">
                <h2 class={PartTitle {}} id="oe-trend">{o.oe_sell_through_trend()}</h2>
                if s.weekly_sell_through.is_empty() {
                    <div class={Nothing}>
                        <p class={Strong}>{o.oe_sell_through_empty_title()}</p>
                        <p class={Muted}>{o.oe_sell_through_empty_description()}</p>
                    </div>
                } else {
                    <div class={crate::views::TableSheet::PLAIN}>
                        <KitTable layout={TableLayout::Stack}>
                            <table>
                                <thead>
                                    <tr>
                                        <th scope="col">{o.oe_week()}</th>
                                        <th scope="col">{o.oe_listings_created()}</th>
                                        <th scope="col">{o.oe_cumulative_listings_created()}</th>
                                        <th scope="col">{o.oe_cumulative_trade_count()}</th>
                                        <th scope="col">{o.oe_sell_through_rate()}</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    for week in &s.weekly_sell_through {
                                        <tr>
                                            <td>
                                                <CellLabel>{o.oe_week()}</CellLabel>
                                                {date(o, &week.week_start)}
                                            </td>
                                            <td>
                                                <CellLabel>{o.oe_listings_created()}</CellLabel>
                                                {n(week.listings_created_count)}
                                            </td>
                                            <td>
                                                <CellLabel>{o.oe_cumulative_listings_created()}</CellLabel>
                                                {n(week.cumulative_listings_created_count)}
                                            </td>
                                            <td>
                                                <CellLabel>{o.oe_cumulative_trade_count()}</CellLabel>
                                                {n(week.cumulative_trade_count)}
                                            </td>
                                            <td>
                                                <CellLabel>{o.oe_sell_through_rate()}</CellLabel>
                                                {ratio_percent(week.sell_through_rate.as_deref()).unwrap_or_else(|| o.oe_not_available().to_owned())}
                                            </td>
                                        </tr>
                                    }
                                </tbody>
                            </table>
                        </KitTable>
                    </div>
                }
            </section>
            <section class={Card} aria-labelledby="oe-reserve">
                <h2 class={PartTitle {}} id="oe-reserve">{o.oe_protection_reserve()}</h2>
                if reserve.available {
                    <p><span class={toned(BadgeTone::Success)}>{o.oe_protection_reserve_available()}</span></p>
                    <dl class={KitStats { surface: StatsSurface::Cards }}>
                        <Figure
                            label={o.oe_protection_reserve_contribution()}
                            value={usd(o, &reserve.contribution_amount).into()}
                        />
                        <Figure label={o.oe_protection_reserve_allowance()} value={usd(o, &reserve.allowance_amount).into()} />
                        <Figure label={o.oe_protection_reserve_overage()} value={usd(o, &reserve.overage_amount).into()} />
                        <Figure label={o.oe_protection_reserve_reversals()} value={usd(o, &reserve.reversal_amount).into()} />
                        <Figure label={o.oe_protection_reserve_covered_orders()} value={n(reserve.covered_order_count).into()} />
                    </dl>
                } else {
                    <p><span class={toned(BadgeTone::Neutral)}>{o.oe_protection_reserve_pending()}</span></p>
                    <p class={Muted}>{reserve.reason.as_deref().unwrap_or("")}</p>
                }
            </section>
        </div>
    }
}

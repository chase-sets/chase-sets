//! eBay Deletion Lookup (`EbayAccountDeletionLookupPage`): the user ID form, the banner when the
//! lookup or the counts failed, the unexpired receipts,
//! and Production's subject data counts with the save warning.
use corten::{
    i18n::{DateStyle, TimeStyle, parse_timestamp},
    prelude::*,
};
use platform::callout::{Callout, CalloutApart};
use platform::{
    buttons::primary,
    heading::{HeadStack, PageTitle, PartTitle},
    ui::table::CellLabel,
};

use crate::{
    support::ebay::{EbayScreen, MAX_USER_ID, url},
    text::Sup,
    views::{SheetRows, TableSheet},
};

/// A receipt's time, as admin-web shows it (the API's instant) when it cannot be read.
fn when(t: Sup, at: &str) -> String {
    parse_timestamp(at).map_or_else(|| at.to_owned(), |when| t.date_time(when, DateStyle::Medium, TimeStyle::Short).to_string())
}

#[component(css)]
pub fn EbayPage<'a>(t: Sup, screen: &'a EbayScreen) -> impl Render {
    let f = crate::support::ebay::LookupForm::FIELDS;
    html! {
        <header class={(HeadStack {}, Header)}>
            <h1 class={PageTitle {}}>{t.ebay_title()}</h1>
            <p class={Muted}>{t.ebay_description()}</p>
        </header>
        <section class={Part}>
            <h2 class={PartTitle {}}>{t.ebay_lookup()}</h2>
            <form class={Search} method="post" action={url::Lookup}>
                <label class={Field}>
                    <span>{t.ebay_user_id()}</span>
                    <input type="text" name={f.user_id} required autocomplete="off" spellcheck="false" maxlength={MAX_USER_ID}>
                </label>
                <button type="submit" class={primary()}>{t.ebay_lookup()}</button>
            </form>
        </section>
        if screen.failed {
            <p class={(Callout::DANGER, CalloutApart {})} role="alert">{t.ebay_error()}</p>
        }
        if let Some(matches) = &screen.matches {
            <section class={Part}>
                <h2 class={PartTitle {}}>{t.ebay_receipts()}</h2>
                if matches.is_empty() {
                    <div class={Empty}>
                        <p class={EmptyTitle}>{t.ebay_empty()}</p>
                    </div>
                } else {
                    let head = [t.ebay_notification(), t.ebay_event_date(), t.ebay_expires_at()];
                    <SheetRows sheet={TableSheet::FRAMED} label={t.ebay_receipts()} head={&head}>
                        for receipt in matches {
                            <tr>
                                <td class={Words}>
                                    <CellLabel>{head[0]}</CellLabel>
                                    {&receipt.notification_id}
                                </td>
                                <td>
                                    <CellLabel>{head[1]}</CellLabel>
                                    {when(t, &receipt.event_date)}
                                </td>
                                <td>
                                    <CellLabel>{head[2]}</CellLabel>
                                    {when(t, &receipt.expires_at)}
                                </td>
                            </tr>
                        }
                    </SheetRows>
                }
            </section>
        }
        if let Some(counts) = &screen.counts {
            <section class={Part}>
                <h2 class={PartTitle {}}>{t.ebay_count_title()}</h2>
                <p>
                    {t.ebay_counts(crate::text::sup::EbayCounts { connections: counts.connections, credential_envelopes: counts.credential_envelopes })}
                </p>
                <p class={Muted}>{t.ebay_save_warning()}</p>
            </section>
        }
    }
}

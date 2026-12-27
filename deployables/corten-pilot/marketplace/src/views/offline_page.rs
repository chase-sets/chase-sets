//! The marketplace's offline page: what cannot be shown, why the account's records are safe, and
//! Try again. The service worker answers a navigation it cannot make with this page under the
//! address asked for, so Try again is a link to that address (`href=""`): it loads it again with or
//! without a script.
use corten::prelude::*;
use platform::heading::PageTitle;

use crate::text::SiteMsg;

#[component(css)]
pub fn OfflinePage(t: SiteMsg) -> impl Render {
    html! {
        <div class={Empty}>
            <h1 class={PageTitle {}}>{t.offline_heading()}</h1>
            <p class={Muted}>{t.offline_description()}</p>
            <div class={Cue}>
                <p class={Strong}>{t.offline_protection_title()}</p>
                <p class={Muted}>{t.offline_protection_description()}</p>
            </div>
            <a class={Retry} href="">{t.offline_retry()}</a>
        </div>
    }
}

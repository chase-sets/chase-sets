//! What a price pays its seller, in one sentence: a listing's page and Create listing draw it when
//! the seller checks a price before saving it.
use corten::prelude::*;

use crate::text::{Pilot, pilot};

/// `price`, `net` and `fee` are written amounts; without all three the fee could not be worked out.
#[component(css)]
pub fn TakeHomeLine<'a>(p: Pilot, price: Option<&'a str>, net: Option<&'a str>, fee: Option<&'a str>) -> impl Render {
    html! {
        <p class={Line} role="status">
            if let (Some(price), Some(net), Some(fee)) = (price, net, fee) {
                {p.listing_page_quote(pilot::ListingPageQuote { price, net, fee })}
            } else {
                {p.listing_page_quote_unknown()}
            }
        </p>
    }
}

//! What a checkout asked for that its orders do not hold: said wherever the buyer lands after Pay now,
//! so that nobody takes the whole cart for bought. Nothing when everything was ordered.
use corten::prelude::*;
use platform::callout::Callout;

use crate::{app::url, text::Pilot};

/// `items` names each line that stayed in the cart (`CheckoutSession::left_out`).
#[component(css)]
pub fn LeftOut<'a>(p: Pilot, items: &'a [String]) -> impl Render {
    html! {
        if !items.is_empty() {
            <section class={Callout::WARNING} aria-label={p.checkout_left_out_title()} data-checkout-left-out>
                <p class={Title}>{p.checkout_left_out_title()}</p>
                <p>{p.checkout_left_out_text()}</p>
                <ul class={Items}>
                    for item in items {
                        <li>{item}</li>
                    }
                </ul>
                <p><a href={url::Cart::default()}>{p.checkout_left_out_cart()}</a></p>
            </section>
        }
    }
}

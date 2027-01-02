/// The canonical Form option on the Product, independent of labels and option order.
pub fn wrapped(product_id: &str) -> bool {
    product_id.split_once("::").is_some_and(|(_, options)| {
        options
            .split('|')
            .any(|pair| pair == "dim_seed_form:chc_seed_form_wrapped")
    })
}

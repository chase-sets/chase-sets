use super::*;

#[corten::routes]
mod url {
    #[route("/", get = show)]
    pub struct Home;
}

async fn show(req: Req) -> HtmlResult {
    req.page(html! {
        <html lang="en" data-theme="dark">
            <head>
                <title>"Print review"</title>
                <Corten />
            </head>
            <body>
                <main class={FoilPanel { density: Density::Work }}>
                    <WorkRow title="Delivery claim" detail="Photos differ" state={Signal::Attention("Needs review")} />
                    <Evidence summary="Inspect" facts={&[]} />
                    <button class={FoilAction { variant: ButtonVariant::Primary }} type="button" disabled>"Resolve"</button>
                </main>
            </body>
        </html>
    })
}

#[tokio::test]
async fn registered_components_render_in_a_corten_page() {
    let app = App::new(url::router())
        .components(&[crate::theme::TOKENS, crate::numeric_value::NumericValue])
        .components(crate::ui::COMPONENTS)
        .components(COMPONENTS)
        .test();
    let page = app.get(&url::Home).await;
    assert!(page.status().is_success(), "{}", page.text());
    assert!(page.text().contains("Needs review"));
    assert!(page.text().contains("foil-panel__panel"));
}

#[test]
fn a_catalog_variant_does_not_require_card_attributes() {
    let view = html! {
        <ProductIdentity name="Eclipse hoodie" reference="" variant="XL · Ink black">"XL"</ProductIdentity>
    }
    .to_html();
    assert!(view.contains("Eclipse hoodie") && view.contains("XL · Ink black"));
    assert!(!view.contains("foil-panel__reference"));
}

#[test]
fn print_and_decision_keep_identity_and_escape_evidence() {
    let print = Print { name: "Luna & Co", reference: "MEW 199/165", finish: "Holofoil", language: "English" };
    let facts = [Fact { label: "Maker", value: "<script>not trusted</script>" }];
    let view = html! {
        <section class={FoilPanel { density: Density::Work }}>
            <PrintIdentity print={&print}>"?"</PrintIdentity>
            <WorkRow title="Stock" detail="No fresh snapshot" state={Signal::Blocked("Held")} />
            <Evidence summary="Why?" facts={&facts} />
        </section>
    }
    .to_html();
    for text in ["Luna &amp; Co", "MEW 199/165", "English", "Holofoil", "Held", "<details", "&lt;script&gt;"] {
        assert!(view.contains(text), "{text} absent from {view}");
    }
    assert!(!view.contains("<script>"));
}

#[test]
fn unknown_quotes_are_not_numeric_and_approvals_are_not_charges() {
    let lines = [AmountLine { label: "Items", value: MoneyDisplay::Formatted("$16.92".into()) }];
    let total = AmountLine { label: "Delivered", value: MoneyDisplay::Fallback("Quote pending".into()) };
    let view = html! {
        <AmountBreakdown lines={&lines} total={&total} />
        <ActionReceipt actor="Operator" authority="G-03" timestamp="8:30 AM" outcome="Approved once" reason="Batch only" />
    }
    .to_html();
    assert_eq!(view.matches("numeric-value__amount").count(), 1);
    for text in ["$16.92", "Quote pending", "Operator", "G-03", "8:30 AM", "Approved once", "Batch only"] {
        assert!(view.contains(text));
    }
    assert!(!view.contains("$0.00"));
}

//! A set's page, to anyone: `/sets/{slug}`, the set and its cataloged items, and
//! `/sets/{slug}/{edition}`, one of its editions alone. An old slug moves to the set's own for good,
//! with the address's query; a set or an edition the API does not have is a 404 and a failed read a
//! 502, as marketplace's are.
use corten::{
    http::{HeaderMap, StatusCode, Uri},
    prelude::*,
};
use serde_json::{Value, json};

use crate::{
    api::{Search, SetPage},
    app::{Shared, marketplace_origin, url},
    auth::Session,
    text::{Pilot, SearchMsg},
    views,
};

pub(crate) async fn page(
    req: Req,
    session: Option<corten::Caller<Session>>,
    State(config): State<Shared>,
    headers: HeaderMap,
    uri: Uri,
    Params(route): Params<url::sets::Set<'_>>,
) -> HtmlResult {
    show(req, session, config, headers, uri, &route.slug, None).await
}

/// One edition of the set.
pub(crate) async fn edition(
    req: Req,
    session: Option<corten::Caller<Session>>,
    State(config): State<Shared>,
    headers: HeaderMap,
    uri: Uri,
    Params(route): Params<url::sets::SetEdition<'_>>,
) -> HtmlResult {
    show(req, session, config, headers, uri, &route.slug, Some(&route.edition)).await
}

/// The address of a set's page, or of one of its editions'.
fn address(slug: &str, edition: Option<&str>) -> String {
    match edition {
        Some(edition) => url::SetEdition { slug, edition }.href(),
        None => url::Set { slug }.href(),
    }
}

async fn show(
    req: Req,
    session: Option<corten::Caller<Session>>,
    config: Shared,
    headers: HeaderMap,
    uri: Uri,
    slug: &str,
    edition: Option<&str>,
) -> HtmlResult {
    let caller = config.platform.caller(&headers, config.proto, None);
    let set = match caller.set(slug, edition).await {
        // An API that does not know editions yet answers with the whole set.
        Ok(Some(set)) if set.edition.as_ref().map(|edition| edition.key.as_str()) == edition => set,
        Ok(_) => return Err(corten::Error::status(StatusCode::NOT_FOUND)),
        Err(error) => return Err(corten::Error::new(error).with_status(StatusCode::BAD_GATEWAY)),
    };
    if !set.slug.is_empty() && set.slug != slug {
        let to = address(&set.slug, edition);
        let to = match uri.query() {
            Some(query) if !query.is_empty() => format!("{to}?{query}"),
            _ => to,
        };
        let to: Uri = to.parse().map_err(corten::Error::new)?;
        return req.moved(&to);
    }
    let (t, p): (SearchMsg, Pilot) = (req.t(), req.t());
    let canonical = format!("{}{}", marketplace_origin(), address(&set.slug, edition));
    let name = views::set_name(p, &set);
    let title = t.set_card_list_meta_title(&name).to_string();
    let description = t
        .set_browse_card_list_description(crate::text::search_msg::SetBrowseCardListDescription {
            name: &name,
            count: set.item_count,
        })
        .to_string();
    let breadcrumb = breadcrumb(t, &set, &canonical);
    let (og_title, og_description) = (title.as_str(), description.as_str());
    let head = html! {
        <meta name="description" content={og_description}>
        <link rel="canonical" href={&canonical}>
        <meta property="og:title" content={og_title}>
        <meta property="og:description" content={og_description}>
        <meta property="og:type" content="website">
        <JsonLd value={&breadcrumb} />
    };
    let session = session.as_deref();
    let viewer = session.and_then(Session::viewer);
    req.page(html! {
        <views::Layout req={&req} viewer={viewer} title={&title} head={head}>
            <views::SetPage t={t} p={p} set={&set} />
        </views::Layout>
    })
}

/// Marketplace, Browse, the release when the set is a section of one, the set and its edition when the page is of one, as a schema.org BreadcrumbList (`buildBreadcrumbListJsonLd`).
fn breadcrumb(t: SearchMsg, set: &SetPage, canonical: &str) -> Value {
    let origin = marketplace_origin();
    let mut trail = vec![(t.set_marketplace(), format!("{origin}/")), (t.set_browse(), format!("{origin}/search"))];
    if let Some(release) = &set.release {
        trail.push((release.name.as_str(), format!("{origin}{}", address(&release.slug, None))));
    }
    if let Some(edition) = &set.edition {
        trail.push((set.name.as_str(), format!("{origin}{}", address(&set.slug, None))));
        trail.push((edition.name.as_str(), canonical.to_owned()));
    } else {
        trail.push((set.name.as_str(), canonical.to_owned()));
    }
    let items: Vec<Value> = trail
        .iter()
        .enumerate()
        .map(|(i, (name, url))| json!({ "@type": "ListItem", "position": i + 1, "name": name, "item": url }))
        .collect();
    json!({ "@context": "https://schema.org", "@type": "BreadcrumbList", "itemListElement": items })
}

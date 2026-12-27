//! The policies, help articles and contact page are the public site's (`public`), and the
//! marketplace's own origin answers their addresses with a 404. So every link to one goes through
//! `on_public`, and every address given to it is one the public site has, fragment included.

use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::Path,
};

use serde_json::Value;

/// The public site's addresses with no parameter in them, each with the ids a fragment may name.
fn public_pages() -> BTreeMap<String, BTreeSet<String>> {
    let public = Path::new(env!("CARGO_MANIFEST_DIR")).join("../public");
    let read = |file: &str| fs::read_to_string(public.join(file)).unwrap();
    let mut pages = BTreeMap::new();
    for rest in read("src/app.rs").split("#[route(\"").skip(1) {
        let path = rest.split('"').next().unwrap();
        if !path.contains('{') {
            pages.insert(path.to_owned(), BTreeSet::new());
        }
    }
    let help: Value = serde_json::from_str(&read("help.json")).unwrap();
    let policies: Value = serde_json::from_str(&read("policies.json")).unwrap();
    for (documents, parts) in [(&help["articles"], "headings"), (&policies, "sections")] {
        for document in documents.as_array().unwrap() {
            let ids = document[parts].as_array().unwrap().iter().map(|part| part["id"].as_str().unwrap().to_owned());
            pages.entry(document["href"].as_str().unwrap().to_owned()).or_insert_with(BTreeSet::new).extend(ids);
        }
    }
    pages
}

/// The string literals `call` is given in the app's Rust and scripts, each with its file.
fn literals(call: &str) -> Vec<(String, String)> {
    let mut found = Vec::new();
    let mut folders = vec![Path::new(env!("CARGO_MANIFEST_DIR")).join("src")];
    while let Some(folder) = folders.pop() {
        for entry in fs::read_dir(folder).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                folders.push(path);
                continue;
            }
            let file = path.file_name().unwrap().to_str().unwrap().to_owned();
            if file == "tests.rs" || path.extension().is_none_or(|ext| ext != "rs" && ext != "js") {
                continue;
            }
            for rest in fs::read_to_string(&path).unwrap().split(call).skip(1) {
                found.push((file.clone(), rest.split('"').next().unwrap().to_owned()));
            }
        }
    }
    found
}

#[test]
fn every_link_to_the_public_site_names_a_page_it_has() {
    let pages = public_pages();
    let links = literals("on_public(\"");
    assert!(links.len() >= 20, "found only {} links", links.len());
    let wrong: Vec<_> = links
        .iter()
        .filter(|(_, href)| {
            let (path, fragment) = href.split_once('#').map_or((href.as_str(), None), |(path, id)| (path, Some(id)));
            pages.get(path).is_none_or(|ids| fragment.is_some_and(|id| !ids.contains(id)))
        })
        .collect();
    assert!(wrong.is_empty(), "{wrong:#?}");
}

#[test]
fn no_public_page_is_linked_on_the_marketplaces_origin() {
    // Both apps serve these.
    const SHARED: [&str; 1] = ["/"];
    let pages = public_pages();
    let links = ["marketplace(\"", "href=\""].into_iter().flat_map(literals);
    let wrong: Vec<_> = links
        .filter(|(_, href)| {
            let path = href.split(['#', '?']).next().unwrap();
            !SHARED.contains(&path) && pages.contains_key(path)
        })
        .collect();
    assert!(wrong.is_empty(), "{wrong:#?}");
}

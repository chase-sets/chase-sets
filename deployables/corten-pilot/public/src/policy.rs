//! The policy pages (Public Presence's `features/policies`): the terms, the privacy notice, the
//! founders offer's terms, the seller agreement, the payments, agent connector and authenticity
//! service terms. Each is a versioned document compiled into the app (`policies.json`, which
//! scripts/export.mjs writes from the policy registry), drawn as `PolicyArtifactPage` draws it:
//! the header with Print, the counsel-review banner while the document is not yet published, the
//! version, the contents and the sections.
//!
//! Only the promo data is shared; the document includes the visitor's appearance choice.
use std::sync::LazyLock;

use corten::prelude::*;
use serde::Deserialize;

use crate::{
    app::{Shared, url},
    text::{HomeMsg, Pilot, PolicyMsg},
    views::{self, HomeLayout},
};

/// A document as its page draws it.
#[derive(Debug, Deserialize)]
pub struct Policy {
    pub key: String,
    pub href: String,
    pub version: String,
    pub locale: String,
    pub title: String,
    /// The text before the first section.
    pub intro: Vec<Block>,
    /// When it takes effect, only once it is published: ready for publication and dated
    /// (the export's `policies()` decides). Otherwise the page says it is not in effect.
    pub effective_at: Option<String>,
    /// The text is approved, by Chase Sets or by counsel. Without `effective_at` it is there to read and not in effect.
    pub approved: bool,
    pub sections: Vec<Section>,
}

#[derive(Debug, Deserialize)]
pub struct Section {
    pub id: String,
    /// With its number, in a document whose text refers to its sections by number.
    pub title: String,
    pub counsel_required: bool,
    /// The operative text.
    pub body: Vec<Block>,
    /// What the canonical claims registry says about an unresolved claim the section touches.
    pub disclosures: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum Block {
    Paragraph {
        /// The clause's number, such as 2.1.
        number: Option<String>,
        content: Vec<Inline>,
    },
    List {
        items: Vec<Vec<Inline>>,
    },
    /// Each row's first cell names the row.
    Table {
        head: Vec<Vec<Inline>>,
        rows: Vec<Vec<Vec<Inline>>>,
    },
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum Inline {
    Text { text: String },
    Strong { text: String },
    Link { text: String, href: String },
}

static CORPUS: LazyLock<Vec<Policy>> =
    LazyLock::new(|| serde_json::from_str(include_str!("../policies.json")).expect("policies.json is the export's output"));

/// The pages, each with what its route says besides the document.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Doc {
    Terms,
    Privacy,
    Founders,
    SellerAgreement,
    PaymentsTerms,
    AgentTerms,
    AuthenticityTerms,
}

impl Policy {
    /// What the page's metadata says of it.
    pub fn status(&self) -> &'static str {
        match (&self.effective_at, self.approved) {
            (Some(_), _) => "published",
            (None, true) => "not-in-effect",
            (None, false) => "counsel-review-required",
        }
    }
}

impl Doc {
    pub const ALL: [Doc; 7] = [
        Doc::Terms,
        Doc::Privacy,
        Doc::Founders,
        Doc::SellerAgreement,
        Doc::PaymentsTerms,
        Doc::AgentTerms,
        Doc::AuthenticityTerms,
    ];

    fn key(self) -> &'static str {
        match self {
            Doc::Terms => "terms-of-service",
            Doc::Privacy => "privacy-policy",
            Doc::Founders => "founders-offer-terms",
            Doc::SellerAgreement => "seller-agreement",
            Doc::PaymentsTerms => "payments-terms",
            Doc::AgentTerms => "agent-connector-terms",
            Doc::AuthenticityTerms => "authenticity-service-terms",
        }
    }

    pub fn policy(self) -> &'static Policy {
        CORPUS.iter().find(|p| p.key == self.key()).expect("the export writes every registered document")
    }

    pub fn eyebrow(self, t: PolicyMsg) -> &'static str {
        match self {
            Doc::Terms => t.terms_eyebrow(),
            Doc::Privacy => t.eyebrow_privacy(),
            Doc::Founders => t.eyebrow_founders(),
            Doc::SellerAgreement => t.eyebrow_seller_agreement(),
            Doc::PaymentsTerms => t.eyebrow_payments_terms(),
            Doc::AgentTerms => t.eyebrow_agent_terms(),
            Doc::AuthenticityTerms => t.eyebrow_authenticity_terms(),
        }
    }

    fn meta(self, t: PolicyMsg) -> (&'static str, &'static str) {
        match self {
            Doc::Terms => (t.meta_terms_title(), t.meta_terms_description()),
            Doc::Privacy => (t.meta_privacy_title(), t.meta_privacy_description()),
            Doc::Founders => (t.meta_founders_title(), t.meta_founders_description()),
            Doc::SellerAgreement => (t.meta_seller_agreement_title(), t.meta_seller_agreement_description()),
            Doc::PaymentsTerms => (t.meta_payments_terms_title(), t.meta_payments_terms_description()),
            Doc::AgentTerms => (t.meta_agent_terms_title(), t.meta_agent_terms_description()),
            Doc::AuthenticityTerms => (t.meta_authenticity_terms_title(), t.meta_authenticity_terms_description()),
        }
    }

    /// The sitemap and the page's robots tag share this rule. Three texts can be found even while pending.
    fn indexable(self) -> bool {
        matches!(self, Doc::Terms | Doc::Privacy | Doc::Founders) || self.policy().effective_at.is_some()
    }

    /// The terms have their own words (`copyProfile="terms-of-service"`).
    pub fn is_terms(self) -> bool {
        self == Doc::Terms
    }
}

pub(crate) fn indexed() -> impl Iterator<Item = String> {
    Doc::ALL.into_iter().filter(|doc| doc.indexable()).map(|doc| doc.policy().href.clone())
}

/// Whether `path` is one of these pages: the shell's footer links them here.
pub fn serves(path: &str) -> bool {
    Doc::ALL.iter().any(|doc| doc.policy().href == path)
}

pub(crate) async fn terms(req: Req, State(config): State<Shared>) -> HtmlResult {
    page(req, config, Doc::Terms).await
}

pub(crate) async fn privacy(req: Req, State(config): State<Shared>) -> HtmlResult {
    page(req, config, Doc::Privacy).await
}

pub(crate) async fn founders(req: Req, State(config): State<Shared>) -> HtmlResult {
    page(req, config, Doc::Founders).await
}

pub(crate) async fn seller_agreement(req: Req, State(config): State<Shared>) -> HtmlResult {
    page(req, config, Doc::SellerAgreement).await
}

pub(crate) async fn payments_terms(req: Req, State(config): State<Shared>) -> HtmlResult {
    page(req, config, Doc::PaymentsTerms).await
}

pub(crate) async fn agent_terms(req: Req, State(config): State<Shared>) -> HtmlResult {
    page(req, config, Doc::AgentTerms).await
}

pub(crate) async fn authenticity_terms(req: Req, State(config): State<Shared>) -> HtmlResult {
    page(req, config, Doc::AuthenticityTerms).await
}

async fn page(req: Req, config: Shared, doc: Doc) -> HtmlResult {
    let promos = crate::home::promos(&config).await;
    render(&req, &config, doc, &promos.unwrap_or_default())
}

fn render(req: &Req, config: &Shared, doc: Doc, promos: &[crate::presence::Promo]) -> HtmlResult {
    let t: PolicyMsg = req.t();
    let home: HomeMsg = req.t();
    let p: Pilot = req.t();
    let policy = doc.policy();
    let (title, description) = doc.meta(t);
    let published = policy.effective_at.as_deref();
    let status = policy.status();
    let canonical = format!("{}{}", config.origin, policy.href);
    // The founders' terms are shared, so they carry the founders' social card
    // (`buildPublicSocialMeta`).
    let social = (doc == Doc::Founders).then(|| {
        (
            format!("{}{}", config.origin, url::Founders.href()),
            format!("{}{}", config.origin, req.asset(crate::app::Static::HOME_CHASE_SETS_OG_FOUNDERS_PNG)),
        )
    });
    let head = html! {
        <meta name="description" content={description}>
        if !doc.indexable() {
            <meta name="robots" content="noindex, nofollow">
        }
        <meta name="chase-sets:policy-key" content={&policy.key}>
        <meta name="chase-sets:policy-version" content={&policy.version}>
        <meta name="chase-sets:policy-publication-status" content={status}>
        if let Some(at) = published {
            <meta name="chase-sets:policy-effective-at" content={at}>
        }
        if let Some((page_url, image)) = &social {
            <meta property="og:site_name" content={home.brand()}>
            <meta property="og:title" content={title}>
            <meta property="og:description" content={description}>
            <meta property="og:type" content="website">
            <meta property="og:url" content={page_url}>
            <meta property="og:image" content={image}>
            <meta name="twitter:card" content="summary_large_image">
            <meta name="twitter:title" content={title}>
            <meta name="twitter:description" content={description}>
            <meta name="twitter:image" content={image}>
        }
        if !config.indexing {
            <meta name="robots" content="noindex,nofollow">
        }
        <link rel="canonical" href={&canonical}>
    };
    let web = crate::app::public_web();
    req.page(html! {
        <HomeLayout req={req} t={home} p={p} promos={promos} web={web} title={title} head={head}>
            <views::PolicyPage t={t} doc={doc} policy={policy} now={(config.now)()} />
        </HomeLayout>
    })
}

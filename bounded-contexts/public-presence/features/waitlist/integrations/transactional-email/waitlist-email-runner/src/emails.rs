//! The incumbent's message contents (`transactional-email-intents.ts`): each
//! email's subject, template, texts, tracked links and idempotency key. Every
//! text is the incumbent's; the crate's tests look each one up in its source.

pub const MARKETPLACE_ORIGIN: &str = "https://marketplace.chasesets.com";

/// One email's own parts; the shared ones are the enqueue's.
#[derive(Debug, PartialEq, Eq)]
pub struct Email {
    pub message_type: String,
    pub category: Option<&'static str>,
    pub subject: String,
    pub template_id: &'static str,
    pub template_data: Vec<(&'static str, String)>,
    pub idempotency_key: String,
}

/// `CommercialEmailFooter`: the public site every link leads to, the way to stop these emails, and our postal
/// address.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Footer {
    pub public_origin: String,
    pub link_key: String,
    pub postal_address: String,
}

impl Footer {
    /// The template data every email ends with.
    fn fields(&self) -> [(&'static str, String); 2] {
        [
            (
                "unsubscribeLink",
                unsubscribe_link(&self.public_origin, &self.link_key),
            ),
            ("postalAddress", self.postal_address.clone()),
        ]
    }
}

/// `waitlistUnsubscribeLink`.
pub fn unsubscribe_link(public_origin: &str, link_key: &str) -> String {
    format!("{public_origin}/unsubscribe?key={link_key}")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    Welcome,
    FeeLock,
    OpenOffers,
    WaveApproaching,
}

impl Step {
    pub fn name(self) -> &'static str {
        match self {
            Self::Welcome => "welcome",
            Self::FeeLock => "fee-lock",
            Self::OpenOffers => "open-offers",
            Self::WaveApproaching => "wave-approaching",
        }
    }
}

const ADMITTED_STEP: &str = "wave-admitted";

/// `WAITLIST_NURTURE_SEQUENCE`: each step and its age in days.
pub const NURTURE: [(Step, i64); 4] = [
    (Step::Welcome, 0),
    (Step::FeeLock, 3),
    (Step::OpenOffers, 7),
    (Step::WaveApproaching, 14),
];

/// `mapWaitlistNurtureEmail`. `signup` is the signup id's template text.
pub fn nurture(step: Step, signup: &str, footer: &Footer) -> Email {
    let name = step.name();
    let origin = footer.public_origin.as_str();
    let referral = ("referralLink", referral_link(origin, signup, name));
    let welcome = |content| {
        tracked_url(
            origin,
            &format!("/welcome?signup={}", encode_component(signup)),
            name,
            content,
        )
    };
    let (subject, template_id, mut template_data) = match step {
        Step::Welcome => (
            "Welcome to Chase Sets early access",
            "waitlist_nurture_welcome",
            vec![
                ("headline", "You are on the early access list.".to_owned()),
                (
                    "intro",
                    "You are on the waitlist. Access is by invitation, in numbered beta invite waves. Being on the list does not guarantee an invitation, and no launch or wave dates are promised.".to_owned(),
                ),
                (
                    "founders",
                    "The Founders offer is a draft under review and is not in effect. Joining the waitlist does not come with a discount or a badge. You can read the draft terms at the link below.".to_owned(),
                ),
                (
                    "foundersTermsLink",
                    tracked_url(origin, "/founders", name, "founders_terms"),
                ),
                ("discordInviteLink", welcome("discord_invite")),
                referral,
            ],
        ),
        Step::FeeLock => (
            "How a listing locks its fee terms",
            "waitlist_nurture_fee_lock",
            vec![
                (
                    "headline",
                    "The fee lock is a listing rule, not a temporary coupon.".to_owned(),
                ),
                (
                    "intro",
                    "When you confirm a listing, its units keep the fee terms you reviewed. A later schedule change does not replace those locked terms; newly added units lock the terms in effect when they are added.".to_owned(),
                ),
                (
                    "founders",
                    "The Founders offer is a draft under review and is not a current discount. The fee you see before you confirm a listing is the fee that locks.".to_owned(),
                ),
                (
                    "detailsLink",
                    tracked_url(origin, "/sales-fees", name, "sales_fees"),
                ),
                referral,
            ],
        ),
        Step::OpenOffers => (
            "Open offers turn an ISO post into an order",
            "waitlist_nurture_open_offers",
            vec![
                (
                    "headline",
                    "Post the card and price you want once. Any matching seller can accept."
                        .to_owned(),
                ),
                (
                    "intro",
                    "An accepted open offer becomes a marketplace order with checkout fee and shipping shown before payment. The 30-second demo is still in production, so the current preview explains the shipped workflow without pretending the clip is live.".to_owned(),
                ),
                (
                    "detailsLink",
                    tracked_url(origin, "/#open-offers", name, "open_offers_preview"),
                ),
                referral,
            ],
        ),
        Step::WaveApproaching => (
            "Get ready for Chase Sets invite waves",
            "waitlist_nurture_wave_approaching",
            vec![
                (
                    "headline",
                    "Get ready for numbered beta invite waves.".to_owned(),
                ),
                (
                    "intro",
                    "Access is by invitation, in numbered beta invite waves from the waitlist. Being on the list does not guarantee an invitation, and no launch or wave dates are promised. Market context is part of the product direction, but per-grade price guides are not a shipped promise. For now, prepare the listing facts the marketplace can use on day one.".to_owned(),
                ),
                (
                    "checklist",
                    "Choose the games you sell; note a realistic inventory-size range; keep a TCGplayer or eBay store link handy; prepare clear front-and-back photos and grading certification details where applicable.".to_owned(),
                ),
                ("detailsLink", welcome("welcome")),
                referral,
            ],
        ),
    };
    template_data.extend(footer.fields());
    Email {
        message_type: format!("public-presence.waitlist-nurture.{name}"),
        category: Some(crate::CRITICALITY),
        subject: subject.to_owned(),
        template_id,
        template_data,
        idempotency_key: format!("public-presence:waitlist-nurture:{signup}:{name}"),
    }
}

/// `mapWaitlistAdmissionToTransactionalEmail`, which sets no category.
pub fn invitation(wave: &str, signup: &str, footer: &Footer) -> Email {
    let [unsubscribe, address] = footer.fields();
    Email {
        message_type: "public-presence.waitlist-signup.admitted".to_owned(),
        category: None,
        subject: format!("Your Chase Sets beta wave {wave} invite"),
        template_id: "waitlist_beta_invitation",
        template_data: vec![
            ("headline", format!("You are invited to beta wave {wave}.")),
            (
                "intro",
                "Create your Chase Sets account with this email to enter the beta.".to_owned(),
            ),
            ("detailsLink", format!("{MARKETPLACE_ORIGIN}/register")),
            unsubscribe,
            address,
        ],
        idempotency_key: format!("public-presence:beta-invitation:{signup}"),
    }
}

/// `mapFoundersWindowOpenedToAdmissionEmail`. `started_at` is the fact's text
/// and `starts` and `ends` the rendered dates.
pub fn founders(
    signup: &str,
    started_at: &str,
    starts: &str,
    ends: &str,
    missing: &[&str],
    footer: &Footer,
) -> Email {
    let [unsubscribe, address] = footer.fields();
    let ask = if missing.is_empty() {
        "Your wave-placement profile is complete. Start with the first-listing walkthrough when you are ready.".to_owned()
    } else {
        format!(
            "One quick ask before you start: add {} so we can finish your wave-placement profile.",
            natural_list(missing)
        )
    };
    let details = if missing.is_empty() {
        marketplace_url(
            "/account/sell-list",
            ADMITTED_STEP,
            "first_listing_walkthrough",
        )
    } else {
        tracked_url(
            &footer.public_origin,
            &format!("/welcome?signup={}", encode_component(signup)),
            ADMITTED_STEP,
            "complete_wave_profile",
        )
    };
    Email {
        message_type: "public-presence.waitlist-nurture.wave-admitted".to_owned(),
        category: Some(crate::CRITICALITY),
        subject: "Your Chase Sets beta access is open".to_owned(),
        template_id: "waitlist_nurture_wave_admitted",
        template_data: vec![
            (
                "headline",
                "You are in. Your 60-day founders window starts now.".to_owned(),
            ),
            (
                "intro",
                format!(
                    "Your window starts {starts} and ends {ends}. Listings confirmed before it ends lock a 0% marketplace sales fee."
                ),
            ),
            ("missingAsk", ask),
            ("detailsLink", details),
            (
                "preferencesLink",
                marketplace_url(
                    "/?notifications=settings",
                    ADMITTED_STEP,
                    "email_preferences",
                ),
            ),
            (
                "referralLink",
                referral_link(&footer.public_origin, signup, ADMITTED_STEP),
            ),
            unsubscribe,
            address,
        ],
        idempotency_key: format!(
            "public-presence:waitlist-nurture:{signup}:{ADMITTED_STEP}:{started_at}"
        ),
    }
}

fn referral_link(public_origin: &str, signup: &str, step: &str) -> String {
    format!(
        "{public_origin}/?ref={}&utm_source=referral&utm_medium=waitlist_email&utm_campaign=waitlist_nurture&utm_content={step}",
        encode_component(signup)
    )
}

fn marketplace_url(path: &str, step: &str, content: &str) -> String {
    tracked_url(MARKETPLACE_ORIGIN, path, step, content)
}

/// `trackedUrl`. A path here has at most one `#`: the encoded signup id has none.
fn tracked_url(origin: &str, path: &str, step: &str, content: &str) -> String {
    let (path, hash) = match path.split_once('#') {
        Some((path, hash)) => (path, format!("#{hash}")),
        None => (path, String::new()),
    };
    let separator = if path.contains('?') { '&' } else { '?' };
    format!(
        "{origin}{path}{separator}utm_source=waitlist_email&utm_medium=email&utm_campaign=waitlist_nurture&utm_content={content}_{step}{hash}"
    )
}

/// `formatNaturalList` of a list that is not empty.
fn natural_list(values: &[&str]) -> String {
    match values {
        [first, second] => format!("{first} and {second}"),
        [head @ .., last] if !head.is_empty() => format!("{}, and {last}", head.join(", ")),
        _ => values.concat(),
    }
}

/// `encodeURIComponent` of a well-formed string, which a stored one always is.
pub fn encode_component(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

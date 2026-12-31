//! What is on record of a payout's requests to Stripe, and what a person is asked about a payout.
use crate::{Payout, Refused, Trail, USD};
use serde_json::{Value, json};

/// The incumbent's name for Stripe on its records.
pub const PROVIDER: &str = "stripe";

// What a person is asked to look at, once for each reason (`recordOperation`).
pub const PAID_AFTER_FAILURE: Refused = Refused {
    code: "paid-after-failure",
    why: "Provider reports paid for a locally failed payout; operator review is required.",
};
pub const ANOTHER_PAID: Refused = Refused {
    code: "another-payout",
    why: "Provider reports another payout paid for this payout; operator review is required.",
};
pub const REFUSED_AFTER_SENDING: Refused = Refused {
    code: "refusal-contradicted",
    why: "The provider refused a payout that was already sent or has a provider payout on record.",
};
pub const ON_RECORD: Refused = Refused {
    code: "transfer-on-record",
    why: "A payout that must not be sent has a transfer on record.",
};
pub const STILL_OUT: Refused = Refused {
    code: "transfer-still-out",
    why: "A closed payout still has a transfer that was not returned.",
};
pub const NOT_RETURNED: Refused = Refused {
    code: "transfer-not-returned",
    why: "The provider did not return a failed payout's transfer.",
};
pub const UNMATCHED: Refused = Refused {
    code: "debit-unmatched",
    why: "A failed payout still holds wallet money that could not be matched to its debit.",
};
pub const NOT_SENT: Refused = Refused {
    code: "not-sent",
    why: "A payout has not been sent after repeated attempts.",
};
/// This and the next are followed by what Stripe's records leave open.
pub const TRANSFER_UNCLEAR: Refused = Refused {
    code: "transfer-unclear",
    why: "An earlier transfer attempt could not be confirmed.",
};
pub const PAYOUT_UNCLEAR: Refused = Refused {
    code: "payout-unclear",
    why: "An earlier payout attempt could not be confirmed.",
};
// What does not fit what is on record here.
pub const MISMATCH: Refused = Refused {
    code: "payout-mismatch",
    why: "Stripe's payout does not match this one.",
};
pub const OTHER_REQUEST: Refused = Refused {
    code: "request-differs",
    why: "This payout is not what was asked of Stripe before.",
};
pub const UNCREDITED: Refused = Refused {
    code: "credit-refused",
    why: "A failed payout's money could not be credited to the seller's wallet.",
};

pub const TWO_ACCOUNTS: Refused = Refused {
    code: "accounts-differ",
    why: "A payout's transfer and provider payout name different provider accounts.",
};
pub const NOWHERE_TO_SEND: Refused = Refused {
    code: "account-missing",
    why: "A payout has no provider account to be sent to.",
};
pub const NOWHERE_TO_CHECK: Refused = Refused {
    code: "account-missing",
    why: "A payout has no provider account to be checked on.",
};
pub const NOWHERE_TO_LOOK: Refused = Refused {
    code: "account-missing",
    why: "A failed payout has a transfer attempt on record and no provider account to check it against. Look for a transfer in the payout's transfer group at the provider.",
};
pub const TRANSFER_UNKNOWN: Refused = Refused {
    code: "transfer-unknown",
    why: "The provider could not be asked whether a failed payout's transfer was made. Look for a transfer in the payout's transfer group at the provider.",
};
/// What Stripe answers instead of telling how a payout stands (`providerSilentAboutPayout`):
/// that it has none, or nothing. Each on the account the payout was sent from, and where
/// that is not on record.
pub const SILENT: [[Refused; 2]; 2] = [
    [
        Refused {
            code: "payout-not-found",
            why: "The provider has no payout by this reference on the account it was sent from.",
        },
        Refused {
            code: "payout-not-found",
            why: "The provider has no payout by this reference on the seller's provider account, and the account it was sent from is not on record.",
        },
    ],
    [
        Refused {
            code: "payout-not-told",
            why: "The provider refused to report on this payout on the account it was sent from.",
        },
        Refused {
            code: "payout-not-told",
            why: "The provider refused to report on this payout on the seller's provider account, and the account it was sent from is not on record.",
        },
    ],
];

/// What a payout's completion answers (`REVIEWS_ANSWERED_BY_COMPLETION`).
pub const BY_COMPLETION: [Refused; 8] = [
    NOT_SENT,
    REFUSED_AFTER_SENDING,
    SILENT[0][0],
    SILENT[0][1],
    SILENT[1][0],
    SILENT[1][1],
    NOWHERE_TO_SEND,
    NOWHERE_TO_CHECK,
];
/// What a failure answers as well, once the platform has the money
/// (`REVIEWS_ANSWERED_BY_FAILURE`). It answers every `TRANSFER_UNCLEAR` too.
pub const BY_FAILURE: [Refused; 4] = [ON_RECORD, NOT_RETURNED, NOWHERE_TO_LOOK, TRANSFER_UNKNOWN];

/// Why a transfer is not brought back, in the incumbent's words.
pub const OTHER_TRANSFER: Refused = Refused {
    code: "transfer-mismatch",
    why: "Stripe's transfer is for a different amount than the payout.",
};

/// The seller's accounts at Stripe that what was asked for a payout named
/// (`recordedProviderAccount`). A payout stays with them, whatever the seller sets up later.
pub struct Named {
    pub transfer: Option<String>,
    pub payout: Option<String>,
}

impl Named {
    pub fn by(made: &[Operation]) -> Self {
        let named = |kind: &str| {
            let operation = made.iter().find(|operation| operation.kind == kind)?;
            let account = operation.request["providerReference"].as_str()?;
            (!account.trim().is_empty()).then(|| account.to_owned())
        };
        Self {
            transfer: named(TRANSFER),
            payout: named(PAYOUT),
        }
    }

    pub fn differ(&self) -> bool {
        self.transfer.is_some() && self.payout.is_some() && self.transfer != self.payout
    }

    /// Where a payout that has one at Stripe was sent from.
    pub fn sent_from(&self) -> Option<&str> {
        self.payout.as_deref().or(self.transfer.as_deref())
    }

    /// Whether it was sent from another account than `connected`.
    pub fn elsewhere(&self, connected: &str) -> bool {
        self.payout.as_deref().is_some_and(|sent| sent != connected)
    }

    /// Where the next of these for it is made.
    pub fn next(&self, transfer: bool) -> Option<&str> {
        let own = self.transfer.as_deref();
        if transfer {
            return own;
        }
        own.or(self.payout.as_deref())
    }
}

/// What a payout's own records contradict each other in, if they do.
pub fn contradiction(payout: &Payout, made: &[Operation]) -> Option<Refused> {
    if Named::by(made).differ() {
        return Some(TWO_ACCOUNTS);
    }
    other_request(payout, made, false).then_some(OTHER_REQUEST)
}

/// Whether Stripe was asked for something else before than for this payout
/// (`recordedRequestDiffers`): in its transfer or payout, or in what `returns` the transfer.
fn other_request(payout: &Payout, made: &[Operation], returns: bool) -> bool {
    let own = [
        ("payoutId", &*payout.id),
        ("accountId", &*payout.account),
        ("amount", &*payout.net),
        ("currencyCode", USD),
    ];
    let mut kin = made.iter().filter(|before| match &*before.kind {
        TRANSFER | PAYOUT => !returns,
        RETURN => returns,
        _ => false,
    });
    kin.any(|before| {
        own.iter().any(|(field, own)| {
            before.request[*field]
                .as_str()
                .is_some_and(|was| was != *own)
        })
    })
}

pub const TRANSFER: &str = "platform-transfer-create";
pub const PAYOUT: &str = "connected-account-payout-create";
pub const RETURN: &str = "platform-transfer-reversal";

/// What Stripe is asked to do. A payout and a return name the transfer they follow.
pub enum Kind {
    Transfer,
    Payout(String),
    Return(String),
}

impl Kind {
    /// The `operation_kind` it is recorded under, and how its keys end.
    pub fn names(&self) -> (&'static str, &'static str) {
        match self {
            Self::Transfer => (TRANSFER, "transfer"),
            Self::Payout(_) => (PAYOUT, "payout"),
            Self::Return(_) => (RETURN, "transfer-reversal"),
        }
    }
}

/// One thing asked of Stripe for a payout, under the names it is recorded by.
pub struct Order {
    pub kind: Kind,
    pub operation: String,
    pub key: String,
    pub payout: Payout,
    /// The seller's connected account it is made on. A return needs none.
    pub connected: String,
}

impl Order {
    /// Under the names used before, if it was asked before. It has to be the same as then.
    pub fn new(
        kind: Kind,
        payout: &Payout,
        connected: &str,
        made: &[Operation],
    ) -> Result<Self, Refused> {
        let (name, part) = kind.names();
        if other_request(payout, made, name == RETURN) {
            return Err(OTHER_REQUEST);
        }
        let before = made.iter().find(|operation| operation.kind == name);
        let own = format!("payout:{}:{part}", payout.id);
        Ok(Self {
            key: before.map_or_else(|| format!("settlement:{own}"), |before| before.key.clone()),
            operation: before.map_or(own, |before| before.name.clone()),
            kind,
            payout: payout.clone(),
            connected: connected.to_owned(),
        })
    }

    /// The request as the incumbent records it.
    pub fn request(&self) -> Value {
        let mut request = json!({
            "payoutId": self.payout.id,
            "accountId": self.payout.account,
            "amount": self.payout.net,
        });
        if let Kind::Return(transfer) = &self.kind {
            request["providerTransferReference"] = transfer.clone().into();
            request["idempotencyKey"] = self.key.clone().into();
        } else {
            request["providerReference"] = self.connected.clone().into();
            request["currencyCode"] = USD.into();
        }
        request
    }
}

/// Something asked of Stripe for a payout, as it is on record.
pub struct Operation {
    pub name: String,
    pub kind: String,
    pub key: String,
    pub request: Value,
    pub status: String,
    pub object: Option<String>,
    /// Whether Stripe may still get it.
    pub recent: bool,
}

/// `loadPayoutTransfer`: what the payout, or the first operation of each kind, says.
pub fn trail(payout: &Payout, made: &[Operation]) -> Trail {
    let of = |kind: &str| made.iter().find(|operation| operation.kind == kind);
    let known = |own: &Option<String>, kind| own.clone().or_else(|| of(kind)?.object.clone());
    let sent = known(&payout.payout, PAYOUT);
    Trail {
        transfer: known(&payout.transfer, TRANSFER),
        transfer_tried: of(TRANSFER).is_some(),
        transfer_returned: of(RETURN).is_some_and(|operation| operation.status == "succeeded"),
        payout_tried: sent.is_some() || of(PAYOUT).is_some(),
        payout: sent,
    }
}

//! Less of what is in stock, whatever became of it: `reduceItem` of `hold-collisions/api/runtime.ts`.
//! What orders have is kept for them, unless the seller sold it to somebody else.

use crate::{
    collisions::{self, Mode, Plan},
    mutations::{Adding, Stop, Work, event},
    stock::{self, Stock},
};
use chase_sets_api_mounts::{Answer, Failed};
use chase_sets_event_store::{NewEvent, Stored, create_id, now, read_stream};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

/// The reason of what was sold somewhere else.
pub const OFFLINE: &str = "sold-offline";
/// `inventoryHonorOfflineRoles`
pub const DECIDERS: [&str; 3] = ["manager", "owner", "platform-admin"];

const CLAIMED: &str = "inventory.item.stock-authority-claimed";
const HOLD_RELEASED: &str = "inventory.hold.released";
const RELEASED: &str = "inventory.reservation.released";
/// Why a hold is let go that a sale wins over.
pub const COLLISION: &str = "hold-collision";

/// What a restock decision calls the change it makes.
pub const RESTOCKED: &str = "return-restocked";
/// `inventory_items.total_quantity` holds no more.
pub const MOST: i64 = i32::MAX as i64;

pub const NO_REASON: &str = "Choose why the quantity changed.";
pub const NOT_FOR_A_RETURN: &str =
    "Copies from a return go back into stock from the return. Choose another reason.";
pub const NOT_VALID: &str = "Inventory mutation quantity is invalid.";
pub const NOT_THEIRS: &str = "Only an owner or manager can keep a sale that cancels orders.";
pub const UNCONFIRMED: &str = "Confirm that the affected orders will be cancelled and refunded, and that this can lower your reputation.";
pub const TOO_FEW: &str = "Inventory quantity cannot fall below zero.";
pub const NOT_CONFIRMED: &str = "Only confirmed inventory reservations can be released.";

/// Whether orders may give way to a sale: somebody who may decide it says that they know what it does.
pub fn let_win(role: Option<&str>, body: &Value) -> Result<(), Answer> {
    if !role.is_some_and(|role| DECIDERS.contains(&role)) {
        let code = "authorization_forbidden";
        return Err(Answer::error(StatusCode::FORBIDDEN, code, NOT_THEIRS));
    }
    if body.get("confirmSellerCannotFulfill") != Some(&Value::Bool(true)) {
        let code = "honor_offline_confirmation_required";
        return Err(Answer::error(StatusCode::BAD_REQUEST, code, UNCONFIRMED));
    }
    Ok(())
}

/// `ensureStockChangeReason`, for a change that no return asks for.
pub fn needs_reason(reason: &str) -> Result<(), Stop> {
    match js::trim(reason) {
        "" => Err(Stop::refused(NO_REASON)),
        RESTOCKED => Err(Stop::refused(NOT_FOR_A_RETURN)),
        _ => Ok(()),
    }
}

/// What is to go, and for whom.
#[derive(Debug, PartialEq)]
pub struct Reduction<'a> {
    pub account: &'a str,
    /// As the address has it.
    pub item: &'a str,
    pub reason: &'a str,
    pub quantity: i64,
    pub mode: Mode,
    pub role: Option<&'a str>,
}

impl<'a> Reduction<'a> {
    /// Asked before anything is read: what orders have may leave nothing to take, and then the
    /// collision alone is recorded.
    pub fn new(
        [account, item]: [&'a str; 2],
        reason: &'a str,
        quantity: i64,
        mode: Mode,
        role: Option<&'a str>,
    ) -> Result<Self, Stop> {
        if quantity > MOST {
            return Err(Stop::refused(NOT_VALID));
        }
        needs_reason(reason)?;
        Ok(Self {
            account,
            item,
            reason,
            quantity,
            mode,
            role,
        })
    }
}

pub struct Reduced {
    pub result: Value,
    /// The holds that were let go, each with the version it has now.
    pub released: Vec<(String, i64)>,
}

/// `gone` are the events of the item, of which this many go.
pub async fn reduce(
    work: &mut Work<'_>,
    of: &Reduction<'_>,
    gone: impl FnOnce(&Stock, i64) -> Vec<NewEvent>,
) -> Result<Reduced, Stop> {
    let &Reduction {
        account,
        item: id,
        quantity,
        ..
    } = of;
    let stock = stock::item(work, account, id).await?;
    let (version, total) = (stock.item.version, stock.item.total);
    if quantity > total {
        return Err(Stop::refused(TOO_FEW));
    }
    let holds = stock::holds(work, account, id, total).await?;
    let plan = Plan::new(total, quantity, of.mode, of.role, &holds.active)?;
    let applied = plan.as_ref().map_or(quantity, |plan| plan.applied);
    // One that takes nothing away still keeps a hold from being placed on what it found.
    let of_item = if applied == 0 {
        let claim = json!({
            "itemId": id,
            "authorityRef": format!("collision:{id}"),
            "operation": "stock-reduction",
            "quantity": quantity,
        });
        vec![event(CLAIMED, claim)]
    } else {
        gone(&stock, applied)
    };
    let now_at = version + of_item.len() as i64;
    let mut adding = vec![Adding {
        stream: stock::stream(id),
        version,
        events: of_item,
    }];
    let released = plan.as_ref().map(Plan::released).unwrap_or_default();
    for (hold, [_, request]) in released {
        let stream = format!("inventory.reservation-{request}");
        let history = read_stream(work.session(), &stream, usize::MAX).await?;
        let time = now();
        let of_order = reservation_released(&history, &time)?;
        let of_hold = json!({ "holdId": hold.id, "releasedAt": time, "releaseReason": COLLISION });
        adding.push(Adding {
            stream: format!("inventory.hold-{}", hold.id),
            version: holds.version(&hold.id),
            events: vec![event(HOLD_RELEASED, of_hold)],
        });
        adding.push(Adding {
            stream,
            version: history.len() as i64,
            events: vec![event(RELEASED, of_order)],
        });
    }
    if let Some(plan) = &plan {
        let location = stock.item.location.as_deref();
        let location = location.ok_or_else(|| Failed("an item that is nowhere".into()))?;
        let collision = create_id("ihc");
        let whose = json!({
            "collisionId": collision,
            "accountId": js::trim(account),
            "itemId": js::trim(id),
            "storageLocationId": js::trim(location),
            "reason": of.reason,
        });
        let recorded = plan.recorded(whose, total, &now());
        adding.push(Adding {
            stream: format!("inventory.hold-collision-{collision}"),
            version: 0,
            events: vec![event(collisions::RECORDED, recorded)],
        });
    }
    stock::close(work, account, id).await?;
    work.append_all(&adding).await?;
    let released = released.iter().map(|(hold, _)| {
        let version = holds.version(&hold.id) + 1;
        (hold.id.clone(), version)
    });
    let result = json!({
        "itemId": id,
        "version": now_at,
        "requestedQuantity": quantity,
        "appliedQuantity": applied,
        "refusedQuantity": plan.as_ref().map_or(0, |plan| plan.refused),
        "collision": plan.as_ref().map(Plan::told),
    });
    Ok(Reduced {
        result,
        released: released.collect(),
    })
}

/// `ReleaseInventoryReservation`, of a reservation that stands.
fn reservation_released(history: &[Stored], now: &str) -> Result<Value, Stop> {
    let mut confirmed = None;
    for event in history {
        match event.kind.as_str() {
            "inventory.reservation.confirmed" => confirmed = Some(&event.payload),
            "inventory.reservation.rejected" | RELEASED => confirmed = None,
            _ => return Err(Failed("a stored event is not one of a reservation".into()).into()),
        }
    }
    let of = confirmed.ok_or(Stop::refused(NOT_CONFIRMED))?;
    Ok(json!({
        "reservationRequestId": of["reservationRequestId"],
        "orderId": of["orderId"],
        "holdId": of["holdId"],
        "sellerAccountId": of["sellerAccountId"],
        "releasedAt": now,
        "releaseReason": COLLISION,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn orders_give_way_only_when_somebody_who_may_says_so() {
        let sure = json!({ "confirmSellerCannotFulfill": true });
        for role in DECIDERS {
            assert_eq!(let_win(Some(role), &sure), Ok(()));
            for body in [json!({}), json!({ "confirmSellerCannotFulfill": "true" })] {
                let refused = let_win(Some(role), &body).unwrap_err();
                assert_eq!(refused.body["error"]["message"], UNCONFIRMED);
            }
        }
        for role in [None, Some("member"), Some("Owner")] {
            let refused = let_win(role, &sure).unwrap_err();
            assert_eq!(refused.status, StatusCode::FORBIDDEN);
        }
    }

    #[test]
    fn a_change_of_stock_has_a_reason_and_a_size_that_can_be_kept() {
        for (reason, refusal) in [
            ("", NO_REASON),
            (" \u{feff}", NO_REASON),
            (RESTOCKED, NOT_FOR_A_RETURN),
            (" return-restocked ", NOT_FOR_A_RETURN),
        ] {
            assert_eq!(needs_reason(reason), Err(Stop::refused(refusal)));
        }
        assert_eq!(needs_reason("Return-restocked"), Ok(()));
        let of = |quantity, reason| {
            Reduction::new(
                ["acc_1", "inv_1"],
                reason,
                quantity,
                Mode::ProtectOrders,
                None,
            )
        };
        assert_eq!(of(MOST, "Lost").unwrap().quantity, MOST);
        assert_eq!(of(MOST + 1, ""), Err(Stop::refused(NOT_VALID)));
        assert_eq!(of(1, ""), Err(Stop::refused(NO_REASON)));
    }

    #[test]
    fn a_reservation_is_released_while_it_stands() {
        let event = |kind: &str| Stored {
            id: "evt_1".into(),
            version: 1,
            position: 1,
            kind: kind.into(),
            payload: json!({
                "reservationRequestId": "irr_1", "orderId": "ord_1", "holdId": "hld_1", "sellerAccountId": "acc_1",
                "quantity": 1,
            }),
            metadata: Value::Null,
            performed_by_user_id: "usr_1".into(),
            for_account_id: "acc_1".into(),
        };
        let confirmed = || event("inventory.reservation.confirmed");
        assert_eq!(
            reservation_released(&[confirmed()], "now"),
            Ok(json!({
                "reservationRequestId": "irr_1", "orderId": "ord_1", "holdId": "hld_1", "sellerAccountId": "acc_1",
                "releasedAt": "now", "releaseReason": "hold-collision",
            }))
        );
        for history in [
            vec![],
            vec![confirmed(), event(RELEASED)],
            vec![event("inventory.reservation.rejected")],
        ] {
            let refusal = Err(Stop::refused(NOT_CONFIRMED));
            assert_eq!(reservation_released(&history, "now"), refusal);
        }
        let odd = reservation_released(&[event("other")], "now");
        assert!(matches!(odd, Err(Stop::Failed(_))));
    }
}

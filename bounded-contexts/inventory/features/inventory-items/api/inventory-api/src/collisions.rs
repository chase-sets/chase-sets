//! What gives way when a seller takes away more than is free: `planInventoryHoldCollision` and the
//! event it ends in, of `hold-collisions/domain/domain.ts`.

use crate::{mutations::Stop, stock::Held};
use serde_json::{Value, json};

pub const RECORDED: &str = "inventory.hold-collision-recorded";
pub const NOT_ORDERS: &str = "Honor offline cannot displace manual or checkout inventory holds.";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Mode {
    /// What is kept for orders stays, and less is taken away.
    ProtectOrders,
    /// The newest orders give way.
    HonorOffline,
}

impl Mode {
    pub fn name(self) -> &'static str {
        match self {
            Self::ProtectOrders => "protect-orders",
            Self::HonorOffline => "honor-offline",
        }
    }
}

/// What is taken away of what was asked for, and the orders it touches.
#[derive(Debug, PartialEq)]
pub struct Plan<'a> {
    mode: Mode,
    /// As what somebody chose that orders give way.
    role: Option<&'a str>,
    requested: i64,
    pub applied: i64,
    pub refused: i64,
    held: i64,
    available: i64,
    released: i64,
    /// The holds that stay or give way, each with its order and the request that placed it.
    pub orders: Vec<(&'a Held, &'a [String; 2])>,
}

impl<'a> Plan<'a> {
    /// None where what is asked for is free. `holds` are the active ones, the earliest first, and keep
    /// no more than the `total`.
    pub fn new(
        total: i64,
        requested: i64,
        mode: Mode,
        role: Option<&'a str>,
        holds: &'a [Held],
    ) -> Result<Option<Self>, Stop> {
        let held = holds.iter().map(|hold| hold.quantity).sum();
        let available = total - held;
        if requested <= available {
            return Ok(None);
        }
        let mut orders: Vec<_> = holds
            .iter()
            .filter_map(|hold| Some((hold, hold.order.as_ref()?)))
            .collect();
        let short = requested - available;
        if mode == Mode::ProtectOrders {
            return Ok(Some(Self {
                mode,
                role: None,
                requested,
                applied: available,
                refused: short,
                held,
                available,
                released: 0,
                orders,
            }));
        }
        // Whoever came first keeps what is theirs.
        orders.reverse();
        let mut released = 0;
        orders.retain(|(hold, _)| {
            let gives_way = released < short;
            released += if gives_way { hold.quantity } else { 0 };
            gives_way
        });
        if released < short {
            return Err(Stop::refused(NOT_ORDERS));
        }
        Ok(Some(Self {
            mode,
            role,
            requested,
            applied: requested,
            refused: 0,
            held,
            available,
            released,
            orders,
        }))
    }

    /// The orders that give way.
    pub fn released(&self) -> &[(&'a Held, &'a [String; 2])] {
        match self.mode {
            Mode::ProtectOrders => &[],
            Mode::HonorOffline => &self.orders,
        }
    }

    pub fn told(&self) -> Value {
        json!({
            "mode": self.mode.name(),
            "authorizedByRole": self.role,
            "requestedQuantity": self.requested,
            "appliedQuantity": self.applied,
            "refusedQuantity": self.refused,
            "heldQuantity": self.held,
            "availableQuantity": self.available,
            "releasedHoldQuantity": self.released,
            "affectedOrders": self.affected(),
        })
    }

    fn affected(&self) -> Vec<Value> {
        let disposition = match self.mode {
            Mode::ProtectOrders => "protected",
            Mode::HonorOffline => "released",
        };
        let told = |(hold, [order, request]): &(&Held, &[String; 2])| {
            json!({
                "holdId": hold.id,
                "orderId": order,
                "reservationRequestId": request,
                "quantity": hold.quantity,
                "disposition": disposition,
            })
        };
        self.orders.iter().map(told).collect()
    }

    /// The event that keeps it. `of` names what it happened to, by the names of the event.
    pub fn recorded(&self, of: Value, total: i64, now: &str) -> Value {
        let mut payload = of;
        let more = json!({
            "totalQuantityBefore": total,
            "totalQuantityAfter": total - self.applied,
            "recordedAt": now,
        });
        for part in [self.told(), more] {
            if let (Some(payload), Value::Object(part)) = (payload.as_object_mut(), part) {
                payload.extend(part);
            }
        }
        payload
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hold(id: &str, quantity: i64, order: Option<&str>) -> Held {
        Held {
            id: id.into(),
            quantity,
            active: true,
            order: order.map(|order| [order.to_owned(), format!("request-{order}")]),
            since: 0,
        }
    }

    fn holds() -> [Held; 4] {
        [
            hold("a", 2, Some("ord_1")),
            hold("b", 1, None),
            hold("c", 2, Some("ord_2")),
            hold("d", 1, Some("ord_3")),
        ]
    }

    #[test]
    fn what_is_free_needs_no_plan() {
        for mode in [Mode::ProtectOrders, Mode::HonorOffline] {
            assert_eq!(Plan::new(10, 4, mode, None, &holds()), Ok(None));
            assert_eq!(Plan::new(4, 4, mode, None, &[]), Ok(None));
        }
    }

    #[test]
    fn orders_stay_and_less_is_taken_away() {
        let holds = holds();
        let mode = Mode::ProtectOrders;
        let plan = Plan::new(8, 5, mode, Some("owner"), &holds)
            .unwrap()
            .unwrap();
        assert!(plan.released().is_empty());
        let mut told = plan.told();
        let orders = told["affectedOrders"].take();
        assert_eq!(
            told.to_string(),
            r#"{"mode":"protect-orders","authorizedByRole":null,"requestedQuantity":5,"appliedQuantity":2,"refusedQuantity":3,"heldQuantity":6,"availableQuantity":2,"releasedHoldQuantity":0,"affectedOrders":null}"#
        );
        let told = orders.as_array().unwrap().iter();
        let told: Vec<_> = told
            .map(|order| (&order["orderId"], &order["disposition"]))
            .collect();
        let stays = json!("protected");
        assert_eq!(
            told,
            [
                (&json!("ord_1"), &stays),
                (&json!("ord_2"), &stays),
                (&json!("ord_3"), &stays)
            ]
        );
    }

    #[test]
    fn the_newest_orders_give_way_and_nothing_else_does() {
        let holds = holds();
        let given = |requested: i64| {
            let plan = Plan::new(8, requested, Mode::HonorOffline, Some("owner"), &holds)?.unwrap();
            let ids = plan.released().iter().map(|(hold, _)| hold.id.as_str());
            Ok((
                ids.collect::<Vec<_>>(),
                plan.applied,
                plan.refused,
                plan.released,
            ))
        };
        assert_eq!(given(3), Ok((vec!["d"], 3, 0, 1)));
        // The whole of a hold, also where less would do.
        assert_eq!(given(4), Ok((vec!["d", "c"], 4, 0, 3)));
        assert_eq!(given(7), Ok((vec!["d", "c", "a"], 7, 0, 5)));
        assert_eq!(given(8), Err(Stop::refused(NOT_ORDERS)));
    }

    #[test]
    fn an_event_says_what_there_was_before_and_after() {
        let holds = holds();
        let plan = Plan::new(8, 3, Mode::HonorOffline, Some("manager"), &holds);
        let told = plan
            .unwrap()
            .unwrap()
            .recorded(json!({ "itemId": "inv_1" }), 8, "now");
        assert_eq!(told["itemId"], "inv_1");
        assert_eq!(told["authorizedByRole"], "manager");
        assert_eq!(
            (&told["totalQuantityBefore"], &told["totalQuantityAfter"]),
            (&json!(8), &json!(5))
        );
        assert_eq!(told["recordedAt"], "now");
    }
}

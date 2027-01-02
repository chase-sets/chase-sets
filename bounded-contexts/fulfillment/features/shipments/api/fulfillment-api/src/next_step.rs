//! The step that a key stands for whose sender asked for "the next step" of a shipment: `next-step-choice.ts`. It is
//! chosen once and stored before anything is done, so the same key never means a later step.

use crate::{
    actions,
    changes::Stop,
    labels::KEY_USED,
    recovery::{POISONED, are_of, digest, has_gap, hex, payload, said, stored},
};
use chase_sets_event_store::{Append, Context, Expected, NewEvent, Pool, StoreError, append_all};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

pub(crate) const CHOSEN: &str = "fulfillment.shipment-next-step-chosen.v1";

/// A key of a seller, for one of their shipments.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Key<'a> {
    pub tenant: &'a str,
    pub seller: &'a str,
    pub shipment: &'a str,
    pub key: &'a str,
}

impl Key<'_> {
    fn stream(&self) -> String {
        let (tenant, seller) = (self.tenant, self.seller);
        let digest = digest(tenant, seller, self.key);
        format!("fulfillment.next-shipment-step-{tenant}-{seller}-{digest}")
    }

    pub fn hash(&self, request: &Value) -> String {
        hex(js::identity(&json!({
            "schemaVersion": 1,
            "commandKind": "next-step",
            "tenantId": self.tenant,
            "sellerAccountId": self.seller,
            "shipmentId": self.shipment,
            "request": request,
        })))
    }

    /// The step that is stored under the key, whether it was made or not, with the hash of its request.
    async fn read(&self, db: &Pool) -> Result<Option<(&'static str, Value)>, Stop> {
        let events = stored(db, &self.stream()).await?;
        if has_gap(&events) {
            return Err(StoreError::History.into());
        }
        let Some(first) = events.first() else {
            return Ok(None);
        };
        let choice = payload(first);
        let is_one = events.len() == 1
            && are_of(&events, self.tenant)
            && said(first, "event_type") == Ok(CHOSEN);
        let action = choice["action"].as_str().and_then(actions::named);
        let action = action.filter(|_| is_one).ok_or(Stop::told(POISONED))?;
        if choice["shipmentId"] != self.shipment {
            return Err(Stop::told(KEY_USED));
        }
        Ok(Some((action, choice["requestHash"].clone())))
    }

    /// `readChosenShipmentStep`
    pub async fn chosen(&self, db: &Pool) -> Result<Option<&'static str>, Stop> {
        Ok(self.read(db).await?.map(|(action, _)| action))
    }

    /// `chooseNextShipmentStep`. What is chosen is asked only the first time.
    pub async fn choose(
        &self,
        db: &Pool,
        context: &Context,
        request: &Value,
        choose: impl FnOnce() -> Result<&'static str, Stop>,
    ) -> Result<&'static str, Stop> {
        let hash = self.hash(request);
        let same = |choice: Option<(&'static str, Value)>| match choice {
            Some((_, other)) if other != *hash => Err(Stop::told(KEY_USED)),
            choice => Ok(choice.map(|(action, _)| action)),
        };
        if let Some(before) = same(self.read(db).await?)? {
            return Ok(before);
        }
        let action = choose()?;
        let chosen = NewEvent {
            kind: CHOSEN,
            payload: json!({
                "schemaVersion": 1,
                "shipmentId": self.shipment,
                "action": action,
                "requestHash": hash,
            }),
            metadata: Value::Null,
        };
        let append = Append {
            stream: &self.stream(),
            expected: Expected::Version(0),
            context,
            events: &[chosen],
        };
        let stored = append_all(&mut db.session().await?, &[append]).await;
        match stored {
            Ok(_) => Ok(action),
            // The same request, sent twice at once, chose first.
            Err(StoreError::Conflict) => {
                let other = same(self.read(db).await?)?;
                other.ok_or(Stop::told(POISONED))
            }
            Err(error) => Err(error.into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: Key<'_> = Key {
        tenant: "tnt_1",
        seller: "acc_1",
        shipment: "shp_1",
        key: "3f0c2a5e-1b7d-4c9a-8e21-0a1b2c3d4e5f",
    };

    /// The values are those of `next-step-choice.ts` for the same input.
    #[test]
    fn a_choice_is_kept_under_its_key_with_the_hash_of_its_request() {
        assert_eq!(
            KEY.stream(),
            "fulfillment.next-shipment-step-tnt_1-acc_1-9d9bc868102cfc623fcf4e9eae4eb8bd107005cebe92653bd26862b22e9e91a3"
        );
        let request = json!({
            "packageCount": 1,
            "serviceLevel": null,
            "sender": null,
            "recipient": null,
            "overrideReason": null,
            "package": null,
            "notes": null,
        });
        assert_eq!(
            KEY.hash(&request),
            "4164df1c6b8045d8a1f62cf08da5ca2cc0c68337e7a911e936f02e5f849b6571"
        );
    }
}

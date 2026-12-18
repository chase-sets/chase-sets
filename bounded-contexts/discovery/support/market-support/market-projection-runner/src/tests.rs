use super::*;

#[test]
fn checkpoints_follow_the_incumbent_key_shape() {
    for replay in [
        IDENTITY,
        CATALOG,
        INVENTORY,
        CHECKOUT,
        MARKETPLACE,
        ORDERING,
    ] {
        assert_eq!(
            replay.checkpoint,
            format!("{PROJECTION}:{}:v{}", replay.source, replay.version)
        );
        assert_eq!(replay.lease, LEASE);
        assert_eq!(replay.revision, REVISION);
    }
}

#[test]
fn members_run_in_manifest_order() {
    let orders = [
        IDENTITY_ORDER,
        CATALOG_ORDER,
        INVENTORY_ORDER,
        CHECKOUT_ORDER,
        MARKETPLACE_ORDER,
        ORDERING_ORDER,
    ];
    assert!(orders.windows(2).all(|pair| pair[0] < pair[1]));
}

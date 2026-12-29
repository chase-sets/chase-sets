//! What a closed account leaves in Channels of its TCGplayer Connections that nobody
//! needs again, and the statements that delete it (`account-closure/api/tcgplayer.ts`).
use std::sync::LazyLock;

/// What the rows of a table are found by.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum By {
    Account,
    /// The account's Connections, once they have ended.
    Connections,
}

impl By {
    /// The rows with the value of this parameter.
    fn rows(self, parameter: &str) -> String {
        match self {
            Self::Account => format!("account_id={parameter}"),
            Self::Connections => format!("connection_id=ANY({parameter}::text[])"),
        }
    }
}

/// One table, and for one without a column to find its rows by, the column it shares
/// with the table that has one.
#[derive(Debug, Clone, Copy)]
pub struct Kept {
    pub table: &'static str,
    pub by: By,
    pub through: Option<(&'static str, &'static str)>,
}

impl Kept {
    const fn new(table: &'static str, by: By) -> Self {
        Self {
            table,
            by,
            through: None,
        }
    }

    const fn through(
        table: &'static str,
        column: &'static str,
        parent: &'static str,
        by: By,
    ) -> Self {
        Self {
            table,
            by,
            through: Some((column, parent)),
        }
    }

    pub(crate) fn rows(&self, parameter: &str) -> String {
        let rows = self.by.rows(parameter);
        match self.through {
            None => rows,
            Some((column, parent)) => {
                format!("{column} IN (SELECT {column} FROM {parent} WHERE {rows})")
            }
        }
    }
}

/// In the order they are deleted: children come first.
pub const KEPT: [Kept; 17] = [
    Kept::through(
        "channel_connector_inbound_payloads",
        "provider_event_id",
        "channel_connector_inbound_events",
        By::Connections,
    ),
    Kept::through(
        "channel_inventory_snapshot_rows",
        "snapshot_id",
        "channel_inventory_snapshots",
        By::Connections,
    ),
    Kept::new("channel_inventory_snapshots", By::Connections),
    Kept::new("channel_export_schema_pins", By::Connections),
    Kept::new("channel_order_history_revisions", By::Account),
    Kept::new("channel_order_history", By::Account),
    Kept::new("channel_order_history_files", By::Account),
    Kept::new("channel_order_history_members", By::Connections),
    Kept::new("channel_order_history_scans", By::Connections),
    Kept::new("channel_connector_sku_read_claims", By::Connections),
    Kept::new("channel_connector_dispatch_windows", By::Connections),
    Kept::new("channel_order_pull_chunks", By::Connections),
    Kept::new("channel_order_pull_operations", By::Connections),
    Kept::new("channel_order_pull_schedules", By::Connections),
    Kept::new("channel_live_export_operations", By::Connections),
    Kept::new("channel_live_export_schedules", By::Connections),
    Kept::new("channel_ready_to_ship_canaries", By::Connections),
];

/// Deletes at most `$2` of a table's rows, for each of `KEPT` in its order.
pub static DELETES: LazyLock<Vec<(By, String)>> = LazyLock::new(|| {
    let delete = |kept: &Kept| {
        let Kept { table, by, .. } = kept;
        let rows = kept.rows("$1");
        let sql = format!(
            "DELETE FROM {table} WHERE ctid=ANY(ARRAY(SELECT ctid FROM {table} WHERE {rows} LIMIT $2))"
        );
        (*by, sql)
    };
    KEPT.iter().map(delete).collect()
});

/// Whether the closure of `$1` is recorded and nothing is left of it or of `$2`, its
/// Connections.
pub static CLEARED: LazyLock<String> = LazyLock::new(|| {
    let mut sql = String::from(
        "SELECT EXISTS (SELECT 1 FROM channel_tcgplayer_seller_binding_accounts WHERE account_id=$1 AND closed_at IS NOT NULL)",
    );
    for kept in &KEPT {
        let rows = kept.rows(match kept.by {
            By::Account => "$1",
            By::Connections => "$2",
        });
        sql.push_str(&format!(
            " AND NOT EXISTS (SELECT 1 FROM {} WHERE {rows})",
            kept.table
        ));
    }
    sql + " AS cleared"
});

/// The account's Connections, from their own events: a projected row can lag behind one
/// made just before the closure (`readConnections`).
pub const CONNECTIONS: &str = "SELECT opened.payload->>'connectionId' AS connection_id,
         EXISTS (SELECT 1 FROM event_store_events ended WHERE ended.stream_id=opened.stream_id
           AND ended.event_type='channels.connection.disconnected') AS ended
       FROM event_store_events opened
       WHERE opened.event_type='channels.connection.connected' AND opened.payload->>'accountId'=$1
         AND opened.payload->>'providerKey'='tcgplayer'
       ORDER BY opened.global_position";
/// `reportUnreadOrders`.
pub const UNREAD_ORDERS: &str = "SELECT event.connection_id,count(DISTINCT event.provider_object_reference)::int AS orders
       FROM channel_connector_inbound_events event JOIN channel_connector_inbound_payloads payload USING (provider_event_id)
       WHERE event.connection_id=ANY($1::text[]) AND event.event_kind='order'
         AND payload.payload#>>'{records,0,kind}'='order'
         AND NOT EXISTS (SELECT 1 FROM channel_order_observations read
           WHERE read.provider_event_id=event.provider_event_id)
       GROUP BY event.connection_id ORDER BY event.connection_id";
/// The last of `closeTcgplayerSellerAccount`: a second closure keeps the first time.
pub const CLOSE: &str = "UPDATE channel_tcgplayer_seller_binding_accounts SET closed_at=COALESCE(closed_at,$2::text::timestamptz) WHERE account_id=$1";

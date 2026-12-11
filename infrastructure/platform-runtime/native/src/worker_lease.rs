use serde_json::{Map, Value};

const ACQUIRE: &str = r#"WITH claimable AS (
    SELECT $1::text AS lease_name
    WHERE NOT EXISTS (
        SELECT 1
        FROM platform_control_leases
        WHERE lease_name = $1
    )
    UNION ALL
    SELECT lease_name
    FROM platform_control_leases
    WHERE lease_name = $1
        AND (
            expires_at <= now()
            OR owner_id = $2
        )
),
next_token AS (
    INSERT INTO platform_control_lease_fencing_tokens (
        lease_name,
        fencing_token,
        updated_at
    )
    SELECT lease_name, 1, now()
    FROM claimable
    ON CONFLICT (lease_name)
    DO UPDATE SET
        fencing_token = platform_control_lease_fencing_tokens.fencing_token + 1,
        updated_at = now()
    RETURNING lease_name, fencing_token
)
INSERT INTO platform_control_leases (
    lease_name,
    owner_id,
    fencing_token,
    expires_at,
    metadata,
    acquired_at,
    renewed_at
)
SELECT
    $1,
    $2,
    next_token.fencing_token,
    now() + ($3::text || ' milliseconds')::interval,
    $4::jsonb,
    now(),
    now()
FROM next_token
ON CONFLICT (lease_name)
DO UPDATE SET
    owner_id = EXCLUDED.owner_id,
    fencing_token = EXCLUDED.fencing_token,
    expires_at = EXCLUDED.expires_at,
    metadata = EXCLUDED.metadata,
    acquired_at = now(),
    renewed_at = now()
WHERE platform_control_leases.expires_at <= now()
    OR platform_control_leases.owner_id = EXCLUDED.owner_id
RETURNING lease_name, owner_id, fencing_token, expires_at"#;

const RENEW: &str = r#"UPDATE platform_control_leases
SET expires_at = now() + ($4::text || ' milliseconds')::interval,
    renewed_at = now()
WHERE lease_name = $1
    AND owner_id = $2
    AND fencing_token = $3::bigint
    AND expires_at > now()"#;

const RELEASE: &str = r#"DELETE FROM platform_control_leases
WHERE lease_name = $1
    AND owner_id = $2
    AND fencing_token = $3::bigint"#;

pub struct WorkerLeaseRequest<'a> {
    pub lease_name: &'a str,
    pub owner_id: &'a str,
    pub ttl_ms: u64,
    pub metadata: Option<Map<String, Value>>,
}

/// Decode an actual Postgres bigint directly, not through a JSON number.
#[derive(Debug, Eq, PartialEq)]
pub struct WorkerLeaseRow {
    pub lease_name: String,
    pub owner_id: String,
    pub fencing_token: i64,
    pub expires_at_ms: i64,
}

#[derive(Debug, Eq, PartialEq)]
pub struct WorkerLease(WorkerLeaseRow);

#[derive(Debug, Eq, PartialEq)]
pub enum WorkerLeaseAcquireError<E> {
    Transport(E),
    InvalidReceipt,
}

impl WorkerLease {
    /// The caller supplies the reviewed control-plane client, not an independent
    /// connection or role. Token allocation and the competing-owner check are
    /// one statement. Never treat a transport error as a lost claim or retry it here.
    pub async fn acquire<E>(
        request: WorkerLeaseRequest<'_>,
        run: impl AsyncFnOnce(&'static str, [&str; 3], &Value) -> Result<Option<WorkerLeaseRow>, E>,
    ) -> Result<Option<Self>, WorkerLeaseAcquireError<E>> {
        let metadata = Value::Object(request.metadata.unwrap_or_default());
        let ttl = request.ttl_ms.to_string();
        let row = run(
            ACQUIRE,
            [request.lease_name, request.owner_id, &ttl],
            &metadata,
        )
        .await
        .map_err(WorkerLeaseAcquireError::Transport)?;
        match row {
            Some(row)
                if row.lease_name != request.lease_name
                    || row.owner_id != request.owner_id
                    || row.fencing_token < 1 =>
            {
                Err(WorkerLeaseAcquireError::InvalidReceipt)
            }
            Some(row) => Ok(Some(Self(row))),
            None => Ok(None),
        }
    }

    pub fn receipt(&self) -> &WorkerLeaseRow {
        &self.0
    }

    pub async fn renew<E>(
        &self,
        ttl_ms: u64,
        run: impl AsyncFnOnce(&'static str, [&str; 2], i64, &str) -> Result<u64, E>,
    ) -> Result<bool, E> {
        self.renew_rows(ttl_ms, run).await.map(|rows| rows > 0)
    }

    pub async fn release<E>(
        &self,
        run: impl AsyncFnOnce(&'static str, [&str; 2], i64) -> Result<(), E>,
    ) -> Result<(), E> {
        run(RELEASE, self.identity(), self.0.fencing_token).await
    }

    pub(crate) async fn renew_rows<E>(
        &self,
        ttl_ms: u64,
        run: impl AsyncFnOnce(&'static str, [&str; 2], i64, &str) -> Result<u64, E>,
    ) -> Result<u64, E> {
        run(
            RENEW,
            self.identity(),
            self.0.fencing_token,
            &ttl_ms.to_string(),
        )
        .await
    }

    fn identity(&self) -> [&str; 2] {
        [&self.0.lease_name, &self.0.owner_id]
    }
}

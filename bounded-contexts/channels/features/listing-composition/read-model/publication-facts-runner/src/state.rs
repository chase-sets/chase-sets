//! Channels' own publication state: its connections, publication and shipped
//! message settings, mappings, Listing Links, publication operations and
//! reconciliation runs. Each stored fact becomes the writes of the incumbent
//! `buildChannelConnectionFactsProjectionHandlers` or
//! `buildChannelListingStateProjectionHandlers`, in its order.
use crate::{Statement, Stop, bind, some};
use chase_sets_projection_runner::{Fact, js};
use serde_json::{Map, Value};

type Members = Map<String, Value>;

// The incumbent's statements, byte for byte.
/// A connection as connected.
pub const CONNECTED_SQL: &str = r#"INSERT INTO channels_connection_facts
           (connection_id, account_id, provider_key, environment, status, updated_at, connection_stream_version)
         VALUES ($1,$2,$3,$4,'pending-setup',$5,$6)
         ON CONFLICT (connection_id) DO UPDATE SET
           account_id=EXCLUDED.account_id, provider_key=EXCLUDED.provider_key, environment=EXCLUDED.environment,
           status=EXCLUDED.status, updated_at=EXCLUDED.updated_at,
           connection_stream_version=EXCLUDED.connection_stream_version
         WHERE channels_connection_facts.connection_stream_version < EXCLUDED.connection_stream_version"#;
/// `projectConnectionStatus`.
pub const CONNECTION_STATUS_SQL: &str = r#"UPDATE channels_connection_facts SET status=$2,updated_at=$3,connection_stream_version=$4
     WHERE connection_id=$1 AND connection_stream_version < $4"#;
/// A connection's publication settings.
pub const SETTINGS_SQL: &str = r#"INSERT INTO channels_connection_publication_settings
           (connection_id,title_prefix,title_suffix,description_footer,category_allowlist,excluded_listing_ids,publish_quantity_cap,low_stock_withhold_units,price_increase_percent,updated_at,last_stream_version,minimum_price_amount_minor,unmatched_condition)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8,$9,$10,$11,$12,$13)
         ON CONFLICT (connection_id) DO UPDATE SET title_prefix=EXCLUDED.title_prefix,title_suffix=EXCLUDED.title_suffix,
           description_footer=EXCLUDED.description_footer,category_allowlist=EXCLUDED.category_allowlist,
           excluded_listing_ids=EXCLUDED.excluded_listing_ids,publish_quantity_cap=EXCLUDED.publish_quantity_cap,
           low_stock_withhold_units=EXCLUDED.low_stock_withhold_units,
           price_increase_percent=EXCLUDED.price_increase_percent,updated_at=EXCLUDED.updated_at,
           last_stream_version=EXCLUDED.last_stream_version,
           minimum_price_amount_minor=EXCLUDED.minimum_price_amount_minor,
           unmatched_condition=EXCLUDED.unmatched_condition
         WHERE channels_connection_publication_settings.last_stream_version < EXCLUDED.last_stream_version"#;
/// A connection's shipped message settings.
pub const SHIPPED_MESSAGE_SQL: &str = r#"INSERT INTO channels_connection_shipped_message_settings
           (connection_id,enabled,template,updated_at,last_stream_version)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (connection_id) DO UPDATE SET enabled=EXCLUDED.enabled,
           template=EXCLUDED.template,updated_at=EXCLUDED.updated_at,
           last_stream_version=EXCLUDED.last_stream_version
         WHERE channels_connection_shipped_message_settings.last_stream_version < EXCLUDED.last_stream_version"#;
/// A proposed mapping, kept only when its key is new.
pub const CANDIDATE_SQL: &str = r#"INSERT INTO channels_channel_mappings
             (connection_id,dimension,source_key,target_key,confidence_tier,review_status,provenance,evidence,updated_at,last_stream_version)
           VALUES ($1,$2,$3,$4,$5,'proposed',$6,$7::jsonb,$8,$9)
           ON CONFLICT (connection_id,dimension,source_key) DO NOTHING"#;
/// An operator's decision on a mapping.
pub const REVIEW_SQL: &str = r#"UPDATE channels_channel_mappings SET target_key=$4,confidence_tier=$5,review_status=$6,
           provenance='operator',evidence=$7::jsonb,updated_at=$8,last_stream_version=$9
         WHERE connection_id=$1 AND dimension=$2 AND source_key=$3 AND last_stream_version < $9"#;
/// A Listing Link's desired state.
pub const DESIRED_STATE_SQL: &str = r#"INSERT INTO channels_channel_listing_links (
           connection_id,listing_id,channel_listing_id,last_desired_state_sequence,last_desired_listing_revision,
           last_desired_state_hash,last_desired_intent,last_desired_payload,publish_state,blocking_reason_codes,
           failure_reason,updated_at,last_stream_version)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,'pending','[]'::jsonb,NULL,$9,$10)
         ON CONFLICT (connection_id,listing_id) DO UPDATE SET
           last_desired_state_sequence=EXCLUDED.last_desired_state_sequence,
           last_desired_listing_revision=EXCLUDED.last_desired_listing_revision,
           last_desired_state_hash=EXCLUDED.last_desired_state_hash,last_desired_intent=EXCLUDED.last_desired_intent,
           last_desired_payload=EXCLUDED.last_desired_payload,publish_state='pending',blocking_reason_codes='[]'::jsonb,
           failure_reason=NULL,updated_at=EXCLUDED.updated_at,last_stream_version=EXCLUDED.last_stream_version
         WHERE channels_channel_listing_links.last_stream_version < EXCLUDED.last_stream_version"#;
/// An existing provider listing ended.
pub const ENDED_SQL: &str = r#"UPDATE channels_channel_listing_links SET external_listing_id=NULL,external_offer_id=NULL,provider_revision=NULL,
           last_desired_state_hash=NULL,last_desired_intent=NULL,last_pushed_listing_revision=NULL,
           last_pushed_price_amount_minor=NULL,last_pushed_price_currency=NULL,last_pushed_quantity=NULL,
           publish_state='blocked',blocking_reason_codes='["provider-scope-not-current"]'::jsonb,updated_at=$3,last_stream_version=$4
         WHERE connection_id=$1 AND listing_id=$2 AND last_stream_version<$4"#;
/// An existing provider listing taken under management.
pub const MANAGED_SQL: &str = r#"INSERT INTO channels_channel_listing_links
          (connection_id,listing_id,channel_listing_id,external_listing_id,external_offer_id,
           publish_state,blocking_reason_codes,updated_at,last_stream_version)
         VALUES ($1,$2,$3,$4,$5,'blocked','["provider-scope-not-current"]'::jsonb,$6,$7)
         ON CONFLICT (connection_id,listing_id) DO UPDATE SET
           external_listing_id=EXCLUDED.external_listing_id,external_offer_id=EXCLUDED.external_offer_id,
           publish_state='blocked',blocking_reason_codes=EXCLUDED.blocking_reason_codes,
           updated_at=EXCLUDED.updated_at,last_stream_version=EXCLUDED.last_stream_version
         WHERE channels_channel_listing_links.last_stream_version < EXCLUDED.last_stream_version"#;
/// A blocked publication.
pub const BLOCKED_SQL: &str = r#"INSERT INTO channels_channel_listing_links
           (connection_id,listing_id,channel_listing_id,publish_state,blocking_reason_codes,failure_reason,updated_at,last_stream_version)
         VALUES ($1,$2,$3,'blocked',$4::jsonb,NULL,$5,$6)
         ON CONFLICT (connection_id,listing_id) DO UPDATE SET publish_state='blocked',
           blocking_reason_codes=EXCLUDED.blocking_reason_codes,failure_reason=NULL,
           updated_at=EXCLUDED.updated_at,last_stream_version=EXCLUDED.last_stream_version
         WHERE channels_channel_listing_links.last_stream_version < EXCLUDED.last_stream_version"#;
/// A publication operation, bound to one desired state.
pub const OPERATION_SQL: &str = r#"INSERT INTO channels_channel_publication_operations
           (operation_id,channel_listing_id,desired_state_sequence,listing_revision,desired_state_hash,bound_at)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (operation_id) DO NOTHING"#;
/// The operation's binding, read back.
pub const OPERATION_BOUND_SQL: &str = r#"SELECT operation_id FROM channels_channel_publication_operations
         WHERE operation_id=$1 AND channel_listing_id=$2 AND desired_state_sequence=$3
           AND listing_revision=$4 AND desired_state_hash=$5"#;
/// A success that adopted the provider's identity.
pub const ADOPTED_SQL: &str = r#"UPDATE channels_channel_listing_links SET
             external_listing_id=COALESCE(external_listing_id,$3),external_offer_id=COALESCE(external_offer_id,$4),
             provider_revision=COALESCE(provider_revision,$5),operation_bindings=operation_bindings || jsonb_build_object($2::text,$6::jsonb),
             updated_at=$7,last_stream_version=$8
           WHERE channel_listing_id=$1 AND last_stream_version < $8"#;
/// A success that pushed the desired state.
pub const PUBLISHED_SQL: &str = r#"UPDATE channels_channel_listing_links SET
             external_listing_id=$3,external_offer_id=COALESCE($4,external_offer_id),
             provider_revision=COALESCE($5,provider_revision),
             last_pushed_listing_revision=CASE WHEN last_desired_intent='delist' THEN last_pushed_listing_revision ELSE last_desired_listing_revision END,
             last_pushed_price_amount_minor=CASE WHEN last_desired_intent='delist' THEN last_pushed_price_amount_minor ELSE (last_desired_payload->'draft'->'price'->>'amountMinor')::bigint END,
             last_pushed_price_currency=CASE WHEN last_desired_intent='delist' THEN last_pushed_price_currency ELSE last_desired_payload->'draft'->'price'->>'currency' END,
             last_pushed_quantity=CASE WHEN last_desired_intent='delist' THEN 0 ELSE (last_desired_payload->'draft'->>'quantity')::integer END,
             publish_state=CASE WHEN last_desired_intent='delist' THEN 'delisted' ELSE 'published' END,
             blocking_reason_codes='[]'::jsonb,failure_reason=NULL,
             operation_bindings=operation_bindings || jsonb_build_object($2::text,$6::jsonb),updated_at=$7,last_stream_version=$8
           WHERE channel_listing_id=$1 AND last_stream_version < $8"#;
/// A failure or an unknown outcome.
pub const FAILED_SQL: &str = r#"UPDATE channels_channel_listing_links SET publish_state='failed',blocking_reason_codes='[]'::jsonb,
           failure_reason=$3,operation_bindings=operation_bindings || jsonb_build_object($2::text,$4::jsonb),
           updated_at=$5,last_stream_version=$6
         WHERE channel_listing_id=$1 AND last_stream_version < $6"#;
/// A reconciliation run.
pub const RUN_ENQUEUED_SQL: &str = r#"INSERT INTO channels_listing_reconciliation_runs
           (run_id,connection_id,scope,scope_key,cursor_listing_id,restart_required,processed_count,state,failure_code,attempt_count,updated_at,last_stream_version)
         VALUES ($1,$2,$3,$4,NULL,false,0,'pending',NULL,0,$5,$6)
         ON CONFLICT (run_id) DO UPDATE SET restart_required=true,updated_at=EXCLUDED.updated_at,last_stream_version=EXCLUDED.last_stream_version
         WHERE channels_listing_reconciliation_runs.last_stream_version < EXCLUDED.last_stream_version"#;
/// A drained chunk of a run.
pub const CHUNK_DRAINED_SQL: &str = r#"UPDATE channels_listing_reconciliation_runs SET cursor_listing_id=$2,
           processed_count=CASE WHEN $2::text IS NULL AND $3=0 THEN 0 ELSE processed_count+$3 END,
           state='draining',attempt_count=attempt_count+1,
           restart_required=CASE WHEN $2::text IS NULL AND $3=0 THEN false WHEN $4 THEN restart_required ELSE false END,
           updated_at=$5,last_stream_version=$6
         WHERE run_id=$1 AND last_stream_version < $6"#;
/// A settled run.
pub const RUN_SETTLED_SQL: &str = r#"UPDATE channels_listing_reconciliation_runs SET state=$2,failure_code=$3,
           processed_count=CASE WHEN $2='complete' THEN $4 ELSE processed_count END,
           updated_at=$5,last_stream_version=$6
         WHERE run_id=$1 AND last_stream_version < $6"#;

/// A nested value's members. Only null and undefined have none to read, so the
/// incumbent throws on them; any other value lacks the names it reads.
fn members(value: Option<&Value>) -> Result<Members, Stop> {
    match value {
        None | Some(Value::Null) => Err(Stop::Poison),
        Some(Value::Object(members)) => Ok(members.clone()),
        Some(_) => Ok(Members::new()),
    }
}

/// `JSON.stringify(data.name)`: an undefined member stays undefined, bound as NULL.
fn stringified(data: &Members, name: &str) -> Option<String> {
    data.get(name).map(js::stringify)
}

/// The incumbent's writes for a stored fact of `STATE_EVENT_TYPES`. Every throw
/// is found before any value is bound, so a throw quarantines whatever else the
/// payload holds.
pub(crate) fn plan(row: &Fact, kind: &str, data: &Members) -> Result<Vec<Statement>, Stop> {
    let at = || some(&row.recorded_at);
    // Most statements bind the fact's recorded time, then its stream version, last.
    let stamped = |sql: &'static str, mut values: Vec<Option<String>>| {
        values.extend([at(), Some(row.version.to_string())]);
        vec![Statement { sql, values }]
    };
    let connection_status = |status: &str| {
        Ok(stamped(
            CONNECTION_STATUS_SQL,
            vec![bind(data, "connectionId")?, some(status)],
        ))
    };
    Ok(match kind {
        "channels.connection.connected" => stamped(
            CONNECTED_SQL,
            vec![
                bind(data, "connectionId")?,
                bind(data, "accountId")?,
                bind(data, "providerKey")?,
                bind(data, "environment")?,
            ],
        ),
        "channels.connection.activated" | "channels.connection.resumed" => {
            connection_status("active")?
        }
        "channels.connection.paused" => connection_status("paused")?,
        "channels.connection.disconnected" => connection_status("disconnected")?,
        "channels.channel-publication-configuration.settings-replaced" => {
            let settings = members(data.get("settings"))?;
            let mut writes = stamped(
                SETTINGS_SQL,
                vec![
                    bind(data, "connectionId")?,
                    bind(&settings, "titlePrefix")?,
                    bind(&settings, "titleSuffix")?,
                    bind(&settings, "descriptionFooter")?,
                    stringified(&settings, "categoryAllowlist"),
                    stringified(&settings, "excludedListingIds"),
                    bind(&settings, "publishQuantityCap")?,
                    bind(&settings, "lowStockWithholdUnits")?,
                    bind(&settings, "priceIncreasePercent")?,
                ],
            );
            // These two stand after the time and the version.
            writes[0].values.extend([
                bind(&settings, "minimumPriceAmountMinor")?,
                bind(&settings, "unmatchedCondition")?,
            ]);
            writes
        }
        "channels.channel-publication-configuration.shipped-message-replaced" => {
            let settings = members(data.get("shippedMessage"))?;
            stamped(
                SHIPPED_MESSAGE_SQL,
                vec![
                    bind(data, "connectionId")?,
                    bind(&settings, "enabled")?,
                    bind(&settings, "template")?,
                ],
            )
        }
        "channels.channel-publication-configuration.mapping-candidate-recorded" => {
            // `array`: anything else has no candidates.
            let candidates = data.get("candidates").and_then(Value::as_array);
            let candidates = candidates
                .into_iter()
                .flatten()
                .map(|candidate| members(Some(candidate)))
                .collect::<Result<Vec<_>, _>>()?;
            let mut writes = Vec::with_capacity(candidates.len());
            for candidate in &candidates {
                writes.extend(stamped(
                    CANDIDATE_SQL,
                    vec![
                        bind(data, "connectionId")?,
                        bind(candidate, "dimension")?,
                        bind(candidate, "sourceKey")?,
                        bind(candidate, "proposedTargetKey")?,
                        bind(candidate, "confidenceTier")?,
                        bind(data, "provenance")?,
                        stringified(candidate, "evidence"),
                    ],
                ));
            }
            writes
        }
        "channels.channel-publication-configuration.mapping-review-decided" => stamped(
            REVIEW_SQL,
            vec![
                bind(data, "connectionId")?,
                bind(data, "dimension")?,
                bind(data, "sourceKey")?,
                bind(data, "targetKey")?,
                bind(data, "confidenceTier")?,
                bind(data, "reviewStatus")?,
                stringified(data, "evidence"),
            ],
        ),
        "channels.channel-listing.desired-state-changed" => {
            // `!==` the committed stream version: only the same number passes.
            let sequence = data.get("desiredStateSequence").filter(|v| v.is_number());
            if sequence.map(js::stringify) != Some(row.version.to_string()) {
                return Err(Stop::Poison);
            }
            stamped(
                DESIRED_STATE_SQL,
                vec![
                    bind(data, "connectionId")?,
                    bind(data, "listingId")?,
                    bind(data, "channelListingId")?,
                    bind(data, "desiredStateSequence")?,
                    bind(data, "listingRevision")?,
                    bind(data, "desiredStateHash")?,
                    bind(data, "intent")?,
                    Some(js::stringify(&row.payload)),
                ],
            )
        }
        "channels.channel-listing.existing-ended" => stamped(
            ENDED_SQL,
            vec![bind(data, "connectionId")?, bind(data, "listingId")?],
        ),
        "channels.channel-listing.existing-managed" => stamped(
            MANAGED_SQL,
            vec![
                bind(data, "connectionId")?,
                bind(data, "listingId")?,
                bind(data, "channelListingId")?,
                bind(data, "externalListingId")?,
                bind(data, "externalOfferId")?,
            ],
        ),
        "channels.channel-listing.publication-blocked" => stamped(
            BLOCKED_SQL,
            vec![
                bind(data, "connectionId")?,
                bind(data, "listingId")?,
                bind(data, "channelListingId")?,
                stringified(data, "reasons"),
            ],
        ),
        "channels.channel-listing.publication-recorded" => {
            let outcome = members(data.get("outcome"))?;
            let operation = vec![
                bind(data, "operationId")?,
                bind(data, "channelListingId")?,
                bind(data, "reportedDesiredStateSequence")?,
                bind(data, "reportedListingRevision")?,
                bind(data, "reportedDesiredStateHash")?,
            ];
            // `JSON.stringify` leaves an undefined member out.
            let binding: Members = [
                ("channelListingId", "channelListingId"),
                ("sequence", "reportedDesiredStateSequence"),
                ("listingRevision", "reportedListingRevision"),
                ("desiredStateHash", "reportedDesiredStateHash"),
            ]
            .into_iter()
            .filter_map(|(name, member)| Some((name.to_owned(), data.get(member)?.clone())))
            .collect();
            let binding = Some(js::stringify(&Value::Object(binding)));
            let link = [bind(data, "channelListingId")?, bind(data, "operationId")?];
            let is = |members: &Members, name: &str, text: &str| {
                members.get(name).and_then(Value::as_str) == Some(text)
            };
            let (sql, reported) = if is(&outcome, "kind", "succeeded") {
                let adopted = is(data, "adoption", "identity-adopted");
                (
                    if adopted { ADOPTED_SQL } else { PUBLISHED_SQL },
                    vec![
                        bind(&outcome, "externalListingId")?,
                        bind(&outcome, "externalOfferId")?,
                        bind(&outcome, "providerRevision")?,
                    ],
                )
            } else {
                let reason = if is(&outcome, "kind", "rejected") {
                    bind(&outcome, "code")?
                } else {
                    some("outcome-unknown")
                };
                (FAILED_SQL, vec![reason])
            };
            let mut writes = vec![
                Statement {
                    sql: OPERATION_SQL,
                    values: operation.iter().cloned().chain([at()]).collect(),
                },
                // Read back: another tuple under this operation ID throws.
                Statement {
                    sql: OPERATION_BOUND_SQL,
                    values: operation,
                },
            ];
            writes.extend(stamped(
                sql,
                link.into_iter().chain(reported).chain([binding]).collect(),
            ));
            writes
        }
        "channels.channel-listing-reconciliation.run-enqueued" => stamped(
            RUN_ENQUEUED_SQL,
            vec![
                bind(data, "runId")?,
                bind(data, "connectionId")?,
                bind(data, "scope")?,
                bind(data, "scopeKey")?,
            ],
        ),
        "channels.channel-listing-reconciliation.chunk-drained" => stamped(
            CHUNK_DRAINED_SQL,
            vec![
                bind(data, "runId")?,
                bind(data, "toCursor")?,
                bind(data, "processedCount")?,
                bind(data, "remaining")?,
            ],
        ),
        _ => {
            let outcome = members(data.get("outcome"))?;
            let kind = outcome.get("kind").and_then(Value::as_str);
            stamped(
                RUN_SETTLED_SQL,
                vec![
                    bind(data, "runId")?,
                    bind(&outcome, "kind")?,
                    match kind {
                        Some("failed") => bind(&outcome, "code")?,
                        _ => None,
                    },
                    match kind {
                        Some("complete") => bind(&outcome, "processedCount")?,
                        _ => some("0"),
                    },
                ],
            )
        }
    })
}

\set ON_ERROR_STOP on
BEGIN;
SELECT set_config('clearance_fixture.nonce', :'fixture_nonce', true) AS fixture_marker
\gset
DO $guard$
BEGIN
  IF current_database() <> 'settlement_clearance_parity'
     OR current_schema() <> 'public'
     OR current_setting('server_version_num')::int / 10000 <> 18
     OR current_setting('clearance_fixture.nonce') !~ '^[a-f0-9]{64}$'
     OR (SELECT shobj_description(oid, 'pg_database') FROM pg_database WHERE datname = current_database())
          IS DISTINCT FROM 'settlement-clearance-parity:' || current_setting('clearance_fixture.nonce')
     OR EXISTS (SELECT 1 FROM public.platform_policy_documents)
     OR EXISTS (SELECT 1 FROM public.platform_policy_document_history) THEN
    RAISE EXCEPTION 'Settlement seed requires the empty independently marked disposable PG18 fixture';
  END IF;
END;
$guard$;

INSERT INTO public.platform_policy_documents
  (document_id, policy_key, context_name, schema_summary, status, value,
   effective_from, effective_until, created_at, updated_at)
VALUES
  ('winner-z', 'settlement.clearance-window', 'settlement', 'fixture', 'active',
   '{"baseClearanceDays":"0x3","extendedClearanceDays":[9],"highValueThresholdAmount":"0300.5"}',
   '2026-12-01T00:00:00Z', '2026-12-03T00:00:00Z', '2026-11-21T00:00:00Z', '2026-11-25T00:00:00Z'),
  ('tie-a', 'settlement.clearance-window', 'settlement', 'fixture', 'active',
   '{"baseClearanceDays":5,"extendedClearanceDays":15,"highValueThresholdAmount":"500"}',
   '2026-12-01T00:00:00Z', '2026-12-03T00:00:00Z', '2026-11-21T00:00:00Z', '2026-11-25T00:00:00Z'),
  ('older-update-z', 'settlement.clearance-window', 'settlement', 'fixture', 'active',
   '{"baseClearanceDays":6,"extendedClearanceDays":16,"highValueThresholdAmount":"600"}',
   '2026-12-01T00:00:00Z', '2026-12-03T00:00:00Z', '2026-11-21T00:00:00Z', '2026-11-24T00:00:00Z'),
  ('upcoming', 'settlement.clearance-window', 'settlement', 'fixture', 'active',
   '{"baseClearanceDays":4,"extendedClearanceDays":10,"highValueThresholdAmount":"350"}',
   '2026-12-03T00:00:00Z', '2026-12-05T00:00:00Z', '2026-11-21T00:00:00Z', '2026-11-25T00:00:00Z'),
  ('filter-inactive', 'settlement.clearance-window', 'settlement', 'fixture', 'inactive',
   '{"baseClearanceDays":13,"extendedClearanceDays":17,"highValueThresholdAmount":"750"}',
   '2026-12-01T00:00:00Z', NULL, '2026-11-21T00:00:00Z', '2026-11-26T00:00:00Z'),
  ('filter-other-key', 'settlement.payout-fee', 'settlement', 'fixture', 'active',
   '{"baseClearanceDays":20,"extendedClearanceDays":25,"highValueThresholdAmount":"950"}',
   '2026-12-01T00:00:00Z', NULL, '2026-11-21T00:00:00Z', '2026-11-26T00:00:00Z');
COMMIT;

-- Replay-resistant provider event identity for the tenant-scoped booking ledger.
-- Legacy references are preserved but excluded from the new uniqueness guarantee;
-- all new provider-originated event records must set provider_system.
BEGIN;

ALTER TABLE booking_events
  ADD COLUMN provider_system text;

UPDATE booking_events
SET provider_system = 'legacy_unscoped'
WHERE provider_event_ref IS NOT NULL;

ALTER TABLE booking_events
  ADD CONSTRAINT booking_events_provider_reference_pair_check
  CHECK (
    (provider_event_ref IS NULL AND provider_system IS NULL)
    OR
    (
      provider_event_ref IS NOT NULL
      AND provider_system IS NOT NULL
      AND provider_system = lower(trim(provider_system))
      AND length(provider_system) BETWEEN 1 AND 80
      AND provider_event_ref = trim(provider_event_ref)
      AND length(provider_event_ref) BETWEEN 1 AND 200
    )
  );

CREATE UNIQUE INDEX booking_events_provider_event_dedupe_idx
  ON booking_events(tenant_id, provider_system, provider_event_ref)
  WHERE provider_event_ref IS NOT NULL
    AND provider_system <> 'legacy_unscoped';

COMMENT ON COLUMN booking_events.provider_system IS
  'Canonical lowercase provider namespace for replay-safe event identity; legacy_unscoped marks pre-migration rows.';

COMMIT;

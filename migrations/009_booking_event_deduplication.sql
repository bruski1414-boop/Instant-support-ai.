-- Replay-resistant provider event identity for the tenant-scoped booking ledger.
-- Legacy references are preserved and explicitly marked as not deduplicated.
-- New provider-originated event records must use a canonical provider namespace.
BEGIN;

ALTER TABLE booking_events
  ADD COLUMN provider_system text,
  ADD COLUMN provider_event_dedup_enabled boolean NOT NULL DEFAULT true;

UPDATE booking_events
SET provider_event_dedup_enabled = false
WHERE provider_event_ref IS NOT NULL;

ALTER TABLE booking_events
  ADD CONSTRAINT booking_events_provider_reference_pair_check
  CHECK (
    (
      provider_event_ref IS NULL
      AND provider_system IS NULL
      AND provider_event_dedup_enabled = true
    )
    OR
    (
      provider_event_ref IS NOT NULL
      AND provider_event_dedup_enabled = false
      AND provider_system IS NULL
    )
    OR
    (
      provider_event_ref IS NOT NULL
      AND provider_event_dedup_enabled = true
      AND provider_system IS NOT NULL
      AND provider_system = lower(trim(provider_system))
      AND length(provider_system) BETWEEN 1 AND 80
      AND provider_system <> 'legacy_unscoped'
      AND provider_event_ref = trim(provider_event_ref)
      AND length(provider_event_ref) BETWEEN 1 AND 200
    )
  );

CREATE UNIQUE INDEX booking_events_provider_event_dedupe_idx
  ON booking_events(tenant_id, provider_system, provider_event_ref)
  WHERE provider_event_ref IS NOT NULL
    AND provider_event_dedup_enabled = true;

COMMENT ON COLUMN booking_events.provider_system IS
  'Canonical lowercase provider namespace for deduplicated provider events.';
COMMENT ON COLUMN booking_events.provider_event_dedup_enabled IS
  'False only for preserved pre-migration events whose provider namespace is unknown; new events must use true.';

COMMIT;

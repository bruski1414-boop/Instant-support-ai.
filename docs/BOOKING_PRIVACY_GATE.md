# Booking privacy gate — implementation boundary

## Current behavior

The public availability endpoint currently checks the process-wide
`GUEST_DATA_STORAGE_ENABLED=true` environment variable before resolving a hotel.
This is a platform-wide release/kill switch. It is **not** a per-hotel consent
record and must not be described as proof that an individual hotel has approved
guest-data processing, its privacy notice, or its retention policy.

The endpoint also checks that the requested hotel is active and has a connected
production PMS record. Those checks do not replace documented privacy approval.

## Required before a real hotel pilot

Add a tenant-scoped approval record with, at minimum:

- the organization it applies to;
- the exact privacy notice / data-processing terms version;
- the retention policy version and selected retention period;
- the approving hotel representative and their authority;
- approval timestamp, status, and revocation timestamp;
- an audit trail for changes.

The public availability, guest chat, checkout, and any guest-data persistence
paths must fail closed unless the resolved organization has a current,
non-revoked approval for the applicable processing purpose and policy version.
A platform-wide environment variable may remain as an additional emergency
kill switch, but must never substitute for tenant approval.

Approval must be performed by an authorized hotel representative. Do not
pre-populate approval for existing or newly provisioned organizations.

## Safety rule

Do not enable a production hotel's guest-data processing merely because the
global environment variable is set. Do not collect guest details or create
reservations until the hotel's approval, retention configuration, payment
flow, and PMS booking lifecycle have been verified.

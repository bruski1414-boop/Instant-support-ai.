# Hotel payment connection administration

These endpoints are part of the draft payment lifecycle work. They are not a payment-provider integration and do not enable live money movement.

## Read connection status

`GET /api/admin/integrations/payment`

- Requires an authenticated hotel owner or admin session.
- The organization is taken from the authenticated session; callers cannot select another tenant.
- Returns only provider name, connection state, adapter-registration state, encryption readiness and last update time.
- Never returns merchant account identifiers, webhook endpoint tokens, webhook secrets or encrypted credential material.
- `liveProcessingEnabled` is always `false` until a separately reviewed provider integration and production enablement process exists.

Possible status values:

| Status | Meaning |
| --- | --- |
| `not_configured` | No payment connection exists for this hotel. |
| `disabled` | The saved connection has been disabled. |
| `provider_unavailable` | The saved provider has no matching registered adapter. |
| `encryption_unavailable` | The payment credential encryption key is not configured. |
| `configured_not_live` | The connection and adapter are present, but live processing remains disabled. |

## Disable a connection

`POST /api/admin/integrations/payment/disable`

- Requires an authenticated hotel owner or admin session and the normal CSRF request token.
- Disables only the connection belonging to the authenticated hotel.
- Updates the connection and writes an audit record in one database transaction.
- If the audit write fails, the transaction rolls back so the connection is not left in a partially recorded state.
- Returns `404` if the hotel has no configured connection.

Disabling does not delete the saved configuration or credentials. The webhook resolver accepts only connections whose status is `active`, so a disabled connection cannot be used to process webhooks.

## Not yet available

There is intentionally no public or dashboard route to add, replace or re-enable a payment provider connection. Provider onboarding must wait for a specific provider adapter with verified signature handling, idempotency behavior, credential rotation and operational tests. Hotel merchant-account setup and any payment-provider agreement must be approved by the hotel operator; a responsible adult must assist with contracts, payment accounts and billing arrangements.

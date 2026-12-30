# Veyra Revenue Intelligence

Revenue Intelligence compares a hotel's entered actual revenue with its documented, hotel-entered achievable-revenue estimate for the same month and currency.

## What it shows

- Revenue progress as actual revenue / achievable-revenue estimate × 100.
- Remaining gap when actual revenue is below the estimate, or the amount above estimate when it is exceeded.
- A monthly history by currency.
- A focused recovery-plan recommendation when progress is at or below 65%, covering sellable inventory, rate and occupancy review, enquiry/booking friction, margin-aware add-ons and daily measurement.
- Ranked operational recommendations based on recorded offer availability, offer enquiry/conversion counts and production PMS connection status.

## Data and evidence rules

- Actual revenue is entered by an authorised hotel owner or administrator and must include a source description (for example, a reconciled finance report).
- The achievable figure is an estimate entered by the hotel and must include its basis. It is not an absolute maximum, independent forecast or guarantee.
- Values are stored in integer minor currency units and cannot be combined across currencies.
- Recommendations do not include invented uplift amounts. Enquiries are not counted as sales; only staff-confirmed offer conversions appear in offer tracking.
- The feature does not automatically change prices, offers, availability or staffing. A hotel manager remains responsible for decisions.
- The dashboard and API are tenant-scoped. Only owner/admin roles can read or update the financial benchmark.

## API

- GET /api/admin/revenue-intelligence — latest 12 monthly records for the authenticated hotel.
- PUT /api/admin/revenue-intelligence — upsert one monthly record for the authenticated hotel.

The API derives the tenant from the authenticated session; clients cannot submit an organisation ID.

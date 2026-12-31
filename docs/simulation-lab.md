# Veyra Simulation Lab: deterministic scenario engine

The first Simulation Lab component is a pure calculation library. It compares named low, base and high scenarios against a supplied baseline using integer minor currency units.

## Inputs

- Baseline monthly units, revenue per unit, variable cost per unit and fixed costs.
- Each scenario's percentage change in volume, price and variable cost, plus additional fixed costs.
- Optional currency-unit label supplied by the caller.

## Outputs

- Baseline and scenario revenue, variable costs, fixed costs and operating contribution.
- Change versus baseline.
- Highest and lowest contribution among the named scenarios.
- Explicit limitations returned with every result.

## Guardrails

- Inputs are validated; unsafe integer calculations are rejected.
- Percentages are bounded and negative operating quantities are rejected.
- All three scenarios must be supplied explicitly by the caller.
- Results are labelled scenario estimates, not forecasts or guarantees.
- Taxes, financing, seasonality, capacity constraints and other omitted factors must be considered by a business reviewer.
- The component does not connect to customer data or trigger real-world actions.

This is a calculation primitive, not a deployed forecasting service. A future API must use tenant-authorised source data, record the assumptions and model version, and require human review before any operational change.

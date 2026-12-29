## Opportunity Engine: first deterministic analysis component

The initial `opportunity-engine.js` component accepts aggregate conversation metrics for two equal comparison windows and returns descriptive findings for material changes in escalation rate, first-response time and resolution time.

Safety and correctness boundaries:
- Inputs must be aggregate counts and averages; this component does not accept guest messages or identifying fields.
- Both periods must meet a configurable minimum sample size (20 by default) or no findings are returned.
- Changes below the configured materiality thresholds are suppressed.
- Zero-baseline percentage changes are not reported because they are undefined.
- Every finding includes its observed values, sample counts, a descriptive confidence label, limitations and a suggested human review step.
- It does not infer causes, estimate revenue or savings, trigger workflows, or access tenant data.
- A future API integration must derive tenant scope from the authenticated actor and source metrics from verified, tenant-scoped database queries. It must not accept arbitrary tenant IDs or raw customer data from clients.

This is a deterministic analysis primitive, not a deployed Intelligence module or a validated business forecast.

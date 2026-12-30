"use strict";
const { buildRevenueIntelligence } = require("./revenue-intelligence");
const MANAGERS = new Set(["owner","admin"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function requireUuid(value, label) {
  if (typeof value !== "string" || !UUID.test(value)) throw new TypeError(`${label} must be a valid UUID.`);
}
function requireTimestamp(value) {
  if (typeof value !== "string" || !/^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) {
    throw new TypeError("Source check time must be a valid UTC ISO timestamp.");
  }
}
function validate(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("Monthly revenue details are required.");
  const period = input.period;
  if (typeof period !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new TypeError("Period must use YYYY-MM format.");
  const currency = input.currency;
  if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) throw new TypeError("Currency must be a three-letter uppercase ISO code.");
  if (!Number.isSafeInteger(input.actualRevenueMinor) || input.actualRevenueMinor < 0) throw new TypeError("Actual revenue must be a non-negative safe integer in minor currency units.");
  if (!Number.isSafeInteger(input.achievableRevenueMinor) || input.achievableRevenueMinor < 1) throw new TypeError("Achievable revenue must be a positive safe integer in minor currency units.");
  if (typeof input.actualSource !== "string" || input.actualSource.trim().length < 5 || input.actualSource.trim().length > 300) throw new TypeError("Name the finance/PMS source used to reconcile actual revenue.");
  if (typeof input.estimateBasis !== "string" || input.estimateBasis.trim().length < 5 || input.estimateBasis.trim().length > 500) throw new TypeError("Describe the assumptions behind the achievable-revenue estimate.");
  return { ...input, actualSource: input.actualSource.trim(), estimateBasis: input.estimateBasis.trim() };
}
async function getRevenueReport(client, tenantId, period) {
  requireUuid(tenantId, "Tenant ID");
  if (typeof period !== "string" || !/^\\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new TypeError("Period must use YYYY-MM format.");
  const result = await client.query(
    "SELECT period,currency,actual_revenue_minor,achievable_revenue_minor,actual_source,estimate_basis,source_checked_at,updated_at FROM revenue_periods WHERE tenant_id=$1 AND period=$2",
    [tenantId, period],
  );
  if (!result.rows[0]) return null;
  const row = result.rows[0];
  const report = buildRevenueIntelligence({
    period: String(row.period).trim(), currency: row.currency.trim(),
    actualRevenueMinor: Number(row.actual_revenue_minor),
    achievableRevenueMinor: Number(row.achievable_revenue_minor),
    actualSource: row.actual_source, estimateBasis: row.estimate_basis,
    productionPmsConnected: false,
  });
  return { ...report, sourceCheckedAt: row.source_checked_at, updatedAt: row.updated_at };
}
async function saveRevenuePeriod(client, { tenantId, actorUserId, role, input, sourceCheckedAt }) {
  if (!MANAGERS.has(role)) return { forbiddenRole: true };
  requireUuid(tenantId, "Tenant ID");
  requireUuid(actorUserId, "Actor user ID");
  requireTimestamp(sourceCheckedAt);
  const value = validate(input);
  const saved = await client.query(
    "INSERT INTO revenue_periods (tenant_id,period,currency,actual_revenue_minor,achievable_revenue_minor,actual_source,estimate_basis,updated_by_user_id,source_checked_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (tenant_id,period) DO UPDATE SET currency=EXCLUDED.currency,actual_revenue_minor=EXCLUDED.actual_revenue_minor,achievable_revenue_minor=EXCLUDED.achievable_revenue_minor,actual_source=EXCLUDED.actual_source,estimate_basis=EXCLUDED.estimate_basis,updated_by_user_id=EXCLUDED.updated_by_user_id,source_checked_at=EXCLUDED.source_checked_at,updated_at=now() RETURNING period,currency,actual_revenue_minor,achievable_revenue_minor,actual_source,estimate_basis,source_checked_at,updated_at",
    [tenantId,value.period,value.currency,value.actualRevenueMinor,value.achievableRevenueMinor,value.actualSource,value.estimateBasis,actorUserId,sourceCheckedAt],
  );
  await client.query(
    "INSERT INTO audit_events (tenant_id,actor_user_id,action,resource_type,metadata) VALUES ($1,$2,'revenue_period.saved','revenue_period',$3::jsonb)",
    [tenantId,actorUserId,JSON.stringify({period:value.period,currency:value.currency,actual_revenue_minor:value.actualRevenueMinor,achievable_revenue_minor:value.achievableRevenueMinor,actual_source:value.actualSource,estimate_basis:value.estimateBasis,recorded_at:sourceCheckedAt})],
  );
  const row=saved.rows[0];
  return { report: buildRevenueIntelligence({
    period:String(row.period).trim(),currency:row.currency.trim(),
    actualRevenueMinor:Number(row.actual_revenue_minor),achievableRevenueMinor:Number(row.achievable_revenue_minor),
    actualSource:row.actual_source,estimateBasis:row.estimate_basis,
    productionPmsConnected:false,
  }), sourceCheckedAt:row.source_checked_at,updatedAt:row.updated_at };
}
module.exports={getRevenueReport,saveRevenuePeriod,validateRevenuePeriodInput:validate};

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  listOpportunities,
  createOpportunity,
  transitionOpportunity,
  getOpportunity,
} = require("./revenue-opportunity-store");

function mockClient(responses) {
  const calls = [];
  return {
    calls,
    async query(sql, values) {
      calls.push({ sql, values });
      const next = responses.shift();
      if (!next) throw new Error("Unexpected query: " + sql);
      if (next.error) throw next.error;
      return { rows: next.rows || [] };
    },
  };
}

const baseInput = {
  title: "Recover missed enquiries",
  evidence: "Three eligible enquiries have no recorded follow-up.",
  ownerUserId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
  dueDate: "2027-02-01",
  estimatedImpactMinor: 125000,
  currency: "THB",
};

test("list is tenant-scoped and bounded", async () => {
  const client = mockClient([{ rows: [{ id: "one" }] }]);
  const rows = await listOpportunities(client, "tenant-a", { status: "identified", limit: 20 });
  assert.equal(rows.length, 1);
  assert.match(client.calls[0].sql, /WHERE tenant_id=\$1/);
  assert.deepEqual(client.calls[0].values, ["tenant-a", "identified", null, 20]);
  await assert.rejects(() => listOpportunities(client, "tenant-a", { limit: 101 }), /Limit/);
});

test("create validates owner membership and writes event plus audit in the same transaction", async () => {
  const client = mockClient([
    { rows: [{ user_id: baseInput.ownerUserId }] },
    { rows: [{ id: "opp-1", status: "identified", owner_user_id: baseInput.ownerUserId }] },
    { rows: [] },
    { rows: [] },
  ]);
  const result = await createOpportunity(client, {
    tenantId: "tenant-a", actorUserId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    role: "staff", input: baseInput,
  });
  assert.equal(result.opportunity.id, "opp-1");
  assert.equal(client.calls.length, 4);
  assert.match(client.calls[1].sql, /INSERT INTO revenue_opportunities/);
  assert.match(client.calls[2].sql, /INSERT INTO revenue_opportunity_events/);
  assert.match(client.calls[3].sql, /revenue_opportunity\.created/);
});

test("create rejects non-member owner and unauthorized workspace role", async () => {
  const client = mockClient([{ rows: [] }]);
  const result = await createOpportunity(client, {
    tenantId: "tenant-a", actorUserId: "actor", role: "staff", input: baseInput,
  });
  assert.deepEqual(result, { invalidOwner: true });
  assert.equal(client.calls.length, 1);
  const denied = await createOpportunity(client, {
    tenantId: "tenant-a", actorUserId: "actor", role: "viewer", input: baseInput,
  });
  assert.deepEqual(denied, { forbiddenRole: true });
});

test("transition rejects stale versions before writing", async () => {
  const client = mockClient([{ rows: [{ id: "opp-1", version: 4 }] }]);
  const result = await transitionOpportunity(client, {
    tenantId: "tenant-a", actorUserId: "owner", role: "owner",
    opportunityId: "opp-1", version: 3, status: "approved",
  });
  assert.deepEqual(result, { conflict: true });
  assert.equal(client.calls.length, 1);
});

test("transition requires assigned owner or manager and records immutable history", async () => {
  const current = {
    id: "opp-1", title: baseInput.title, evidence: baseInput.evidence,
    owner_user_id: baseInput.ownerUserId, due_date: "2027-02-01",
    status: "identified", estimated_impact_minor: "125000",
    verified_revenue_minor: null, currency: "THB", verification_source: null,
    verified_at: null, version: 1, created_at: new Date("2026-12-30T00:00:00Z"),
  };
  const deniedClient = mockClient([{ rows: [current] }]);
  await assert.rejects(() => transitionOpportunity(deniedClient, {
    tenantId: "tenant-a", actorUserId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    role: "staff", opportunityId: "opp-1", version: 1, status: "approved",
  }), /assigned owner or an authorised manager/);
  assert.equal(deniedClient.calls.length, 1);

  const client = mockClient([
    { rows: [current] },
    { rows: [{ ...current, status: "approved", version: 2 }] },
    { rows: [] },
    { rows: [] },
  ]);
  const result = await transitionOpportunity(client, {
    tenantId: "tenant-a", actorUserId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    role: "admin", opportunityId: "opp-1", version: 1, status: "approved",
    note: "Approved after reviewing enquiry evidence.",
  });
  assert.equal(result.opportunity.status, "approved");
  assert.equal(client.calls.length, 4);
  assert.match(client.calls[2].sql, /INSERT INTO revenue_opportunity_events/);
  assert.match(client.calls[3].sql, /revenue_opportunity\.transitioned/);
});

test("verification records a finance/PMS source and keeps estimated revenue separate", async () => {
  const current = {
    id: "opp-2", title: "Recover missed enquiries", evidence: "Evidence reviewed.",
    owner_user_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", due_date: "2027-02-01",
    status: "awaiting_verification", estimated_impact_minor: "125000",
    verified_revenue_minor: null, currency: "THB", verification_source: null,
    verified_at: null, version: 4, created_at: new Date("2026-12-30T00:00:00Z"),
  };
  const client = mockClient([
    { rows: [current] },
    { rows: [{ ...current, status: "verified", version: 5, verified_revenue_minor: "120000", verification_source: "PMS monthly revenue report" }] },
    { rows: [] },
    { rows: [] },
  ]);
  const result = await transitionOpportunity(client, {
    tenantId: "tenant-a", actorUserId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    role: "staff", opportunityId: "opp-2", version: 4, status: "verified",
    verifiedRevenueMinor: 120000, currency: "THB",
    verificationSource: "PMS monthly revenue report",
    verifiedAt: "2026-12-30T12:00:00.000Z",
  });
  assert.equal(result.opportunity.status, "verified");
  assert.equal(client.calls[1].values[1], 120000);
  assert.equal(client.calls[1].values[2], "PMS monthly revenue report");
  assert.equal(client.calls[2].values[7], 120000);
  assert.equal(client.calls[2].values[8], "PMS monthly revenue report");
});

test("detail returns tenant-scoped event history", async () => {
  const client = mockClient([{ rows: [{ id: "opp-1" }] }, { rows: [{ event_type: "created" }] }]);
  const result = await getOpportunity(client, "tenant-a", "opp-1");
  assert.equal(result.events[0].event_type, "created");
  assert.match(client.calls[0].sql, /WHERE tenant_id=\$1 AND id=\$2/);
  assert.match(client.calls[1].sql, /WHERE tenant_id=\$1 AND opportunity_id=\$2/);
});

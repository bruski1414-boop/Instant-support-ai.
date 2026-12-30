"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {getRevenueReport,saveRevenuePeriod,validateRevenuePeriodInput}=require("./revenue-period-store");
function mock(responses){const calls=[];return {calls,async query(sql,values){calls.push({sql,values});const next=responses.shift();if(!next)throw Error("Unexpected query");if(next.error)throw next.error;return {rows:next.rows||[]};}};}
const tenantId="11111111-1111-4111-8111-111111111111";
const actorUserId="22222222-2222-4222-8222-222222222222";
const input={period:"2026-12",currency:"THB",actualRevenueMinor:6500000,achievableRevenueMinor:10000000,actualSource:"Reconciled PMS month-end report",estimateBasis:"Approved seasonal budget and sellable capacity assumptions"};
test("validates period, currency, minor units and documented sources",()=>{
 assert.equal(validateRevenuePeriodInput(input).period,"2026-12");
 assert.throws(()=>validateRevenuePeriodInput({...input,period:"2026-13"}),/YYYY-MM/);
 assert.throws(()=>validateRevenuePeriodInput({...input,currency:"THB!"}),/[Cc]urrency/);
 assert.throws(()=>validateRevenuePeriodInput({...input,actualRevenueMinor:-1}),/Actual revenue/);
 assert.throws(()=>validateRevenuePeriodInput({...input,achievableRevenueMinor:0}),/Achievable revenue/);
 assert.throws(()=>validateRevenuePeriodInput({...input,actualSource:"no"}),/finance\/PMS/);
});
test("reads only the requested tenant and month and calculates 65 percent",async()=>{
 const row={period:"2026-12",currency:"THB",actual_revenue_minor:"6500000",achievable_revenue_minor:"10000000",actual_source:input.actualSource,estimate_basis:input.estimateBasis,source_checked_at:"2026-12-30T10:00:00Z"};
 const client=mock([{rows:[row]}]);const result=await getRevenueReport(client,tenantId,"2026-12");
 assert.equal(result.progressPercent,65);assert.equal(result.gapMinor,3500000);
 assert.deepEqual(client.calls[0].values,[tenantId,"2026-12"]);
});
test("rejects invalid tenant and reporting month before querying",async()=>{\n const client=mock([]);\n await assert.rejects(()=>getRevenueReport(client,"not-a-uuid","2026-12"),/Tenant ID/);\n await assert.rejects(()=>getRevenueReport(client,tenantId,"2026-13"),/YYYY-MM/);\n assert.equal(client.calls.length,0);\n});\ntest("returns null when no monthly source record exists",async()=>{
 const client=mock([{rows:[]}]);assert.equal(await getRevenueReport(client,tenantId,"2026-12"),null);
});
test("rejects invalid actor and source-check timestamps before writing",async()=>{\n const client=mock([]);\n await assert.rejects(()=>saveRevenuePeriod(client,{tenantId,actorUserId:"bad",role:"owner",input,sourceCheckedAt:"2026-12-30T10:00:00.000Z"}),/Actor user ID/);\n await assert.rejects(()=>saveRevenuePeriod(client,{tenantId,actorUserId,role:"owner",input,sourceCheckedAt:"not-a-time"}),/UTC ISO timestamp/);\n assert.equal(client.calls.length,0);\n});\ntest("only managers can save and save writes audit in the same transaction",async()=>{
 const denied=mock([]);assert.deepEqual(await saveRevenuePeriod(denied,{tenantId:tenantId,actorUserId:actorUserId,role:"staff",input,sourceCheckedAt:"2026-12-30T10:00:00Z"}),{forbiddenRole:true});assert.equal(denied.calls.length,0);
 const row={period:"2026-12",currency:"THB",actual_revenue_minor:"6500000",achievable_revenue_minor:"10000000",actual_source:input.actualSource,estimate_basis:input.estimateBasis,source_checked_at:"2026-12-30T10:00:00Z"};
 const client=mock([{rows:[row]},{rows:[]}]);const result=await saveRevenuePeriod(client,{tenantId:tenantId,actorUserId:actorUserId,role:"owner",input,sourceCheckedAt:"2026-12-30T10:00:00.000Z"});
 assert.equal(result.report.progressPercent,65);assert.ok(result.report.recommendations.some(item=>item.id==="connect-revenue-source"));assert.match(client.calls[0].sql,/ON CONFLICT \(tenant_id,period\)/);assert.match(client.calls[1].sql,/revenue_period\.saved/);
});

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");

const root = path.join(__dirname, "..");
const workspace = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const userId = "99999999-9999-4999-8999-999999999999";
const taskId = "11111111-1111-4111-8111-111111111111";

async function startStaticServer() {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, "http://127.0.0.1").pathname;
    const files = { "/dashboard.html": ["dashboard.html", "text/html; charset=utf-8"] };
    const entry = files[pathname];
    if (!entry) return res.writeHead(404).end("Not found");
    res.writeHead(200, { "Content-Type": entry[1], "Cache-Control": "no-store" });
    res.end(fs.readFileSync(path.join(root, entry[0])));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return { server, origin: "http://127.0.0.1:" + server.address().port };
}

test("staff task dashboard creates, assigns, progresses, and completes a task safely", async t => {
  const host = await startStaticServer();
  t.after(() => new Promise(resolve => host.server.close(resolve)));
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext();
  t.after(() => context.close());
  await context.addCookies([{ name: "veyra_csrf", value: "csrf-task-test", url: host.origin }]);
  const page = await context.newPage();

  const state = { task: null, events: [], conflictOnce: true };
  const mutations = [];
  await page.route("**/api/**", async route => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const headers = request.headers();
    const payload = request.postData() ? JSON.parse(request.postData()) : {};
    let status = 200;
    let body = {};

    if (method !== "GET") mutations.push({ path: url.pathname, method, csrf: headers["x-csrf-token"], tenant: headers["x-veyra-workspace"], idempotencyKey: headers["idempotency-key"], payload });

    if (url.pathname === "/api/auth/me" && method === "GET") {
      body = { authenticated: true, user: { id: userId, email: "owner@northstar.example" }, memberships: [{ tenant_id: workspace, role: "owner" }] };
    } else if (url.pathname === "/api/workspaces" && method === "GET") {
      body = { workspaces: [{ id: workspace, name: "Northstar Hotel Demo", role: "owner" }] };
    } else if (url.pathname === "/api/health" && method === "GET") {
      body = { status: "ready", liveAIReady: true, businessKnowledgeConfigured: true, handoffConfigured: false };
    } else if (url.pathname === "/api/tasks" && method === "GET") {
      body = { tasks: state.task ? [state.task] : [], page: { limit: 20, hasMore: false, nextCursor: null } };
    } else if (url.pathname === "/api/tasks" && method === "POST") {
      assert.equal(headers["x-csrf-token"], "csrf-task-test");
      assert.equal(headers["x-veyra-workspace"], workspace);
      assert.ok(headers["idempotency-key"] && headers["idempotency-key"].length >= 32);
      state.task = { id: taskId, tenant_id: workspace, category: payload.category, title: payload.title, description: payload.description, status: "pending", priority: "normal", version: 1, assigned_to_user_id: null };
      state.events = [{ event_type: "created" }];
      status = 201;
      body = { task: state.task };
    } else if (url.pathname === "/api/tasks/" + taskId && method === "PATCH") {
      assert.equal(headers["x-csrf-token"], "csrf-task-test");
      assert.equal(headers["x-veyra-workspace"], workspace);
      if (payload.version !== state.task.version) {
        status = 409;
        body = { error: "Task changed. Refresh and try again." };
      } else if (state.conflictOnce && payload.status === "in_progress") {
        state.conflictOnce = false;
        status = 409;
        body = { error: "Simulated concurrent update. Please retry." };
      } else {
        if (payload.assignedToUserId) state.task.assigned_to_user_id = payload.assignedToUserId;
        if (payload.status) state.task.status = payload.status;
        state.task.version++;
        state.events.push({ event_type: "updated", status: state.task.status });
        body = { task: state.task };
      }
    } else if (url.pathname === "/api/knowledge" && method === "GET") body = { documents: [], role: "owner" };
    else if (url.pathname === "/api/conversations" && method === "GET") body = { conversations: [] };
    else if (url.pathname === "/api/handoffs" && method === "GET") body = { handoffs: [], delivery: "dashboard-queue-only" };
    else if (url.pathname === "/api/bookings" && method === "GET") body = { bookings: [], page: { limit: 20, hasMore: false, nextCursor: null } };
    else if (url.pathname === "/api/integrations/slack" && method === "GET") body = { configured: false, encryptionReady: true };
    else if (url.pathname === "/api/privacy/retention" && method === "GET") body = { conversationRetentionDays: 90, canManage: true };
    else if (url.pathname === "/api/widget/domains" && method === "GET") body = { origins: [], canManage: true };
    else if (url.pathname === "/api/deposit-policy" && method === "GET") body = { policy: null };
    else {
      status = 404;
      body = { error: "Unexpected test API request: " + method + " " + url.pathname };
    }
    await route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  });

  await page.goto(host.origin + "/dashboard.html");
  await page.waitForFunction(() => document.getElementById("workspaceName")?.textContent === "Northstar Hotel Demo");
  await page.locator("#taskTitle").fill("Prepare buggy pickup");
  await page.locator("#taskDescription").fill("Guest requested a pickup at reception.");
  await page.locator("#createTaskButton").click();
  await page.getByText("Prepare buggy pickup", { exact: true }).waitFor();
  await page.getByText("Task created.", { exact: true }).waitFor();

  await page.getByRole("button", { name: "Assign to me" }).click();
  await page.getByText(/Assigned to you/).waitFor();
  await page.getByText("Task assigned to you.", { exact: true }).waitFor();

  await page.getByRole("button", { name: "Start", exact: true }).click();
  await page.getByText("Simulated concurrent update. Please retry.", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Start", exact: true }).isDisabled(), false, "a conflicted action must be retryable");
  assert.equal(state.task.status, "assigned", "a rejected stale update must not change the task");

  await page.getByRole("button", { name: "Start", exact: true }).click();
  const taskList = page.locator("#taskList");
  await taskList.getByText("In progress", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Complete", exact: true }).click();
  await taskList.getByText("Completed", { exact: true }).waitFor();

  assert.equal(state.task.status, "completed");
  assert.equal(state.task.version, 4);
  assert.deepEqual(state.events.map(event => event.event_type), ["created", "updated", "updated", "updated"]);
  assert.equal(mutations.length, 5, "create, assign, conflict, retry, and complete are the only writes");
  for (const mutation of mutations) {
    assert.equal(mutation.csrf, "csrf-task-test", "every dashboard mutation must carry CSRF protection");
    assert.equal(mutation.tenant, workspace, "every dashboard mutation must be scoped to the selected workspace");
  }
});

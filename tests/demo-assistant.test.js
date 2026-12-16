const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { respond } = require("../demo-assistant");

test("demo answers only clearly labelled fictional sample facts", () => {
  const checkIn = respond("What time is check-in?");
  assert.match(checkIn.reply, /fictional demo hotel/);
  assert.match(checkIn.reply, /3:00 PM/);
  assert.equal(checkIn.needsHuman, false);

  const breakfast = respond("When is breakfast?");
  assert.match(breakfast.reply, /7:00–10:30 AM/);
  assert.match(breakfast.reply, /fictional sample/);

  const pool = respond("Can I swim?");
  assert.match(pool.reply, /7:00 AM–8:00 PM/);
});

test("operational, payment, booking and sensitive requests never pretend to complete actions", () => {
  for (const message of [
    "Can you book a room?",
    "Is a room available?",
    "How much does it cost?",
    "Please cancel my reservation",
    "I need a refund",
    "I have a food allergy",
    "Can I speak to a manager?"
  ]) {
    const result = respond(message);
    assert.equal(result.needsHuman, true, message);
    assert.match(result.reply, /cannot|must be confirmed|Please contact/i, message);
  }
});

test("potential emergencies receive an immediate real-world safety direction", () => {
  const result = respond("There is smoke in my room");
  assert.equal(result.needsHuman, true);
  assert.match(result.reply, /contact local emergency services now/);
  assert.match(result.reply, /Do not wait/);
});

test("unknown questions are not answered with invented hotel facts", () => {
  const result = respond("Does the hotel have a helicopter?");
  assert.equal(result.needsHuman, false);
  assert.match(result.reply, /will not guess/);
});

test("public landing-page demo does not send visitor questions to backend endpoints", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
  assert.match(html, /VeyraDemoAssistant/);
  assert.doesNotMatch(html, /\bfetch\s*\(|\bXMLHttpRequest\b|sendBeacon/);
  assert.match(html, /No demo question is sent to the Veyra server/);

  const server = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
  assert.match(server, /app\.get\("\/demo-assistant\.js",publicFile\("demo-assistant\.js","javascript"\)\);/);
});

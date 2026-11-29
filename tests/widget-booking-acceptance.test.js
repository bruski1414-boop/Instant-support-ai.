"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

test("guest booking widget requires explicit quote acceptance before sending a request", () => {
  const widget = fs.readFileSync(path.join(__dirname, "..", "widget.js"), "utf8");

  assert.match(widget, /var acceptance=document\.createElement\("input"\);acceptance\.type="checkbox";acceptance\.checked=false/);
  assert.match(widget, /I have reviewed this room and price, and I want to send this booking request/);
  assert.match(widget, /var ok=!!selectedQuote&&acceptance\.checked&&guestName\.input\.value\.trim\(\)\.length>0&&guestPhone\.input\.value\.trim\(\)\.length>0/);
  assert.match(widget, /if\(!selectedQuote\|\|!acceptance\.checked\|\|!guestName\.input\.value\.trim\(\)\|\|!guestPhone\.input\.value\.trim\(\)\)return/);
});

test("guest booking widget clears acceptance whenever the selected quote changes", () => {
  const widget = fs.readFileSync(path.join(__dirname, "..", "widget.js"), "utf8");

  assert.match(widget, /selectedQuote=null;requestKey=null;acceptance\.checked=false;quoteReview\.hidden=true;quoteSelect\.hidden=true/);
  assert.match(widget, /selectedQuote=data\.quotes\[0\];acceptance\.checked=false/);
  assert.match(widget, /selectedQuote=data\.quotes\.find\(function\(q\)\{return q\.quoteId===quoteSelect\.value;\}\)\|\|null;requestKey=null;acceptance\.checked=false/);
  assert.match(widget, /selectedQuote=null;acceptance\.checked=false;quoteSelect\.hidden=true;updateRequestButton\(\)/);
});


test("guest booking widget invalidates quotes when stay dates or guest count change", () => {
  const widget = fs.readFileSync(path.join(__dirname, "..", "widget.js"), "utf8");

  assert.match(widget, /var selectedQuote=null,requestKey=null,availabilityRequestId=0/);
  assert.match(widget, /function invalidateQuoteForSearchChange\(\)\{availabilityRequestId\+\+;var hadQuote=!!selectedQuote\|\|!quoteSelect\.hidden\|\|acceptance\.checked;var wasChecking=availabilityButton\.disabled;selectedQuote=null;requestKey=null;acceptance\.checked=false;quoteSelect\.hidden=true;quoteSelect\.replaceChildren\(\);updateRequestButton\(\)/);
  assert.match(widget, /\[checkIn\.input,checkOut\.input,guestCount\.input\]\.forEach/);
  assert.match(widget, /if\(requestId!==availabilityRequestId\)throw new Error\("Your stay details changed\. Check availability again\."/);
});

test("guest booking widget explains that a request is not a confirmed reservation", () => {
  const widget = fs.readFileSync(path.join(__dirname, "..", "widget.js"), "utf8");

  assert.match(widget, /not a confirmed reservation and no payment is taken here/);
  assert.match(widget, /This sends a request to the hotel, not a confirmed reservation/);
});

test("guest booking widget formats ISO currency minor units with the currency's own precision", () => {
  const widget = fs.readFileSync(path.join(__dirname, "..", "widget.js"), "utf8");

  assert.ok(widget.includes("function currencyMinorDigits(currency)"));
  assert.ok(widget.includes("resolvedOptions().maximumFractionDigits"));
  assert.ok(widget.includes("Number(minor)/Math.pow(10,digits)"));
  assert.ok(widget.includes("formatQuoteAmount(q.amountMinor,q.currency)"));
  assert.ok(!widget.includes("Number(q.amountMinor)/100"));
});

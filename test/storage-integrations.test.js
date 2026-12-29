"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { storageSourceReference } = require("../storage-integrations");

test("SharePoint knowledge source references distinguish the same file ID across sites", () => {
  assert.equal(storageSourceReference("microsoft", "file-123", "site-alpha"), "microsoft:site-alpha:file-123");
  assert.equal(storageSourceReference("microsoft", "file-123", "site-beta"), "microsoft:site-beta:file-123");
  assert.notEqual(
    storageSourceReference("microsoft", "file-123", "site-alpha"),
    storageSourceReference("microsoft", "file-123", "site-beta"),
  );
});

test("OneDrive and Google Drive source references retain their existing stable form", () => {
  assert.equal(storageSourceReference("microsoft", "file-123"), "microsoft:file-123");
  assert.equal(storageSourceReference("google", "file-123"), "google:file-123");
});

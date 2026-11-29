"use strict";

const { PmsIntegrationError } = require("./pms-integration");

function fail(code, message, status = 400) {
  throw new PmsIntegrationError(code, message, status);
}

function validDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(value + "T00:00:00.000Z");
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function normalizeRequest(input = {}) {
  const requestType = input.requestType;
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (!["cancellation", "modification"].includes(requestType) || !reason || reason.length > 2000) {
    fail("INVALID_BOOKING_CHANGE_REQUEST", "Choose cancellation or modification and provide a reason of up to 2,000 characters.");
  }
  const proposedRoomTypeId = typeof input.proposedRoomTypeId === "string" ? input.proposedRoomTypeId.trim() : "";
  const hasCheckIn = input.proposedCheckIn !== undefined && input.proposedCheckIn !== null && input.proposedCheckIn !== "";
  const hasCheckOut = input.proposedCheckOut !== undefined && input.proposedCheckOut !== null && input.proposedCheckOut !== "";
  if (requestType === "cancellation") {
    if (hasCheckIn || hasCheckOut || proposedRoomTypeId) {
      fail("INVALID_BOOKING_CHANGE_REQUEST", "Cancellation requests cannot include proposed stay changes.");
    }
    return { requestType, reason, proposedCheckIn: null, proposedCheckOut: null, proposedRoomTypeId: null };
  }
  if (!hasCheckIn && !hasCheckOut && !proposedRoomTypeId) {
    fail("INVALID_BOOKING_CHANGE_REQUEST", "A modification must include at least one proposed date or room change.");
  }
  if (hasCheckIn !== hasCheckOut || (hasCheckIn && (!validDate(input.proposedCheckIn) || !validDate(input.proposedCheckOut) || input.proposedCheckOut <= input.proposedCheckIn))) {
    fail("INVALID_BOOKING_CHANGE_REQUEST", "Provide a valid check-in and check-out date range together.");
  }
  if (proposedRoomTypeId.length > 120) {
    fail("INVALID_BOOKING_CHANGE_REQUEST", "The proposed room type is too long.");
  }
  return {
    requestType, reason,
    proposedCheckIn: hasCheckIn ? input.proposedCheckIn : null,
    proposedCheckOut: hasCheckOut ? input.proposedCheckOut : null,
    proposedRoomTypeId: proposedRoomTypeId || null,
  };
}

async function createBookingChangeRequest(db, input = {}) {
  if (!db || typeof db.connect !== "function" || !input.organizationId || !input.bookingId) {
    fail("INVALID_BOOKING_CHANGE_REQUEST", "A tenant and booking reference are required.");
  }
  const normalized = normalizeRequest(input);
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const booking = await client.query(
      "SELECT id,state FROM hotel_bookings WHERE id=$1 AND organization_id=$2 FOR UPDATE",
      [input.bookingId, input.organizationId]
    );
    if (!booking.rowCount) fail("BOOKING_NOT_FOUND", "Booking not found.", 404);
    if (booking.rows[0].state !== "confirmed") {
      fail("BOOKING_NOT_CONFIRMED", "Only a confirmed reservation can receive a cancellation or modification request.", 409);
    }
    const inserted = await client.query(
      "INSERT INTO hotel_booking_change_requests(organization_id,booking_id,request_type,reason,proposed_check_in,proposed_check_out,proposed_room_type_id,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id,booking_id,request_type,reason,proposed_check_in,proposed_check_out,proposed_room_type_id,status,created_at",
      [input.organizationId,input.bookingId,normalized.requestType,normalized.reason,normalized.proposedCheckIn,normalized.proposedCheckOut,normalized.proposedRoomTypeId,input.createdBy || null]
    );
    await client.query("COMMIT");
    return inserted.rows[0];
  } catch (error) {
    await client.query("ROLLBACK");
    if (error && error.code === "23505") fail("BOOKING_CHANGE_ALREADY_OPEN", "An open request of this type already exists for this reservation.", 409);
    throw error;
  } finally {
    client.release();
  }
}


async function reviewBookingChangeRequest(db, input = {}) {
  const status = input.status;
  const staffNote = typeof input.staffNote === "string" ? input.staffNote.trim() : "";
  if (!db || typeof db.connect !== "function" || !input.organizationId || !input.requestId || !input.reviewedBy ||
      !["reviewed", "rejected"].includes(status) || staffNote.length > 2000 || (status === "rejected" && !staffNote)) {
    fail("INVALID_BOOKING_CHANGE_REVIEW", "A valid review decision and staff identity are required; rejected requests also need a staff note.");
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const current = await client.query(
      "SELECT id,status FROM hotel_booking_change_requests WHERE id=$1 AND organization_id=$2 FOR UPDATE",
      [input.requestId, input.organizationId]
    );
    if (!current.rowCount) fail("BOOKING_CHANGE_REQUEST_NOT_FOUND", "Change request not found.", 404);
    if (current.rows[0].status !== "pending_review") {
      fail("BOOKING_CHANGE_REQUEST_ALREADY_REVIEWED", "This request is no longer awaiting review.", 409);
    }
    const updated = await client.query(
      "UPDATE hotel_booking_change_requests SET status=$3,staff_note=$4,reviewed_by=$5,reviewed_at=now(),updated_at=now() WHERE id=$1 AND organization_id=$2 AND status='pending_review' RETURNING id,booking_id,request_type,status,staff_note,reviewed_by,reviewed_at",
      [input.requestId, input.organizationId, status, staffNote, input.reviewedBy]
    );
    if (!updated.rowCount) fail("BOOKING_CHANGE_REVIEW_PERSISTENCE_FAILED", "The review decision was not saved.", 409);
    await client.query("COMMIT");
    return updated.rows[0];
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function listBookingChangeRequests(db, organizationId) {
  const result = await db.query(
    "SELECT r.id,r.booking_id,r.request_type,r.reason,r.proposed_check_in,r.proposed_check_out,r.proposed_room_type_id,r.status,r.staff_note,r.created_by,r.reviewed_by,r.created_at,r.reviewed_at,b.guest_name,b.check_in,b.check_out,b.room_type_id,b.pms_provider,b.pms_booking_id FROM hotel_booking_change_requests r JOIN hotel_bookings b ON b.id=r.booking_id AND b.organization_id=r.organization_id WHERE r.organization_id=$1 ORDER BY CASE r.status WHEN 'pending_review' THEN 0 ELSE 1 END,r.created_at DESC LIMIT 200",
    [organizationId]
  );
  return result.rows;
}

module.exports = { normalizeRequest, createBookingChangeRequest, reviewBookingChangeRequest, listBookingChangeRequests };

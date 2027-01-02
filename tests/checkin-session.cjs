const assert = require("node:assert/strict");
const test = require("node:test");
const {
  CHECKIN_STATUS,
  addCheckInParticipant,
  checkInOpen,
  closeCheckInSession,
  ensureCheckInPayload,
  getCheckInState,
  isCheckInDoc,
  lockCheckInSession,
  publicCheckInRoster,
  removeCheckInParticipant
} = require("../services/checkin-session-service");

function baseDoc() {
  const payload = ensureCheckInPayload({
    songTitle: "Room Session",
    date: "2026-12-30",
    notes: "Booth A",
    rightsScope: "composition"
  }, { ttlHours: 12, now: new Date("2026-12-30T12:00:00.000Z") });
  return {
    id: "checkin-1",
    type: "split-sheet",
    status: CHECKIN_STATUS,
    payload,
    createdAt: "2026-12-30T12:00:00.000Z",
    updatedAt: "2026-12-30T12:00:00.000Z"
  };
}

test("ensureCheckInPayload mints unguessable token and expiry", () => {
  const payload = ensureCheckInPayload({ songTitle: "A" }, {
    ttlHours: 12,
    now: new Date("2026-12-30T00:00:00.000Z")
  });
  assert.equal(payload.checkInSession, true);
  assert.ok(String(payload.checkInToken).length >= 20);
  assert.equal(payload.checkInExpiresAt, "2026-12-30T12:00:00.000Z");
});

test("check-in open/close/expiry gates", () => {
  let doc = baseDoc();
  assert.equal(isCheckInDoc(doc), true);
  assert.equal(checkInOpen(doc, { now: new Date("2026-12-30T13:00:00.000Z") }), true);
  assert.equal(checkInOpen(doc, { now: new Date("2026-12-31T00:00:01.000Z") }), false);

  doc = closeCheckInSession(doc, { now: new Date("2026-12-30T14:00:00.000Z") });
  assert.ok(doc.payload.checkInClosedAt);
  assert.equal(checkInOpen(doc, { now: new Date("2026-12-30T14:01:00.000Z") }), false);
});

test("participants can check in once and be removed before lock", () => {
  const now = new Date("2026-12-30T13:00:00.000Z");
  let doc = baseDoc();
  doc = addCheckInParticipant(doc, {
    token: doc.payload.checkInToken,
    legalName: "One",
    email: "one@example.test",
    role: "writer",
    pro: "ASCAP",
    ipi: "1"
  }, { now });
  assert.equal(getCheckInState(doc).participants.length, 1);
  assert.equal(publicCheckInRoster(doc)[0].emailHint.includes("@"), true);

  assert.throws(
    () => addCheckInParticipant(doc, {
      token: doc.payload.checkInToken,
      legalName: "One Again",
      email: "one@example.test",
      role: "writer"
    }, { now }),
    (error) => error.statusCode === 409
  );

  const id = doc.payload.checkInParticipants[0].id;
  doc = removeCheckInParticipant(doc, id);
  assert.equal(getCheckInState(doc).participants.length, 0);
});

test("lockCheckInSession validates shares and freezes check-in", () => {
  const now = new Date("2026-12-30T13:00:00.000Z");
  let doc = baseDoc();
  doc = addCheckInParticipant(doc, {
    token: doc.payload.checkInToken,
    legalName: "A",
    email: "a@example.test",
    role: "writer",
    pro: "ASCAP"
  }, { now });
  doc = addCheckInParticipant(doc, {
    token: doc.payload.checkInToken,
    legalName: "B",
    email: "b@example.test",
    role: "producer",
    pro: "BMI"
  }, { now });
  const [a, b] = doc.payload.checkInParticipants;

  assert.throws(
    () => lockCheckInSession(doc, {
      sharesByParticipantId: {
        [a.id]: { writerShare: 60, publisherShare: 60 },
        [b.id]: { writerShare: 60, publisherShare: 60 }
      },
      rightsScope: "composition",
      now,
      ensureSessionSignToken: (payload) => ({ ...payload, sessionSignToken: "tok" })
    }),
    (error) => error.statusCode === 400
  );

  const locked = lockCheckInSession(doc, {
    sharesByParticipantId: {
      [a.id]: { writerShare: 50, publisherShare: 50, masterShare: 0 },
      [b.id]: { writerShare: 50, publisherShare: 50, masterShare: 0 }
    },
    rightsScope: "composition",
    now,
    ensureSessionSignToken: (payload) => ({ ...payload, sessionSignToken: "session-token" })
  });
  assert.equal(locked.status, "pending-signatures");
  assert.ok(locked.payload.checkInLockedAt);
  assert.equal(locked.payload.contributors.length, 2);
  assert.equal(locked.payload.sessionSignToken, "session-token");
  assert.equal(checkInOpen(locked, { now: new Date("2026-12-30T13:01:00.000Z") }), false);
});

test("invalid token rejected", () => {
  const doc = baseDoc();
  assert.throws(
    () => addCheckInParticipant(doc, {
      token: "wrong-token-value-xxxxxxxxxxxxxxxxxxxx",
      legalName: "X",
      email: "x@example.test",
      role: "writer"
    }, { now: new Date("2026-12-30T13:00:00.000Z") }),
    (error) => error.statusCode === 403
  );
});

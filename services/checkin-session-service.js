const crypto = require("crypto");
const { nanoid } = require("nanoid");

const CHECKIN_TTL_HOURS_DEFAULT = 12;
const CHECKIN_STATUS = "check-in";

function hoursFromNowIso(hours, now = new Date()) {
  return new Date(now.getTime() + Number(hours) * 60 * 60 * 1000).toISOString();
}

function tokensEqual(leftValue, rightValue) {
  const left = Buffer.from(String(leftValue || ""));
  const right = Buffer.from(String(rightValue || ""));
  if (!left.length || left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function isCheckInDoc(doc) {
  return String(doc?.status || "").toLowerCase() === CHECKIN_STATUS
    || Boolean(doc?.payload?.checkInSession);
}

function getCheckInState(doc) {
  const payload = doc?.payload || {};
  return {
    token: payload.checkInToken || "",
    expiresAt: payload.checkInExpiresAt || null,
    closedAt: payload.checkInClosedAt || null,
    lockedAt: payload.checkInLockedAt || null,
    participants: Array.isArray(payload.checkInParticipants) ? payload.checkInParticipants : []
  };
}

function ensureCheckInPayload(payload = {}, {
  ttlHours = CHECKIN_TTL_HOURS_DEFAULT,
  now = new Date()
} = {}) {
  const next = { ...payload, checkInSession: true };
  if (!next.checkInToken) next.checkInToken = nanoid(32);
  if (!next.checkInExpiresAt) next.checkInExpiresAt = hoursFromNowIso(ttlHours, now);
  if (!Array.isArray(next.checkInParticipants)) next.checkInParticipants = [];
  return next;
}

function checkInOpen(doc, { now = new Date() } = {}) {
  if (!isCheckInDoc(doc)) return false;
  const state = getCheckInState(doc);
  if (state.closedAt || state.lockedAt) return false;
  if (!state.token) return false;
  if (state.expiresAt && Date.parse(state.expiresAt) <= now.getTime()) return false;
  if (String(doc.status || "").toLowerCase() === "archived") return false;
  return true;
}

function assertValidCheckInToken(doc, token, { now = new Date() } = {}) {
  const state = getCheckInState(doc);
  if (!state.token || !tokensEqual(state.token, token)) {
    const error = new Error("This check-in link is invalid.");
    error.statusCode = 403;
    throw error;
  }
  if (!checkInOpen(doc, { now })) {
    const error = new Error("This check-in session is closed or expired.");
    error.statusCode = 410;
    throw error;
  }
}

function normalizeParticipantInput(input = {}) {
  const legalName = String(input.legalName || "").trim();
  const email = String(input.email || "").trim().toLowerCase();
  const role = String(input.role || "").trim();
  const pro = String(input.pro || "").trim();
  const ipi = String(input.ipi || "").trim();
  const publisherName = String(input.publisherName || "").trim();
  const publisherIpi = String(input.publisherIpi || "").trim();
  const stageName = String(input.stageName || "").trim();
  if (!legalName || !email || !role) {
    const error = new Error("Legal name, email, and role are required to check in.");
    error.statusCode = 400;
    throw error;
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    const error = new Error("Enter a valid email address.");
    error.statusCode = 400;
    throw error;
  }
  return {
    id: nanoid(16),
    legalName,
    stageName,
    email,
    role,
    pro,
    ipi,
    publisherName,
    publisherIpi,
    checkedInAt: null
  };
}

function addCheckInParticipant(doc, input, { now = new Date() } = {}) {
  assertValidCheckInToken(doc, input.token || doc?.payload?.checkInToken, { now });
  const participant = normalizeParticipantInput(input);
  participant.checkedInAt = now.toISOString();
  const payload = { ...(doc.payload || {}) };
  const participants = Array.isArray(payload.checkInParticipants)
    ? [...payload.checkInParticipants]
    : [];
  if (participants.some((row) => String(row.email || "").toLowerCase() === participant.email)) {
    const error = new Error("That email already checked in for this session.");
    error.statusCode = 409;
    throw error;
  }
  participants.push(participant);
  payload.checkInParticipants = participants;
  return { ...doc, payload };
}

function removeCheckInParticipant(doc, participantId) {
  if (!isCheckInDoc(doc) || getCheckInState(doc).lockedAt) {
    const error = new Error("Check-in participants can only be removed before the sheet is locked.");
    error.statusCode = 409;
    throw error;
  }
  const payload = { ...(doc.payload || {}) };
  const before = Array.isArray(payload.checkInParticipants) ? payload.checkInParticipants : [];
  const next = before.filter((row) => row.id !== participantId);
  if (next.length === before.length) {
    const error = new Error("Check-in participant not found.");
    error.statusCode = 404;
    throw error;
  }
  payload.checkInParticipants = next;
  return { ...doc, payload };
}

function closeCheckInSession(doc, { now = new Date() } = {}) {
  const payload = { ...(doc.payload || {}) };
  payload.checkInClosedAt = now.toISOString();
  return { ...doc, payload };
}

function publicCheckInRoster(doc) {
  return getCheckInState(doc).participants.map((row) => ({
    id: row.id,
    legalName: row.legalName || "",
    stageName: row.stageName || "",
    role: row.role || "",
    emailHint: maskEmail(row.email),
    pro: row.pro || "",
    checkedInAt: row.checkedInAt || null
  }));
}

function maskEmail(email) {
  const value = String(email || "").trim();
  const at = value.indexOf("@");
  if (at < 1) return "";
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  const visible = local.slice(0, Math.min(2, local.length));
  return `${visible}${"*".repeat(Math.max(1, local.length - visible.length))}@${domain}`;
}

function parseShareMap(rawShares = {}) {
  const map = new Map();
  for (const [participantId, shares] of Object.entries(rawShares || {})) {
    map.set(String(participantId), {
      writerShare: Number(shares.writerShare || 0),
      publisherShare: Number(shares.publisherShare || 0),
      masterShare: Number(shares.masterShare || 0)
    });
  }
  return map;
}

function lockCheckInSession(doc, {
  sharesByParticipantId = {},
  rightsScope = "composition",
  now = new Date(),
  ensureSessionSignToken
} = {}) {
  if (!isCheckInDoc(doc)) {
    const error = new Error("Not a check-in session.");
    error.statusCode = 400;
    throw error;
  }
  if (!checkInOpen(doc, { now }) && !getCheckInState(doc).closedAt) {
    // Allow lock if still open; closed/expired sessions cannot lock.
  }
  if (getCheckInState(doc).lockedAt) {
    const error = new Error("This check-in session is already locked.");
    error.statusCode = 409;
    throw error;
  }
  if (getCheckInState(doc).closedAt || (getCheckInState(doc).expiresAt && Date.parse(getCheckInState(doc).expiresAt) <= now.getTime())) {
    const error = new Error("This check-in session is closed or expired.");
    error.statusCode = 410;
    throw error;
  }

  const participants = getCheckInState(doc).participants;
  if (participants.length < 1) {
    const error = new Error("Add at least one checked-in collaborator before locking.");
    error.statusCode = 400;
    throw error;
  }

  const shareMap = parseShareMap(sharesByParticipantId);
  const contributors = participants.map((participant) => {
    const shares = shareMap.get(participant.id) || { writerShare: 0, publisherShare: 0, masterShare: 0 };
    return {
      legalName: participant.legalName,
      stageName: participant.stageName || "",
      email: participant.email,
      role: participant.role,
      phone: "",
      address: "",
      pro: participant.pro || "",
      ipi: participant.ipi || "",
      publisherName: participant.publisherName || "",
      publisherIpi: participant.publisherIpi || "",
      writerShare: shares.writerShare,
      publisherShare: shares.publisherShare,
      masterShare: shares.masterShare,
      signatureMode: "invite",
      checkInParticipantId: participant.id
    };
  });

  const scope = String(rightsScope || doc.payload?.rightsScope || "composition");
  const totals = contributors.reduce((acc, row) => {
    acc.writer += Number(row.writerShare || 0);
    acc.publisher += Number(row.publisherShare || 0);
    acc.master += Number(row.masterShare || 0);
    return acc;
  }, { writer: 0, publisher: 0, master: 0 });
  const round = (n) => Math.round(n * 100) / 100;
  if (scope !== "master" && (round(totals.writer) !== 100 || round(totals.publisher) !== 100)) {
    const error = new Error("Writer and publisher shares must each total 100% before locking.");
    error.statusCode = 400;
    throw error;
  }
  if ((scope === "master" || scope === "composition-and-master") && round(totals.master) !== 100) {
    const error = new Error("Master shares must total 100% before locking.");
    error.statusCode = 400;
    throw error;
  }

  let payload = {
    ...(doc.payload || {}),
    rightsScope: scope,
    contributors,
    checkInLockedAt: now.toISOString(),
    collectSignaturesByInvite: true
  };
  if (typeof ensureSessionSignToken === "function") {
    payload = ensureSessionSignToken(payload);
  }

  return {
    ...doc,
    status: "pending-signatures",
    payload,
    updatedAt: now.toISOString()
  };
}

module.exports = {
  CHECKIN_STATUS,
  CHECKIN_TTL_HOURS_DEFAULT,
  addCheckInParticipant,
  assertValidCheckInToken,
  checkInOpen,
  closeCheckInSession,
  ensureCheckInPayload,
  getCheckInState,
  hoursFromNowIso,
  isCheckInDoc,
  lockCheckInSession,
  maskEmail,
  normalizeParticipantInput,
  publicCheckInRoster,
  removeCheckInParticipant,
  tokensEqual
};

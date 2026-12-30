const crypto = require("crypto");

const MUTABLE_STATUSES = new Set(["pending-signatures", "draft", "submitted"]);

function normalizeShare(value) {
  const amount = Number(value || 0);
  return Number.isFinite(amount) ? Math.round(amount * 100) / 100 : 0;
}

function contributorShareFingerprint(contributor = {}) {
  return {
    email: String(contributor.email || "").trim().toLowerCase(),
    legalName: String(contributor.legalName || "").trim().toLowerCase(),
    writerShare: normalizeShare(contributor.writerShare),
    publisherShare: normalizeShare(contributor.publisherShare),
    masterShare: normalizeShare(contributor.masterShare)
  };
}

function agreementTermsChecksum(payload = {}) {
  const contributors = Array.isArray(payload.contributors) ? payload.contributors : [];
  const terms = {
    songTitle: String(payload.songTitle || "").trim().toLowerCase(),
    rightsScope: String(payload.rightsScope || "composition").trim().toLowerCase(),
    contributors: contributors.map(contributorShareFingerprint)
  };
  return crypto.createHash("sha256").update(JSON.stringify(terms)).digest("hex");
}

function hasSignedContributor(contributors = []) {
  return contributors.some((contributor) => Boolean(contributor?.signedAt));
}

function sharesAreFrozen(payload = {}) {
  return hasSignedContributor(payload.contributors || []);
}

function isCompletedDocument(doc) {
  const status = String(doc?.status || "").toLowerCase();
  return status === "completed" || status === "archived" || Boolean(doc?.payload?.completedAt && status !== "pending-signatures" && status !== "draft");
}

function assertDocumentMutable(doc, { allowPending = true } = {}) {
  const status = String(doc?.status || "").toLowerCase();
  if (status === "completed" || status === "archived") {
    const error = new Error("This split sheet is finalized and can no longer be changed. Create a revision to alter ownership or signatures.");
    error.code = "DOCUMENT_IMMUTABLE";
    error.statusCode = 409;
    throw error;
  }
  if (!allowPending && !MUTABLE_STATUSES.has(status)) {
    const error = new Error("This split sheet cannot be modified in its current state.");
    error.code = "DOCUMENT_IMMUTABLE";
    error.statusCode = 409;
    throw error;
  }
  return true;
}

function ownershipTermsEqual(leftPayload = {}, rightPayload = {}) {
  return agreementTermsChecksum(leftPayload) === agreementTermsChecksum(rightPayload);
}

function assertOwnershipUnlockedOrUnchanged(existingPayload = {}, nextPayload = {}) {
  if (!sharesAreFrozen(existingPayload)) return true;
  if (ownershipTermsEqual(existingPayload, nextPayload)) return true;
  const error = new Error("Ownership shares are frozen after the first signature. Create a revision if the splits need to change.");
  error.code = "SHARES_FROZEN";
  error.statusCode = 409;
  throw error;
}

function assertQrJoinAllowed(payload = {}) {
  if (sharesAreFrozen(payload)) {
    const error = new Error("A contributor has already signed these terms. Ownership cannot be redistributed through QR join. Create a revision instead.");
    error.code = "SHARES_FROZEN";
    error.statusCode = 409;
    throw error;
  }
  return true;
}

function bindSignatureToAgreement(contributor, payload, extras = {}) {
  const checksum = agreementTermsChecksum(payload);
  return {
    ...contributor,
    ...extras,
    signedAgreementChecksum: checksum,
    agreementVersion: extras.agreementVersion || contributor.agreementVersion || "remote-split-v1"
  };
}

function signatureMatchesAgreement(contributor, payload) {
  if (!contributor?.signedAt) return false;
  const expected = agreementTermsChecksum(payload);
  const actual = String(contributor.signedAgreementChecksum || "").trim();
  if (!actual) return false;
  return actual === expected;
}

module.exports = {
  agreementTermsChecksum,
  assertDocumentMutable,
  assertOwnershipUnlockedOrUnchanged,
  assertQrJoinAllowed,
  bindSignatureToAgreement,
  contributorShareFingerprint,
  hasSignedContributor,
  isCompletedDocument,
  ownershipTermsEqual,
  sharesAreFrozen,
  signatureMatchesAgreement
};

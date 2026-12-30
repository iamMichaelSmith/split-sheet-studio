const crypto = require("crypto");

const MUTABLE_STATUSES = new Set(["pending-signatures", "draft", "submitted"]);

function normalizeShare(value) {
  const amount = Number(value || 0);
  return Number.isFinite(amount) ? Math.round(amount * 100) / 100 : 0;
}

/**
 * Ownership fingerprint deliberately excludes legalName.
 * Later signers may fill or correct their display name without invalidating
 * earlier signatures. Slot identity uses email when present, otherwise a
 * stable slot index so unsigned empty-name rows stay addressable.
 */
function contributorShareFingerprint(contributor = {}, index = 0) {
  const email = String(contributor.email || "").trim().toLowerCase();
  return {
    slotKey: email || `slot:${index}`,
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
    contributors: contributors.map((contributor, index) => contributorShareFingerprint(contributor, index))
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
  // Join is allowed only while nobody has signed — collect joiners first, then lock.
  if (sharesAreFrozen(payload)) {
    const error = new Error("A contributor has already signed these terms. New people cannot join through this QR code. Create a revision if ownership needs to change.");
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

/**
 * True when the stored signature still matches current ownership terms.
 * Missing checksum on a signed contributor is accepted as a pre-release record
 * (signatures captured before checksum binding shipped).
 */
function signatureMatchesAgreement(contributor, payload) {
  if (!contributor?.signedAt) return false;
  const actual = String(contributor.signedAgreementChecksum || "").trim();
  if (!actual) return true; // grandfathered pre-release signatures
  return actual === agreementTermsChecksum(payload);
}

function assertAllSignaturesMatchAgreement(payload = {}) {
  const contributors = Array.isArray(payload.contributors) ? payload.contributors : [];
  for (const contributor of contributors) {
    if (!contributor?.signedAt) continue;
    if (!signatureMatchesAgreement(contributor, payload)) {
      const error = new Error("A signature no longer matches the ownership terms. Create a revision and collect fresh signatures.");
      error.code = "SIGNATURE_TERMS_MISMATCH";
      error.statusCode = 409;
      throw error;
    }
  }
  return true;
}

function assertClientSawCurrentTerms(payload = {}, submittedChecksum = "") {
  const expected = agreementTermsChecksum(payload);
  const seen = String(submittedChecksum || "").trim();
  if (!seen) {
    const error = new Error("Reload the signing page and try again. The ownership terms must be confirmed before signing.");
    error.code = "TERMS_VERSION_REQUIRED";
    error.statusCode = 409;
    throw error;
  }
  if (seen !== expected) {
    const error = new Error("These ownership terms changed since this page was opened. Reload and review the current splits before signing.");
    error.code = "TERMS_VERSION_STALE";
    error.statusCode = 409;
    throw error;
  }
  return true;
}

module.exports = {
  agreementTermsChecksum,
  assertAllSignaturesMatchAgreement,
  assertClientSawCurrentTerms,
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

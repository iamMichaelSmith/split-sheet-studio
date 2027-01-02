const crypto = require("crypto");

const MUTABLE_STATUSES = new Set(["pending-signatures", "draft", "submitted"]);

/** Stamped on documents created or signed by this release. Absence means pre-release/legacy. */
const AGREEMENT_BINDING_VERSION = 2;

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

/**
 * Documents stamped with AGREEMENT_BINDING_VERSION use fail-closed checksum binding.
 * Anything without that stamp (in-flight pre-release data) is treated as legacy.
 * Client-supplied legacySignatureBinding flags are ignored.
 */
function isLegacyAgreementBinding(payload = {}) {
  const version = Number(payload?.agreementBindingVersion || 0);
  return !Number.isFinite(version) || version < AGREEMENT_BINDING_VERSION;
}

function stripClientLegacyBindingMarkers(payload = {}) {
  if (!payload || typeof payload !== "object") return payload;
  // Reject client attempts to force the legacy/compatibility path.
  delete payload.legacySignatureBinding;
  for (const contributor of payload.contributors || []) {
    if (!contributor || typeof contributor !== "object") continue;
    delete contributor.legacySignatureBinding;
    delete contributor._serverLegacyMigration;
    // Forged migration claims without the serverMigrated marker are discarded.
    const record = contributor.signedIdentityRecord;
    if (record && typeof record === "object" && record.serverMigrated !== true) {
      delete record.migratedFromLegacy;
      delete record.historicalTermsUnverified;
      delete record.serverMigrated;
      delete record.legacyEvidenceNote;
      delete record.agreementTermsObservedAtMigration;
    }
  }
  return payload;
}

function isServerLegacyMigratedSignature(contributor = {}) {
  const record = contributor?.signedIdentityRecord;
  return Boolean(
    contributor?.signedAt
    && record
    && record.migratedFromLegacy === true
    && record.historicalTermsUnverified === true
    && record.serverMigrated === true
  );
}

/**
 * Display-time legacy evidence. Completed pre-release sheets are never rewritten
 * just to show this: a signed row with no ownership checksum, and either a
 * server migration marker or a document that still lacks the binding stamp,
 * is treated as historical and unverified.
 */
function isDisplayLegacyUnverifiedSignature(contributor = {}, payload = {}) {
  if (!contributor?.signedAt) return false;
  if (String(contributor.signedAgreementChecksum || "").trim()) return false;
  if (isServerLegacyMigratedSignature(contributor)) return true;
  return isLegacyAgreementBinding(payload);
}

/**
 * Pre-release signatures had no ownership binding. Mark them clearly as
 * historical/unverified — do NOT invent a verified checksum match against
 * whatever terms happen to be stored now (ownership may have changed).
 */
function migrateLegacySignaturesOntoCurrentTerms(payload = {}, checksum) {
  for (const row of payload.contributors || []) {
    if (!row?.signedAt) continue;
    if (String(row.signedAgreementChecksum || "").trim()) continue;
    if (isServerLegacyMigratedSignature(row)) continue;
    row.signedIdentityRecord = {
      capturedAt: row.signedAt,
      legalName: String(row.legalName || "").trim(),
      email: String(row.email || "").trim().toLowerCase(),
      role: String(row.role || "").trim(),
      identityMethod: String(row.identityMethod || "legacy-migrated").trim(),
      // Record the terms present at migration for audit context only — not a verification claim.
      agreementTermsObservedAtMigration: checksum,
      agreementVersion: row.agreementVersion || "remote-split-v1",
      rightsScope: String(payload.rightsScope || "composition"),
      songTitle: String(payload.songTitle || "").trim(),
      agreementBindingVersion: 0,
      migratedFromLegacy: true,
      historicalTermsUnverified: true,
      serverMigrated: true,
      legacyEvidenceNote:
        "Signature collected before ownership binding existed. Historical terms at the moment of signing were not recorded and are not independently verified."
    };
    row._serverLegacyMigration = true;
    appendLegacyMigrationAudit(payload, row);
  }
}

function appendLegacyMigrationAudit(payload, contributor) {
  payload.auditTrail = Array.isArray(payload.auditTrail) ? payload.auditTrail : [];
  const email = String(contributor.email || "").trim().toLowerCase();
  const already = payload.auditTrail.some(
    (event) => event?.type === "legacy-signature-marked-unverified" && String(event.email || "").toLowerCase() === email
  );
  if (already) return;
  payload.auditTrail.push({
    type: "legacy-signature-marked-unverified",
    at: new Date().toISOString(),
    email,
    note: "Pre-release signature retained; historical ownership terms were not captured at signing."
  });
}

function stampAgreementBinding(payload = {}) {
  stripClientLegacyBindingMarkers(payload);
  const wasLegacy = isLegacyAgreementBinding(payload);
  payload.agreementBindingVersion = AGREEMENT_BINDING_VERSION;
  if (wasLegacy) {
    migrateLegacySignaturesOntoCurrentTerms(payload, agreementTermsChecksum(payload));
  }
  return payload;
}

function bindSignatureToAgreement(contributor, payload, extras = {}) {
  stampAgreementBinding(payload);
  const checksum = agreementTermsChecksum(payload);
  const identityRecord = {
    capturedAt: extras.signedAt || contributor.signedAt || new Date().toISOString(),
    legalName: String(extras.legalName || contributor.legalName || "").trim(),
    email: String(extras.email || contributor.email || "").trim().toLowerCase(),
    role: String(extras.role || contributor.role || "").trim(),
    identityMethod: String(extras.identityMethod || contributor.identityMethod || "").trim(),
    agreementTermsChecksum: checksum,
    agreementVersion: extras.agreementVersion || contributor.agreementVersion || "remote-split-v1",
    rightsScope: String(payload.rightsScope || "composition"),
    songTitle: String(payload.songTitle || "").trim(),
    agreementBindingVersion: AGREEMENT_BINDING_VERSION
  };
  return {
    ...contributor,
    ...extras,
    signedAgreementChecksum: checksum,
    agreementVersion: identityRecord.agreementVersion,
    signedIdentityRecord: identityRecord
  };
}

function allowsLegacySignatureBinding(contributor = {}, payload = {}) {
  if (isServerLegacyMigratedSignature(contributor)) return true;
  return isLegacyAgreementBinding(payload);
}

function legacySignatureEvidenceLabel(contributor = {}, payload = {}) {
  if (!isDisplayLegacyUnverifiedSignature(contributor, payload)
    && !contributor?.signedIdentityRecord?.migratedFromLegacy) {
    return null;
  }
  if (String(contributor?.signedAgreementChecksum || "").trim()) return null;
  return "Earlier signature — ownership terms at signing were not recorded and are not independently verified.";
}

/**
 * True when the stored signature still matches current ownership terms.
 * Server-migrated legacy signatures are allowed to keep in-flight sheets completable
 * but remain marked unverified (no invented verified checksum).
 */
function signatureMatchesAgreement(contributor, payload) {
  if (!contributor?.signedAt) return false;
  if (isServerLegacyMigratedSignature(contributor)) return true;
  const actual = String(contributor.signedAgreementChecksum || "").trim();
  if (!actual) return allowsLegacySignatureBinding(contributor, payload);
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
  AGREEMENT_BINDING_VERSION,
  agreementTermsChecksum,
  allowsLegacySignatureBinding,
  assertAllSignaturesMatchAgreement,
  assertClientSawCurrentTerms,
  assertDocumentMutable,
  assertOwnershipUnlockedOrUnchanged,
  assertQrJoinAllowed,
  bindSignatureToAgreement,
  contributorShareFingerprint,
  hasSignedContributor,
  isCompletedDocument,
  isLegacyAgreementBinding,
  isServerLegacyMigratedSignature,
  isDisplayLegacyUnverifiedSignature,
  legacySignatureEvidenceLabel,
  ownershipTermsEqual,
  sharesAreFrozen,
  signatureMatchesAgreement,
  stampAgreementBinding,
  stripClientLegacyBindingMarkers
};

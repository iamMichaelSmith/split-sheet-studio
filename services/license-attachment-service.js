const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { nanoid } = require("nanoid");

const DOCUMENT_TYPES = new Set(["beat_license", "producer_agreement"]);
const ALLOWED_MIME = new Set(["application/pdf", "image/png", "image/jpeg"]);
const EXT_BY_MIME = {
  "application/pdf": ".pdf",
  "image/png": ".png",
  "image/jpeg": ".jpg"
};
const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;

function detectMimeFromBuffer(buffer) {
  if (!buffer || buffer.length < 4) return "";
  if (buffer[0] === 0x25 && buffer[1] === 0x50 && buffer[2] === 0x44 && buffer[3] === 0x46) {
    return "application/pdf";
  }
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return "image/png";
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  return "";
}

function sha256Hex(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function normalizeShare(value) {
  if (value === null || value === undefined || String(value).trim() === "") return null;
  const amount = Number(value);
  if (!Number.isFinite(amount)) return null;
  return Math.round(amount * 100) / 100;
}

function normalizeMoney(value) {
  const text = String(value || "").trim();
  return text ? text.slice(0, 80) : "";
}

function normalizeText(value, max = 2000) {
  const text = String(value || "").trim();
  return text ? text.slice(0, max) : "";
}

function normalizeDocumentType(value) {
  const key = String(value || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (key === "beat" || key === "lease" || key === "beat_lease") return "beat_license";
  if (key === "producer" || key === "producer_deal") return "producer_agreement";
  return DOCUMENT_TYPES.has(key) ? key : "";
}

function normalizeExclusivity(value) {
  const key = String(value || "").trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (key === "exclusive") return "exclusive";
  if (key === "nonexclusive" || key === "nonexclusiv" || key === "nonexcl") return "nonexclusive";
  return "";
}

function documentTypeLabel(type) {
  if (type === "producer_agreement") return "Producer agreement";
  if (type === "beat_license") return "Beat license";
  return "License attachment";
}

function exclusivityLabel(value) {
  if (value === "exclusive") return "Exclusive";
  if (value === "nonexclusive") return "Nonexclusive";
  return "";
}

function rowToAttachment(row) {
  if (!row) return null;
  return {
    id: row.id,
    submissionId: row.submission_id,
    ownerUserId: row.owner_user_id || null,
    documentType: row.document_type,
    exclusivity: row.exclusivity || "",
    producerCredit: row.producer_credit || "",
    producerFee: row.producer_fee || "",
    masterParticipation: row.master_participation == null ? null : Number(row.master_participation),
    publishingAllocation: row.publishing_allocation == null ? null : Number(row.publishing_allocation),
    sampleRestrictions: row.sample_restrictions || "",
    licenseExpiration: row.license_expiration || "",
    usageRestrictions: row.usage_restrictions || "",
    originalFilename: row.original_filename || "",
    mimeType: row.mime_type || "",
    sizeBytes: Number(row.size_bytes || 0),
    storageProvider: row.storage_provider || "local",
    storagePath: row.storage_path || "",
    storageBucket: row.storage_bucket || "",
    storageRegion: row.storage_region || "",
    contentSha256: row.content_sha256 || "",
    frozenAt: row.frozen_at || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function attachmentToRow(attachment) {
  return {
    id: attachment.id,
    submissionId: attachment.submissionId,
    ownerUserId: attachment.ownerUserId || null,
    documentType: attachment.documentType,
    exclusivity: attachment.exclusivity || "",
    producerCredit: attachment.producerCredit || "",
    producerFee: attachment.producerFee || "",
    masterParticipation: attachment.masterParticipation,
    publishingAllocation: attachment.publishingAllocation,
    sampleRestrictions: attachment.sampleRestrictions || "",
    licenseExpiration: attachment.licenseExpiration || "",
    usageRestrictions: attachment.usageRestrictions || "",
    originalFilename: attachment.originalFilename || "",
    mimeType: attachment.mimeType || "",
    sizeBytes: Number(attachment.sizeBytes || 0),
    storageProvider: attachment.storageProvider || "local",
    storagePath: attachment.storagePath || "",
    storageBucket: attachment.storageBucket || "",
    storageRegion: attachment.storageRegion || "",
    contentSha256: attachment.contentSha256 || "",
    frozenAt: attachment.frozenAt || null,
    createdAt: attachment.createdAt,
    updatedAt: attachment.updatedAt
  };
}

function attachmentFingerprint(attachment = {}) {
  return {
    id: String(attachment.id || ""),
    documentType: String(attachment.documentType || ""),
    exclusivity: String(attachment.exclusivity || ""),
    producerCredit: String(attachment.producerCredit || ""),
    producerFee: String(attachment.producerFee || ""),
    masterParticipation: attachment.masterParticipation == null ? null : Number(attachment.masterParticipation),
    publishingAllocation: attachment.publishingAllocation == null ? null : Number(attachment.publishingAllocation),
    sampleRestrictions: String(attachment.sampleRestrictions || ""),
    licenseExpiration: String(attachment.licenseExpiration || ""),
    usageRestrictions: String(attachment.usageRestrictions || ""),
    contentSha256: String(attachment.contentSha256 || "")
  };
}

function licensePacketChecksum(attachments = []) {
  const list = (Array.isArray(attachments) ? attachments : [])
    .filter(Boolean)
    .map(attachmentFingerprint)
    .sort((a, b) => String(a.documentType).localeCompare(String(b.documentType)) || String(a.id).localeCompare(String(b.id)));
  return crypto.createHash("sha256").update(JSON.stringify(list)).digest("hex");
}

function assertClientSawCurrentLicensePacket(attachments = [], submittedChecksum = "") {
  const expected = licensePacketChecksum(attachments);
  const seen = String(submittedChecksum || "").trim();
  if (!seen) {
    const error = new Error("Reload the signing page and try again. Attached license terms must be confirmed before signing.");
    error.code = "LICENSE_VERSION_REQUIRED";
    error.statusCode = 409;
    throw error;
  }
  if (seen !== expected) {
    const error = new Error("The attached license or producer agreement changed since this page was opened. Reload and review the current packet before signing.");
    error.code = "LICENSE_VERSION_STALE";
    error.statusCode = 409;
    throw error;
  }
  return true;
}

function migrateSqliteSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sheet_license_attachments (
      id TEXT PRIMARY KEY,
      submission_id TEXT NOT NULL,
      owner_user_id TEXT,
      document_type TEXT NOT NULL,
      exclusivity TEXT,
      producer_credit TEXT,
      producer_fee TEXT,
      master_participation REAL,
      publishing_allocation REAL,
      sample_restrictions TEXT,
      license_expiration TEXT,
      usage_restrictions TEXT,
      original_filename TEXT,
      mime_type TEXT,
      size_bytes INTEGER,
      storage_provider TEXT,
      storage_path TEXT,
      storage_bucket TEXT,
      storage_region TEXT,
      content_sha256 TEXT,
      frozen_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  const indexes = db.prepare(`PRAGMA index_list('sheet_license_attachments')`).all();
  let hasComposite = false;
  let hasLegacySubmissionUnique = false;
  for (const index of indexes) {
    const cols = db.prepare(`PRAGMA index_info('${index.name}')`).all().map((row) => row.name);
    if (index.unique && cols.length === 2 && cols.includes("submission_id") && cols.includes("document_type")) {
      hasComposite = true;
    }
    if (index.unique && cols.length === 1 && cols[0] === "submission_id") {
      hasLegacySubmissionUnique = true;
    }
  }

  if (hasLegacySubmissionUnique || !hasComposite) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS sheet_license_attachments_v2 (
        id TEXT PRIMARY KEY,
        submission_id TEXT NOT NULL,
        owner_user_id TEXT,
        document_type TEXT NOT NULL,
        exclusivity TEXT,
        producer_credit TEXT,
        producer_fee TEXT,
        master_participation REAL,
        publishing_allocation REAL,
        sample_restrictions TEXT,
        license_expiration TEXT,
        usage_restrictions TEXT,
        original_filename TEXT,
        mime_type TEXT,
        size_bytes INTEGER,
        storage_provider TEXT,
        storage_path TEXT,
        storage_bucket TEXT,
        storage_region TEXT,
        content_sha256 TEXT,
        frozen_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(submission_id, document_type)
      );
      INSERT OR IGNORE INTO sheet_license_attachments_v2 (
        id, submission_id, owner_user_id, document_type, exclusivity, producer_credit, producer_fee,
        master_participation, publishing_allocation, sample_restrictions, license_expiration, usage_restrictions,
        original_filename, mime_type, size_bytes, storage_provider, storage_path, storage_bucket, storage_region,
        content_sha256, frozen_at, created_at, updated_at
      )
      SELECT
        id, submission_id, owner_user_id, document_type, exclusivity, producer_credit, producer_fee,
        master_participation, publishing_allocation, sample_restrictions, license_expiration, usage_restrictions,
        original_filename, mime_type, size_bytes, storage_provider, storage_path, storage_bucket, storage_region,
        content_sha256, frozen_at, created_at, updated_at
      FROM sheet_license_attachments;
      DROP TABLE sheet_license_attachments;
      ALTER TABLE sheet_license_attachments_v2 RENAME TO sheet_license_attachments;
    `);
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_sheet_license_attachments_owner
      ON sheet_license_attachments(owner_user_id);
    CREATE INDEX IF NOT EXISTS idx_sheet_license_attachments_submission
      ON sheet_license_attachments(submission_id);
  `);
}

function createSqliteAdapter(db) {
  migrateSqliteSchema(db);

  const getBySubmissionStmt = db.prepare(`
    SELECT * FROM sheet_license_attachments
    WHERE submission_id = ?
    ORDER BY document_type ASC, created_at ASC
  `);
  const getByIdStmt = db.prepare(`SELECT * FROM sheet_license_attachments WHERE id = ?`);
  const getByTypeStmt = db.prepare(`
    SELECT * FROM sheet_license_attachments
    WHERE submission_id = ? AND document_type = ?
  `);
  const upsertStmt = db.prepare(`
    INSERT INTO sheet_license_attachments (
      id, submission_id, owner_user_id, document_type, exclusivity, producer_credit, producer_fee,
      master_participation, publishing_allocation, sample_restrictions, license_expiration, usage_restrictions,
      original_filename, mime_type, size_bytes, storage_provider, storage_path, storage_bucket, storage_region,
      content_sha256, frozen_at, created_at, updated_at
    ) VALUES (
      @id, @submissionId, @ownerUserId, @documentType, @exclusivity, @producerCredit, @producerFee,
      @masterParticipation, @publishingAllocation, @sampleRestrictions, @licenseExpiration, @usageRestrictions,
      @originalFilename, @mimeType, @sizeBytes, @storageProvider, @storagePath, @storageBucket, @storageRegion,
      @contentSha256, @frozenAt, @createdAt, @updatedAt
    )
    ON CONFLICT(submission_id, document_type) DO UPDATE SET
      owner_user_id = excluded.owner_user_id,
      exclusivity = excluded.exclusivity,
      producer_credit = excluded.producer_credit,
      producer_fee = excluded.producer_fee,
      master_participation = excluded.master_participation,
      publishing_allocation = excluded.publishing_allocation,
      sample_restrictions = excluded.sample_restrictions,
      license_expiration = excluded.license_expiration,
      usage_restrictions = excluded.usage_restrictions,
      original_filename = excluded.original_filename,
      mime_type = excluded.mime_type,
      size_bytes = excluded.size_bytes,
      storage_provider = excluded.storage_provider,
      storage_path = excluded.storage_path,
      storage_bucket = excluded.storage_bucket,
      storage_region = excluded.storage_region,
      content_sha256 = excluded.content_sha256,
      frozen_at = excluded.frozen_at,
      updated_at = excluded.updated_at
  `);

  return {
    async listBySubmissionId(submissionId) {
      return getBySubmissionStmt.all(submissionId).map(rowToAttachment);
    },
    async getById(id) {
      return rowToAttachment(getByIdStmt.get(id));
    },
    async getBySubmissionAndType(submissionId, documentType) {
      return rowToAttachment(getByTypeStmt.get(submissionId, documentType));
    },
    async save(attachment) {
      upsertStmt.run(attachmentToRow(attachment));
      return rowToAttachment(getByTypeStmt.get(attachment.submissionId, attachment.documentType));
    }
  };
}

async function migratePostgresSchema(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS sheet_license_attachments (
      id TEXT PRIMARY KEY,
      submission_id TEXT NOT NULL,
      owner_user_id TEXT,
      document_type TEXT NOT NULL,
      exclusivity TEXT,
      producer_credit TEXT,
      producer_fee TEXT,
      master_participation DOUBLE PRECISION,
      publishing_allocation DOUBLE PRECISION,
      sample_restrictions TEXT,
      license_expiration TEXT,
      usage_restrictions TEXT,
      original_filename TEXT,
      mime_type TEXT,
      size_bytes INTEGER,
      storage_provider TEXT,
      storage_path TEXT,
      storage_bucket TEXT,
      storage_region TEXT,
      content_sha256 TEXT,
      frozen_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  const constraints = await pool.query(`
    SELECT c.conname, array_agg(a.attname ORDER BY k.ord) AS cols
    FROM pg_constraint c
    JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord) ON true
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
    WHERE c.conrelid = 'sheet_license_attachments'::regclass
      AND c.contype = 'u'
    GROUP BY c.conname
  `);

  for (const row of constraints.rows) {
    const cols = row.cols || [];
    if (cols.length === 1 && cols[0] === "submission_id") {
      await pool.query(`ALTER TABLE sheet_license_attachments DROP CONSTRAINT IF EXISTS ${row.conname}`);
    }
  }

  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS sheet_license_attachments_submission_type_uidx
      ON sheet_license_attachments(submission_id, document_type);
    CREATE INDEX IF NOT EXISTS idx_sheet_license_attachments_owner
      ON sheet_license_attachments(owner_user_id);
    CREATE INDEX IF NOT EXISTS idx_sheet_license_attachments_submission
      ON sheet_license_attachments(submission_id);
  `);
}

function createPostgresAdapter(pool) {
  const ready = migratePostgresSchema(pool);

  return {
    async listBySubmissionId(submissionId) {
      await ready;
      const result = await pool.query(`
        SELECT * FROM sheet_license_attachments
        WHERE submission_id = $1
        ORDER BY document_type ASC, created_at ASC
      `, [submissionId]);
      return result.rows.map(rowToAttachment);
    },
    async getById(id) {
      await ready;
      const result = await pool.query(`SELECT * FROM sheet_license_attachments WHERE id = $1`, [id]);
      return rowToAttachment(result.rows[0] || null);
    },
    async getBySubmissionAndType(submissionId, documentType) {
      await ready;
      const result = await pool.query(`
        SELECT * FROM sheet_license_attachments
        WHERE submission_id = $1 AND document_type = $2
      `, [submissionId, documentType]);
      return rowToAttachment(result.rows[0] || null);
    },
    async save(attachment) {
      await ready;
      const row = attachmentToRow(attachment);
      await pool.query(`
        INSERT INTO sheet_license_attachments (
          id, submission_id, owner_user_id, document_type, exclusivity, producer_credit, producer_fee,
          master_participation, publishing_allocation, sample_restrictions, license_expiration, usage_restrictions,
          original_filename, mime_type, size_bytes, storage_provider, storage_path, storage_bucket, storage_region,
          content_sha256, frozen_at, created_at, updated_at
        ) VALUES (
          $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23
        )
        ON CONFLICT (submission_id, document_type) DO UPDATE SET
          owner_user_id = EXCLUDED.owner_user_id,
          exclusivity = EXCLUDED.exclusivity,
          producer_credit = EXCLUDED.producer_credit,
          producer_fee = EXCLUDED.producer_fee,
          master_participation = EXCLUDED.master_participation,
          publishing_allocation = EXCLUDED.publishing_allocation,
          sample_restrictions = EXCLUDED.sample_restrictions,
          license_expiration = EXCLUDED.license_expiration,
          usage_restrictions = EXCLUDED.usage_restrictions,
          original_filename = EXCLUDED.original_filename,
          mime_type = EXCLUDED.mime_type,
          size_bytes = EXCLUDED.size_bytes,
          storage_provider = EXCLUDED.storage_provider,
          storage_path = EXCLUDED.storage_path,
          storage_bucket = EXCLUDED.storage_bucket,
          storage_region = EXCLUDED.storage_region,
          content_sha256 = EXCLUDED.content_sha256,
          frozen_at = EXCLUDED.frozen_at,
          updated_at = EXCLUDED.updated_at
      `, [
        row.id, row.submissionId, row.ownerUserId, row.documentType, row.exclusivity, row.producerCredit, row.producerFee,
        row.masterParticipation, row.publishingAllocation, row.sampleRestrictions, row.licenseExpiration, row.usageRestrictions,
        row.originalFilename, row.mimeType, row.sizeBytes, row.storageProvider, row.storagePath, row.storageBucket, row.storageRegion,
        row.contentSha256, row.frozenAt, row.createdAt, row.updatedAt
      ]);
      return this.getBySubmissionAndType(attachment.submissionId, attachment.documentType);
    }
  };
}

function parseTermsInput(input = {}) {
  const documentType = normalizeDocumentType(input.documentType || input.licenseDocumentType);
  const exclusivity = normalizeExclusivity(input.exclusivity || input.licenseExclusivity);
  const errors = [];
  if (!documentType) errors.push("Choose whether this is a beat license or producer agreement.");
  if (!exclusivity) errors.push("Choose exclusive or nonexclusive.");

  return {
    errors,
    terms: {
      documentType,
      exclusivity,
      producerCredit: normalizeText(input.producerCredit || input.licenseProducerCredit, 200),
      producerFee: normalizeMoney(input.producerFee || input.licenseProducerFee),
      masterParticipation: normalizeShare(input.masterParticipation ?? input.licenseMasterParticipation),
      publishingAllocation: normalizeShare(input.publishingAllocation ?? input.licensePublishingAllocation),
      sampleRestrictions: normalizeText(input.sampleRestrictions || input.licenseSampleRestrictions, 2000),
      licenseExpiration: normalizeText(input.licenseExpiration || input.licenseExpiresAt, 80),
      usageRestrictions: normalizeText(input.usageRestrictions || input.licenseUsageRestrictions, 2000)
    }
  };
}

function parseFileInput({ dataUrl = "", filename = "", buffer = null, mimeType = "" } = {}) {
  let fileBuffer = buffer;
  let declaredMime = String(mimeType || "").toLowerCase();

  if (!fileBuffer && dataUrl) {
    const match = String(dataUrl).trim().match(/^data:([^;]+);base64,(.+)$/i);
    if (!match) {
      const error = new Error("Upload the original license as a PDF, PNG, or JPG file.");
      error.statusCode = 400;
      error.code = "LICENSE_FILE_INVALID";
      throw error;
    }
    declaredMime = match[1].toLowerCase();
    fileBuffer = Buffer.from(match[2], "base64");
  }

  if (!fileBuffer || !Buffer.isBuffer(fileBuffer) || fileBuffer.length === 0) {
    return null;
  }
  if (fileBuffer.length > MAX_ATTACHMENT_BYTES) {
    const error = new Error("License file must be 5MB or smaller.");
    error.statusCode = 400;
    error.code = "LICENSE_FILE_TOO_LARGE";
    throw error;
  }

  const detected = detectMimeFromBuffer(fileBuffer);
  const normalizedMime = detected || (declaredMime === "image/jpg" ? "image/jpeg" : declaredMime);
  if (!ALLOWED_MIME.has(normalizedMime)) {
    const error = new Error("License file must be a PDF, PNG, or JPG.");
    error.statusCode = 400;
    error.code = "LICENSE_FILE_TYPE";
    throw error;
  }

  const safeName = String(filename || "license")
    .replace(/[/\\?%*:|"<>]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120) || `license${EXT_BY_MIME[normalizedMime]}`;

  return {
    buffer: fileBuffer,
    mimeType: normalizedMime,
    originalFilename: safeName.endsWith(EXT_BY_MIME[normalizedMime])
      ? safeName
      : `${safeName}${EXT_BY_MIME[normalizedMime]}`,
    sizeBytes: fileBuffer.length,
    contentSha256: sha256Hex(fileBuffer)
  };
}

/**
 * Parse create-form / API payloads that may include beat_license and/or producer_agreement.
 * Prefixed fields: licenseBeat*, licenseProducer* or nested licenseAttachments[].
 */
function collectAttachmentInputs(input = {}) {
  const collected = [];

  if (Array.isArray(input.licenseAttachments)) {
    for (const item of input.licenseAttachments) {
      if (!item || typeof item !== "object") continue;
      collected.push(item);
    }
  }

  // Create-form fields stay in the DOM while unchecked; only the enable flag
  // (or an explicit upload) means the owner intends to attach that document.
  const beatEnabled = String(input.licenseBeatEnabled || "").toLowerCase() === "yes"
    || Boolean(input.licenseBeatDataUrl);
  if (beatEnabled) {
    collected.push({
      documentType: "beat_license",
      exclusivity: input.licenseBeatExclusivity,
      producerCredit: input.licenseBeatProducerCredit,
      producerFee: input.licenseBeatProducerFee,
      masterParticipation: input.licenseBeatMasterParticipation,
      publishingAllocation: input.licenseBeatPublishingAllocation,
      sampleRestrictions: input.licenseBeatSampleRestrictions,
      licenseExpiration: input.licenseBeatExpiration,
      usageRestrictions: input.licenseBeatUsageRestrictions,
      dataUrl: input.licenseBeatDataUrl,
      filename: input.licenseBeatFilename
    });
  }

  const producerEnabled = String(input.licenseProducerEnabled || "").toLowerCase() === "yes"
    || Boolean(input.licenseProducerDataUrl);
  if (producerEnabled) {
    collected.push({
      documentType: "producer_agreement",
      exclusivity: input.licenseProducerExclusivity,
      producerCredit: input.licenseProducerProducerCredit || input.licenseProducerCredit,
      producerFee: input.licenseProducerProducerFee || input.licenseProducerFee,
      masterParticipation: input.licenseProducerMasterParticipation,
      publishingAllocation: input.licenseProducerPublishingAllocation,
      sampleRestrictions: input.licenseProducerSampleRestrictions,
      licenseExpiration: input.licenseProducerExpiration,
      usageRestrictions: input.licenseProducerUsageRestrictions,
      dataUrl: input.licenseProducerDataUrl,
      filename: input.licenseProducerFilename
    });
  }

  // Single-type manage form / API body (documentType + fields).
  if (!collected.length && (input.documentType || input.licenseDocumentType || input.dataUrl || input.licenseDataUrl)) {
    collected.push(input);
  }

  return collected;
}

function producerLikeContributors(contributors = []) {
  return (contributors || []).filter((contributor) => {
    const role = String(contributor.role || "").toLowerCase();
    return role.includes("producer") || role.includes("beatmaker") || role.includes("beat maker");
  });
}

function detectLicenseConflicts(terms = {}, contributors = [], { rightsScope = "composition" } = {}) {
  const flags = [];
  const producers = producerLikeContributors(contributors);
  const producerPublisherTotal = producers.reduce((sum, row) => sum + (Number(row.publisherShare) || 0), 0);
  const producerMasterTotal = producers.reduce((sum, row) => sum + (Number(row.masterShare) || 0), 0);
  const producerWriterTotal = producers.reduce((sum, row) => sum + (Number(row.writerShare) || 0), 0);
  const label = documentTypeLabel(terms.documentType);

  if (terms.publishingAllocation != null && producers.length) {
    if (Math.abs(Number(terms.publishingAllocation) - producerPublisherTotal) > 0.51) {
      flags.push({
        code: "PUBLISHING_MISMATCH",
        severity: "advisory",
        message: `${label} publishing allocation is ${terms.publishingAllocation}% but producer publisher shares on this sheet total ${producerPublisherTotal}%. Review before signing — flags do not change the splits.`
      });
    }
  } else if (terms.publishingAllocation != null && !producers.length) {
    flags.push({
      code: "PUBLISHING_NO_PRODUCER",
      severity: "advisory",
      message: `${label} lists ${terms.publishingAllocation}% publishing allocation, but no contributor role is marked as producer. Confirm who holds that share.`
    });
  }

  const includesMaster = rightsScope === "master" || rightsScope === "composition-and-master";
  if (includesMaster && terms.masterParticipation != null && producers.length) {
    if (Math.abs(Number(terms.masterParticipation) - producerMasterTotal) > 0.51) {
      flags.push({
        code: "MASTER_MISMATCH",
        severity: "advisory",
        message: `${label} master participation is ${terms.masterParticipation}% but producer master shares total ${producerMasterTotal}%. Review before signing — flags do not change the splits.`
      });
    }
  } else if (includesMaster && terms.masterParticipation != null && !producers.length) {
    flags.push({
      code: "MASTER_NO_PRODUCER",
      severity: "advisory",
      message: `${label} lists ${terms.masterParticipation}% master participation, but no contributor is marked as producer.`
    });
  }

  if (terms.exclusivity === "exclusive" && producers.length) {
    const othersWithPublishing = (contributors || []).filter((row) => {
      const role = String(row.role || "").toLowerCase();
      const isProducer = role.includes("producer") || role.includes("beatmaker") || role.includes("beat maker");
      return !isProducer && (Number(row.publisherShare) || 0) > 0;
    });
    if (othersWithPublishing.length && Number(terms.publishingAllocation) >= 99.5) {
      flags.push({
        code: "EXCLUSIVE_VS_MULTI_PUBLISHER",
        severity: "advisory",
        message: `${label} is marked exclusive with near-full publishing allocation, but other parties also have publisher shares on this sheet. Confirm that matches the deal.`
      });
    }
  }

  if (terms.producerFee && producers.length && producerWriterTotal === 0 && producerPublisherTotal === 0 && (!includesMaster || producerMasterTotal === 0)) {
    flags.push({
      code: "FEE_WITHOUT_OWNERSHIP",
      severity: "advisory",
      message: `A producer fee is recorded on the ${label.toLowerCase()} while producer ownership shares are 0%. That can be correct for a work-for-hire or buyout — confirm it intentionally.`
    });
  }

  if (terms.sampleRestrictions) {
    flags.push({
      code: "SAMPLE_RESTRICTIONS_PRESENT",
      severity: "info",
      message: `Sample restrictions are recorded on the ${label.toLowerCase()}. Make sure clearance status is understood before release.`
    });
  }

  if (terms.licenseExpiration) {
    const parsed = Date.parse(terms.licenseExpiration);
    if (Number.isFinite(parsed) && parsed < Date.now()) {
      flags.push({
        code: "LICENSE_EXPIRED",
        severity: "advisory",
        message: `${label} expiration (${terms.licenseExpiration}) appears to be in the past. Confirm the attachment still governs this release.`
      });
    }
  }

  return flags;
}

function publicAttachmentView(attachment, { conflicts = [], frozen = false, canDownload = false, canEdit = false } = {}) {
  if (!attachment) return null;
  return {
    id: attachment.id,
    submissionId: attachment.submissionId,
    documentType: attachment.documentType,
    documentTypeLabel: documentTypeLabel(attachment.documentType),
    exclusivity: attachment.exclusivity,
    exclusivityLabel: exclusivityLabel(attachment.exclusivity),
    producerCredit: attachment.producerCredit,
    producerFee: attachment.producerFee,
    masterParticipation: attachment.masterParticipation,
    publishingAllocation: attachment.publishingAllocation,
    sampleRestrictions: attachment.sampleRestrictions,
    licenseExpiration: attachment.licenseExpiration,
    usageRestrictions: attachment.usageRestrictions,
    originalFilename: attachment.originalFilename,
    mimeType: attachment.mimeType,
    sizeBytes: attachment.sizeBytes,
    hasFile: Boolean(attachment.storagePath && attachment.contentSha256),
    contentSha256: attachment.contentSha256,
    frozenAt: attachment.frozenAt,
    frozen,
    canDownload,
    canEdit,
    conflicts,
    createdAt: attachment.createdAt,
    updatedAt: attachment.updatedAt,
    downloadPath: `/split-sheet/${encodeURIComponent(attachment.submissionId)}/license/file?type=${encodeURIComponent(attachment.documentType)}`
  };
}

function termsEqual(existing, terms) {
  return existing.documentType === terms.documentType
    && existing.exclusivity === terms.exclusivity
    && existing.producerCredit === terms.producerCredit
    && existing.producerFee === terms.producerFee
    && existing.masterParticipation === terms.masterParticipation
    && existing.publishingAllocation === terms.publishingAllocation
    && existing.sampleRestrictions === terms.sampleRestrictions
    && existing.licenseExpiration === terms.licenseExpiration
    && existing.usageRestrictions === terms.usageRestrictions;
}

function createLicenseAttachmentService({
  databaseService,
  dataDir,
  storageMode = "local",
  s3Client = null,
  s3Bucket = "",
  s3Region = "",
  s3Prefix = "license-attachments",
  PutObjectCommand = null,
  GetObjectCommand = null,
  nowIso = () => new Date().toISOString()
}) {
  if (!databaseService?.client) throw new Error("databaseService is required");
  const attachmentsDir = path.join(dataDir, "license-attachments");
  fs.mkdirSync(attachmentsDir, { recursive: true });
  const prefix = String(s3Prefix || "license-attachments").replace(/^\/+/, "").replace(/\/+$/, "");
  const useS3 = String(storageMode || "local").toLowerCase() === "s3" && s3Client && s3Bucket && PutObjectCommand;

  const store = databaseService.provider === "postgres"
    ? createPostgresAdapter(databaseService.client)
    : createSqliteAdapter(databaseService.client);

  function localAbsolutePath(relativePath) {
    return path.isAbsolute(relativePath) ? relativePath : path.join(dataDir, relativePath);
  }

  function storageKeyFor(submissionId, documentType, extension) {
    return `${prefix}/split-sheet-${submissionId}-${documentType}${extension}`;
  }

  async function writeFile(submissionId, documentType, file) {
    const extension = EXT_BY_MIME[file.mimeType] || path.extname(file.originalFilename) || ".bin";
    if (useS3) {
      const key = storageKeyFor(submissionId, documentType, extension);
      await s3Client.send(new PutObjectCommand({
        Bucket: s3Bucket,
        Key: key,
        Body: file.buffer,
        ContentType: file.mimeType,
        ContentDisposition: `attachment; filename="${file.originalFilename.replace(/"/g, "")}"`
      }));
      return {
        storageProvider: "s3",
        storagePath: key,
        storageBucket: s3Bucket,
        storageRegion: s3Region || ""
      };
    }

    const relativePath = path.join(
      "license-attachments",
      `split-sheet-${submissionId}-${documentType}${extension}`
    ).replace(/\\/g, "/");
    const absolute = localAbsolutePath(relativePath);
    for (const ext of [".pdf", ".png", ".jpg", ".jpeg"]) {
      const prior = localAbsolutePath(path.join(
        "license-attachments",
        `split-sheet-${submissionId}-${documentType}${ext}`
      ));
      if (prior !== absolute && fs.existsSync(prior)) {
        try { fs.unlinkSync(prior); } catch {}
      }
    }
    fs.writeFileSync(absolute, file.buffer);
    return {
      storageProvider: "local",
      storagePath: relativePath,
      storageBucket: "",
      storageRegion: ""
    };
  }

  async function readStoredFile(attachment) {
    if (!attachment?.storagePath) return null;
    if (attachment.storageProvider === "s3") {
      if (!s3Client || !GetObjectCommand || !attachment.storageBucket) return null;
      const result = await s3Client.send(new GetObjectCommand({
        Bucket: attachment.storageBucket,
        Key: attachment.storagePath
      }));
      const chunks = [];
      for await (const chunk of result.Body) chunks.push(chunk);
      return {
        buffer: Buffer.concat(chunks),
        mimeType: attachment.mimeType || result.ContentType || "application/octet-stream",
        filename: attachment.originalFilename || "license.pdf"
      };
    }
    const absolute = localAbsolutePath(attachment.storagePath);
    if (!fs.existsSync(absolute)) return null;
    return {
      buffer: fs.readFileSync(absolute),
      mimeType: attachment.mimeType || "application/octet-stream",
      filename: attachment.originalFilename || path.basename(absolute)
    };
  }

  function documentIsFrozen(doc) {
    const status = String(doc?.status || "").toLowerCase();
    if (status === "completed" || status === "archived") return true;
    return (doc?.payload?.contributors || []).some((contributor) => Boolean(contributor?.signedAt));
  }

  function isFrozen(attachment, doc, { allowInitialCreate = false } = {}) {
    if (allowInitialCreate) return Boolean(attachment?.frozenAt);
    if (attachment?.frozenAt) return true;
    return documentIsFrozen(doc);
  }

  async function listForSubmission(submissionId) {
    return store.listBySubmissionId(submissionId);
  }

  async function getForSubmission(submissionId, documentType = "") {
    const type = normalizeDocumentType(documentType);
    if (type) return store.getBySubmissionAndType(submissionId, type);
    const list = await store.listBySubmissionId(submissionId);
    return list[0] || null;
  }

  async function freezeIfNeeded(submissionId, doc) {
    const list = await store.listBySubmissionId(submissionId);
    if (!list.length) return [];
    if (!documentIsFrozen(doc) && !list.some((row) => row.frozenAt)) return list;
    const stamp = nowIso();
    const frozen = [];
    for (const row of list) {
      if (row.frozenAt) {
        frozen.push(row);
        continue;
      }
      row.frozenAt = stamp;
      row.updatedAt = stamp;
      frozen.push(await store.save(row));
    }
    return frozen;
  }

  async function upsertForSubmission(doc, input, {
    ownerUserId = null,
    file = null,
    allowInitialCreate = false
  } = {}) {
    if (!doc?.id) {
      const error = new Error("Split sheet required.");
      error.statusCode = 400;
      throw error;
    }

    const { errors, terms } = parseTermsInput(input);
    if (errors.length) {
      const error = new Error(errors[0]);
      error.statusCode = 400;
      error.code = "LICENSE_TERMS_INVALID";
      error.details = errors;
      throw error;
    }

    const existing = await store.getBySubmissionAndType(doc.id, terms.documentType);
    const frozen = isFrozen(existing, doc, { allowInitialCreate });
    const parsedFile = file
      ? parseFileInput(file)
      : (input.dataUrl || input.licenseDataUrl
        ? parseFileInput({
          dataUrl: input.dataUrl || input.licenseDataUrl,
          filename: input.filename || input.licenseFilename || ""
        })
        : null);

    if (frozen) {
      if (parsedFile) {
        const sameHash = existing?.contentSha256 && parsedFile.contentSha256 === existing.contentSha256;
        if (!sameHash) {
          const error = new Error("This split sheet already has signatures or is finalized. Attached license files cannot be replaced. Create a revision if the license packet must change.");
          error.statusCode = 409;
          error.code = "LICENSE_FROZEN";
          throw error;
        }
      }
      if (existing) {
        if (!termsEqual(existing, terms)) {
          const error = new Error("License terms are locked after the first signature. Create a revision if the recorded license terms must change.");
          error.statusCode = 409;
          error.code = "LICENSE_FROZEN";
          throw error;
        }
        const [frozenRow] = await freezeIfNeeded(doc.id, doc);
        return store.getBySubmissionAndType(doc.id, terms.documentType) || frozenRow || existing;
      }
    }

    if (!parsedFile && !existing?.storagePath) {
      const error = new Error("Attach the original license document (PDF, PNG, or JPG).");
      error.statusCode = 400;
      error.code = "LICENSE_FILE_REQUIRED";
      throw error;
    }

    const stamp = nowIso();
    let storage = {
      storageProvider: existing?.storageProvider || "local",
      storagePath: existing?.storagePath || "",
      storageBucket: existing?.storageBucket || "",
      storageRegion: existing?.storageRegion || ""
    };
    let fileMeta = {
      originalFilename: existing?.originalFilename || "",
      mimeType: existing?.mimeType || "",
      sizeBytes: existing?.sizeBytes || 0,
      contentSha256: existing?.contentSha256 || ""
    };

    if (parsedFile) {
      storage = await writeFile(doc.id, terms.documentType, parsedFile);
      fileMeta = {
        originalFilename: parsedFile.originalFilename,
        mimeType: parsedFile.mimeType,
        sizeBytes: parsedFile.sizeBytes,
        contentSha256: parsedFile.contentSha256
      };
    }

    const attachment = {
      id: existing?.id || nanoid(12),
      submissionId: doc.id,
      ownerUserId: ownerUserId || doc.ownerUserId || existing?.ownerUserId || null,
      ...terms,
      ...fileMeta,
      ...storage,
      frozenAt: frozen ? (existing?.frozenAt || stamp) : null,
      createdAt: existing?.createdAt || stamp,
      updatedAt: stamp
    };

    return store.save(attachment);
  }

  async function upsertManyFromInput(doc, input, {
    ownerUserId = null,
    allowInitialCreate = false
  } = {}) {
    const items = collectAttachmentInputs(input);
    const saved = [];
    for (const item of items) {
      const hasSignal = Boolean(
        item.documentType
        || item.exclusivity
        || item.dataUrl
        || item.licenseDataUrl
        || item.filename
      );
      if (!hasSignal) continue;
      saved.push(await upsertForSubmission(doc, item, {
        ownerUserId,
        allowInitialCreate,
        file: item.dataUrl || item.licenseDataUrl
          ? { dataUrl: item.dataUrl || item.licenseDataUrl, filename: item.filename || item.licenseFilename || "" }
          : null
      }));
    }
    return saved;
  }

  async function copyAttachmentsToSubmission(sourceDoc, targetDoc, { ownerUserId = null } = {}) {
    if (!sourceDoc?.id || !targetDoc?.id || sourceDoc.id === targetDoc.id) return [];
    const sourceList = await store.listBySubmissionId(sourceDoc.id);
    const copied = [];
    for (const source of sourceList) {
      const file = await readStoredFile(source);
      if (!file?.buffer) continue;
      const stamp = nowIso();
      const storage = await writeFile(targetDoc.id, source.documentType, {
        buffer: file.buffer,
        mimeType: source.mimeType,
        originalFilename: source.originalFilename,
        sizeBytes: source.sizeBytes,
        contentSha256: source.contentSha256
      });
      copied.push(await store.save({
        id: nanoid(12),
        submissionId: targetDoc.id,
        ownerUserId: ownerUserId || targetDoc.ownerUserId || source.ownerUserId || null,
        documentType: source.documentType,
        exclusivity: source.exclusivity,
        producerCredit: source.producerCredit,
        producerFee: source.producerFee,
        masterParticipation: source.masterParticipation,
        publishingAllocation: source.publishingAllocation,
        sampleRestrictions: source.sampleRestrictions,
        licenseExpiration: source.licenseExpiration,
        usageRestrictions: source.usageRestrictions,
        originalFilename: source.originalFilename,
        mimeType: source.mimeType,
        sizeBytes: source.sizeBytes,
        contentSha256: source.contentSha256,
        ...storage,
        frozenAt: null,
        createdAt: stamp,
        updatedAt: stamp
      }));
    }
    return copied;
  }

  async function buildViews(doc, {
    canDownload = false,
    canEdit = false,
    forceFreeze = false
  } = {}) {
    if (!doc?.id) return [];
    let list = await store.listBySubmissionId(doc.id);
    if (!list.length) return [];
    if (forceFreeze || documentIsFrozen(doc)) {
      list = await freezeIfNeeded(doc.id, doc);
    }
    const frozen = documentIsFrozen(doc) || list.some((row) => row.frozenAt);
    return list.map((attachment) => publicAttachmentView(attachment, {
      conflicts: detectLicenseConflicts(attachment, doc.payload?.contributors || [], {
        rightsScope: doc.payload?.rightsScope || "composition"
      }),
      frozen,
      canDownload,
      canEdit: canEdit && !frozen
    }));
  }

  async function buildView(doc, options = {}) {
    const views = await buildViews(doc, options);
    return views[0] || null;
  }

  function prefillFromAttachments(attachments = []) {
    const byType = Object.fromEntries((attachments || []).map((row) => [row.documentType, row]));
    return {
      licenseBeat: byType.beat_license ? {
        enabled: true,
        exclusivity: byType.beat_license.exclusivity,
        producerCredit: byType.beat_license.producerCredit,
        producerFee: byType.beat_license.producerFee,
        masterParticipation: byType.beat_license.masterParticipation,
        publishingAllocation: byType.beat_license.publishingAllocation,
        sampleRestrictions: byType.beat_license.sampleRestrictions,
        licenseExpiration: byType.beat_license.licenseExpiration,
        usageRestrictions: byType.beat_license.usageRestrictions,
        originalFilename: byType.beat_license.originalFilename
      } : null,
      licenseProducer: byType.producer_agreement ? {
        enabled: true,
        exclusivity: byType.producer_agreement.exclusivity,
        producerCredit: byType.producer_agreement.producerCredit,
        producerFee: byType.producer_agreement.producerFee,
        masterParticipation: byType.producer_agreement.masterParticipation,
        publishingAllocation: byType.producer_agreement.publishingAllocation,
        sampleRestrictions: byType.producer_agreement.sampleRestrictions,
        licenseExpiration: byType.producer_agreement.licenseExpiration,
        usageRestrictions: byType.producer_agreement.usageRestrictions,
        originalFilename: byType.producer_agreement.originalFilename
      } : null
    };
  }

  return {
    MAX_ATTACHMENT_BYTES,
    ALLOWED_MIME,
    DOCUMENT_TYPES,
    detectMimeFromBuffer,
    detectLicenseConflicts,
    parseTermsInput,
    parseFileInput,
    collectAttachmentInputs,
    publicAttachmentView,
    documentTypeLabel,
    exclusivityLabel,
    licensePacketChecksum,
    assertClientSawCurrentLicensePacket,
    isFrozen,
    documentIsFrozen,
    listForSubmission,
    getForSubmission,
    upsertForSubmission,
    upsertManyFromInput,
    copyAttachmentsToSubmission,
    freezeIfNeeded,
    readStoredFile,
    buildView,
    buildViews,
    prefillFromAttachments
  };
}

module.exports = {
  MAX_ATTACHMENT_BYTES,
  ALLOWED_MIME,
  DOCUMENT_TYPES,
  createLicenseAttachmentService,
  detectLicenseConflicts,
  detectMimeFromBuffer,
  documentTypeLabel,
  exclusivityLabel,
  parseFileInput,
  parseTermsInput,
  collectAttachmentInputs,
  publicAttachmentView,
  licensePacketChecksum,
  assertClientSawCurrentLicensePacket,
  sha256Hex
};

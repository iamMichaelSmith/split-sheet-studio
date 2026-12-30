const { nanoid } = require("nanoid");
const crypto = require("crypto");

const PASSPORT_FIELD_KEYS = [
  "legalName",
  "stageName",
  "email",
  "pro",
  "ipi",
  "publisherName",
  "publisherIpi",
  "managementContact",
  "preferredCredits",
  "phone",
  "address",
  "role"
];

const SHAREABLE_FIELD_KEYS = PASSPORT_FIELD_KEYS.filter((key) => key !== "email");

/** Checked by default on share UI. Sensitive contact fields stay opt-in. */
const DEFAULT_CHECKED_SHARE_FIELDS = [
  "legalName",
  "stageName",
  "role",
  "pro",
  "ipi",
  "publisherName",
  "publisherIpi",
  "preferredCredits"
];

const SENSITIVE_SHARE_FIELDS = ["phone", "address", "managementContact"];

/** Contributor extras kept on the sheet but not collected by the basic sign form. */
const PASSPORT_EXTRA_FIELDS = ["managementContact", "preferredCredits"];

function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase();
}

function nowIso() {
  return new Date().toISOString();
}

function normalizePassport(input = {}) {
  return {
    legalName: String(input.legalName || "").trim(),
    stageName: String(input.stageName || "").trim(),
    email: String(input.email || "").trim(),
    pro: String(input.pro || "").trim(),
    ipi: String(input.ipi || "").trim(),
    publisherName: String(input.publisherName || "").trim(),
    publisherIpi: String(input.publisherIpi || "").trim(),
    managementContact: String(input.managementContact || "").trim(),
    preferredCredits: String(input.preferredCredits || "").trim(),
    phone: String(input.phone || "").trim(),
    address: String(input.address || "").trim(),
    role: String(input.role || "").trim()
  };
}

function rowToPassport(row) {
  if (!row) return null;
  return {
    id: row.id,
    ownerUserId: row.owner_user_id,
    normalizedEmail: row.normalized_email || "",
    legalName: row.legal_name || "",
    stageName: row.stage_name || "",
    email: row.email || "",
    pro: row.pro || "",
    ipi: row.ipi || "",
    publisherName: row.publisher_name || "",
    publisherIpi: row.publisher_ipi || "",
    managementContact: row.management_contact || "",
    preferredCredits: row.preferred_credits || "",
    phone: row.phone || "",
    address: row.address || "",
    role: row.role || "",
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function rowToShareGrant(row) {
  if (!row) return null;
  let sharedFields = [];
  try {
    sharedFields = JSON.parse(row.shared_fields_json || "[]");
  } catch {
    sharedFields = [];
  }
  if (!Array.isArray(sharedFields)) sharedFields = [];
  return {
    id: row.id,
    passportId: row.passport_id,
    ownerUserId: row.owner_user_id,
    submissionId: row.submission_id,
    recipientOwnerUserId: row.recipient_owner_user_id || null,
    sharedFields: sharedFields.filter((key) => SHAREABLE_FIELD_KEYS.includes(key) || key === "email"),
    approvedAt: row.approved_at,
    createdAt: row.created_at
  };
}

function passportParams({ id = nanoid(12), ownerUserId, passport }) {
  const normalized = normalizePassport(passport);
  const timestamp = nowIso();
  return {
    id,
    ownerUserId,
    normalizedEmail: normalizeEmail(normalized.email),
    legalName: normalized.legalName,
    stageName: normalized.stageName,
    email: normalized.email,
    pro: normalized.pro,
    ipi: normalized.ipi,
    publisherName: normalized.publisherName,
    publisherIpi: normalized.publisherIpi,
    managementContact: normalized.managementContact,
    preferredCredits: normalized.preferredCredits,
    phone: normalized.phone,
    address: normalized.address,
    role: normalized.role,
    createdAt: timestamp,
    updatedAt: timestamp
  };
}

function sanitizeSharedFieldKeys(keys = []) {
  const requested = Array.isArray(keys) ? keys : [keys];
  const unique = [...new Set(requested.map((key) => String(key || "").trim()).filter(Boolean))];
  return unique.filter((key) => SHAREABLE_FIELD_KEYS.includes(key) || key === "email");
}

function pickSharedFields(passport, fieldKeys = []) {
  const keys = sanitizeSharedFieldKeys(fieldKeys);
  const shared = {};
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(passport, key)) {
      shared[key] = passport[key];
    }
  }
  return shared;
}

/**
 * Constant-time existence probe used only for owner-authenticated flows.
 * Never expose the boolean result of an email probe to other parties.
 */
function emailsMatchConstantTime(left, right) {
  const a = Buffer.from(normalizeEmail(left));
  const b = Buffer.from(normalizeEmail(right));
  if (a.length !== b.length) {
    crypto.timingSafeEqual(a, a);
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

function createSqliteAdapter(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS artist_passports (
      id TEXT PRIMARY KEY,
      owner_user_id TEXT NOT NULL UNIQUE,
      normalized_email TEXT NOT NULL UNIQUE,
      legal_name TEXT,
      stage_name TEXT,
      email TEXT,
      pro TEXT,
      ipi TEXT,
      publisher_name TEXT,
      publisher_ipi TEXT,
      management_contact TEXT,
      preferred_credits TEXT,
      phone TEXT,
      address TEXT,
      role TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_artist_passports_owner ON artist_passports(owner_user_id);
    CREATE INDEX IF NOT EXISTS idx_artist_passports_email ON artist_passports(normalized_email);

    CREATE TABLE IF NOT EXISTS passport_share_grants (
      id TEXT PRIMARY KEY,
      passport_id TEXT NOT NULL,
      owner_user_id TEXT NOT NULL,
      submission_id TEXT NOT NULL,
      recipient_owner_user_id TEXT,
      shared_fields_json TEXT NOT NULL,
      approved_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_passport_share_grants_owner ON passport_share_grants(owner_user_id);
    CREATE INDEX IF NOT EXISTS idx_passport_share_grants_submission ON passport_share_grants(submission_id);
  `);

  const getByOwnerStmt = db.prepare(`SELECT * FROM artist_passports WHERE owner_user_id = ?`);
  const getByIdStmt = db.prepare(`SELECT * FROM artist_passports WHERE id = ? AND owner_user_id = ?`);
  const deleteStmt = db.prepare(`DELETE FROM artist_passports WHERE owner_user_id = ?`);
  const upsertStmt = db.prepare(`
    INSERT INTO artist_passports (
      id, owner_user_id, normalized_email, legal_name, stage_name, email, pro, ipi,
      publisher_name, publisher_ipi, management_contact, preferred_credits, phone, address, role,
      created_at, updated_at
    )
    VALUES (
      @id, @ownerUserId, @normalizedEmail, @legalName, @stageName, @email, @pro, @ipi,
      @publisherName, @publisherIpi, @managementContact, @preferredCredits, @phone, @address, @role,
      @createdAt, @updatedAt
    )
    ON CONFLICT(owner_user_id) DO UPDATE SET
      normalized_email = excluded.normalized_email,
      legal_name = excluded.legal_name,
      stage_name = excluded.stage_name,
      email = excluded.email,
      pro = excluded.pro,
      ipi = excluded.ipi,
      publisher_name = excluded.publisher_name,
      publisher_ipi = excluded.publisher_ipi,
      management_contact = excluded.management_contact,
      preferred_credits = excluded.preferred_credits,
      phone = excluded.phone,
      address = excluded.address,
      role = excluded.role,
      updated_at = excluded.updated_at
  `);
  const insertShareStmt = db.prepare(`
    INSERT INTO passport_share_grants (
      id, passport_id, owner_user_id, submission_id, recipient_owner_user_id,
      shared_fields_json, approved_at, created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const listSharesStmt = db.prepare(`
    SELECT * FROM passport_share_grants
    WHERE owner_user_id = ?
    ORDER BY approved_at DESC
  `);
  const getShareForSubmissionStmt = db.prepare(`
    SELECT * FROM passport_share_grants
    WHERE owner_user_id = ? AND submission_id = ?
    ORDER BY approved_at DESC
    LIMIT 1
  `);
  // Intentionally unused outside owner flows — kept private so email probes stay owner-scoped.
  const emailExistsStmt = db.prepare(`SELECT 1 AS present FROM artist_passports WHERE normalized_email = ? LIMIT 1`);

  return {
    async getByOwnerUserId(ownerUserId) {
      return rowToPassport(getByOwnerStmt.get(ownerUserId));
    },
    async getOwnedPassport(ownerUserId, id) {
      return rowToPassport(getByIdStmt.get(id, ownerUserId));
    },
    async upsertPassport(input) {
      const existing = getByOwnerStmt.get(input.ownerUserId);
      const params = passportParams({
        id: existing?.id,
        ownerUserId: input.ownerUserId,
        passport: input.passport
      });
      if (existing) {
        params.createdAt = existing.created_at;
      }
      if (!params.ownerUserId || !params.normalizedEmail) return null;
      upsertStmt.run(params);
      return rowToPassport(getByOwnerStmt.get(params.ownerUserId));
    },
    async deletePassport(ownerUserId) {
      return deleteStmt.run(ownerUserId).changes > 0;
    },
    async createShareGrant(input) {
      const id = nanoid(12);
      const approvedAt = nowIso();
      const sharedFields = sanitizeSharedFieldKeys(input.sharedFields);
      insertShareStmt.run(
        id,
        input.passportId,
        input.ownerUserId,
        input.submissionId,
        input.recipientOwnerUserId || null,
        JSON.stringify(sharedFields),
        approvedAt,
        approvedAt
      );
      return rowToShareGrant(getShareForSubmissionStmt.get(input.ownerUserId, input.submissionId));
    },
    async listShareGrants(ownerUserId) {
      return listSharesStmt.all(ownerUserId).map(rowToShareGrant);
    },
    async latestShareForSubmission(ownerUserId, submissionId) {
      return rowToShareGrant(getShareForSubmissionStmt.get(ownerUserId, submissionId));
    },
    async ownerEmailExists(normalizedEmail) {
      // Private helper for owner-only confirmation. Do not wire to public routes.
      return Boolean(emailExistsStmt.get(normalizeEmail(normalizedEmail)));
    }
  };
}

function createPostgresAdapter(pool) {
  const ready = (async () => {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS artist_passports (
        id TEXT PRIMARY KEY,
        owner_user_id TEXT NOT NULL UNIQUE,
        normalized_email TEXT NOT NULL UNIQUE,
        legal_name TEXT,
        stage_name TEXT,
        email TEXT,
        pro TEXT,
        ipi TEXT,
        publisher_name TEXT,
        publisher_ipi TEXT,
        management_contact TEXT,
        preferred_credits TEXT,
        phone TEXT,
        address TEXT,
        role TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_artist_passports_owner ON artist_passports(owner_user_id);
      CREATE INDEX IF NOT EXISTS idx_artist_passports_email ON artist_passports(normalized_email);

      CREATE TABLE IF NOT EXISTS passport_share_grants (
        id TEXT PRIMARY KEY,
        passport_id TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        submission_id TEXT NOT NULL,
        recipient_owner_user_id TEXT,
        shared_fields_json TEXT NOT NULL,
        approved_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_passport_share_grants_owner ON passport_share_grants(owner_user_id);
      CREATE INDEX IF NOT EXISTS idx_passport_share_grants_submission ON passport_share_grants(submission_id);
    `);
  })();

  return {
    async getByOwnerUserId(ownerUserId) {
      await ready;
      const result = await pool.query(`SELECT * FROM artist_passports WHERE owner_user_id = $1`, [ownerUserId]);
      return rowToPassport(result.rows[0]);
    },
    async getOwnedPassport(ownerUserId, id) {
      await ready;
      const result = await pool.query(
        `SELECT * FROM artist_passports WHERE id = $1 AND owner_user_id = $2`,
        [id, ownerUserId]
      );
      return rowToPassport(result.rows[0]);
    },
    async upsertPassport(input) {
      await ready;
      const existingResult = await pool.query(
        `SELECT * FROM artist_passports WHERE owner_user_id = $1`,
        [input.ownerUserId]
      );
      const existing = existingResult.rows[0];
      const params = passportParams({
        id: existing?.id,
        ownerUserId: input.ownerUserId,
        passport: input.passport
      });
      if (existing) params.createdAt = existing.created_at;
      if (!params.ownerUserId || !params.normalizedEmail) return null;
      const result = await pool.query(`
        INSERT INTO artist_passports (
          id, owner_user_id, normalized_email, legal_name, stage_name, email, pro, ipi,
          publisher_name, publisher_ipi, management_contact, preferred_credits, phone, address, role,
          created_at, updated_at
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
        ON CONFLICT(owner_user_id) DO UPDATE SET
          normalized_email = excluded.normalized_email,
          legal_name = excluded.legal_name,
          stage_name = excluded.stage_name,
          email = excluded.email,
          pro = excluded.pro,
          ipi = excluded.ipi,
          publisher_name = excluded.publisher_name,
          publisher_ipi = excluded.publisher_ipi,
          management_contact = excluded.management_contact,
          preferred_credits = excluded.preferred_credits,
          phone = excluded.phone,
          address = excluded.address,
          role = excluded.role,
          updated_at = excluded.updated_at
        RETURNING *
      `, [
        params.id, params.ownerUserId, params.normalizedEmail, params.legalName, params.stageName,
        params.email, params.pro, params.ipi, params.publisherName, params.publisherIpi,
        params.managementContact, params.preferredCredits, params.phone, params.address, params.role,
        params.createdAt, params.updatedAt
      ]);
      return rowToPassport(result.rows[0]);
    },
    async deletePassport(ownerUserId) {
      await ready;
      const result = await pool.query(`DELETE FROM artist_passports WHERE owner_user_id = $1`, [ownerUserId]);
      return result.rowCount > 0;
    },
    async createShareGrant(input) {
      await ready;
      const id = nanoid(12);
      const approvedAt = nowIso();
      const sharedFields = sanitizeSharedFieldKeys(input.sharedFields);
      await pool.query(`
        INSERT INTO passport_share_grants (
          id, passport_id, owner_user_id, submission_id, recipient_owner_user_id,
          shared_fields_json, approved_at, created_at
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
      `, [
        id,
        input.passportId,
        input.ownerUserId,
        input.submissionId,
        input.recipientOwnerUserId || null,
        JSON.stringify(sharedFields),
        approvedAt,
        approvedAt
      ]);
      const result = await pool.query(`
        SELECT * FROM passport_share_grants
        WHERE owner_user_id = $1 AND submission_id = $2
        ORDER BY approved_at DESC
        LIMIT 1
      `, [input.ownerUserId, input.submissionId]);
      return rowToShareGrant(result.rows[0]);
    },
    async listShareGrants(ownerUserId) {
      await ready;
      const result = await pool.query(`
        SELECT * FROM passport_share_grants
        WHERE owner_user_id = $1
        ORDER BY approved_at DESC
      `, [ownerUserId]);
      return result.rows.map(rowToShareGrant);
    },
    async latestShareForSubmission(ownerUserId, submissionId) {
      await ready;
      const result = await pool.query(`
        SELECT * FROM passport_share_grants
        WHERE owner_user_id = $1 AND submission_id = $2
        ORDER BY approved_at DESC
        LIMIT 1
      `, [ownerUserId, submissionId]);
      return rowToShareGrant(result.rows[0]);
    },
    async ownerEmailExists(normalizedEmail) {
      await ready;
      const result = await pool.query(
        `SELECT 1 AS present FROM artist_passports WHERE normalized_email = $1 LIMIT 1`,
        [normalizeEmail(normalizedEmail)]
      );
      return Boolean(result.rows[0]);
    }
  };
}

function createPassportService({ db, provider = "sqlite" }) {
  if (!db) throw new Error("db is required");
  const adapter = provider === "postgres" ? createPostgresAdapter(db) : createSqliteAdapter(db);

  return {
    fieldKeys: PASSPORT_FIELD_KEYS,
    shareableFieldKeys: SHAREABLE_FIELD_KEYS,
    normalizePassport,
    pickSharedFields,
    sanitizeSharedFieldKeys,
    emailsMatchConstantTime,

    getOwnedPassport(ownerUserId) {
      if (!ownerUserId) return null;
      return adapter.getByOwnerUserId(ownerUserId);
    },

    /**
     * Public-safe email probe: always returns the same shape and never reveals existence.
     * Studios and other parties must not learn whether a passport exists for an email.
     */
    async publicEmailLookup(_email) {
      return { available: false, reason: "passport_lookup_not_permitted" };
    },

    async upsertOwnedPassport({ ownerUserId, verifiedEmail, passport, merge = false }) {
      if (!ownerUserId || !verifiedEmail) return null;
      const incoming = normalizePassport({
        ...passport,
        email: verifiedEmail
      });
      if (!normalizeEmail(incoming.email)) return null;
      if (!emailsMatchConstantTime(incoming.email, verifiedEmail)) return null;
      let next = incoming;
      if (merge) {
        const existing = await adapter.getByOwnerUserId(ownerUserId);
        if (existing) {
          next = normalizePassport({
            ...existing,
            ...Object.fromEntries(
              Object.entries(incoming).map(([key, value]) => {
                if (key === "email") return [key, verifiedEmail];
                const text = String(value || "").trim();
                return [key, text ? text : existing[key]];
              })
            ),
            email: verifiedEmail
          });
        }
      }
      return adapter.upsertPassport({
        ownerUserId,
        passport: next
      });
    },

    deleteOwnedPassport(ownerUserId) {
      if (!ownerUserId) return false;
      return adapter.deletePassport(ownerUserId);
    },

    /**
     * Prepare a share payload without writing a grant. Call recordShareGrant only after
     * the contributor slot update succeeds.
     */
    async prepareShare({ ownerUserId, sharedFields }) {
      if (!ownerUserId) return null;
      const passport = await adapter.getByOwnerUserId(ownerUserId);
      if (!passport) return null;
      const keys = sanitizeSharedFieldKeys(sharedFields);
      if (!keys.length) {
        const error = new Error("Select at least one detail to share for this session.");
        error.statusCode = 400;
        throw error;
      }
      return {
        passport,
        sharedFields: keys,
        sharedProfile: pickSharedFields(passport, keys)
      };
    },

    async recordShareGrant({ ownerUserId, submissionId, recipientOwnerUserId, sharedFields, passportId }) {
      if (!ownerUserId || !submissionId || !passportId) return null;
      return adapter.createShareGrant({
        passportId,
        ownerUserId,
        submissionId,
        recipientOwnerUserId: recipientOwnerUserId || null,
        sharedFields: sanitizeSharedFieldKeys(sharedFields)
      });
    },

    async approveShare({ ownerUserId, submissionId, recipientOwnerUserId, sharedFields }) {
      const prepared = await this.prepareShare({ ownerUserId, sharedFields });
      if (!prepared) return null;
      const grant = await this.recordShareGrant({
        ownerUserId,
        submissionId,
        recipientOwnerUserId,
        sharedFields: prepared.sharedFields,
        passportId: prepared.passport.id
      });
      return {
        grant,
        sharedProfile: prepared.sharedProfile,
        sharedFields: prepared.sharedFields
      };
    },

    applyShareToContributor(contributor = {}, { sharedProfile = {}, sharedFields = [] } = {}) {
      const next = { ...contributor };
      const selected = sanitizeSharedFieldKeys(sharedFields);
      const previouslyShared = Array.isArray(contributor.passportSharedFields)
        ? sanitizeSharedFieldKeys(contributor.passportSharedFields)
        : [];
      for (const key of SHAREABLE_FIELD_KEYS) {
        if (selected.includes(key)) {
          next[key] = sharedProfile[key] ?? "";
        } else if (previouslyShared.includes(key)) {
          // Unchecked fields remove anything previously applied from a passport share.
          next[key] = "";
        }
      }
      next.passportSharedFields = selected;
      next.passportShareApprovedAt = nowIso();
      return next;
    },

    preservePassportExtras(contributor = {}, profileInput = {}) {
      const next = { ...contributor, ...profileInput };
      for (const key of PASSPORT_EXTRA_FIELDS) {
        if (!Object.prototype.hasOwnProperty.call(profileInput, key)) {
          next[key] = contributor[key] || "";
        }
      }
      if (Array.isArray(contributor.passportSharedFields)) {
        next.passportSharedFields = contributor.passportSharedFields;
      }
      if (contributor.passportShareApprovedAt) {
        next.passportShareApprovedAt = contributor.passportShareApprovedAt;
      }
      return next;
    },

    listOwnedShares(ownerUserId) {
      if (!ownerUserId) return [];
      return adapter.listShareGrants(ownerUserId);
    },

    latestOwnedShareForSubmission(ownerUserId, submissionId) {
      if (!ownerUserId || !submissionId) return null;
      return adapter.latestShareForSubmission(ownerUserId, submissionId);
    }
  };
}

module.exports = {
  PASSPORT_FIELD_KEYS,
  SHAREABLE_FIELD_KEYS,
  DEFAULT_CHECKED_SHARE_FIELDS,
  SENSITIVE_SHARE_FIELDS,
  PASSPORT_EXTRA_FIELDS,
  createPassportService,
  normalizePassport,
  pickSharedFields,
  sanitizeSharedFieldKeys,
  emailsMatchConstantTime
};

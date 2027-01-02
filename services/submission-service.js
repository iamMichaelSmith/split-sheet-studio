const fs = require("fs");
const path = require("path");
const { nanoid } = require("nanoid");

function parseJson(value, fallback) {
  try {
    return value ? JSON.parse(value) : fallback;
  } catch {
    return fallback;
  }
}

function syncCheckInColumns(submission = {}) {
  const payload = submission.payload || {};
  return {
    checkInToken: payload.checkInToken || submission.checkInToken || null,
    checkInExpiresAt: payload.checkInExpiresAt || submission.checkInExpiresAt || null,
    checkInClosedAt: payload.checkInClosedAt || submission.checkInClosedAt || null
  };
}

function rowToSubmission(row) {
  if (!row) return null;
  return {
    id: row.id,
    type: row.type,
    status: row.status,
    ownerUserId: row.owner_user_id || null,
    ownerEmail: row.owner_email || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ip: row.ip || "",
    userAgent: row.user_agent || "",
    lastReminderRun: parseJson(row.last_reminder_run_json, null),
    checkInToken: row.checkin_token || null,
    checkInExpiresAt: row.checkin_expires_at || null,
    checkInClosedAt: row.checkin_closed_at || null,
    payload: parseJson(row.payload_json, {})
  };
}

function submissionToRow(submission) {
  const checkIn = syncCheckInColumns(submission);
  return {
    id: submission.id,
    type: submission.type,
    status: submission.status,
    ownerUserId: submission.ownerUserId || null,
    ownerEmail: submission.ownerEmail || null,
    createdAt: submission.createdAt,
    updatedAt: submission.updatedAt,
    ip: submission.ip || "",
    userAgent: submission.userAgent || "",
    lastReminderRunJson: submission.lastReminderRun ? JSON.stringify(submission.lastReminderRun) : null,
    checkInToken: checkIn.checkInToken,
    checkInExpiresAt: checkIn.checkInExpiresAt,
    checkInClosedAt: checkIn.checkInClosedAt,
    payloadJson: JSON.stringify(submission.payload || {})
  };
}

function createSqliteAdapter(db) {
  let sqliteTxChain = Promise.resolve();
  db.exec(`
    CREATE TABLE IF NOT EXISTS submissions (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      owner_user_id TEXT,
      owner_email TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      ip TEXT,
      user_agent TEXT,
      last_reminder_run_json TEXT,
      payload_json TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_submissions_type ON submissions(type);
    CREATE INDEX IF NOT EXISTS idx_submissions_status ON submissions(status);
    CREATE INDEX IF NOT EXISTS idx_submissions_owner_user_id ON submissions(owner_user_id);
    CREATE INDEX IF NOT EXISTS idx_submissions_created_at ON submissions(created_at);
    CREATE INDEX IF NOT EXISTS idx_submissions_updated_at ON submissions(updated_at);
  `);

  // Additive check-in lookup columns (payload remains source of truth for participants).
  const sqliteColumns = new Set(db.prepare(`PRAGMA table_info(submissions)`).all().map((row) => row.name));
  for (const column of ["checkin_token", "checkin_expires_at", "checkin_closed_at"]) {
    if (!sqliteColumns.has(column)) {
      db.exec(`ALTER TABLE submissions ADD COLUMN ${column} TEXT`);
    }
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_submissions_checkin_token ON submissions(checkin_token)`);

  const getByIdStmt = db.prepare(`SELECT * FROM submissions WHERE id = ?`);
  const deleteByIdStmt = db.prepare(`DELETE FROM submissions WHERE id = ?`);
  const upsertStmt = db.prepare(`
    INSERT INTO submissions (
      id, type, status, owner_user_id, owner_email,
      created_at, updated_at, ip, user_agent, last_reminder_run_json, payload_json,
      checkin_token, checkin_expires_at, checkin_closed_at
    )
    VALUES (
      @id, @type, @status, @ownerUserId, @ownerEmail,
      @createdAt, @updatedAt, @ip, @userAgent, @lastReminderRunJson, @payloadJson,
      @checkInToken, @checkInExpiresAt, @checkInClosedAt
    )
    ON CONFLICT(id) DO UPDATE SET
      type = excluded.type,
      status = excluded.status,
      owner_user_id = excluded.owner_user_id,
      owner_email = excluded.owner_email,
      created_at = excluded.created_at,
      updated_at = excluded.updated_at,
      ip = excluded.ip,
      user_agent = excluded.user_agent,
      last_reminder_run_json = excluded.last_reminder_run_json,
      payload_json = excluded.payload_json,
      checkin_token = excluded.checkin_token,
      checkin_expires_at = excluded.checkin_expires_at,
      checkin_closed_at = excluded.checkin_closed_at
  `);
  const importStmt = db.prepare(`
    INSERT OR IGNORE INTO submissions (
      id, type, status, owner_user_id, owner_email,
      created_at, updated_at, ip, user_agent, last_reminder_run_json, payload_json
    )
    VALUES (
      @id, @type, @status, @ownerUserId, @ownerEmail,
      @createdAt, @updatedAt, @ip, @userAgent, @lastReminderRunJson, @payloadJson
    )
  `);
  const listAllStmt = db.prepare(`SELECT * FROM submissions ORDER BY created_at DESC`);
  const listByOwnerStmt = db.prepare(`
    SELECT * FROM submissions
    WHERE owner_user_id = @ownerUserId
      OR (owner_user_id IS NULL AND lower(owner_email) = lower(@ownerEmail))
    ORDER BY updated_at DESC, created_at DESC
  `);
  const listByAccountStmt = db.prepare(`
    SELECT * FROM submissions
    WHERE owner_user_id = @ownerUserId
      OR (owner_user_id IS NULL AND lower(owner_email) = lower(@ownerEmail))
      OR EXISTS (SELECT 1 FROM json_each(payload_json, '$.contributors')
        WHERE json_extract(value, '$.accountUserId') = @participantUserId)
    ORDER BY updated_at DESC, created_at DESC
  `);
  const listAllByTypeStmt = db.prepare(`
    SELECT * FROM submissions
    WHERE type = ?
    ORDER BY updated_at DESC, created_at DESC
  `);

  return {
    async importSubmission(submission) {
      importStmt.run(submissionToRow(submission));
    },
    async createSubmission(submission) {
      upsertStmt.run(submissionToRow(submission));
      return rowToSubmission(getByIdStmt.get(submission.id));
    },
    async saveSubmission(submission) {
      upsertStmt.run(submissionToRow(submission));
      return rowToSubmission(getByIdStmt.get(submission.id));
    },
    async saveSubmissionIfUnchanged(submission, expectedUpdatedAt) {
      const row = submissionToRow(submission);
      const result = db.prepare(`
        UPDATE submissions SET
          type = @type,
          status = @status,
          owner_user_id = @ownerUserId,
          owner_email = @ownerEmail,
          created_at = @createdAt,
          updated_at = @updatedAt,
          ip = @ip,
          user_agent = @userAgent,
          last_reminder_run_json = @lastReminderRunJson,
          payload_json = @payloadJson,
          checkin_token = @checkInToken,
          checkin_expires_at = @checkInExpiresAt,
          checkin_closed_at = @checkInClosedAt
        WHERE id = @id AND updated_at = @expectedUpdatedAt
      `).run({ ...row, expectedUpdatedAt });
      if (result.changes < 1) return null;
      return rowToSubmission(getByIdStmt.get(submission.id));
    },
    async getSubmission(id) {
      return rowToSubmission(getByIdStmt.get(id));
    },
    async deleteSubmission(id) {
      return deleteByIdStmt.run(id).changes > 0;
    },
    async listSubmissions({ ownerUserId = null, ownerEmail = null, participantUserId = null, type = null } = {}) {
      const rows = participantUserId
        ? listByAccountStmt.all({ ownerUserId: ownerUserId || "", ownerEmail: ownerEmail || "", participantUserId })
        : ownerUserId || ownerEmail
        ? listByOwnerStmt.all({ ownerUserId: ownerUserId || "", ownerEmail: ownerEmail || "" })
        : (type ? listAllByTypeStmt.all(type) : listAllStmt.all());
      const submissions = rows.map(rowToSubmission);
      if (!type) return submissions;
      return submissions.filter((submission) => submission.type === type);
    },
    async runInTransaction(work) {
      // Serialize transactions so interleaved awaits cannot join or collide with an open one.
      const run = async () => {
        db.exec("BEGIN IMMEDIATE");
        const ops = {
          createSubmission: (submission) => {
            upsertStmt.run(submissionToRow(submission));
            return rowToSubmission(getByIdStmt.get(submission.id));
          },
          saveSubmission: (submission) => {
            upsertStmt.run(submissionToRow(submission));
            return rowToSubmission(getByIdStmt.get(submission.id));
          },
          saveSubmissionIfUnchanged: (submission, expectedUpdatedAt) => {
            const row = submissionToRow(submission);
            const result = db.prepare(`
              UPDATE submissions SET
                type = @type,
                status = @status,
                owner_user_id = @ownerUserId,
                owner_email = @ownerEmail,
                created_at = @createdAt,
                updated_at = @updatedAt,
                ip = @ip,
                user_agent = @userAgent,
                last_reminder_run_json = @lastReminderRunJson,
                payload_json = @payloadJson,
                checkin_token = @checkInToken,
                checkin_expires_at = @checkInExpiresAt,
                checkin_closed_at = @checkInClosedAt
              WHERE id = @id AND updated_at = @expectedUpdatedAt
            `).run({ ...row, expectedUpdatedAt });
            if (result.changes < 1) return null;
            return rowToSubmission(getByIdStmt.get(submission.id));
          },
          getSubmission: (id) => rowToSubmission(getByIdStmt.get(id)),
          deleteSubmission: (id) => deleteByIdStmt.run(id).changes > 0
        };
        try {
          const result = await work(ops);
          db.exec("COMMIT");
          return result;
        } catch (error) {
          try { db.exec("ROLLBACK"); } catch {}
          throw error;
        }
      };
      const pending = sqliteTxChain.then(run, run);
      sqliteTxChain = pending.then(() => undefined, () => undefined);
      return pending;
    }
  };
}

function createPostgresAdapter(pool) {
  const ready = (async () => {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS submissions (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        status TEXT NOT NULL,
        owner_user_id TEXT,
        owner_email TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        ip TEXT,
        user_agent TEXT,
        last_reminder_run_json TEXT,
        payload_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_submissions_type ON submissions(type);
      CREATE INDEX IF NOT EXISTS idx_submissions_status ON submissions(status);
      CREATE INDEX IF NOT EXISTS idx_submissions_owner_user_id ON submissions(owner_user_id);
      CREATE INDEX IF NOT EXISTS idx_submissions_created_at ON submissions(created_at);
      CREATE INDEX IF NOT EXISTS idx_submissions_updated_at ON submissions(updated_at);
    `);
    await pool.query(`ALTER TABLE submissions ADD COLUMN IF NOT EXISTS checkin_token TEXT`);
    await pool.query(`ALTER TABLE submissions ADD COLUMN IF NOT EXISTS checkin_expires_at TEXT`);
    await pool.query(`ALTER TABLE submissions ADD COLUMN IF NOT EXISTS checkin_closed_at TEXT`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_submissions_checkin_token ON submissions(checkin_token)`);
  })();

  return {
    async importSubmission(submission) {
      await ready;
      const row = submissionToRow(submission);
      await pool.query(`
        INSERT INTO submissions (
          id, type, status, owner_user_id, owner_email,
          created_at, updated_at, ip, user_agent, last_reminder_run_json, payload_json
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
        ON CONFLICT(id) DO NOTHING
      `, [
        row.id, row.type, row.status, row.ownerUserId, row.ownerEmail,
        row.createdAt, row.updatedAt, row.ip, row.userAgent,
        row.lastReminderRunJson, row.payloadJson
      ]);
    },
    async createSubmission(submission) {
      await ready;
      const row = submissionToRow(submission);
      const result = await pool.query(`
        INSERT INTO submissions (
          id, type, status, owner_user_id, owner_email,
          created_at, updated_at, ip, user_agent, last_reminder_run_json, payload_json
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
        ON CONFLICT(id) DO UPDATE SET
          type = excluded.type,
          status = excluded.status,
          owner_user_id = excluded.owner_user_id,
          owner_email = excluded.owner_email,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at,
          ip = excluded.ip,
          user_agent = excluded.user_agent,
          last_reminder_run_json = excluded.last_reminder_run_json,
          payload_json = excluded.payload_json
        RETURNING *
      `, [
        row.id, row.type, row.status, row.ownerUserId, row.ownerEmail,
        row.createdAt, row.updatedAt, row.ip, row.userAgent,
        row.lastReminderRunJson, row.payloadJson
      ]);
      return rowToSubmission(result.rows[0]);
    },
    async saveSubmission(submission) {
      return this.createSubmission(submission);
    },
    async saveSubmissionIfUnchanged(submission, expectedUpdatedAt) {
      await ready;
      const row = submissionToRow(submission);
      const result = await pool.query(`
        UPDATE submissions SET
          type = $2,
          status = $3,
          owner_user_id = $4,
          owner_email = $5,
          created_at = $6,
          updated_at = $7,
          ip = $8,
          user_agent = $9,
          last_reminder_run_json = $10,
          payload_json = $11
        WHERE id = $1 AND updated_at = $12
        RETURNING *
      `, [
        row.id, row.type, row.status, row.ownerUserId, row.ownerEmail,
        row.createdAt, row.updatedAt, row.ip, row.userAgent,
        row.lastReminderRunJson, row.payloadJson, expectedUpdatedAt
      ]);
      return rowToSubmission(result.rows[0]);
    },
    async getSubmission(id) {
      await ready;
      const result = await pool.query(`SELECT * FROM submissions WHERE id = $1`, [id]);
      return rowToSubmission(result.rows[0]);
    },
    async deleteSubmission(id) {
      await ready;
      const result = await pool.query(`DELETE FROM submissions WHERE id = $1`, [id]);
      return result.rowCount > 0;
    },
    async listSubmissions({ ownerUserId = null, ownerEmail = null, participantUserId = null, type = null } = {}) {
      await ready;
      let result;
      if (participantUserId) {
        result = await pool.query(`
          SELECT * FROM submissions
          WHERE owner_user_id = $1
             OR (owner_user_id IS NULL AND lower(owner_email) = lower($2))
             OR EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(payload_json::jsonb->'contributors', '[]'::jsonb)) AS contributor
               WHERE contributor->>'accountUserId' = $3)
          ORDER BY updated_at DESC, created_at DESC
        `, [ownerUserId || "", ownerEmail || "", participantUserId]);
      } else if (ownerUserId || ownerEmail) {
        result = await pool.query(`
          SELECT * FROM submissions
          WHERE owner_user_id = $1
             OR (owner_user_id IS NULL AND lower(owner_email) = lower($2))
          ORDER BY updated_at DESC, created_at DESC
        `, [ownerUserId || "", ownerEmail || ""]);
      } else if (type) {
        result = await pool.query(`
          SELECT * FROM submissions
          WHERE type = $1
          ORDER BY updated_at DESC, created_at DESC
        `, [type]);
      } else {
        result = await pool.query(`SELECT * FROM submissions ORDER BY created_at DESC`);
      }
      const submissions = result.rows.map(rowToSubmission);
      if (!type) return submissions;
      return submissions.filter((submission) => submission.type === type);
    },
    async runInTransaction(work) {
      await ready;
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const tx = {
          async createSubmission(submission) {
            const row = submissionToRow(submission);
            const result = await client.query(`
              INSERT INTO submissions (
                id, type, status, owner_user_id, owner_email,
                created_at, updated_at, ip, user_agent, last_reminder_run_json, payload_json
              )
              VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
              ON CONFLICT(id) DO UPDATE SET
                type = excluded.type,
                status = excluded.status,
                owner_user_id = excluded.owner_user_id,
                owner_email = excluded.owner_email,
                created_at = excluded.created_at,
                updated_at = excluded.updated_at,
                ip = excluded.ip,
                user_agent = excluded.user_agent,
                last_reminder_run_json = excluded.last_reminder_run_json,
                payload_json = excluded.payload_json
              RETURNING *
            `, [
              row.id, row.type, row.status, row.ownerUserId, row.ownerEmail,
              row.createdAt, row.updatedAt, row.ip, row.userAgent,
              row.lastReminderRunJson, row.payloadJson
            ]);
            return rowToSubmission(result.rows[0]);
          },
          async saveSubmission(submission) {
            return tx.createSubmission(submission);
          },
          async saveSubmissionIfUnchanged(submission, expectedUpdatedAt) {
            const row = submissionToRow(submission);
            const result = await client.query(`
              UPDATE submissions SET
                type = $2,
                status = $3,
                owner_user_id = $4,
                owner_email = $5,
                created_at = $6,
                updated_at = $7,
                ip = $8,
                user_agent = $9,
                last_reminder_run_json = $10,
                payload_json = $11
              WHERE id = $1 AND updated_at = $12
              RETURNING *
            `, [
              row.id, row.type, row.status, row.ownerUserId, row.ownerEmail,
              row.createdAt, row.updatedAt, row.ip, row.userAgent,
              row.lastReminderRunJson, row.payloadJson, expectedUpdatedAt
            ]);
            return rowToSubmission(result.rows[0]);
          },
          async getSubmission(id) {
            const result = await client.query(`SELECT * FROM submissions WHERE id = $1 FOR UPDATE`, [id]);
            return rowToSubmission(result.rows[0]);
          },
          async deleteSubmission(id) {
            const result = await client.query(`DELETE FROM submissions WHERE id = $1`, [id]);
            return result.rowCount > 0;
          }
        };
        const result = await work(tx);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        try { await client.query("ROLLBACK"); } catch {}
        throw error;
      } finally {
        client.release();
      }
    }
  };
}

function createSubmissionService({ db, legacySubmissionsDir, provider = "sqlite" }) {
  if (!db) throw new Error("db is required");
  const adapter = provider === "postgres" ? createPostgresAdapter(db) : createSqliteAdapter(db);

  const legacyImportReady = (async () => {
    if (!legacySubmissionsDir || !fs.existsSync(legacySubmissionsDir)) return 0;
    const files = fs.readdirSync(legacySubmissionsDir).filter((file) => file.endsWith(".json"));
    let imported = 0;

    for (const fileName of files) {
      try {
        const legacy = JSON.parse(fs.readFileSync(path.join(legacySubmissionsDir, fileName), "utf-8"));
        await adapter.importSubmission({
          id: legacy.id || path.basename(fileName, ".json"),
          type: legacy.type || "split-sheet",
          status: legacy.status || "completed",
          ownerUserId: legacy.ownerUserId || null,
          ownerEmail: legacy.ownerEmail || null,
          createdAt: legacy.createdAt,
          updatedAt: legacy.updatedAt || legacy.createdAt,
          ip: legacy.ip || "",
          userAgent: legacy.userAgent || "",
          lastReminderRun: legacy.lastReminderRun || null,
          payload: legacy.payload || {}
        });
        imported += 1;
      } catch {}
    }

    return imported;
  })();

  async function listSubmissions(options = {}) {
    await legacyImportReady;
    return adapter.listSubmissions(options);
  }

  return {
    async createSubmission({
      id = nanoid(10),
      type = "split-sheet",
      status,
      ownerUserId = null,
      ownerEmail = null,
      createdAt,
      updatedAt,
      ip = "",
      userAgent = "",
      payload = {},
      lastReminderRun = null
    }) {
      await legacyImportReady;
      return adapter.createSubmission({
        id,
        type,
        status,
        ownerUserId,
        ownerEmail,
        createdAt,
        updatedAt,
        ip,
        userAgent,
        lastReminderRun,
        payload
      });
    },
    async saveSubmission(submission) {
      await legacyImportReady;
      return adapter.saveSubmission(submission);
    },
    async saveSubmissionIfUnchanged(submission, expectedUpdatedAt) {
      await legacyImportReady;
      return adapter.saveSubmissionIfUnchanged(submission, expectedUpdatedAt);
    },
    async getSubmission(id) {
      await legacyImportReady;
      return adapter.getSubmission(id);
    },
    async deleteSubmission(id) {
      await legacyImportReady;
      return adapter.deleteSubmission(id);
    },
    listSubmissions,
    async runInTransaction(work) {
      await legacyImportReady;
      if (typeof adapter.runInTransaction !== "function") {
        throw new Error("Transactional submission updates are unavailable for this database adapter.");
      }
      return adapter.runInTransaction(work);
    },
    async nextSplitVersion(songTitle) {
      const normalized = String(songTitle || "").trim().toLowerCase();
      if (!normalized) return 1;
      const all = await listSubmissions({ type: "split-sheet" });
      const matches = all.filter((submission) =>
        submission.status !== "draft" &&
        String(submission.payload?.songTitle || "").trim().toLowerCase() === normalized
      );
      const maxVersion = matches.reduce((max, submission) => Math.max(max, Number(submission.payload?.version || 1)), 0);
      return maxVersion + 1;
    },
    serializeSubmission(submission) {
      return JSON.stringify(submission, null, 2);
    }
  };
}

module.exports = {
  createSubmissionService
};

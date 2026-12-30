function registerLicenseAttachmentRoutes(app, {
  enabled = false,
  licenseAttachmentService,
  loadSubmission,
  saveSubmissionRow,
  canAccessSplitSheet,
  canReadSharedSplitSheet,
  requireWebAuth,
  requireApiAuth,
  apiError,
  nowIso = () => new Date().toISOString(),
  appendAuditEvent = null,
  authenticatedApiLimiter = (req, res, next) => next(),
  splitSheetPublicLimiter = (req, res, next) => next()
}) {
  if (!enabled || !licenseAttachmentService) {
    return { enabled: false };
  }

  function unauthorizedFile(res) {
    res.setHeader("Cache-Control", "private, no-store");
    return res.status(404).send("Not found");
  }

  async function loadOwnedSheet(req, res) {
    const doc = await loadSubmission(req.params.id);
    if (!doc || doc.type !== "split-sheet") {
      res.status(404).render("auth-message", {
        title: "Split sheet not found",
        message: "That split sheet is unavailable.",
        details: null,
        actionHref: "/account?tab=vault",
        actionLabel: "Back to vault",
        debugLink: null,
        supportEmail: null
      });
      return null;
    }
    if (!canAccessSplitSheet(doc, req.webUser)) {
      res.status(403).render("auth-message", {
        title: "Access restricted",
        message: "Only the split-sheet owner can manage the attached license.",
        details: "Ask the requester to attach or update the beat license / producer agreement.",
        actionHref: "/account?tab=vault",
        actionLabel: "Back to vault",
        debugLink: null,
        supportEmail: null
      });
      return null;
    }
    return doc;
  }

  async function renderManagePage(req, res, doc, extras = {}) {
    const attachment = await licenseAttachmentService.buildView(doc, {
      canDownload: true,
      canEdit: true,
      forceFreeze: true
    });
    const frozen = licenseAttachmentService.isFrozen(attachment, doc)
      || Boolean(attachment?.frozen);
    return res.render("license-attachment", {
      user: req.webUser,
      doc,
      songTitle: doc.payload?.songTitle || "Untitled song",
      status: doc.status,
      attachment,
      frozen,
      maxBytes: licenseAttachmentService.MAX_ATTACHMENT_BYTES,
      error: extras.error || null,
      notice: extras.notice || null,
      formValues: extras.formValues || attachment || {
        documentType: "beat_license",
        exclusivity: "nonexclusive",
        producerCredit: "",
        producerFee: "",
        masterParticipation: "",
        publishingAllocation: "",
        sampleRestrictions: "",
        licenseExpiration: "",
        usageRestrictions: ""
      }
    });
  }

  app.get("/split-sheet/:id/license", splitSheetPublicLimiter, requireWebAuth, async (req, res) => {
    const doc = await loadOwnedSheet(req, res);
    if (!doc) return;
    return renderManagePage(req, res, doc, {
      notice: String(req.query.notice || "")
    });
  });

  app.post("/split-sheet/:id/license", splitSheetPublicLimiter, requireWebAuth, async (req, res) => {
    const doc = await loadOwnedSheet(req, res);
    if (!doc) return;
    try {
      const saved = await licenseAttachmentService.upsertForSubmission(doc, req.body, {
        ownerUserId: req.webUser.id,
        file: req.body?.dataUrl || req.body?.licenseDataUrl
          ? {
            dataUrl: req.body.dataUrl || req.body.licenseDataUrl,
            filename: req.body.filename || req.body.licenseFilename || ""
          }
          : null
      });
      if (typeof appendAuditEvent === "function") {
        appendAuditEvent(doc, {
          type: "license-attachment-saved",
          attachmentId: saved.id,
          documentType: saved.documentType,
          contentSha256: saved.contentSha256,
          frozen: Boolean(saved.frozenAt)
        });
        doc.updatedAt = nowIso();
        await saveSubmissionRow(doc);
      }
      const notice = saved.frozenAt
        ? "License attachment is locked with the signed sheet."
        : "License terms and file saved.";
      return res.redirect(`/split-sheet/${encodeURIComponent(doc.id)}/license?notice=${encodeURIComponent(notice)}`);
    } catch (error) {
      return renderManagePage(req, res, doc, {
        error: error.message || "Could not save license attachment.",
        formValues: {
          documentType: req.body.documentType || "beat_license",
          exclusivity: req.body.exclusivity || "nonexclusive",
          producerCredit: req.body.producerCredit || "",
          producerFee: req.body.producerFee || "",
          masterParticipation: req.body.masterParticipation || "",
          publishingAllocation: req.body.publishingAllocation || "",
          sampleRestrictions: req.body.sampleRestrictions || "",
          licenseExpiration: req.body.licenseExpiration || "",
          usageRestrictions: req.body.usageRestrictions || ""
        }
      });
    }
  });

  app.get("/split-sheet/:id/license/file", splitSheetPublicLimiter, async (req, res) => {
    const doc = await loadSubmission(req.params.id);
    if (!doc || doc.type !== "split-sheet") return unauthorizedFile(res);

    const allowed = Boolean(
      (req.webUser && (canAccessSplitSheet(doc, req.webUser) || canReadSharedSplitSheet(doc, req.webUser)))
      || (req.isAdmin)
    );
    // Signer capability token: ?signerToken= matches a contributor invite token.
    const signerToken = String(req.query.signerToken || "").trim();
    const signerAllowed = Boolean(
      signerToken
      && (doc.payload?.contributors || []).some((contributor) => contributor.signerToken === signerToken)
    );
    const sessionToken = String(req.query.sessionToken || "").trim();
    const sessionAllowed = Boolean(
      sessionToken
      && doc.payload?.sessionSignToken
      && sessionToken === doc.payload.sessionSignToken
    );

    if (!allowed && !signerAllowed && !sessionAllowed) {
      if (!req.webUser) {
        return res.redirect(`/login?next=${encodeURIComponent(req.originalUrl || `/split-sheet/${req.params.id}/license/file`)}`);
      }
      return unauthorizedFile(res);
    }

    const attachment = await licenseAttachmentService.getForSubmission(doc.id);
    if (!attachment) return unauthorizedFile(res);
    await licenseAttachmentService.freezeIfNeeded(doc.id, doc);

    try {
      const file = await licenseAttachmentService.readStoredFile(attachment);
      if (!file) return unauthorizedFile(res);
      res.setHeader("Content-Type", file.mimeType || "application/octet-stream");
      res.setHeader("Content-Disposition", `attachment; filename="${String(file.filename || "license.pdf").replace(/"/g, "")}"`);
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      return res.send(file.buffer);
    } catch (error) {
      console.error("License attachment download failed:", error.message || error);
      return unauthorizedFile(res);
    }
  });

  app.get("/api/split-sheets/:id/license", requireApiAuth, authenticatedApiLimiter, async (req, res) => {
    const doc = await loadSubmission(req.params.id);
    if (!doc || doc.type !== "split-sheet") return apiError(res, 404, "Split sheet not found.");
    if (!canAccessSplitSheet(doc, req.apiUser) && !canReadSharedSplitSheet(doc, req.apiUser)) {
      return apiError(res, 403, "You do not have access to this split sheet.");
    }
    const canManage = canAccessSplitSheet(doc, req.apiUser);
    const view = await licenseAttachmentService.buildView(doc, {
      canDownload: true,
      canEdit: canManage,
      forceFreeze: true
    });
    return res.json({ ok: true, enabled: true, license: view });
  });

  app.put("/api/split-sheets/:id/license", requireApiAuth, authenticatedApiLimiter, async (req, res) => {
    const doc = await loadSubmission(req.params.id);
    if (!doc || doc.type !== "split-sheet") return apiError(res, 404, "Split sheet not found.");
    if (!canAccessSplitSheet(doc, req.apiUser)) {
      return apiError(res, 403, "Only the owner can update the license attachment.");
    }
    try {
      const saved = await licenseAttachmentService.upsertForSubmission(doc, req.body || {}, {
        ownerUserId: req.apiUser.id
      });
      if (typeof appendAuditEvent === "function") {
        appendAuditEvent(doc, {
          type: "license-attachment-saved",
          attachmentId: saved.id,
          documentType: saved.documentType,
          contentSha256: saved.contentSha256,
          via: "api"
        });
        doc.updatedAt = nowIso();
        await saveSubmissionRow(doc);
      }
      const view = await licenseAttachmentService.buildView(doc, {
        canDownload: true,
        canEdit: true,
        forceFreeze: true
      });
      return res.json({ ok: true, license: view });
    } catch (error) {
      return apiError(res, error.statusCode || 500, error.message || "Failed to save license attachment.");
    }
  });

  return { enabled: true };
}

/**
 * Helper for sign / vault / success pages. Safe no-op when feature is off.
 */
async function licenseAttachmentLocals(licenseAttachmentService, doc, options = {}) {
  if (!licenseAttachmentService || !doc) return { licenseAttachmentsEnabled: false, licenseAttachment: null };
  try {
    const view = await licenseAttachmentService.buildView(doc, {
      canDownload: Boolean(options.canDownload),
      canEdit: Boolean(options.canEdit),
      forceFreeze: true
    });
    return {
      licenseAttachmentsEnabled: true,
      licenseAttachment: view
    };
  } catch {
    return { licenseAttachmentsEnabled: true, licenseAttachment: null };
  }
}

module.exports = {
  registerLicenseAttachmentRoutes,
  licenseAttachmentLocals
};

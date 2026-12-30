function registerLicenseAttachmentRoutes(app, {
  enabled = false,
  licenseAttachmentService,
  loadSubmission,
  updateSubmissionWithRetry,
  canAccessSplitSheet,
  canReadSharedSplitSheet,
  requireWebAuth,
  requireApiAuth,
  apiError,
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
    const attachments = await licenseAttachmentService.buildViews(doc, {
      canDownload: true,
      canEdit: true,
      forceFreeze: true
    });
    const frozen = licenseAttachmentService.documentIsFrozen(doc)
      || attachments.some((row) => row.frozen);
    const selectedType = normalizeSelectedType(extras.formValues?.documentType || req.query.type || "beat_license");
    const selected = attachments.find((row) => row.documentType === selectedType) || null;
    return res.render("license-attachment", {
      user: req.webUser,
      doc,
      songTitle: doc.payload?.songTitle || "Untitled song",
      status: doc.status,
      attachments,
      attachment: selected,
      frozen,
      maxBytes: licenseAttachmentService.MAX_ATTACHMENT_BYTES,
      licensePacketChecksum: licenseAttachmentService.licensePacketChecksum(attachments),
      error: extras.error || null,
      notice: extras.notice || null,
      formValues: extras.formValues || selected || {
        documentType: selectedType,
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

  function normalizeSelectedType(value) {
    const key = String(value || "").trim().toLowerCase();
    return key === "producer_agreement" ? "producer_agreement" : "beat_license";
  }

  async function saveAttachmentWithRaceGuard(docId, body, ownerUserId) {
    if (typeof updateSubmissionWithRetry !== "function") {
      const doc = await loadSubmission(docId);
      const saved = await licenseAttachmentService.upsertForSubmission(doc, body, {
        ownerUserId,
        file: body?.dataUrl || body?.licenseDataUrl
          ? { dataUrl: body.dataUrl || body.licenseDataUrl, filename: body.filename || body.licenseFilename || "" }
          : null
      });
      return { saved, doc };
    }

    const result = await updateSubmissionWithRetry(docId, async (doc) => {
      // Re-check freeze on the freshly loaded submission so a concurrent signature
      // cannot be overwritten by a stale license audit write.
      const saved = await licenseAttachmentService.upsertForSubmission(doc, body, {
        ownerUserId,
        file: body?.dataUrl || body?.licenseDataUrl
          ? { dataUrl: body.dataUrl || body.licenseDataUrl, filename: body.filename || body.licenseFilename || "" }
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
      }
      return { saved };
    });
    return { saved: result.saved, doc: result.doc };
  }

  app.get("/split-sheet/:id/license", splitSheetPublicLimiter, requireWebAuth, async (req, res) => {
    const doc = await loadOwnedSheet(req, res);
    if (!doc) return;
    return renderManagePage(req, res, doc, {
      notice: String(req.query.notice || "")
    });
  });

  app.post("/split-sheet/:id/license", splitSheetPublicLimiter, requireWebAuth, async (req, res) => {
    const owned = await loadOwnedSheet(req, res);
    if (!owned) return;
    try {
      const { saved } = await saveAttachmentWithRaceGuard(owned.id, req.body, req.webUser.id);
      const notice = saved.frozenAt
        ? "License attachment is locked with the signed sheet."
        : "License terms and file saved.";
      return res.redirect(`/split-sheet/${encodeURIComponent(owned.id)}/license?type=${encodeURIComponent(saved.documentType)}&notice=${encodeURIComponent(notice)}`);
    } catch (error) {
      const doc = await loadSubmission(owned.id) || owned;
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
    // Per-contributor invite/QR signer token only. Shared studio QR session tokens
    // must not unlock private license files or producer-fee documents.
    const signerToken = String(req.query.signerToken || "").trim();
    const signerAllowed = Boolean(
      signerToken
      && (doc.payload?.contributors || []).some((contributor) => contributor.signerToken === signerToken)
    );

    if (!allowed && !signerAllowed) {
      if (!req.webUser) {
        return res.redirect(`/login?next=${encodeURIComponent(req.originalUrl || `/split-sheet/${req.params.id}/license/file`)}`);
      }
      return unauthorizedFile(res);
    }

    const type = String(req.query.type || "").trim();
    const attachmentId = String(req.query.attachmentId || "").trim();
    let attachment = null;
    if (attachmentId) {
      const listed = await licenseAttachmentService.listForSubmission(doc.id);
      attachment = listed.find((row) => row.id === attachmentId) || null;
    }
    if (!attachment) {
      attachment = await licenseAttachmentService.getForSubmission(doc.id, type);
    }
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
    const attachments = await licenseAttachmentService.buildViews(doc, {
      canDownload: true,
      canEdit: canManage,
      forceFreeze: true
    });
    return res.json({
      ok: true,
      enabled: true,
      licensePacketChecksum: licenseAttachmentService.licensePacketChecksum(attachments),
      licenses: attachments,
      // Back-compat for earlier single-attachment clients.
      license: attachments[0] || null
    });
  });

  app.put("/api/split-sheets/:id/license", requireApiAuth, authenticatedApiLimiter, async (req, res) => {
    const doc = await loadSubmission(req.params.id);
    if (!doc || doc.type !== "split-sheet") return apiError(res, 404, "Split sheet not found.");
    if (!canAccessSplitSheet(doc, req.apiUser)) {
      return apiError(res, 403, "Only the owner can update the license attachment.");
    }
    try {
      const { saved } = await saveAttachmentWithRaceGuard(doc.id, req.body || {}, req.apiUser.id);
      const fresh = await loadSubmission(doc.id);
      const attachments = await licenseAttachmentService.buildViews(fresh, {
        canDownload: true,
        canEdit: true,
        forceFreeze: true
      });
      return res.json({
        ok: true,
        license: attachments.find((row) => row.id === saved.id) || attachments[0] || null,
        licenses: attachments,
        licensePacketChecksum: licenseAttachmentService.licensePacketChecksum(attachments)
      });
    } catch (error) {
      return apiError(res, error.statusCode || 500, error.message || "Failed to save license attachment.");
    }
  });

  return { enabled: true };
}

async function licenseAttachmentLocals(licenseAttachmentService, doc, options = {}) {
  if (!licenseAttachmentService || !doc) {
    return {
      licenseAttachmentsEnabled: false,
      licenseAttachment: null,
      licenseAttachments: [],
      licensePacketChecksum: ""
    };
  }
  try {
    const attachments = await licenseAttachmentService.buildViews(doc, {
      canDownload: Boolean(options.canDownload),
      canEdit: Boolean(options.canEdit),
      forceFreeze: true
    });
    return {
      licenseAttachmentsEnabled: true,
      licenseAttachment: attachments[0] || null,
      licenseAttachments: attachments,
      licensePacketChecksum: licenseAttachmentService.licensePacketChecksum(attachments)
    };
  } catch {
    return {
      licenseAttachmentsEnabled: true,
      licenseAttachment: null,
      licenseAttachments: [],
      licensePacketChecksum: licenseAttachmentService.licensePacketChecksum([])
    };
  }
}

module.exports = {
  registerLicenseAttachmentRoutes,
  licenseAttachmentLocals
};

const express = require("express");
const { applyContributorFieldChoices, PRO_OPTIONS, IPI_OPTIONS, PUBLISHER_OPTIONS } = require("./contributor-fields");
const {
  SHAREABLE_FIELD_KEYS,
  DEFAULT_CHECKED_SHARE_FIELDS,
  SENSITIVE_SHARE_FIELDS
} = require("./passport-service");

function passportsEnabledFromEnv(env = process.env) {
  return String(env.PASSPORTS_ENABLED || "false").toLowerCase() === "true";
}

function userHasVerifiedIdentity(user = {}, { requireEmailVerification = true } = {}) {
  if (!user?.id || !user.email) return false;
  if (user.emailVerifiedAt || user.oauthProvider) return true;
  return requireEmailVerification === false;
}

function passportFromBody(body = {}, verifiedEmail = "") {
  let choices = { pro: "", ipi: "", publisherName: "", publisherIpi: "" };
  try {
    choices = applyContributorFieldChoices(body);
  } catch {
    choices = {
      pro: String(body.pro || body.proOther || body.proMode || "").trim(),
      ipi: String(body.ipi || "").trim() || (body.ipiMode === "Pending" ? "Pending" : ""),
      publisherName: String(body.publisherName || body.publisherMode || "").trim(),
      publisherIpi: String(body.publisherIpi || "").trim()
    };
  }
  return {
    legalName: String(body.legalName || "").trim(),
    stageName: String(body.stageName || "").trim(),
    email: verifiedEmail,
    pro: choices.pro,
    ipi: choices.ipi,
    publisherName: choices.publisherName,
    publisherIpi: choices.publisherIpi,
    managementContact: String(body.managementContact || "").trim(),
    preferredCredits: String(body.preferredCredits || "").trim(),
    phone: String(body.phone || "").trim(),
    address: String(body.address || "").trim(),
    role: String(body.role || "").trim()
  };
}

function selectedShareFields(body = {}) {
  const raw = body.shareField;
  if (Array.isArray(raw)) return raw;
  if (raw) return [raw];
  const keys = [];
  for (const key of SHAREABLE_FIELD_KEYS) {
    if (body[`shareField_${key}`] || body[`shareField[${key}]`]) keys.push(key);
  }
  return keys;
}

function fieldLabels() {
  return {
    legalName: "Legal name",
    stageName: "Stage name",
    email: "Email",
    pro: "PRO",
    ipi: "IPI",
    publisherName: "Publisher",
    publisherIpi: "Publisher IPI",
    managementContact: "Management contact",
    preferredCredits: "Preferred credits",
    phone: "Phone",
    address: "Address",
    role: "Role"
  };
}

function signOutExtraHtml() {
  return `<form method="post" action="/logout" style="margin-top:14px"><button type="submit">Sign out</button></form>`;
}

function emailsEqual(left, right) {
  return String(left || "").trim().toLowerCase() === String(right || "").trim().toLowerCase();
}

/**
 * Signer-facing passport offer. Signed-out users always see the same generic CTA
 * so the page never reveals whether a passport exists.
 */
async function passportOfferForSigner({
  passportService,
  enabled,
  webUser,
  signer,
  requireEmailVerification = true,
  shareAction = "",
  resumeAction = ""
}) {
  if (!enabled || !passportService) {
    return { enabled: false, available: false, reason: "disabled" };
  }
  const base = {
    enabled: true,
    fieldLabels: fieldLabels(),
    defaultCheckedFields: DEFAULT_CHECKED_SHARE_FIELDS,
    sensitiveFields: SENSITIVE_SHARE_FIELDS,
    shareAction,
    resumeAction,
    manageUrl: "/account/passport"
  };
  if (!webUser?.id) {
    return {
      ...base,
      available: false,
      reason: "signed_out",
      message: "Already saved your publishing details? Sign in to use your passport on this session."
    };
  }
  if (!userHasVerifiedIdentity(webUser, { requireEmailVerification })) {
    return {
      ...base,
      available: false,
      reason: "verify_email",
      message: "Confirm your email on this account, then you can reuse your passport here."
    };
  }
  if (signer?.email && !emailsEqual(webUser.email, signer.email)) {
    return {
      ...base,
      available: false,
      reason: "email_mismatch",
      message: "You are signed in with a different email than this invite."
    };
  }
  const passport = await passportService.getOwnedPassport(webUser.id);
  if (!passport) {
    return {
      ...base,
      available: false,
      reason: "no_passport",
      message: "No passport on this account yet. You can save one after you sign."
    };
  }
  const shareableFields = SHAREABLE_FIELD_KEYS.filter((key) => String(passport[key] || "").trim());
  return {
    ...base,
    available: true,
    passport,
    shareableFields,
    previouslySharedFields: Array.isArray(signer?.passportSharedFields) ? signer.passportSharedFields : []
  };
}

function mountPassportRoutes(app, deps = {}) {
  const {
    passportService,
    enabled = false,
    requireWebAuth,
    ensureAppHost,
    updateSubmissionWithRetry,
    loadSubmission,
    isPast,
    requireEmailVerification = true,
    rateLimiters = {}
  } = deps;

  if (!app || !passportService) {
    throw new Error("mountPassportRoutes requires app and passportService");
  }

  const router = express.Router();
  const viewLimiter = rateLimiters.view || ((req, res, next) => next());
  const submitLimiter = rateLimiters.submit || ((req, res, next) => next());
  const identityOptions = { requireEmailVerification: Boolean(requireEmailVerification) };
  const assertDocumentMutable = typeof deps.assertDocumentMutable === "function"
    ? deps.assertDocumentMutable
    : () => true;

  function requireFeature(req, res, next) {
    if (!enabled) return res.status(404).send("Not found");
    return next();
  }

  function requireVerifiedWebUser(req, res, next) {
    if (!userHasVerifiedIdentity(req.webUser, identityOptions)) {
      return res.status(403).render("auth-message", {
        title: "Confirm your email",
        message: "Save a passport after you confirm the email on your account.",
        details: "Invite links let you sign one sheet. A passport is for the next session, and stays private until you choose what to share.",
        actionHref: "/account",
        actionLabel: "Back to account",
        debugLink: null
      });
    }
    return next();
  }

  async function renderPassportPage(req, res, { notice = "", error = null } = {}) {
    const passport = await passportService.getOwnedPassport(req.webUser.id);
    const shares = passport ? await passportService.listOwnedShares(req.webUser.id) : [];
    return res.render("passport/manage", {
      user: req.webUser,
      passport,
      shares: shares.slice(0, 20),
      notice,
      error,
      fieldLabels: fieldLabels(),
      shareableFields: SHAREABLE_FIELD_KEYS,
      fieldOptions: { pro: PRO_OPTIONS, ipi: IPI_OPTIONS, publisher: PUBLISHER_OPTIONS },
      passportsEnabled: enabled
    });
  }

  function stashResume(req, payload) {
    req.session.passportResume = {
      ...payload,
      createdAt: new Date().toISOString()
    };
  }

  async function renderInviteSignError(req, res, { invitation, invitedSigner, status = 400, error }) {
    const passportOffer = await passportOfferForSigner({
      passportService,
      enabled,
      webUser: req.webUser,
      signer: invitedSigner,
      requireEmailVerification: identityOptions.requireEmailVerification,
      shareAction: `/split-sheet/sign/${invitation.id}/${invitedSigner.signerToken}/passport-share`,
      resumeAction: `/split-sheet/sign/${invitation.id}/${invitedSigner.signerToken}/passport-resume`
    });
    return res.status(status).render("split-sign", {
      doc: invitation,
      signer: invitedSigner,
      timeline: typeof deps.splitSignerTimeline === "function" ? deps.splitSignerTimeline(invitation) : [],
      agreementTermsChecksum: typeof deps.agreementTermsChecksum === "function"
        ? deps.agreementTermsChecksum(invitation.payload || {})
        : "",
      fieldOptions: { pro: PRO_OPTIONS, ipi: IPI_OPTIONS, publisher: PUBLISHER_OPTIONS },
      passportOffer,
      error,
      success: null
    });
  }

  router.get("/account/passport", requireFeature, requireWebAuth, requireVerifiedWebUser, viewLimiter, async (req, res) => {
    return renderPassportPage(req, res, { notice: String(req.query.notice || "") });
  });

  router.post("/account/passport", requireFeature, requireWebAuth, requireVerifiedWebUser, submitLimiter, async (req, res) => {
    try {
      const passport = passportFromBody(req.body, req.webUser.email);
      if (!passport.legalName) {
        return renderPassportPage(req, res, { error: "Add your legal name to save a passport." });
      }
      await passportService.upsertOwnedPassport({
        ownerUserId: req.webUser.id,
        verifiedEmail: req.webUser.email,
        passport
      });
      return res.redirect("/account/passport?notice=saved");
    } catch (error) {
      return renderPassportPage(req, res, { error: error.message || "Could not save passport." });
    }
  });

  router.post("/account/passport/delete", requireFeature, requireWebAuth, requireVerifiedWebUser, submitLimiter, async (req, res) => {
    await passportService.deleteOwnedPassport(req.webUser.id);
    return res.redirect("/account/passport?notice=deleted");
  });

  /**
   * Opaque post-auth landing. Login/signup next stays /account/passport-resume so invite
   * tokens never appear in auth URLs, analytics next params, or OAuth state.
   */
  router.get("/account/passport-resume", requireFeature, requireWebAuth, viewLimiter, async (req, res) => {
    const resume = req.session.passportResume || null;
    delete req.session.passportResume;
    if (!resume?.submissionId) {
      return res.redirect("/account/passport");
    }
    if (resume.kind === "save_from_signature") {
      if (!userHasVerifiedIdentity(req.webUser, identityOptions)) {
        return res.redirect("/account/passport?notice=verify");
      }
      const doc = await loadSubmission(resume.submissionId);
      const signer = (doc?.payload?.contributors || []).find((row) => row.signerToken === resume.signerToken)
        || (Number.isInteger(resume.slotIndex) ? doc?.payload?.contributors?.[resume.slotIndex] : null);
      if (!doc || !signer?.signedAt || !emailsEqual(signer.email, req.webUser.email)) {
        return res.redirect("/account/passport?notice=missing");
      }
      await passportService.upsertOwnedPassport({
        ownerUserId: req.webUser.id,
        verifiedEmail: req.webUser.email,
        merge: true,
        passport: {
          legalName: signer.legalName,
          stageName: signer.stageName,
          pro: signer.pro,
          ipi: signer.ipi,
          publisherName: signer.publisherName,
          publisherIpi: signer.publisherIpi,
          managementContact: signer.managementContact,
          preferredCredits: signer.preferredCredits,
          phone: signer.phone,
          address: signer.address,
          role: signer.role
        }
      });
      return res.redirect("/account/passport?notice=saved_from_signature");
    }
    if (resume.mode === "qr") {
      const slot = Number.isInteger(resume.slotIndex) ? resume.slotIndex : 0;
      return res.redirect(
        `/split-sheet/qr/${encodeURIComponent(resume.submissionId)}/${encodeURIComponent(resume.sessionToken)}?slot=${slot}`
      );
    }
    return res.redirect(
      `/split-sheet/sign/${encodeURIComponent(resume.submissionId)}/${encodeURIComponent(resume.signerToken)}`
    );
  });

  router.post(
    "/account/passport/save-from-signature",
    requireFeature,
    requireWebAuth,
    requireVerifiedWebUser,
    submitLimiter,
    async (req, res) => {
      const submissionId = String(req.body.submissionId || "").trim();
      const signerToken = String(req.body.signerToken || "").trim();
      const sessionToken = String(req.body.sessionToken || "").trim();
      const slotIndex = Number(req.body.slotIndex);
      if (!submissionId || (!signerToken && !(sessionToken && Number.isInteger(slotIndex)))) {
        return res.redirect("/account/passport?notice=missing");
      }
      const doc = await loadSubmission(submissionId);
      let signer = null;
      if (signerToken) {
        signer = (doc?.payload?.contributors || []).find((row) => row.signerToken === signerToken) || null;
      } else if (
        typeof deps.sessionTokensEqual === "function"
        && deps.sessionTokensEqual(doc?.payload?.sessionSignToken, sessionToken)
      ) {
        signer = doc?.payload?.contributors?.[slotIndex] || null;
      }
      if (!doc || !signer?.signedAt) {
        return res.redirect("/account/passport?notice=missing");
      }
      if (!emailsEqual(signer.email, req.webUser.email)) {
        return res.status(403).render("auth-message", {
          title: "Wrong account",
          message: "This signature belongs to a different email than the account you are using.",
          details: "Sign in with the invite email to save those details to your passport.",
          actionHref: "/account/passport",
          actionLabel: "Open passport",
          debugLink: null
        });
      }
      await passportService.upsertOwnedPassport({
        ownerUserId: req.webUser.id,
        verifiedEmail: req.webUser.email,
        merge: true,
        passport: {
          legalName: signer.legalName,
          stageName: signer.stageName,
          pro: signer.pro,
          ipi: signer.ipi,
          publisherName: signer.publisherName,
          publisherIpi: signer.publisherIpi,
          managementContact: String(req.body.managementContact || signer.managementContact || "").trim(),
          preferredCredits: String(req.body.preferredCredits || signer.preferredCredits || "").trim(),
          phone: signer.phone,
          address: signer.address,
          role: signer.role
        }
      });
      return res.redirect("/account/passport?notice=saved_from_signature");
    }
  );

  // Stash invite context, then send the user to login/signup without the token in next=.
  router.post(
    "/split-sheet/sign/:id/:token/passport-resume",
    requireFeature,
    submitLimiter,
    async (req, res) => {
      const invitation = await loadSubmission(req.params.id);
      const invitedSigner = invitation?.payload?.contributors?.find((c) => c.signerToken === req.params.token);
      if (!invitation || invitation.type !== "split-sheet" || !invitedSigner) {
        return res.status(404).send("Invalid sign link");
      }
      try {
        assertDocumentMutable(invitation);
      } catch (error) {
        return res.status(409).render("auth-message", {
          title: "Split sheet locked",
          message: error.message || "This split sheet can no longer be changed.",
          details: "Ask the creator for a revision if ownership needs to change.",
          actionHref: "/",
          actionLabel: "Return home",
          debugLink: null
        });
      }
      const intent = String(req.body.intent || "share").trim();
      stashResume(req, {
        kind: intent === "save" ? "save_from_signature" : "share",
        mode: "invite",
        submissionId: invitation.id,
        signerToken: req.params.token
      });
      const authPath = String(req.body.auth || "login") === "signup" ? "/signup" : "/login";
      return res.redirect(`${authPath}?next=${encodeURIComponent("/account/passport-resume")}`);
    }
  );

  router.post(
    "/split-sheet/sign/:id/:token/passport-share",
    requireFeature,
    requireWebAuth,
    requireVerifiedWebUser,
    submitLimiter,
    async (req, res) => {
      const invitation = await loadSubmission(req.params.id);
      const invitedSigner = invitation?.payload?.contributors?.find((c) => c.signerToken === req.params.token);
      if (!invitation || invitation.type !== "split-sheet" || !invitedSigner) {
        return res.status(404).send("Invalid sign link");
      }
      if (!emailsEqual(invitedSigner.email, req.webUser.email)) {
        return res.status(403).render("auth-message", {
          title: "Wrong account signed in",
          message: "You are signed in as a different person than this invitation.",
          details: "Sign out, then open the invite link again to share passport details.",
          actionHref: null,
          actionLabel: null,
          extraHtml: signOutExtraHtml(),
          debugLink: null
        });
      }
      try {
        assertDocumentMutable(invitation);
      } catch (error) {
        return res.status(409).render("auth-message", {
          title: "Split sheet locked",
          message: error.message || "This split sheet can no longer be changed.",
          details: "Ask the creator for a revision if ownership needs to change.",
          actionHref: "/",
          actionLabel: "Return home",
          debugLink: null
        });
      }
      if (invitedSigner.signedAt) {
        return res.redirect(`/split-sheet/sign/${encodeURIComponent(req.params.id)}/${encodeURIComponent(req.params.token)}`);
      }
      if (isPast(invitedSigner.signerTokenExpiresAt)) {
        return res.status(410).render("auth-message", {
          title: "Signing link expired",
          message: "This secure signing link has expired.",
          details: `Ask the creator to resend your invitation. Submission ID: ${invitation.id}`,
          actionHref: "/",
          actionLabel: "Return home",
          debugLink: null
        });
      }

      let prepared;
      try {
        prepared = await passportService.prepareShare({
          ownerUserId: req.webUser.id,
          sharedFields: selectedShareFields(req.body)
        });
        if (!prepared) {
          return renderInviteSignError(req, res, {
            invitation,
            invitedSigner,
            error: "Create a passport first, then choose what to share."
          });
        }
      } catch (error) {
        return renderInviteSignError(req, res, {
          invitation,
          invitedSigner,
          status: error.statusCode || 400,
          error: error.message || "Could not share passport details."
        });
      }

      const mutation = await updateSubmissionWithRetry(req.params.id, async (doc) => {
        if (doc.type !== "split-sheet") return { wrongType: true, skipSave: true };
        try {
          assertDocumentMutable(doc);
        } catch (error) {
          return { immutable: true, message: error.message, skipSave: true };
        }
        const contributors = doc.payload?.contributors || [];
        const signerIndex = contributors.findIndex((c) => c.signerToken === req.params.token);
        if (signerIndex < 0) return { invalidToken: true, skipSave: true };
        const current = contributors[signerIndex];
        if (current.signedAt) return { alreadySigned: true, skipSave: true };
        if (isPast(current.signerTokenExpiresAt)) return { expired: true, skipSave: true };
        const invited = String(current.email || "").trim().toLowerCase();
        Object.assign(current, passportService.applyShareToContributor(current, prepared));
        current.email = invited;
        return { shared: true, sharedFields: prepared.sharedFields };
      });

      if (mutation.immutable) {
        return res.status(409).render("auth-message", {
          title: "Split sheet locked",
          message: mutation.message || "This split sheet can no longer be changed.",
          details: "Ask the creator for a revision if ownership needs to change.",
          actionHref: "/",
          actionLabel: "Return home",
          debugLink: null
        });
      }
      if (mutation.expired) {
        return res.status(410).render("auth-message", {
          title: "Signing link expired",
          message: "This secure signing link has expired.",
          details: `Ask the creator to resend your invitation. Submission ID: ${invitation.id}`,
          actionHref: "/",
          actionLabel: "Return home",
          debugLink: null
        });
      }
      if (!mutation.shared) {
        return res.redirect(`/split-sheet/sign/${encodeURIComponent(req.params.id)}/${encodeURIComponent(req.params.token)}`);
      }

      await passportService.recordShareGrant({
        ownerUserId: req.webUser.id,
        submissionId: invitation.id,
        recipientOwnerUserId: invitation.ownerUserId || null,
        sharedFields: prepared.sharedFields,
        passportId: prepared.passport.id
      });

      return res.redirect(
        `/split-sheet/sign/${encodeURIComponent(req.params.id)}/${encodeURIComponent(req.params.token)}?passport=shared`
      );
    }
  );

  // QR session share for a signed-in contributor whose email matches the slot.
  router.post(
    "/split-sheet/qr/:id/:token/passport-share",
    requireFeature,
    requireWebAuth,
    requireVerifiedWebUser,
    submitLimiter,
    async (req, res) => {
      const invitation = await loadSubmission(req.params.id);
      if (!invitation || invitation.type !== "split-sheet") return res.status(404).send("Invalid QR sign link");
      if (typeof deps.sessionTokensEqual === "function"
        && !deps.sessionTokensEqual(invitation.payload?.sessionSignToken, req.params.token)) {
        return res.status(404).send("Invalid QR sign link");
      }
      try {
        assertDocumentMutable(invitation);
      } catch (error) {
        return res.status(409).render("auth-message", {
          title: "Split sheet locked",
          message: error.message || "This split sheet can no longer be changed.",
          details: "Ask the session host for a revision if ownership needs to change.",
          actionHref: "/",
          actionLabel: "Return home",
          debugLink: null
        });
      }
      if (isPast(invitation.payload?.sessionSignTokenExpiresAt)) {
        return res.status(410).render("auth-message", {
          title: "QR sign link expired",
          message: "This studio QR code has expired.",
          details: `Ask the session host to refresh the QR code. Submission ID: ${invitation.id}`,
          actionHref: "/",
          actionLabel: "Return home",
          debugLink: null
        });
      }
      const slotIndex = Number(req.body.slotIndex);
      const invitedSigner = invitation.payload?.contributors?.[slotIndex];
      if (!invitedSigner || !Number.isInteger(slotIndex) || slotIndex < 0) {
        return res.status(400).send("Pick a contributor slot first.");
      }
      if (!emailsEqual(invitedSigner.email, req.webUser.email)) {
        return res.status(403).render("auth-message", {
          title: "Wrong account signed in",
          message: "Sign in with the email on this QR slot to use your passport.",
          details: "Sign out, then open the QR link again.",
          actionHref: null,
          actionLabel: null,
          extraHtml: signOutExtraHtml(),
          debugLink: null
        });
      }
      if (invitedSigner.signedAt) {
        return res.redirect(`/split-sheet/qr/${encodeURIComponent(req.params.id)}/${encodeURIComponent(req.params.token)}?slot=${slotIndex}`);
      }

      let prepared;
      try {
        prepared = await passportService.prepareShare({
          ownerUserId: req.webUser.id,
          sharedFields: selectedShareFields(req.body)
        });
        if (!prepared) {
          return res.redirect(`/split-sheet/qr/${encodeURIComponent(req.params.id)}/${encodeURIComponent(req.params.token)}?slot=${slotIndex}`);
        }
      } catch (error) {
        return res.status(error.statusCode || 400).render("split-qr-sign", {
          doc: invitation,
          token: req.params.token,
          slots: typeof deps.publicQrSlots === "function" ? deps.publicQrSlots(invitation) : [],
          selected: invitedSigner,
          signer: invitedSigner,
          slotIndex,
          joinMode: false,
          joinBlocked: false,
          revisionUrl: null,
          agreementTermsChecksum: typeof deps.agreementTermsChecksum === "function"
            ? deps.agreementTermsChecksum(invitation.payload || {})
            : "",
          fieldOptions: { pro: PRO_OPTIONS, ipi: IPI_OPTIONS, publisher: PUBLISHER_OPTIONS },
          timeline: typeof deps.splitSignerTimeline === "function" ? deps.splitSignerTimeline(invitation) : [],
          passportOffer: await passportOfferForSigner({
            passportService,
            enabled,
            webUser: req.webUser,
            signer: invitedSigner,
            requireEmailVerification: identityOptions.requireEmailVerification,
            shareAction: `/split-sheet/qr/${invitation.id}/${req.params.token}/passport-share`,
            resumeAction: ""
          }),
          error: error.message || "Could not share passport details."
        });
      }

      const mutation = await updateSubmissionWithRetry(req.params.id, async (doc) => {
        if (doc.type !== "split-sheet") return { wrongType: true, skipSave: true };
        try {
          assertDocumentMutable(doc);
        } catch (error) {
          return { immutable: true, message: error.message, skipSave: true };
        }
        if (typeof deps.sessionTokensEqual === "function"
          && !deps.sessionTokensEqual(doc.payload?.sessionSignToken, req.params.token)) {
          return { invalidToken: true, skipSave: true };
        }
        if (isPast(doc.payload?.sessionSignTokenExpiresAt)) return { expired: true, skipSave: true };
        const current = doc.payload?.contributors?.[slotIndex];
        if (!current) return { invalidToken: true, skipSave: true };
        if (current.signedAt) return { alreadySigned: true, skipSave: true };
        const invited = String(current.email || "").trim().toLowerCase();
        Object.assign(current, passportService.applyShareToContributor(current, prepared));
        if (invited) current.email = invited;
        return { shared: true };
      });

      if (mutation.immutable) {
        return res.status(409).render("auth-message", {
          title: "Split sheet locked",
          message: mutation.message || "This split sheet can no longer be changed.",
          details: "Ask the session host for a revision if ownership needs to change.",
          actionHref: "/",
          actionLabel: "Return home",
          debugLink: null
        });
      }
      if (mutation.expired) {
        return res.status(410).render("auth-message", {
          title: "QR sign link expired",
          message: "This studio QR code has expired.",
          details: `Ask the session host to refresh the QR code. Submission ID: ${invitation.id}`,
          actionHref: "/",
          actionLabel: "Return home",
          debugLink: null
        });
      }
      if (!mutation.shared) {
        return res.redirect(
          `/split-sheet/qr/${encodeURIComponent(req.params.id)}/${encodeURIComponent(req.params.token)}?slot=${slotIndex}`
        );
      }

      await passportService.recordShareGrant({
        ownerUserId: req.webUser.id,
        submissionId: invitation.id,
        recipientOwnerUserId: invitation.ownerUserId || null,
        sharedFields: prepared.sharedFields,
        passportId: prepared.passport.id
      });
      return res.redirect(
        `/split-sheet/qr/${encodeURIComponent(req.params.id)}/${encodeURIComponent(req.params.token)}?slot=${slotIndex}&passport=shared`
      );
    }
  );

  router.post(
    "/split-sheet/qr/:id/:token/passport-resume",
    requireFeature,
    submitLimiter,
    async (req, res) => {
      const invitation = await loadSubmission(req.params.id);
      if (!invitation || invitation.type !== "split-sheet") return res.status(404).send("Invalid QR sign link");
      if (typeof deps.sessionTokensEqual === "function"
        && !deps.sessionTokensEqual(invitation.payload?.sessionSignToken, req.params.token)) {
        return res.status(404).send("Invalid QR sign link");
      }
      try {
        assertDocumentMutable(invitation);
      } catch (error) {
        return res.status(409).render("auth-message", {
          title: "Split sheet locked",
          message: error.message || "This split sheet can no longer be changed.",
          details: "Ask the session host for a revision if ownership needs to change.",
          actionHref: "/",
          actionLabel: "Return home",
          debugLink: null
        });
      }
      const slotIndex = Number(req.body.slotIndex);
      stashResume(req, {
        kind: String(req.body.intent || "share").trim() === "save" ? "save_from_signature" : "share",
        mode: "qr",
        submissionId: invitation.id,
        sessionToken: req.params.token,
        slotIndex: Number.isInteger(slotIndex) ? slotIndex : 0
      });
      const authPath = String(req.body.auth || "login") === "signup" ? "/signup" : "/login";
      return res.redirect(`${authPath}?next=${encodeURIComponent("/account/passport-resume")}`);
    }
  );

  const requireApiAuth = typeof deps.requireApiAuth === "function"
    ? deps.requireApiAuth
    : (req, res) => res.status(401).json({ error: "Authentication required." });

  router.get("/api/passport", requireFeature, requireApiAuth, async (req, res) => {
    if (!userHasVerifiedIdentity(req.apiUser, identityOptions)) {
      return res.status(403).json({ error: "Confirm your email before using a passport." });
    }
    const passport = await passportService.getOwnedPassport(req.apiUser.id);
    if (!passport) return res.status(404).json({ error: "Passport not found." });
    return res.json({ passport });
  });

  router.get("/api/passport/lookup", requireFeature, viewLimiter, async (req, res) => {
    const result = await passportService.publicEmailLookup(req.query.email);
    res.setHeader("Cache-Control", "no-store");
    return res.status(404).json(result);
  });

  if (typeof ensureAppHost === "function") {
    app.use(["/account/passport", "/api/passport"], ensureAppHost);
  }
  app.use(router);

  return {
    enabled,
    passportOfferForSigner: (args) => passportOfferForSigner({
      passportService,
      enabled,
      requireEmailVerification: identityOptions.requireEmailVerification,
      ...args
    }),
    userHasVerifiedIdentity,
    passportFromBody,
    fieldLabels,
    signOutExtraHtml
  };
}

module.exports = {
  passportsEnabledFromEnv,
  userHasVerifiedIdentity,
  passportFromBody,
  selectedShareFields,
  fieldLabels,
  passportOfferForSigner,
  mountPassportRoutes,
  signOutExtraHtml
};

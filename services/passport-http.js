const express = require("express");
const { applyContributorFieldChoices, PRO_OPTIONS, IPI_OPTIONS, PUBLISHER_OPTIONS } = require("./contributor-fields");
const { SHAREABLE_FIELD_KEYS } = require("./passport-service");

function passportsEnabledFromEnv(env = process.env) {
  return String(env.PASSPORTS_ENABLED || "false").toLowerCase() === "true";
}

function userHasVerifiedIdentity(user = {}, { requireEmailVerification = true } = {}) {
  if (!user?.id || !user.email) return false;
  if (user.emailVerifiedAt || user.oauthProvider) return true;
  // When the deployment does not require email verification, a signed-in account
  // is already trusted for product surfaces — passports follow the same gate.
  return requireEmailVerification === false;
}

function passportFromBody(body = {}, verifiedEmail = "") {
  let choices = { pro: "", ipi: "", publisherName: "", publisherIpi: "" };
  try {
    choices = applyContributorFieldChoices(body);
  } catch (error) {
    // Soft fields on passport save: keep raw values when choice modes are incomplete.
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
  // Accept shareField[legalName]=on style from checkboxes.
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
    pro: "PRO affiliation",
    ipi: "IPI",
    publisherName: "Publisher",
    publisherIpi: "Publisher IPI",
    managementContact: "Management contact",
    preferredCredits: "Preferred credits",
    phone: "Phone",
    address: "Address",
    role: "Preferred role"
  };
}

/**
 * Build a render model for the invite signing page when the signer may apply a passport.
 * Never reveals whether another party's passport exists.
 */
async function passportOfferForSigner({
  passportService,
  enabled,
  webUser,
  signer,
  requireEmailVerification = true
}) {
  if (!enabled || !passportService || !webUser?.id || !signer?.email) {
    return { enabled: Boolean(enabled), available: false, reason: "not_applicable" };
  }
  if (!userHasVerifiedIdentity(webUser, { requireEmailVerification })) {
    return {
      enabled: true,
      available: false,
      reason: "verify_email",
      message: "Verify your email to use your Artist / Producer Passport on this invite."
    };
  }
  const invited = String(signer.email || "").trim().toLowerCase();
  const signedIn = String(webUser.email || "").trim().toLowerCase();
  if (!invited || invited !== signedIn) {
    return { enabled: true, available: false, reason: "email_mismatch" };
  }
  const passport = await passportService.getOwnedPassport(webUser.id);
  if (!passport) {
    return {
      enabled: true,
      available: false,
      reason: "no_passport",
      message: "Create a passport after you sign to reuse these details next session.",
      manageUrl: "/account/passport"
    };
  }
  return {
    enabled: true,
    available: true,
    passport,
    shareableFields: SHAREABLE_FIELD_KEYS.filter((key) => String(passport[key] || "").trim()),
    fieldLabels: fieldLabels(),
    manageUrl: "/account/passport"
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

  function requireFeature(req, res, next) {
    if (!enabled) return res.status(404).send("Not found");
    return next();
  }

  function requireVerifiedWebUser(req, res, next) {
    if (!userHasVerifiedIdentity(req.webUser, identityOptions)) {
      return res.status(403).render("auth-message", {
        title: "Verify your email",
        message: "An Artist / Producer Passport needs a verified identity.",
        details: "Verify the email on your account, then return to create or update your passport. Passwordless invite links prove email for one sheet only; a passport is reusable across sessions.",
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

  router.get("/account/passport", requireFeature, requireWebAuth, requireVerifiedWebUser, viewLimiter, async (req, res) => {
    const notice = String(req.query.notice || "");
    return renderPassportPage(req, res, { notice });
  });

  router.post("/account/passport", requireFeature, requireWebAuth, requireVerifiedWebUser, submitLimiter, async (req, res) => {
    try {
      const passport = passportFromBody(req.body, req.webUser.email);
      if (!passport.legalName) {
        return renderPassportPage(req, res, { error: "Legal name is required for your passport." });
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

  router.post(
    "/account/passport/save-from-signature",
    requireFeature,
    requireWebAuth,
    requireVerifiedWebUser,
    submitLimiter,
    async (req, res) => {
      const submissionId = String(req.body.submissionId || "").trim();
      const signerToken = String(req.body.signerToken || "").trim();
      if (!submissionId || !signerToken) {
        return res.redirect("/account/passport?notice=missing");
      }
      const doc = await loadSubmission(submissionId);
      const signer = (doc?.payload?.contributors || []).find((row) => row.signerToken === signerToken);
      if (!doc || !signer?.signedAt) {
        return res.redirect("/account/passport?notice=missing");
      }
      const invited = String(signer.email || "").trim().toLowerCase();
      const signedIn = String(req.webUser.email || "").trim().toLowerCase();
      if (!invited || invited !== signedIn) {
        return res.status(403).render("auth-message", {
          title: "Wrong account",
          message: "This signature belongs to a different email than the account you are signed in with.",
          details: "Sign in with the invited email to save those details to your passport.",
          actionHref: "/account/passport",
          actionLabel: "Open passport",
          debugLink: null
        });
      }
      await passportService.upsertOwnedPassport({
        ownerUserId: req.webUser.id,
        verifiedEmail: req.webUser.email,
        passport: {
          legalName: signer.legalName,
          stageName: signer.stageName,
          email: req.webUser.email,
          pro: signer.pro,
          ipi: signer.ipi,
          publisherName: signer.publisherName,
          publisherIpi: signer.publisherIpi,
          managementContact: String(req.body.managementContact || "").trim(),
          preferredCredits: String(req.body.preferredCredits || signer.preferredCredits || "").trim(),
          phone: signer.phone,
          address: signer.address,
          role: signer.role
        }
      });
      return res.redirect("/account/passport?notice=saved_from_signature");
    }
  );

  // Apply selected passport fields into an unsigned invite slot. Does not sign the sheet.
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
      const invited = String(invitedSigner.email || "").trim().toLowerCase();
      const signedIn = String(req.webUser.email || "").trim().toLowerCase();
      if (!invited || invited !== signedIn) {
        return res.status(403).render("auth-message", {
          title: "Wrong account signed in",
          message: "You are signed in as a different person than this invitation.",
          details: "Sign out, then open the invite link again to share passport details.",
          actionHref: "/logout",
          actionLabel: "Sign out",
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
          details: `Ask the split-sheet creator to resend your invitation. Submission ID: ${invitation.id}`,
          actionHref: "/",
          actionLabel: "Return home",
          debugLink: null
        });
      }

      try {
        const { sharedProfile } = await passportService.approveShare({
          ownerUserId: req.webUser.id,
          submissionId: invitation.id,
          recipientOwnerUserId: invitation.ownerUserId || null,
          sharedFields: selectedShareFields(req.body)
        });

        await updateSubmissionWithRetry(req.params.id, async (doc) => {
          if (doc.type !== "split-sheet") return { wrongType: true, skipSave: true };
          const contributors = doc.payload?.contributors || [];
          const signerIndex = contributors.findIndex((c) => c.signerToken === req.params.token);
          if (signerIndex < 0) return { invalidToken: true, skipSave: true };
          const current = contributors[signerIndex];
          if (current.signedAt) return { alreadySigned: true, skipSave: true };
          Object.assign(current, sharedProfile);
          // Invite email remains the identity lock for the slot.
          current.email = invited;
          current.passportShareApprovedAt = new Date().toISOString();
          return { shared: true };
        });
      } catch (error) {
        const passportOffer = await passportOfferForSigner({
          passportService,
          enabled,
          webUser: req.webUser,
          signer: invitedSigner
        });
        return res.status(error.statusCode || 400).render("split-sign", {
          doc: invitation,
          signer: invitedSigner,
          timeline: typeof deps.splitSignerTimeline === "function" ? deps.splitSignerTimeline(invitation) : [],
          agreementTermsChecksum: typeof deps.agreementTermsChecksum === "function"
            ? deps.agreementTermsChecksum(invitation.payload || {})
            : "",
          fieldOptions: { pro: PRO_OPTIONS, ipi: IPI_OPTIONS, publisher: PUBLISHER_OPTIONS },
          passportOffer,
          error: error.message || "Could not share passport details.",
          success: null
        });
      }

      return res.redirect(
        `/split-sheet/sign/${encodeURIComponent(req.params.id)}/${encodeURIComponent(req.params.token)}?passport=shared`
      );
    }
  );

  // Owner-only JSON read. No email lookup endpoint is exposed for other parties.
  const requireApiAuth = typeof deps.requireApiAuth === "function"
    ? deps.requireApiAuth
    : (req, res) => res.status(401).json({ error: "Authentication required." });

  router.get("/api/passport", requireFeature, requireApiAuth, async (req, res) => {
    if (!userHasVerifiedIdentity(req.apiUser, identityOptions)) {
      return res.status(403).json({ error: "Verified identity required for passport access." });
    }
    const passport = await passportService.getOwnedPassport(req.apiUser.id);
    if (!passport) return res.status(404).json({ error: "Passport not found." });
    return res.json({ passport });
  });

  // Enumeration sink: always identical. Looking up an email never reveals passport existence.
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
    fieldLabels
  };
}

module.exports = {
  passportsEnabledFromEnv,
  userHasVerifiedIdentity,
  passportFromBody,
  selectedShareFields,
  fieldLabels,
  passportOfferForSigner,
  mountPassportRoutes
};

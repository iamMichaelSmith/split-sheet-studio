try {
  require("dotenv").config();
} catch {}
const express = require("express");
const compression = require("compression");
const { rateLimit } = require("express-rate-limit");
const session = require("express-session");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const Stripe = require("stripe");
const nodemailer = require("nodemailer");
const PDFDocument = require("pdfkit");
const SVGtoPDF = require("svg-to-pdfkit");
const { S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand, HeadBucketCommand } = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");
const { SESv2Client, SendEmailCommand, ListEmailIdentitiesCommand } = require("@aws-sdk/client-sesv2");
const { RedisStore } = require("connect-redis");
const { RedisStore: RateLimitRedisStore } = require("rate-limit-redis");
const { createClient } = require("redis");
const { nanoid } = require("nanoid");
const { createRemoteJWKSet, SignJWT, importPKCS8, jwtVerify } = require("jose");
const { createAuthService, ApiAuthError } = require("./services/auth-service");
const { createDatabaseService } = require("./services/database-service");
const { createContactService } = require("./services/contact-service");
const { createEmailJourneyService, journeyEmail, JOURNEYS } = require("./services/email-journey-service");
const { createCollaboratorService } = require("./services/collaborator-service");
const { createBrandingService } = require("./services/branding-service");
const {
  buildQrDataUrl,
  buildQrPngBuffer,
  ensureSessionSignToken,
  publicQrSlots,
  redistributeWithJoin,
  sessionSignUrl,
  sessionTokensEqual
} = require("./services/session-qr");
const {
  checksumForSubmission,
  publicVerificationView,
  verificationIdFor,
  verificationUrlFor
} = require("./services/verification-service");
const {
  applyPresetToContributors,
  autoBalanceTo100,
  producerFiftySplitRest,
  splitEvenly
} = require("./services/split-presets");
const { validateProductionRuntime } = require("./services/runtime-config");
const { createStorefrontService } = require("./services/storefront-service");
const { createSubmissionService } = require("./services/submission-service");
const { createLaunchStore } = require("./services/launch-store");
const { createBillingService } = require("./services/billing-service");
const {
  measurementIdFromEnv,
  sanitizeGaEvent,
  purchaseParamsFromStripeSession,
  claimPurchaseOnce
} = require("./services/analytics");
const {
  PLAN_DEFINITIONS,
  buildUsageSummary,
  normalizePlanKey,
  planForUser
} = require("./services/plan-service");
const { listPosts, getPostBySlug } = require("./content/blog-posts");
const { commonNotice, getLegalPage, listLegalPages, updatedLabel: legalUpdatedLabel } = require("./content/legal-pages");
const {
  SplitSheetValidationError,
  buildSplitSheetDraftPayload,
  buildSplitSheetPayload,
  detailSplitSheet,
  includesCompositionRights,
  includesMasterRights,
  normalizeRightsScope,
  splitTotals,
  summarizeSplitSheet
} = require("./services/split-sheet-service");
const {
  agreementTermsChecksum,
  assertAllSignaturesMatchAgreement,
  assertClientSawCurrentTerms,
  assertDocumentMutable,
  assertOwnershipUnlockedOrUnchanged,
  assertQrJoinAllowed,
  bindSignatureToAgreement,
  hasSignedContributor,
  isCompletedDocument,
  sharesAreFrozen,
  signatureMatchesAgreement,
  stampAgreementBinding,
  stripClientLegacyBindingMarkers,
  AGREEMENT_BINDING_VERSION,
  isLegacyAgreementBinding,
  legacySignatureEvidenceLabel,
  isServerLegacyMigratedSignature,
  isDisplayLegacyUnverifiedSignature
} = require("./services/agreement-integrity");
const { validateSignatureImage } = require("./services/signature-image");
const {
  PRO_OPTIONS,
  IPI_OPTIONS,
  PUBLISHER_OPTIONS,
  applyContributorFieldChoices,
  choiceModesFromContributor,
  pdfFieldLabel
} = require("./services/contributor-fields");
const { csvCell } = require("./services/csv-format");
const {
  splitSheetSongLabel,
  splitSheetVersionNumber,
  splitSheetVersionSuffix
} = require("./services/split-sheet-version");
const { clientIpKey: trustedClientIpKey, trustProxyHops, trustedClientIp } = require("./services/client-ip");
const { createMonitoring } = require("./services/monitoring");
const { getFreeSplitSheetTemplatePdfBuffer } = require("./services/free-template-pdf");
const {
  buildMlcReadyRows,
  buildRegistrationSummary,
  filterCompletedOwnedSheets,
  mlcBulkExportEnabled: mlcBulkExportEnabledForPlan,
  registrationCsvMatrix
} = require("./services/registration-export-service");
const {
  CHECKIN_STATUS,
  addCheckInParticipant,
  checkInOpen,
  closeCheckInSession,
  assertValidCheckInToken,
  ensureCheckInPayload,
  getCheckInState,
  isCheckInDoc,
  lockCheckInSession,
  publicCheckInRoster,
  removeCheckInParticipant
} = require("./services/checkin-session-service");
const monitoring = createMonitoring({ environment: process.env });

const app = express();
app.disable("x-powered-by");
const PORT = process.env.PORT || 5050;
const HOST = process.env.HOST || "0.0.0.0";
const baseUrl = process.env.PUBLIC_BASE_URL || `http://localhost:${PORT}`;
const baseOrigin = new URL(baseUrl);
const appHost = baseOrigin.hostname.toLowerCase();
const rootDomain = String(process.env.ROOT_DOMAIN || appHost.replace(/^app\./, "")).toLowerCase();
const marketingHosts = new Set([rootDomain, `www.${rootDomain}`].filter(Boolean));
const trustProxy = String(process.env.TRUST_PROXY || "false").toLowerCase() === "true";
const proxyHopCount = trustProxyHops(process.env);
const dbProvider = process.env.DB_PROVIDER || "sqlite";
const sessionStoreMode = String(process.env.SESSION_STORE || (process.env.REDIS_URL ? "redis" : "memory")).toLowerCase();
const dataDir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, "data");
const submissionsDir = path.join(dataDir, "submissions");
const pdfDir = path.join(dataDir, "pdfs");
const authDbPath = process.env.DB_PATH ? path.resolve(process.env.DB_PATH) : path.join(dataDir, "app.db");
const pdfLogoMarkPath = path.join(__dirname, "public", "pdf-logo-mark.png");
const cookieSecure = String(process.env.COOKIE_SECURE || "false") === "true";
const productionRuntime = String(process.env.NODE_ENV || "").toLowerCase() === "production";
const appBuildCommit = String(process.env.APP_BUILD_COMMIT || "").trim();
const appReleaseId = String(process.env.APP_RELEASE_ID || "").trim();
// Prefer the commit baked into the image so a stale APP_RELEASE_ID cannot misidentify the build.
const appReleaseLabel = appBuildCommit && appBuildCommit !== "unknown"
  ? appBuildCommit
  : (appReleaseId || "development");
const csrfProtectionEnabled = String(process.env.CSRF_PROTECTION_ENABLED || (productionRuntime ? "true" : "false")).toLowerCase() === "true";
const cookieMaxAgeMs = 1000 * 60 * 60 * 8;
const sessionTtlSeconds = Math.max(60, Math.floor(cookieMaxAgeMs / 1000));
const redisPrefix = process.env.REDIS_PREFIX || "splitsheet:sess:";
const pdfStorageMode = String(process.env.PDF_STORAGE || (process.env.S3_BUCKET ? "s3" : "local")).toLowerCase();
const s3Bucket = process.env.S3_BUCKET || "";
const s3Region = process.env.S3_REGION || process.env.AWS_REGION || "us-east-1";
const s3Prefix = String(process.env.S3_PREFIX || "final-pdfs/").replace(/^\/+/, "").replace(/\/+$/, "");
const authDebugTokens = String(process.env.AUTH_DEBUG_TOKENS || "false").toLowerCase() === "true";
const requireEmailVerification = String(process.env.REQUIRE_EMAIL_VERIFICATION || "false").toLowerCase() === "true";
const supportEmail = process.env.SUPPORT_EMAIL || "Contact@blakmarigold.com";
const ownerUsageEmail = String(process.env.OWNER_EMAIL || "").trim().toLowerCase();
const rawStripeSecretKey = String(process.env.STRIPE_SECRET_KEY || "").trim();
const rawStripeWebhookSecret = String(process.env.STRIPE_WEBHOOK_SECRET || "").trim();
const stripeSecretKey = /^(disabled|unset|none|null)$/i.test(rawStripeSecretKey) ? "" : rawStripeSecretKey;
const stripeWebhookSecret = /^(disabled|unset|none|null)$/i.test(rawStripeWebhookSecret) ? "" : rawStripeWebhookSecret;
const stripePluginPriceUsdCents = Number(process.env.STRIPE_PLUGIN_PRICE_USD_CENTS || 2900);
const stripePluginProductSku = process.env.STRIPE_PLUGIN_PRODUCT_SKU || "splitsheet-studio-vst3";
const stripePluginProductName = process.env.STRIPE_PLUGIN_PRODUCT_NAME || "Split Sheet Studio VST3 Plugin";
const stripePluginProductDescription = process.env.STRIPE_PLUGIN_PRODUCT_DESCRIPTION || "Compact split-sheet workflow inside your DAW with hosted account, email delivery, and signed session records.";
const standalonePluginCheckoutEnabled = String(process.env.STANDALONE_PLUGIN_CHECKOUT_ENABLED || "false").toLowerCase() === "true";
const pluginVersionLabel = process.env.PLUGIN_VERSION_LABEL || "0.1.2";
const pluginLatestVersionLabel = process.env.PLUGIN_LATEST_VERSION_LABEL || pluginVersionLabel;
const pluginMinimumSupportedVersion = process.env.PLUGIN_MINIMUM_SUPPORTED_VERSION || "";
const pluginReleaseNotesUrl = process.env.PLUGIN_RELEASE_NOTES_URL || `${baseUrl}/pricing`;
const pluginDownloadUrl = process.env.PLUGIN_DOWNLOAD_URL || "";
const pluginDownloadBucket = process.env.PLUGIN_DOWNLOAD_BUCKET || s3Bucket;
const pluginDownloadKey = process.env.PLUGIN_DOWNLOAD_KEY || `downloads/SplitSheetStudio-Setup-${pluginVersionLabel}.exe`;
const pluginDownloadPath = process.env.PLUGIN_DOWNLOAD_PATH ? path.resolve(process.env.PLUGIN_DOWNLOAD_PATH) : "";
const macPluginDownloadUrl = process.env.MAC_PLUGIN_DOWNLOAD_URL || "";
const macPluginDownloadBucket = process.env.MAC_PLUGIN_DOWNLOAD_BUCKET || pluginDownloadBucket;
const macPluginDownloadKey = process.env.MAC_PLUGIN_DOWNLOAD_KEY || `downloads/SplitSheetStudio-${pluginVersionLabel}-macOS.pkg`;
const macPluginDownloadPath = process.env.MAC_PLUGIN_DOWNLOAD_PATH ? path.resolve(process.env.MAC_PLUGIN_DOWNLOAD_PATH) : "";
const macPluginDownloadEnabled = String(process.env.MAC_PLUGIN_DOWNLOAD_ENABLED || "false").toLowerCase() === "true"
  || Boolean(macPluginDownloadUrl || macPluginDownloadPath);
const signerLinkTtlHours = Math.max(1, Number(process.env.SIGNER_LINK_TTL_HOURS || 168));
const signerReminderAfterHours = Math.max(1, Number(process.env.SIGNER_REMINDER_AFTER_HOURS || 24));
const signerReminderIntervalMinutes = Math.max(5, Number(process.env.SIGNER_REMINDER_INTERVAL_MINUTES || 60));
const automaticSignerReminders = String(process.env.AUTO_SIGNER_REMINDERS || "false").toLowerCase() === "true";
const analyticsMeasurementId = measurementIdFromEnv(process.env.GA_MEASUREMENT_ID);
const analyticsLinkerDomains = [...new Set([rootDomain, `www.${rootDomain}`, appHost].filter(Boolean))];
const analyticsDebug = String(process.env.GA_DEBUG || "").toLowerCase() === "true";
const contactExportToken = String(process.env.CONTACT_EXPORT_TOKEN || "").trim();
const onboardingAutomationToken = String(process.env.ONBOARDING_AUTOMATION_TOKEN || "").trim();
const emailJourneysEnabled = process.env.EMAIL_JOURNEYS_ENABLED === "true";
const emailJourneyMode = process.env.EMAIL_JOURNEYS_MODE || "beta";
const emailJourneyBetaRecipients = String(process.env.EMAIL_JOURNEY_BETA_RECIPIENTS || "").split(",").map(email => email.trim().toLowerCase()).filter(Boolean);
const emailJourneyDayMinutes = emailJourneyMode === "beta" ? Math.max(1, Number(process.env.EMAIL_JOURNEY_DAY_MINUTES || 1440)) : 1440;
if (!["beta", "production"].includes(emailJourneyMode)) throw new Error("EMAIL_JOURNEYS_MODE must be beta or production");
if (emailJourneysEnabled && emailJourneyMode === "beta" && !emailJourneyBetaRecipients.length) throw new Error("Beta email journeys require an explicit recipient allowlist");
if (onboardingAutomationToken && onboardingAutomationToken.length < 32) throw new Error("ONBOARDING_AUTOMATION_TOKEN must contain at least 32 characters");
if (emailJourneysEnabled && !onboardingAutomationToken) throw new Error("EMAIL_JOURNEYS_ENABLED requires ONBOARDING_AUTOMATION_TOKEN");
const oauthProviderConfigs = {
  google: {
    label: "Google",
    clientId: String(process.env.GOOGLE_CLIENT_ID || "").trim(),
    clientSecret: String(process.env.GOOGLE_CLIENT_SECRET || "").trim(),
    authUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    jwksUrl: "https://www.googleapis.com/oauth2/v3/certs",
    issuer: "https://accounts.google.com",
    scope: "openid email profile"
  },
  apple: {
    label: "Apple",
    clientId: String(process.env.APPLE_CLIENT_ID || "").trim(),
    clientSecret: String(process.env.APPLE_CLIENT_SECRET || "").trim(),
    teamId: String(process.env.APPLE_TEAM_ID || "").trim(),
    keyId: String(process.env.APPLE_KEY_ID || "").trim(),
    privateKey: String(process.env.APPLE_PRIVATE_KEY || "").trim(),
    privateKeyPath: String(process.env.APPLE_PRIVATE_KEY_PATH || "").trim(),
    authUrl: "https://appleid.apple.com/auth/authorize",
    tokenUrl: "https://appleid.apple.com/auth/token",
    jwksUrl: "https://appleid.apple.com/auth/keys",
    issuer: "https://appleid.apple.com",
    scope: "openid email name",
    responseMode: "form_post"
  }
};
const oauthJwks = {};

validateProductionRuntime({
  environment: process.env,
  baseUrl,
  dbProvider,
  sessionStoreMode,
  cookieSecure,
  pdfStorageMode
});

fs.mkdirSync(submissionsDir, { recursive: true });
fs.mkdirSync(pdfDir, { recursive: true });

let redisClient = null;
let s3Client = null;
let redisStore = null;
let redisReady = Promise.resolve();

if (sessionStoreMode === "redis") {
  if (!process.env.REDIS_URL) {
    throw new Error("SESSION_STORE=redis requires REDIS_URL");
  }
  redisClient = createClient({ url: process.env.REDIS_URL });
  redisClient.on("error", (err) => {
    console.error("Redis session store error:", err.message || err);
  });
  redisStore = new RedisStore({
    client: redisClient,
    prefix: redisPrefix,
    ttl: sessionTtlSeconds
  });
  redisReady = redisClient.connect().then(() => {
    console.log(`Redis session store connected (${redisPrefix})`);
  });
}

const s3Needed = pdfStorageMode === "s3"
  || Boolean(pluginDownloadBucket && pluginDownloadKey)
  || Boolean(macPluginDownloadBucket && macPluginDownloadKey);
if (pdfStorageMode === "s3" && !s3Bucket) {
  throw new Error("PDF_STORAGE=s3 requires S3_BUCKET");
}
if (s3Needed) {
  s3Client = new S3Client({ region: s3Region });
}
if (sessionStoreMode === "memory" && productionRuntime) {
  console.warn("SESSION_STORE=memory in production: web sessions stay on each ECS task. Use ALB sticky sessions or keep a single task, or set SESSION_STORE=redis.");
}

const stripeClient = stripeSecretKey ? new Stripe(stripeSecretKey) : null;
const stripeEnabled = Boolean(stripeClient);

app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));
app.locals.siteSchema = require("./content/site-schema");
app.locals.PRO_OPTIONS = PRO_OPTIONS;
app.locals.IPI_OPTIONS = IPI_OPTIONS;
app.locals.PUBLISHER_OPTIONS = PUBLISHER_OPTIONS;
app.locals.choiceModesFromContributor = choiceModesFromContributor;
if (trustProxy) {
  // Cloudflare Tunnel → Caddy → Node is typically two hops (override with TRUST_PROXY_HOPS).
  app.set("trust proxy", proxyHopCount || 2);
}
app.use("/api/stripe/webhook", express.raw({ type: "application/json", limit: "2mb" }));
app.use(compression({
  threshold: 1024,
  brotli: { enabled: true, zlib: {} }
}));
app.use(express.urlencoded({ limit: "10mb", extended: true }));
app.use(express.json({ limit: "10mb" }));
app.use((req, res, next) => {
  const requestId = String(req.headers["x-request-id"] || crypto.randomUUID());
  const startedAt = Date.now();
  req.requestId = requestId;
  res.setHeader("X-Request-ID", requestId);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-DNS-Prefetch-Control", "off");
  res.setHeader("X-Permitted-Cross-Domain-Policies", "none");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Resource-Policy", "same-site");
  res.setHeader("Origin-Agent-Cluster", "?1");
  res.locals.cspNonce = crypto.randomBytes(18).toString('base64');
  res.setHeader("Content-Security-Policy", [
    "default-src 'self'",
    "base-uri 'self'",
    "connect-src 'self' https://www.google-analytics.com https://*.google-analytics.com https://analytics.google.com https://*.analytics.google.com https://www.google.com https://www.googletagmanager.com https://*.g.doubleclick.net",
    "font-src 'self' data:",
    "form-action 'self' https://checkout.stripe.com https://billing.stripe.com",
    "frame-ancestors 'none'",
    "img-src 'self' data: blob: https://www.google-analytics.com https://analytics.google.com https://www.google.com https://www.googletagmanager.com",
    "media-src 'self'",
    "object-src 'none'",
    `script-src 'self' 'nonce-${res.locals.cspNonce}' https://www.googletagmanager.com`,
    "style-src 'self' 'unsafe-inline'"
  ].join("; "));
  if (req.secure || trustProxy) {
    res.setHeader("Strict-Transport-Security", "max-age=15552000; includeSubDomains");
  }
  // Exact private app routes only — do not match public assets like /split-sheet-studio-logo.png
  if (
    req.path === "/account" || req.path.startsWith("/account/")
    || req.path === "/admin" || req.path.startsWith("/admin/")
    || req.path === "/split-sheet" || req.path.startsWith("/split-sheet/")
    || req.path === "/verify-email" || req.path.startsWith("/verify-email/")
    || req.path.startsWith("/api/")
  ) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
  }
  if (req.path === "/verify-email" || req.path.startsWith("/verify-email/")) {
    // Keep CSRF-compatible origin for any follow-on same-origin posts from auth pages.
    res.setHeader("Referrer-Policy", "strict-origin");
  }
  res.on("finish", () => {
    if (req.path.startsWith("/style") || req.path.startsWith("/premium") || req.path.match(/\.(png|jpe?g|gif|webp|avif|svg|ico|woff2?|css|js|mp4)$/i)) return;
    console.log(JSON.stringify({
      event: "http_request",
      requestId,
      method: req.method,
      path: req.route?.path || '[unmatched]',
      statusCode: res.statusCode,
      durationMs: Date.now() - startedAt,
      at: nowIso()
    }));
  });
  next();
});
app.use(preferNonWwwHost);
const staticAssetMaxAgeMs = productionRuntime ? 1000 * 60 * 60 * 24 * 30 : 0;
app.use(express.static(path.join(__dirname, "public"), {
  etag: true,
  lastModified: true,
  maxAge: staticAssetMaxAgeMs,
  setHeaders(res, filePath) {
    if (/\.(?:avif|webp|png|jpe?g|gif|svg|ico|woff2?|mp4)$/i.test(filePath)) {
      res.setHeader("Cache-Control", productionRuntime
        ? "public, max-age=31536000, immutable"
        : "public, max-age=0");
      return;
    }
    if (/\.(?:css|js)$/i.test(filePath)) {
      res.setHeader("Cache-Control", productionRuntime
        ? "public, max-age=86400, must-revalidate"
        : "public, max-age=0");
    }
  }
}));
app.use("/vendor/signature_pad", express.static(path.join(__dirname, "node_modules", "signature_pad", "dist"), {
  maxAge: staticAssetMaxAgeMs
}));
app.use(session({
  name: "sss.sid",
  store: redisStore || undefined,
  secret: process.env.SESSION_SECRET || crypto.randomBytes(48).toString("hex"),
  resave: false,
  saveUninitialized: false,
  rolling: true,
  proxy: trustProxy,
  cookie: {
    httpOnly: true,
    sameSite: "lax",
    secure: cookieSecure,
    maxAge: cookieMaxAgeMs
  }
}));
app.use((req, res, next) => {
  rememberAttribution(req);
  res.locals.attribution = req.session?.attribution || null;
  next();
});
const allowedWebOrigins = new Set([
  baseOrigin.origin,
  `${baseOrigin.protocol}//${rootDomain}`,
  `${baseOrigin.protocol}//www.${rootDomain}`
]);
app.use((req, res, next) => {
  res.locals.gaMeasurementId = isStagingHost(req) ? "" : analyticsMeasurementId;
  res.locals.analyticsLinkerDomains = analyticsLinkerDomains;
  res.locals.gaDebug = analyticsDebug;
  res.locals.consumeGaEvents = () => {
    const pending = Array.isArray(req.session?.gaEvents) ? req.session.gaEvents : [];
    if (req.session && pending.length) req.session.gaEvents = [];
    return pending;
  };
  if (!csrfProtectionEnabled || ["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  if (req.path.startsWith("/api/") || req.path === "/auth/apple/callback") return next();

  const originHeader = String(req.headers.origin || "").trim();
  const refererHeader = String(req.headers.referer || "").trim();
  let requestOrigin = originHeader;
  if (!requestOrigin && refererHeader) {
    try { requestOrigin = new URL(refererHeader).origin; } catch {}
  }
  if (requestOrigin && allowedWebOrigins.has(requestOrigin)) return next();

  if (req.path.startsWith("/api/")) return apiError(res, 403, "Cross-site request blocked.");
  return res.status(403).render("auth-message", {
    title: "Request blocked",
    message: "This form request could not be verified.",
    details: "Reload the page and try again. If the problem continues, contact support.",
    actionHref: safeRedirectPath(req.get("referer"), "/"),
    actionLabel: "Return to the app",
    debugLink: null,
    supportEmail
  });
});

function nowIso() { return new Date().toISOString(); }
function randomToken(size = 32) { return crypto.randomBytes(size).toString("hex"); }
function uniq(arr) { return [...new Set(arr.filter(Boolean))]; }
function isAffirmative(value) { return ["yes", "true", "1", "on"].includes(String(value || "").trim().toLowerCase()); }
function hoursFromNow(hours) { return new Date(Date.now() + (hours * 60 * 60 * 1000)).toISOString(); }
function isPast(value) { const time = new Date(value || 0).getTime(); return Number.isFinite(time) && time > 0 && time <= Date.now(); }
function constantTimeEqual(leftValue, rightValue) {
  const left = Buffer.from(String(leftValue || ""));
  const right = Buffer.from(String(rightValue || ""));
  if (!left.length || left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}
function rightsScopeLabel(value) {
  const scope = normalizeRightsScope(value);
  if (scope === "master") return "Master recording ownership";
  if (scope === "composition-and-master") return "Songwriting/publishing and master recording ownership";
  return "Songwriting and publishing";
}
function appendAuditEvent(doc, event) {
  doc.payload = doc.payload || {};
  doc.payload.auditTrail = Array.isArray(doc.payload.auditTrail) ? doc.payload.auditTrail : [];
  doc.payload.auditTrail.push({ ...event, at: event.at || nowIso() });
}
function pdfDownloadFilename(id, kind = "final") { return `split-sheet-${id}-${kind}.pdf`; }
const pdfLinkTtlHours = Math.max(1, Number(process.env.PDF_LINK_TTL_HOURS || 168));
function pdfLinkSecret() {
  const secret = process.env.PDF_LINK_SECRET || process.env.API_TOKEN_SECRET || process.env.SESSION_SECRET || "";
  if (productionRuntime && !secret) {
    throw new Error("PDF_LINK_SECRET must be configured in production");
  }
  return secret || "split-sheet-studio-local-pdf-links";
}
function fallbackPdfAccessToken(doc) {
  return crypto
    .createHmac("sha256", pdfLinkSecret())
    .update(`${doc.id}:${doc.createdAt || ""}`)
    .digest("hex");
}
function mintPdfAccessToken(doc, { ttlHours = pdfLinkTtlHours, purpose = "final" } = {}) {
  const expiresAtMs = Date.now() + (ttlHours * 60 * 60 * 1000);
  const expiresAt = new Date(expiresAtMs).toISOString();
  const nonce = nanoid(12);
  const epoch = String(doc?.payload?.pdfLinkEpoch || "1");
  const kind = purpose === "interim" ? "interim" : "final";
  const signature = crypto
    .createHmac("sha256", pdfLinkSecret())
    .update(`${doc.id}:${expiresAt}:${nonce}:${epoch}:${kind}`)
    .digest("hex");
  return {
    token: `${Buffer.from(expiresAt).toString("base64url")}.${nonce}.${kind}.${signature}`,
    expiresAt,
    purpose: kind
  };
}
function parsePdfAccessToken(rawToken) {
  const value = String(rawToken || "").trim();
  if (!value) return null;
  const parts = value.split(".");
  // v2 tokens: expires.nonce.purpose.signature
  if (parts.length === 4) {
    try {
      const expiresAt = Buffer.from(parts[0], "base64url").toString("utf8");
      return { expiresAt, nonce: parts[1], purpose: parts[2], signature: parts[3], token: value, version: 2 };
    } catch {
      return null;
    }
  }
  // v1 minted tokens: expires.nonce.signature
  if (parts.length === 3) {
    try {
      const expiresAt = Buffer.from(parts[0], "base64url").toString("utf8");
      return { expiresAt, nonce: parts[1], purpose: "final", signature: parts[2], token: value, version: 1 };
    } catch {
      return { legacy: true, token: value };
    }
  }
  return { legacy: true, token: value };
}
const PDF_LEGACY_GRACE_DAYS = Number(process.env.PDF_LEGACY_LINK_GRACE_DAYS || 90);
// Grace starts at the persisted deploy/rollout instant (see resolvePdfLegacyRolloutAt).
// Optional env PDF_LEGACY_LINK_ROLLOUT_AT overrides and is stored on first boot if missing.
let pdfLegacyRolloutAtIso = String(process.env.PDF_LEGACY_LINK_ROLLOUT_AT || "").trim() || null;
const PDF_LEGACY_ROLLOUT_OP_ID = "pdf_legacy_link_rollout_at";
const REVISION_PENDING_TTL_DAYS = Math.max(1, Number(process.env.REVISION_PENDING_TTL_DAYS || 30));
const finalPdfRegenInFlight = new Map();
function pdfLegacyRolloutMs() {
  const parsed = Date.parse(pdfLegacyRolloutAtIso || "");
  return Number.isFinite(parsed) ? parsed : Date.now();
}
function documentAllowsLegacyPdfToken(doc) {
  // Permanent v0 tokens only for pre-v2 documents still inside the grace window.
  const version = Number(doc?.payload?.pdfLinkVersion || 0);
  if (version >= 2) return false;
  if (doc?.payload?.pdfAccessRevokedAt) return false;
  scheduleLegacyPdfExpiration(doc);
  const expireAt = doc?.payload?.pdfLegacyLinksExpireAt;
  if (!expireAt) return false;
  return !isPast(expireAt);
}
function scheduleLegacyPdfExpiration(doc) {
  doc.payload = doc.payload || {};
  if (Number(doc.payload.pdfLinkVersion || 0) >= 2) return doc;
  if (!doc.payload.pdfLegacyLinksExpireAt) {
    const days = Number.isFinite(PDF_LEGACY_GRACE_DAYS) && PDF_LEGACY_GRACE_DAYS > 0 ? PDF_LEGACY_GRACE_DAYS : 90;
    const baseMs = pdfLegacyRolloutMs();
    doc.payload.pdfLegacyLinksExpireAt = new Date(baseMs + (days * 24 * 60 * 60 * 1000)).toISOString();
    doc.payload.pdfLegacyLinkPolicy = `Permanent pre-v2 download tokens remain valid until ${doc.payload.pdfLegacyLinksExpireAt}. After that date, request a fresh link or download from the vault. Completing a revision archives the previous record and revokes its emailed links.`;
  }
  return doc;
}
function pdfAccessTokenValid(doc, rawToken, { purpose = "final" } = {}) {
  const parsed = parsePdfAccessToken(rawToken);
  if (!parsed) return false;
  if (parsed.legacy) {
    if (!documentAllowsLegacyPdfToken(doc)) return false;
    const expected = String(doc?.payload?.pdfAccessToken || fallbackPdfAccessToken(doc));
    return constantTimeEqual(expected, parsed.token);
  }
  if (isPast(parsed.expiresAt)) return false;
  if (String(parsed.purpose || "final") !== String(purpose || "final")) return false;
  const epoch = String(doc?.payload?.pdfLinkEpoch || "1");
  if (parsed.version === 2) {
    const expected = crypto
      .createHmac("sha256", pdfLinkSecret())
      .update(`${doc.id}:${parsed.expiresAt}:${parsed.nonce}:${epoch}:${parsed.purpose || "final"}`)
      .digest("hex");
    return constantTimeEqual(expected, parsed.signature);
  }
  // v1 minted tokens omit epoch in the HMAC. Treat any revocation or epoch bump as invalid.
  if (doc?.payload?.pdfAccessRevokedAt || Number(epoch) > 1) return false;
  const expectedV1 = crypto
    .createHmac("sha256", pdfLinkSecret())
    .update(`${doc.id}:${parsed.expiresAt}:${parsed.nonce}`)
    .digest("hex");
  return constantTimeEqual(expectedV1, parsed.signature);
}
function ensurePdfAccessToken(doc) {
  doc.payload = doc.payload || {};
  // Do not silently upgrade unversioned legacy docs (permanent token era) to v2.
  // Absence of pdfLinkVersion with an existing pdfAccessToken means pre-v2 / legacy.
  const hasLegacyPermanentToken = Boolean(doc.payload.pdfAccessToken)
    && (doc.payload.pdfLinkVersion == null || doc.payload.pdfLinkVersion === "" || Number(doc.payload.pdfLinkVersion) === 0);
  if (!hasLegacyPermanentToken && (doc.payload.pdfLinkVersion == null || doc.payload.pdfLinkVersion === "")) {
    doc.payload.pdfLinkVersion = 2;
  }
  if (!doc.payload.pdfLinkEpoch) doc.payload.pdfLinkEpoch = "1";
  scheduleLegacyPdfExpiration(doc);
  // Stable secret material remains for account-authorized downloads and legacy pre-release docs.
  if (!doc.payload.pdfAccessToken) {
    doc.payload.pdfAccessToken = fallbackPdfAccessToken(doc);
    if (doc.payload.pdfLinkVersion == null || doc.payload.pdfLinkVersion === "") {
      doc.payload.pdfLinkVersion = 2;
    }
  }
  return doc.payload.pdfAccessToken;
}
function revokePdfAccessLinks(doc) {
  doc.payload = doc.payload || {};
  ensurePdfAccessToken(doc);
  doc.payload.pdfLinkEpoch = String(Number(doc.payload.pdfLinkEpoch || 1) + 1);
  doc.payload.pdfAccessRevokedAt = nowIso();
  doc.payload.pdfAccessToken = fallbackPdfAccessToken(doc);
  return doc;
}
function issuePdfDownloadToken(doc, { purpose = "final" } = {}) {
  ensurePdfAccessToken(doc);
  return mintPdfAccessToken(doc, { purpose }).token;
}
function pdfDownloadUrl(doc, { purpose = "final" } = {}) {
  return `${baseUrl}/split-sheet/pdf/${doc.id}?token=${encodeURIComponent(issuePdfDownloadToken(doc, { purpose }))}`;
}
function pdfDownloadPath(doc, { purpose = "final" } = {}) {
  return `/split-sheet/pdf/${doc.id}?token=${encodeURIComponent(issuePdfDownloadToken(doc, { purpose }))}`;
}
function pdfViewPath(doc, { purpose = "final" } = {}) {
  return `${pdfDownloadPath(doc, { purpose })}&view=1`;
}
function queryScalar(value) {
  if (Array.isArray(value)) return value.length ? value[value.length - 1] : "";
  return value;
}
function wantsInlinePdf(req) {
  const raw = queryScalar(req.query.view ?? req.query.disposition);
  const normalized = String(raw || "").trim().toLowerCase();
  return normalized === "1" || normalized === "inline";
}
function humanizeSplitStatus(status) {
  const key = String(status || "").trim().toLowerCase();
  const labels = {
    draft: "Draft",
    "pending-signatures": "Pending signatures",
    completed: "Completed",
    archived: "Archived"
  };
  if (labels[key]) return labels[key];
  return String(status || "")
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ") || "Unknown";
}
function pdfContentDisposition(id, kind = "final", inline = false) {
  return `${inline ? "inline" : "attachment"}; filename="${pdfDownloadFilename(id, kind)}"`;
}
function splitPdfS3Key(id) {
  return s3Prefix ? `${s3Prefix}/${pdfDownloadFilename(id)}` : pdfDownloadFilename(id);
}
let sesIdentityCache = null;
const allowPublicRegistration = String(process.env.ALLOW_PUBLIC_REGISTRATION || "false").toLowerCase() === "true";
const databaseService = createDatabaseService({
  provider: dbProvider,
  dbPath: authDbPath,
  databaseUrl: process.env.DATABASE_URL
});
const storefrontService = createStorefrontService({
  db: databaseService.client,
  provider: databaseService.provider
});
const submissionStore = createSubmissionService({
  db: databaseService.client,
  legacySubmissionsDir: submissionsDir,
  provider: databaseService.provider
});
const authService = createAuthService({
  db: databaseService.client,
  tokenSecret: process.env.API_TOKEN_SECRET || process.env.SESSION_SECRET || crypto.randomBytes(48).toString("hex"),
  accessTokenTtlMinutes: Number(process.env.API_ACCESS_TOKEN_TTL_MINUTES || 15),
  refreshTokenTtlDays: Number(process.env.API_REFRESH_TOKEN_TTL_DAYS || 30),
  verificationTokenTtlHours: Number(process.env.EMAIL_VERIFICATION_TOKEN_TTL_HOURS || 48),
  passwordResetTokenTtlHours: Number(process.env.PASSWORD_RESET_TOKEN_TTL_HOURS || 2),
  provider: databaseService.provider,
  requireEmailVerification,
  bootstrapOwner: {
    email: process.env.OWNER_EMAIL || "",
    password: process.env.OWNER_PASSWORD || "",
    displayName: process.env.OWNER_DISPLAY_NAME || "Owner",
    planKey: process.env.OWNER_PLAN_KEY || "studio_pro"
  }
});
const contactService = createContactService({
  db: databaseService.client,
  provider: databaseService.provider
});
const collaboratorService = createCollaboratorService({
  db: databaseService.client,
  provider: databaseService.provider
});
const brandingService = createBrandingService({
  dataDir,
  authService
});
const launchStore = createLaunchStore({db:databaseService.client,provider:databaseService.provider,submissions:submissionStore});
const billingService = createBillingService({stripe:stripeClient,auth:authService,store:launchStore,plans:PLAN_DEFINITIONS,priceId:stripePriceIdForPlan,baseUrl});
const emailJourneyService = createEmailJourneyService({
  db: databaseService.client, provider: databaseService.provider,
  auth: authService, contacts: contactService, submissions: submissionStore,
  sendEmail, baseUrl, enabled: emailJourneysEnabled,
  postalAddress: process.env.EMAIL_JOURNEY_POSTAL_ADDRESS || "",
  headerImagePath: path.join(__dirname, "public", "vst-contributors.png"),
  mode: emailJourneyMode, allowedRecipients: emailJourneyBetaRecipients, dayMinutes: emailJourneyDayMinutes
});

async function enrollSignupJourney(user, nextPath) {
  const match = /^\/split-sheet\/sign\/([^/?]+)\/([^/?]+)$/.exec(safeRedirectPath(nextPath));
  let invitationId = null;
  if (match) {
    const doc = await loadSubmission(match[1]);
    if (doc?.type === "split-sheet" && doc.payload?.contributors?.some(c =>
      c.signerToken === match[2] && String(c.email).toLowerCase() === user.email.toLowerCase()
      && !isPast(c.signerTokenExpiresAt))) invitationId = doc.id;
  }
  await emailJourneyService.enroll({ userId: user.id, journey: invitationId ? "invited" : "direct", invitationId });
}

const loginAttempts = new Map();
function loginKey(req) {
  return clientIpKey(req);
}
function canAttemptLogin(req) {
  const key = loginKey(req);
  const row = loginAttempts.get(key) || { count: 0, blockedUntil: 0 };
  const now = Date.now();
  if (row.blockedUntil > now) {
    return { allowed: false, retryAfterSec: Math.ceil((row.blockedUntil - now) / 1000) };
  }
  return { allowed: true, retryAfterSec: 0 };
}
function recordLoginFailure(req) {
  const key = loginKey(req);
  const row = loginAttempts.get(key) || { count: 0, blockedUntil: 0 };
  row.count += 1;
  if (row.count >= 5) {
    row.count = 0;
    row.blockedUntil = Date.now() + 1000 * 60 * 10;
  }
  loginAttempts.set(key, row);
}
function clearLoginFailures(req) {
  loginAttempts.delete(loginKey(req));
}

function compactText(value, maxLength = 240) {
  const normalized = String(value || "").trim();
  return normalized ? normalized.slice(0, maxLength) : "";
}

function externalReferrerHost(req) {
  const header = String(req.headers.referer || "").trim();
  if (!header) return "";
  try {
    const referrer = new URL(header);
    const referrerHost = referrer.hostname.toLowerCase();
    const internalHosts = new Set([appHost, rootDomain, `www.${rootDomain}`].filter(Boolean));
    if (internalHosts.has(referrerHost)) return "";
    return referrerHost.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function sourceFromHost(host) {
  const normalized = String(host || "").toLowerCase();
  if (!normalized) return "";
  if (normalized.includes("facebook.com") || normalized === "fb.com" || normalized.includes("messenger.com")) return "facebook";
  if (normalized.includes("instagram.com")) return "instagram";
  if (normalized.includes("reddit.com")) return "reddit";
  if (normalized.includes("tiktok.com")) return "tiktok";
  if (normalized.includes("youtube.com") || normalized.includes("youtu.be")) return "youtube";
  if (normalized.includes("google.")) return "google";
  if (normalized.includes("bing.com")) return "bing";
  if (normalized.includes("linkedin.com")) return "linkedin";
  if (normalized.includes("twitter.com") || normalized === "x.com") return "x";
  if (normalized.includes("discord.")) return "discord";
  if (normalized.includes("linktr.ee") || normalized.includes("linktree.com")) return "linktree";
  return normalized;
}

function scrubSensitivePath(pathname = "") {
  return String(pathname || "/")
    .replace(/\/verify-email\/[^/?#]+/gi, "/verify-email/[redacted]")
    .replace(/([?&]token=)[^&]+/gi, "$1[redacted]")
    .replace(/\/split-sheet\/(?:sign|qr|revise)\/[^/]+\/[^/?#]+/gi, (match) => match.replace(/\/[^/]+$/, "/[redacted]"));
}
function attributionFromRequest(req, { includeDirect = false } = {}) {
  const query = req.query || {};
  const referrer = externalReferrerHost(req);
  const utmSource = compactText(query.utm_source, 80).toLowerCase();
  const clickSource = query.fbclid ? "facebook"
    : query.gclid ? "google"
      : query.ttclid ? "tiktok"
        : query.msclkid ? "bing"
          : "";
  const source = utmSource || clickSource || sourceFromHost(referrer) || (includeDirect ? "direct" : "");
  if (!source) return null;
  const timestamp = nowIso();
  return {
    source,
    medium: compactText(query.utm_medium, 80) || (clickSource ? "paid" : referrer ? "referral" : "direct"),
    campaign: compactText(query.utm_campaign, 140),
    content: compactText(query.utm_content, 140),
    term: compactText(query.utm_term, 140),
    landingPath: compactText(scrubSensitivePath(req.originalUrl || req.url || req.path || "/"), 240),
    referrer: compactText(referrer, 240),
    capturedAt: timestamp
  };
}

function rememberAttribution(req) {
  if (!req.session || req.method !== "GET") return;
  if (req.path.startsWith("/admin") || req.path.startsWith("/api") || req.path.startsWith("/downloads")) return;
  if (/\.(css|js|png|jpg|jpeg|svg|ico|webp|woff2?)$/i.test(req.path)) return;

  const visit = attributionFromRequest(req);
  if (!visit) return;
  const stored = req.session.attribution || {};
  const first = stored.firstCapturedAt ? {} : {
    firstSource: visit.source,
    firstMedium: visit.medium,
    firstCampaign: visit.campaign,
    firstContent: visit.content,
    firstTerm: visit.term,
    firstLandingPath: visit.landingPath,
    firstReferrer: visit.referrer,
    firstCapturedAt: visit.capturedAt
  };
  req.session.attribution = {
    ...stored,
    ...first,
    lastSource: visit.source,
    lastMedium: visit.medium,
    lastCampaign: visit.campaign,
    lastContent: visit.content,
    lastTerm: visit.term,
    lastLandingPath: visit.landingPath,
    lastReferrer: visit.referrer,
    lastCapturedAt: visit.capturedAt
  };
}

function attributionForSignup(req, signupProvider) {
  const stored = req.session?.attribution || {};
  const visit = attributionFromRequest(req, { includeDirect: true }) || {};
  return {
    signupProvider,
    firstSource: stored.firstSource || visit.source || "direct",
    firstMedium: stored.firstMedium || visit.medium || "direct",
    firstCampaign: stored.firstCampaign || visit.campaign || "",
    firstContent: stored.firstContent || visit.content || "",
    firstTerm: stored.firstTerm || visit.term || "",
    firstLandingPath: stored.firstLandingPath || visit.landingPath || compactText(req.originalUrl || req.path || "/", 240),
    firstReferrer: stored.firstReferrer || visit.referrer || "",
    firstCapturedAt: stored.firstCapturedAt || visit.capturedAt || nowIso(),
    lastSource: visit.source || stored.lastSource || stored.firstSource || "direct",
    lastMedium: visit.medium || stored.lastMedium || stored.firstMedium || "direct",
    lastCampaign: visit.campaign || stored.lastCampaign || "",
    lastContent: visit.content || stored.lastContent || "",
    lastTerm: visit.term || stored.lastTerm || "",
    lastLandingPath: visit.landingPath || stored.lastLandingPath || stored.firstLandingPath || compactText(req.originalUrl || req.path || "/", 240),
    lastReferrer: visit.referrer || stored.lastReferrer || "",
    lastCapturedAt: visit.capturedAt || stored.lastCapturedAt || nowIso()
  };
}

function contactSource(baseSource, attribution) {
  const source = compactText(attribution?.firstSource || attribution?.lastSource || "", 80);
  return source ? `${baseSource}:${source}` : baseSource;
}

function userAcquisitionSource(user) {
  return compactText(user?.attribution?.firstSource || user?.firstSource || "unknown", 80).toLowerCase() || "unknown";
}

function userSignupProvider(user) {
  return compactText(user?.attribution?.signupProvider || user?.signupProvider || "unknown", 40).toLowerCase() || "unknown";
}

function incrementGroup(map, key, patch = {}) {
  const normalizedKey = compactText(key || "unknown", 120) || "unknown";
  const row = map.get(normalizedKey) || { key: normalizedKey, count: 0, paid: 0, free: 0, landingCounts: new Map() };
  row.count += 1;
  if (patch.paid) row.paid += 1;
  if (patch.free) row.free += 1;
  if (patch.landingPath) {
    const landing = compactText(patch.landingPath, 240) || "/";
    row.landingCounts.set(landing, (row.landingCounts.get(landing) || 0) + 1);
  }
  map.set(normalizedKey, row);
}

function groupRows(map) {
  return [...map.values()]
    .map((row) => ({
      ...row,
      topLandingPath: [...row.landingCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || ""
    }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

function requestIp(req) {
  return trustedClientIp(req, { trustProxy, environment: process.env });
}

function clientIpKey(req) {
  return trustedClientIpKey(req, { trustProxy, environment: process.env });
}

function isStagingHost(req) {
  return /^staging\./i.test(requestHost(req));
}

function signUpGaParams(method) {
  // Google Ads imports the GA4 event name "sign_up" as the YouTube campaign goal.
  // Reserve it for acquisition signups only — never for invited collaborators.
  return { method };
}

function saveSession(req) {
  return new Promise((resolve, reject) => {
    if (!req.session) return resolve();
    req.session.save((error) => (error ? reject(error) : resolve()));
  });
}

function isInviteConversionPath(pathname = "") {
  const value = String(pathname || "");
  if (isSigningInvitePath(value)) return true;
  // Post-sign vault claim must not count as Ads acquisition sign_up.
  return /^\/account\/claim-sheets(?:\?|$)/.test(value) || /^\/account\?.*\bclaim=1\b/.test(value);
}

function queueAcquisitionSignUp(req, method, nextPath = "") {
  if (isInviteConversionPath(nextPath) || isSigningInvitePath(nextPath)) return null;
  return queueGaEvent(req, "sign_up", signUpGaParams(method));
}

function signerSuccessRenderModel(req, overrides = {}) {
  // Claim path enrolls as invited conversion and avoids Google Ads sign_up.
  const vaultNext = encodeURIComponent("/account/claim-sheets?claim=1&tab=vault");
  const doc = overrides.doc;
  const emailResult = overrides.emailResult;
  const finalizing = Boolean(overrides.everyoneSigned && doc && completionPacketStillPending(doc) && !emailResult?.ok);
  return {
    showVaultSignupCta: !req.webUser?.id,
    signupVaultUrl: `/signup?next=${vaultNext}`,
    fieldOptions: { pro: PRO_OPTIONS, ipi: IPI_OPTIONS, publisher: PUBLISHER_OPTIONS },
    finalizing,
    packetPollUrl: doc ? `/split-sheet/${encodeURIComponent(doc.id)}/packet-status` : "",
    pdfReady: Boolean(doc && fs.existsSync(splitPdfPath(doc.id)) && String(doc.payload?.auditChecksum || "").trim()),
    ...overrides,
    finalizing: overrides.finalizing == null ? finalizing : overrides.finalizing
  };
}

function signerCompletionMessage({ alreadySigned, everyoneSigned, emailResult, finalizing }) {
  if (alreadySigned) {
    if (everyoneSigned && (finalizing || emailResult?.pending)) {
      return "Your signature was already submitted. Finalizing your PDF…";
    }
    return "Your signature was already submitted. No duplicate signature was created.";
  }
  if (!everyoneSigned) {
    return "Submitted. Your signature is saved. We are waiting on the remaining signer(s).";
  }
  if (emailResult?.ok) {
    return "Submitted. The final packet was generated and emailed to every contributor.";
  }
  if (finalizing || emailResult?.pending) {
    return "Submitted. Finalizing your PDF…";
  }
  return "Submitted and finalized, but email delivery reported a problem. The completed packet remains available for download.";
}

function queueGaEvent(req, name, params = {}) {
  if (!analyticsMeasurementId || isStagingHost(req) || !req.session) return null;
  const event = sanitizeGaEvent(name, params);
  if (!event) return null;
  const pending = Array.isArray(req.session.gaEvents) ? req.session.gaEvents : [];
  pending.push(event);
  req.session.gaEvents = pending.slice(-10);
  console.log(JSON.stringify({ event: "analytics_event", name: event.name, params: event.params }));
  return event;
}

async function emitConfirmedPurchase(req, stripeSession, expectedUserId = "") {
  if (!analyticsMeasurementId || isStagingHost(req)) return;
  try {
    const event = purchaseParamsFromStripeSession(stripeSession, {
      expectedUserId,
      plans: PLAN_DEFINITIONS
    });
    if (!event) return;
    const claimed = await claimPurchaseOnce(launchStore, event.params.transaction_id);
    if (!claimed) return;
    queueGaEvent(req, event.name, event.params);
  } catch (error) {
    console.error(JSON.stringify({ event: "analytics_purchase_failed", message: error.message || String(error) }));
  }
}

function requestHost(req) {
  const forwardedHost = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim();
  const directHost = String(req.headers.host || "").split(",")[0].trim();
  return (forwardedHost || directHost).replace(/:\d+$/, "").toLowerCase();
}

function isMarketingHost(req) {
  const host = requestHost(req);
  if (!host || host === appHost) {
    return false;
  }
  return marketingHosts.has(host);
}

function isWwwMarketingHost(req) {
  const host = requestHost(req);
  if (!host || !rootDomain || host === appHost) {
    return false;
  }
  return host === `www.${rootDomain}`;
}

function preferNonWwwHost(req, res, next) {
  if (!isWwwMarketingHost(req)) {
    return next();
  }
  return res.redirect(301, marketingSiteUrl(req.originalUrl || "/"));
}

function rateLimitHandler(req, res) {
  const retryAfterSeconds = req.rateLimit?.resetTime
    ? Math.max(1, Math.ceil((new Date(req.rateLimit.resetTime).getTime() - Date.now()) / 1000))
    : undefined;

  if (retryAfterSeconds) {
    res.setHeader("Retry-After", String(retryAfterSeconds));
  }

  const payload = {
    ok: false,
    error: "Too many requests. Please wait and try again.",
    retryAfterSeconds
  };

  if (req.path.startsWith("/api/")) {
    return res.status(429).json(payload);
  }

  return res.status(429).render("auth-message", {
    title: "Too many requests",
    message: "This action has been rate limited for now.",
    details: retryAfterSeconds
      ? `Try again in about ${retryAfterSeconds} seconds.`
      : "Try again in a few minutes.",
    actionHref: baseUrl,
    actionLabel: "Back to app",
    debugLink: null,
    supportEmail
  });
}

function createRateLimiter({
  prefix,
  windowMs,
  limit,
  message,
  keyGenerator,
  skip,
  standardHeaders = true
}) {
  const store = redisClient
    ? new RateLimitRedisStore({
      sendCommand: async (...args) => {
        await redisReady;
        return redisClient.sendCommand(args);
      },
      prefix: `rl:${prefix}:`
    })
    : undefined;

  return rateLimit({
    windowMs,
    limit,
    standardHeaders,
    legacyHeaders: false,
    skip,
    keyGenerator: keyGenerator || ((req) => clientIpKey(req)),
    store,
    handler: (req, res) => {
      if (message) {
        req.rateLimit = { ...req.rateLimit, message };
      }
      return rateLimitHandler(req, res);
    }
  });
}

function ensureAppHost(req, res, next) {
  if (!isMarketingHost(req)) {
    return next();
  }
  return res.redirect(302, `${baseUrl}${req.originalUrl}`);
}

async function loadSubmission(id) {
  return submissionStore.getSubmission(id);
}

async function saveCompletionPacketState(doc) {
  const latest = await loadSubmission(doc.id);
  if (!latest) {
    await saveSubmissionRow(doc);
    return doc;
  }
  latest.payload = latest.payload || {};
  doc.payload = doc.payload || {};
  for (const key of [
    "auditChecksum",
    "completionEmailDelivery",
    "completionOutbox",
    "finalPdfStorage",
    "verificationUrl",
    "verificationId",
    "version",
    "lastCompletionEmailResentAt"
  ]) {
    if (doc.payload[key] !== undefined) latest.payload[key] = doc.payload[key];
  }
  const latestTrail = Array.isArray(latest.payload.auditTrail) ? latest.payload.auditTrail : [];
  const seen = new Set(latestTrail.map((event) => JSON.stringify(event)));
  for (const event of doc.payload.auditTrail || []) {
    const key = JSON.stringify(event);
    if (!seen.has(key)) {
      latestTrail.push(event);
      seen.add(key);
    }
  }
  latest.payload.auditTrail = latestTrail;
  latest.updatedAt = nowIso();
  await saveSubmissionRow(latest);
  doc.payload = latest.payload;
  doc.updatedAt = latest.updatedAt;
  doc.status = latest.status;
  return latest;
}

async function saveSubmissionRow(row) {
  return submissionStore.saveSubmission(row);
}

async function saveSubmissionIfUnchanged(row, expectedUpdatedAt) {
  return submissionStore.saveSubmissionIfUnchanged(row, expectedUpdatedAt);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function updateSubmissionWithRetry(id, mutate, attempts = 5) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const doc = await loadSubmission(id);
    if (!doc) return { notFound: true };
    const expectedUpdatedAt = doc.updatedAt;
    const result = await mutate(doc);
    if (result?.skipSave) {
      return { ...result, doc };
    }
    doc.updatedAt = nowIso();
    const saved = await saveSubmissionIfUnchanged(doc, expectedUpdatedAt);
    if (saved) {
      return { ...result, doc: saved };
    }
    await sleep(15 + (attempt * 20));
  }
  throw new ApiAuthError("This split sheet was updated at the same time. Reload and try again.", 409);
}

async function saveSubmission(type, payload, req) {
  return submissionStore.createSubmission({
    id: nanoid(10),
    type,
    status: payload.collectSignaturesByInvite ? "pending-signatures" : "completed",
    createdAt: nowIso(),
    updatedAt: nowIso(),
    ip: requestIp(req),
    userAgent: req.headers["user-agent"],
    ownerUserId: req.apiUser?.id || null,
    ownerEmail: req.apiUser?.email || null,
    payload
  });
}

async function listSubmissions() {
  return submissionStore.listSubmissions();
}

async function listUserSplitSheets(user) {
  if (!user?.id && !user?.email) return [];
  const submissions = await submissionStore.listSubmissions({
    ownerUserId: user.id,
    ownerEmail: user.email,
    participantUserId: user.id,
    type: "split-sheet"
  });
  return submissions.filter((doc) => {
    const status = String(doc.status || "").toLowerCase();
    if (status !== "archived") return true;
    // Keep revision-superseded completed packets visible to owners (PDF still available).
    if (doc?.payload?.supersededAt && canAccessSplitSheet(doc, user)) return true;
    // Shared readers historically kept archived sheets; preserve that behavior.
    if (!canAccessSplitSheet(doc, user) && canReadSharedSplitSheet(doc, user)) return true;
    return false;
  });
}

async function claimSplitSheetsForUser(user) {
  const email = String(user?.email || "").trim().toLowerCase();
  if (!user?.id || !email) return { claimed: 0 };
  // Only attach sheets after the mailbox is verified (or OAuth-verified accounts).
  if (requireEmailVerification && !user.emailVerifiedAt && !user.oauthProvider) {
    return { claimed: 0, skipped: "unverified" };
  }
  const submissions = await submissionStore.listSubmissions({ type: "split-sheet" });
  let claimed = 0;
  for (const doc of submissions) {
    if (doc.type !== "split-sheet") continue;
    let changed = false;
    for (const contributor of doc.payload?.contributors || []) {
      if (String(contributor.email || "").trim().toLowerCase() !== email) continue;
      if (contributor.accountUserId === user.id) continue;
      if (contributor.accountUserId && contributor.accountUserId !== user.id) continue;
      contributor.accountUserId = user.id;
      contributor.vaultClaimedAt = nowIso();
      changed = true;
    }
    if (changed) {
      appendAuditEvent(doc, { type: "vault-claimed-by-email", userId: user.id, email });
      doc.updatedAt = nowIso();
      await saveSubmissionRow(doc);
      claimed += 1;
    }
  }
  return { claimed };
}

async function usageSummaryForUser(user) {
  const rows = await launchStore.usageRows(user);
  const splitSheets = rows.map(row=>({type:'split-sheet',status:'submitted',createdAt:row.charged_at}));
  const unlimited = Boolean(ownerUsageEmail && String(user?.email || "").trim().toLowerCase() === ownerUsageEmail);
  return buildUsageSummary(user, splitSheets, new Date(), { unlimited });
}

async function requireAvailableSplitSheetUsage(user) {
  if (!user?.id) {
    throw new ApiAuthError("Sign in before creating a split sheet.", 401);
  }
  const usage = await usageSummaryForUser(user);
  if (!usage.canCreate) {
    const capLabel = usage.unlimited ? "Unlimited" : usage.limit;
    throw new ApiAuthError(`${usage.plan.name} plan limit reached: ${usage.used}/${capLabel} split sheets used for ${usage.window.label}. Upgrade to create more split sheets.`, 402);
  }
  return usage;
}

async function nextSplitVersion(songTitle) {
  return submissionStore.nextSplitVersion(songTitle);
}

async function nextSplitVersionExcluding(songTitle, excludeId) {
  const normalized = String(songTitle || "").trim().toLowerCase();
  if (!normalized) return 1;
  const all = await submissionStore.listSubmissions({ type: "split-sheet" });
  const matches = all.filter((submission) =>
    submission.id !== excludeId &&
    submission.status !== "draft" &&
    String(submission.payload?.songTitle || "").trim().toLowerCase() === normalized
  );
  const maxVersion = matches.reduce((max, submission) => Math.max(max, Number(submission.payload?.version || 1)), 0);
  return maxVersion + 1;
}

async function ensureSplitSheetVersion(doc) {
  if (!doc?.payload) return doc;
  if (splitSheetVersionNumber(doc.payload)) return doc;
  doc.payload.version = await nextSplitVersionExcluding(doc.payload.songTitle, doc.id);
  return doc;
}

function splitPdfPath(id) {
  return path.join(pdfDir, `split-sheet-${id}-final.pdf`);
}

function splitSheetSummary(doc) {
  const summary = summarizeSplitSheet(doc, baseUrl);
  summary.pdfUrl = pdfDownloadUrl(doc);
  return summary;
}

function splitSheetDetail(doc, { includeSecrets = false } = {}) {
  const detail = detailSplitSheet(doc, baseUrl, { includeSecrets });
  detail.pdfUrl = pdfDownloadUrl(doc);
  return detail;
}

function splitSheetSongName(doc) {
  return String(doc?.payload?.songTitle || doc?.payload?.title || doc?.payload?.song || doc?.payload?.workTitle || "Untitled song").trim();
}

function pdfPurposeForDoc(doc) {
  const status = String(doc?.status || "").toLowerCase();
  if (status === "completed") return "final";
  // Archived completed packets remain final downloads for emailed/token links.
  if (status === "archived" && String(doc?.payload?.archivedFromStatus || "").toLowerCase() === "completed") {
    return "final";
  }
  if (doc?.payload?.completedAt && status !== "pending-signatures" && status !== "draft") return "final";
  return "interim";
}

function canDownloadSplitPdf(req, doc) {
  const suppliedToken = String(req.query.token || "").trim();
  const purpose = pdfPurposeForDoc(doc);
  if (suppliedToken && pdfAccessTokenValid(doc, suppliedToken, { purpose })) {
    return true;
  }
  if (req.session?.isAdmin) {
    return true;
  }
  if (req.webUser && (canAccessSplitSheet(doc, req.webUser) || canReadSharedSplitSheet(doc, req.webUser))) {
    return true;
  }
  return false;
}

function checksumFor(row) {
  return checksumForSubmission(row);
}

function splitSignerTimeline(docJson) {
  const contributors = docJson?.payload?.contributors || [];
  return contributors.map((c, index) => ({
    index: index + 1,
    legalName: c.legalName || "",
    role: c.role || "",
    email: c.email || "",
    writerShare: Number(c.writerShare || 0),
    publisherShare: Number(c.publisherShare || 0),
    masterShare: Number(c.masterShare || 0),
    inviteSentAt: c.inviteSentAt || null,
    inviteEmailStatus: c.inviteEmailStatus || "unknown",
    inviteCount: Number(c.inviteCount || 0),
    signerTokenExpiresAt: c.signerTokenExpiresAt || null,
    viewedAt: c.viewedAt || null,
    reminderSentAt: c.reminderSentAt || null,
    reminderCount: Number(c.reminderCount || 0),
    agreementAcceptedAt: c.agreementAcceptedAt || null,
    signedAt: c.signedAt || null,
    typedSignatureName: c.typedSignatureName || "",
    status: c.signedAt ? "Signed" : (isPast(c.signerTokenExpiresAt) ? "Expired" : (c.viewedAt ? "Viewed" : (c.inviteSentAt ? "Invited" : "Pending")))
  }));
}

function safeText(value) {
  return String(value || "").trim() || "N/A";
}

function formatPercent(value) {
  const amount = Number(value || 0);
  return Number.isFinite(amount) ? `${amount}%` : "0%";
}

function formatIsoLabel(value) {
  if (!value) return "Pending";
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toLocaleString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit"
  });
}

function signatureImageBuffer(signatureData) {
  const match = String(signatureData || "").match(/^data:image\/\w+;base64,(.+)$/);
  if (!match) return null;
  try {
    return Buffer.from(match[1], "base64");
  } catch {
    return null;
  }
}

function ensurePdfSpace(pdf, neededHeight = 80) {
  const bottom = pdf.page.height - pdf.page.margins.bottom;
  if (pdf.y + neededHeight > bottom) {
    pdf.addPage();
  }
}

function drawPdfHeader(pdf, title, subtitle, options = {}) {
  const left = pdf.page.margins.left;
  const width = pdf.page.width - pdf.page.margins.left - pdf.page.margins.right;
  const top = pdf.y;
  const textLeft = left + 82;
  const customLogoPath = options.customLogoPath && fs.existsSync(options.customLogoPath)
    ? options.customLogoPath
    : null;
  const logoPath = customLogoPath || (fs.existsSync(pdfLogoMarkPath) ? pdfLogoMarkPath : null);
  const brandLabel = customLogoPath ? "STUDIO BRANDED RECORD" : "SPLIT SHEET STUDIO";

  pdf.save();
  pdf.roundedRect(left, top, width, 62, 10).fill("#111111");
  if (logoPath) {
    try {
      if (String(logoPath).toLowerCase().endsWith(".svg")) {
        SVGtoPDF(pdf, fs.readFileSync(logoPath, "utf8"), left + 14, top + 8, {
          width: 54,
          height: 54,
          preserveAspectRatio: "xMidYMid meet"
        });
      } else {
        pdf.image(logoPath, left + 14, top + 8, { fit: [54, 54], align: "center", valign: "center" });
      }
    } catch {
      pdf.roundedRect(left + 14, top + 11, 54, 38, 8).fill("#d4af37");
    }
  } else {
    pdf.roundedRect(left + 14, top + 11, 54, 38, 8).fill("#d4af37");
  }
  pdf.fillColor("#d4af37").fontSize(9).text(brandLabel, textLeft, top + 12, {
    width: width - (textLeft - left) - 18,
    characterSpacing: 1.2
  });
  pdf.fillColor("#ffffff").fontSize(15.5).text(title, textLeft, top + 24, {
    width: width - (textLeft - left) - 18
  });
  if (subtitle) {
    const subtitleSuffix = customLogoPath ? "Studio branded packet" : "Blak Marigold Studio";
    pdf.fillColor("#d8d8d8").fontSize(8).text(`${subtitle} | ${subtitleSuffix}`, textLeft, top + 42, {
      width: width - (textLeft - left) - 18
    });
  }
  pdf.restore();
  pdf.moveDown(3.8);
}

function drawPdfFooter(pdf, docJson, pageNumber, options = {}) {
  const left = pdf.page.margins.left;
  const width = pdf.page.width - pdf.page.margins.left - pdf.page.margins.right;
  const footerY = pdf.page.height - pdf.page.margins.bottom - 18;
  const verificationUrl = options.verificationUrl || verificationUrlFor(docJson, baseUrl);
  const verificationId = options.verificationId || verificationIdFor(docJson);
  const label = `Split Sheet Studio | ${safeText(docJson.id)} | Verify ${safeText(verificationId)} | Page ${pageNumber}`;

  pdf.save();
  pdf.fontSize(6.2).fillColor("#777777").text(label, left, footerY, {
    width,
    align: "center",
    lineBreak: false
  });
  pdf.fontSize(5.8).fillColor("#999999").text(verificationUrl, left, footerY + 9, {
    width,
    align: "center",
    lineBreak: false
  });
  pdf.restore();
}

function drawSectionHeading(pdf, title) {
  ensurePdfSpace(pdf, 22);
  const headingTop = pdf.y + 2;
  const headingLeft = pdf.page.margins.left + 18;
  const headingWidth = pdf.page.width - pdf.page.margins.left - pdf.page.margins.right - 36;
  pdf.fillColor("#b8860b").fontSize(9).text(title.toUpperCase(), headingLeft, headingTop, {
    width: headingWidth,
    align: "left"
  });
  pdf.y = headingTop + 16;
  pdf.fillColor("#111111");
}

function drawKeyValueGrid(pdf, rows = []) {
  const usableWidth = pdf.page.width - pdf.page.margins.left - pdf.page.margins.right;
  const colGap = 16;
  const colWidth = (usableWidth - colGap) / 2;
  const startX = pdf.page.margins.left;
  const rightX = startX + colWidth + colGap;

  for (let index = 0; index < rows.length; index += 2) {
    const pair = rows.slice(index, index + 2);
    const rowHeight = Math.max(24, ...pair.map((item) => {
      const valueHeight = pdf.heightOfString(safeText(item.value), {
        width: colWidth - 18,
        lineGap: 1
      });
      return Math.ceil(valueHeight) + 17;
    }));
    ensurePdfSpace(pdf, rowHeight + 10);
    const rowTop = pdf.y;

    pair.forEach((item, offset) => {
      const x = offset === 0 ? startX : rightX;
      pdf.save();
      pdf.roundedRect(x, rowTop, colWidth, rowHeight, 6).fillAndStroke("#f7f2e7", "#d7c49b");
      pdf.fillColor("#6b5b3a").fontSize(6.5).text(item.label, x + 9, rowTop + 4, { width: colWidth - 18 });
      pdf.fillColor("#111111").fontSize(8.5).text(safeText(item.value), x + 9, rowTop + 12, {
        width: colWidth - 18,
        lineGap: 1
      });
      pdf.restore();
    });

    pdf.y = rowTop + rowHeight + 4;
  }
}

function drawContributorCard(pdf, contributor, index, options = {}) {
  const signed = Boolean(contributor.signedAt);
  const statusLabel = signed ? "Signed" : (options.pendingSummary ? "Awaiting signature" : "Pending");
  const signatureBuffer = signatureImageBuffer(contributor.signatureData);
  const cardHeight = signatureBuffer ? 104 : 92;
  ensurePdfSpace(pdf, cardHeight);

  const left = pdf.page.margins.left;
  const width = pdf.page.width - pdf.page.margins.left - pdf.page.margins.right;
  const top = pdf.y;

  pdf.save();
  pdf.lineWidth(1);
  pdf.roundedRect(left, top, width, cardHeight, 10).fillAndStroke("#ffffff", "#c8b68b");
  pdf.roundedRect(left + 12, top + 9, 80, 18, 9).fill("#f3ead4");
  pdf.fillColor("#6b5b3a").fontSize(6.4).text(`PARTY ${index + 1}`, left + 12, top + 15, { width: 80, align: "center" });
  pdf.fillColor("#111111").fontSize(9.4).text(`${safeText(contributor.legalName)}`, left + 102, top + 11, { width: width - 210 });
  pdf.fillColor(signed ? "#1f5f35" : "#8a6d1d").fontSize(7.8).text(statusLabel, left + width - 120, top + 14, { width: 100, align: "right" });

  const detailsTop = top + 23;
  const columnGap = 16;
  const columnWidth = (width - 32 - columnGap) / 2;
  const leftCol = left + 16;
  const rightCol = leftCol + columnWidth + columnGap;

  const leftDetails = [
    `Role: ${safeText(contributor.role)}`,
    `Email / Phone: ${safeText(contributor.email)} / ${safeText(contributor.phone)}`,
    `Address: ${safeText(contributor.address)}`
  ];
  const rightDetails = [
    `Shares: W ${formatPercent(contributor.writerShare)} / P ${formatPercent(contributor.publisherShare)}`,
    `PRO / IPI: ${safeText(contributor.pro)} / ${safeText(contributor.ipi)}`,
    `Pub / IPI: ${safeText(contributor.publisherName)} / ${safeText(contributor.publisherIpi)}`
  ];

  pdf.fontSize(7.2).fillColor("#222222");
  leftDetails.forEach((line, lineIndex) => pdf.text(line, leftCol, detailsTop + (lineIndex * 7.5), { width: columnWidth }));
  rightDetails.forEach((line, lineIndex) => pdf.text(line, rightCol, detailsTop + (lineIndex * 7.5), { width: columnWidth }));

  pdf.moveTo(left + 14, top + 48).lineTo(left + width - 14, top + 48).strokeColor("#e2d8bd").stroke();
  pdf.fillColor("#6b5b3a").fontSize(6.4).text("EXECUTED BY", left + 14, top + 53, { width: 150 });
  pdf.moveTo(left + 14, top + 74).lineTo(left + 205, top + 74).strokeColor("#6f6f6f").lineWidth(0.8).stroke();
  pdf.fillColor("#111111").fontSize(7.8).text(safeText(contributor.typedSignatureName || contributor.legalName), left + 14, top + 61, { width: 190, align: "center" });
  pdf.fontSize(6.2).fillColor("#666666").text("Typed name / electronic signature", left + 14, top + 76, { width: 190, align: "center" });
  pdf.fontSize(6.6).fillColor("#444444").text(`Date signed: ${formatIsoLabel(contributor.signedAt)}`, left + 14, top + 85, { width: 210 });

  if (signatureBuffer) {
    try {
      pdf.roundedRect(left + width - 138, top + 55, 108, 26, 6).fill("#fbf7ee").strokeColor("#d9ccb1").stroke();
      pdf.image(signatureBuffer, left + width - 134, top + 58, {
        fit: [100, 16],
        align: "right",
        valign: "center"
      });
    } catch {
      pdf.fontSize(6).fillColor("#666666").text("Signature image on file could not be rendered.", left + width - 138, top + 65, {
        width: 108,
        align: "right"
      });
    }
  } else {
    pdf.fontSize(6).fillColor("#666666").text("No drawn signature on file yet.", left + width - 138, top + 65, {
      width: 108,
      align: "right"
    });
  }

  pdf.restore();
  pdf.y = top + cardHeight + 5;
}

function drawContributorGrid(pdf, contributors, options = {}) {
  if (contributors.length !== 2) {
    contributors.forEach((contributor, index) => drawContributorCard(pdf, contributor, index, options));
    return;
  }

  const left = pdf.page.margins.left;
  const gap = 12;
  const totalWidth = pdf.page.width - pdf.page.margins.left - pdf.page.margins.right;
  const cardWidth = (totalWidth - gap) / 2;
  const top = pdf.y;
  const cardHeight = 122;
  ensurePdfSpace(pdf, cardHeight + 4);

  contributors.forEach((contributor, index) => {
    const signed = Boolean(contributor.signedAt);
    const statusLabel = signed ? "Signed" : (options.pendingSummary ? "Awaiting signature" : "Pending");
    const x = left + (index * (cardWidth + gap));

    pdf.save();
    pdf.lineWidth(1);
    pdf.roundedRect(x, top, cardWidth, cardHeight, 10).fillAndStroke("#ffffff", "#c8b68b");
    pdf.roundedRect(x + 10, top + 9, 72, 16, 8).fill("#f3ead4");
    pdf.fillColor("#6b5b3a").fontSize(6.2).text(`PARTY ${index + 1}`, x + 10, top + 14, { width: 72, align: "center" });
    pdf.fillColor("#111111").fontSize(9.2).text(safeText(contributor.legalName), x + 12, top + 31, { width: cardWidth - 24 });
    pdf.fillColor(signed ? "#1f5f35" : "#8a6d1d").fontSize(7.2).text(statusLabel, x + cardWidth - 78, top + 14, { width: 66, align: "right" });

    const shareLine = includesMasterRights(normalizeRightsScope(options.rightsScope))
      ? `Writer ${formatPercent(contributor.writerShare)} | Publisher ${formatPercent(contributor.publisherShare)} | Master ${formatPercent(contributor.masterShare)}`
      : `Writer ${formatPercent(contributor.writerShare)} | Publisher ${formatPercent(contributor.publisherShare)}`;
    const lines = [
      `Role: ${safeText(contributor.role)}`,
      `Email: ${safeText(contributor.email)}`,
      shareLine,
      `Signed: ${formatIsoLabel(contributor.signedAt)}`
    ];
    pdf.fillColor("#222222").fontSize(7.2).text(lines.join("\n"), x + 12, top + 47, {
      width: cardWidth - 24,
      lineGap: 2
    });

    pdf.moveTo(x + 12, top + 91).lineTo(x + cardWidth - 12, top + 91).strokeColor("#e2d8bd").stroke();
    pdf.fillColor("#6b5b3a").fontSize(6.2).text("EXECUTED BY", x + 12, top + 97, { width: 110 });
    pdf.moveTo(x + 12, top + 113).lineTo(x + cardWidth - 12, top + 113).strokeColor("#6f6f6f").lineWidth(0.8).stroke();
    pdf.fillColor("#111111").fontSize(7.6).text(safeText(contributor.typedSignatureName || contributor.legalName), x + 12, top + 101, {
      width: cardWidth - 24,
      align: "center"
    });
    pdf.fontSize(6).fillColor("#666666").text("Typed name / electronic signature", x + 12, top + 114, {
      width: cardWidth - 24,
      align: "center"
    });

    pdf.restore();
  });

  pdf.y = top + cardHeight + 5;
}

function drawDetailRow(pdf, label, value, x, y, width) {
  pdf.fillColor("#7a6740").fontSize(7).text(label, x, y, { width });
  pdf.fillColor("#111111").fontSize(9).text(safeText(value), x, y + 10, { width });
}

function drawContributorDetailSection(pdf, contributor, index, rightsScope = "composition", payload = {}) {
  ensurePdfSpace(pdf, 470);
  const left = pdf.page.margins.left;
  const width = pdf.page.width - pdf.page.margins.left - pdf.page.margins.right;
  const top = pdf.y;
  const signatureBuffer = signatureImageBuffer(contributor.signatureData);

  pdf.save();
  pdf.roundedRect(left, top, width, 470, 10).fillAndStroke("#ffffff", "#c8b68b");
  pdf.roundedRect(left + 16, top + 16, 110, 22, 10).fill("#f3ead4");
  pdf.fillColor("#6b5b3a").fontSize(8).text(`CONTRIBUTOR ${index + 1}`, left + 16, top + 23, { width: 110, align: "center" });
  pdf.fillColor("#111111").fontSize(14).text(safeText(contributor.legalName), left + 140, top + 19, { width: width - 156 });

  const colGap = 18;
  const colWidth = (width - 48 - colGap) / 2;
  const col1 = left + 16;
  const col2 = col1 + colWidth + colGap;
  let y = top + 52;

  drawDetailRow(pdf, "Role", contributor.role, col1, y, colWidth);
  drawDetailRow(pdf, "Email", contributor.email, col2, y, colWidth);
  y += 28;
  drawDetailRow(pdf, "Phone", contributor.phone, col1, y, colWidth);
  drawDetailRow(pdf, "Address", contributor.address, col2, y, colWidth);
  y += 34;
  drawDetailRow(pdf, "PRO", pdfFieldLabel("pro", contributor.pro), col1, y, colWidth);
  drawDetailRow(pdf, "IPI / CAE", pdfFieldLabel("ipi", contributor.ipi), col2, y, colWidth);
  y += 28;
  drawDetailRow(pdf, "Publisher Name", pdfFieldLabel("publisher", contributor.publisherName), col1, y, colWidth);
  drawDetailRow(pdf, "Publisher IPI / CAE", pdfFieldLabel("publisherIpi", contributor.publisherIpi), col2, y, colWidth);
  y += 34;
  drawDetailRow(pdf, "Writer Share", formatPercent(contributor.writerShare), col1, y, colWidth);
  drawDetailRow(pdf, "Publisher Share", formatPercent(contributor.publisherShare), col2, y, colWidth);

  if (includesMasterRights(normalizeRightsScope(rightsScope))) {
    y += 34;
    drawDetailRow(pdf, "Master Recording Share", formatPercent(contributor.masterShare), col1, y, colWidth);
    drawDetailRow(pdf, "Rights Scope", rightsScopeLabel(rightsScope), col2, y, colWidth);
  }

  const signatureTop = y + 42;
  pdf.moveTo(left + 16, signatureTop).lineTo(left + width - 16, signatureTop).strokeColor("#e2d8bd").lineWidth(1).stroke();
  pdf.fillColor("#b8860b").fontSize(10).text("SIGNATURE AND EXECUTION", left + 16, signatureTop + 12, { width: 220 });

  pdf.roundedRect(left + 16, signatureTop + 44, width - 32, 76, 8).fillAndStroke("#fbf7ee", "#d9ccb1");
  pdf.fillColor("#7a6740").fontSize(8).text("Drawn signature on file", left + 30, signatureTop + 58, { width: 180 });

  if (signatureBuffer) {
    try {
      pdf.image(signatureBuffer, left + 30, signatureTop + 72, {
        fit: [width - 92, 38],
        align: "center",
        valign: "center"
      });
    } catch {
      pdf.fontSize(8).fillColor("#666666").text("Signature image could not be rendered from saved data.", left + 30, signatureTop + 82, {
        width: width - 92,
        align: "center"
      });
    }
  } else {
    pdf.fontSize(8).fillColor("#666666").text("No drawn signature was saved for this contributor.", left + 30, signatureTop + 82, {
      width: width - 92,
      align: "center"
    });
  }

  pdf.moveTo(left + 16, signatureTop + 157).lineTo(left + 290, signatureTop + 157).strokeColor("#6f6f6f").lineWidth(0.8).stroke();
  pdf.fillColor("#111111").fontSize(10).text(safeText(contributor.typedSignatureName || contributor.legalName), left + 16, signatureTop + 136, {
    width: 274,
    align: "center"
  });
  pdf.fontSize(7).fillColor("#666666").text("Typed name / electronic signature", left + 16, signatureTop + 160, {
    width: 274,
    align: "center"
  });
  drawDetailRow(pdf, "Signed At", formatIsoLabel(contributor.signedAt), left + 330, signatureTop + 132, 180);
  drawDetailRow(pdf, "Email Confirmation", contributor.email, left + 330, signatureTop + 172, 180);
  drawDetailRow(pdf, "Agreement Confirmed", formatIsoLabel(contributor.agreementAcceptedAt), left + 16, signatureTop + 194, 250);
  const legacyEvidence = legacySignatureEvidenceLabel(contributor, payload);
  if (legacyEvidence) {
    pdf.fillColor("#7a3b00").fontSize(7.5).text(legacyEvidence, left + 16, signatureTop + 230, {
      width: width - 32
    });
  } else if (contributor.signedAt && String(contributor.signedAgreementChecksum || "").trim()) {
    pdf.fillColor("#3d5a3d").fontSize(7.5).text(
      "Signature bound to ownership terms captured at signing time.",
      left + 16,
      signatureTop + 230,
      { width: width - 32 }
    );
  }

  pdf.restore();
  pdf.y = top + 486;
}

function drawAgreementLanguage(pdf, payload) {
  drawSectionHeading(pdf, "Agreement Language");
  ensurePdfSpace(pdf, 366);

  const legalLeft = pdf.page.margins.left;
  const legalWidth = pdf.page.width - pdf.page.margins.left - pdf.page.margins.right;
  const legalTop = pdf.y;
  const innerLeft = legalLeft + 18;
  const innerWidth = legalWidth - 36;
  const clauses = [
    {
      label: "Purpose",
      text: `This split sheet records the parties' agreed ownership, contributor, and administration information for the song or recording identified in this packet.`
    },
    {
      label: "Rights recorded",
      text: `Writer share, publisher share, and master recording share are separate rights categories. Only the categories shown in this packet are being documented for registration, royalty administration, catalog records, clearance, and sync licensing review.`
    },
    {
      label: "No hidden transfer",
      text: "This packet does not by itself transfer copyright, assign publishing administration, create a work-made-for-hire relationship, grant a sync license, grant a master-use license, or replace a separate producer, label, publishing, administration, or sample-clearance agreement unless those terms are expressly stated in a separate signed writing."
    },
    {
      label: "Contributor confirmations",
      text: "Each signer confirms that the names, roles, contact details, PRO, IPI/CAE, publisher details, percentages, and signature information shown for that signer are accurate to the best of that signer's knowledge at the time of signing."
    },
    {
      label: "Missing or updated metadata",
      text: "If a PRO, IPI/CAE, publisher, address, phone, or similar metadata field is incomplete or later changes, the signer agrees to provide updated information in good faith. Metadata updates do not change ownership percentages unless the affected parties sign a revised split sheet."
    },
    {
      label: "Electronic signature and revisions",
      text: "The typed name, drawn signature, email confirmation, timestamp, and audit record are intended to authenticate each signer's electronic signature. Any later change to ownership percentages or rights ownership should be documented in a new signed revision."
    },
    {
      label: "Platform disclaimer",
      text: "Split Sheet Studio provides workflow and documentation tools only. It does not provide legal, tax, publishing, royalty, or clearance advice, and each party may consult their own attorney, manager, publisher, or advisor before relying on this packet."
    }
  ];

  pdf.save();
  pdf.roundedRect(legalLeft, legalTop, legalWidth, 336, 10).fillAndStroke("#fffdf8", "#d7c49b");
  pdf.fillColor("#111111").fontSize(10).text(
    `This packet memorializes the parties' current agreement regarding ${rightsScopeLabel(payload.rightsScope).toLowerCase()}.`,
    innerLeft,
    legalTop + 18,
    { width: innerWidth, lineGap: 2 }
  );

  let y = legalTop + 48;
  clauses.forEach((clause, index) => {
    pdf.fillColor("#7a6740").fontSize(7.4).text(`${index + 1}. ${clause.label.toUpperCase()}`, innerLeft, y, {
      width: innerWidth
    });
    y += 10;
    pdf.fillColor("#222222").fontSize(7.8).text(clause.text, innerLeft, y, {
      width: innerWidth,
      lineGap: 1.7
    });
    y += pdf.heightOfString(clause.text, { width: innerWidth, lineGap: 1.7 }) + 6;
  });
  pdf.restore();
  pdf.y = legalTop + 352;
}

function renderSplitSheetPdf(pdf, docJson, options = {}) {
  const payload = docJson.payload || {};
  const contributors = payload.contributors || [];
  const totals = splitTotals(contributors);
  // Final PDFs must print the stored record checksum. Recomputing after auditChecksum
  // (and related fields) are saved would hash a different payload and mismatch verification.
  const recordedChecksum = String(payload.auditChecksum || "").trim();
  const auditChecksum = (!options.pendingSummary && recordedChecksum)
    ? recordedChecksum
    : checksumFor(docJson);
  const packetLabel = options.pendingSummary ? "Signature Packet Summary" : "Final Executed Split Sheet";
  const branding = options.branding || {};
  const verificationUrl = verificationUrlFor(docJson, baseUrl);
  const verificationId = verificationIdFor({ ...docJson, payload: { ...payload, auditChecksum } });
  let pageNumber = 1;
  const finishPage = () => drawPdfFooter(pdf, docJson, pageNumber, { verificationUrl, verificationId });
  const nextPage = () => {
    finishPage();
    pdf.addPage();
    pageNumber += 1;
  };
  const headerOptions = { customLogoPath: branding.customLogoPath || null };

  drawPdfHeader(
    pdf,
    "Rights Split Sheet",
    `${packetLabel} for ${safeText(payload.songTitle)}`,
    headerOptions
  );

  const summaryLeft = pdf.page.margins.left;
  const summaryTop = pdf.y + 6;
  pdf.y = summaryTop + 14;

  drawSectionHeading(pdf, "Song Information");
  const songInfoRows = [
    { label: "Song title", value: safeText(payload.songTitle) },
    { label: "Alternate title", value: safeText(payload.alternateTitle) },
    { label: "Session date", value: safeText(payload.date) },
    { label: "Session location", value: safeText(payload.sessionLocation) },
    { label: "ISWC", value: safeText(payload.iswc) },
    { label: "ISRC", value: safeText(payload.isrc) },
    { label: "Submission ID", value: safeText(docJson.id) },
    { label: "Version / status", value: `${safeText(payload.version || 1)} / ${safeText(docJson.status)}` },
    { label: "Rights covered", value: rightsScopeLabel(payload.rightsScope) },
    { label: "Completed", value: formatIsoLabel(payload.completedAt) }
  ];
  drawKeyValueGrid(pdf, songInfoRows);

  if (String(payload.notes || "").trim()) {
    drawSectionHeading(pdf, "Session Notes");
    ensurePdfSpace(pdf, 50);
    pdf.roundedRect(pdf.page.margins.left, pdf.y, pdf.page.width - pdf.page.margins.left - pdf.page.margins.right, 42, 8)
      .fillAndStroke("#fffdf8", "#d7c49b");
    pdf.fillColor("#111111").fontSize(9).text(safeText(payload.notes), pdf.page.margins.left + 12, pdf.y + 10, {
      width: pdf.page.width - pdf.page.margins.left - pdf.page.margins.right - 24
    });
    pdf.y += 52;
  }

  drawSectionHeading(pdf, "Ownership Summary");
  const ownershipRows = [
    { label: "Contributors", value: String(contributors.length) },
    { label: "Signature state", value: options.pendingSummary ? "Still collecting signatures" : "All signatures completed" }
  ];
  if (includesCompositionRights(normalizeRightsScope(payload.rightsScope))) {
    ownershipRows.unshift(
      { label: "Total writer share", value: formatPercent(totals.writer) },
      { label: "Total publisher share", value: formatPercent(totals.publisher) }
    );
  }
  if (includesMasterRights(normalizeRightsScope(payload.rightsScope))) {
    ownershipRows.unshift({ label: "Total master share", value: formatPercent(totals.master) });
  }
  drawKeyValueGrid(pdf, ownershipRows);

  drawSectionHeading(pdf, "Contributor Snapshot");
  drawContributorGrid(pdf, contributors, { ...options, rightsScope: payload.rightsScope });

  ensurePdfSpace(pdf, 72);
  pdf.roundedRect(summaryLeft, pdf.y + 4, pdf.page.width - pdf.page.margins.left - pdf.page.margins.right, 58, 8)
    .fillAndStroke("#111111", "#d7c49b");
  pdf.fillColor("#d4af37").fontSize(7).text("PACKET CONTENTS", summaryLeft + 14, pdf.y + 14, { width: 140 });
  pdf.fillColor("#ffffff").fontSize(8.5).text(
    [
      `${contributors.length} contributor signature page${contributors.length === 1 ? "" : "s"}`,
      "Agreement language",
      "Execution audit and checksum"
    ].join(" | "),
    summaryLeft + 14,
    pdf.y + 25,
    { width: pdf.page.width - pdf.page.margins.left - pdf.page.margins.right - 28 }
  );
  pdf.fillColor("#d8d8d8").fontSize(7.5).text(
    "This packet is the locked record for the completed split sheet. Use a revised split sheet for future changes.",
    summaryLeft + 14,
    pdf.y + 42,
    { width: pdf.page.width - pdf.page.margins.left - pdf.page.margins.right - 28 }
  );
  pdf.y += 74;

  contributors.forEach((contributor, index) => {
    nextPage();
    drawPdfHeader(
      pdf,
      "Contributor Signature Packet",
      `${safeText(payload.songTitle)} | contributor ${index + 1} of ${contributors.length}`,
      headerOptions
    );
    drawSectionHeading(pdf, "Contributor Details");
    drawContributorDetailSection(pdf, contributor, index, payload.rightsScope, payload);
  });

  nextPage();
  drawPdfHeader(
    pdf,
    "Agreement Language",
    `${safeText(payload.songTitle)} | legal summary`,
    headerOptions
  );
  drawAgreementLanguage(pdf, payload);

  drawSectionHeading(pdf, "Execution Audit");
  const legacyCount = (payload.contributors || []).filter((row) => isDisplayLegacyUnverifiedSignature(row, payload)).length;
  drawKeyValueGrid(pdf, [
    { label: "All parties confirmed", value: payload.allPartiesAgree ? "Yes" : "No" },
    { label: "Completed at", value: formatIsoLabel(payload.completedAt) },
    { label: "Audit events", value: String((payload.auditTrail || []).length) },
    { label: "Record checksum", value: auditChecksum },
    { label: "Verification ID", value: verificationId },
    { label: "Verification URL", value: verificationUrl },
    ...(legacyCount
      ? [{
        label: "Legacy signatures",
        value: `${legacyCount} collected before ownership terms were recorded at signing. Those historical terms are not independently verified.`
      }]
      : [])
  ]);
  if (options.verificationQrPng) {
    ensurePdfSpace(pdf, 88);
    const qrLeft = pdf.page.margins.left;
    pdf.fontSize(8).fillColor("#7a6740").text("Scan to verify this signed record", qrLeft, pdf.y + 4, {
      width: 220
    });
    try {
      pdf.image(options.verificationQrPng, qrLeft, pdf.y + 2, { fit: [72, 72] });
      pdf.y += 78;
    } catch {
      pdf.moveDown(0.4);
    }
  }

  finishPage();

  return { auditChecksum };
}

async function generateFinalSplitPdf(docJson) {
  const outPath = splitPdfPath(docJson.id);
  const tempPath = `${outPath}.${process.pid}.${Date.now()}.tmp`;
  const branding = await resolveOwnerPdfBranding(docJson);
  const pdf = new PDFDocument({ margin: 24 });
  const stream = fs.createWriteStream(tempPath);
  pdf.pipe(stream);
  const verificationQrPng = await buildQrPngBuffer(verificationUrlFor(docJson, baseUrl), { width: 144 });
  const { auditChecksum } = renderSplitSheetPdf(pdf, docJson, {
    pendingSummary: false,
    branding,
    verificationQrPng
  });
  pdf.end();

  return new Promise((resolve, reject) => {
    stream.on("finish", async () => {
      try {
        fs.renameSync(tempPath, outPath);
        let storage = null;
        if (pdfStorageMode === "s3") {
          const key = splitPdfS3Key(docJson.id);
          await s3Client.send(new PutObjectCommand({
            Bucket: s3Bucket,
            Key: key,
            Body: fs.createReadStream(outPath),
            ContentType: "application/pdf",
            ContentDisposition: `attachment; filename="${pdfDownloadFilename(docJson.id)}"`
          }));
          storage = {
            provider: "s3",
            bucket: s3Bucket,
            key,
            region: s3Region,
            uploadedAt: nowIso()
          };
          docJson.payload = docJson.payload || {};
          docJson.payload.finalPdfStorage = storage;
        }
        docJson.payload = docJson.payload || {};
        docJson.payload.verificationUrl = verificationUrlFor(docJson, baseUrl);
        docJson.payload.verificationId = verificationIdFor({
          ...docJson,
          payload: { ...docJson.payload, auditChecksum }
        });
        resolve({ outPath, auditChecksum, storage, branding });
      } catch (error) {
        reject(error);
      }
    });
    stream.on("error", (error) => {
      try { fs.unlinkSync(tempPath); } catch {}
      reject(error);
    });
  });
}

async function streamStoredFinalPdf(docJson, res, options = {}) {
  const remotePdf = docJson?.payload?.finalPdfStorage;
  if (!remotePdf || remotePdf.provider !== "s3" || !remotePdf.bucket || !remotePdf.key || !s3Client) {
    return false;
  }

  const s3Object = await s3Client.send(new GetObjectCommand({
    Bucket: remotePdf.bucket,
    Key: remotePdf.key
  }));
  res.setHeader("Content-Type", s3Object.ContentType || "application/pdf");
  res.setHeader(
    "Content-Disposition",
    options.inline ? pdfContentDisposition(docJson.id, "final", true) : (s3Object.ContentDisposition || pdfContentDisposition(docJson.id))
  );
  if (s3Object.ContentLength) {
    res.setHeader("Content-Length", String(s3Object.ContentLength));
  }
  s3Object.Body.pipe(res);
  return true;
}

function isS3NotFoundError(error) {
  const status = Number(error?.$metadata?.httpStatusCode || 0);
  const name = String(error?.name || error?.Code || "");
  return status === 404 || name === "NotFound" || name === "NoSuchKey";
}

async function storedFinalPdfMissing(docJson) {
  if (fs.existsSync(splitPdfPath(docJson.id))) return false;
  const remotePdf = docJson?.payload?.finalPdfStorage;
  if (!remotePdf || remotePdf.provider !== "s3" || !remotePdf.bucket || !remotePdf.key || !s3Client) {
    return true;
  }
  try {
    await s3Client.send(new HeadObjectCommand({
      Bucket: remotePdf.bucket,
      Key: remotePdf.key
    }));
    return false;
  } catch (error) {
    if (isS3NotFoundError(error)) return true;
    const wrapped = new Error(error.message || "Transient PDF storage error");
    wrapped.code = "PDF_STORAGE_TRANSIENT";
    wrapped.cause = error;
    throw wrapped;
  }
}

async function regenerateMissingFinalPdf(docJson) {
  const existing = finalPdfRegenInFlight.get(docJson.id);
  if (existing) return existing;
  const work = withCompletionOutboxLock(docJson.id, async () => {
    const latest = await loadSubmission(docJson.id) || docJson;
    if (fs.existsSync(splitPdfPath(latest.id)) && String(latest.payload?.auditChecksum || "").trim()) {
      Object.assign(docJson, latest);
      return { outPath: splitPdfPath(latest.id), auditChecksum: latest.payload.auditChecksum };
    }
    const expectedUpdatedAt = latest.updatedAt;
    const recordedChecksum = String(latest.payload?.auditChecksum || "").trim();
    const regenerated = await generateFinalSplitPdf(latest);
    latest.payload = latest.payload || {};
    if (!recordedChecksum) {
      latest.payload.auditChecksum = regenerated.auditChecksum;
    }
    latest.updatedAt = nowIso();
    const saved = await saveSubmissionIfUnchanged(latest, expectedUpdatedAt);
    if (saved) await saveCompletionPacketState(latest);
    if (!saved) {
      const reloaded = await loadSubmission(latest.id);
      if (reloaded) Object.assign(latest, reloaded);
    }
    Object.assign(docJson, latest);
    return regenerated;
  });
  finalPdfRegenInFlight.set(docJson.id, work);
  try {
    return await work;
  } finally {
    finalPdfRegenInFlight.delete(docJson.id);
  }
}

async function resolvePdfLegacyRolloutAt() {
  // Additive: persists one launch_operations row. Env override wins when set; otherwise DB, else first boot.
  const envOverride = String(process.env.PDF_LEGACY_LINK_ROLLOUT_AT || "").trim();
  const envIso = envOverride && Number.isFinite(Date.parse(envOverride))
    ? new Date(envOverride).toISOString()
    : null;
  await launchStore.withLock("pdf-legacy-rollout", async () => {
    const existing = await launchStore.get(PDF_LEGACY_ROLLOUT_OP_ID);
    const existingIso = existing && (existing.iso || existing.at || existing);
    const existingValid = existingIso && typeof existingIso === "string" && Number.isFinite(Date.parse(existingIso));
    if (envIso) {
      pdfLegacyRolloutAtIso = envIso;
      if (!existingValid) {
        await launchStore.set(PDF_LEGACY_ROLLOUT_OP_ID, { iso: envIso, source: "env" });
      }
      return;
    }
    if (existingValid) {
      pdfLegacyRolloutAtIso = existingIso;
      return;
    }
    const iso = nowIso();
    await launchStore.set(PDF_LEGACY_ROLLOUT_OP_ID, { iso, source: "first-boot" });
    pdfLegacyRolloutAtIso = iso;
  });
  if (!pdfLegacyRolloutAtIso) {
    pdfLegacyRolloutAtIso = envIso || nowIso();
  }
  console.log(`PDF legacy link grace anchors to rollout ${pdfLegacyRolloutAtIso}`);
}

async function initializeRuntime() {
  await redisReady;
  await databaseService.ping();
  await resolvePdfLegacyRolloutAt();
  if (pdfStorageMode === "s3") {
    console.log(`S3 PDF storage enabled (${s3Bucket}/${s3Prefix || "."})`);
  }
  if (automaticSignerReminders) {
    const timer = setInterval(() => {
      runAutomaticSignerRemindersWithLock().catch((error) => console.error("Automatic signer reminder failed:", error.message || error));
    }, signerReminderIntervalMinutes * 60 * 1000);
    timer.unref();
    setTimeout(() => {
      runAutomaticSignerRemindersWithLock().catch((error) => console.error("Initial signer reminder run failed:", error.message || error));
    }, 5000).unref();
    console.log(`Automatic signer reminders enabled (${signerReminderAfterHours}h threshold)`);
  }
  if (completionSweepEnabled()) {
    const intervalMs = Math.max(200, Number(process.env.COMPLETION_OUTBOX_SWEEP_INTERVAL_MS || 15000));
    const timer = setInterval(() => {
      sweepFlaggedCompletionOutbox().catch((error) => console.error("Completion outbox sweep failed:", error.message || error));
    }, intervalMs);
    timer.unref();
    setTimeout(() => {
      sweepFlaggedCompletionOutbox().catch((error) => console.error("Initial completion outbox sweep failed:", error.message || error));
    }, 250).unref();
    console.log(`Completion outbox sweep enabled (${intervalMs}ms)`);
  }
}

async function sendEmail({ subject, html, text, to, attachments = [], headers = {} }) {
  const rawRecipients = Array.isArray(to) ? to : (to ? [to] : []);
  const recipientList = uniq(rawRecipients.map((row) => String(row || "").trim()).filter(Boolean));
  if (!recipientList.length) {
    return { ok: false, skipped: true, reason: "no_recipients" };
  }
  if (emailJourneysEnabled && emailJourneyMode === "beta" && recipientList.some(email => !emailJourneyBetaRecipients.includes(String(email).toLowerCase()))) {
    return { ok: false, skipped: true, reason: "beta_recipient_not_allowed" };
  }

  const hasSmtp = Boolean(process.env.SMTP_USER && process.env.SMTP_PASS);
  const senderAddress = require('nodemailer/lib/addressparser')(process.env.FROM_EMAIL || process.env.SMTP_USER || '')[0]?.address;
  const sender = { name: 'Split Sheet Studio', address: senderAddress };
  const hasSes = Boolean((process.env.SES_REGION || process.env.AWS_REGION || process.env.AWS_PROFILE || process.env.FROM_EMAIL) && process.env.FROM_EMAIL);

  if (!hasSmtp && !hasSes) {
    return { ok: false, skipped: true, reason: "smtp_not_configured" };
  }

  if (hasSmtp) {
    const t = nodemailer.createTransport({
      host: process.env.SMTP_HOST || "smtp.gmail.com",
      port: Number(process.env.SMTP_PORT || 465),
      secure: String(process.env.SMTP_SECURE || "true") === "true",
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
      tls: {
        rejectUnauthorized: String(process.env.SMTP_TLS_REJECT_UNAUTHORIZED || "true") === "true"
      }
    });
    try {
      const info = await t.sendMail({ from: sender, to: recipientList.join(","), subject, html, text, attachments, headers });
      return { ok: true, skipped: false, reason: "sent", provider: "smtp", messageId: info.messageId || null, sentAt: nowIso() };
    } catch (e) {
      console.error("Email send failed:", e.message || e);
      return { ok: false, skipped: false, reason: `smtp_error:${e.message || "unknown"}` };
    }
  }

  const sesRegion = process.env.SES_REGION || process.env.AWS_REGION || "us-east-1";
  const sesClient = new SESv2Client({ region: sesRegion });
  let normalizedRecipients = recipientList;
  try {
    if (!sesIdentityCache) {
      const identityResp = await sesClient.send(new ListEmailIdentitiesCommand({}));
      sesIdentityCache = (identityResp.EmailIdentities || [])
        .filter((row) => row.IdentityType === "EMAIL_ADDRESS" && row.VerificationStatus === "SUCCESS")
        .reduce((map, row) => {
          map[String(row.IdentityName || "").toLowerCase()] = row.IdentityName;
          return map;
        }, {});
    }
    normalizedRecipients = recipientList.map((address) => sesIdentityCache[String(address).toLowerCase()] || address);
  } catch (e) {
    console.error("SES identity lookup failed:", e.message || e);
  }
  const sesTransport = nodemailer.createTransport({
    SES: { sesClient, SendEmailCommand }
  });
  try {
    const info = await sesTransport.sendMail({
      from: sender,
      to: uniq(normalizedRecipients).join(","),
      replyTo: process.env.REPLY_TO_EMAIL || process.env.NOTIFY_EMAIL || process.env.FROM_EMAIL,
      subject,
      html,
      text,
      attachments,
      headers
    });
    return { ok: true, skipped: false, reason: "sent", provider: "ses", messageId: info.messageId || null, sentAt: nowIso() };
  } catch (e) {
    console.error("SES send failed:", e.message || e);
    return { ok: false, skipped: false, reason: `ses_error:${e.message || "unknown"}` };
  }
}

function verificationEmailHtml({ displayName, verifyUrl, expiresAt }) {
  // Keep the href on a single short attribute and also print the URL on its own line so
  // quoted-printable soft wraps and naive .eml scrapers are less likely to corrupt the token.
  return `<div style="font-family:Arial,sans-serif;line-height:1.55;color:#111">
    <h2 style="margin:0 0 10px">Verify your Split Sheet Studio account</h2>
    <p style="margin:0 0 12px">Hi ${escapeHtml(displayName || "there")},</p>
    <p style="margin:0 0 12px">Confirm this email address so you can recover your password and keep your account secure.</p>
    <p style="margin:0 0 14px"><a href="${escapeHtml(verifyUrl)}">Verify your email</a></p>
    <p style="margin:0 0 12px;word-break:break-all">If the button does not work, open this exact link:<br>${escapeHtml(verifyUrl)}</p>
    <p style="margin:0 0 12px">This link expires on ${new Date(expiresAt).toUTCString()}.</p>
    <hr style="border:none;border-top:1px solid #ddd;margin:14px 0" />
    <p style="margin:0">Split Sheet Studio<br/>Account verification</p>
  </div>`;
}
function plainTextName(value) {
  return String(value || "")
    .replace(/<[^>]*>/g, "")
    .replace(/[<>&"]/g, "")
    .trim() || "there";
}
function verificationEmailText({ displayName, verifyUrl, expiresAt }) {
  return [
    `Hi ${plainTextName(displayName)},`,
    "",
    "Confirm your Split Sheet Studio email address with this link:",
    verifyUrl,
    "",
    `This link expires on ${new Date(expiresAt).toUTCString()}.`,
    "",
    "Split Sheet Studio"
  ].join("\n");
}

function passwordResetEmailHtml({ displayName, resetUrl, expiresAt }) {
  return `<div style="font-family:Arial,sans-serif;line-height:1.55;color:#111">
    <h2 style="margin:0 0 10px">Reset your Split Sheet Studio password</h2>
    <p style="margin:0 0 12px">Hi ${escapeHtml(displayName || "there")},</p>
    <p style="margin:0 0 12px">Use the link below to set a new password for your account.</p>
    <p style="margin:0 0 14px"><a href="${resetUrl}">Reset password</a></p>
    <p style="margin:0 0 12px">This link expires on ${new Date(expiresAt).toUTCString()}.</p>
    <p style="margin:0 0 12px">If you did not request this change, you can ignore this email.</p>
    <hr style="border:none;border-top:1px solid #ddd;margin:14px 0" />
    <p style="margin:0">Split Sheet Studio<br/>Account recovery</p>
  </div>`;
}

async function sendVerificationEmail({ user, token, expiresAt, next = '/account' }) {
  if (!user?.email || !token || !expiresAt) {
    return { ok: false, skipped: true, reason: "missing_verification_payload" };
  }
  const safeNext = safeRedirectPath(next);
  const verifyUrl = `${baseUrl}/verify-email?token=${encodeURIComponent(token)}&next=${encodeURIComponent(safeNext)}`;
  const emailResult = await sendEmail({
    to: [user.email],
    subject: "Verify your Split Sheet Studio account",
    html: verificationEmailHtml({
      displayName: user.displayName,
      verifyUrl,
      expiresAt
    }),
    text: verificationEmailText({
      displayName: user.displayName,
      verifyUrl,
      expiresAt
    })
  });
  return {
    ...emailResult,
    verifyUrl: authDebugTokens ? verifyUrl : undefined
  };
}

async function sendPasswordResetEmail({ user, token, expiresAt }) {
  if (!user?.email || !token || !expiresAt) {
    return { ok: false, skipped: true, reason: "missing_reset_payload" };
  }
  const resetUrl = `${baseUrl}/reset-password?token=${encodeURIComponent(token)}`;
  const emailResult = await sendEmail({
    to: [user.email],
    subject: "Reset your Split Sheet Studio password",
    html: passwordResetEmailHtml({
      displayName: user.displayName,
      resetUrl,
      expiresAt
    })
  });
  return {
    ...emailResult,
    resetUrl: authDebugTokens ? resetUrl : undefined
  };
}

async function notifyApprovedCollaboratorSaved({ owner, profile, doc }) {
  if (!owner?.email || !profile?.email) return { ok: false, skipped: true, reason: "missing_owner_or_profile" };
  return sendEmail({
    to: [owner.email],
    subject: `Approved collaborator saved - ${profile.legalName || profile.email}`,
    html: `<div style="font-family:Arial,sans-serif;line-height:1.55;color:#111">
      <h2 style="margin:0 0 10px">Approved collaborator saved</h2>
      <p style="margin:0 0 12px">${escapeHtml(profile.legalName || profile.email)} approved and signed the split sheet for <b>${escapeHtml(doc?.payload?.songTitle || "your song")}</b>.</p>
      <p style="margin:0 0 12px">Their verified collaborator profile is now available when you create your next split sheet.</p>
      <p style="margin:0 0 14px"><a href="${baseUrl}/split-sheet">Create another split sheet</a></p>
      <hr style="border:none;border-top:1px solid #ddd;margin:14px 0" />
      <p style="margin:0">Split Sheet Studio<br/>Approved collaborators</p>
    </div>`
  });
}

async function saveApprovedCollaboratorFromSignature(doc, signer) {
  if (!doc?.ownerUserId || !signer?.email) return null;
  const owner = await authService.getUserById(doc.ownerUserId);
  if (!owner || !approvedCollaboratorsEnabled(owner)) return null;
  const profile = await collaboratorService.upsertApprovedProfile({
    ownerUserId: owner.id,
    sourceSubmissionId: doc.id,
    contributor: signer,
    approvedAt: signer.signedAt || nowIso()
  });
  if (profile) {
    notifyApprovedCollaboratorSaved({ owner, profile, doc })
      .catch((error) => console.error("Failed to notify approved collaborator save:", error.message || error));
  }
  return profile;
}

async function saveApprovedCollaboratorsFromCompletedSplit(doc) {
  const contributors = doc?.payload?.contributors || [];
  const signedContributors = contributors.filter((contributor) => contributor?.signedAt && contributor?.email);
  await Promise.all(signedContributors.map((contributor) => saveApprovedCollaboratorFromSignature(doc, contributor)));
}

function formatMoney(amountCents, currency = "usd") {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: String(currency || "usd").toUpperCase()
  }).format(Number(amountCents || 0) / 100);
}

function storefrontPriceLabel() {
  return formatMoney(stripePluginPriceUsdCents, "usd");
}

function versionParts(value) {
  return String(value || "")
    .trim()
    .replace(/^v/i, "")
    .split(/[^\d]+/)
    .filter(Boolean)
    .slice(0, 4)
    .map((part) => Number(part) || 0);
}

function compareVersions(a, b) {
  const left = versionParts(a);
  const right = versionParts(b);
  const length = Math.max(left.length, right.length, 3);
  for (let index = 0; index < length; index += 1) {
    const diff = (left[index] || 0) - (right[index] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

function latestBlogPosts(limit = 3) {
  return listPosts().slice(0, limit);
}

function marketingSiteUrl(pathname = "") {
  const origin = rootDomain === appHost ? baseOrigin.origin : `https://${rootDomain}`;
  return `${origin}${pathname}`;
}

function escapeXml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function publicNavModel() {
  return {
    appUrl: baseUrl,
    signupUrl: `${baseUrl}/signup`,
    pricingUrl: "/pricing",
    blogUrl: "/blog",
    supportUrl: "/support",
    supportEmail,
    rootDomain
  };
}

function socialImageUrl() {
  return marketingSiteUrl("/og-image.png");
}

function paidPlanOptions() {
  return Object.values(PLAN_DEFINITIONS).filter((plan) => Number(plan.monthlyPriceUsdCents || 0) > 0);
}

function approvedCollaboratorsEnabled(user = {}) {
  return planForUser(user).key !== "free";
}

function studioBrandingEnabled(user = {}) {
  return planForUser(user).key === "studio_pro";
}

function mlcBulkExportEnabled(user = {}) {
  return mlcBulkExportEnabledForPlan(planForUser(user).key);
}

function canViewRegistrationSummary(doc, user) {
  if (!doc || doc.type !== "split-sheet") return false;
  if (String(doc.status || "").toLowerCase() !== "completed" && !(String(doc.status || "").toLowerCase() === "archived" && doc.payload?.supersededAt)) {
    return false;
  }
  if (String(doc.payload?.rightsScope || "") === "master") return false;
  return canAccessSplitSheet(doc, user) || canReadSharedSplitSheet(doc, user);
}

function csvResponse(res, filename, matrix) {
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  return res.send(matrix.map((row) => row.map(csvCell).join(",")).join("\n"));
}

async function approvedCollaboratorViewModel(user) {
  const enabled = approvedCollaboratorsEnabled(user);
  const profiles = enabled && user?.id ? await collaboratorService.listProfiles(user.id) : [];
  return {
    enabled,
    profiles
  };
}

async function brandingViewModel(user) {
  const enabled = studioBrandingEnabled(user);
  const logo = enabled ? await brandingService.getLogoMeta(user) : null;
  return {
    enabled,
    hasLogo: Boolean(logo),
    logoUrl: logo ? `/account/branding/logo?v=${encodeURIComponent(logo.updatedAt || "")}` : null,
    mimeType: logo?.mimeType || null,
    updatedAt: logo?.updatedAt || null,
    maxBytes: brandingService.MAX_LOGO_BYTES
  };
}

async function resolveOwnerPdfBranding(doc) {
  if (!doc?.ownerUserId) {
    return { customLogoPath: null, studioBranding: false };
  }
  const owner = await authService.getUserById(doc.ownerUserId);
  if (!owner || !studioBrandingEnabled(owner)) {
    return { customLogoPath: null, studioBranding: false, owner };
  }
  const logo = await brandingService.getLogoMeta(owner);
  return {
    customLogoPath: logo?.path || null,
    studioBranding: Boolean(logo?.path),
    owner
  };
}

function ensureSessionQrOnPayload(payload) {
  return ensureSessionSignToken(payload, {
    hoursFromNow,
    ttlHours: signerLinkTtlHours
  });
}

async function saveCollaboratorsFromSentSheet(doc) {
  if (!doc?.ownerUserId) return;
  const owner = await authService.getUserById(doc.ownerUserId);
  if (!owner || !approvedCollaboratorsEnabled(owner)) return;
  const contributors = Array.isArray(doc?.payload?.contributors) ? doc.payload.contributors : [];
  await Promise.all(contributors.filter((contributor) => contributor?.email).map((contributor) =>
    collaboratorService.upsertApprovedProfile({
      ownerUserId: owner.id,
      sourceSubmissionId: doc.id,
      contributor,
      approvedAt: contributor.signedAt || nowIso()
    })
  ));
}

async function lastOwnedCrewSheet(user) {
  if (!user?.id) return null;
  const docs = await submissionStore.listSubmissions({
    ownerUserId: user.id,
    ownerEmail: user.email,
    type: "split-sheet"
  });
  return docs.find((doc) => {
    const status = String(doc.status || "").toLowerCase();
    return status !== "draft" && status !== "archived" && Array.isArray(doc.payload?.contributors) && doc.payload.contributors.length > 0;
  }) || null;
}

function crewPrefillFromDoc(doc) {
  return {
    songTitle: doc?.payload?.songTitle || "",
    submissionId: doc?.id || null,
    contributors: (doc?.payload?.contributors || []).map((contributor) => ({
      legalName: contributor.legalName || "",
      stageName: contributor.stageName || "",
      role: contributor.role || "",
      address: contributor.address || "",
      phone: contributor.phone || "",
      email: contributor.email || "",
      pro: contributor.pro || "",
      ipi: contributor.ipi || "",
      publisherName: contributor.publisherName || "",
      publisherIpi: contributor.publisherIpi || "",
      writerShare: contributor.writerShare || "",
      publisherShare: contributor.publisherShare || "",
      masterShare: contributor.masterShare || ""
    }))
  };
}

async function qrPayloadForDoc(doc) {
  const payload = ensureSessionQrOnPayload(doc.payload || {});
  if (payload.sessionSignToken !== doc.payload?.sessionSignToken) {
    doc.payload = payload;
    doc.updatedAt = nowIso();
    await saveSubmissionRow(doc);
  }
  const url = sessionSignUrl(doc, baseUrl);
  const qrDataUrl = await buildQrDataUrl(url);
  const pendingCount = (doc.payload?.contributors || []).filter((contributor) => !contributor.signedAt).length;
  return {
    url,
    qrDataUrl,
    expiresAt: doc.payload.sessionSignTokenExpiresAt || null,
    songTitle: doc.payload.songTitle || "",
    status: doc.status,
    pendingCount,
    slots: publicQrSlots(doc)
  };
}

function normalizeBillingInterval(value) {
  return String(value || "").trim().toLowerCase() === "year" ? "year" : "month";
}

function stripePriceIdForPlan(plan, interval = "month") {
  const envName = normalizeBillingInterval(interval) === "year" ? plan.annualStripePriceEnv : plan.stripePriceEnv;
  return String(process.env[envName] || "").trim();
}

function pluginDownloadHref(purchase) {
  return `${baseUrl}/downloads/plugin/${encodeURIComponent(purchase.id)}?token=${encodeURIComponent(purchase.downloadToken)}`;
}

function isPaidStripeCheckoutSession(session) {
  return String(session?.payment_status || "").toLowerCase() === "paid";
}

function pluginPurchaseEmailHtml({ purchase, downloadHref }) {
  return `<div style="font-family:Arial,sans-serif;line-height:1.55;color:#111">
    <h2 style="margin:0 0 10px">Your Split Sheet Studio plugin is ready</h2>
    <p style="margin:0 0 10px">Thanks for purchasing <b>${stripePluginProductName}</b>.</p>
    <p style="margin:0 0 10px">Order amount: <b>${formatMoney(purchase.amountTotal, purchase.currency)}</b></p>
    <p style="margin:0 0 10px">Version: <b>${pluginVersionLabel}</b></p>
    <p style="margin:0 0 14px"><a href="${downloadHref}">Download the installer</a></p>
    <p style="margin:0 0 10px">This link is tied to your purchase record and can be used to install the current build.</p>
    <hr style="border:none;border-top:1px solid #ddd;margin:14px 0" />
    <p style="margin:0">Split Sheet Studio storefront<br/>${rootDomain}</p>
  </div>`;
}

async function sendPluginPurchaseEmail(purchase) {
  if (!purchase?.customerEmail) {
    return { ok: false, skipped: true, reason: "missing_customer_email" };
  }
  const downloadHref = pluginDownloadHref(purchase);
  const result = await sendEmail({
    to: [purchase.customerEmail],
    subject: `${stripePluginProductName} download`,
    html: pluginPurchaseEmailHtml({ purchase, downloadHref })
  });
  if (result.ok) {
    await storefrontService.markDeliveryEmailSent(purchase.id);
  }
  return result;
}

async function fulfillPluginCheckoutSession(session) {
  const purchase = await storefrontService.recordCheckoutSession(session, {
    productSku: stripePluginProductSku
  });
  if (!purchase.deliveryEmailSentAt && String(purchase.paymentStatus).toLowerCase() === "paid") {
    await sendPluginPurchaseEmail(purchase);
    return storefrontService.getPurchaseById(purchase.id);
  }
  return purchase;
}

async function redirectToPresignedPluginDownload({ bucket, key, filename }) {
  if (!s3Client || !bucket || !key) return false;
  const expiresIn = Math.max(60, Number(process.env.PLUGIN_DOWNLOAD_PRESIGN_SECONDS || 300));
  const command = new GetObjectCommand({
    Bucket: bucket,
    Key: key,
    ResponseContentDisposition: `attachment; filename="${filename || path.basename(key)}"`
  });
  const url = await getSignedUrl(s3Client, command, { expiresIn });
  return url;
}

async function sendPluginInstaller(res) {
  if (pluginDownloadUrl) {
    return res.redirect(302, pluginDownloadUrl);
  }

  if (pluginDownloadPath && fs.existsSync(pluginDownloadPath)) {
    return res.download(pluginDownloadPath, path.basename(pluginDownloadPath));
  }

  if (s3Client && pluginDownloadBucket && pluginDownloadKey) {
    try {
      const url = await redirectToPresignedPluginDownload({
        bucket: pluginDownloadBucket,
        key: pluginDownloadKey,
        filename: path.basename(pluginDownloadKey)
      });
      if (url) {
        res.setHeader("Cache-Control", "no-store");
        return res.redirect(302, url);
      }
    } catch (error) {
      console.error("Plugin installer delivery failed:", error.message || error);
    }
  }

  return res.status(503).render("auth-message", {
    title: "Installer unavailable",
    message: "The plugin installer is not configured on this environment yet.",
    details: "Set PLUGIN_DOWNLOAD_URL, PLUGIN_DOWNLOAD_PATH, or S3 download settings before opening storefront downloads.",
    actionHref: "/pricing",
    actionLabel: "Back to pricing",
    debugLink: null
  });
}

async function sendMacPluginInstaller(res) {
  if (!macPluginDownloadEnabled) {
    return res.status(503).render("auth-message", {
      title: "Mac download coming soon",
      message: "The macOS Audio Unit version is prepared but not publicly available yet.",
      details: "It must be built on macOS, signed with an Apple Developer ID, notarized, and validated in Logic Pro before this download is enabled.",
      actionHref: "/plugin",
      actionLabel: "View Windows plugin downloads",
      debugLink: null
    });
  }

  if (macPluginDownloadUrl) {
    return res.redirect(302, macPluginDownloadUrl);
  }

  if (macPluginDownloadPath && fs.existsSync(macPluginDownloadPath)) {
    return res.download(macPluginDownloadPath, path.basename(macPluginDownloadPath));
  }

  if (s3Client && macPluginDownloadBucket && macPluginDownloadKey) {
    try {
      const url = await redirectToPresignedPluginDownload({
        bucket: macPluginDownloadBucket,
        key: macPluginDownloadKey,
        filename: path.basename(macPluginDownloadKey)
      });
      if (url) {
        res.setHeader("Cache-Control", "no-store");
        return res.redirect(302, url);
      }
    } catch (error) {
      console.error("Mac plugin installer delivery failed:", error.message || error);
    }
  }

  return res.status(503).render("auth-message", {
    title: "Mac installer unavailable",
    message: "The Mac download is enabled, but its installer source is not configured.",
    details: "Set MAC_PLUGIN_DOWNLOAD_URL, MAC_PLUGIN_DOWNLOAD_PATH, or the Mac S3 download settings.",
    actionHref: "/plugin",
    actionLabel: "View Windows plugin downloads",
    debugLink: null
  });
}

function parseWebhookBody(req) {
  if (Buffer.isBuffer(req.body)) {
    return req.body;
  }
  return Buffer.from(JSON.stringify(req.body || {}));
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function splitSummaryHtml(contributors = [], rightsScope = "composition") {
  if (!Array.isArray(contributors) || !contributors.length) return "";
  const scope = normalizeRightsScope(rightsScope);
  const compositionColumns = includesCompositionRights(scope)
    ? `<th style="padding:6px 8px;border:1px solid #ddd;text-align:right;">Writer %</th><th style="padding:6px 8px;border:1px solid #ddd;text-align:right;">Publisher %</th>`
    : "";
  const masterColumn = includesMasterRights(scope)
    ? `<th style="padding:6px 8px;border:1px solid #ddd;text-align:right;">Master %</th>`
    : "";
  const rows = contributors.map((c) => {
    return `<tr>
      <td style="padding:6px 8px;border:1px solid #ddd;">${escapeHtml(c.legalName || c.email)}</td>
      <td style="padding:6px 8px;border:1px solid #ddd;">${escapeHtml(c.role)}</td>
      ${includesCompositionRights(scope) ? `<td style="padding:6px 8px;border:1px solid #ddd;text-align:right;">${Number(c.writerShare || 0)}%</td><td style="padding:6px 8px;border:1px solid #ddd;text-align:right;">${Number(c.publisherShare || 0)}%</td>` : ""}
      ${includesMasterRights(scope) ? `<td style="padding:6px 8px;border:1px solid #ddd;text-align:right;">${Number(c.masterShare || 0)}%</td>` : ""}
    </tr>`;
  }).join("");

  return `<h3 style="margin:12px 0 6px;">Split summary</h3><p><b>Rights covered:</b> ${escapeHtml(rightsScopeLabel(scope))}</p>
    <table style="border-collapse:collapse;width:100%;max-width:720px;font-size:14px;">
      <thead>
        <tr>
          <th style="padding:6px 8px;border:1px solid #ddd;text-align:left;">Contributor</th>
          <th style="padding:6px 8px;border:1px solid #ddd;text-align:left;">Role</th>
          ${compositionColumns}${masterColumn}
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>`;
}

function completionEmailHtml({ title, id, songLabel, downloadUrl, recipients, splitHtml = "", revisionUrl = "" }) {
  const revisionBlock = revisionUrl
    ? `<div style="margin:18px 0 0;padding:16px;border:1px solid #eadfca;border-radius:12px;background:#fffaf0">
      <p style="margin:0 0 8px;font-size:14px;color:#6b5430"><b>Need to change the split later?</b></p>
      <p style="margin:0 0 14px;color:#4b4034">Create a new version without replacing this completed record. Every contributor must review and sign the revised split before it becomes final.</p>
      <p style="margin:0"><a href="${revisionUrl}" style="display:inline-block;background:#171311;color:#f8d76f;border:1px solid #c78a33;padding:11px 16px;border-radius:8px;text-decoration:none;font-weight:bold;">Request revised split sheet</a></p>
    </div>`
    : "";
  const viewUrl = `${downloadUrl}${downloadUrl.includes("?") ? "&" : "?"}view=1`;
  return `<div style="margin:0;padding:0;background:#f4efe5;font-family:Arial,sans-serif;line-height:1.55;color:#171311">
    <div style="max-width:760px;margin:0 auto;padding:24px 14px">
      <div style="overflow:hidden;border:1px solid #ddcfb9;border-radius:18px;background:#fffdf8;box-shadow:0 18px 48px rgba(23,19,17,.12)">
        <div style="padding:24px 26px;background:#171311;color:#f6f3ec">
          <p style="margin:0 0 8px;color:#f8d76f;font-size:11px;font-weight:bold;letter-spacing:.16em;text-transform:uppercase">Split Sheet Studio</p>
          <h2 style="margin:0;font-size:28px;line-height:1.15">${title}</h2>
          <p style="margin:10px 0 0;color:#d9cbb9">The executed split sheet packet is ready for your records.</p>
        </div>
        <div style="padding:24px 26px">
          <div style="display:block;margin:0 0 18px;padding:14px 16px;border:1px solid #eadfca;border-radius:12px;background:#fbf7ee">
            <p style="margin:0 0 8px;color:#7d673f;font-size:12px;font-weight:bold;letter-spacing:.08em;text-transform:uppercase">Packet details</p>
            <p style="margin:0 0 6px">Submission ID: <b>${escapeHtml(id)}</b></p>
            ${songLabel ? `<p style="margin:0">${escapeHtml(songLabel)}</p>` : ""}
          </div>
          ${splitHtml || ""}
          <p style="margin:18px 0 18px;color:#3d352e">Your agreement is complete and the PDF is attached. You can also view it in your browser before downloading.</p>
          <p style="margin:0 0 20px">
            <a href="${viewUrl}" style="display:inline-block;background:#f8d76f;color:#36302a;padding:13px 18px;border-radius:8px;text-decoration:none;font-weight:bold;">View packet</a>
            <a href="${downloadUrl}" style="display:inline-block;margin-left:8px;background:#171311;color:#f8d76f;border:1px solid #c78a33;padding:12px 17px;border-radius:8px;text-decoration:none;font-weight:bold;">Download PDF</a>
          </p>
          ${revisionBlock}
          <div style="margin-top:18px;padding-top:16px;border-top:1px solid #eadfca">
            <p style="margin:0 0 8px;color:#6b5430"><b>Recipients</b></p>
            <p style="margin:0;color:#4b4034">${recipients.map(escapeHtml).join(", ")}</p>
          </div>
        </div>
        <div style="padding:18px 26px;background:#171311;color:#d9cbb9">
          <p style="margin:0"><b style="color:#f8d76f">Blak Marigold Studio</b><br/>blakmarigold.com<br/>512-593-1267</p>
        </div>
      </div>
    </div>
  </div>`;
}

function ensureRevisionToken(doc) {
  doc.payload = doc.payload || {};
  if (!doc.payload.revisionToken) {
    doc.payload.revisionToken = nanoid(22);
  }
  return doc.payload.revisionToken;
}

function revisionUrlFor(doc) {
  const token = ensureRevisionToken(doc);
  return `${baseUrl}/split-sheet/revise/${doc.id}/${token}`;
}

function revisionIsAbandonedOrExpired(revision) {
  if (!revision || revision.type !== "split-sheet") return true;
  const status = String(revision.status || "").toLowerCase();
  if (status === "archived" || status === "deleted") return true;
  if (revision.payload?.revisionAbandonedAt) return true;
  if (revision.payload?.revisionExpiresAt && isPast(revision.payload.revisionExpiresAt)) return true;
  return false;
}

function retireStaleRevisionDocument(revision, { reason = "expired" } = {}) {
  if (!revision || revision.type !== "split-sheet") return revision;
  const status = String(revision.status || "").toLowerCase();
  if (status === "archived" || status === "deleted" || status === "completed") return revision;
  revision.payload = revision.payload || {};
  const previousStatus = revision.status;
  revision.status = "archived";
  revision.payload.revisionAbandonedAt = revision.payload.revisionAbandonedAt || nowIso();
  revision.payload.archivedAt = revision.payload.archivedAt || nowIso();
  revision.payload.archivedFromStatus = revision.payload.archivedFromStatus || previousStatus;
  revision.payload.revisionAuthorityNote = reason === "replaced"
    ? "This revision expired or was replaced by a newer revision. Signers should use the current revision invite or QR links only."
    : "This revision has expired and can no longer be signed. Ask the owner to create a fresh revision if ownership still needs to change.";
  for (const contributor of revision.payload.contributors || []) {
    contributor.signerToken = nanoid(22);
    contributor.signerTokenExpiresAt = nowIso();
  }
  if (revision.payload.sessionSignToken) {
    revision.payload.sessionSignToken = nanoid(28);
    revision.payload.sessionSignTokenExpiresAt = nowIso();
  }
  revokePdfAccessLinks(revision);
  appendAuditEvent(revision, { type: "revision-retired", reason });
  revision.updatedAt = nowIso();
  return revision;
}

async function clearActiveRevisionPointer(doc, revisionId) {
  if (!doc || doc.type !== "split-sheet") return null;
  doc.payload = doc.payload || {};
  if (String(doc.payload.activeRevisionId || "") !== String(revisionId || "")) return null;
  const expectedUpdatedAt = doc.updatedAt;
  doc.payload.activeRevisionId = null;
  if (String(doc.status || "").toLowerCase() === "completed") {
    doc.payload.revisionAuthorityNote = "This completed agreement is the authoritative signed record.";
  }
  appendAuditEvent(doc, { type: "active-revision-cleared", revisionId });
  doc.updatedAt = nowIso();
  const saved = await saveSubmissionIfUnchanged(doc, expectedUpdatedAt);
  return saved || (await loadSubmission(doc.id));
}

const firedArchiveInjectPoints = new Set();
function testInjectArchiveFailure(point) {
  if (String(process.env.NODE_ENV || "") !== "test") return;
  const requested = String(process.env.TEST_INJECT_ARCHIVE_FAILURE || "").trim();
  if (!requested) return;
  const aliases = {
    "before-archive-first": ["before-archive-first", "before-archive-loop"],
    "before-archive-loop": ["before-archive-first", "before-archive-loop"],
    "mid-chain": ["mid-chain"],
    "after-save-predecessor": ["after-save-predecessor"],
    "after-archive-before-email": ["after-archive-before-email", "before-completion-email"],
    "before-completion-email": ["after-archive-before-email", "before-completion-email"]
  };
  const accepted = aliases[point] || [point];
  if (!accepted.includes(requested) && requested !== point) return;
  // One-shot so a retry in the same process can converge after the injected failure.
  if (firedArchiveInjectPoints.has(requested)) return;
  firedArchiveInjectPoints.add(requested);
  const injected = new Error(`Injected archive failure at ${requested}`);
  injected.statusCode = 500;
  injected.code = "INJECTED_ARCHIVE_FAILURE";
  injected.injectPoint = requested;
  throw injected;
}

async function archiveSupersededSourceIfRevisionComplete(doc) {
  if (!doc || String(doc.status || "").toLowerCase() !== "completed") return [];
  const startId = String(doc.payload?.revisionOfId || "").trim();
  if (!startId) return [];
  testInjectArchiveFailure("before-archive-first");

  const run = async (store) => {
    const archived = [];
    const seen = new Set();
    let currentId = startId;
    let processed = 0;
    while (currentId && !seen.has(currentId)) {
      seen.add(currentId);
      testInjectArchiveFailure("before-load-predecessor");
      const previous = await store.getSubmission(currentId);
      if (!previous || previous.type !== "split-sheet") break;
      previous.payload = previous.payload || {};
      const activeId = String(previous.payload.activeRevisionId || "").trim();
      if (activeId && activeId !== doc.id) {
        const active = await store.getSubmission(activeId);
        const activeStatus = String(active?.status || "").toLowerCase();
        if (active && !revisionIsAbandonedOrExpired(active) && activeStatus !== "completed" && activeStatus !== "archived") {
          break;
        }
      }
      previous.payload.activeRevisionId = null;
      if (String(previous.status || "").toLowerCase() !== "archived") {
        testInjectArchiveFailure("before-mark-archived");
        const previousStatus = previous.status;
        previous.status = "archived";
        previous.payload.archivedAt = nowIso();
        previous.payload.archivedFromStatus = previous.payload.archivedFromStatus || previousStatus;
        previous.payload.supersededAt = previous.payload.supersededAt || nowIso();
        previous.payload.revisionAuthorityNote =
          "This agreement was superseded by a completed revision. The newer completed agreement is the authoritative record. Prior emailed PDF tokens are revoked; vault owners can download a historical copy with a fresh link.";
        testInjectArchiveFailure("before-revoke-links");
        revokePdfAccessLinks(previous);
        appendAuditEvent(previous, {
          type: "archived-by-completed-revision",
          revisionId: doc.id
        });
        archived.push(previous);
      } else if (!previous.payload.pdfAccessRevokedAt) {
        // Converge: already archived but links not yet revoked from a prior interruption.
        revokePdfAccessLinks(previous);
      }
      previous.updatedAt = nowIso();
      testInjectArchiveFailure("before-save-predecessor");
      await store.saveSubmission(previous);
      processed += 1;
      const nextId = String(previous.payload?.revisionOfId || "").trim();
      if (processed === 1 && nextId) testInjectArchiveFailure("mid-chain");
      testInjectArchiveFailure("after-save-predecessor");
      currentId = nextId;
    }
    return archived;
  };

  if (typeof submissionStore.runInTransaction === "function") {
    return submissionStore.runInTransaction((tx) => run(tx));
  }
  return run({
    getSubmission: loadSubmission,
    saveSubmission: saveSubmissionRow
  });
}

/**
 * Idempotent convergence helper: if a completed revision still has unarchived
 * predecessors (interrupted completion), finish archival + link revocation.
 * Safe to call on load/retry; does not resend completion email.
 */
function hasCompletionOutboxFlag(doc) {
  return Boolean(doc?.payload?.completionOutbox && typeof doc.payload.completionOutbox === "object");
}

async function reconcileRevisionArchival(doc) {
  if (!doc || doc.type !== "split-sheet") return doc;
  if (String(doc.status || "").toLowerCase() !== "completed") return doc;
  if (!String(doc.payload?.revisionOfId || "").trim()) return doc;
  // Historical completed revisions from before this release have no outbox flag.
  // Access-time and packet recovery must not archive those ancestors.
  if (!hasCompletionOutboxFlag(doc)) return doc;
  try {
    await archiveSupersededSourceIfRevisionComplete(doc);
  } catch (error) {
    if (error?.code === "INJECTED_ARCHIVE_FAILURE") throw error;
    console.error(JSON.stringify({
      event: "revision_archive_reconcile_failed",
      docId: doc.id,
      code: error.code || "exception",
      message: error.message || String(error)
    }));
  }
  return doc;
}

async function sendCompletedSplitSheetPacket(doc, { title = "Split Sheet Completed", subjectPrefix = "Completed Split Sheet", auditType = "completion-email-sent" } = {}) {
  if (!doc || doc.type !== "split-sheet") {
    throw new Error("A split-sheet document is required to send the completed packet.");
  }
  // Always converge predecessor archival/link revocation first (idempotent).
  await reconcileRevisionArchival(doc);
  ensureRevisionToken(doc);
  const contributors = doc.payload?.contributors || [];
  const recipients = uniq([
    ...contributors.map((contributor) => contributor.email),
    ...(doc.payload?.recipientEmails || [])
  ]);
  const finalPdf = splitPdfPath(doc.id);
  // Never rewrite an already issued final PDF just because completion is retried.
  await ensureSplitSheetVersion(doc);
  const alreadyIssued = Boolean(String(doc.payload.auditChecksum || "").trim()) && fs.existsSync(finalPdf);
  if (!alreadyIssued) {
    const { auditChecksum } = await generateFinalSplitPdf(doc);
    if (!doc.payload.auditChecksum) doc.payload.auditChecksum = auditChecksum;
  }

  // Retries must not duplicate a successful completion email.
  const prior = doc.payload.completionEmailDelivery;
  if (auditType === "completion-email-sent" && prior?.ok) {
    await saveCompletionPacketState(doc);
    await reconcileRevisionArchival(doc);
    if (doc.payload?.completionOutbox && !(await predecessorsNeedArchival(doc))) {
      await markCompletionOutboxProgress(doc, { done: true });
    }
    return { emailResult: prior, recipients, skippedDuplicate: true };
  }

  if (String(doc.payload?.revisionOfId || "").trim()) {
    testInjectArchiveFailure("after-archive-before-email");
  }
  const emailResult = await sendEmail({
    subject: `${subjectPrefix} - ${doc.payload.songTitle}${splitSheetVersionSuffix(doc.payload)}`,
    to: recipients,
    html: completionEmailHtml({
      title,
      id: doc.id,
      songLabel: splitSheetSongLabel(doc.payload.songTitle, doc.payload),
      downloadUrl: pdfDownloadUrl(doc),
      recipients,
      revisionUrl: revisionUrlFor(doc),
      splitHtml: splitSummaryHtml(doc.payload?.contributors || [], doc.payload?.rightsScope)
    }),
    attachments: fs.existsSync(finalPdf) ? [{ filename: path.basename(finalPdf), path: finalPdf }] : []
  });
  doc.payload.completionEmailDelivery = emailResult;
  if (auditType === "completion-email-resent") {
    doc.payload.lastCompletionEmailResentAt = nowIso();
  }
  appendAuditEvent(doc, { type: auditType, deliveryStatus: emailResult.ok ? "sent" : "failed" });
  doc.updatedAt = nowIso();
  await saveCompletionPacketState(doc);
  await reconcileRevisionArchival(doc);
  return { emailResult, recipients };
}

const COMPLETION_OUTBOX_MAX_ATTEMPTS = Math.max(1, Number(process.env.COMPLETION_OUTBOX_MAX_ATTEMPTS || 8));
const completionOutboxLocks = new Map();

function completionSweepEnabled() {
  const raw = String(process.env.COMPLETION_OUTBOX_SWEEP || "").trim().toLowerCase();
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  return String(process.env.NODE_ENV || "") !== "test";
}

function flagCompletionOutbox(doc) {
  if (!doc || doc.type !== "split-sheet") return doc;
  doc.payload = doc.payload || {};
  const prior = doc.payload.completionOutbox && typeof doc.payload.completionOutbox === "object"
    ? doc.payload.completionOutbox
    : {};
  doc.payload.completionOutbox = {
    flaggedAt: prior.flaggedAt || nowIso(),
    attempts: Number(prior.attempts || 0),
    done: prior.done === true
  };
  return doc;
}

async function withCompletionOutboxLock(docId, work) {
  const key = String(docId || "");
  const previous = completionOutboxLocks.get(key) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  completionOutboxLocks.set(key, previous.then(() => current, () => current));
  await previous.catch(() => {});
  try {
    return await work();
  } finally {
    release();
    if (completionOutboxLocks.get(key) === current) completionOutboxLocks.delete(key);
  }
}

async function predecessorsNeedArchival(doc) {
  const startId = String(doc?.payload?.revisionOfId || "").trim();
  if (!startId) return false;
  let currentId = startId;
  const seen = new Set();
  while (currentId && !seen.has(currentId)) {
    seen.add(currentId);
    const previous = await loadSubmission(currentId);
    if (!previous || previous.type !== "split-sheet") break;
    if (String(previous.status || "").toLowerCase() !== "archived") return true;
    if (!previous.payload?.pdfAccessRevokedAt) return true;
    currentId = String(previous.payload?.revisionOfId || "").trim();
  }
  return false;
}

async function markCompletionOutboxProgress(doc, { done = false, incrementAttempt = false } = {}) {
  const latest = await loadSubmission(doc.id);
  if (!latest) return doc;
  latest.payload = latest.payload || {};
  if (!latest.payload.completionOutbox) return latest;
  if (incrementAttempt) {
    latest.payload.completionOutbox.attempts = Number(latest.payload.completionOutbox.attempts || 0) + 1;
  }
  if (done) latest.payload.completionOutbox.done = true;
  latest.updatedAt = nowIso();
  await saveSubmissionRow(latest);
  return latest;
}

async function recoverInterruptedRevisionCompletion(doc, emailMeta = {}) {
  if (!doc || doc.type !== "split-sheet") return { doc, emailResult: null };
  if (String(doc.status || "").toLowerCase() !== "completed") {
    return { doc, emailResult: doc.payload?.completionEmailDelivery || null };
  }
  // Only completions flagged by this release may archive ancestors or resend mail.
  if (!hasCompletionOutboxFlag(doc)) {
    return { doc, emailResult: doc.payload?.completionEmailDelivery || null };
  }
  return withCompletionOutboxLock(doc.id, async () => {
    const current = await loadSubmission(doc.id) || doc;
    if (!hasCompletionOutboxFlag(current)) {
      return { doc: current, emailResult: current.payload?.completionEmailDelivery || null };
    }
    await reconcileRevisionArchival(current);
    let latest = await loadSubmission(current.id) || current;
    let emailResult = latest.payload?.completionEmailDelivery || null;
    if (!emailResult?.ok) {
      ({ emailResult } = await sendCompletedSplitSheetPacket(latest, {
        title: emailMeta.title || "Split Sheet Completed",
        subjectPrefix: emailMeta.subjectPrefix || "Completed Split Sheet"
      }));
      latest = await loadSubmission(latest.id) || latest;
    }
    const needsArchive = await predecessorsNeedArchival(latest);
    if (latest.payload?.completionOutbox && emailResult?.ok && !needsArchive) {
      latest = await markCompletionOutboxProgress(latest, { done: true });
    }
    return { doc: latest, emailResult };
  });
}

const completionPacketJobs = new Map();

function completionPacketStillPending(doc) {
  if (!doc || String(doc.status || "").toLowerCase() !== "completed") return false;
  if (!hasCompletionOutboxFlag(doc)) return false;
  if (doc.payload?.completionOutbox?.done === true) return false;
  return !doc.payload?.completionEmailDelivery?.ok;
}

function scheduleCompletionPacket(docId, emailMeta = {}) {
  const key = String(docId || "");
  if (!key) return Promise.resolve();
  const existing = completionPacketJobs.get(key);
  if (existing) return existing;
  const job = (async () => {
    let delayMs = 40;
    for (let attempt = 0; attempt < COMPLETION_OUTBOX_MAX_ATTEMPTS; attempt += 1) {
      try {
        const doc = await loadSubmission(key);
        if (!doc || !completionPacketStillPending(doc)) return;
        await recoverInterruptedRevisionCompletion(doc, emailMeta);
        const latest = await loadSubmission(key);
        if (!latest || !completionPacketStillPending(latest)) return;
      } catch (error) {
        if (error?.code !== "INJECTED_ARCHIVE_FAILURE") {
          console.error(JSON.stringify({
            event: "completion_packet_job_failed",
            docId: key,
            attempt: attempt + 1,
            code: error.code || "exception",
            message: error.message || String(error)
          }));
        }
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      delayMs = Math.min(delayMs * 2, 1500);
    }
  })().finally(() => {
    if (completionPacketJobs.get(key) === job) completionPacketJobs.delete(key);
  });
  completionPacketJobs.set(key, job);
  return job;
}

async function commitCompletionAndSchedulePacket(doc, emailMeta = {}) {
  const hadVersion = Boolean(splitSheetVersionNumber(doc?.payload));
  await ensureSplitSheetVersion(doc);
  if (!hadVersion && splitSheetVersionNumber(doc?.payload)) {
    doc.updatedAt = nowIso();
    await saveSubmissionRow(doc);
  }
  await reconcileRevisionArchival(doc);
  scheduleCompletionPacket(doc.id, emailMeta);
  return doc;
}

function completionFinalizingResult() {
  return { ok: false, pending: true, reason: "finalizing" };
}

let completionSweepRunning = false;
async function sweepFlaggedCompletionOutbox() {
  if (!completionSweepEnabled() || completionSweepRunning) return { swept: 0 };
  completionSweepRunning = true;
  let swept = 0;
  try {
    const docs = await submissionStore.listSubmissions({ type: "split-sheet" });
    for (const doc of docs) {
      const outbox = doc?.payload?.completionOutbox;
      if (!outbox || outbox.done === true) continue;
      if (String(doc.status || "").toLowerCase() !== "completed") continue;
      if (Number(outbox.attempts || 0) >= COMPLETION_OUTBOX_MAX_ATTEMPTS) continue;
      try {
        await markCompletionOutboxProgress(doc, { incrementAttempt: true });
        await recoverInterruptedRevisionCompletion(doc);
        swept += 1;
      } catch (error) {
        if (error?.code !== "INJECTED_ARCHIVE_FAILURE") {
          console.error(JSON.stringify({
            event: "completion_outbox_sweep_failed",
            docId: doc.id,
            code: error.code || "exception",
            message: error.message || String(error)
          }));
        }
      }
    }
  } finally {
    completionSweepRunning = false;
  }
  return { swept };
}

async function reconcileCompletedSuccessorForPredecessor(doc) {
  const successorId = String(doc?.payload?.activeRevisionId || "").trim();
  if (!successorId) return doc;
  const successor = await loadSubmission(successorId);
  if (!successor || String(successor.status || "").toLowerCase() !== "completed") return doc;
  if (!successor.payload?.completionOutbox) return doc;
  await recoverInterruptedRevisionCompletion(successor);
  return (await loadSubmission(doc.id)) || doc;
}

function refreshSignerToken(contributor) {
  contributor.signerToken = nanoid(22);
  contributor.signerTokenExpiresAt = hoursFromNow(signerLinkTtlHours);
}

async function sendSplitInvite(doc, contributor, { reminder = false, renew = false } = {}) {
  if (contributor.signedAt) {
    return { ok: true, skipped: true, reason: "already_signed" };
  }
  if (!contributor.email) {
    return { ok: false, skipped: true, reason: "missing_email" };
  }
  if (renew || !contributor.signerToken || !contributor.signerTokenExpiresAt || isPast(contributor.signerTokenExpiresAt)) {
    refreshSignerToken(contributor);
  }
  const link = `${baseUrl}/split-sheet/sign/${doc.id}/${contributor.signerToken}`;
  const splitHtml = splitSummaryHtml(doc.payload?.contributors || [], doc.payload?.rightsScope);
  const result = await sendEmail({
    subject: `${reminder ? "Reminder" : "Action required"}: Review and sign ${doc.payload.songTitle}`,
    to: [contributor.email],
    html: `<div style="font-family:Arial,sans-serif;line-height:1.55;color:#111"><h2>${reminder ? "Signature reminder" : "Your split sheet is ready for review"}</h2><p>Song: <b>${escapeHtml(doc.payload.songTitle)}</b></p><p>Contributor: <b>${escapeHtml(contributor.legalName || contributor.email)}</b></p>${splitHtml}<p style="margin:18px 0;"><a href="${link}" style="display:inline-block;background:#b8860b;color:#111;padding:12px 18px;border-radius:8px;text-decoration:none;font-weight:bold;">Review and sign split sheet</a></p><p>No account is required to review and sign. Open the secure link, confirm the splits, add your details, and sign from your phone or computer. You can create a free account afterward if you want the completed sheet saved in a vault.</p><p><b>Secure link expires:</b> ${escapeHtml(formatIsoLabel(contributor.signerTokenExpiresAt))}</p><p>Submission ID: ${escapeHtml(doc.id)}</p></div>`
  });
  contributor.inviteEmailStatus = result.ok ? "sent" : "failed";
  contributor.inviteEmailReason = result.reason || null;
  if (result.ok) {
    contributor.inviteSentAt = result.sentAt || nowIso();
    contributor.inviteCount = Number(contributor.inviteCount || 0) + 1;
  }
  if (reminder) {
    contributor.reminderSentAt = result.ok ? (result.sentAt || nowIso()) : contributor.reminderSentAt;
    contributor.reminderCount = Number(contributor.reminderCount || 0) + 1;
  }
  appendAuditEvent(doc, {
    type: reminder ? "signer-reminder-sent" : "signer-invite-sent",
    contributorEmail: contributor.email,
    deliveryStatus: contributor.inviteEmailStatus,
    expiresAt: contributor.signerTokenExpiresAt
  });
  return result;
}

async function runAutomaticSignerReminders() {
  const thresholdMs = signerReminderAfterHours * 60 * 60 * 1000;
  const docs = await listSubmissions();
  for (const doc of docs.filter((row) => row.type === "split-sheet" && row.status === "pending-signatures")) {
    let changed = false;
    for (const contributor of doc.payload?.contributors || []) {
      if (contributor.signedAt || !contributor.email) continue;
      const lastContactAt = contributor.reminderSentAt || contributor.inviteSentAt || doc.createdAt;
      const lastContactTime = new Date(lastContactAt || 0).getTime();
      if (!Number.isFinite(lastContactTime) || Date.now() - lastContactTime < thresholdMs) continue;
      await sendSplitInvite(doc, contributor, { reminder: true, renew: isPast(contributor.signerTokenExpiresAt) });
      changed = true;
    }
    if (changed) {
      doc.updatedAt = nowIso();
      doc.lastReminderRun = { at: nowIso(), mode: "automatic" };
      await saveSubmissionRow(doc);
    }
  }
}

async function runAutomaticSignerRemindersWithLock() {
  if (!redisClient) return runAutomaticSignerReminders();
  await redisReady;
  const lockKey = "splitsheet:jobs:signer-reminders";
  const lockValue = randomToken(16);
  const acquired = await redisClient.set(lockKey, lockValue, { NX: true, EX: Math.max(300, signerReminderIntervalMinutes * 60) });
  if (!acquired) return;
  try {
    return await runAutomaticSignerReminders();
  } finally {
    await redisClient.eval(
      "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
      { keys: [lockKey], arguments: [lockValue] }
    ).catch((error) => console.error("Reminder lock release failed:", error.message || error));
  }
}

function requireAdmin(req, res, next) { if (req.session && req.session.isAdmin) return next(); res.redirect("/admin/login"); }
function apiError(res, status, message, details = undefined) {
  const body = { ok: false, error: message };
  if (details) body.details = details;
  return res.status(status).json(body);
}

function bearerTokenFrom(req) {
  const authHeader = String(req.headers.authorization || "").trim();
  if (!authHeader.toLowerCase().startsWith("bearer ")) return "";
  return authHeader.slice(7).trim();
}

async function requireApiAuth(req, res, next) {
  try {
    // Browser sessions may use the web API; bearer sessions are the paid desktop API.
    if (!bearerTokenFrom(req) && req.webUser && req.get('origin') === baseOrigin.origin) {
      req.apiUser=req.webUser;
      return next();
    }
    const session = await authService.getSessionByAccessToken(bearerTokenFrom(req));
    if(req.path.startsWith('/api/split-sheets') && session.user.planKey === 'free') {
      return apiError(res,402,'The plugin API requires Creator or Studio. Use the website with your Free plan.');
    }
    req.apiUser = session.user;
    req.apiSession = session;
    return next();
  } catch (error) {
    if (error instanceof ApiAuthError) {
      return apiError(res, error.statusCode, error.message);
    }
    console.error(error);
    return apiError(res, 500, "Unexpected server error while authenticating request.");
  }
}

function requireContactExportAuth(req, res, next) {
  if (!contactExportToken) {
    return apiError(res, 404, "Contact export is not configured.");
  }
  const suppliedToken = bearerTokenFrom(req);
  if (!suppliedToken) {
    return apiError(res, 401, "Contact export token required.");
  }
  if (!constantTimeEqual(suppliedToken, contactExportToken)) {
    return apiError(res, 403, "Contact export token rejected.");
  }
  return next();
}

async function attachWebUser(req, res, next) {
  try {
    if (req.session?.userId) {
      const user = await authService.getUserById(req.session.userId);
      // Web sessions may continue before email verification; signing invites and API tokens still require it.
      if (user?.status === "active"
          && (req.session.passwordChangedAt || null) === (user.passwordChangedAt || null)) {
        req.webUser = user;
        res.locals.webUser = user;
      } else {
        delete req.session.userId;
        delete req.session.passwordChangedAt;
      }
    }
    return next();
  } catch (error) {
    console.error(error);
    return next(error);
  }
}

function safeRedirectPath(value, fallback = "/account") {
  const candidate = String(value || "").trim();
  if (!candidate || !candidate.startsWith("/") || candidate.startsWith("//") || /[\\\x00-\x20]/.test(candidate)) return fallback;
  return candidate;
}

function defaultPostAuthPath(value, fallback = "/split-sheet") {
  return safeRedirectPath(value, fallback);
}

function isSigningInvitePath(pathname) {
  return Boolean(/^\/split-sheet\/sign\/[^/?]+\/[^/?]+$/.exec(String(pathname || "")));
}

async function establishWebSession(req, user) {
  // Preserve campaign attribution, post-auth destinations, and queued GA events across regeneration.
  // Events live on session.gaEvents (see queueGaEvent / consumeGaEvents) — not queuedGaEvents.
  const preservedAttribution = req.session?.attribution || null;
  const preservedSignupNext = req.session?.signupNext || null;
  const preservedGaEvents = Array.isArray(req.session?.gaEvents) ? req.session.gaEvents : [];
  await new Promise((resolve, reject) => req.session.regenerate((error) => error ? reject(error) : resolve()));
  req.session.userId = user.id;
  req.session.passwordChangedAt = user.passwordChangedAt || null;
  if (preservedAttribution) req.session.attribution = preservedAttribution;
  if (preservedSignupNext) req.session.signupNext = preservedSignupNext;
  if (preservedGaEvents.length) req.session.gaEvents = preservedGaEvents.slice(-10);
}

function oauthRedirectUri(providerKey) {
  return `${baseUrl}/auth/${providerKey}/callback`;
}

function oauthUiProviders() {
  return Object.entries(oauthProviderConfigs)
    .filter(([key]) => key === "google")
    .map(([key, config]) => ({
      key,
      label: config.label,
      enabled: Boolean(config.clientId && (config.clientSecret || appleJwtConfigReady(config)))
    }))
    .filter((provider) => provider.enabled);
}

function appleJwtConfigReady(config) {
  return Boolean(config?.teamId && config?.keyId && (config?.privateKey || config?.privateKeyPath));
}

function oauthProvider(key) {
  const provider = oauthProviderConfigs[key];
  if (!provider || !provider.clientId || (!provider.clientSecret && !appleJwtConfigReady(provider))) {
    throw new ApiAuthError(`${provider?.label || "This"} sign-in is not configured yet.`, 503);
  }
  return provider;
}

function applePrivateKey(config) {
  if (config.privateKey) return config.privateKey.replace(/\\n/g, "\n");
  return fs.readFileSync(path.resolve(config.privateKeyPath), "utf8");
}

async function oauthClientSecret(providerKey, provider) {
  if (provider.clientSecret) return provider.clientSecret;
  if (providerKey !== "apple" || !appleJwtConfigReady(provider)) {
    throw new ApiAuthError(`${provider.label} sign-in is not configured yet.`, 503);
  }
  const key = await importPKCS8(applePrivateKey(provider), "ES256");
  return new SignJWT({})
    .setProtectedHeader({ alg: "ES256", kid: provider.keyId })
    .setIssuer(provider.teamId)
    .setIssuedAt()
    .setExpirationTime("180d")
    .setAudience("https://appleid.apple.com")
    .setSubject(provider.clientId)
    .sign(key);
}

function oauthError(res, error, next = "/account") {
  const message = error instanceof ApiAuthError ? error.message : "Social sign-in failed. Try again or use email and password.";
  return res.status(error.statusCode || 400).render("auth-message", {
    title: "Sign-in unavailable",
    message,
    details: "Google sign-in requires provider credentials before it can be used in production.",
    actionHref: `/login?next=${encodeURIComponent(next)}`,
    actionLabel: "Back to sign in",
    debugLink: null,
    supportEmail
  });
}

async function exchangeOAuthCode(providerKey, code) {
  const provider = oauthProvider(providerKey);
  const tokenResponse = await fetch(provider.tokenUrl, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: provider.clientId,
      client_secret: await oauthClientSecret(providerKey, provider),
      code,
      grant_type: "authorization_code",
      redirect_uri: oauthRedirectUri(providerKey)
    })
  });
  const tokenBody = await tokenResponse.json().catch(() => ({}));
  if (!tokenResponse.ok || !tokenBody.id_token) {
    throw new ApiAuthError(`${provider.label} did not complete sign-in.`, 401);
  }

  oauthJwks[providerKey] = oauthJwks[providerKey] || createRemoteJWKSet(new URL(provider.jwksUrl));
  const { payload } = await jwtVerify(tokenBody.id_token, oauthJwks[providerKey], {
    issuer: provider.issuer,
    audience: provider.clientId
  });
  const email = String(payload.email || "").trim().toLowerCase();
  if (!email) {
    throw new ApiAuthError(`${provider.label} did not return an email address.`, 400);
  }
  if (payload.email_verified === false || payload.email_verified === "false") {
    throw new ApiAuthError(`${provider.label} has not verified this email address.`, 403);
  }
  return {
    email,
    displayName: String(payload.name || "").trim() || email.split("@")[0],
    emailVerifiedAt: nowIso()
  };
}

function requireWebAuth(req, res, next) {
  if (req.webUser) {
    req.apiUser = req.webUser;
    return next();
  }
  return res.redirect(`/login?next=${encodeURIComponent(req.originalUrl || "/account")}`);
}
function requirePaidDownload(req,res,next) {
  res.setHeader('Cache-Control','no-store');
  if(planForUser(req.webUser).key === 'free') return res.redirect('/account?tab=plans');
  return next();
}

function canAccessSplitSheet(doc, user) {
  if (!doc) return false;
  if (doc.ownerUserId && user?.id) return doc.ownerUserId === user.id;
  if (doc.ownerEmail && user?.email) return String(doc.ownerEmail).toLowerCase() === String(user.email).toLowerCase();
  if (doc.ownerUsername && user?.email) return String(doc.ownerUsername).toLowerCase() === String(user.email).toLowerCase();
  return false;
}

function canReadSharedSplitSheet(doc, user) {
  return Boolean(user?.id && (doc?.payload?.contributors || []).some((contributor) => contributor.accountUserId === user.id));
}

function requireSignerAccount(req, res, signer) {
  // Remote invite links are capability-based: possession of the unguessable, expiring
  // signer token is enough to review and sign. Account creation remains optional afterward.
  res.setHeader("Cache-Control", "no-store");
  void req;
  void res;
  void signer;
  return null;
}

function optionalSignerAccountId(req, signer) {
  if (!req.webUser?.id) return null;
  const signedInEmail = String(req.webUser.email || "").trim().toLowerCase();
  const invitedEmail = String(signer.email || "").trim().toLowerCase();
  if (signedInEmail && invitedEmail && signedInEmail === invitedEmail) {
    return req.webUser.id;
  }
  return null;
}

function revisionPrefillFromDoc(doc) {
  const payload = doc?.payload || {};
  return {
    songTitle: payload.songTitle || "",
    alternateTitle: payload.alternateTitle || "",
    rightsScope: normalizeRightsScope(payload.rightsScope),
    date: payload.date || "",
    sessionLocation: payload.sessionLocation || "",
    iswc: payload.iswc || "",
    isrc: payload.isrc || "",
    notes: payload.notes || "",
    supersedesPrevious: true,
    collectSignaturesByInvite: true,
    contributors: (payload.contributors || []).map((contributor) => ({
      legalName: contributor.legalName || "",
      stageName: contributor.stageName || "",
      role: contributor.role || "",
      address: contributor.address || "",
      phone: contributor.phone || "",
      email: contributor.email || "",
      pro: contributor.pro || "",
      ipi: contributor.ipi || "",
      publisherName: contributor.publisherName || "",
      publisherIpi: contributor.publisherIpi || "",
      writerShare: contributor.writerShare || "",
      publisherShare: contributor.publisherShare || "",
      masterShare: contributor.masterShare || "",
      typedSignatureName: "",
      signatureData: ""
    }))
  };
}

async function createSplitSheetSubmission(input, req) {
  const usage = await requireAvailableSplitSheetUsage(req.apiUser);

  let draft = null;
  if (input.draftId) {
    draft = await loadSubmission(String(input.draftId).trim());
    if (!draft || draft.type !== "split-sheet") {
      throw new SplitSheetValidationError("Draft split sheet not found.", { field: "draftId" });
    }
    if (!canAccessSplitSheet(draft, req.apiUser)) {
      throw new ApiAuthError("You do not have access to this draft.", 403);
    }
    if (draft.status !== "draft") {
      throw new ApiAuthError("Submitted split sheets are locked. Create a new revision instead.", 409);
    }
  }

  let revisionSource = null;
  if (input.revisionOfId) {
    revisionSource = await loadSubmission(String(input.revisionOfId).trim());
    if (!revisionSource || revisionSource.type !== "split-sheet") {
      throw new ApiAuthError("Original split sheet not found.", 404);
    }
    if (!canAccessSplitSheet(revisionSource, req.apiUser)) {
      throw new ApiAuthError("You do not have access to revise this split sheet.", 403);
    }
    const revisionStatus = String(revisionSource.status || "").toLowerCase();
    if (revisionStatus !== "completed" && revisionStatus !== "pending-signatures") {
      throw new ApiAuthError("Only pending or completed split sheets can be revised.", 409);
    }
  }

  let { payload, collectByInvite, recipientEmails } = await buildSplitSheetPayload(input, {
    nextVersion: nextSplitVersion,
    createSignerToken: () => nanoid(22),
    signerLinkExpiresAt: () => hoursFromNow(signerLinkTtlHours),
    nowIso
  });
  if (collectByInvite) {
    payload = ensureSessionQrOnPayload(payload);
  }
  payload.revisionToken = nanoid(22);
  stripClientLegacyBindingMarkers(payload);
  stampAgreementBinding(payload);
  const documentId = draft?.id || nanoid(10);
  if (revisionSource) {
    payload.revisionOfId = revisionSource.id;
    payload.revisionOfVersion = Number(revisionSource.payload.version || 1);
    payload.revisionRootId = revisionSource.payload?.revisionRootId || revisionSource.payload?.revisionOfId || revisionSource.id;
    payload.revisionExpiresAt = new Date(Date.now() + (REVISION_PENDING_TTL_DAYS * 24 * 60 * 60 * 1000)).toISOString();
    payload.supersedesPrevious = true;
    payload.auditTrail.push({
      type: "revision-created",
      at: nowIso(),
      revisionOfId: payload.revisionOfId,
      revisionOfVersion: payload.revisionOfVersion
    });
  }
  payload.usageChargedAt = await launchStore.reserve(req.apiUser,documentId,usage.window,usage.limit);
  if (!collectByInvite) flagCompletionOutbox({ type: "split-sheet", payload });
  let saved;
  try {
    if (revisionSource) {
      const expectedSourceUpdatedAt = revisionSource.updatedAt;
      saved = await submissionStore.runInTransaction(async (tx) => {
        const latestPrevious = await tx.getSubmission(revisionSource.id);
        if (!latestPrevious) {
          const error = new Error("Original split sheet not found.");
          error.statusCode = 404;
          throw error;
        }
        if (String(latestPrevious.updatedAt || "") !== String(expectedSourceUpdatedAt || "")) {
          const error = new Error("This split sheet changed while the revision was being created (another revision or a new signature). Reload and try again.");
          error.statusCode = 409;
          error.code = "REVISION_SOURCE_CHANGED";
          throw error;
        }
        const activeId = String(latestPrevious.payload?.activeRevisionId || "").trim();
        if (activeId && activeId !== documentId) {
          const activeRevision = await tx.getSubmission(activeId);
          if (activeRevision && !revisionIsAbandonedOrExpired(activeRevision)
            && !["archived", "completed", "deleted"].includes(String(activeRevision.status || "").toLowerCase())) {
            const error = new Error("Another revision of this agreement is already in progress. Finish or abandon that revision first.");
            error.statusCode = 409;
            error.code = "REVISION_IN_PROGRESS";
            throw error;
          }
          // Expired/stale revisions stop blocking create, but must be retired so they cannot still be signed.
          if (activeRevision && revisionIsAbandonedOrExpired(activeRevision)) {
            retireStaleRevisionDocument(activeRevision, { reason: "replaced" });
            await tx.saveSubmission(activeRevision);
          }
          latestPrevious.payload = latestPrevious.payload || {};
          if (latestPrevious.payload.activeRevisionId === activeId) {
            latestPrevious.payload.activeRevisionId = null;
          }
        }
        const replacementStatus = collectByInvite ? "pending-signatures" : "completed";
        const replacement = draft
          ? await tx.saveSubmission({
            ...draft,
            status: replacementStatus,
            updatedAt: nowIso(),
            ip: requestIp(req),
            userAgent: req.headers["user-agent"],
            payload
          })
          : await tx.createSubmission({
            id: documentId,
            type: "split-sheet",
            status: replacementStatus,
            createdAt: nowIso(),
            updatedAt: nowIso(),
            ip: requestIp(req),
            userAgent: req.headers["user-agent"],
            ownerUserId: req.apiUser.id,
            ownerEmail: req.apiUser.email,
            payload
          });

        if (String(process.env.NODE_ENV || "") === "test"
          && String(process.env.TEST_INJECT_REVISION_FAILURE || "") === "before-supersede") {
          const injected = new Error("Injected revision storage failure");
          injected.statusCode = 500;
          injected.code = "INJECTED_REVISION_FAILURE";
          throw injected;
        }

        const previousWasCompleted = String(latestPrevious.status || "").toLowerCase() === "completed";
        latestPrevious.payload = latestPrevious.payload || {};
        for (const contributor of latestPrevious.payload.contributors || []) {
          contributor.signerToken = nanoid(22);
          contributor.signerTokenExpiresAt = nowIso();
        }
        if (latestPrevious.payload.sessionSignToken) {
          latestPrevious.payload.sessionSignToken = nanoid(28);
          latestPrevious.payload.sessionSignTokenExpiresAt = nowIso();
        }
        // Keep emailed PDF access on the still-authoritative completed agreement.
        if (!previousWasCompleted) {
          revokePdfAccessLinks(latestPrevious);
        }
        latestPrevious.payload.activeRevisionId = replacement.id;
        latestPrevious.payload.revisionAuthorityNote = previousWasCompleted
          ? "A revision is in progress. This completed agreement remains the authoritative signed record until that revision is fully signed. Existing download links still work."
          : "This pending agreement was archived by a revision. Signers should use the new revision invite or QR links only.";
        appendAuditEvent(latestPrevious, {
          type: "superseded-by-revision",
          revisionId: replacement.id,
          previousStatus: latestPrevious.status
        });
        if (!previousWasCompleted) {
          latestPrevious.status = "archived";
          latestPrevious.payload.supersededAt = nowIso();
        }
        latestPrevious.updatedAt = nowIso();
        const savedPrevious = await tx.saveSubmissionIfUnchanged(latestPrevious, expectedSourceUpdatedAt);
        if (!savedPrevious) {
          const error = new Error("This split sheet changed while the revision was being created. Reload and try again.");
          error.statusCode = 409;
          error.code = "REVISION_SOURCE_CHANGED";
          throw error;
        }

        // If we revised a pending revision of a completed root, point the root at this replacement.
        const rootId = String(latestPrevious.payload?.revisionOfId || latestPrevious.payload?.revisionRootId || "").trim();
        if (rootId && rootId !== latestPrevious.id) {
          const root = await tx.getSubmission(rootId);
          if (root && String(root.status || "").toLowerCase() === "completed") {
            root.payload = root.payload || {};
            if (!root.payload.activeRevisionId || root.payload.activeRevisionId === latestPrevious.id
              || revisionIsAbandonedOrExpired(await tx.getSubmission(root.payload.activeRevisionId || ""))) {
              root.payload.activeRevisionId = replacement.id;
              root.payload.revisionAuthorityNote =
                "A revision is in progress. This completed agreement remains the authoritative signed record until that revision is fully signed. Existing download links still work.";
              root.updatedAt = nowIso();
              await tx.saveSubmission(root);
            }
          }
        }

        if (replacementStatus === "completed") {
          replacement.payload = replacement.payload || {};
          stampAgreementBinding(replacement.payload);
          replacement.payload.completedAt = replacement.payload.completedAt || nowIso();
          replacement.payload.agreementTermsChecksum = agreementTermsChecksum(replacement.payload);
          ensurePdfAccessToken(replacement);
          flagCompletionOutbox(replacement);
          await tx.saveSubmission(replacement);
        }
        return replacement;
      });
      if (String(saved.status || "").toLowerCase() === "completed") {
        await archiveSupersededSourceIfRevisionComplete(saved);
      }
    } else {
      saved = draft
        ? await saveSubmissionRow({
          ...draft,
          status: collectByInvite ? "pending-signatures" : "completed",
          updatedAt: nowIso(),
          ip: requestIp(req),
          userAgent: req.headers["user-agent"],
          payload
        })
        : await submissionStore.createSubmission({
          id: documentId,
          type: "split-sheet",
          status: collectByInvite ? "pending-signatures" : "completed",
          createdAt: nowIso(),
          updatedAt: nowIso(),
          ip: requestIp(req),
          userAgent: req.headers["user-agent"],
          ownerUserId: req.apiUser.id,
          ownerEmail: req.apiUser.email,
          payload
        });
    }
  } catch (error) {
    await launchStore.release(documentId);
    if (error?.statusCode) {
      throw new ApiAuthError(error.message, error.statusCode);
    }
    throw error;
  }
  await Promise.all(payload.contributors.map((contributor) => contactService.recordContact({
    email: contributor.email,
    displayName: contributor.legalName,
    source: "contributor_invite",
    marketingOptIn: false,
    ip: requestIp(req),
    userAgent: req.headers["user-agent"] || ""
  })));
  const recipients = uniq([
    ...payload.contributors.map((contributor) => contributor.email),
    ...recipientEmails
  ]);

  let emailResult = { ok: false, skipped: true, reason: "not_attempted" };

  if (collectByInvite) {
    const inviteResults = [];
    const pendingInvitees = saved.payload.contributors.filter((contributor) =>
      !contributor.signedAt && contributor.signerToken && contributor.email
    );
    for (const contributor of pendingInvitees) {
      inviteResults.push(await sendSplitInvite(saved, contributor));
    }
    // Avoid duplicate mail: pending invitees already receive the action-required invite.
    // The creation notice goes to the owner, optional recipients, and already-signed parties.
    const pendingEmails = new Set(pendingInvitees.map((contributor) => String(contributor.email || "").trim().toLowerCase()).filter(Boolean));
    const creationRecipients = uniq([
      req.apiUser?.email,
      ...recipientEmails,
      ...saved.payload.contributors
        .filter((contributor) => contributor.signedAt && contributor.email)
        .map((contributor) => contributor.email)
    ].filter(Boolean)).filter((email) => !pendingEmails.has(String(email).trim().toLowerCase()));
    let proposalEmailResult = { ok: true, skipped: true, reason: "no_creation_recipients" };
    if (creationRecipients.length) {
      proposalEmailResult = await sendEmail({
        subject: `Split Sheet Created - ${payload.songTitle}${splitSheetVersionSuffix(payload)}`,
        to: creationRecipients,
        html: `<h2>Split Sheet Created</h2><p>ID: ${escapeHtml(saved.id)}</p><p>Song: ${escapeHtml(payload.songTitle)}</p><p>Rights covered: ${escapeHtml(rightsScopeLabel(payload.rightsScope))}</p><p>Version: ${payload.version}</p>${payload.revisionOfId ? `<p><b>Revision:</b> This is a revised request for submission ${escapeHtml(payload.revisionOfId)}. The previous completed PDF remains preserved until this version is fully signed.</p>` : ""}<p>Status: Pending signatures</p><p>Remote invitees received a secure review-and-sign link. In-studio signatures already collected stay on this document.</p><p><a href="${pdfDownloadUrl(saved)}">Download Current PDF Summary</a></p><p>Studio QR sign link: <a href="${escapeHtml(sessionSignUrl(saved, baseUrl))}">${escapeHtml(sessionSignUrl(saved, baseUrl))}</a></p><p><b>Notified:</b> ${creationRecipients.map(escapeHtml).join(", ")}</p>`
      });
    }
    saved.payload.proposalEmailDelivery = proposalEmailResult;
    appendAuditEvent(saved, { type: "proposal-email-sent", deliveryStatus: proposalEmailResult.ok ? "sent" : "failed" });
    await saveSubmissionRow(saved);
    await saveCollaboratorsFromSentSheet(saved).catch((error) => console.error("Failed to upsert sent collaborators:", error.message || error));
    emailResult = {
      ok: inviteResults.every((result) => result.ok) && proposalEmailResult.ok,
      skipped: false,
      reason: inviteResults.every((result) => result.ok) && proposalEmailResult.ok ? "sent" : "partial_failure",
      inviteResults: inviteResults.map((result) => ({ ok: result.ok, reason: result.reason })),
      proposalEmail: proposalEmailResult
    };
  } else {
    assertAllSignaturesMatchAgreement(saved.payload);
    stripClientLegacyBindingMarkers(saved.payload);
    stampAgreementBinding(saved.payload);
    saved.payload.agreementTermsChecksum = agreementTermsChecksum(saved.payload);
    ensurePdfAccessToken(saved);
    flagCompletionOutbox(saved);
    saved.updatedAt = nowIso();
    await saveSubmissionRow(saved);
    // Archive superseded sources at completion time, before PDF/email side effects.
    // Generate the final PDF once inside sendCompletedSplitSheetPacket so the printed
    // record checksum matches the stored auditChecksum.
    await saveApprovedCollaboratorsFromCompletedSplit(saved);
    await commitCompletionAndSchedulePacket(saved, {
      title: "Split Sheet Completed",
      subjectPrefix: "Split Sheet Complete"
    });
    emailResult = completionFinalizingResult();
  }

  return { saved, payload, collectByInvite, emailResult };
}

async function createDraftSplitSheet(input, req) {
  const payload = await buildSplitSheetDraftPayload(input, {
    nextVersion: nextSplitVersion
  });
  return submissionStore.createSubmission({
    id: nanoid(10),
    type: "split-sheet",
    status: "draft",
    createdAt: nowIso(),
    updatedAt: nowIso(),
    ip: requestIp(req),
    userAgent: req.headers["user-agent"],
    ownerUserId: req.apiUser.id,
    ownerEmail: req.apiUser.email,
    payload
  });
}

async function updateDraftSplitSheet(doc, input, req) {
  const payload = await buildSplitSheetDraftPayload(input, {
    nextVersion: nextSplitVersion,
    existingPayload: doc.payload || {}
  });
  return saveSubmissionRow({
    ...doc,
    status: "draft",
    updatedAt: nowIso(),
    ip: requestIp(req),
    userAgent: req.headers["user-agent"],
    payload
  });
}

const publicPageLimiter = createRateLimiter({
  prefix: "public-page",
  windowMs: 15 * 60 * 1000,
  limit: 300
});

const loginLimiter = createRateLimiter({
  prefix: "auth-login",
  windowMs: 15 * 60 * 1000,
  limit: 10
});

// Studio Wi-Fi NATs many devices behind one public IP (Cloudflare Tunnel + Caddy).
// Combine a moderate per-IP budget with a tighter per-email budget so one studio
// can onboard a room without letting a single mailbox or spoofed IP flood signups.
const registerIpLimiter = createRateLimiter({
  prefix: "auth-register-ip",
  windowMs: 60 * 60 * 1000,
  limit: 30,
  keyGenerator: (req) => `ip:${clientIpKey(req)}`
});
const registerEmailLimiter = createRateLimiter({
  prefix: "auth-register-email",
  windowMs: 60 * 60 * 1000,
  limit: 5,
  keyGenerator: (req) => `email:${String(req.body?.email || req.body?.Email || "").trim().toLowerCase() || "missing"}`
});
const registerLimiter = [registerIpLimiter, registerEmailLimiter];

const contactCaptureLimiter = createRateLimiter({
  prefix: "contact-capture",
  windowMs: 60 * 60 * 1000,
  limit: 10
});

const forgotPasswordLimiter = createRateLimiter({
  prefix: "auth-forgot-password",
  windowMs: 60 * 60 * 1000,
  limit: 5
});

const authTokenLimiter = createRateLimiter({
  prefix: "auth-token",
  windowMs: 15 * 60 * 1000,
  limit: 12
});

const resendVerificationLimiter = createRateLimiter({
  prefix: "auth-resend-verification",
  windowMs: 60 * 60 * 1000,
  limit: 6
});

const authenticatedApiLimiter = createRateLimiter({
  prefix: "api-authenticated",
  windowMs: 15 * 60 * 1000,
  limit: 600,
  keyGenerator: (req) => `user:${req.apiUser?.id || req.apiUser?.email || clientIpKey(req)}`
});

const splitValidateLimiter = createRateLimiter({
  prefix: "split-validate",
  windowMs: 15 * 60 * 1000,
  limit: 60,
  keyGenerator: (req) => `user:${req.apiUser?.id || req.apiUser?.email || clientIpKey(req)}`
});

const splitDraftLimiter = createRateLimiter({
  prefix: "split-draft-write",
  windowMs: 15 * 60 * 1000,
  limit: 120,
  keyGenerator: (req) => `user:${req.apiUser?.id || req.apiUser?.email || clientIpKey(req)}`
});

const splitFinalizeLimiter = createRateLimiter({
  prefix: "split-finalize",
  windowMs: 60 * 60 * 1000,
  limit: 20,
  keyGenerator: (req) => `user:${req.apiUser?.id || req.apiUser?.email || clientIpKey(req)}`
});

const pluginDownloadLimiter = createRateLimiter({
  prefix: "plugin-download",
  windowMs: 60 * 60 * 1000,
  limit: 20,
  keyGenerator: (req) => {
    const purchaseId = String(req.params.purchaseId || "").trim();
    const token = String(req.query.token || "").trim();
    return `download:${purchaseId}:${token || clientIpKey(req)}`;
  }
});

const adminLimiter = createRateLimiter({
  prefix: "admin-surface",
  windowMs: 15 * 60 * 1000,
  limit: 60
});

const splitSheetPublicLimiter = createRateLimiter({
  prefix: "split-sheet-public",
  windowMs: 15 * 60 * 1000,
  limit: 60
});

const checkInViewLimiter = createRateLimiter({
  prefix: "checkin-view",
  windowMs: 15 * 60 * 1000,
  limit: 60,
  keyGenerator: (req) => `checkin:${String(req.params.id || "")}:${String(req.params.token || "")}:${clientIpKey(req)}`
});
const checkInSubmitLimiter = createRateLimiter({
  prefix: "checkin-submit",
  windowMs: 60 * 60 * 1000,
  limit: 20,
  keyGenerator: (req) => `checkin:${String(req.params.id || "")}:${String(req.params.token || "")}:${clientIpKey(req)}`
});

// Fresh-link recovery sends email; keep a tight per-email budget plus a
// moderate per-IP budget so one mailbox cannot be flooded.
const pdfRefreshIpLimiter = createRateLimiter({
  prefix: "pdf-refresh-ip",
  windowMs: 60 * 60 * 1000,
  limit: 15,
  keyGenerator: (req) => `ip:${clientIpKey(req)}`
});
const pdfRefreshEmailLimiter = createRateLimiter({
  prefix: "pdf-refresh-email",
  windowMs: 60 * 60 * 1000,
  limit: 5,
  keyGenerator: (req) => `email:${String(req.body?.email || "").trim().toLowerCase() || "missing"}`
});
const pdfRefreshLimiter = [pdfRefreshIpLimiter, pdfRefreshEmailLimiter];

const splitSheetSubmitLimiter = createRateLimiter({
  prefix: "split-sheet-submit",
  windowMs: 60 * 60 * 1000,
  limit: 20
});

const signerViewLimiter = createRateLimiter({
  prefix: "signer-view",
  windowMs: 15 * 60 * 1000,
  limit: 60,
  keyGenerator: (req) => `signer:${String(req.params.id || "")}:${String(req.params.token || "")}:${clientIpKey(req)}`
});

const signerSubmitLimiter = createRateLimiter({
  prefix: "signer-submit",
  windowMs: 60 * 60 * 1000,
  limit: 20,
  keyGenerator: (req) => `signer-submit:${String(req.params.id || "")}:${String(req.params.token || "")}:${clientIpKey(req)}`
});

app.use(["/split-sheet", "/account", "/login", "/logout", "/admin", "/signup", "/forgot-password", "/reset-password", "/verify-email", "/auth"], ensureAppHost);
app.use(attachWebUser);
app.use((req, res, next) => {
  res.locals.pdfDownloadPath = pdfDownloadPath;
  res.locals.pdfViewPath = pdfViewPath;
  res.locals.humanizeSplitStatus = humanizeSplitStatus;
  res.locals.signupNext = defaultPostAuthPath(req.body?.next || req.query.next || req.session.signupNext, "/split-sheet");
  if(req.path === '/signup' && req.query.next) req.session.signupNext=res.locals.signupNext;
  next();
});

app.get("/robots.txt", (req, res) => {
  res.type("text/plain");
  if (!isMarketingHost(req)) return res.send("User-agent: *\nDisallow: /\n");
  // Prefix match: bare "/split-sheet" also blocked "/split-sheet-*" marketing pages.
  // Anchor exact app root and its subpaths only; leave "/split-sheet-*" landings crawlable.
  return res.send(`User-agent: *\nAllow: /\nAllow: /llms.txt\nDisallow: /admin\nDisallow: /account\nDisallow: /split-sheet/\nDisallow: /split-sheet$\nSitemap: ${marketingSiteUrl("/sitemap.xml")}\n`);
});
app.get("/sitemap.xml", publicPageLimiter, (req, res) => {
  if (!isMarketingHost(req)) return res.status(404).type("text/plain").send("Not found");
  const month1SeoPaths = [
    "/free-split-sheet-template",
    "/vst-split-sheet-plugin",
    "/split-sheet-app-comparison",
    "/remote-split-sheet-signing"
  ];
  const staticUrls = ["/", "/pricing", "/plugin", ...month1SeoPaths, "/blog", "/support", "/about", "/contact", "/featured"].map((pathname) => ({
    pathname,
    lastmod: ["/about", "/contact", "/featured"].includes(pathname)
      ? "2026-12-04"
      : month1SeoPaths.includes(pathname)
        ? "2026-12-20"
        : "2026-09-13",
    changefreq: pathname === "/" ? "weekly" : "monthly",
    priority: pathname === "/"
      ? "1.0"
      : pathname === "/featured"
        ? "0.4"
        : month1SeoPaths.includes(pathname)
          ? "0.85"
          : "0.8"
  }));
  const blogUrls = listPosts().map((post) => ({
    pathname: `/blog/${post.slug}`,
    lastmod: post.publishedAt,
    changefreq: "monthly",
    priority: "0.7"
  }));
  const legalUrls = listLegalPages().map((page) => ({
    pathname: `/legal/${page.slug}`,
    lastmod: "2026-08-25",
    changefreq: "yearly",
    priority: "0.3"
  }));
  const urls = [...staticUrls, ...blogUrls, ...legalUrls];
  res.type("application/xml");
  return res.send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map((url) => `  <url><loc>${escapeXml(marketingSiteUrl(url.pathname))}</loc><lastmod>${escapeXml(url.lastmod)}</lastmod><changefreq>${escapeXml(url.changefreq)}</changefreq><priority>${escapeXml(url.priority)}</priority></url>`).join("\n")}\n</urlset>\n`);
});
app.get("/llms.txt", publicPageLimiter, (req, res) => {
  if (!isMarketingHost(req)) return res.status(404).type("text/plain").send("Not found");
  const posts = listPosts();
  res.type("text/plain");
  return res.send([
    "# Split Sheet Studio",
    "",
    "> Split Sheet Studio helps artists, producers, songwriters, managers, and recording studios create music split sheets, validate composition and master ownership percentages, collect remote signatures, and deliver final PDF records.",
    "",
    "## Product Facts",
    "- Free web plan: 3 split sheets sent per month on the Split Sheet Studio website.",
    "- Creator launch plan: $7/month or $70/year for 50 split sheets sent per month.",
    "- Studio launch plan: $19/month or $190/year for unlimited split sheets sent per month.",
    "- Paid plans include the Windows VST3 plugin and standalone Windows app during launch.",
    "- The app is built for music split sheets, sync licensing readiness, recording studio paperwork, remote collaboration, and clean rights metadata.",
    "- No refunds are offered except where required by law.",
    "",
    "## Key Pages",
    `- Homepage: ${marketingSiteUrl("/")}`,
    `- Pricing: ${marketingSiteUrl("/pricing")}`,
    `- Blog: ${marketingSiteUrl("/blog")}`,
    `- Free split sheet template: ${marketingSiteUrl("/free-split-sheet-template")}`,
    `- VST and DAW split sheet plugin: ${marketingSiteUrl("/vst-split-sheet-plugin")}`,
    `- Split sheet app comparison: ${marketingSiteUrl("/split-sheet-app-comparison")}`,
    `- Remote split sheet signing: ${marketingSiteUrl("/remote-split-sheet-signing")}`,
    `- Windows plugin downloads: ${marketingSiteUrl("/plugin")}`,
    `- Support: ${marketingSiteUrl("/support")}`,
    `- About: ${marketingSiteUrl("/about")}`,
    `- Contact: ${marketingSiteUrl("/contact")}`,
    "",
    "## Blog Guides",
    ...posts.map((post) => `- ${post.title}: ${marketingSiteUrl(`/blog/${post.slug}`)} - ${post.excerpt}`),
    "",
    "## Audience",
    "The primary audience is independent artists, producers, songwriters, sync producers, studio owners, engineers, managers, publishers, labels, music supervisors, and collaborators who need clear ownership records before release or licensing conversations."
  ].join("\n"));
});
app.get("/.well-known/security.txt", (req, res) => {
  res.type("text/plain");
  return res.send(`Contact: mailto:${supportEmail}\nCanonical: ${marketingSiteUrl("/.well-known/security.txt")}\nPolicy: ${marketingSiteUrl("/legal/privacy")}\nPreferred-Languages: en\nExpires: 2027-08-25T00:00:00.000Z\n`);
});
app.get("/support", publicPageLimiter, (req, res) => res.render("support", {
  ...publicNavModel(),
  pluginVersionLabel,
  socialImageUrl: socialImageUrl()
}));
app.get("/about", publicPageLimiter, (req, res) => res.render("about", {
  ...publicNavModel(),
  socialImageUrl: socialImageUrl()
}));
app.get("/contact", publicPageLimiter, (req, res) => res.render("contact", {
  ...publicNavModel(),
  socialImageUrl: socialImageUrl()
}));
app.get("/featured", publicPageLimiter, (req, res) => res.render("featured", {
  ...publicNavModel(),
  socialImageUrl: socialImageUrl()
}));

app.get("/", publicPageLimiter, (req, res) => {
  if (isMarketingHost(req)) {
    return res.render("landing", {
      ...publicNavModel(),
      pluginUrl: `${baseUrl}#plugin`,
      pluginPriceLabel: storefrontPriceLabel(),
      stripeEnabled,
      newsletterStatus: String(req.query.newsletter || ""),
      latestPosts: latestBlogPosts(),
      socialImageUrl: socialImageUrl()
    });
  }
  if (req.webUser) {
    return res.redirect("/account");
  }
  return res.render("index", {
    ...publicNavModel(),
    forgotPasswordUrl: `${baseUrl}/forgot-password`,
    latestPosts: latestBlogPosts()
  });
});
app.post("/newsletter/subscribe", contactCaptureLimiter, async (req, res) => {
  const marketingOptIn = isAffirmative(req.body.marketingOptIn);
  if (!marketingOptIn) return res.redirect("/?newsletter=consent-required#newsletter");
  const contact = await contactService.recordContact({
    email: req.body.email,
    displayName: req.body.displayName,
    source: "website_newsletter",
    marketingOptIn: true,
    ip: requestIp(req),
    userAgent: req.headers["user-agent"] || ""
  });
  return res.redirect(`/?newsletter=${contact ? "subscribed" : "invalid-email"}#newsletter`);
});
app.get("/email-preferences/:token", publicPageLimiter, async (req, res) => {
  const contact = await contactService.getByUnsubscribeToken(req.params.token);
  if (!contact) return res.status(404).render("auth-message", {
    title: "Preference link unavailable",
    message: "This email preference link is invalid or no longer available.",
    details: "Contact support if you still need help.",
    actionHref: "/",
    actionLabel: "Return home",
    debugLink: null
  });
  return res.render("email-preferences", { contact, updated: false });
});
app.post("/email-preferences/:token/unsubscribe", contactCaptureLimiter, async (req, res) => {
  const contact = await contactService.unsubscribe(req.params.token, {
    ip: requestIp(req),
    userAgent: req.headers["user-agent"] || ""
  });
  if (!contact) return res.status(404).send("Invalid preference link");
  return res.render("email-preferences", { contact, updated: true });
});
app.get("/pricing", publicPageLimiter, (req, res) => {
  return res.render("pricing", {
    ...publicNavModel(),
    priceLabel: storefrontPriceLabel(),
    pluginName: stripePluginProductName,
    pluginVersionLabel,
    planOptions: Object.values(PLAN_DEFINITIONS),
    checkoutEnabled: stripeEnabled,
    launchMode: stripeEnabled ? "checkout" : "prelaunch",
    socialImageUrl: socialImageUrl()
  });
});
app.get("/beta", publicPageLimiter, (req, res) => {
  return res.redirect(301, "/plugin");
});

app.get("/plugin", publicPageLimiter, (req, res) => {
  const canDownloadPlugin = Boolean(req.webUser && planForUser(req.webUser).key !== "free");
  return res.render("beta", {
    ...publicNavModel(),
    pluginVersionLabel,
    installerUrl: `${baseUrl}/downloads/plugin/latest`,
    canDownloadPlugin,
    downloadCtaHref: canDownloadPlugin
      ? `${baseUrl}/downloads/plugin/latest`
      : (req.webUser ? `${baseUrl}/account?tab=plans` : `${baseUrl}/signup?next=${encodeURIComponent("/account?tab=plans")}`),
    downloadCtaLabel: canDownloadPlugin
      ? "Download Windows installer →"
      : (req.webUser ? "Upgrade to download →" : "Create account to get the plugin →"),
    appHealthUrl: `${baseUrl}/health`,
    apiReadyUrl: `${baseUrl}/api/ready`,
    socialImageUrl: socialImageUrl()
  });
});
app.get("/free-split-sheet-template", publicPageLimiter, (req, res) => {
  return res.render("free-split-sheet-template", {
    ...publicNavModel(),
    socialImageUrl: socialImageUrl()
  });
});
app.get("/free-split-sheet-template.pdf", publicPageLimiter, async (req, res, next) => {
  try {
    const pdfBuffer = await getFreeSplitSheetTemplatePdfBuffer();
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", 'attachment; filename="split-sheet-studio-free-template.pdf"');
    res.setHeader("Content-Length", String(pdfBuffer.length));
    res.setHeader("Cache-Control", productionRuntime ? "public, max-age=86400, must-revalidate" : "no-store");
    return res.send(pdfBuffer);
  } catch (error) {
    return next(error);
  }
});
app.get("/vst-split-sheet-plugin", publicPageLimiter, (req, res) => {
  return res.render("vst-split-sheet-plugin", {
    ...publicNavModel(),
    socialImageUrl: socialImageUrl()
  });
});
app.get("/split-sheet-app-comparison", publicPageLimiter, (req, res) => {
  return res.render("split-sheet-app-comparison", {
    ...publicNavModel(),
    socialImageUrl: socialImageUrl()
  });
});
app.get("/remote-split-sheet-signing", publicPageLimiter, (req, res) => {
  return res.render("remote-split-sheet-signing", {
    ...publicNavModel(),
    socialImageUrl: socialImageUrl()
  });
});
app.post("/buy/plugin", publicPageLimiter, async (req, res) => {
  if (!standalonePluginCheckoutEnabled) {
    return res.status(404).render("auth-message", {
      title: "Plugin included with plans",
      message: "The Windows plugin is included with Creator and Studio during launch.",
      details: "Choose a package from the pricing page to use the hosted app, Windows VST3 plugin, and standalone app together.",
      actionHref: "/pricing",
      actionLabel: "View packages",
      debugLink: null,
      supportEmail
    });
  }

  if (!stripeEnabled) {
    return res.status(503).render("pricing", {
      ...publicNavModel(),
      priceLabel: storefrontPriceLabel(),
      pluginName: stripePluginProductName,
      pluginVersionLabel,
      planOptions: paidPlanOptions(),
      checkoutEnabled: false,
      launchMode: "prelaunch",
      error: "Stripe checkout is not configured on this environment yet.",
      socialImageUrl: socialImageUrl()
    });
  }

  try {
    const session = await stripeClient.checkout.sessions.create({
      mode: "payment",
      wallet_options: {
        link: { display: "never" }
      },
      customer_creation: "always",
      billing_address_collection: "auto",
      success_url: `${baseUrl}/checkout/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${baseUrl}/checkout/cancel`,
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: "usd",
            unit_amount: stripePluginPriceUsdCents,
            product_data: {
              name: stripePluginProductName,
              description: `${stripePluginProductDescription} Version ${pluginVersionLabel}.`
            }
          }
        }
      ],
      metadata: {
        productSku: stripePluginProductSku,
        pluginVersionLabel
      }
    });

    return res.redirect(303, session.url);
  } catch (error) {
    console.error(error);
    return res.status(500).render("pricing", {
      ...publicNavModel(),
      priceLabel: storefrontPriceLabel(),
      pluginName: stripePluginProductName,
      pluginVersionLabel,
      planOptions: paidPlanOptions(),
      checkoutEnabled: stripeEnabled,
      launchMode: stripeEnabled ? "checkout" : "prelaunch",
      error: "Stripe checkout failed to initialize.",
      socialImageUrl: socialImageUrl()
    });
  }
});

app.post("/account/billing/checkout", requireWebAuth, async (req, res) => {
  if (!stripeEnabled) {
    return res.status(503).render("auth-message", {
      title: "Billing unavailable",
      message: "Stripe is not configured on this environment.",
      details: "Connect Stripe keys before live subscription upgrades.",
      actionHref: "/account",
      actionLabel: "Back to account",
      debugLink: null
    });
  }

  const planKey = normalizePlanKey(req.body.planKey);
  const billingInterval = normalizeBillingInterval(req.body.billingInterval);
  const plan = PLAN_DEFINITIONS[planKey];
  if (!plan || Number(plan.monthlyPriceUsdCents || 0) <= 0) {
    return res.redirect("/account");
  }

  try {
    return res.redirect(303, await billingService.checkout(req.webUser,plan,billingInterval));
  } catch (error) {
    console.error(error);
    return res.status(500).render("auth-message", {
      title: "Checkout failed",
      message: "Stripe could not start the subscription checkout.",
      details: "Check Stripe API keys and price configuration, then try again.",
      actionHref: "/account",
      actionLabel: "Back to account",
      debugLink: null
    });
  }
});

app.post("/account/billing/portal", requireWebAuth, async (req, res) => {
  if (!stripeEnabled || !req.webUser.stripeCustomerId) {
    return res.redirect("/account");
  }

  try {
    const portalSession = await stripeClient.billingPortal.sessions.create({
      customer: req.webUser.stripeCustomerId,
      return_url: `${baseUrl}/account`
    });
    return res.redirect(303, portalSession.url);
  } catch (error) {
    console.error(error);
    return res.status(500).render("auth-message", {
      title: "Billing portal unavailable",
      message: "Stripe could not open the customer billing portal.",
      details: "Confirm the Stripe Customer Portal is configured in your Stripe dashboard.",
      actionHref: "/account",
      actionLabel: "Back to account",
      debugLink: null
    });
  }
});

app.get("/checkout/cancel", publicPageLimiter, (req, res) => {
  return res.render("checkout-cancel", {
    pricingUrl: "/pricing",
    appUrl: baseUrl
  });
});
app.get("/checkout/success", publicPageLimiter, async (req, res) => {
  if (!stripeEnabled) {
    return res.status(503).render("auth-message", {
      title: "Checkout unavailable",
      message: "Stripe is not configured on this environment.",
      details: "Configure STRIPE_SECRET_KEY before using hosted checkout.",
      actionHref: "/pricing",
      actionLabel: "Back to pricing",
      debugLink: null
    });
  }

  const sessionId = String(req.query.session_id || "").trim();
  if (!sessionId) {
    return res.status(400).render("auth-message", {
      title: "Missing checkout session",
      message: "Stripe did not return a checkout session ID.",
      details: "Retry the purchase flow from the pricing page.",
      actionHref: "/pricing",
      actionLabel: "Back to pricing",
      debugLink: null
    });
  }

  try {
    const session = await stripeClient.checkout.sessions.retrieve(sessionId);
    if (!isPaidStripeCheckoutSession(session)) {
      return res.status(402).render("auth-message", {
        title: "Payment not completed",
        message: "Stripe has not marked this payment as complete yet.",
        details: "If you just finished checkout, wait a moment and refresh from your Stripe receipt. Otherwise, restart the purchase from pricing.",
        actionHref: "/pricing",
        actionLabel: "Back to pricing",
        debugLink: null
      });
    }
    const purchase = await fulfillPluginCheckoutSession(session);
    res.setHeader("Cache-Control", "no-store");
    await emitConfirmedPurchase(req, session);
    return res.render("checkout-success", {
      purchase,
      pluginName: stripePluginProductName,
      pluginVersionLabel,
      priceLabel: formatMoney(purchase.amountTotal, purchase.currency),
      downloadHref: pluginDownloadHref(purchase),
      pricingUrl: "/pricing",
      appUrl: baseUrl
    });
  } catch (error) {
    console.error(error);
    return res.status(500).render("auth-message", {
      title: "Checkout verification failed",
      message: "The payment completed page could not verify your Stripe session.",
      details: "Retry from your Stripe receipt or contact support.",
      actionHref: "/pricing",
      actionLabel: "Back to pricing",
      debugLink: null
    });
  }
});
app.post("/api/stripe/webhook", async (req, res) => {
  if (!stripeEnabled) {
    return res.status(503).json({ ok: false, error: "stripe_not_configured" });
  }

  try {
    const rawBody = parseWebhookBody(req);
    const signature = req.headers["stripe-signature"];
    let event;

    if (!stripeWebhookSecret || !signature) {
      return res.status(400).json({ ok: false, error: "stripe_webhook_signature_required" });
    }
    event = stripeClient.webhooks.constructEvent(rawBody, signature, stripeWebhookSecret);

    if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
      const session = event.data.object;
      if (session.metadata?.checkoutType === "subscription_plan") {
        await billingService.event(event);
      } else {
        await fulfillPluginCheckoutSession(session);
      }
    }

    if (['customer.subscription.created','customer.subscription.updated','customer.subscription.deleted','invoice.paid','invoice.payment_failed'].includes(event.type)) {
      await billingService.event(event);
      if(event.type === 'invoice.payment_failed') console.warn(JSON.stringify({event:'billing_payment_failed',stripeEventId:event.id}));
    }

    return res.json({ received: true });
  } catch (error) {
    const signatureFailure = error.type === 'StripeSignatureVerificationError';
    console.error(JSON.stringify({event:'stripe_webhook_failed',type:error.type || error.name}));
    return res.status(signatureFailure ? 400 : 500).json({ ok: false, error: "stripe_webhook_failed" });
  }
});
app.get("/downloads/plugin/latest", pluginDownloadLimiter, requireWebAuth, requirePaidDownload, async (req, res) => {
  await emailJourneyService.recordActivity(req.webUser.id, "windows_download");
  return sendPluginInstaller(res);
});
app.get("/downloads/plugin/mac/latest", pluginDownloadLimiter, requireWebAuth, requirePaidDownload, async (req, res) => {
  return sendMacPluginInstaller(res);
});
app.get("/downloads/plugin/:purchaseId", pluginDownloadLimiter, async (req, res) => {
  const purchaseId = String(req.params.purchaseId || "").trim();
  const token = String(req.query.token || "").trim();
  const purchase = await storefrontService.getPurchaseByIdAndToken(purchaseId, token);
  if (!purchase) {
    return res.status(404).render("auth-message", {
      title: "Download link not found",
      message: "That plugin download link is invalid or expired.",
      details: "Use the most recent purchase email or purchase again from the pricing page.",
      actionHref: "/pricing",
      actionLabel: "Back to pricing",
      debugLink: null
    });
  }
  await storefrontService.recordDownload(purchase.id);
  return sendPluginInstaller(res);
});
app.get("/blog", publicPageLimiter, (req, res) => {
  return res.render("blog-index", {
    posts: listPosts(),
    ...publicNavModel(),
    socialImageUrl: socialImageUrl()
  });
});
app.get("/blog/:slug", publicPageLimiter, (req, res) => {
  const post = getPostBySlug(String(req.params.slug || ""));
  if (!post) {
    return res.status(404).render("auth-message", {
      title: "Article not found",
      message: "That blog post does not exist.",
      details: null,
      actionHref: "/blog",
      actionLabel: "View all articles",
      debugLink: null
    });
  }
  return res.render("blog-post", {
    post,
    ...publicNavModel(),
    socialImageUrl: socialImageUrl()
  });
});
app.get("/legal", publicPageLimiter, (req, res) => res.redirect(302, "/legal/terms"));
app.get("/legal/:slug", publicPageLimiter, (req, res) => {
  const page = getLegalPage(req.params.slug);
  if (!page) {
    return res.status(404).render("auth-message", {
      title: "Legal page not found",
      message: "That legal page is unavailable.",
      details: "Use the footer links to open the current policies.",
      actionHref: "/legal/terms",
      actionLabel: "View terms",
      debugLink: null,
      supportEmail
    });
  }
  return res.render("legal-page", {
    ...publicNavModel(),
    page,
    legalPages: listLegalPages(),
    commonNotice,
    updatedLabel: legalUpdatedLabel,
    socialImageUrl: socialImageUrl()
  });
});
async function runtimeReadiness() {
  const checks = {
    database: false,
    sessionStore: sessionStoreMode !== "redis",
    artifactStorage: pdfStorageMode !== "s3",
    emailDelivery: Boolean((process.env.SMTP_USER && process.env.SMTP_PASS) || process.env.FROM_EMAIL)
  };
  try {
    checks.database = await databaseService.ping();
  } catch (error) {
    console.error("Database readiness check failed:", error.message || error);
  }
  if (sessionStoreMode === "redis") {
    try {
      await redisReady;
      checks.sessionStore = (await redisClient.ping()) === "PONG";
    } catch (error) {
      console.error("Redis readiness check failed:", error.message || error);
    }
  }
  if (pdfStorageMode === "s3") {
    try {
      if (!s3Client || !s3Bucket) throw new Error("S3 client or bucket is not configured");
      await s3Client.send(new HeadBucketCommand({ Bucket: s3Bucket }));
      checks.artifactStorage = true;
    } catch (error) {
      console.error("Artifact storage readiness check failed:", error.message || error);
    }
  }
  const requiredChecks = productionRuntime ? Object.values(checks) : [checks.database, checks.sessionStore];
  return { ok: requiredChecks.every(Boolean), checks };
}
app.get("/health", (req, res) => res.json({
  ok: true,
  at: nowIso(),
  release: appReleaseLabel,
  commit: appBuildCommit || null,
  releaseId: appReleaseId || null
}));
app.get("/ready", async (req, res) => {
  const readiness = await runtimeReadiness();
  return res.status(readiness.ok ? 200 : 503).json({
    ...readiness,
    at: nowIso(),
    version: pluginVersionLabel,
    release: appReleaseLabel,
    commit: appBuildCommit || null,
    dbProvider: databaseService.provider,
    requireEmailVerification,
    stripeEnabled,
    baseUrl
  });
});
app.get("/api/health", (req, res) => res.json({
  ok: true,
  at: nowIso(),
  api: "v1",
  release: appReleaseLabel,
  commit: appBuildCommit || null
}));
app.get("/api/plugin/update", publicPageLimiter, (req, res) => {
  const currentVersion = String(req.query.currentVersion || "").trim();
  const latestVersion = pluginLatestVersionLabel;
  const updateAvailable = currentVersion ? compareVersions(latestVersion, currentVersion) > 0 : false;
  const updateRequired = currentVersion && pluginMinimumSupportedVersion
    ? compareVersions(currentVersion, pluginMinimumSupportedVersion) < 0
    : false;
  return res.json({
    ok: true,
    product: "Split Sheet Studio",
    currentVersion,
    latestVersion,
    minimumSupportedVersion: pluginMinimumSupportedVersion || null,
    updateAvailable,
    updateRequired,
    downloadUrl: `${baseUrl}/account?tab=vst`,
    releaseNotesUrl: pluginReleaseNotesUrl,
    message: updateAvailable
      ? `Split Sheet Studio ${latestVersion} is available.`
      : "Split Sheet Studio is up to date."
  });
});
app.get("/api/ready", async (req, res) => {
  const readiness = await runtimeReadiness();
  return res.status(readiness.ok ? 200 : 503).json({
    ...readiness,
    at: nowIso(),
    api: "v1",
    version: pluginVersionLabel,
    dbProvider: databaseService.provider,
    allowPublicRegistration,
    requireEmailVerification,
    stripeEnabled,
    baseUrl
  });
});
app.post("/api/auth/register", registerLimiter, async (req, res) => {
  if (!allowPublicRegistration && await authService.userCount() > 0) {
    return apiError(res, 403, "Public registration is disabled.");
  }
  try {
    const attribution = attributionForSignup(req, "email_api");
    const result = await authService.registerUser({
      email: req.body.email,
      password: req.body.password,
      displayName: req.body.displayName,
      ip: requestIp(req),
      userAgent: req.headers["user-agent"],
      attribution
    });
    const verificationEmail = await sendVerificationEmail({
      user: result.user,
      token: result.verificationToken,
      expiresAt: result.verificationExpiresAt
    });
    await contactService.recordContact({
      email: result.user.email,
      displayName: result.user.displayName,
      source: contactSource("account_signup_api", attribution),
      marketingOptIn: isAffirmative(req.body.marketingOptIn),
      ip: requestIp(req),
      userAgent: req.headers["user-agent"] || ""
    });
    await enrollSignupJourney(result.user, req.body.next);
    clearLoginFailures(req);
    return res.status(201).json({
      ok: true,
      ...result,
      verificationEmail,
      verificationToken: authDebugTokens ? result.verificationToken : undefined
    });
  } catch (error) {
    if (error instanceof ApiAuthError) {
      return apiError(res, error.statusCode, error.message);
    }
    console.error(error);
    return apiError(res, 500, "Unexpected server error while creating account.");
  }
});
app.post("/api/auth/login", loginLimiter, async (req, res) => {
  const gate = canAttemptLogin(req);
  if (!gate.allowed) {
    return apiError(res, 429, `Too many attempts. Try again in ${gate.retryAfterSec}s.`);
  }
  try {
    const result = await authService.createSession({
      email: req.body.email,
      password: req.body.password,
      ip: requestIp(req),
      userAgent: req.headers["user-agent"]
    });
    clearLoginFailures(req);
    return res.json({ ok: true, ...result });
  } catch (error) {
    if (error instanceof ApiAuthError) {
      if (error.statusCode === 401) {
        recordLoginFailure(req);
      }
      return apiError(res, error.statusCode, error.message);
    }
    console.error(error);
    return apiError(res, 500, "Unexpected server error while creating API session.");
  }
});
app.post("/api/auth/resend-verification", resendVerificationLimiter, async (req, res) => {
  try {
    const verification = await authService.createVerificationRequest({
      email: req.body.email
    });
    let verificationEmail = { ok: true, skipped: true, reason: "not_requested" };
    if (verification.created) {
      verificationEmail = await sendVerificationEmail({
        user: verification.user,
        token: verification.token,
        expiresAt: verification.expiresAt
      });
    }
    return res.json({
      ok: true,
      message: "If an account needs verification, a link will be sent to that email address.",
      sent: authDebugTokens ? Boolean(verification.created) : undefined,
      verificationEmail: authDebugTokens ? verificationEmail : undefined,
      verificationToken: authDebugTokens ? verification.token : undefined
    });
  } catch (error) {
    if (error instanceof ApiAuthError) {
      return apiError(res, error.statusCode, error.message);
    }
    console.error(error);
    return apiError(res, 500, "Unexpected server error while resending verification.");
  }
});
app.post("/api/auth/verify-email", authTokenLimiter, async (req, res) => {
  try {
    const result = await authService.verifyEmailToken(req.body.token);
    await emailJourneyService.activate(result.user.id);
    return res.json({ ok: true, ...result });
  } catch (error) {
    if (error instanceof ApiAuthError) {
      return apiError(res, error.statusCode, error.message);
    }
    console.error(error);
    return apiError(res, 500, "Unexpected server error while verifying email.");
  }
});
app.post("/api/auth/request-password-reset", forgotPasswordLimiter, async (req, res) => {
  try {
    const resetRequest = await authService.createPasswordResetRequest({
      email: req.body.email
    });
    let resetEmail = { ok: true, skipped: true, reason: "not_requested" };
    if (resetRequest.created) {
      resetEmail = await sendPasswordResetEmail({
        user: resetRequest.user,
        token: resetRequest.token,
        expiresAt: resetRequest.expiresAt
      });
    }
    return res.json({
      ok: true,
      message: "If the account exists, a password reset link will be sent to that email address.",
      sent: authDebugTokens ? Boolean(resetRequest.created) : undefined,
      resetEmail: authDebugTokens ? resetEmail : undefined,
      resetToken: authDebugTokens ? resetRequest.token : undefined
    });
  } catch (error) {
    if (error instanceof ApiAuthError) {
      return apiError(res, error.statusCode, error.message);
    }
    console.error(error);
    return apiError(res, 500, "Unexpected server error while requesting password reset.");
  }
});
app.post("/api/auth/reset-password", authTokenLimiter, async (req, res) => {
  try {
    const result = await authService.resetPasswordWithToken({
      token: req.body.token,
      password: req.body.password
    });
    return res.json({ ok: true, ...result });
  } catch (error) {
    if (error instanceof ApiAuthError) {
      return apiError(res, error.statusCode, error.message);
    }
    console.error(error);
    return apiError(res, 500, "Unexpected server error while resetting password.");
  }
});
app.post("/api/auth/refresh", authTokenLimiter, async (req, res) => {
  try {
    const result = await authService.refreshSession({
      refreshToken: req.body.refreshToken,
      ip: requestIp(req),
      userAgent: req.headers["user-agent"]
    });
    return res.json({ ok: true, ...result });
  } catch (error) {
    if (error instanceof ApiAuthError) {
      return apiError(res, error.statusCode, error.message);
    }
    console.error(error);
    return apiError(res, 500, "Unexpected server error while refreshing API session.");
  }
});
app.post("/api/auth/logout", async (req, res) => {
  const revoked = await authService.revokeSessionByRefreshToken(req.body.refreshToken);
  return res.json({ ok: true, revoked });
});
app.get("/api/me", requireApiAuth, authenticatedApiLimiter, async (req, res) => {
  const usage = await usageSummaryForUser(req.apiUser);
  const branding = await brandingViewModel(req.apiUser);
  return res.json({
    ok: true,
    user: req.apiUser,
    usage,
    branding,
    features: {
      approvedCollaborators: approvedCollaboratorsEnabled(req.apiUser),
      studioBranding: studioBrandingEnabled(req.apiUser)
    }
  });
});
app.get("/api/account/usage", requireApiAuth, authenticatedApiLimiter, async (req, res) => {
  const usage = await usageSummaryForUser(req.apiUser);
  return res.json({ ok: true, usage });
});
app.get("/api/account/branding", requireApiAuth, authenticatedApiLimiter, async (req, res) => {
  const branding = await brandingViewModel(req.apiUser);
  return res.json({
    ok: true,
    studioBrandingEnabled: branding.enabled,
    hasLogo: branding.hasLogo,
    logoUrl: branding.logoUrl ? `${baseUrl}${branding.logoUrl}` : null,
    maxBytes: branding.maxBytes
  });
});
app.post("/api/account/branding/logo", requireApiAuth, authenticatedApiLimiter, async (req, res) => {
  try {
    if (!studioBrandingEnabled(req.apiUser)) {
      return apiError(res, 402, "Studio branding is available on the Studio plan.");
    }
    const dataUrl = String(req.body?.dataUrl || req.body?.logoDataUrl || "").trim();
    const match = dataUrl.match(/^data:(image\/(?:png|jpeg|jpg|svg\+xml));base64,(.+)$/i);
    if (!match) {
      return apiError(res, 400, "Provide a PNG, JPG, or SVG logo as a data URL.");
    }
    const buffer = Buffer.from(match[2], "base64");
    const user = await brandingService.saveStudioLogo(req.apiUser, {
      buffer,
      mimeType: match[1].toLowerCase(),
      originalName: String(req.body?.filename || "")
    });
    req.apiUser = user;
    const branding = await brandingViewModel(user);
    return res.json({ ok: true, branding });
  } catch (error) {
    return apiError(res, error.statusCode || 500, error.message || "Failed to save studio logo.");
  }
});
app.delete("/api/account/branding/logo", requireApiAuth, authenticatedApiLimiter, async (req, res) => {
  if (!studioBrandingEnabled(req.apiUser)) {
    return apiError(res, 402, "Studio branding is available on the Studio plan.");
  }
  const user = await brandingService.clearStudioLogo(req.apiUser);
  return res.json({ ok: true, branding: await brandingViewModel(user) });
});
app.get("/api/collaborators", requireApiAuth, authenticatedApiLimiter, async (req, res) => {
  const enabled = approvedCollaboratorsEnabled(req.apiUser);
  const profiles = enabled ? await collaboratorService.listProfiles(req.apiUser.id) : [];
  const query = String(req.query.q || "").trim().toLowerCase();
  const filtered = query
    ? profiles.filter((profile) => [profile.legalName, profile.stageName, profile.email, profile.role, profile.pro]
      .join(" ")
      .toLowerCase()
      .includes(query))
    : profiles;
  return res.json({ ok: true, enabled, profiles: filtered });
});
app.get("/api/collaborators/last-crew", requireApiAuth, authenticatedApiLimiter, async (req, res) => {
  const enabled = approvedCollaboratorsEnabled(req.apiUser);
  if (!enabled) {
    return res.json({ ok: true, enabled: false, songTitle: "", submissionId: null, contributors: [] });
  }
  const doc = await lastOwnedCrewSheet(req.apiUser);
  if (!doc) {
    return res.json({ ok: true, enabled: true, songTitle: "", submissionId: null, contributors: [] });
  }
  const crew = crewPrefillFromDoc(doc);
  return res.json({
    ok: true,
    enabled: true,
    songTitle: crew.songTitle,
    submissionId: crew.submissionId,
    contributors: crew.contributors
  });
});
app.get("/api/split-presets/:preset", requireApiAuth, authenticatedApiLimiter, (req, res) => {
  const preset = String(req.params.preset || "").trim();
  const contributors = Array.isArray(req.body?.contributors) ? req.body.contributors : [];
  // GET with query roles for plugin convenience
  const roles = String(req.query.roles || "")
    .split(",")
    .map((role) => role.trim())
    .filter(Boolean);
  const source = contributors.length
    ? contributors
    : roles.map((role) => ({ role }));
  if (!source.length) {
    return apiError(res, 400, "Provide contributors or roles query.");
  }
  if (preset === "even") {
    const shares = splitEvenly(source.length);
    return res.json({ ok: true, preset, shares });
  }
  if (preset === "producer50") {
    return res.json({ ok: true, preset, shares: producerFiftySplitRest(source) });
  }
  if (preset === "autoBalance") {
    const field = String(req.query.field || "writerShare");
    const values = String(req.query.values || "").split(",").map((value) => Number(value) || 0);
    return res.json({ ok: true, preset, shares: autoBalanceTo100(values.length ? values : source.map((item) => item[field])) });
  }
  return apiError(res, 404, "Unknown preset.");
});
app.post("/api/split-presets/:preset", requireApiAuth, authenticatedApiLimiter, (req, res) => {
  const preset = String(req.params.preset || "").trim();
  const contributors = Array.isArray(req.body?.contributors) ? req.body.contributors : [];
  if (!contributors.length) return apiError(res, 400, "contributors array is required.");
  if (!["even", "producer50", "autoBalance"].includes(preset)) {
    return apiError(res, 404, "Unknown preset.");
  }
  const updated = applyPresetToContributors(contributors, preset);
  return res.json({ ok: true, preset, contributors: updated });
});
app.get("/login", publicPageLimiter, (req, res) => res.render("auth-login", {
  error: null,
  values: { email: "" },
  next: defaultPostAuthPath(req.query.next || req.session.signupNext, "/account"),
  signupUrl: `${baseUrl}/signup`,
  forgotPasswordUrl: `${baseUrl}/forgot-password`,
  oauthProviders: oauthUiProviders(),
  supportEmail
}));
app.post("/login", loginLimiter, async (req, res) => {
  const next = defaultPostAuthPath(req.body.next || req.session.signupNext, "/account");
  try {
    const user = await authService.authenticateWebUser({
      email: req.body.email,
      password: req.body.password
    });
    await establishWebSession(req, user);
    clearLoginFailures(req);
    return res.redirect(next);
  } catch (error) {
    if (error instanceof ApiAuthError) {
      return res.status(error.statusCode).render("auth-login", {
        error: error.message,
        values: { email: String(req.body.email || "") },
        next,
        signupUrl: `${baseUrl}/signup`,
        forgotPasswordUrl: `${baseUrl}/forgot-password`,
        oauthProviders: oauthUiProviders(),
        supportEmail
      });
    }
    console.error(error);
    return res.status(500).render("auth-login", {
      error: "Unexpected server error while signing in.",
      values: { email: String(req.body.email || "") },
      next,
      signupUrl: `${baseUrl}/signup`,
      forgotPasswordUrl: `${baseUrl}/forgot-password`,
      oauthProviders: oauthUiProviders(),
      supportEmail
    });
  }
});
app.get("/auth/:provider", publicPageLimiter, (req, res) => {
  const providerKey = String(req.params.provider || "").toLowerCase();
  const next = defaultPostAuthPath(req.query.next, "/split-sheet");
  try {
    const provider = oauthProvider(providerKey);
    const state = randomToken(24);
    req.session.oauth = {
      provider: providerKey,
      state,
      next,
      attribution: attributionForSignup(req, providerKey),
      createdAt: nowIso()
    };
    const authUrl = new URL(provider.authUrl);
    authUrl.searchParams.set("client_id", provider.clientId);
    authUrl.searchParams.set("redirect_uri", oauthRedirectUri(providerKey));
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("scope", provider.scope);
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("prompt", "select_account");
    if (provider.responseMode) {
      authUrl.searchParams.set("response_mode", provider.responseMode);
    }
    return res.redirect(authUrl.toString());
  } catch (error) {
    return oauthError(res, error, next);
  }
});
async function handleOAuthCallback(req, res) {
  const providerKey = String(req.params.provider || "").toLowerCase();
  const code = String(req.query.code || req.body.code || "").trim();
  const state = String(req.query.state || req.body.state || "").trim();
  const stored = req.session.oauth || {};
  const requestedNext = stored.next;

  try {
    if (!code || !state || stored.provider !== providerKey || stored.state !== state) {
      throw new ApiAuthError("Sign-in state expired. Please try again.", 400);
    }
    delete req.session.oauth;
    const providerProfile = await exchangeOAuthCode(providerKey, code);
    if (providerKey === "apple" && req.body.user) {
      try {
        const appleUser = JSON.parse(String(req.body.user || "{}"));
        const appleName = [appleUser?.name?.firstName, appleUser?.name?.lastName].filter(Boolean).join(" ").trim();
        if (appleName) providerProfile.displayName = appleName;
      } catch {}
    }
    const existing = await authService.getUserByEmail(providerProfile.email);
    if (!existing && !allowPublicRegistration && await authService.userCount() > 0) {
      throw new ApiAuthError("Public registration is disabled right now.", 403);
    }
    const attribution = stored.attribution || attributionForSignup(req, providerKey);
    const user = await authService.findOrCreateProviderUser({
      ...providerProfile,
      signupProvider: providerKey,
      attribution
    });
    await contactService.recordContact({
      email: user.email,
      displayName: user.displayName,
      source: contactSource(`oauth_${providerKey}`, attribution),
      marketingOptIn: false,
      ip: requestIp(req),
      userAgent: req.headers["user-agent"] || ""
    });
    const next = defaultPostAuthPath(requestedNext, existing ? "/account" : "/split-sheet");
    if (!existing) await enrollSignupJourney(user, next);
    await establishWebSession(req, user);
    clearLoginFailures(req);
    if (!existing) queueAcquisitionSignUp(req, providerKey, next);
    // Persist before redirect so the follow-up HTML response can emit queued GA events.
    await saveSession(req);
    return res.redirect(next);
  } catch (error) {
    delete req.session.oauth;
    console.error("OAuth callback failed:", error.message || error);
    return oauthError(res, error, defaultPostAuthPath(requestedNext, "/account"));
  }
}
app.get("/auth/:provider/callback", publicPageLimiter, handleOAuthCallback);
app.post("/auth/:provider/callback", publicPageLimiter, handleOAuthCallback);
app.post("/logout", requireWebAuth, (req, res) => {
  res.setHeader("Clear-Site-Data", "\"cache\", \"storage\"");
  req.session.destroy(() => res.redirect("/login?cleared=1"));
});
app.get("/account/claim-sheets", requireWebAuth, async (req, res) => {
  const result = await claimSplitSheetsForUser(req.webUser);
  return res.redirect(`/account?tab=vault&claimed=${encodeURIComponent(String(result.claimed || 0))}`);
});
app.get("/account", requireWebAuth, async (req, res) => {
  if (String(req.query.claim || "") === "1" || String(req.query.tab || "") === "vault") {
    await claimSplitSheetsForUser(req.webUser).catch((error) => {
      console.error("Vault claim failed:", error.message || error);
    });
  }
  if (req.query.billing === "success" && stripeClient && req.query.session_id) {
    try {
      const checkout = await stripeClient.checkout.sessions.retrieve(String(req.query.session_id));
      await emitConfirmedPurchase(req, checkout, req.webUser.id);
    } catch (error) {
      console.error(JSON.stringify({ event: "analytics_purchase_lookup_failed", message: error.message || String(error) }));
    }
  }
  const usage = await usageSummaryForUser(req.webUser);
  const splitSheets = await listUserSplitSheets(req.webUser);
  for (const doc of splitSheets) {
    if (String(doc.status || "").toLowerCase() === "completed" && doc.payload?.completionOutbox && doc.payload.completionOutbox.done !== true) {
      await recoverInterruptedRevisionCompletion(doc).catch((error) => {
        if (error?.code !== "INJECTED_ARCHIVE_FAILURE") {
          console.error(JSON.stringify({ event: "vault_completion_reconcile_failed", docId: doc.id, message: error.message || String(error) }));
        }
      });
    }
    if (canAccessSplitSheet(doc, req.webUser) && (doc.status === "completed" || doc.status === "pending-signatures")) {
      const had = Boolean(doc.payload?.revisionToken);
      ensureRevisionToken(doc);
      if (!had) {
        doc.updatedAt = nowIso();
        await saveSubmissionRow(doc).catch(() => {});
      }
    }
  }
  const requestedTab = String(req.query.tab || "overview").toLowerCase();
  const approvedCollaborators = await approvedCollaboratorViewModel(req.webUser);
  const branding = await brandingViewModel(req.webUser);
  const accountTab = ["overview", "vault", "collaborators", "branding", "resources", "vst", "plans"].includes(requestedTab)
    ? requestedTab
    : "overview";
  return res.render("account", {
    user: req.webUser,
    usage,
    splitSheets: accountTab === "vault" ? splitSheets : splitSheets.slice(0, 10),
    canManageSplitSheet: (doc) => canAccessSplitSheet(doc, req.webUser),
    isLegacyUnverifiedSignature: isDisplayLegacyUnverifiedSignature,
    revisionPathFor: (doc) => (doc?.payload?.revisionToken
      ? `/split-sheet/revise/${encodeURIComponent(doc.id)}/${encodeURIComponent(doc.payload.revisionToken)}`
      : null),
    planOptions: Object.values(PLAN_DEFINITIONS),
    paidPlanOptions: paidPlanOptions(),
    currentPlan: planForUser(req.webUser),
    billingEnabled: stripeEnabled,
    billingNotice: req.query.billing || "",
    selectedPlan: String(req.query.plan || ""),
    selectedInterval: normalizeBillingInterval(req.query.interval),
    accountTab,
    vaultNotice: String(req.query.vault || ""),
    collaboratorNotice: String(req.query.collaborators || ""),
    brandingNotice: String(req.query.branding || ""),
    approvedCollaborators,
    branding,
    pricingUrl: "/pricing",
    splitSheetUrl: "/split-sheet",
    checkInUrl: "/split-sheet/check-in",
    blogUrl: "/blog",
    latestPosts: latestBlogPosts(),
    supportEmail,
    mlcBulkExportEnabled: mlcBulkExportEnabled(req.webUser),
    humanizeSplitStatus,
    canViewRegistrationSummary: (doc) => canViewRegistrationSummary(doc, req.webUser)
  });
});

app.get("/account/split-sheets/:id/registration", requireWebAuth, async (req, res) => {
  const doc = await loadSubmission(req.params.id);
  if (!doc || doc.type !== "split-sheet") {
    return res.status(404).render("auth-message", {
      title: "Split sheet not found",
      message: "We could not find that split sheet.",
      details: "",
      actionHref: "/account?tab=vault",
      actionLabel: "Back to vault",
      debugLink: null,
      supportEmail
    });
  }
  if (!canViewRegistrationSummary(doc, req.webUser)) {
    return res.status(403).render("auth-message", {
      title: "Access denied",
      message: "Registration summary is only available for completed composition sheets you own or signed.",
      details: "Master-only sheets are excluded from PRO registration summaries.",
      actionHref: "/account?tab=vault",
      actionLabel: "Back to vault",
      debugLink: null,
      supportEmail
    });
  }
  const summary = buildRegistrationSummary(doc);
  return res.render("registration-summary", { doc, summary, supportEmail });
});

app.get("/account/split-sheets/:id/registration.csv", requireWebAuth, async (req, res) => {
  const doc = await loadSubmission(req.params.id);
  if (!doc || doc.type !== "split-sheet") return res.status(404).send("Not found");
  if (!canViewRegistrationSummary(doc, req.webUser)) return res.status(403).send("Forbidden");
  return csvResponse(res, `registration-${doc.id}.csv`, registrationCsvMatrix(doc));
});

app.get("/account/exports/mlc-ready.csv", requireWebAuth, async (req, res) => {
  if (!mlcBulkExportEnabled(req.webUser)) {
    return res.redirect("/account?tab=plans&export=mlc");
  }
  const owned = (await listUserSplitSheets(req.webUser)).filter((doc) => canAccessSplitSheet(doc, req.webUser));
  const filtered = filterCompletedOwnedSheets(owned, {
    from: String(req.query.from || "").trim() || null,
    to: String(req.query.to || "").trim() || null
  });
  const matrix = buildMlcReadyRows(filtered);
  return csvResponse(res, "mlc-ready-export.csv", matrix);
});

app.get("/account/branding/logo", requireWebAuth, async (req, res) => {
  if (!studioBrandingEnabled(req.webUser)) return res.status(404).send("Not found");
  const logo = await brandingService.getLogoMeta(req.webUser);
  if (!logo) return res.status(404).send("Not found");
  const mimeType = String(logo.mimeType || "application/octet-stream").toLowerCase();
  res.setHeader("Content-Type", mimeType);
  res.setHeader("Cache-Control", "private, max-age=300");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (mimeType === "image/svg+xml") {
    res.setHeader("Content-Security-Policy", "sandbox");
  }
  return res.sendFile(logo.path);
});
app.post("/account/branding/logo", requireWebAuth, async (req, res) => {
  try {
    if (!studioBrandingEnabled(req.webUser)) {
      return res.redirect("/account?tab=plans");
    }
    const dataUrl = String(req.body?.dataUrl || "").trim();
    const match = dataUrl.match(/^data:(image\/(?:png|jpeg|jpg|svg\+xml));base64,(.+)$/i);
    if (!match) {
      return res.redirect("/account?tab=branding&branding=invalid");
    }
    const user = await brandingService.saveStudioLogo(req.webUser, {
      buffer: Buffer.from(match[2], "base64"),
      mimeType: match[1].toLowerCase(),
      originalName: String(req.body?.filename || "logo")
    });
    req.session.userId = user.id;
    return res.redirect("/account?tab=branding&branding=saved");
  } catch (error) {
    console.error("Studio logo upload failed:", error.message || error);
    return res.redirect("/account?tab=branding&branding=error");
  }
});
app.post("/account/branding/logo/delete", requireWebAuth, async (req, res) => {
  if (!studioBrandingEnabled(req.webUser)) {
    return res.redirect("/account?tab=plans");
  }
  await brandingService.clearStudioLogo(req.webUser);
  return res.redirect("/account?tab=branding&branding=removed");
});
app.post("/account/split-sheets/:id/abandon-revision", requireWebAuth, async (req, res) => {
  const doc = await loadSubmission(req.params.id);
  if (!doc || doc.type !== "split-sheet") {
    return res.status(404).render("auth-message", {
      title: "Split sheet not found",
      message: "We could not find that split sheet.",
      details: "It may have already been deleted or moved.",
      actionHref: "/account?tab=vault",
      actionLabel: "Back to vault",
      debugLink: null,
      supportEmail
    });
  }
  if (!canAccessSplitSheet(doc, req.webUser)) {
    return res.status(403).render("auth-message", {
      title: "Access denied",
      message: "You do not have access to abandon a revision for this split sheet.",
      details: "Sign in with the account that created the split sheet.",
      actionHref: "/account?tab=vault",
      actionLabel: "Back to vault",
      debugLink: null,
      supportEmail
    });
  }

  let source = doc;
  let revision = null;
  if (String(doc.status || "").toLowerCase() === "completed" && doc.payload?.activeRevisionId) {
    revision = await loadSubmission(doc.payload.activeRevisionId);
  } else if (doc.payload?.revisionOfId) {
    revision = doc;
    source = await loadSubmission(doc.payload.revisionOfId) || doc;
  } else {
    return res.status(409).render("auth-message", {
      title: "No revision to abandon",
      message: "This split sheet does not have an in-progress revision.",
      details: "Create a revision from the vault when ownership needs to change.",
      actionHref: "/account?tab=vault",
      actionLabel: "Back to vault",
      debugLink: null,
      supportEmail
    });
  }

  async function clearPointersForRevision(revisionId) {
    await clearActiveRevisionPointer(source, revisionId);
    const rootId = String(
      revision?.payload?.revisionRootId
      || source?.payload?.revisionRootId
      || source?.payload?.revisionOfId
      || ""
    ).trim();
    if (rootId && rootId !== source.id && rootId !== revisionId) {
      const root = await loadSubmission(rootId);
      if (root && String(root.status || "").toLowerCase() === "completed") {
        await clearActiveRevisionPointer(root, revisionId);
      }
    }
  }

  if (!revision || revisionIsAbandonedOrExpired(revision)
    || !["pending-signatures", "draft"].includes(String(revision.status || "").toLowerCase())) {
    // Only clear the pointer when it still names this revision (never a different active one).
    if (revision?.id) {
      if (revisionIsAbandonedOrExpired(revision)
        && !["archived", "deleted", "completed"].includes(String(revision.status || "").toLowerCase())) {
        const expectedRevisionUpdatedAt = revision.updatedAt;
        retireStaleRevisionDocument(revision, { reason: "expired" });
        await saveSubmissionIfUnchanged(revision, expectedRevisionUpdatedAt);
      }
      await clearPointersForRevision(revision.id);
    }
    return res.redirect("/account?tab=vault&vault=revision-cleared");
  }

  const expectedRevisionUpdatedAt = revision.updatedAt;
  revision.payload = revision.payload || {};
  revision.status = "archived";
  revision.payload.revisionAbandonedAt = nowIso();
  revision.payload.archivedAt = nowIso();
  revision.payload.archivedFromStatus = revision.payload.archivedFromStatus || "pending-signatures";
  revision.payload.revisionAuthorityNote = "This revision was abandoned. The previous completed agreement remains authoritative.";
  revokePdfAccessLinks(revision);
  appendAuditEvent(revision, { type: "revision-abandoned", sourceId: source.id });
  revision.updatedAt = nowIso();
  const savedRevision = await saveSubmissionIfUnchanged(revision, expectedRevisionUpdatedAt);
  if (!savedRevision) {
    return res.status(409).render("auth-message", {
      title: "Revision changed",
      message: "This revision changed while it was being abandoned. Reload the vault and try again.",
      details: "Another signature or revision update may have landed first.",
      actionHref: "/account?tab=vault",
      actionLabel: "Back to vault",
      debugLink: null,
      supportEmail
    });
  }

  await clearPointersForRevision(revision.id);
  return res.redirect("/account?tab=vault&vault=revision-abandoned");
});
app.post("/account/split-sheets/:id/archive", requireWebAuth, async (req, res) => {
  const doc = await loadSubmission(req.params.id);
  if (!doc || doc.type !== "split-sheet") {
    return res.status(404).render("auth-message", {
      title: "Split sheet not found",
      message: "We could not find that split sheet.",
      details: "It may have already been deleted or moved.",
      actionHref: "/account?tab=vault",
      actionLabel: "Back to vault",
      debugLink: null,
      supportEmail
    });
  }
  if (!canAccessSplitSheet(doc, req.webUser)) {
    return res.status(403).render("auth-message", {
      title: "Access denied",
      message: "You do not have access to archive this split sheet.",
      details: "Sign in with the account that created the split sheet.",
      actionHref: "/account?tab=vault",
      actionLabel: "Back to vault",
      debugLink: null,
      supportEmail
    });
  }
  await launchStore.usageRows(req.webUser);
  const previousStatus = doc.status;
  doc.status = "archived";
  doc.updatedAt = nowIso();
  doc.payload = doc.payload || {};
  doc.payload.archivedAt = doc.updatedAt;
  doc.payload.archivedFromStatus = doc.payload.archivedFromStatus || previousStatus;
  await saveSubmissionRow(doc);
  return res.redirect("/account?tab=vault&vault=archived");
});
app.post("/account/split-sheets/:id/delete", requireWebAuth, async (req, res) => {
  const doc = await loadSubmission(req.params.id);
  if (!doc || doc.type !== "split-sheet") {
    return res.status(404).render("auth-message", {
      title: "Split sheet not found",
      message: "We could not find that split sheet.",
      details: "It may have already been deleted or moved.",
      actionHref: "/account?tab=vault",
      actionLabel: "Back to vault",
      debugLink: null,
      supportEmail
    });
  }
  if (!canAccessSplitSheet(doc, req.webUser)) {
    return res.status(403).render("auth-message", {
      title: "Access denied",
      message: "You do not have access to delete this split sheet.",
      details: "Sign in with the account that created the split sheet.",
      actionHref: "/account?tab=vault",
      actionLabel: "Back to vault",
      debugLink: null,
      supportEmail
    });
  }
  const songName = splitSheetSongName(doc);
  if ((doc.payload?.contributors || []).some((contributor) => contributor.accountUserId)) {
    return res.status(409).render("auth-message", {
      title: "Shared split sheet saved",
      message: "This signed split sheet is saved in contributor accounts and cannot be permanently deleted.",
      details: "You can archive it to hide it from your vault while keeping the shared record available to the contributors.",
      actionHref: "/account?tab=vault",
      actionLabel: "Back to vault",
      debugLink: null,
      supportEmail
    });
  }
  const confirmation = String(req.body.confirmSongTitle || "").trim();
  if (confirmation !== songName) {
    return res.status(400).render("auth-message", {
      title: "Deletion not confirmed",
      message: `Type the song name exactly as "${songName}" before deleting this split sheet.`,
      details: "No changes were made.",
      actionHref: "/account?tab=vault",
      actionLabel: "Back to vault",
      debugLink: null,
      supportEmail
    });
  }
  await launchStore.usageRows(req.webUser);
  await submissionStore.deleteSubmission(doc.id);
  return res.redirect("/account?tab=vault&vault=deleted");
});
app.post("/account/collaborators/:id/delete", requireWebAuth, async (req, res) => {
  await collaboratorService.deleteProfile(req.webUser.id, req.params.id);
  if (String(req.get("accept") || "").includes("application/json")) {
    return res.json({
      ok: true,
      profiles: await collaboratorService.listProfiles(req.webUser.id)
    });
  }
  return res.redirect("/account?tab=collaborators&collaborators=deleted");
});
app.post("/account/collaborators/:id/keep-only", requireWebAuth, async (req, res) => {
  const profile = await collaboratorService.getProfile(req.webUser.id, req.params.id);
  if (!profile) return apiError(res, 404, "Approved collaborator not found.");
  await collaboratorService.deleteAllExcept(req.webUser.id, req.params.id);
  if (String(req.get("accept") || "").includes("application/json")) {
    return res.json({
      ok: true,
      profiles: await collaboratorService.listProfiles(req.webUser.id)
    });
  }
  return res.redirect("/account?tab=collaborators&collaborators=kept");
});
app.get("/signup", publicPageLimiter, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  let invitedSigner = null;
  const signingPath = /^\/split-sheet\/sign\/([^/?]+)\/([^/?]+)$/.exec(res.locals.signupNext);
  if (signingPath) {
    const doc = await loadSubmission(signingPath[1]);
    invitedSigner = doc?.payload?.contributors?.find((c) => c.signerToken === signingPath[2] && !isPast(c.signerTokenExpiresAt));
  }
  return res.render("auth-signup", {
  error: null,
  values: { displayName: invitedSigner?.legalName || "", email: invitedSigner?.email || "", marketingOptIn: false },
  allowPublicRegistration,
  baseUrl,
  oauthProviders: oauthUiProviders(),
  supportEmail
  });
});
app.post("/signup", registerLimiter, async (req, res) => {
  req.session.signupNext=res.locals.signupNext;
  if (!allowPublicRegistration && await authService.userCount() > 0) {
    return res.status(403).render("auth-signup", {
      error: "Public registration is disabled right now.",
      values: {
        displayName: String(req.body.displayName || ""),
        email: String(req.body.email || ""),
        marketingOptIn: isAffirmative(req.body.marketingOptIn)
      },
      allowPublicRegistration,
      baseUrl,
      oauthProviders: oauthUiProviders(),
      supportEmail
    });
  }
  try {
    const attribution = attributionForSignup(req, "email_web");
    const result = await authService.registerUser({
      email: req.body.email,
      password: req.body.password,
      displayName: req.body.displayName,
      ip: requestIp(req),
      userAgent: req.headers["user-agent"],
      attribution
    });
    const nextPath = defaultPostAuthPath(res.locals.signupNext, "/split-sheet");
    const verificationEmail = await sendVerificationEmail({
      user: result.user,
      token: result.verificationToken,
      expiresAt: result.verificationExpiresAt,
      next: nextPath
    });
    await contactService.recordContact({
      email: result.user.email,
      displayName: result.user.displayName,
      source: contactSource("account_signup_web", attribution),
      marketingOptIn: isAffirmative(req.body.marketingOptIn),
      ip: requestIp(req),
      userAgent: req.headers["user-agent"] || ""
    });
    await enrollSignupJourney(result.user, nextPath);
    await establishWebSession(req, result.user);
    queueAcquisitionSignUp(req, "email", nextPath);
    // Persist before redirect so Redis/memory stores commit gaEvents before the browser follows.
    await saveSession(req);
    // Signing invites still require email ownership proof; other new users go straight to the tool.
    if (isSigningInvitePath(nextPath)) {
      return res.render("auth-message", {
        title: "Account created",
        message: `You're signed in as ${result.user.email}. Verify your email to finish signing this split sheet.`,
        details: verificationEmail.ok
          ? "Verification email sent. After you confirm, you can continue signing without signing in again."
          : `Verification email status: ${verificationEmail.reason || "not_sent"}.`,
        actionHref: nextPath,
        actionLabel: "Continue to signing page",
        debugLink: authDebugTokens ? verificationEmail.verifyUrl : null
      });
    }
    return res.redirect(303, nextPath);
  } catch (error) {
    if (error instanceof ApiAuthError) {
      return res.status(error.statusCode).render("auth-signup", {
        error: error.message,
        values: {
          displayName: String(req.body.displayName || ""),
          email: String(req.body.email || ""),
          marketingOptIn: isAffirmative(req.body.marketingOptIn)
        },
        allowPublicRegistration,
        baseUrl,
        oauthProviders: oauthUiProviders(),
        supportEmail
      });
    }
    console.error(error);
    return res.status(500).render("auth-signup", {
      error: "Unexpected server error while creating your account.",
      values: {
        displayName: String(req.body.displayName || ""),
        email: String(req.body.email || ""),
        marketingOptIn: isAffirmative(req.body.marketingOptIn)
      },
      allowPublicRegistration,
      baseUrl,
      oauthProviders: oauthUiProviders(),
      supportEmail
    });
  }
});
app.get("/forgot-password", publicPageLimiter, (req, res) => res.render("auth-forgot-password", {
  error: null,
  value: "",
  baseUrl,
  supportEmail
}));
app.post("/forgot-password", forgotPasswordLimiter, async (req, res) => {
  try {
    const resetRequest = await authService.createPasswordResetRequest({
      email: req.body.email
    });
    let resetEmail = { ok: true, skipped: true, reason: "not_requested" };
    if (resetRequest.created) {
      resetEmail = await sendPasswordResetEmail({
        user: resetRequest.user,
        token: resetRequest.token,
        expiresAt: resetRequest.expiresAt
      });
    }
    return res.render("auth-message", {
      title: "Check your inbox",
      message: "If that email exists in Split Sheet Studio, a password reset link is on the way.",
      details: resetEmail.ok
        ? "Password reset email sent."
        : `Password reset email status: ${resetEmail.reason || "not_sent"}.`,
      actionHref: "/signup",
      actionLabel: "Create a new account",
      debugLink: authDebugTokens ? resetEmail.resetUrl : null
    });
  } catch (error) {
    if (error instanceof ApiAuthError) {
      return res.status(error.statusCode).render("auth-forgot-password", {
        error: error.message,
        value: String(req.body.email || ""),
        baseUrl,
        supportEmail
      });
    }
    console.error(error);
    return res.status(500).render("auth-forgot-password", {
      error: "Unexpected server error while requesting password reset.",
      value: String(req.body.email || ""),
      baseUrl,
      supportEmail
    });
  }
});
app.get("/reset-password", publicPageLimiter, (req, res) => res.render("auth-reset-password", {
  error: null,
  success: false,
  token: String(req.query.token || ""),
  baseUrl,
  supportEmail
}));
app.post("/reset-password", authTokenLimiter, async (req, res) => {
  try {
    await authService.resetPasswordWithToken({
      token: req.body.token,
      password: req.body.password
    });
    return res.render("auth-reset-password", {
      error: null,
      success: true,
      token: "",
      baseUrl,
      supportEmail
    });
  } catch (error) {
    if (error instanceof ApiAuthError) {
      return res.status(error.statusCode).render("auth-reset-password", {
        error: error.message,
        success: false,
        token: String(req.body.token || ""),
        baseUrl,
        supportEmail
      });
    }
    console.error(error);
    return res.status(500).render("auth-reset-password", {
      error: "Unexpected server error while resetting your password.",
      success: false,
      token: String(req.body.token || ""),
      baseUrl,
      supportEmail
    });
  }
});
async function handleEmailVerification(req, res, rawToken) {
  try {
    const token = String(rawToken || "").trim();
    const nextPath = defaultPostAuthPath(req.query.next || res.locals.signupNext, "/split-sheet");
    if (!token) {
      return res.status(400).render("auth-message", {
        title: "Verification link missing",
        message: "This verification link is incomplete.",
        details: "Request a fresh link from the signup flow or contact support.",
        actionHref: "/signup",
        actionLabel: "Create account",
        debugLink: null
      });
    }
    const result = await authService.verifyEmailToken(token);
    await emailJourneyService.activate(result.user.id);
    await claimSplitSheetsForUser(result.user).catch((error) => {
      console.error("Vault claim after verify failed:", error.message || error);
    });
    await establishWebSession(req, result.user);
    return res.redirect(303, nextPath);
  } catch (error) {
    const message = error instanceof ApiAuthError ? error.message : "Unexpected server error while verifying email.";
    if (!(error instanceof ApiAuthError)) {
      console.error(error);
    }
    return res.status(error instanceof ApiAuthError ? error.statusCode : 500).render("auth-message", {
      title: "Verification failed",
      message,
      details: "Request a fresh verification link if you still need access.",
      actionHref: "/signup",
      actionLabel: "Back to signup",
      debugLink: null
    });
  }
}
app.get("/verify-email", publicPageLimiter, (req, res) => handleEmailVerification(req, res, req.query.token));
app.get("/api/split-sheets", requireApiAuth, authenticatedApiLimiter, async (req, res) => {
  const statusFilter = String(req.query.status || "").trim().toLowerCase();
  let docs = await submissionStore.listSubmissions({
    ownerUserId: req.apiUser.id,
    ownerEmail: req.apiUser.email,
    type: "split-sheet"
  });
  if (statusFilter) {
    docs = docs.filter((doc) => String(doc.status || "").toLowerCase() === statusFilter);
  }
  return res.json({
    ok: true,
    splitSheets: docs.map((doc) => splitSheetSummary(doc))
  });
});
app.get("/api/split-sheets/:id", requireApiAuth, authenticatedApiLimiter, async (req, res) => {
  let doc = await loadSubmission(req.params.id);
  if (!doc || doc.type !== "split-sheet") {
    return apiError(res, 404, "Split sheet not found.");
  }
  if (!canAccessSplitSheet(doc, req.apiUser)) {
    return apiError(res, 403, "You do not have access to this split sheet.");
  }
  // Converge interrupted completion archival and missing completion email.
  if (String(doc.status || "").toLowerCase() === "completed" && hasCompletionOutboxFlag(doc) && doc.payload?.completionOutbox?.done !== true) {
    try {
      await scheduleCompletionPacket(doc.id);
      ({ doc } = await recoverInterruptedRevisionCompletion(doc));
    } catch (error) {
      if (error?.code === "INJECTED_ARCHIVE_FAILURE") {
        return apiError(res, 500, error.message);
      }
      throw error;
    }
  }
  return res.json({
    ok: true,
    splitSheet: splitSheetDetail(doc)
  });
});
app.post("/api/split-sheets/drafts", requireApiAuth, splitDraftLimiter, async (req, res) => {
  try {
    const draft = await createDraftSplitSheet(req.body, req);
    return res.status(201).json({
      ok: true,
      splitSheet: splitSheetDetail(draft)
    });
  } catch (error) {
    console.error(error);
    return apiError(res, 500, "Unexpected server error while saving draft.");
  }
});
app.put("/api/split-sheets/:id/draft", requireApiAuth, splitDraftLimiter, async (req, res) => {
  try {
    const doc = await loadSubmission(req.params.id);
    if (!doc || doc.type !== "split-sheet") {
      return apiError(res, 404, "Split sheet not found.");
    }
    if (!canAccessSplitSheet(doc, req.apiUser)) {
      return apiError(res, 403, "You do not have access to this split sheet.");
    }
    if (doc.status !== "draft") {
      return apiError(res, 409, "Only draft split sheets can be updated with this endpoint.");
    }
    const updated = await updateDraftSplitSheet(doc, req.body, req);
    return res.json({
      ok: true,
      splitSheet: splitSheetDetail(updated)
    });
  } catch (error) {
    console.error(error);
    return apiError(res, 500, "Unexpected server error while updating draft.");
  }
});
app.post("/api/split-sheets/validate", requireApiAuth, splitValidateLimiter, async (req, res) => {
  try {
    const prepared = await buildSplitSheetPayload(req.body, {
      nextVersion: nextSplitVersion,
      createSignerToken: () => nanoid(22),
      signerLinkExpiresAt: () => hoursFromNow(signerLinkTtlHours),
      nowIso
    });
    return res.json({
      ok: true,
      songTitle: prepared.payload.songTitle,
      version: prepared.payload.version,
      collectSignaturesByInvite: prepared.collectByInvite,
      rightsScope: prepared.payload.rightsScope,
      totals: prepared.totals,
      contributorCount: prepared.contributors.length
    });
  } catch (error) {
    if (error instanceof SplitSheetValidationError) {
      return apiError(res, error.statusCode, error.message, error.details);
    }
    console.error(error);
    return apiError(res, 500, "Unexpected server error while validating split sheet.");
  }
});
app.post("/api/split-sheets", requireApiAuth, splitFinalizeLimiter, async (req, res) => {
  try {
    const result = await createSplitSheetSubmission(req.body, req);
    let qr = null;
    if (result.collectByInvite && result.saved.status === "pending-signatures") {
      qr = await qrPayloadForDoc(result.saved);
    }
    return res.status(201).json({
      ok: true,
      splitSheet: splitSheetSummary(result.saved),
      emailResult: result.emailResult,
      finalizing: Boolean(result.emailResult?.pending),
      qr
    });
  } catch (error) {
    if (error instanceof ApiAuthError) {
      return apiError(res, error.statusCode, error.message);
    }
    if (error instanceof SplitSheetValidationError) {
      return apiError(res, error.statusCode, error.message, error.details);
    }
    console.error(error);
    return apiError(res, 500, "Unexpected server error while saving split sheet.");
  }
});
app.get("/api/split-sheets/:id/status", requireApiAuth, authenticatedApiLimiter, async (req, res) => {
  const doc = await loadSubmission(req.params.id);
  if (!doc || doc.type !== "split-sheet") {
    return apiError(res, 404, "Split sheet not found.");
  }
  if (!canAccessSplitSheet(doc, req.apiUser)) {
    return apiError(res, 403, "You do not have access to this split sheet.");
  }
  return res.json({
    ok: true,
    splitSheet: splitSheetSummary(doc)
  });
});
app.get("/api/split-sheets/:id/check-in", requireApiAuth, authenticatedApiLimiter, async (req, res) => {
  const doc = await loadSubmission(req.params.id);
  if (!doc || doc.type !== "split-sheet") return apiError(res, 404, "Split sheet not found.");
  if (!canAccessSplitSheet(doc, req.apiUser)) return apiError(res, 403, "You do not have access to this split sheet.");
  if (!isCheckInDoc(doc) && String(doc.status || "") !== "pending-signatures") {
    return apiError(res, 404, "Check-in session not found.");
  }
  const state = getCheckInState(doc);
  return res.json({
    ok: true,
    status: doc.status,
    open: checkInOpen(doc),
    closed: Boolean(state.closedAt),
    locked: Boolean(state.lockedAt) || String(doc.status || "") === "pending-signatures",
    expiresAt: state.expiresAt,
    roster: publicCheckInRoster(doc),
    songTitle: doc.payload?.songTitle || ""
  });
});
app.get("/api/split-sheets/:id/qr", requireApiAuth, authenticatedApiLimiter, async (req, res) => {
  const doc = await loadSubmission(req.params.id);
  if (!doc || doc.type !== "split-sheet") {
    return apiError(res, 404, "Split sheet not found.");
  }
  if (!canAccessSplitSheet(doc, req.apiUser)) {
    return apiError(res, 403, "You do not have access to this split sheet.");
  }
  if (doc.status === "draft") {
    return apiError(res, 409, "Finalize the split sheet before generating a QR sign code.");
  }
  const qr = await qrPayloadForDoc(doc);
  return res.json({ ok: true, ...qr });
});
app.post("/api/split-sheets/:id/signers/:index/resend", requireApiAuth, splitFinalizeLimiter, async (req, res) => {
  const doc = await loadSubmission(req.params.id);
  if (!doc || doc.type !== "split-sheet") return apiError(res, 404, "Split sheet not found.");
  if (!canAccessSplitSheet(doc, req.apiUser)) return apiError(res, 403, "You do not have access to this split sheet.");
  if (doc.status === "completed") return apiError(res, 409, "Completed split sheets are locked and cannot be resent.");
  const contributorIndex = Number(req.params.index) - 1;
  const contributor = doc.payload?.contributors?.[contributorIndex];
  if (!contributor) return apiError(res, 404, "Contributor not found.");
  if (contributor.signedAt) return apiError(res, 409, "This contributor has already signed.");
  const emailResult = await sendSplitInvite(doc, contributor, { reminder: true, renew: true });
  doc.updatedAt = nowIso();
  await saveSubmissionRow(doc);
  return res.json({
    ok: emailResult.ok,
    emailResult,
    contributor: splitSignerTimeline(doc)[contributorIndex]
  });
});
async function splitSheetRenderModel(req, overrides = {}) {
  const usage = await usageSummaryForUser(req.webUser);
  const approvedCollaborators = await approvedCollaboratorViewModel(req.webUser);
  return {
    error: null,
    user: req.webUser,
    usage,
    prefill: null,
    revisionSource: null,
    crewNotice: null,
    approvedCollaborators,
    ...overrides
  };
}

async function renderCheckInOwner(req, res, doc, { error = null, notice = null } = {}) {
  const state = getCheckInState(doc);
  const locked = Boolean(state.lockedAt) || String(doc.status || "").toLowerCase() === "pending-signatures";
  const closed = Boolean(state.closedAt);
  const checkInUrl = `${baseUrl}/split-sheet/check-in/${encodeURIComponent(doc.id)}/${encodeURIComponent(state.token || "")}`;
  const qrDataUrl = (!locked && state.token) ? await buildQrDataUrl(checkInUrl, { width: 320 }) : "";
  let signUrl = "";
  let signQrDataUrl = "";
  if (locked) {
    const qr = await qrPayloadForDoc(doc).catch(() => null);
    signUrl = qr?.url || "";
    signQrDataUrl = qr?.qrDataUrl || "";
  }
  return res.render("checkin-owner", {
    doc,
    roster: publicCheckInRoster(doc),
    checkInUrl,
    qrDataUrl,
    signUrl,
    signQrDataUrl,
    expiresAt: state.expiresAt,
    locked,
    closed,
    error,
    notice,
    supportEmail
  });
}

app.get("/split-sheet/check-in", requireWebAuth, async (req, res) => {
  const usage = await usageSummaryForUser(req.webUser);
  if (!usage.canCreate) return res.redirect("/account?tab=plans");
  return res.render("checkin-start", {
    error: null,
    values: { songTitle: "", date: "", notes: "", rightsScope: "composition" },
    supportEmail
  });
});

app.post("/split-sheet/check-in", splitSheetSubmitLimiter, requireWebAuth, async (req, res) => {
  const usage = await usageSummaryForUser(req.webUser);
  if (!usage.canCreate) return res.redirect("/account?tab=plans");
  const songTitle = String(req.body?.songTitle || "").trim();
  const values = {
    songTitle,
    date: String(req.body?.date || "").trim(),
    notes: String(req.body?.notes || "").trim(),
    rightsScope: normalizeRightsScope(req.body?.rightsScope || "composition")
  };
  if (!songTitle) {
    return res.status(400).render("checkin-start", { error: "Song title is required.", values, supportEmail });
  }
  let payload = ensureCheckInPayload({
    songTitle,
    date: values.date,
    notes: values.notes,
    rightsScope: values.rightsScope,
    version: await nextSplitVersion(songTitle),
    contributors: [],
    checkInParticipants: []
  });
  const saved = await submissionStore.createSubmission({
    id: nanoid(10),
    type: "split-sheet",
    status: CHECKIN_STATUS,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    ownerUserId: req.webUser.id,
    ownerEmail: req.webUser.email,
    payload,
    ip: requestIp(req),
    userAgent: String(req.headers["user-agent"] || "")
  });
  appendAuditEvent(saved, { type: "checkin-session-started" });
  await saveSubmissionRow(saved);
  return res.redirect(`/split-sheet/check-in/${encodeURIComponent(saved.id)}`);
});

app.get("/split-sheet/check-in/:id/status", requireWebAuth, async (req, res) => {
  const doc = await loadSubmission(req.params.id);
  if (!doc || doc.type !== "split-sheet") return res.status(404).json({ ok: false, error: "not_found" });
  if (!canAccessSplitSheet(doc, req.webUser)) return res.status(403).json({ ok: false, error: "forbidden" });
  const state = getCheckInState(doc);
  return res.json({
    ok: true,
    status: doc.status,
    open: checkInOpen(doc),
    closed: Boolean(state.closedAt),
    locked: Boolean(state.lockedAt) || String(doc.status || "") === "pending-signatures",
    expiresAt: state.expiresAt,
    roster: publicCheckInRoster(doc),
    songTitle: doc.payload?.songTitle || ""
  });
});

app.get("/split-sheet/check-in/:id", requireWebAuth, async (req, res) => {
  const doc = await loadSubmission(req.params.id);
  if (!doc || doc.type !== "split-sheet" || !isCheckInDoc(doc) && String(doc.status || "") !== "pending-signatures") {
    return res.status(404).render("auth-message", {
      title: "Check-in not found",
      message: "That check-in session was not found.",
      details: "",
      actionHref: "/split-sheet/check-in",
      actionLabel: "Start check-in",
      debugLink: null,
      supportEmail
    });
  }
  if (!canAccessSplitSheet(doc, req.webUser)) {
    return res.status(403).render("auth-message", {
      title: "Access denied",
      message: "Only the session owner can open the check-in board.",
      details: "",
      actionHref: "/account",
      actionLabel: "Account",
      debugLink: null,
      supportEmail
    });
  }
  return renderCheckInOwner(req, res, doc, { notice: String(req.query.notice || "") || null });
});

app.post("/split-sheet/check-in/:id/remove/:participantId", requireWebAuth, async (req, res) => {
  const doc = await loadSubmission(req.params.id);
  if (!doc || !canAccessSplitSheet(doc, req.webUser)) return res.status(403).send("Forbidden");
  try {
    const next = removeCheckInParticipant(doc, req.params.participantId);
    next.updatedAt = nowIso();
    await saveSubmissionRow(next);
    return res.redirect(`/split-sheet/check-in/${encodeURIComponent(doc.id)}?notice=removed`);
  } catch (error) {
    return renderCheckInOwner(req, res, doc, { error: error.message || "Could not remove check-in." });
  }
});

app.post("/split-sheet/check-in/:id/close", requireWebAuth, async (req, res) => {
  const doc = await loadSubmission(req.params.id);
  if (!doc || !canAccessSplitSheet(doc, req.webUser)) return res.status(403).send("Forbidden");
  const next = closeCheckInSession(doc);
  appendAuditEvent(next, { type: "checkin-session-closed" });
  next.updatedAt = nowIso();
  await saveSubmissionRow(next);
  return res.redirect(`/split-sheet/check-in/${encodeURIComponent(doc.id)}?notice=closed`);
});

app.post("/split-sheet/check-in/:id/lock", requireWebAuth, async (req, res) => {
  const doc = await loadSubmission(req.params.id);
  if (!doc || !canAccessSplitSheet(doc, req.webUser)) return res.status(403).send("Forbidden");
  const sharesByParticipantId = {};
  for (const person of getCheckInState(doc).participants) {
    sharesByParticipantId[person.id] = {
      writerShare: Number(req.body?.[`writerShare_${person.id}`] || 0),
      publisherShare: Number(req.body?.[`publisherShare_${person.id}`] || 0),
      masterShare: Number(req.body?.[`masterShare_${person.id}`] || 0)
    };
  }
  try {
    const locked = lockCheckInSession(doc, {
      sharesByParticipantId,
      rightsScope: normalizeRightsScope(req.body?.rightsScope || doc.payload?.rightsScope),
      ensureSessionSignToken: (payload) => ensureSessionQrOnPayload(payload)
    });
    stampAgreementBinding(locked.payload);
    await ensureSplitSheetVersion(locked);
    appendAuditEvent(locked, { type: "checkin-session-locked" });
    locked.updatedAt = nowIso();
    await saveSubmissionRow(locked);
    return res.redirect(`/split-sheet/check-in/${encodeURIComponent(locked.id)}?notice=locked`);
  } catch (error) {
    return renderCheckInOwner(req, res, doc, { error: error.message || "Could not lock check-in." });
  }
});

app.get("/split-sheet/check-in/:id/:token", checkInViewLimiter, async (req, res) => {
  const doc = await loadSubmission(req.params.id);
  if (!doc || !isCheckInDoc(doc)) {
    return res.status(404).render("auth-message", {
      title: "Check-in unavailable",
      message: "This check-in link is invalid or the session ended.",
      details: "",
      actionHref: baseUrl,
      actionLabel: "Home",
      debugLink: null,
      supportEmail
    });
  }
  try {
    assertValidCheckInToken(doc, req.params.token);
  } catch (error) {
    return res.status(error.statusCode || 403).render("auth-message", {
      title: "Check-in unavailable",
      message: error.message || "This check-in link is closed.",
      details: "",
      actionHref: baseUrl,
      actionLabel: "Home",
      debugLink: null,
      supportEmail
    });
  }
  return res.render("checkin-join", {
    doc,
    token: req.params.token,
    error: null,
    success: null,
    values: {},
    supportEmail
  });
});

app.post("/split-sheet/check-in/:id/:token", checkInSubmitLimiter, async (req, res) => {
  const doc = await loadSubmission(req.params.id);
  if (!doc || !isCheckInDoc(doc)) {
    return res.status(404).render("auth-message", {
      title: "Check-in unavailable",
      message: "This check-in link is invalid or the session ended.",
      details: "",
      actionHref: baseUrl,
      actionLabel: "Home",
      debugLink: null,
      supportEmail
    });
  }
  const values = {
    legalName: String(req.body?.legalName || ""),
    stageName: String(req.body?.stageName || ""),
    email: String(req.body?.email || ""),
    role: String(req.body?.role || ""),
    pro: String(req.body?.pro || ""),
    ipi: String(req.body?.ipi || ""),
    publisherName: String(req.body?.publisherName || ""),
    publisherIpi: String(req.body?.publisherIpi || "")
  };
  try {
    const next = addCheckInParticipant(doc, { ...values, token: req.params.token });
    appendAuditEvent(next, { type: "checkin-participant-added", email: values.email });
    next.updatedAt = nowIso();
    await saveSubmissionRow(next);
    return res.render("checkin-join", {
      doc: next,
      token: req.params.token,
      error: null,
      success: "You are checked in. Hand the room back to the session owner.",
      values,
      supportEmail
    });
  } catch (error) {
    return res.status(error.statusCode || 400).render("checkin-join", {
      doc,
      token: req.params.token,
      error: error.message || "Could not check in.",
      success: null,
      values,
      supportEmail
    });
  }
});

app.get("/split-sheet", splitSheetPublicLimiter, requireWebAuth, async (req, res) => {
  const overrides = {};
  if (String(req.query.copyLastCrew || "") === "1") {
    const doc = await lastOwnedCrewSheet(req.webUser);
    if (doc) {
      overrides.prefill = {
        ...crewPrefillFromDoc(doc),
        collectSignaturesByInvite: true
      };
      overrides.crewNotice = `Loaded contributors from ${doc.payload?.songTitle || "your last session"}. Adjust splits before sending.`;
    }
  }
  return res.render("split-sheet", await splitSheetRenderModel(req, overrides));
});

app.get("/split-sheet/revise/:id/:token", splitSheetPublicLimiter, requireWebAuth, async (req, res) => {
  const doc = await loadSubmission(req.params.id);
  if (!doc || doc.type !== "split-sheet") return res.status(404).send("Not found");
  if (!canAccessSplitSheet(doc, req.webUser)) {
    return res.status(403).render("auth-message", {
      title: "Revision restricted",
      message: "Only the split-sheet requester can create a revised version from this link.",
      details: "Ask the original requester to sign in and start the revised split-sheet request.",
      actionHref: "/account",
      actionLabel: "Go to account",
      debugLink: null,
      supportEmail
    });
  }
  const expectedToken = doc.payload?.revisionToken || "";
  if (!expectedToken || expectedToken !== req.params.token) {
    return res.status(404).send("Invalid revision link");
  }
  return res.render("split-sheet", await splitSheetRenderModel(req, {
    prefill: revisionPrefillFromDoc(doc),
    revisionSource: {
      id: doc.id,
      version: doc.payload?.version || 1,
      songTitle: doc.payload?.songTitle || "Untitled split sheet"
    }
  }));
});

app.post("/split-sheet", splitSheetSubmitLimiter, requireWebAuth, async (req, res) => {
  try {
    const { saved, payload, collectByInvite, emailResult } = await createSplitSheetSubmission(req.body, req);
    if (collectByInvite) {
      queueGaEvent(req, "split_sheet_sent", {
        method: "invite",
        contributor_count: Array.isArray(payload.contributors) ? payload.contributors.length : undefined
      });
    }

    let qr = null;
    if (collectByInvite && saved.status === "pending-signatures") {
      qr = await qrPayloadForDoc(saved);
    }

    res.render("success", {
      title: collectByInvite ? "Split Sheet created. Signature invites sent." : "Split Sheet submitted",
      id: saved.id,
      type: "split-sheet",
      songTitle: payload.songTitle,
      version: payload.version,
      pdfUrl: pdfDownloadUrl(saved),
      status: saved.status,
      collectSignaturesByInvite: collectByInvite,
      emailResult,
      finalizing: Boolean(emailResult?.pending),
      packetPollUrl: saved.status === "completed" ? `/split-sheet/${encodeURIComponent(saved.id)}/packet-status` : "",
      qr,
      clearDraftKey: `splitSheetDraft.v2.${req.webUser.id}.${payload.revisionOfId || 'new'}`
    });
  } catch (error) {
    if (error instanceof ApiAuthError) {
      return res.status(error.statusCode).render("split-sheet", await splitSheetRenderModel(req, { error: error.message }));
    }
    if (error instanceof SplitSheetValidationError) {
      return res.status(error.statusCode).render("split-sheet", await splitSheetRenderModel(req, { error: error.message }));
    }
    console.error(error);
    res.status(500).render("split-sheet", await splitSheetRenderModel(req, { error: "Unexpected server error while saving split sheet." }));
  }
});

app.get("/split-sheet/sign/:id/:token", signerViewLimiter, async (req, res) => {
  const doc = await loadSubmission(req.params.id);
  if (!doc || doc.type !== "split-sheet") return res.status(404).send("Not found");
  const signer = (doc.payload?.contributors || []).find((c) => c.signerToken === req.params.token);
  if (!signer) return res.status(404).send("Invalid sign link");
  if (requireSignerAccount(req, res, signer)) return;
  if (doc.payload?.revisionOfId && revisionIsAbandonedOrExpired(doc)) {
    return res.status(410).render("auth-message", {
      title: "Revision unavailable",
      message: "This revision has expired or was abandoned and can no longer be signed.",
      details: "Ask the split-sheet owner to create a fresh revision if ownership still needs to change.",
      actionHref: "/",
      actionLabel: "Return home",
      debugLink: null,
      supportEmail
    });
  }

  if (signer.signedAt) {
    if (doc.status === "completed" && completionPacketStillPending(doc)) {
      scheduleCompletionPacket(doc.id, { title: "All Signatures Completed", subjectPrefix: "Completed Split Sheet" });
    }
    const emailResult = doc.payload?.completionEmailDelivery || (completionPacketStillPending(doc) ? completionFinalizingResult() : null);
    return res.render("split-sign-success", signerSuccessRenderModel(req, {
      doc,
      signer,
      everyoneSigned: doc.status === "completed",
      emailResult,
      packetPollUrl: `/split-sheet/${encodeURIComponent(doc.id)}/packet-status?signer=${encodeURIComponent(req.params.token)}`,
      message: doc.status === "completed"
        ? (completionPacketStillPending(doc)
          ? "Your signature is already saved. Finalizing your PDF…"
          : "Your signature is already saved and the completed split sheet has been issued.")
        : "Your signature is already saved. We are waiting on the remaining contributor(s)."
    }));
  }
  if (isPast(signer.signerTokenExpiresAt)) {
    return res.status(410).render("auth-message", {
      title: "Signing link expired",
      message: "This secure signing link has expired.",
      details: `Ask the split-sheet creator to resend your invitation. Submission ID: ${doc.id}`,
      actionHref: "/",
      actionLabel: "Return home",
      debugLink: null
    });
  }

  if (!signer.viewedAt) {
    signer.viewedAt = nowIso();
    appendAuditEvent(doc, {
      type: "signer-viewed",
      contributorEmail: signer.email,
      ip: requestIp(req),
      userAgent: req.headers["user-agent"] || ""
    });
    doc.updatedAt = nowIso();
    await saveSubmissionRow(doc);
  }

  if (req.webUser?.id && optionalSignerAccountId(req, signer) == null) {
    return res.status(403).render("auth-message", {
      title: "Wrong account signed in",
      message: "You are signed in as a different person than this invitation.",
      details: "Sign out, then open the invite link again. No account is required to sign.",
      actionHref: "/logout",
      actionLabel: "Sign out",
      debugLink: null
    });
  }
  res.render("split-sign", {
    doc,
    signer,
    timeline: splitSignerTimeline(doc),
    agreementTermsChecksum: agreementTermsChecksum(doc.payload || {}),
    fieldOptions: { pro: PRO_OPTIONS, ipi: IPI_OPTIONS, publisher: PUBLISHER_OPTIONS },
    error: null,
    success: null
  });
});

function signerProfileFromInput(input = {}) {
  const choices = applyContributorFieldChoices(input);
  return {
    legalName: String(input.legalName || "").trim(),
    stageName: String(input.stageName || "").trim(),
    role: String(input.role || "").trim(),
    address: String(input.address || "").trim(),
    phone: String(input.phone || "").trim(),
    pro: choices.pro,
    ipi: choices.ipi,
    publisherName: choices.publisherName,
    publisherIpi: choices.publisherIpi
  };
}

const PROFILE_PLACEHOLDER_VALUES = new Set([
  "n/a", "na", "none", "no pro", "no publisher", "self-published", "self published",
  "pending", "ipi pending", "tbd", "not applicable", "unaffiliated"
]);

function isProvidedProfileValue(value) {
  const normalized = String(value || "").trim();
  if (!normalized) return false;
  return true;
}

function isPlaceholderProfileValue(value) {
  return PROFILE_PLACEHOLDER_VALUES.has(String(value || "").trim().toLowerCase());
}

function missingSignerProfileFields(contributor = {}, rightsScope = "composition") {
  // Phone and address are optional — they must not block completion.
  // PRO / IPI / publisher use explicit one-tap choices (None / Pending / Self-published).
  const required = [
    ["legalName", "legal name"],
    ["role", "role"]
  ];
  const softRequired = [
    ["pro", "PRO affiliation"],
    ["ipi", "IPI status"]
  ];
  if (includesCompositionRights(normalizeRightsScope(rightsScope))) {
    softRequired.push(
      ["publisherName", "publisher name (or Self-published / None)"],
      ["publisherIpi", "publisher IPI (or N/A / Pending)"]
    );
  }
  const missing = required
    .filter(([key]) => !isProvidedProfileValue(contributor[key]))
    .map(([, label]) => label);
  for (const [key, label] of softRequired) {
    if (!isProvidedProfileValue(contributor[key])) missing.push(label);
  }
  return missing;
}

app.post("/split-sheet/sign/:id/:token", signerSubmitLimiter, async (req, res) => {
  const invitation = await loadSubmission(req.params.id);
  const invitedSigner = invitation?.payload?.contributors?.find((c) => c.signerToken === req.params.token);
  if (!invitation || invitation.type !== "split-sheet" || !invitedSigner) return res.status(404).send("Invalid sign link");
  if (requireSignerAccount(req, res, invitedSigner)) return;
  const typedSignatureName = String(req.body.typedSignatureName || "").trim();
  const agreementAccepted = ["yes", "true", "1", "on"].includes(String(req.body.agreeToSplits || "").trim().toLowerCase());
  let profileInput;
  let signatureData = "";
  try {
    profileInput = signerProfileFromInput(req.body);
    signatureData = validateSignatureImage(req.body.signatureData);
  } catch (error) {
    return res.status(error.statusCode || 400).render("split-sign", {
      doc: invitation,
      signer: invitedSigner,
      timeline: splitSignerTimeline(invitation),
      agreementTermsChecksum: agreementTermsChecksum(invitation.payload || {}),
      fieldOptions: { pro: PRO_OPTIONS, ipi: IPI_OPTIONS, publisher: PUBLISHER_OPTIONS },
      error: error.message || "Invalid signature or profile details.",
      success: null
    });
  }

  let validationError = null;
  const mutation = await updateSubmissionWithRetry(req.params.id, async (doc) => {
    if (doc.type !== "split-sheet") return { wrongType: true, skipSave: true };
    if (doc.payload?.revisionOfId && revisionIsAbandonedOrExpired(doc)) {
      return {
        immutable: true,
        message: "This revision has expired or was abandoned and can no longer be signed. Ask the owner for a fresh revision link.",
        code: "REVISION_EXPIRED",
        skipSave: true
      };
    }
    const contributors = doc.payload?.contributors || [];
    const signerIndex = contributors.findIndex((c) => c.signerToken === req.params.token);
    if (signerIndex < 0) return { invalidToken: true, skipSave: true };
    const currentSigner = contributors[signerIndex];
    if (currentSigner.signedAt) {
      return { alreadySigned: true, signer: currentSigner, skipSave: true };
    }
    if (isPast(currentSigner.signerTokenExpiresAt)) {
      return { expired: true, doc, signer: currentSigner, skipSave: true };
    }

    try {
      assertDocumentMutable(doc);
      assertClientSawCurrentTerms(doc.payload, req.body.agreementTermsChecksum);
    } catch (error) {
      return { immutable: true, message: error.message, code: error.code, skipSave: true };
    }

    // Profile updates (legalName etc.) must not change ownership shares/emails of others.
    const priorEmail = String(currentSigner.email || "").trim().toLowerCase();
    Object.assign(currentSigner, profileInput);
    if (priorEmail) currentSigner.email = priorEmail; // invite email is identity; do not let the form retarget the slot
    const missingProfile = missingSignerProfileFields(currentSigner, doc.payload?.rightsScope);
    if (!typedSignatureName || !agreementAccepted) {
      validationError = { doc, signer: currentSigner, missingProfile };
      return { invalidInput: true, skipSave: true };
    }
    if (missingProfile.length) {
      validationError = { doc, signer: currentSigner, missingProfile };
      return { invalidInput: true, skipSave: true };
    }

    currentSigner.typedSignatureName = typedSignatureName;
    const linkedAccountId = optionalSignerAccountId(req, currentSigner);
    if (linkedAccountId) currentSigner.accountUserId = linkedAccountId;
    currentSigner.signatureData = signatureData;
    currentSigner.agreementAcceptedAt = nowIso();
    currentSigner.agreementVersion = "remote-split-v1";
    currentSigner.identityMethod = linkedAccountId ? "invite_link_authenticated" : "invite_link";
    currentSigner.signerIp = requestIp(req);
    currentSigner.signerUserAgent = req.headers["user-agent"] || "";
    currentSigner.signedAt = nowIso();
    Object.assign(currentSigner, bindSignatureToAgreement(currentSigner, doc.payload));
    appendAuditEvent(doc, {
      type: "signer-agreed-and-signed",
      contributorEmail: currentSigner.email,
      identityMethod: currentSigner.identityMethod,
      ip: requestIp(req),
      userAgent: req.headers["user-agent"] || "",
      agreementVersion: "remote-split-v1",
      signedAgreementChecksum: currentSigner.signedAgreementChecksum
    });

    try {
      assertAllSignaturesMatchAgreement(doc.payload);
    } catch (error) {
      return { immutable: true, message: error.message, code: error.code, skipSave: true };
    }

    const everyoneSigned = contributors.every((c) => c.signedAt);
    const finalizedNow = everyoneSigned && doc.status !== "completed";
    if (finalizedNow) {
      assertAllSignaturesMatchAgreement(doc.payload);
      stripClientLegacyBindingMarkers(doc.payload);
      stampAgreementBinding(doc.payload);
      doc.status = "completed";
      doc.payload.allPartiesAgree = true;
      doc.payload.completedAt = nowIso();
      doc.payload.agreementTermsChecksum = agreementTermsChecksum(doc.payload);
      ensurePdfAccessToken(doc);
      flagCompletionOutbox(doc);
      appendAuditEvent(doc, { type: "split-sheet-finalized", contributorCount: contributors.length });
    }
    return { signer: currentSigner, everyoneSigned, finalizedNow };
  });

  if (mutation.notFound) return res.status(404).send("Not found");
  if (mutation.wrongType) return res.status(400).send("Not a split sheet");
  if (mutation.invalidToken) return res.status(404).send("Invalid sign link");
  if (mutation.immutable) {
    const staleTerms = mutation.code === "TERMS_VERSION_STALE" || mutation.code === "TERMS_VERSION_REQUIRED";
    if (staleTerms) {
      // Re-render the live signing form with current ownership so the signer can reload-review in place.
      const live = await loadSubmission(req.params.id);
      const liveSigner = (live?.payload?.contributors || []).find((c) => c.signerToken === req.params.token);
      return res.status(409).render("split-sign", {
        doc: live,
        signer: liveSigner || mutation.signer || {},
        timeline: splitSignerTimeline(live),
        agreementTermsChecksum: agreementTermsChecksum(live?.payload || {}),
        fieldOptions: { pro: PRO_OPTIONS, ipi: IPI_OPTIONS, publisher: PUBLISHER_OPTIONS },
        error: mutation.message || "These ownership terms changed since this page was opened. Reload and review the current splits before signing.",
        success: null
      });
    }
    return res.status(409).render("auth-message", {
      title: "Split sheet locked",
      message: mutation.message || "This split sheet can no longer be changed.",
      details: "Ask the creator for a revision link if ownership needs to change.",
      actionHref: "/",
      actionLabel: "Return home",
      debugLink: null
    });
  }
  if (mutation.expired) {
    return res.status(410).render("auth-message", {
      title: "Signing link expired",
      message: "This secure signing link has expired.",
      details: `Ask the split-sheet creator to resend your invitation. Submission ID: ${mutation.doc.id}`,
      actionHref: "/",
      actionLabel: "Return home",
      debugLink: null
    });
  }
  if (mutation.invalidInput) {
    const missingProfile = validationError.missingProfile || [];
    return res.status(400).render("split-sign", {
      doc: validationError.doc,
      signer: validationError.signer,
      timeline: splitSignerTimeline(validationError.doc),
      agreementTermsChecksum: agreementTermsChecksum(validationError.doc.payload || {}),
      fieldOptions: { pro: PRO_OPTIONS, ipi: IPI_OPTIONS, publisher: PUBLISHER_OPTIONS },
      error: missingProfile.length
        ? `Complete your missing profile details before signing: ${missingProfile.join(", ")}.`
        : "Review confirmation, typed name, and drawn signature are required.",
      success: null
    });
  }

  if (!mutation.alreadySigned && mutation.signer) {
    contactService.recordContact({
      email: mutation.signer.email,
      displayName: mutation.signer.legalName,
      source: "remote_signature",
      marketingOptIn: isAffirmative(req.body.marketingOptIn),
      ip: requestIp(req),
      userAgent: req.headers["user-agent"] || ""
    }).catch((error) => console.error("Failed to record remote signature contact:", error.message || error));
    try {
      await saveApprovedCollaboratorFromSignature(mutation.doc, mutation.signer);
    } catch (error) {
      console.error("Failed to save approved collaborator:", error.message || error);
    }
  }

  let emailResult = mutation.doc.payload?.completionEmailDelivery || null;
  if (mutation.finalizedNow || (mutation.alreadySigned && String(mutation.doc.status || "").toLowerCase() === "completed" && hasCompletionOutboxFlag(mutation.doc))) {
    // Archive prior agreements at completion time, before PDF/email side effects.
    // alreadySigned retries converge interrupted archival; PDF and email continue in the background.
    try {
      await commitCompletionAndSchedulePacket(mutation.doc, {
        title: "All Signatures Completed",
        subjectPrefix: "Completed Split Sheet"
      });
      mutation.doc = await loadSubmission(mutation.doc.id) || mutation.doc;
      emailResult = mutation.doc.payload?.completionEmailDelivery || completionFinalizingResult();
    } catch (error) {
      if (error?.code === "INJECTED_ARCHIVE_FAILURE") {
        return res.status(500).render("auth-message", {
          title: "Server error",
          message: "Completion was interrupted. Retry the signing link to finish archival.",
          details: error.message,
          actionHref: "/",
          actionLabel: "Return home",
          debugLink: null,
          supportEmail
        });
      }
      throw error;
    }
  }

  const signer = (mutation.doc.payload?.contributors || []).find((c) => c.signerToken === req.params.token) || mutation.signer;
  const everyoneSigned = mutation.doc.status === "completed";
  const finalizing = everyoneSigned && completionPacketStillPending(mutation.doc);
  res.render("split-sign-success", signerSuccessRenderModel(req, {
    doc: mutation.doc,
    signer,
    everyoneSigned,
    emailResult,
    finalizing,
    packetPollUrl: `/split-sheet/${encodeURIComponent(mutation.doc.id)}/packet-status?signer=${encodeURIComponent(req.params.token)}`,
    message: signerCompletionMessage({
      alreadySigned: mutation.alreadySigned,
      everyoneSigned,
      emailResult,
      finalizing
    })
  }));
});

app.get("/split-sheet/qr/:id/:token", signerViewLimiter, async (req, res) => {
  const doc = await loadSubmission(req.params.id);
  if (!doc || doc.type !== "split-sheet") return res.status(404).send("Not found");
  if (!sessionTokensEqual(doc.payload?.sessionSignToken, req.params.token)) {
    return res.status(404).send("Invalid QR sign link");
  }
  if (doc.payload?.revisionOfId && revisionIsAbandonedOrExpired(doc)) {
    return res.status(410).render("auth-message", {
      title: "Revision unavailable",
      message: "This revision has expired or was abandoned and can no longer be signed.",
      details: "Ask the session host to create a fresh revision from the completed agreement.",
      actionHref: "/",
      actionLabel: "Return home",
      debugLink: null,
      supportEmail
    });
  }
  if (isPast(doc.payload.sessionSignTokenExpiresAt)) {
    return res.status(410).render("auth-message", {
      title: "QR sign link expired",
      message: "This studio QR code has expired.",
      details: `Ask the session host to open the split sheet vault and refresh the QR code. Submission ID: ${doc.id}`,
      actionHref: "/",
      actionLabel: "Return home",
      debugLink: null
    });
  }
  if (doc.status === "completed") {
    if (completionPacketStillPending(doc)) {
      scheduleCompletionPacket(doc.id, { title: "All Signatures Completed", subjectPrefix: "Completed Split Sheet" });
    }
    return res.render("split-sign-success", signerSuccessRenderModel(req, {
      doc,
      signer: (doc.payload.contributors || [])[0] || {},
      everyoneSigned: true,
      emailResult: doc.payload?.completionEmailDelivery || (completionPacketStillPending(doc) ? completionFinalizingResult() : null),
      packetPollUrl: `/split-sheet/${encodeURIComponent(doc.id)}/packet-status?session=${encodeURIComponent(req.params.token)}`,
      message: completionPacketStillPending(doc) ? "Finalizing your PDF…" : "This split sheet is already fully signed."
    }));
  }

  const selectedIndex = Number(req.query.slot);
  const contributors = doc.payload.contributors || [];
  const selected = Number.isInteger(selectedIndex) && selectedIndex >= 0 && selectedIndex < contributors.length
    ? contributors[selectedIndex]
    : null;

  const hadRevisionToken = Boolean(doc.payload?.revisionToken);
  const revisionUrl = revisionUrlFor(doc);
  if (!hadRevisionToken && doc.payload?.revisionToken) {
    // Persist newly minted revision token so locked QR pages always expose a revise path.
    doc.updatedAt = nowIso();
    await saveSubmissionRow(doc).catch(() => {});
  }
  const qrLocals = {
    doc,
    token: req.params.token,
    slots: publicQrSlots(doc),
    selected: null,
    joinMode: false,
    joinBlocked: sharesAreFrozen(doc.payload),
    revisionUrl,
    agreementTermsChecksum: agreementTermsChecksum(doc.payload || {}),
    fieldOptions: { pro: PRO_OPTIONS, ipi: IPI_OPTIONS, publisher: PUBLISHER_OPTIONS },
    timeline: splitSignerTimeline(doc),
    error: null
  };

  if (selected && selected.signedAt) {
    return res.render("split-qr", {
      ...qrLocals,
      error: "That contributor already signed. Pick another open slot, or join as a new person before anyone signs."
    });
  }

  if (selected) {
    return res.render("split-qr-sign", {
      ...qrLocals,
      signer: selected,
      slotIndex: selectedIndex,
      joinMode: false
    });
  }

  const joinRequested = String(req.query.join || "") === "1";
  return res.render("split-qr", {
    ...qrLocals,
    joinMode: joinRequested && !qrLocals.joinBlocked,
    error: joinRequested && qrLocals.joinBlocked
      ? "People already started signing. New joiners would change ownership under existing signatures. Create a revision instead."
      : null
  });
});

app.post("/split-sheet/qr/:id/:token", signerSubmitLimiter, async (req, res) => {
  const invitation = await loadSubmission(req.params.id);
  if (!invitation || invitation.type !== "split-sheet") return res.status(404).send("Invalid QR sign link");
  if (!sessionTokensEqual(invitation.payload?.sessionSignToken, req.params.token)) {
    return res.status(404).send("Invalid QR sign link");
  }
  if (isPast(invitation.payload.sessionSignTokenExpiresAt)) {
    return res.status(410).render("auth-message", {
      title: "QR sign link expired",
      message: "This studio QR code has expired.",
      details: `Ask the session host to refresh the QR code. Submission ID: ${invitation.id}`,
      actionHref: "/",
      actionLabel: "Return home",
      debugLink: null
    });
  }

  const typedSignatureName = String(req.body.typedSignatureName || "").trim();
  const agreementAccepted = ["yes", "true", "1", "on"].includes(String(req.body.agreeToSplits || "").trim().toLowerCase());
  const joinOnly = String(req.body.joinOnly || "") === "1" || String(req.body.action || "") === "join";
  const wantsSignature = Boolean(String(req.body.signatureData || "").trim() || typedSignatureName);
  let profileInput;
  let signatureData = "";
  try {
    profileInput = signerProfileFromInput(req.body);
    if (wantsSignature && !joinOnly) signatureData = validateSignatureImage(req.body.signatureData);
  } catch (error) {
    return res.status(error.statusCode || 400).render("split-qr", {
      doc: invitation,
      token: req.params.token,
      slots: publicQrSlots(invitation),
      selected: null,
      joinMode: true,
      joinBlocked: sharesAreFrozen(invitation.payload),
      revisionUrl: invitation.payload?.revisionToken ? `${baseUrl}/split-sheet/revise/${invitation.id}/${invitation.payload.revisionToken}` : null,
      agreementTermsChecksum: agreementTermsChecksum(invitation.payload || {}),
      fieldOptions: { pro: PRO_OPTIONS, ipi: IPI_OPTIONS, publisher: PUBLISHER_OPTIONS },
      timeline: splitSignerTimeline(invitation),
      error: error.message || "Invalid details."
    });
  }
  const email = String(req.body.email || "").trim().toLowerCase();
  const joinMode = String(req.body.joinMode || "") === "1" || joinOnly;
  const requestedSlot = Number(req.body.slotIndex);
  let validationError = null;

  const mutation = await updateSubmissionWithRetry(req.params.id, async (doc) => {
    if (doc.type !== "split-sheet") return { wrongType: true, skipSave: true };
    if (!sessionTokensEqual(doc.payload?.sessionSignToken, req.params.token)) {
      return { invalidToken: true, skipSave: true };
    }
    if (isPast(doc.payload.sessionSignTokenExpiresAt)) {
      return { expired: true, doc, skipSave: true };
    }
    if (doc.payload?.revisionOfId && revisionIsAbandonedOrExpired(doc)) {
      return {
        immutable: true,
        message: "This revision has expired or was abandoned and can no longer be signed. Ask the owner for a fresh revision.",
        skipSave: true
      };
    }
    try {
      assertDocumentMutable(doc);
    } catch (error) {
      return { immutable: true, message: error.message, skipSave: true };
    }

    let contributors = doc.payload.contributors || [];
    let signerIndex = Number.isInteger(requestedSlot) ? requestedSlot : -1;

    if (joinMode) {
      try {
        assertQrJoinAllowed(doc.payload);
      } catch (error) {
        return { sharesFrozen: true, message: error.message, skipSave: true };
      }
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        validationError = { doc, missingProfile: ["email"], joinMode: true };
        return { invalidInput: true, skipSave: true };
      }
      const existing = contributors.findIndex((contributor) =>
        String(contributor.email || "").trim().toLowerCase() === email
      );
      if (existing >= 0) {
        signerIndex = existing;
      } else {
        const newContributor = {
          legalName: profileInput.legalName,
          stageName: profileInput.stageName,
          role: profileInput.role || "Writer",
          address: profileInput.address || "",
          phone: profileInput.phone || "",
          email,
          pro: profileInput.pro || "",
          ipi: profileInput.ipi || "",
          publisherName: profileInput.publisherName || "",
          publisherIpi: profileInput.publisherIpi || "",
          writerShare: 0,
          publisherShare: 0,
          masterShare: 0,
          signerToken: nanoid(22),
          signerTokenExpiresAt: hoursFromNow(signerLinkTtlHours),
          inviteSentAt: null,
          inviteEmailStatus: "qr-join",
          inviteCount: 0,
          reminderCount: 0,
          viewedAt: nowIso(),
          agreementAcceptedAt: null,
          agreementVersion: "remote-split-v1",
          signedAt: null
        };
        contributors = redistributeWithJoin(contributors, newContributor);
        doc.payload.contributors = contributors;
        signerIndex = contributors.length - 1;
        appendAuditEvent(doc, {
          type: "qr-contributor-joined",
          contributorEmail: email,
          ip: requestIp(req),
          userAgent: req.headers["user-agent"] || ""
        });
      }
      // Collect-joiners-first: join without signing keeps the QR usable for more people.
      if (joinOnly || !wantsSignature) {
        return { joinedOnly: true, signer: contributors[signerIndex], slotIndex: signerIndex };
      }
    }

    if (signerIndex < 0 || signerIndex >= contributors.length) {
      return { invalidToken: true, skipSave: true };
    }

    const currentSigner = contributors[signerIndex];
    if (currentSigner.signedAt) {
      return { alreadySigned: true, signer: currentSigner, skipSave: true };
    }

    // Require an explicit email confirmation on every QR signature, matching the browser form.
    const slotEmail = String(currentSigner.email || "").trim().toLowerCase();
    if (!email) {
      validationError = { doc, signer: currentSigner, missingProfile: ["email"], slotIndex: signerIndex };
      return { invalidInput: true, skipSave: true };
    }
    if (slotEmail && slotEmail !== email) {
      return {
        forbiddenSlot: true,
        message: "That email does not match the selected contributor. Choose your own slot or join as a new person before signing starts.",
        skipSave: true
      };
    }
    if (!slotEmail) {
      currentSigner.email = email;
    }

    try {
      assertClientSawCurrentTerms(doc.payload, req.body.agreementTermsChecksum);
    } catch (error) {
      return { immutable: true, message: error.message, skipSave: true };
    }

    Object.assign(currentSigner, profileInput);
    if (slotEmail) currentSigner.email = slotEmail;

    const missingProfile = missingSignerProfileFields(currentSigner, doc.payload?.rightsScope);
    if (!typedSignatureName || !signatureData || !agreementAccepted) {
      validationError = { doc, signer: currentSigner, missingProfile, slotIndex: signerIndex };
      return { invalidInput: true, skipSave: true };
    }
    if (missingProfile.length) {
      validationError = { doc, signer: currentSigner, missingProfile, slotIndex: signerIndex };
      return { invalidInput: true, skipSave: true };
    }

    const totals = splitTotals(contributors);
    const rightsScope = normalizeRightsScope(doc.payload?.rightsScope);
    const compositionOk = !includesCompositionRights(rightsScope)
      || (Math.round(totals.writer * 100) / 100 === 100 && Math.round(totals.publisher * 100) / 100 === 100);
    const masterOk = !includesMasterRights(rightsScope) || Math.round(totals.master * 100) / 100 === 100;
    if (!compositionOk || !masterOk) {
      validationError = {
        doc,
        signer: currentSigner,
        missingProfile: [],
        slotIndex: signerIndex,
        totalsError: true
      };
      return { invalidInput: true, skipSave: true };
    }

    currentSigner.typedSignatureName = typedSignatureName;
    currentSigner.signatureData = signatureData;
    currentSigner.agreementAcceptedAt = nowIso();
    currentSigner.agreementVersion = "remote-split-v1";
    currentSigner.identityMethod = "qr_session_email";
    currentSigner.signerIp = requestIp(req);
    currentSigner.signerUserAgent = req.headers["user-agent"] || "";
    currentSigner.signedAt = nowIso();
    currentSigner.viewedAt = currentSigner.viewedAt || nowIso();
    Object.assign(currentSigner, bindSignatureToAgreement(currentSigner, doc.payload));
    if (!currentSigner.signerToken) {
      currentSigner.signerToken = nanoid(22);
      currentSigner.signerTokenExpiresAt = hoursFromNow(signerLinkTtlHours);
    }
    appendAuditEvent(doc, {
      type: "qr-signer-agreed-and-signed",
      contributorEmail: currentSigner.email,
      identityMethod: currentSigner.identityMethod,
      ip: requestIp(req),
      userAgent: req.headers["user-agent"] || "",
      agreementVersion: "remote-split-v1",
      signedAgreementChecksum: currentSigner.signedAgreementChecksum
    });

    try {
      assertAllSignaturesMatchAgreement(doc.payload);
    } catch (error) {
      return { immutable: true, message: error.message, skipSave: true };
    }

    const everyoneSigned = contributors.every((contributor) => contributor.signedAt);
    const finalizedNow = everyoneSigned && doc.status !== "completed";
    if (finalizedNow) {
      assertAllSignaturesMatchAgreement(doc.payload);
      stripClientLegacyBindingMarkers(doc.payload);
      stampAgreementBinding(doc.payload);
      doc.status = "completed";
      doc.payload.allPartiesAgree = true;
      doc.payload.completedAt = nowIso();
      doc.payload.agreementTermsChecksum = agreementTermsChecksum(doc.payload);
      doc.payload.sessionSignTokenExpiresAt = nowIso();
      ensurePdfAccessToken(doc);
      flagCompletionOutbox(doc);
      appendAuditEvent(doc, { type: "split-sheet-finalized", contributorCount: contributors.length, via: "qr" });
    }
    return { signer: currentSigner, everyoneSigned, finalizedNow, slotIndex: signerIndex };
  });

  if (mutation.notFound || mutation.wrongType || mutation.invalidToken) return res.status(404).send("Invalid QR sign link");
  if (mutation.forbiddenSlot) {
    return res.status(403).render("auth-message", {
      title: "Wrong contributor slot",
      message: mutation.message || "That email does not match the selected contributor.",
      details: "Pick your own open slot, or join as a new person before anyone signs.",
      actionHref: `/split-sheet/qr/${req.params.id}/${req.params.token}`,
      actionLabel: "Back to QR signing",
      debugLink: null
    });
  }
  if (mutation.immutable || mutation.sharesFrozen) {
    const revise = mutation.doc?.payload?.revisionToken
      ? `/split-sheet/revise/${mutation.doc.id}/${mutation.doc.payload.revisionToken}`
      : null;
    return res.status(409).render("auth-message", {
      title: "Split sheet locked",
      message: mutation.message || "Ownership terms are locked after the first signature.",
      details: revise
        ? "Open the revision link from the completion email or vault to create a new version with fresh signatures."
        : "Ask the session host to create a revision if the splits need to change.",
      actionHref: revise || "/",
      actionLabel: revise ? "Create a revision" : "Return home",
      debugLink: null
    });
  }
  if (mutation.expired) {
    return res.status(410).render("auth-message", {
      title: "QR sign link expired",
      message: "This studio QR code has expired.",
      details: `Ask the session host to refresh the QR code. Submission ID: ${mutation.doc?.id || req.params.id}`,
      actionHref: "/",
      actionLabel: "Return home",
      debugLink: null
    });
  }
  if (mutation.joinedOnly) {
    return res.render("split-qr", {
      doc: mutation.doc,
      token: req.params.token,
      slots: publicQrSlots(mutation.doc),
      selected: null,
      joinMode: false,
      joinBlocked: sharesAreFrozen(mutation.doc.payload),
      revisionUrl: mutation.doc.payload?.revisionToken
        ? `${baseUrl}/split-sheet/revise/${mutation.doc.id}/${mutation.doc.payload.revisionToken}`
        : null,
      agreementTermsChecksum: agreementTermsChecksum(mutation.doc.payload || {}),
      fieldOptions: { pro: PRO_OPTIONS, ipi: IPI_OPTIONS, publisher: PUBLISHER_OPTIONS },
      timeline: splitSignerTimeline(mutation.doc),
      error: null,
      notice: `${mutation.signer?.legalName || mutation.signer?.email || "You"} joined. Shares were rebalanced evenly. Others can still join until the first signature.`
    });
  }
  if (mutation.invalidInput) {
    const missingProfile = validationError?.missingProfile || [];
    return res.status(400).render("split-qr-sign", {
      doc: validationError.doc,
      token: req.params.token,
      signer: validationError.signer || { ...profileInput, email },
      slotIndex: validationError.slotIndex ?? requestedSlot,
      joinMode,
      agreementTermsChecksum: agreementTermsChecksum(validationError.doc.payload || {}),
      fieldOptions: { pro: PRO_OPTIONS, ipi: IPI_OPTIONS, publisher: PUBLISHER_OPTIONS },
      timeline: splitSignerTimeline(validationError.doc),
      error: validationError.totalsError
        ? "Ownership totals must equal 100% before this signature can be saved."
        : (missingProfile.length
          ? `Complete your missing profile details before signing: ${missingProfile.join(", ")}.`
          : "Review confirmation, typed name, and drawn signature are required.")
    });
  }

  if (!mutation.alreadySigned && mutation.signer) {
    contactService.recordContact({
      email: mutation.signer.email,
      displayName: mutation.signer.legalName,
      source: "qr_signature",
      marketingOptIn: isAffirmative(req.body.marketingOptIn),
      ip: requestIp(req),
      userAgent: req.headers["user-agent"] || ""
    }).catch((error) => console.error("Failed to record QR signature contact:", error.message || error));
    try {
      await saveApprovedCollaboratorFromSignature(mutation.doc, mutation.signer);
    } catch (error) {
      console.error("Failed to save approved collaborator from QR sign:", error.message || error);
    }
  }

  let emailResult = mutation.doc.payload?.completionEmailDelivery || null;
  if (mutation.finalizedNow || (mutation.alreadySigned && String(mutation.doc.status || "").toLowerCase() === "completed" && hasCompletionOutboxFlag(mutation.doc))) {
    try {
      await commitCompletionAndSchedulePacket(mutation.doc, {
        title: "All Signatures Completed",
        subjectPrefix: "Completed Split Sheet"
      });
      mutation.doc = await loadSubmission(mutation.doc.id) || mutation.doc;
      emailResult = mutation.doc.payload?.completionEmailDelivery || completionFinalizingResult();
    } catch (error) {
      if (error?.code === "INJECTED_ARCHIVE_FAILURE") {
        return res.status(500).render("auth-message", {
          title: "Server error",
          message: "Completion was interrupted. Retry the signing link to finish archival.",
          details: error.message,
          actionHref: "/",
          actionLabel: "Return home",
          debugLink: null,
          supportEmail
        });
      }
      throw error;
    }
  }

  const signer = mutation.signer;
  const everyoneSigned = mutation.doc.status === "completed";
  const finalizing = everyoneSigned && completionPacketStillPending(mutation.doc);
  return res.render("split-sign-success", signerSuccessRenderModel(req, {
    doc: mutation.doc,
    signer,
    everyoneSigned,
    emailResult,
    finalizing,
    packetPollUrl: `/split-sheet/${encodeURIComponent(mutation.doc.id)}/packet-status?session=${encodeURIComponent(req.params.token)}`,
    message: signerCompletionMessage({
      alreadySigned: mutation.alreadySigned,
      everyoneSigned,
      emailResult,
      finalizing
    })
  }));
});

app.get("/split-sheet/:id/packet-status", signerViewLimiter, async (req, res) => {
  const doc = await loadSubmission(req.params.id);
  if (!doc || doc.type !== "split-sheet") return res.status(404).json({ ok: false, error: "not_found" });
  const signerToken = String(req.query.signer || "");
  const sessionToken = String(req.query.session || "");
  const signerOk = signerToken && (doc.payload?.contributors || []).some((contributor) => contributor.signerToken === signerToken);
  const sessionOk = sessionToken && sessionTokensEqual(doc.payload?.sessionSignToken, sessionToken);
  const ownerOk = req.webUser && canAccessSplitSheet(doc, req.webUser);
  if (!signerOk && !sessionOk && !ownerOk) {
    return res.status(403).json({ ok: false, error: "forbidden" });
  }
  if (completionPacketStillPending(doc)) {
    scheduleCompletionPacket(doc.id, { title: "All Signatures Completed", subjectPrefix: "Completed Split Sheet" });
  }
  const latest = await loadSubmission(doc.id) || doc;
  const pdfReady = fs.existsSync(splitPdfPath(latest.id)) && Boolean(String(latest.payload?.auditChecksum || "").trim());
  const delivery = latest.payload?.completionEmailDelivery || null;
  return res.json({
    ok: true,
    status: latest.status,
    pdfReady,
    emailOk: Boolean(delivery?.ok),
    emailFailed: Boolean(delivery && delivery.ok === false && !delivery.pending),
    finalizing: completionPacketStillPending(latest),
    version: splitSheetVersionNumber(latest.payload)
  });
});

app.get("/verify/split-sheet/:id", splitSheetPublicLimiter, async (req, res) => {
  const doc = await loadSubmission(req.params.id);
  if (!doc || doc.type !== "split-sheet") {
    return res.status(404).render("verify-split-sheet", {
      record: null,
      error: "No Split Sheet Studio record was found for that ID."
    });
  }
  const expected = doc.payload?.auditChecksum || checksumFor(doc);
  const provided = String(req.query.checksum || req.query.hash || "").trim().toLowerCase();
  const checksumMatch = provided ? provided === String(expected).toLowerCase() : null;
  const record = publicVerificationView(doc, { baseUrl, checksumMatch });
  return res.render("verify-split-sheet", { record, error: null });
});

app.post("/split-sheet/pdf/:id/refresh-link", pdfRefreshLimiter, async (req, res) => {
  const doc = await loadSubmission(req.params.id);
  if (!doc || doc.type !== "split-sheet") return res.status(404).send("Not found");
  const email = String(req.body.email || "").trim().toLowerCase();
  const contributor = (doc.payload?.contributors || []).find((row) => String(row.email || "").trim().toLowerCase() === email);
  // Always respond generically to avoid account/email enumeration.
  const generic = {
    title: "Check your email",
    message: "If that address is on this split sheet, we sent a fresh download link.",
    details: "Links expire for security. Signed-in owners can always download from their vault.",
    actionHref: "/",
    actionLabel: "Return home",
    debugLink: null,
    supportEmail
  };
  if (!contributor || String(doc.status || "").toLowerCase() !== "completed") {
    return res.status(200).render("auth-message", generic);
  }
  try {
    const beforeToken = doc.payload?.pdfAccessToken || null;
    const beforeEpoch = doc.payload?.pdfLinkEpoch || null;
    const beforeExpireAt = doc.payload?.pdfLegacyLinksExpireAt || null;
    ensurePdfAccessToken(doc);
    const tokenOrEpochChanged = doc.payload.pdfAccessToken !== beforeToken
      || String(doc.payload.pdfLinkEpoch || "") !== String(beforeEpoch || "")
      || String(doc.payload.pdfLegacyLinksExpireAt || "") !== String(beforeExpireAt || "");
    if (tokenOrEpochChanged) {
      doc.updatedAt = nowIso();
      await saveSubmissionRow(doc);
    }
    const link = pdfDownloadUrl(doc, { purpose: "final" });
    const emailResult = await sendEmail({
      to: [email],
      subject: `Fresh download link — ${doc.payload?.songTitle || "Split sheet"}`,
      html: `<p>Here is a fresh download link for <b>${escapeHtml(doc.payload?.songTitle || "your split sheet")}</b>.</p><p><a href="${escapeHtml(link)}">Download final PDF</a></p><p>This link expires for security. Submission ID: ${escapeHtml(doc.id)}</p>`
    });
    if (!emailResult?.ok) {
      console.error(JSON.stringify({
        event: "pdf_refresh_email_failed",
        docId: doc.id,
        code: emailResult?.reason || emailResult?.code || "delivery_failed",
        message: emailResult?.error || emailResult?.reason || "Fresh PDF link email was not delivered",
        skipped: Boolean(emailResult?.skipped)
      }));
    }
  } catch (error) {
    console.error(JSON.stringify({
      event: "pdf_refresh_email_failed",
      docId: doc.id,
      code: error.code || "exception",
      message: error.message || String(error)
    }));
  }
  return res.status(200).render("auth-message", generic);
});

function pdfRefreshFormHtml(docId) {
  return `<form method="post" action="/split-sheet/pdf/${encodeURIComponent(docId)}/refresh-link" class="card" style="margin-top:16px"><label>Email on the split sheet<input type="email" name="email" required></label><button type="submit">Email me a fresh link</button></form>`;
}
async function sendLocalFinalPdf(res, docJson, inline) {
  const kind = pdfPurposeForDoc(docJson) === "final" ? "final" : "summary";
  const finalPdf = splitPdfPath(docJson.id);
  if (!fs.existsSync(finalPdf)) return false;
  // Binary PDF responses keep no-referrer so download URLs with tokens are not leaked onward.
  res.setHeader("Referrer-Policy", "no-referrer");
  if (inline) {
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", pdfContentDisposition(docJson.id, kind === "final" ? "final" : "summary", true));
    res.sendFile(finalPdf);
    return true;
  }
  res.download(finalPdf, pdfDownloadFilename(docJson.id, kind === "final" ? "final" : "summary"));
  return true;
}
app.get("/split-sheet/pdf/:id", splitSheetPublicLimiter, async (req, res) => {
  let docJson = await loadSubmission(req.params.id);
  if (!docJson) return res.status(404).send("Not found");
  if (docJson.type !== "split-sheet") return res.status(400).send("Not a split sheet");
  const inline = wantsInlinePdf(req);
  res.setHeader("Cache-Control", "private, no-store");
  if (!canDownloadSplitPdf(req, docJson)) {
    // HTML pages that host forms must keep a CSRF-compatible referrer policy.
    res.setHeader("Referrer-Policy", "strict-origin");
    const purpose = pdfPurposeForDoc(docJson);
    return res.status(403).render("auth-message", {
      title: "PDF link restricted",
      message: purpose === "final"
        ? "This download link is missing, expired, or was revoked."
        : "This interim summary link is no longer available.",
      details: "Request a fresh link to the email on the sheet, or sign in to the account that created it.",
      actionHref: "/login?next=/account",
      actionLabel: "Sign in",
      debugLink: null,
      supportEmail,
      extraHtml: pdfRefreshFormHtml(docJson.id)
    });
  }

  // Reconcile only after the caller has proven access, and only for revisions
  // flagged by this release. A bare PDF URL must not archive historical chains.
  if (String(docJson.status || "").toLowerCase() === "completed" && docJson.payload?.revisionOfId && hasCompletionOutboxFlag(docJson)) {
    try {
      await reconcileRevisionArchival(docJson);
    } catch (error) {
      if (error?.code !== "INJECTED_ARCHIVE_FAILURE") throw error;
    }
    docJson = await loadSubmission(docJson.id) || docJson;
  }
  try {
    docJson = await reconcileCompletedSuccessorForPredecessor(docJson);
  } catch (error) {
    if (error?.code !== "INJECTED_ARCHIVE_FAILURE") throw error;
  }

  const kind = pdfPurposeForDoc(docJson) === "final" ? "final" : "summary";
  if (String(docJson.status || "").toLowerCase() === "completed" && completionPacketStillPending(docJson) && !fs.existsSync(splitPdfPath(docJson.id))) {
    scheduleCompletionPacket(docJson.id, { title: "All Signatures Completed", subjectPrefix: "Completed Split Sheet" });
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && !fs.existsSync(splitPdfPath(docJson.id))) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    docJson = await loadSubmission(docJson.id) || docJson;
  }
  if (await sendLocalFinalPdf(res, docJson, inline)) return;
  let storageTransient = false;
  try {
    res.setHeader("Referrer-Policy", "no-referrer");
    if (await streamStoredFinalPdf(docJson, res, { inline })) {
      return;
    }
  } catch (error) {
    storageTransient = !isS3NotFoundError(error);
    console.error(`Failed to stream final PDF from S3 for ${docJson.id}:`, error.message || error);
    if (storageTransient) {
      res.setHeader("Referrer-Policy", "strict-origin");
      return res.status(503).render("auth-message", {
        title: "Final PDF temporarily unavailable",
        message: "The signed final agreement could not be retrieved right now.",
        details: "This is a temporary storage issue, not a change to your ownership terms. Retry in a moment, or request a fresh link to the email on the sheet.",
        actionHref: `/split-sheet/pdf/${encodeURIComponent(docJson.id)}?token=${encodeURIComponent(String(req.query.token || ""))}${inline ? "&view=1" : ""}`,
        actionLabel: "Retry download",
        debugLink: null,
        supportEmail,
        extraHtml: pdfRefreshFormHtml(docJson.id)
      });
    }
  }

  const isCompletedFinal = String(docJson.status || "").toLowerCase() === "completed"
    || Boolean(docJson.payload?.completedAt)
    || kind === "final";
  if (isCompletedFinal) {
    try {
      const missing = await storedFinalPdfMissing(docJson);
      if (!missing) {
        res.setHeader("Referrer-Policy", "strict-origin");
        return res.status(503).render("auth-message", {
          title: "Final PDF temporarily unavailable",
          message: "The signed final agreement could not be retrieved right now.",
          details: "Storage reported the file is present but it could not be streamed. Retry in a moment.",
          actionHref: `/split-sheet/pdf/${encodeURIComponent(docJson.id)}?token=${encodeURIComponent(String(req.query.token || ""))}${inline ? "&view=1" : ""}`,
          actionLabel: "Retry download",
          debugLink: null,
          supportEmail,
          extraHtml: pdfRefreshFormHtml(docJson.id)
        });
      }
      // Rebuild only when no stored final exists. Keep any recorded auditChecksum.
      await regenerateMissingFinalPdf(docJson);
      if (await sendLocalFinalPdf(res, docJson, inline)) return;
    } catch (error) {
      console.error(`Failed to regenerate final PDF for ${docJson.id}:`, error.message || error);
      if (error.code === "PDF_STORAGE_TRANSIENT") {
        res.setHeader("Referrer-Policy", "strict-origin");
        return res.status(503).render("auth-message", {
          title: "Final PDF temporarily unavailable",
          message: "The signed final agreement could not be retrieved right now.",
          details: "This is a temporary storage issue, not a change to your ownership terms. Retry in a moment.",
          actionHref: `/split-sheet/pdf/${encodeURIComponent(docJson.id)}?token=${encodeURIComponent(String(req.query.token || ""))}${inline ? "&view=1" : ""}`,
          actionLabel: "Retry download",
          debugLink: null,
          supportEmail,
          extraHtml: pdfRefreshFormHtml(docJson.id)
        });
      }
    }
    res.setHeader("Referrer-Policy", "strict-origin");
    return res.status(503).render("auth-message", {
      title: "Final PDF temporarily unavailable",
      message: "The signed final agreement could not be retrieved right now.",
      details: "This is a temporary storage issue, not a change to your ownership terms. Retry in a moment, or request a fresh link to the email on the sheet. Contact support if the problem continues.",
      actionHref: `/split-sheet/pdf/${encodeURIComponent(docJson.id)}?token=${encodeURIComponent(String(req.query.token || ""))}${inline ? "&view=1" : ""}`,
      actionLabel: "Retry download",
      debugLink: null,
      supportEmail,
      extraHtml: pdfRefreshFormHtml(docJson.id)
    });
  }

  // Pending/incomplete docs may still serve an interim summary packet.
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", pdfContentDisposition(docJson.id, "summary", inline));

  const pdf = new PDFDocument({ margin: 24 });
  pdf.pipe(res);
  const branding = await resolveOwnerPdfBranding(docJson);
  const verificationQrPng = await buildQrPngBuffer(verificationUrlFor(docJson, baseUrl), { width: 144 });
  renderSplitSheetPdf(pdf, docJson, { pendingSummary: true, branding, verificationQrPng });
  pdf.end();
});

app.get("/admin/login", adminLimiter, (req, res) => res.render("admin-login", { error: null }));
app.post("/admin/login", adminLimiter, async (req, res, next) => {
  const gate = canAttemptLogin(req);
  if (!gate.allowed) {
    return res.status(429).render("admin-login", { error: `Too many attempts. Try again in ${gate.retryAfterSec}s.` });
  }

  const adminUser = String(process.env.ADMIN_USER || "");
  const adminPass = String(process.env.ADMIN_PASS || "");
  if (!adminUser || !adminPass) {
    return res.status(503).render("admin-login", { error: "Admin access is not configured." });
  }

  if (constantTimeEqual(req.body.username, adminUser) && constantTimeEqual(req.body.password, adminPass)) {
    clearLoginFailures(req);
    try {
      await new Promise((resolve, reject) => req.session.regenerate((error) => error ? reject(error) : resolve()));
      req.session.isAdmin = true;
      return res.redirect("/admin");
    } catch (error) {
      return next(error);
    }
  }

  recordLoginFailure(req);
  res.status(401).render("admin-login", { error: "Invalid credentials" });
});
app.get("/admin", adminLimiter, requireAdmin, async (req, res) => {
  const docs = (await listSubmissions()).map((d) => {
    if (d.type !== "split-sheet") return d;
    const contributors = d.payload?.contributors || [];
    const signedCount = contributors.filter((c) => c.signedAt).length;
    const emailIssues = [];
    if (d.payload?.proposalEmailDelivery && !d.payload.proposalEmailDelivery.ok) {
      emailIssues.push(`proposal:${d.payload.proposalEmailDelivery.reason || "failed"}`);
    }
    if (d.payload?.completionEmailDelivery && !d.payload.completionEmailDelivery.ok) {
      emailIssues.push(`final:${d.payload.completionEmailDelivery.reason || "failed"}`);
    }
    contributors.forEach((contributor, index) => {
      if (contributor.inviteEmailStatus === "failed") {
        emailIssues.push(`invite #${index + 1}:${contributor.inviteEmailReason || "failed"}`);
      }
    });
    return {
      ...d,
      emailIssues,
      signerStats: {
        total: contributors.length,
        signed: signedCount,
        pending: Math.max(0, contributors.length - signedCount)
      }
    };
  });
  const users = await Promise.all((await authService.listUsers()).map(async (user) => ({
    ...user,
    usage: await usageSummaryForUser(user)
  })));
  const contacts = await contactService.listContacts();
  const complimentaryGrants = await authService.listComplimentaryGrants();
  const filters = {
    q: compactText(req.query.q, 120).toLowerCase(),
    plan: compactText(req.query.plan, 40),
    status: compactText(req.query.status, 40),
    source: compactText(req.query.source, 80).toLowerCase()
  };
  const sourceMap = new Map();
  const providerMap = new Map();
  users.forEach((user) => {
    const effectivePlan = planForUser(user);
    const paid = effectivePlan.key !== "free";
    incrementGroup(sourceMap, userAcquisitionSource(user), {
      paid,
      free: !paid,
      landingPath: user.attribution?.firstLandingPath
    });
    incrementGroup(providerMap, userSignupProvider(user), { paid, free: !paid });
  });
  const availableSources = groupRows(sourceMap).map((row) => row.key);
  const filteredUsers = users.filter((user) => {
    const effectivePlan = planForUser(user);
    const source = userAcquisitionSource(user);
    if (filters.plan && effectivePlan.key !== filters.plan) return false;
    if (filters.status && user.status !== filters.status) return false;
    if (filters.source && source !== filters.source) return false;
    if (filters.q) {
      const haystack = [
        user.displayName,
        user.email,
        user.id,
        source,
        user.attribution?.firstCampaign,
        user.attribution?.firstLandingPath,
        user.attribution?.firstReferrer
      ].join(" ").toLowerCase();
      if (!haystack.includes(filters.q)) return false;
    }
    return true;
  });
  const splitSheetDocs = docs.filter((doc) => doc.type === "split-sheet");
  const adminStats = {
    totalUsers: users.length,
    filteredUsers: filteredUsers.length,
    activeUsers: users.filter((user) => user.status === "active").length,
    paidUsers: users.filter((user) => planForUser(user).key !== "free").length,
    freeUsers: users.filter((user) => planForUser(user).key === "free").length,
    verifiedUsers: users.filter((user) => user.emailVerifiedAt).length,
    marketingSubscribers: contacts.filter((contact) => contact.marketingStatus === "subscribed").length,
    splitSheets: splitSheetDocs.length,
    pendingSignatures: splitSheetDocs.filter((doc) => doc.status === "pending-signatures").length,
    completedSplitSheets: splitSheetDocs.filter((doc) => doc.status === "completed").length,
    emailFailures: splitSheetDocs.filter((doc) => doc.emailIssues && doc.emailIssues.length).length,
    sourceBreakdown: groupRows(sourceMap),
    providerBreakdown: groupRows(providerMap),
    availableSources,
    filters
  };
  res.render("admin", {
    docs,
    users: filteredUsers,
    allUsers: users,
    contacts,
    complimentaryGrants,
    adminStats,
    planOptions: Object.values(PLAN_DEFINITIONS),
    planForUser,
    banner: req.query.banner || ""
  });
});

app.get("/admin/contacts.csv", adminLimiter, requireAdmin, async (req, res) => {
  const contacts = (await contactService.listContacts()).filter((contact) => contact.marketingStatus === "subscribed");
  const headers = ["email", "display_name", "marketing_status", "source", "consent_at", "created_at", "updated_at"];
  const rows = contacts.map((contact) => [
    contact.email,
    contact.displayName,
    contact.marketingStatus,
    contact.latestSource,
    contact.consentAt,
    contact.createdAt,
    contact.updatedAt
  ]);
  res.type("text/csv");
  res.setHeader("Content-Disposition", `attachment; filename="splitsheetstudio-subscribers-${new Date().toISOString().slice(0, 10)}.csv"`);
  return res.send([headers, ...rows].map((row) => row.map(csvCell).join(",")).join("\n"));
});

app.get("/admin/email-journeys", adminLimiter, requireAdmin, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.render("email-journeys", { mode: emailJourneyMode, enabled: emailJourneysEnabled,
    recipients: emailJourneyBetaRecipients, dayMinutes: emailJourneyDayMinutes,
    states: await emailJourneyService.betaStatus(), notice: String(req.query.notice || "") });
});
app.get("/admin/email-journeys/preview/:journey/:step", adminLimiter, requireAdmin, (req, res) => {
  if (!JOURNEYS.includes(req.params.journey) || !/^[0-5]$/.test(req.params.step)) return res.status(404).send("Preview not found");
  const email = journeyEmail({ journey: req.params.journey, step: Number(req.params.step),
    user: { email: emailJourneyBetaRecipients[0] || "preview@example.test", displayName: "Blak Marigold", planKey: ['creator', 'studio_pro'].includes(req.query.plan) ? req.query.plan : "free" },
    contact: { unsubscribeToken: "beta-preview" }, activity: { createdCount: 0, pluginDownloaded: req.query.downloaded === '1' }, baseUrl,
    invitation: require('./services/email-journey-content').betaInvitation(req.params.journey, Number(req.params.step), emailJourneyBetaRecipients[0] || "preview@example.test") });
  res.setHeader("Cache-Control", "no-store");
  res.send(email.html);
});
app.post("/admin/email-journeys/beta/:action", adminLimiter, requireAdmin, async (req, res) => {
  if (emailJourneyMode !== "beta" || !emailJourneysEnabled) return res.status(403).send("Enabled beta environment required");
  const journey = String(req.body.journey || "");
  if (!JOURNEYS.includes(journey)) return res.status(400).send("Invalid journey");
  try {
    if (req.params.action === "start") await emailJourneyService.startBeta({ email: req.body.email, journey });
    else if (req.params.action === "next") await emailJourneyService.advanceBeta(journey);
    else if (req.params.action === "preview") {
      const result = await emailJourneyService.sendBetaPreview({ email: req.body.email, journey, step: Number(req.body.step), planKey: req.body.plan || 'free', pluginDownloaded: req.body.downloaded === 'yes' });
      return res.redirect(`/admin/email-journeys?notice=${encodeURIComponent(result.ok ? 'Preview email accepted by the email provider.' : 'Preview delivery failed; check beta email configuration.')}`);
    }
    else return res.status(404).send("Unknown beta action");
    const result = await emailJourneyService.run(journey, { dryRun: false });
    return res.redirect(`/admin/email-journeys?notice=${encodeURIComponent(`${result.sent} beta email(s) sent; ${result.needsReview} need review.`)}`);
  } catch {
    return res.status(400).send("Beta action could not be completed. Check the recipient allowlist and delivery status.");
  }
});

app.post("/api/automations/onboarding/:journey/run", authenticatedApiLimiter, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!onboardingAutomationToken) return apiError(res, 404, "Onboarding automation is not configured.");
  if (!constantTimeEqual(bearerTokenFrom(req), onboardingAutomationToken)) return apiError(res, 401, "Onboarding automation token required.");
  if (!JOURNEYS.includes(req.params.journey)) return apiError(res, 400, "Unknown onboarding journey.");
  try {
    const result = await emailJourneyService.run(req.params.journey, { dryRun: req.body.dryRun !== false, limit: req.body.limit });
    return res.json({ ok: true, journey: req.params.journey, ...result });
  } catch {
    console.error("Onboarding automation run failed");
    return apiError(res, 500, "Onboarding automation run failed.");
  }
});

app.get("/api/admin/marketing-contacts", authenticatedApiLimiter, requireContactExportAuth, async (req, res) => {
  const requestedStatus = String(req.query.status || "subscribed").trim().toLowerCase();
  const allowedStatuses = new Set(["subscribed", "transactional_only", "unsubscribed", "all"]);
  const status = allowedStatuses.has(requestedStatus) ? requestedStatus : "subscribed";
  const contacts = (await contactService.listContacts())
    .filter((contact) => status === "all" || contact.marketingStatus === status)
    .map((contact) => ({
      email: contact.email,
      displayName: contact.displayName,
      marketingStatus: contact.marketingStatus,
      latestSource: contact.latestSource,
      consentAt: contact.consentAt,
      unsubscribedAt: contact.unsubscribedAt,
      createdAt: contact.createdAt,
      updatedAt: contact.updatedAt,
      unsubscribeUrl: `${baseUrl}/email-preferences/${contact.unsubscribeToken}`
    }));
  return res.json({
    ok: true,
    status,
    count: contacts.length,
    contacts
  });
});

app.post("/admin/users/:id/plan", adminLimiter, requireAdmin, async (req, res) => {
  const planKey = normalizePlanKey(req.body.planKey);
  const updated = await authService.updateUserPlan({
    userId: req.params.id,
    planKey
  });
  const banner = updated
    ? `${updated.email} moved to ${PLAN_DEFINITIONS[planKey].name}.`
    : "User not found.";
  const returnPath = String(req.get("referer") || "").includes(`/admin/users/${req.params.id}`)
    ? `/admin/users/${req.params.id}`
    : "/admin";
  res.redirect(`${returnPath}?banner=${encodeURIComponent(banner)}`);
});

app.post("/admin/complimentary-access", adminLimiter, requireAdmin, async (req, res) => {
  try {
    const planKey = normalizePlanKey(req.body.planKey || "studio_pro");
    const plan = PLAN_DEFINITIONS[planKey] && planKey !== "free" ? PLAN_DEFINITIONS[planKey] : PLAN_DEFINITIONS.studio_pro;
    const reason = ["plugin_review", "sponsorship", "partner", "manual"].includes(String(req.body.reason || ""))
      ? String(req.body.reason)
      : "sponsorship";
    const result = await authService.grantComplimentaryAccess({
      email: req.body.email,
      planKey: plan.key,
      reason,
      note: req.body.note,
      grantedBy: "admin"
    });
    const accountHint = result.user ? "Existing account updated now." : "Grant saved for when they sign up.";
    return res.redirect(`/admin?banner=${encodeURIComponent(`${result.grant.email} granted complimentary ${plan.name}. ${accountHint}`)}`);
  } catch (error) {
    return res.redirect(`/admin?banner=${encodeURIComponent(error.message || "Could not grant complimentary access.")}`);
  }
});

app.post("/admin/complimentary-access/revoke", adminLimiter, requireAdmin, async (req, res) => {
  try {
    const updated = await authService.revokeComplimentaryAccess({ email: req.body.email });
    const target = updated?.email || String(req.body.email || "").trim().toLowerCase();
    return res.redirect(`/admin?banner=${encodeURIComponent(`Complimentary access revoked for ${target}.`)}`);
  } catch (error) {
    return res.redirect(`/admin?banner=${encodeURIComponent(error.message || "Could not revoke complimentary access.")}`);
  }
});

app.get("/admin/users/:id", adminLimiter, requireAdmin, async (req, res) => {
  const user = await authService.getUserById(req.params.id);
  if (!user) return res.status(404).send("Not found");
  const splitSheets = (await listUserSplitSheets(user)).map((doc) => {
    const contributors = doc.payload?.contributors || [];
    const signedCount = contributors.filter((contributor) => contributor.signedAt).length;
    return {
      ...doc,
      signerStats: {
        total: contributors.length,
        signed: signedCount,
        pending: Math.max(0, contributors.length - signedCount)
      }
    };
  });
  res.render("admin-user-detail", {
    user,
    usage: await usageSummaryForUser(user),
    splitSheets,
    planOptions: Object.values(PLAN_DEFINITIONS),
    banner: req.query.banner || ""
  });
});

app.get("/admin/split/:id", adminLimiter, requireAdmin, async (req, res) => {
  const doc = await loadSubmission(req.params.id);
  if (!doc || doc.type !== "split-sheet") return res.status(404).send("Not found");

  const timeline = splitSignerTimeline(doc).map((row, index) => {
    const contributor = doc.payload?.contributors?.[index] || {};
    return {
      ...row,
      signerLink: contributor.signerToken ? `${baseUrl}/split-sheet/sign/${doc.id}/${contributor.signerToken}` : null
    };
  });
  const signerStats = {
    total: timeline.length,
    signed: timeline.filter((row) => row.signedAt).length,
    viewed: timeline.filter((row) => row.viewedAt).length,
    pending: timeline.filter((row) => !row.signedAt).length
  };

  res.render("admin-split-detail", {
    doc,
    timeline,
    signerStats,
    revisionUrl: doc.status === "completed" ? revisionUrlFor(doc) : null,
    banner: req.query.banner || ""
  });
});

app.post("/admin/split/:id/remind", adminLimiter, requireAdmin, async (req, res) => {
  const doc = await loadSubmission(req.params.id);
  if (!doc || doc.type !== "split-sheet") return res.status(404).send("Not found");

  const pending = (doc.payload?.contributors || []).filter((c) => c.signerToken && !c.signedAt);
  let sent = 0;
  for (const contributor of pending) {
    const result = await sendSplitInvite(doc, contributor, { reminder: true, renew: isPast(contributor.signerTokenExpiresAt) });
    if (result.ok) sent += 1;
  }
  doc.updatedAt = nowIso();
  doc.lastReminderRun = { at: nowIso(), sent, mode: "manual" };
  await saveSubmissionRow(doc);
  res.redirect(`/admin/split/${doc.id}?banner=${encodeURIComponent(`Reminder email run complete. Sent ${sent} reminder(s).`)}`);
});

app.post("/admin/split/:id/resend/:index", adminLimiter, requireAdmin, async (req, res) => {
  const doc = await loadSubmission(req.params.id);
  if (!doc || doc.type !== "split-sheet") return res.status(404).send("Not found");
  if (doc.status === "completed") return res.redirect(`/admin/split/${doc.id}?banner=${encodeURIComponent("Completed split sheets are locked.")}`);
  const contributorIndex = Number(req.params.index) - 1;
  const contributor = doc.payload?.contributors?.[contributorIndex];
  if (!contributor || contributor.signedAt) return res.redirect(`/admin/split/${doc.id}?banner=${encodeURIComponent("Contributor is unavailable or already signed.")}`);
  const result = await sendSplitInvite(doc, contributor, { reminder: true, renew: true });
  doc.updatedAt = nowIso();
  await saveSubmissionRow(doc);
  const banner = result.ok ? `A new secure link was sent to ${contributor.email}.` : `Resend failed: ${result.reason}`;
  res.redirect(`/admin/split/${doc.id}?banner=${encodeURIComponent(banner)}`);
});

app.post("/admin/split/:id/resend-final", adminLimiter, requireAdmin, async (req, res) => {
  const doc = await loadSubmission(req.params.id);
  if (!doc || doc.type !== "split-sheet") return res.status(404).send("Not found");
  if (doc.status !== "completed") {
    return res.redirect(`/admin/split/${doc.id}?banner=${encodeURIComponent("Only completed split sheets can resend the final packet.")}`);
  }
  const { emailResult, recipients } = await sendCompletedSplitSheetPacket(doc, {
    title: "Completed Split Sheet Copy",
    subjectPrefix: "Completed Split Sheet Copy",
    auditType: "completion-email-resent"
  });
  const banner = emailResult.ok
    ? `Final packet resent to ${recipients.length} recipient(s).`
    : `Final packet resend failed: ${emailResult.reason || "unknown_error"}`;
  res.redirect(`/admin/split/${doc.id}?banner=${encodeURIComponent(banner)}`);
});

app.get("/admin/doc/:id", adminLimiter, requireAdmin, async (req, res) => {
  const doc = await loadSubmission(req.params.id);
  if (!doc) return res.status(404).send("Not found");
  res.type("application/json").send(submissionStore.serializeSubmission(doc));
});

app.use((req, res) => {
  if (req.path.startsWith("/api/")) {
    return res.status(404).json({ ok: false, error: "Not found" });
  }
  return res.status(404).render("auth-message", {
    title: "Page not found",
    message: "That page is not available.",
    details: "Use the navigation or return to the app.",
    actionHref: isMarketingHost(req) ? "/" : baseUrl,
    actionLabel: "Go back",
    debugLink: null,
    supportEmail
  });
});

app.use((error, req, res, next) => {
  void next;
  console.error("Unhandled request error:", error.message || error);
  if (res.headersSent) return;
  if (req.path.startsWith("/api/")) {
    return res.status(500).json({ ok: false, error: "Unexpected server error" });
  }
  return res.status(500).render("auth-message", {
    title: "Server error",
    message: "Something went wrong while handling that request.",
    details: "The issue was logged. Try again or contact support if it continues.",
    actionHref: isMarketingHost(req) ? "/" : baseUrl,
    actionLabel: "Go back",
    debugLink: null,
    supportEmail
  });
});

if (require.main === module) {
  initializeRuntime()
    .then(() => {
      app.listen(PORT, HOST, () => console.log(`Split Sheet Studio running at ${baseUrl}`));
    })
    .catch((error) => {
      console.error("Startup failed:", error.message || error);
      process.exit(1);
    });
}

module.exports = app;

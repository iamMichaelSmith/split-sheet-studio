/**
 * Client IP behind Cloudflare Tunnel + Caddy (+ optional extra hop).
 * Prefer CF-Connecting-IP when trust proxy is enabled; otherwise use Express req.ip
 * after trust proxy hops are configured. Never trust raw X-Forwarded-For from the socket peer alone.
 */

function trustProxyHops(environment = process.env) {
  const raw = String(environment.TRUST_PROXY_HOPS || "").trim();
  if (/^\d+$/.test(raw)) return Math.max(0, Number(raw));
  // Cloudflare Tunnel → Caddy → Node is two hops in the production compose stack.
  if (String(environment.TRUST_PROXY || "").toLowerCase() === "true") return 2;
  return 0;
}

function firstForwardedIp(value) {
  return String(value || "").split(",")[0].trim();
}

function trustedClientIp(req, { trustProxy = false, environment = process.env } = {}) {
  if (!trustProxy) {
    return String(req.socket?.remoteAddress || "").trim();
  }
  const cf = String(req.headers["cf-connecting-ip"] || "").trim();
  if (cf && !cf.includes(",")) return cf;
  // Express populates req.ip from X-Forwarded-For using trust proxy hop count.
  if (req.ip) return String(req.ip).trim();
  return firstForwardedIp(req.headers["x-forwarded-for"]) || String(req.socket?.remoteAddress || "").trim();
}

function clientIpKey(req, options = {}) {
  return trustedClientIp(req, options).toLowerCase() || "unknown";
}

module.exports = {
  clientIpKey,
  firstForwardedIp,
  trustProxyHops,
  trustedClientIp
};

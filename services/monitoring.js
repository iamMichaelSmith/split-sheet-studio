/**
 * Optional monitoring hook. Off unless MONITORING_WEBHOOK_URL is configured.
 * Never logs secrets, tokens, or raw PDF/signature payloads.
 */
function createMonitoring({ environment = process.env, fetchImpl = fetch } = {}) {
  const webhookUrl = String(environment.MONITORING_WEBHOOK_URL || "").trim();
  const enabled = Boolean(webhookUrl);

  async function report(event, details = {}) {
    const payload = {
      event: String(event || "app_event"),
      at: new Date().toISOString(),
      release: String(environment.APP_BUILD_COMMIT || environment.APP_RELEASE_ID || "development"),
      details: sanitize(details)
    };
    console.error(JSON.stringify({ ...payload, channel: "structured_error" }));
    if (!enabled) return { ok: true, skipped: true, reason: "monitoring_disabled" };
    try {
      const response = await fetchImpl(webhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload)
      });
      return { ok: response.ok, status: response.status };
    } catch (error) {
      console.error(JSON.stringify({
        event: "monitoring_webhook_failed",
        at: new Date().toISOString(),
        message: error.message || String(error)
      }));
      return { ok: false, reason: "webhook_failed" };
    }
  }

  function sanitize(value, depth = 0) {
    if (depth > 4) return "[truncated]";
    if (value == null) return value;
    if (typeof value === "string") {
      if (/data:image\//i.test(value) || value.length > 500) return "[redacted]";
      if (/(token|password|secret|authorization)/i.test(value)) return "[redacted]";
      return value;
    }
    if (typeof value !== "object") return value;
    if (Array.isArray(value)) return value.slice(0, 20).map((item) => sanitize(item, depth + 1));
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (/(token|password|secret|authorization|signatureData|cookie)/i.test(key)) {
        out[key] = "[redacted]";
      } else {
        out[key] = sanitize(item, depth + 1);
      }
    }
    return out;
  }

  return { enabled, report };
}

module.exports = {
  createMonitoring
};

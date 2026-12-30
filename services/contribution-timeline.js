/**
 * Contribution timeline notes recorded during a DAW session.
 * Record-only: never used to compute or set ownership percentages.
 */

const MAX_ENTRIES = 64;
const MAX_FIELD_LENGTH = 240;

function contributionTimelineEnabled(env = process.env) {
  return String(env.CONTRIBUTION_TIMELINE_ENABLED || "false").toLowerCase() === "true";
}

function clampText(value, max = MAX_FIELD_LENGTH) {
  return String(value ?? "").trim().slice(0, max);
}

function normalizeContributionEntry(raw = {}) {
  const sessionTime = clampText(raw.sessionTime ?? raw.time ?? raw.timestamp ?? "");
  const contributor = clampText(raw.contributor ?? raw.name ?? raw.role ?? "");
  const description = clampText(raw.description ?? raw.contribution ?? raw.note ?? "");
  if (!sessionTime && !contributor && !description) return null;
  return {
    sessionTime: sessionTime || "—",
    contributor: contributor || "Unnamed",
    description: description || "Contribution noted"
  };
}

function pickArray(input, key) {
  if (!input || typeof input !== "object") return [];
  const value = input[key];
  if (Array.isArray(value)) return value;
  if (value === undefined || value === null || value === "") return [];
  return [value];
}

function parseContributionTimelineFromFlatFields(input = {}) {
  const times = pickArray(input, "contributionSessionTime");
  const contributors = pickArray(input, "contributionContributor");
  const descriptions = pickArray(input, "contributionDescription");
  const count = Math.max(times.length, contributors.length, descriptions.length);
  const entries = [];
  for (let index = 0; index < count; index += 1) {
    const entry = normalizeContributionEntry({
      sessionTime: times[index],
      contributor: contributors[index],
      description: descriptions[index]
    });
    if (entry) entries.push(entry);
  }
  return entries;
}

function normalizeContributionTimeline(input) {
  if (input == null) return [];

  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed) return [];
    try {
      return normalizeContributionTimeline(JSON.parse(trimmed));
    } catch {
      return [];
    }
  }

  if (Array.isArray(input)) {
    return input
      .map(normalizeContributionEntry)
      .filter(Boolean)
      .slice(0, MAX_ENTRIES);
  }

  if (typeof input === "object") {
    if (Array.isArray(input.contributionTimeline)) {
      return normalizeContributionTimeline(input.contributionTimeline);
    }
    if (Array.isArray(input.entries)) {
      return normalizeContributionTimeline(input.entries);
    }
    const fromFlat = parseContributionTimelineFromFlatFields(input);
    if (fromFlat.length) return fromFlat.slice(0, MAX_ENTRIES);
  }

  return [];
}

function attachContributionTimeline(payload, input, { enabled = contributionTimelineEnabled() } = {}) {
  const next = { ...(payload || {}) };
  const entries = normalizeContributionTimeline(input);
  if (entries.length) {
    next.contributionTimeline = entries;
  } else if (!enabled && Array.isArray(next.contributionTimeline)) {
    // Keep previously stored notes when the feature flag is off.
  } else if (!entries.length) {
    delete next.contributionTimeline;
  }
  return next;
}

function contributionTimelineFromPayload(payload) {
  return normalizeContributionTimeline(payload?.contributionTimeline);
}

function contributionTimelineDisclaimer() {
  return "Session contribution notes are a memory aid only. They do not set ownership percentages.";
}

function appendContributionTimelinePdfSection(pdf, payload, {
  drawSectionHeading,
  ensurePdfSpace,
  safeText
}) {
  const entries = contributionTimelineFromPayload(payload);
  if (!entries.length) return false;

  drawSectionHeading(pdf, "Contribution Timeline");
  ensurePdfSpace(pdf, 28 + entries.length * 16);
  pdf.fillColor("#555555").fontSize(8).text(contributionTimelineDisclaimer(), {
    width: pdf.page.width - pdf.page.margins.left - pdf.page.margins.right
  });
  pdf.moveDown(0.4);
  for (const entry of entries) {
    ensurePdfSpace(pdf, 18);
    pdf.fillColor("#111111").fontSize(9).text(
      `${safeText(entry.sessionTime)}  ·  ${safeText(entry.contributor)}  —  ${safeText(entry.description)}`,
      {
        width: pdf.page.width - pdf.page.margins.left - pdf.page.margins.right
      }
    );
    pdf.moveDown(0.15);
  }
  pdf.moveDown(0.4);
  return true;
}

module.exports = {
  MAX_ENTRIES,
  MAX_FIELD_LENGTH,
  appendContributionTimelinePdfSection,
  attachContributionTimeline,
  contributionTimelineDisclaimer,
  contributionTimelineEnabled,
  contributionTimelineFromPayload,
  normalizeContributionEntry,
  normalizeContributionTimeline,
  parseContributionTimelineFromFlatFields
};

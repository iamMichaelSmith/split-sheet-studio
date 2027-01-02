/**
 * PRO / MLC registration helpers for completed composition splits.
 *
 * MLC bulk-work column names below are aligned to The MLC public help article
 * "How do I complete the Bulk Work document?" (help.themlc.com, retrieved 2027-01-02).
 * That article documents required/dependent fields by letter (A Work Title, G Writer Name,
 * J Writer Role Code, M Publisher IPI Number, O/P Administrator, Q Collection Share,
 * R/S Recording Title/Artist). The official .xlsx template is member-portal-only, so
 * exports are labeled "MLC-ready data" (not an official MLC template file).
 *
 * Master / sound-recording shares are intentionally excluded from PRO and MLC output.
 */

const KNOWN_PROS = [
  "ASCAP",
  "BMI",
  "SESAC",
  "GMR",
  "SOCAN",
  "PRS"
];

const ASCAP_STYLE_PROS = new Set(["ASCAP", "SESAC", "GMR", "SOCAN", "PRS"]);
const BMI_STYLE_PROS = new Set(["BMI"]);

function normalizePro(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  const upper = raw.toUpperCase();
  const match = KNOWN_PROS.find((pro) => upper === pro || upper.includes(pro));
  return match || raw;
}

function proGroupKey(pro) {
  const normalized = normalizePro(pro);
  if (!normalized) return "Unspecified PRO";
  if (KNOWN_PROS.includes(normalized)) return normalized;
  return "Other";
}

function shareNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : 0;
}

/**
 * Stored writer/publisher shares already use the studio 100% convention
 * (each bucket totals 100 across contributors). ASCAP-style societies report
 * those same composition shares. BMI-style reporting keeps writer and publisher
 * on separate 100% scales, which together read as a 200% picture of the work.
 */
function ascapStyleShares(contributor) {
  return {
    scale: "100%",
    scaleLabel: "ASCAP-style 100% scale (writer and publisher shares of the whole composition)",
    writerShare: shareNumber(contributor.writerShare),
    publisherShare: shareNumber(contributor.publisherShare)
  };
}

function bmiStyleShares(contributor) {
  return {
    scale: "200%",
    scaleLabel: "BMI-style 200% scale (writer 100% + publisher 100%)",
    writerShare: shareNumber(contributor.writerShare),
    publisherShare: shareNumber(contributor.publisherShare)
  };
}

function societySharesForPro(pro, contributor) {
  const key = normalizePro(pro).toUpperCase();
  if (BMI_STYLE_PROS.has(key)) return bmiStyleShares(contributor);
  if (ASCAP_STYLE_PROS.has(key) || !key) return ascapStyleShares(contributor);
  // Generic / other societies: show ASCAP-style 100% with a note.
  return ascapStyleShares(contributor);
}

function mapWriterRoleCode(role) {
  const value = String(role || "").trim().toLowerCase();
  if (!value) return "CA";
  if (/\blyric/.test(value) || /\bauthor\b/.test(value)) return "A";
  if (/\barrang/.test(value)) return "AR";
  if (/\badapt/.test(value)) return "AD";
  if (/\btranslat/.test(value)) return "TR";
  if (/\bcomposer\b/.test(value) && !/\bauthor\b|\blyric|\bwriter\b/.test(value)) return "C";
  if (/\bproducer\b|\bengineer\b|\bincome\b/.test(value)) return "PA";
  return "CA";
}

function missingRegistrationFlags(doc, contributor) {
  const flags = [];
  const payload = doc?.payload || {};
  if (!String(contributor?.ipi || "").trim()) {
    flags.push("Writer IPI/CAE missing — add before registering.");
  }
  if (!String(contributor?.pro || "").trim()) {
    flags.push("Writer PRO missing — add before registering.");
  }
  if (shareNumber(contributor?.publisherShare) > 0 && !String(contributor?.publisherName || "").trim()) {
    flags.push("Publisher name missing for a publisher share — add before registering.");
  }
  if (shareNumber(contributor?.publisherShare) > 0 && !String(contributor?.publisherIpi || "").trim()) {
    flags.push("Publisher IPI missing for a publisher share — add before registering.");
  }
  if (!String(payload.iswc || "").trim()) {
    flags.push("ISWC not set yet — add before registering if your PRO/The MLC requires it.");
  }
  return flags;
}

function compositionContributors(doc) {
  const rightsScope = String(doc?.payload?.rightsScope || "composition");
  if (rightsScope === "master") return [];
  return Array.isArray(doc?.payload?.contributors) ? doc.payload.contributors : [];
}

function buildRegistrationSummary(doc) {
  const payload = doc?.payload || {};
  const contributors = compositionContributors(doc);
  const groups = new Map();

  for (const contributor of contributors) {
    const pro = normalizePro(contributor.pro);
    const groupKey = proGroupKey(pro);
    if (!groups.has(groupKey)) {
      groups.set(groupKey, {
        pro: groupKey,
        societyNote: societySharesForPro(pro || groupKey, { writerShare: 0, publisherShare: 0 }).scaleLabel,
        writers: []
      });
    }
    const shares = societySharesForPro(pro || groupKey, contributor);
    groups.get(groupKey).writers.push({
      legalName: String(contributor.legalName || "").trim(),
      role: String(contributor.role || "").trim(),
      ipi: String(contributor.ipi || "").trim(),
      pro: pro || "Unspecified",
      writerShare: shares.writerShare,
      publisherName: String(contributor.publisherName || "").trim(),
      publisherIpi: String(contributor.publisherIpi || "").trim(),
      publisherShare: shares.publisherShare,
      scale: shares.scale,
      scaleLabel: shares.scaleLabel,
      missing: missingRegistrationFlags(doc, contributor)
    });
  }

  const orderedKeys = [
    ...KNOWN_PROS.filter((pro) => groups.has(pro)),
    ...[...groups.keys()].filter((key) => !KNOWN_PROS.includes(key)).sort()
  ];

  const sections = orderedKeys.map((key) => {
    const group = groups.get(key);
    const plainText = formatProSectionPlainText({
      songTitle: payload.songTitle || "",
      iswc: payload.iswc || "",
      isrc: payload.isrc || "",
      pro: group.pro,
      societyNote: group.societyNote,
      writers: group.writers
    });
    return { ...group, plainText };
  });

  const allMissing = sections.flatMap((section) =>
    section.writers.flatMap((writer) =>
      writer.missing.map((message) => `${writer.legalName || "Writer"}: ${message}`)
    )
  );

  return {
    songTitle: payload.songTitle || "",
    iswc: payload.iswc || "",
    isrc: payload.isrc || "",
    rightsScope: payload.rightsScope || "composition",
    disclaimer:
      "Not legal advice. Verify names, IPIs, ISWC/ISRC, and shares with your PRO and The MLC before submitting registrations. Master/sound-recording splits are excluded here — handle those with your label, distributor, or SoundExchange separately.",
    helpLine:
      "Share assumption: studio sheets store writer and publisher ownership each totaling 100%. ASCAP-style societies use that 100% composition picture; BMI-style reporting shows the same numbers on separate writer and publisher 100% scales (200% combined).",
    masterNote:
      "Master shares are not composition data and are omitted from PRO and MLC-ready exports.",
    sections,
    missingHints: [...new Set(allMissing)],
    empty: sections.length === 0
  };
}

function formatProSectionPlainText({ songTitle, iswc, isrc, pro, societyNote, writers }) {
  const lines = [
    `PRO: ${pro}`,
    `Song title: ${songTitle || "(untitled)"}`,
    `ISWC: ${iswc || "(not set)"}`,
    `ISRC: ${isrc || "(not set)"}`,
    `Share scale: ${societyNote}`,
    ""
  ];
  writers.forEach((writer, index) => {
    lines.push(`Writer ${index + 1}: ${writer.legalName || "(missing name)"}`);
    lines.push(`  Role: ${writer.role || "(missing)"}`);
    lines.push(`  IPI/CAE: ${writer.ipi || "(missing)"}`);
    lines.push(`  PRO: ${writer.pro}`);
    lines.push(`  Writer share (${writer.scale}): ${writer.writerShare}%`);
    lines.push(`  Publisher: ${writer.publisherName || "(missing)"}`);
    lines.push(`  Publisher IPI: ${writer.publisherIpi || "(missing)"}`);
    lines.push(`  Publisher share (${writer.scale}): ${writer.publisherShare}%`);
    if (writer.missing.length) {
      lines.push(`  Needs attention: ${writer.missing.join(" ")}`);
    }
    lines.push("");
  });
  return lines.join("\n").trim() + "\n";
}

function buildRegistrationCsvRows(doc) {
  const summary = buildRegistrationSummary(doc);
  const rows = [];
  for (const section of summary.sections) {
    for (const writer of section.writers) {
      rows.push({
        songTitle: summary.songTitle,
        iswc: summary.iswc,
        isrc: summary.isrc,
        proGroup: section.pro,
        legalName: writer.legalName,
        role: writer.role,
        writerIpi: writer.ipi,
        writerPro: writer.pro,
        writerSharePercent: writer.writerShare,
        publisherName: writer.publisherName,
        publisherIpi: writer.publisherIpi,
        publisherSharePercent: writer.publisherShare,
        shareScale: writer.scale,
        missingFlags: writer.missing.join(" | ")
      });
    }
  }
  return rows;
}

const REGISTRATION_CSV_HEADERS = [
  "Song Title",
  "ISWC",
  "ISRC",
  "PRO Group",
  "Writer Legal Name",
  "Role",
  "Writer IPI/CAE",
  "Writer PRO",
  "Writer Share %",
  "Publisher Name",
  "Publisher IPI",
  "Publisher Share %",
  "Share Scale",
  "Missing Flags"
];

function registrationCsvMatrix(doc) {
  const rows = buildRegistrationCsvRows(doc).map((row) => [
    row.songTitle,
    row.iswc,
    row.isrc,
    row.proGroup,
    row.legalName,
    row.role,
    row.writerIpi,
    row.writerPro,
    row.writerSharePercent,
    row.publisherName,
    row.publisherIpi,
    row.publisherSharePercent,
    row.shareScale,
    row.missingFlags
  ]);
  return [REGISTRATION_CSV_HEADERS, ...rows];
}

/**
 * MLC-ready rows. Headers use descriptive names mapped from the public MLC bulk
 * help article column letters (not a verbatim official template download).
 */
const MLC_READY_HEADERS = [
  "Work Title (A)",
  "ISWC",
  "AKA Title (E)",
  "AKA Title Type Code (F)",
  "Writer Name (G)",
  "Writer IPI Number",
  "Writer PRO",
  "Writer Role Code (J)",
  "Publisher Name",
  "Publisher IPI Number (M)",
  "Administrator Name (O)",
  "Administrator IPI Number (P)",
  "Collection Share (Q)",
  "Recording Title (R)",
  "Recording Artist (S)",
  "ISRC",
  "Source Sheet Id",
  "Completed At"
];

function buildMlcReadyRows(docs) {
  const rows = [];
  for (const doc of docs) {
    const payload = doc?.payload || {};
    const contributors = compositionContributors(doc);
    let firstWriter = true;
    for (const contributor of contributors) {
      const collectionShare = shareNumber(contributor.publisherShare);
      if (collectionShare <= 0 && shareNumber(contributor.writerShare) <= 0) continue;
      rows.push([
        firstWriter ? (payload.songTitle || "") : "",
        firstWriter ? (payload.iswc || "") : "",
        firstWriter ? (payload.alternateTitle || "") : "",
        firstWriter && payload.alternateTitle ? "AT" : "",
        String(contributor.legalName || "").trim(),
        String(contributor.ipi || "").trim(),
        normalizePro(contributor.pro),
        mapWriterRoleCode(contributor.role),
        String(contributor.publisherName || "").trim(),
        String(contributor.publisherIpi || "").trim(),
        "",
        "",
        collectionShare > 0 ? collectionShare : shareNumber(contributor.writerShare),
        firstWriter && payload.isrc ? (payload.songTitle || "") : "",
        firstWriter && payload.isrc ? "" : "",
        firstWriter ? (payload.isrc || "") : "",
        doc.id || "",
        doc.updatedAt || doc.createdAt || ""
      ]);
      firstWriter = false;
    }
  }
  return [MLC_READY_HEADERS, ...rows];
}

function filterCompletedOwnedSheets(docs, { from = null, to = null } = {}) {
  const fromMs = from ? Date.parse(from) : null;
  const toMs = to ? Date.parse(to) : null;
  return (docs || []).filter((doc) => {
    if (String(doc.status || "").toLowerCase() !== "completed") return false;
    if (String(doc.payload?.rightsScope || "") === "master") return false;
    const stamp = Date.parse(doc.updatedAt || doc.createdAt || "");
    if (Number.isFinite(fromMs) && !(stamp >= fromMs)) return false;
    if (Number.isFinite(toMs) && !(stamp <= toMs)) return false;
    return true;
  });
}

function mlcBulkExportEnabled(planKey) {
  const key = String(planKey || "").trim().toLowerCase();
  return key === "creator" || key === "studio_pro";
}

module.exports = {
  ASCAP_STYLE_PROS,
  BMI_STYLE_PROS,
  KNOWN_PROS,
  MLC_READY_HEADERS,
  REGISTRATION_CSV_HEADERS,
  ascapStyleShares,
  bmiStyleShares,
  buildMlcReadyRows,
  buildRegistrationCsvRows,
  buildRegistrationSummary,
  filterCompletedOwnedSheets,
  formatProSectionPlainText,
  mapWriterRoleCode,
  missingRegistrationFlags,
  mlcBulkExportEnabled,
  normalizePro,
  registrationCsvMatrix,
  societySharesForPro
};

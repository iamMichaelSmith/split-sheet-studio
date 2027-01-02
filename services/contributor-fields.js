/**
 * One-tap contributor field choices for create / remote / QR forms and PDF labels.
 */

const PRO_OPTIONS = [
  { value: "", label: "Select PRO", disabled: true },
  { value: "None", label: "Not registered with a PRO", hint: "Performance Rights Organization (ASCAP, BMI, SESAC, etc.). Choose this if you have not joined one yet." },
  { value: "ASCAP", label: "ASCAP" },
  { value: "BMI", label: "BMI" },
  { value: "SESAC", label: "SESAC" },
  { value: "GMR", label: "GMR" },
  { value: "Other", label: "Other / outside the U.S." }
];

const IPI_OPTIONS = [
  { value: "", label: "Select IPI status", disabled: true },
  { value: "Pending", label: "IPI pending / not assigned yet", hint: "IPI/CAE is the number your PRO assigns. Use Pending until you have it." },
  { value: "Entered", label: "I will enter my IPI number" }
];

const PUBLISHER_OPTIONS = [
  { value: "", label: "Select publisher status", disabled: true },
  { value: "Self-published", label: "Self-published", hint: "You control your own publishing share." },
  { value: "No publisher", label: "No publisher / not administering publishing yet" },
  { value: "Named", label: "Named publisher (enter below)" }
];

const PRO_KNOWN = new Set(["None", "ASCAP", "BMI", "SESAC", "GMR"]);

function inferProMode(pro) {
  const text = String(pro || "").trim();
  if (!text) return "";
  if (/^(none|n\/a|na|not registered|no pro|unaffiliated)$/i.test(text)) return "None";
  if (PRO_KNOWN.has(text)) return text;
  return "Other";
}

function inferIpiMode(ipi) {
  const text = String(ipi || "").trim();
  if (!text) return "";
  if (/^(pending|n\/a|na|none|tbd)$/i.test(text)) return "Pending";
  return "Entered";
}

function inferPublisherMode(publisherName) {
  const text = String(publisherName || "").trim();
  if (!text) return "";
  if (/^(self[-\s]?published|self)$/i.test(text)) return "Self-published";
  if (/^(no publisher|none|n\/a|na)$/i.test(text)) return "No publisher";
  return "Named";
}

/**
 * Resolve select modes for create/sign forms from stored contributor values.
 * When fields are required and optional check-in values were left blank,
 * default IPI to Pending and publisher to Self-published so the signer can
 * submit without re-picking dropdowns.
 */
function choiceModesFromContributor(contributor = {}, { fieldsRequired = true } = {}) {
  const proMode = String(contributor.proMode || "").trim() || inferProMode(contributor.pro);
  const ipiMode = String(contributor.ipiMode || "").trim() || inferIpiMode(contributor.ipi)
    || (fieldsRequired ? "Pending" : "");
  const publisherMode = String(contributor.publisherMode || "").trim() || inferPublisherMode(contributor.publisherName)
    || (fieldsRequired ? "Self-published" : "");
  return {
    proMode: proMode || (fieldsRequired ? "" : ""),
    ipiMode,
    publisherMode,
    proOther: proMode === "Other" ? String(contributor.proOther || contributor.pro || "").trim() : ""
  };
}

function normalizePro(value) {
  const text = String(value || "").trim();
  if (!text) return "";
  if (/^(none|n\/a|na|not registered|no pro)$/i.test(text)) return "None";
  return text;
}

function normalizeIpi(value, mode = "") {
  const text = String(value || "").trim();
  if (/^(pending|n\/a|na|none|tbd)$/i.test(text) || mode === "Pending") return "Pending";
  return text;
}

function normalizePublisherName(value, mode = "") {
  const text = String(value || "").trim();
  if (mode === "Self-published" || /^(self[-\s]?published|self)$/i.test(text)) return "Self-published";
  if (mode === "No publisher" || /^(no publisher|none|n\/a|na)$/i.test(text)) return "No publisher";
  return text;
}

function normalizePublisherIpi(value, publisherName = "") {
  const text = String(value || "").trim();
  if (/^(pending|n\/a|na|none)$/i.test(text)) return "N/A";
  if (!text && /^(self-published|no publisher)$/i.test(publisherName)) return "N/A";
  return text || "N/A";
}

function pdfFieldLabel(kind, value) {
  const text = String(value || "").trim();
  if (kind === "pro") {
    if (/^none$/i.test(text)) return "Not registered with a PRO";
    return text || "—";
  }
  if (kind === "ipi") {
    if (/^pending$/i.test(text)) return "Pending";
    return text || "—";
  }
  if (kind === "publisher") {
    if (/^self-published$/i.test(text)) return "Self-published";
    if (/^no publisher$/i.test(text)) return "No publisher";
    return text || "—";
  }
  if (kind === "publisherIpi") {
    if (/^(n\/a|na|none|pending)$/i.test(text)) return "N/A";
    return text || "—";
  }
  return text || "—";
}

function applyContributorFieldChoices(input = {}) {
  const proMode = String(input.proMode || input.pro || "").trim();
  const ipiMode = String(input.ipiMode || "").trim();
  const publisherMode = String(input.publisherMode || "").trim();
  const pro = normalizePro(proMode === "Other" ? (input.proOther || input.pro) : (input.pro || proMode));
  let ipi = normalizeIpi(input.ipi, ipiMode || undefined);
  if (ipiMode === "Pending") ipi = "Pending";
  if (ipiMode === "Entered" && !String(input.ipi || "").trim()) {
    const error = new Error("Enter your IPI number, or choose IPI pending.");
    error.statusCode = 400;
    error.details = { field: "ipi" };
    throw error;
  }
  let publisherName = normalizePublisherName(input.publisherName, publisherMode || undefined);
  if (publisherMode === "Self-published") publisherName = "Self-published";
  if (publisherMode === "No publisher") publisherName = "No publisher";
  if (publisherMode === "Named" && !String(input.publisherName || "").trim()) {
    const error = new Error("Enter the publisher name, or choose self-published / no publisher.");
    error.statusCode = 400;
    error.details = { field: "publisherName" };
    throw error;
  }
  const publisherIpi = normalizePublisherIpi(input.publisherIpi, publisherName);
  return { pro, ipi, publisherName, publisherIpi };
}

module.exports = {
  PRO_OPTIONS,
  IPI_OPTIONS,
  PUBLISHER_OPTIONS,
  applyContributorFieldChoices,
  choiceModesFromContributor,
  inferIpiMode,
  inferProMode,
  inferPublisherMode,
  normalizeIpi,
  normalizePro,
  normalizePublisherIpi,
  normalizePublisherName,
  pdfFieldLabel
};

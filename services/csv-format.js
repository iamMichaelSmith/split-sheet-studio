/**
 * CSV cell formatting for downloads (registration / MLC-ready exports).
 * Neutralizes spreadsheet formula injection per OWASP guidance by prefixing
 * cells that start with =, +, -, @, tab, or carriage return with a single quote.
 */

function csvCell(value) {
  let text = String(value ?? "");
  if (/^[=+\-@\t\r]/.test(text)) {
    text = `'${text}`;
  }
  return `"${text.replace(/"/g, '""')}"`;
}

module.exports = {
  csvCell
};

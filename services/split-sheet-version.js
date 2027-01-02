function splitSheetVersionNumber(payload) {
  const version = Number(payload?.version);
  if (!Number.isFinite(version) || version < 1) return null;
  return Math.trunc(version);
}

function splitSheetVersionSuffix(payload) {
  const version = splitSheetVersionNumber(payload);
  return version ? ` (v${version})` : "";
}

function splitSheetSongLabel(songTitle, payload) {
  const title = String(songTitle || payload?.songTitle || "").trim() || "Untitled song";
  return `Song: ${title}${splitSheetVersionSuffix(payload)}`;
}

module.exports = {
  splitSheetSongLabel,
  splitSheetVersionNumber,
  splitSheetVersionSuffix
};

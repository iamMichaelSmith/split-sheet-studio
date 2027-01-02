const test = require("node:test");
const assert = require("node:assert/strict");
const { csvCell } = require("../services/csv-format");

test("csvCell quotes ordinary values and escapes embedded quotes", () => {
  assert.equal(csvCell("Ada Writer"), '"Ada Writer"');
  assert.equal(csvCell('Say "hello"'), '"Say ""hello"""');
  assert.equal(csvCell(""), '""');
  assert.equal(csvCell(null), '""');
  assert.equal(csvCell(50), '"50"');
});

test("csvCell prefixes formula-injection leaders with a single quote", () => {
  assert.equal(csvCell("=CMD()"), `"'=CMD()"`);
  assert.equal(csvCell("+1234"), `"'+1234"`);
  assert.equal(csvCell("-1+1"), `"'-1+1"`);
  assert.equal(csvCell("@SUM(A1)"), `"'@SUM(A1)"`);
  assert.equal(csvCell("\tTAB"), `"'\tTAB"`);
  assert.equal(csvCell("\rCR"), `"'\rCR"`);
});

test("csvCell leaves safe leading characters alone", () => {
  assert.equal(csvCell("ASCAP"), '"ASCAP"');
  assert.equal(csvCell("  spaced"), '"  spaced"');
  assert.equal(csvCell("Song (Title)"), '"Song (Title)"');
});

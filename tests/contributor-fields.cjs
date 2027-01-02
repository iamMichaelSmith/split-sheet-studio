const test = require("node:test");
const assert = require("node:assert/strict");
const {
  choiceModesFromContributor,
  inferIpiMode,
  inferProMode,
  inferPublisherMode
} = require("../services/contributor-fields");

test("infer modes from check-in stored values", () => {
  assert.equal(inferProMode("ASCAP"), "ASCAP");
  assert.equal(inferProMode("SOCAN"), "Other");
  assert.equal(inferIpiMode("123456"), "Entered");
  assert.equal(inferIpiMode(""), "");
  assert.equal(inferPublisherMode("Ada Pub LLC"), "Named");
  assert.equal(inferPublisherMode(""), "");
});

test("choiceModesFromContributor prefills check-in values and defaults blanks when required", () => {
  const filled = choiceModesFromContributor({
    pro: "ASCAP",
    ipi: "123456",
    publisherName: "Ada Pub",
    publisherIpi: "00999"
  });
  assert.equal(filled.proMode, "ASCAP");
  assert.equal(filled.ipiMode, "Entered");
  assert.equal(filled.publisherMode, "Named");

  const blanks = choiceModesFromContributor({ pro: "BMI" }, { fieldsRequired: true });
  assert.equal(blanks.proMode, "BMI");
  assert.equal(blanks.ipiMode, "Pending");
  assert.equal(blanks.publisherMode, "Self-published");
});

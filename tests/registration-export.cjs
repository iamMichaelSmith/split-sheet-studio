const assert = require("node:assert/strict");
const test = require("node:test");
const {
  ascapStyleShares,
  bmiStyleShares,
  buildMlcReadyRows,
  buildRegistrationSummary,
  filterCompletedOwnedSheets,
  mapWriterRoleCode,
  missingRegistrationFlags,
  mlcBulkExportEnabled,
  registrationCsvMatrix,
  societySharesForPro
} = require("../services/registration-export-service");

function sampleDoc(overrides = {}) {
  return {
    id: "sheet-1",
    status: "completed",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-02T00:00:00.000Z",
    payload: {
      songTitle: "Midnight Wire",
      iswc: "T-123.456.789-0",
      isrc: "USRC17607839",
      rightsScope: "composition-and-master",
      contributors: [
        {
          legalName: "Ada Writer",
          role: "songwriter",
          pro: "ASCAP",
          ipi: "123456789",
          publisherName: "Ada Songs",
          publisherIpi: "987654321",
          writerShare: 50,
          publisherShare: 50,
          masterShare: 40
        },
        {
          legalName: "Bea Maker",
          role: "producer",
          pro: "BMI",
          ipi: "",
          publisherName: "",
          publisherIpi: "",
          writerShare: 50,
          publisherShare: 50,
          masterShare: 60
        }
      ],
      ...overrides.payload
    },
    ...overrides
  };
}

test("ASCAP-style shares stay on 100% composition scale", () => {
  const shares = ascapStyleShares({ writerShare: 25, publisherShare: 25 });
  assert.equal(shares.scale, "100%");
  assert.equal(shares.writerShare, 25);
  assert.equal(shares.publisherShare, 25);
});

test("BMI-style shares use 200% dual-scale labeling with same stored percents", () => {
  const shares = bmiStyleShares({ writerShare: 25, publisherShare: 25 });
  assert.equal(shares.scale, "200%");
  assert.match(shares.scaleLabel, /200%/);
  assert.equal(shares.writerShare, 25);
  assert.equal(shares.publisherShare, 25);
  assert.equal(societySharesForPro("BMI", { writerShare: 10, publisherShare: 10 }).scale, "200%");
  assert.equal(societySharesForPro("ASCAP", { writerShare: 10, publisherShare: 10 }).scale, "100%");
});

test("missing registration flags call out IPI PRO publisher and ISWC gaps", () => {
  const doc = sampleDoc({
    payload: {
      songTitle: "Gap Song",
      iswc: "",
      isrc: "",
      rightsScope: "composition",
      contributors: [{
        legalName: "No Meta",
        role: "writer",
        pro: "",
        ipi: "",
        publisherName: "",
        publisherIpi: "",
        writerShare: 100,
        publisherShare: 100
      }]
    }
  });
  const flags = missingRegistrationFlags(doc, doc.payload.contributors[0]);
  assert.ok(flags.some((f) => /IPI/i.test(f)));
  assert.ok(flags.some((f) => /PRO/i.test(f)));
  assert.ok(flags.some((f) => /Publisher name/i.test(f)));
  assert.ok(flags.some((f) => /ISWC/i.test(f)));
});

test("registration summary groups by PRO and excludes master-only guidance in copy sections", () => {
  const summary = buildRegistrationSummary(sampleDoc());
  assert.equal(summary.sections.length, 2);
  const ascap = summary.sections.find((s) => s.pro === "ASCAP");
  const bmi = summary.sections.find((s) => s.pro === "BMI");
  assert.ok(ascap);
  assert.ok(bmi);
  assert.match(ascap.plainText, /Ada Writer/);
  assert.match(bmi.plainText, /Bea Maker/);
  assert.match(summary.disclaimer, /Not legal advice/i);
  assert.match(summary.masterNote, /Master shares/i);
  assert.ok(bmi.writers[0].missing.length > 0);
});

test("registration CSV and MLC-ready rows omit master shares and keep composition fields", () => {
  const matrix = registrationCsvMatrix(sampleDoc());
  assert.equal(matrix[0].includes("Writer Share %"), true);
  assert.equal(matrix[0].some((h) => /master/i.test(h)), false);
  assert.equal(matrix.length, 3);

  const mlc = buildMlcReadyRows([sampleDoc()]);
  assert.match(mlc[0][0], /Work Title/);
  assert.match(mlc[0][12], /Collection Share/);
  // Two writers → two MLC-ready rows after header.
  assert.equal(mlc.length, 3);
  assert.equal(mlc[1][0], "Midnight Wire");
  assert.equal(mlc[2][0], "");
  assert.equal(mlc[1][4], "Ada Writer");
  assert.equal(mlc[2][4], "Bea Maker");
  // No master share column/value channel.
  assert.equal(mlc[0].some((h) => /master/i.test(h)), false);
});

test("writer role codes map to MLC-style codes", () => {
  assert.equal(mapWriterRoleCode("lyricist"), "A");
  assert.equal(mapWriterRoleCode("composer"), "C");
  assert.equal(mapWriterRoleCode("songwriter"), "CA");
  assert.equal(mapWriterRoleCode("producer"), "PA");
});

test("MLC bulk export plan gate and completed date filter", () => {
  assert.equal(mlcBulkExportEnabled("free"), false);
  assert.equal(mlcBulkExportEnabled("creator"), true);
  assert.equal(mlcBulkExportEnabled("studio_pro"), true);

  const docs = [
    sampleDoc({ id: "a", status: "completed", updatedAt: "2026-12-10T00:00:00.000Z" }),
    sampleDoc({ id: "b", status: "pending-signatures", updatedAt: "2026-12-10T00:00:00.000Z" }),
    sampleDoc({
      id: "c",
      status: "completed",
      updatedAt: "2026-11-01T00:00:00.000Z",
      payload: { rightsScope: "master", songTitle: "Beat Only", contributors: [] }
    })
  ];
  const filtered = filterCompletedOwnedSheets(docs, {
    from: "2026-12-01T00:00:00.000Z",
    to: "2026-12-31T23:59:59.000Z"
  });
  assert.deepEqual(filtered.map((d) => d.id), ["a"]);
});

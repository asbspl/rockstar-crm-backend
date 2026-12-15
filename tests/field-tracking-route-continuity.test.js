const assert = require("node:assert/strict");
const { test } = require("node:test");

const {
  __testables: { appendMatchedRouteGeometry },
} = require("../src/services/field-tracking.service");

const A = [73.8, 18.5];
const B = [73.8001, 18.5];
const C = [73.8002, 18.5];
const D = [73.8003, 18.5];

function tracepoint(pointId, inputIndex, snappedLocation) {
  return { pointId: String(pointId), inputIndex, snappedLocation };
}

test("incremental route extends from the saved endpoint without a gap", () => {
  const result = appendMatchedRouteGeometry(
    { type: "MultiLineString", coordinates: [[A, B, C]] },
    { type: "MultiLineString", coordinates: [[B, C, D]] },
    [{
      coordinates: [B, C, D],
      tracepoints: [
        tracepoint(3, 0, C),
        tracepoint(4, 1, D),
      ],
    }],
    "3"
  );

  assert.equal(result.continuityVerified, true);
  assert.equal(result.geometry.coordinates.length, 1);
  assert.deepEqual(result.geometry.coordinates[0], [A, B, C, D]);
});

test("overlapping chunks use the latest common GPS point", () => {
  const result = appendMatchedRouteGeometry(
    null,
    null,
    [
      {
        coordinates: [A, B, C],
        tracepoints: [
          tracepoint(1, 0, A),
          tracepoint(2, 1, B),
          tracepoint(3, 2, C),
        ],
      },
      {
        coordinates: [B, C, D],
        tracepoints: [
          tracepoint(2, 0, B),
          tracepoint(3, 1, C),
          tracepoint(4, 2, D),
        ],
      },
    ]
  );

  assert.equal(result.continuityVerified, true);
  assert.equal(result.geometry.coordinates.length, 1);
  assert.deepEqual(result.geometry.coordinates[0], [A, B, C, D]);
});

test("unverified road connection remains a separate segment", () => {
  const distantA = [74.0, 18.6];
  const distantB = [74.0001, 18.6];

  const result = appendMatchedRouteGeometry(
    { type: "MultiLineString", coordinates: [[A, B, C]] },
    null,
    [{
      coordinates: [distantA, distantB],
      tracepoints: [
        tracepoint(3, 0, C),
        tracepoint(4, 1, distantB),
      ],
    }],
    "3"
  );

  assert.equal(result.continuityVerified, false);
  assert.equal(result.geometry.coordinates.length, 2);
  assert.deepEqual(result.geometry.coordinates[0], [A, B, C]);
  assert.deepEqual(result.geometry.coordinates[1], [distantA, distantB]);
});

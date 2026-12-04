const assert = require("node:assert/strict");
const { test } = require("node:test");

const pool = require("../src/config/db");
const { uploadPoints } = require("../src/services/field-tracking.service");

function installGpsUploadMock() {
  const originalQuery = pool.query;
  const originalConnect = pool.connect;
  const calls = [];
  const deviceIds = new Set();
  const startedAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  let nextPointId = 1;
  let openStop = null;
  let nextStopId = 1;

  pool.query = async (sql) => {
    calls.push({ kind: "pool", sql });
    if (sql.includes("FROM public.users u")) {
      return { rows: [{ id: 8, employee_name: "Test Employee" }] };
    }
    return { rows: [] };
  };
  pool.connect = async () => ({
    async query(sql, values = []) {
      calls.push({ kind: "client", sql, values });
      if (sql.includes("FROM public.field_tracking_sessions")) {
        return {
          rows: [{
            id: values[0],
            started_at: startedAt,
            expires_at: expiresAt,
            status: "active",
          }],
        };
      }
      if (sql.includes("INSERT INTO public.field_tracking_points")) {
        const rows = [];
        for (let index = 0; index < values.length; index += 9) {
          const devicePointId = values[index + 2];
          if (devicePointId && deviceIds.has(devicePointId)) continue;
          if (devicePointId) deviceIds.add(devicePointId);
          rows.push({
            id: nextPointId++,
            employee_id: values[index],
            session_id: values[index + 1],
            device_point_id: devicePointId,
            latitude: values[index + 3],
            longitude: values[index + 4],
            accuracy_meters: values[index + 5],
            captured_at: values[index + 8],
          });
        }
        return { rows };
      }
      if (sql.includes("FROM public.field_tracking_stops")) {
        return { rows: openStop ? [{ ...openStop }] : [] };
      }
      if (sql.includes("INSERT INTO public.field_tracking_stops")) {
        openStop = {
          id: nextStopId++,
          latitude: values[2],
          longitude: values[3],
          started_at: values[5],
          duration_seconds: 0,
        };
      }
      if (sql.includes("UPDATE public.field_tracking_stops")) {
        if (sql.includes("ended_at = NULL")) {
          openStop.duration_seconds = 60;
        } else {
          openStop = null;
        }
      }
      return { rows: [] };
    },
    release() {},
  });

  return {
    calls,
    restore() {
      pool.query = originalQuery;
      pool.connect = originalConnect;
    },
  };
}

test("GPS upload bulk-inserts points in time order and ignores duplicate device IDs", async () => {
  const mock = installGpsUploadMock();
  const earlierPointAt = new Date(Date.now() - 2 * 60 * 1000).toISOString();
  const laterPointAt = new Date(Date.now() - 60 * 1000).toISOString();
  try {
    const result = await uploadPoints({
      auth: { userId: 12 },
      body: {
        points: [
          {
            session_id: 22,
            latitude: 18.5001,
            longitude: 73.8,
            captured_at: laterPointAt,
            device_point_id: "point-b",
          },
          {
            session_id: 22,
            latitude: 18.5,
            longitude: 73.8,
            captured_at: earlierPointAt,
            device_point_id: "point-a",
          },
          {
            session_id: 22,
            latitude: 18.5,
            longitude: 73.8,
            captured_at: earlierPointAt,
            device_point_id: "point-a",
          },
        ],
      },
    });

    assert.equal(result.length, 2);
    assert.deepEqual(result.map((point) => point.device_point_id), ["point-a", "point-b"]);
    assert.equal(mock.calls.filter(({ sql }) => sql.includes("INSERT INTO public.field_tracking_points")).length, 1);
    assert.match(
      mock.calls.find(({ sql }) => sql.includes("INSERT INTO public.field_tracking_points")).sql,
      /ON CONFLICT DO NOTHING/
    );
    assert.equal(mock.calls.filter(({ sql }) => sql.includes("FROM public.field_tracking_sessions")).length, 1);
  } finally {
    mock.restore();
  }
});

test("GPS upload rolls back the full batch when a point has invalid coordinates", async () => {
  const mock = installGpsUploadMock();
  try {
    await assert.rejects(
      uploadPoints({
        auth: { userId: 12 },
        body: {
          points: [{
            session_id: 22,
            latitude: 91,
            longitude: 73.8,
            captured_at: new Date(Date.now() - 60 * 1000).toISOString(),
          }],
        },
      }),
      /valid latitude and longitude/
    );
    assert.equal(mock.calls.some(({ sql }) => sql.includes("INSERT INTO public.field_tracking_points")), false);
    assert.equal(mock.calls.some(({ sql }) => sql === "ROLLBACK"), true);
  } finally {
    mock.restore();
  }
});

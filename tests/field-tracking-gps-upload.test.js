const assert = require("node:assert/strict");
const { test } = require("node:test");

const pool = require("../src/config/db");
const { uploadPoints, stopSession } = require("../src/services/field-tracking.service");

function installGpsUploadMock() {
  const originalQuery = pool.query;
  const originalConnect = pool.connect;
  const calls = [];
  const deviceIds = new Set();
  const persistedPoints = [];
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
            speed_mps: values[index + 6],
            heading_degrees: values[index + 7],
            captured_at: values[index + 8],
          });
          persistedPoints.push(rows[rows.length - 1]);
        }
        return { rows };
      }
      if (sql.includes("FROM public.field_tracking_points")) {
        const [sessionId, capturedAt, pointId] = values;
        const currentTime = new Date(capturedAt).getTime();
        const previous = persistedPoints
          .filter((point) =>
            Number(point.session_id) === Number(sessionId) &&
            (
              new Date(point.captured_at).getTime() < currentTime ||
              (
                new Date(point.captured_at).getTime() === currentTime &&
                Number(point.id) < Number(pointId)
              )
            )
          )
          .sort((left, right) =>
            new Date(right.captured_at).getTime() - new Date(left.captured_at).getTime() ||
            Number(right.id) - Number(left.id)
          );
        return { rows: previous.slice(0, 1) };
      }
      if (sql.includes("FROM public.field_tracking_stops")) {
        return { rows: openStop ? [{ ...openStop }] : [] };
      }
      if (sql.includes("INSERT INTO public.field_tracking_stops")) {
        openStop = {
          id: nextStopId++,
          session_id: values[1],
          latitude: values[2],
          longitude: values[3],
          accuracy_meters: values[4],
          started_at: values[5],
          ended_at: null,
          duration_seconds: 0,
        };
      }
      if (sql.includes("UPDATE public.field_tracking_stops")) {
        if (sql.includes("ended_at = NULL")) {
          openStop.duration_seconds = Math.max(
            0,
            Math.floor((new Date(values[1]).getTime() -
              new Date(openStop.started_at).getTime()) / 1000)
          );
        } else if (sql.includes("SET ended_at = $2")) {
          openStop = null;
        }
      }
      if (sql.includes("DELETE FROM public.field_tracking_stops")) {
        openStop = null;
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

test("GPS upload keeps valid coordinates with poor accuracy for raw verification", async () => {
  const mock = installGpsUploadMock();
  try {
    const result = await uploadPoints({
      auth: { userId: 12 },
      body: {
        points: [{
          session_id: 22,
          latitude: 18.5,
          longitude: 73.8,
          accuracy_meters: 250,
          captured_at: new Date(Date.now() - 60 * 1000).toISOString(),
          device_point_id: "poor-accuracy-point",
        }],
      },
    });

    assert.equal(result.length, 1);
    assert.equal(Number(result[0].accuracy_meters), 250);
    assert.equal(mock.calls.some(({ sql }) =>
      sql.includes("INSERT INTO public.field_tracking_stops")
    ), false);
  } finally {
    mock.restore();
  }
});

test("200-meter stop timer resets when valid movement exceeds the radius", async () => {
  const mock = installGpsUploadMock();
  const firstAt = Date.now() - 20 * 60 * 1000;
  try {
    await uploadPoints({
      auth: { userId: 12 },
      body: {
        points: [
          {
            session_id: 22,
            latitude: 18.5,
            longitude: 73.8,
            accuracy_meters: 10,
            captured_at: new Date(firstAt).toISOString(),
            device_point_id: "stop-reset-a",
          },
          {
            session_id: 22,
            latitude: 18.504,
            longitude: 73.8,
            accuracy_meters: 10,
            captured_at: new Date(firstAt + 5 * 60 * 1000).toISOString(),
            device_point_id: "stop-reset-b",
          },
        ],
      },
    });
    assert.equal(
      mock.calls.some(({ sql }) =>
        sql.includes("DELETE FROM public.field_tracking_stops")
      ),
      true
    );
  } finally {
    mock.restore();
  }
});

test("valid points inside 200 meters confirm a stop after 10 minutes", async () => {
  const mock = installGpsUploadMock();
  const firstAt = Date.now() - 20 * 60 * 1000;
  try {
    await uploadPoints({
      auth: { userId: 12 },
      body: {
        points: [
          {
            session_id: 22,
            latitude: 18.5,
            longitude: 73.8,
            accuracy_meters: 10,
            captured_at: new Date(firstAt).toISOString(),
            device_point_id: "stop-confirm-a",
          },
          {
            session_id: 22,
            latitude: 18.501,
            longitude: 73.8,
            accuracy_meters: 10,
            captured_at: new Date(firstAt + 10 * 60 * 1000).toISOString(),
            device_point_id: "stop-confirm-b",
          },
        ],
      },
    });
    assert.equal(
      mock.calls.some(({ sql }) =>
        sql.includes("stop_status = CASE") &&
        sql.includes("STOP_MINIMUM_SECONDS")
      ),
      false
    );
    assert.equal(
      mock.calls.some(({ sql }) =>
        sql.includes("UPDATE public.field_tracking_stops") &&
        sql.includes("ended_at = NULL")
      ),
      true
    );
  } finally {
    mock.restore();
  }
});

test("brief GPS noise does not split a continuous stop", async () => {
  const mock = installGpsUploadMock();
  const firstAt = Date.now() - 40 * 1000;
  const point = (latitude, seconds, devicePointId) => ({
    session_id: 22,
    latitude,
    longitude: 73.8,
    accuracy_meters: 5,
    captured_at: new Date(firstAt + seconds * 1000).toISOString(),
    device_point_id: devicePointId,
  });
  try {
    await uploadPoints({
      auth: { userId: 12 },
      body: {
        points: [
          point(18.5, 0, "noise-a"),
          point(18.501, 10, "noise-b"),
          point(18.5, 20, "noise-c"),
        ],
      },
    });

    const stopInserts = mock.calls.filter(({ sql }) =>
      sql.includes("INSERT INTO public.field_tracking_stops")
    );
    assert.equal(stopInserts.length, 1);
    assert.equal(mock.calls.some(({ sql }) =>
      sql.includes("SET ended_at = $2")
    ), false);
  } finally {
    mock.restore();
  }
});

test("stopping a session finalizes an open stop before deleting short candidates", async () => {
  const originalQuery = pool.query;
  const calls = [];
  pool.query = async (sql) => {
    calls.push(sql);
    if (sql.includes("FROM public.users u")) {
      return { rows: [{ id: 8, employee_name: "Test Employee" }] };
    }
    if (sql.includes("UPDATE public.field_tracking_sessions")) {
      return { rows: [{ id: 22, status: "stopped" }] };
    }
    return { rows: [] };
  };

  try {
    await stopSession({ auth: { userId: 12 } }, 22);
    const finalizeIndex = calls.findIndex((sql) =>
      sql.includes("UPDATE public.field_tracking_stops") &&
      sql.includes("SET ended_at = COALESCE")
    );
    const deleteIndex = calls.findIndex((sql) =>
      sql.includes("DELETE FROM public.field_tracking_stops")
    );
    assert.ok(finalizeIndex >= 0);
    assert.ok(deleteIndex > finalizeIndex);
  } finally {
    pool.query = originalQuery;
  }
});

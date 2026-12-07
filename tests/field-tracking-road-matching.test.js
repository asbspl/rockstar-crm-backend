const assert = require("node:assert/strict");
const { test } = require("node:test");

const pool = require("../src/config/db");
const { getDailyMatchedRoutes } = require("../src/services/field-tracking.service");

const trackingDate = "2026-05-14";

function createSession(sessionId, employeeId, employeeName) {
  return {
    session_id: sessionId,
    employee_id: employeeId,
    employee_name: employeeName,
    employee_code: `E${employeeId}`,
  };
}

function createPoint(id, sessionId, second, latitude, longitude, accuracy) {
  return {
    id,
    session_id: sessionId,
    latitude,
    longitude,
    accuracy_meters: accuracy,
    captured_at: new Date(
      Date.parse(`${trackingDate}T08:00:00.000Z`) + second * 1000
    ).toISOString(),
  };
}

function mockRouteDependencies(sessions, points, fetchHandler) {
  const originalQuery = pool.query;
  const originalConnect = pool.connect;
  const originalFetch = global.fetch;
  const routeRows = new Map();
  pool.query = async (sql, values = []) => {
    if (sql.includes("FROM public.field_tracking_sessions s")) {
      return { rows: sessions };
    }
    if (sql.includes("FROM public.field_tracking_points")) {
      return {
        rows: points.filter((point) => values[0].includes(point.session_id)),
      };
    }
    throw new Error(`Unexpected Field Tracking query: ${sql}`);
  };
  pool.connect = async () => ({
    async query(sql, values = []) {
      if (sql.includes("INSERT INTO public.field_tracking_matched_routes")) {
        const key = `${values[0]}:${values[1]}`;
        if (!routeRows.has(key)) {
          routeRows.set(key, {
            route_geometry: null,
            match_status: "pending",
            match_confidence: null,
            matched_point_count: 0,
            last_point_id: null,
            last_captured_at: null,
          });
        }
        return { rows: [] };
      }
      if (sql.includes("FROM public.field_tracking_matched_routes")) {
        const key = `${values[0]}:${values[1]}`;
        return { rows: [{ ...(routeRows.get(key) || {
          route_geometry: null,
          match_status: "pending",
          match_confidence: null,
          matched_point_count: 0,
          last_point_id: null,
          last_captured_at: null,
        }) }] };
      }
      if (sql.includes("UPDATE public.field_tracking_matched_routes")) {
        const key = `${values[0]}:${values[1]}`;
        const row = routeRows.get(key) || {
          route_geometry: null,
          match_status: "pending",
          match_confidence: null,
          matched_point_count: 0,
          last_point_id: null,
          last_captured_at: null,
        };
        if (sql.includes("match_status = $3")) {
          row.match_status = values[2];
        } else {
          row.route_geometry = JSON.parse(values[2]);
          row.match_status = values[3];
          row.match_confidence = values[4];
          row.matched_point_count = Number(values[5]);
          row.last_point_id = values[6];
          row.last_captured_at = values[7];
        }
        routeRows.set(key, row);
        return { rows: [] };
      }
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [] };
      throw new Error(`Unexpected route transaction query: ${sql}`);
    },
    release() {},
  });
  global.fetch = fetchHandler;
  return () => {
    pool.query = originalQuery;
    pool.connect = originalConnect;
    global.fetch = originalFetch;
  };
}

test("daily matching returns actual OSRM segments grouped by employee and session", async () => {
  const sessions = [
    createSession(99101, 31, "Employee One"),
    createSession(99102, 32, "Employee Two"),
  ];
  const points = [
    createPoint(1, 99101, 1, 18.5, 73.8, 2),
    createPoint(2, 99101, 2, 18.5001, 73.8001, 35),
    createPoint(3, 99101, 3, 18.5002, 73.8002, 50),
    createPoint(4, 99102, 1, 18.6, 73.9, 10),
    createPoint(5, 99102, 2, 18.6001, 73.9001, 10),
  ];
  const requests = [];
  const restore = mockRouteDependencies(sessions, points, async (input) => {
    const url = new URL(input);
    requests.push(url);
    return {
      ok: true,
      json: async () => ({
        code: "Ok",
        matchings: [
          {
            geometry: {
              type: "LineString",
              coordinates: [[73.8, 18.5], [73.8004, 18.5004]],
            },
            confidence: 0.95,
          },
          {
            geometry: {
              type: "LineString",
              coordinates: [[73.8004, 18.5004], [73.801, 18.501]],
            },
            confidence: 0.8,
          },
        ],
      }),
    };
  });

  try {
    const result = await getDailyMatchedRoutes({
      auth: { permissions: ["live_tracking.view_all"] },
      query: { date: trackingDate, employee_ids: "31,32" },
    });

    assert.deepEqual(result.employees.map((employee) => employee.employee_id), [31, 32]);
    assert.deepEqual(
      result.employees.map((employee) => employee.sessions[0].session_id),
      [99101, 99102]
    );
    const firstRoute = result.employees[0].sessions[0];
    assert.equal(firstRoute.match_status, "matched");
    assert.equal(firstRoute.match_confidence, 0.8);
    assert.equal(firstRoute.matched_point_count, 3);
    assert.deepEqual(firstRoute.route_geometry, {
      type: "MultiLineString",
      coordinates: [
        [[73.8, 18.5], [73.8004, 18.5004]],
        [[73.8004, 18.5004], [73.801, 18.501]],
      ],
    });
    assert.equal(requests.length, 2);
    assert.equal(requests[0].searchParams.get("timestamps"), [
      1778745601,
      1778745602,
      1778745603,
    ].join(";"));
    assert.equal(requests[0].searchParams.get("radiuses"), "5;35;50");
    assert.equal(requests[0].searchParams.get("tidy"), "false");
  } finally {
    restore();
  }
});

test("daily matching never bridges across an inaccurate GPS point", async () => {
  let requestCount = 0;
  const restore = mockRouteDependencies(
    [createSession(99201, 33, "Employee Three")],
    [
      createPoint(11, 99201, 1, 18.5, 73.8, 5),
      createPoint(12, 99201, 2, 18.5001, 73.8001, 80),
      createPoint(13, 99201, 3, 18.5002, 73.8002, 5),
    ],
    async () => {
      requestCount += 1;
      throw new Error("OSRM should not receive isolated points.");
    }
  );

  try {
    const result = await getDailyMatchedRoutes({
      auth: { permissions: ["live_tracking.view_all"] },
      query: { date: trackingDate, employee_id: "33" },
    });
    const route = result.employees[0].sessions[0];
    assert.equal(route.match_status, "insufficient_points");
    assert.equal(route.route_geometry, null);
    assert.equal(route.matched_point_count, 3);
    assert.equal(requestCount, 0);
  } finally {
    restore();
  }
});

test("daily matching exposes OSRM rate limits without creating route geometry", async () => {
  const restore = mockRouteDependencies(
    [createSession(99301, 34, "Employee Four")],
    [
      createPoint(21, 99301, 1, 18.5, 73.8, 5),
      createPoint(22, 99301, 2, 18.5001, 73.8001, 5),
    ],
    async () => ({
      ok: false,
      status: 429,
      json: async () => ({}),
    })
  );

  try {
    const result = await getDailyMatchedRoutes({
      auth: { permissions: ["live_tracking.view_all"] },
      query: { date: trackingDate, employee_id: "34" },
    });
    const route = result.employees[0].sessions[0];
    assert.equal(route.match_status, "rate_limited");
    assert.equal(route.route_geometry, null);
  } finally {
    restore();
  }
});

test("daily matching with low confidence never emits snapped geometry", async () => {
  const restore = mockRouteDependencies(
    [createSession(99401, 36, "Employee Six")],
    [
      createPoint(31, 99401, 1, 18.5, 73.8, 5),
      createPoint(32, 99401, 2, 18.5001, 73.8001, 5),
    ],
    async () => ({
      ok: true,
      json: async () => ({
        code: "Ok",
        matchings: [{
          geometry: {
            type: "LineString",
            coordinates: [[73.8, 18.5], [73.81, 18.51]],
          },
          confidence: 0.2,
        }],
      }),
    })
  );

  try {
    const result = await getDailyMatchedRoutes({
      auth: { permissions: ["live_tracking.view_all"] },
      query: { date: trackingDate, employee_id: "36" },
    });
    const route = result.employees[0].sessions[0];
    assert.equal(route.match_status, "low_confidence");
    assert.equal(route.route_geometry, null);
    assert.equal(route.match_confidence, 0.2);
  } finally {
    restore();
  }
});

test("daily matching reuses completed chunks and reports an unmatched trailing point", async () => {
  const sessions = [createSession(99501, 35, "Employee Five")];
  const points = Array.from({ length: 100 }, (_, index) =>
    createPoint(
      1000 + index,
      99501,
      index,
      18.5 + index * 0.00001,
      73.8 + index * 0.00001,
      5
    )
  );
  let requestCount = 0;
  const restore = mockRouteDependencies(sessions, points, async () => {
    requestCount += 1;
    return {
      ok: true,
      json: async () => ({
        code: "Ok",
        matchings: [{
          geometry: {
            type: "LineString",
            coordinates: [[73.8, 18.5], [73.81, 18.51]],
          },
          confidence: 0.9,
        }],
      }),
    };
  });

  const request = () => getDailyMatchedRoutes({
    auth: { permissions: ["live_tracking.view_all"] },
    query: { date: trackingDate, employee_id: "35" },
  });

  try {
    const first = await request();
    assert.equal(first.employees[0].sessions[0].match_status, "matched");
    points.push(createPoint(1100, 99501, 100, 18.501, 73.801, 5));

    const updated = await request();
    const route = updated.employees[0].sessions[0];
    assert.equal(route.match_status, "partial_match");
    assert.equal(route.matched_point_count, 101);
    assert.equal(route.route_geometry.coordinates.length, 1);
    assert.equal(requestCount, 1);
  } finally {
    restore();
  }
});

const assert = require("node:assert/strict");
const { test } = require("node:test");

const pool = require("../src/config/db");
const { getDailyMapData } = require("../src/services/field-tracking.service");

function createDailyFixtures() {
  const date = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const timestamp = (hour, minute = 0) => `${date}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00.000Z`;
  const sessions = [
    { id: 101, employee_id: 1, employee_name: "Employee One", employee_code: "E001", started_at: timestamp(8), ended_at: timestamp(9), expires_at: timestamp(18), status: "stopped", stop_reason: "manual", day_started_at: timestamp(8), day_ended_at: timestamp(9) },
    { id: 102, employee_id: 1, employee_name: "Employee One", employee_code: "E001", started_at: timestamp(11), ended_at: timestamp(12), expires_at: timestamp(21), status: "stopped", stop_reason: "manual", day_started_at: timestamp(11), day_ended_at: timestamp(12) },
    { id: 201, employee_id: 2, employee_name: "Employee Two", employee_code: "E002", started_at: timestamp(10), ended_at: timestamp(11), expires_at: timestamp(20), status: "stopped", stop_reason: "manual", day_started_at: timestamp(10), day_ended_at: timestamp(11) },
  ];
  const points = [
    { id: 1, session_id: 101, employee_id: 1, latitude: 18.5, longitude: 73.8, accuracy_meters: 5, captured_at: timestamp(8, 5) },
    { id: 2, session_id: 101, employee_id: 1, latitude: 18.5001, longitude: 73.8, accuracy_meters: 5, captured_at: timestamp(8, 6) },
    { id: 3, session_id: 102, employee_id: 1, latitude: 18.5015, longitude: 73.8, accuracy_meters: 5, captured_at: timestamp(11, 5) },
    { id: 4, session_id: 102, employee_id: 1, latitude: 18.5016, longitude: 73.8, accuracy_meters: 5, captured_at: timestamp(11, 6) },
    { id: 5, session_id: 201, employee_id: 2, latitude: 18.6, longitude: 73.9, accuracy_meters: 5, captured_at: timestamp(10, 5) },
    { id: 6, session_id: 201, employee_id: 2, latitude: 18.6001, longitude: 73.9, accuracy_meters: 5, captured_at: timestamp(10, 6) },
  ];
  const stops = [
    { id: 301, session_id: 101, employee_id: 1, latitude: 18.5, longitude: 73.8, started_at: timestamp(8, 10), ended_at: timestamp(8, 20), duration_seconds: 600, day_duration_seconds: 600, started_on_date: true },
    { id: 302, session_id: 201, employee_id: 2, latitude: 18.6, longitude: 73.9, started_at: timestamp(10, 10), ended_at: timestamp(10, 20), duration_seconds: 600, day_duration_seconds: 600, started_on_date: true },
  ];
  const leads = [
    { id: 401, employee_id: 1, tracking_session_id: 102, employee_name: "Employee One", employee_code: "E001", lead_name: "Site One", short_name: "Site 1", lead_type: "project", site_name: "Site One", latitude: 18.50155, longitude: 73.8, submitted_at: timestamp(11, 30) },
    { id: 402, employee_id: 2, tracking_session_id: 201, employee_name: "Employee Two", employee_code: "E002", lead_name: "Shop One", short_name: "Shop 1", lead_type: "retail", retail_type: "shop", shop_name: "Shop One", latitude: 18.60005, longitude: 73.9, submitted_at: timestamp(10, 30) },
  ];
  return { date, sessions, points, stops, leads };
}

function mockDailyMapQueries(fixtures, employeeId = null, calls = []) {
  const originalQuery = pool.query;
  pool.query = async (sql, values = []) => {
    calls.push({ sql, values });
    if (sql.includes("FROM public.users u")) {
      return { rows: [{ id: employeeId, employee_name: "Employee One" }] };
    }
    if (sql.includes("FROM public.field_tracking_sessions s")) {
      const selectedIds = values[2];
      return {
        rows: fixtures.sessions.filter((session) =>
          (!employeeId || Number(session.employee_id) === Number(employeeId)) &&
          (!Array.isArray(selectedIds) || selectedIds.includes(Number(session.employee_id)))
        ),
      };
    }
    if (sql.includes("FROM public.field_tracking_points") && sql.includes("captured_at >=")) {
      return { rows: fixtures.points.filter((point) => values[0].includes(point.session_id)) };
    }
    if (sql.includes("FROM public.field_tracking_stops s")) {
      return { rows: fixtures.stops.filter((stop) => values[0].includes(stop.session_id)) };
    }
    if (sql.includes("FROM public.field_tracking_leads l")) {
      return { rows: fixtures.leads.filter((lead) => values[0].includes(lead.tracking_session_id)) };
    }
    return { rows: [] };
  };
  return () => {
    pool.query = originalQuery;
  };
}

test("daily map groups multiple sessions by employee without joining route segments", async () => {
  const fixtures = createDailyFixtures();
  const calls = [];
  const restore = mockDailyMapQueries(fixtures, null, calls);
  try {
    const data = await getDailyMapData({
      auth: { permissions: ["live_tracking.view_all"] },
      query: { date: fixtures.date },
    });

    assert.equal(data.employees.length, 2);
    const employeeOne = data.employees.find((employee) => employee.employee_id === 1);
    assert.equal(employeeOne.sessions.length, 2);
    assert.deepEqual(employeeOne.sessions.map((session) => session.session_id), [101, 102]);
    assert.equal(employeeOne.sessions[0].points.length, 2);
    assert.equal(employeeOne.sessions[1].points.length, 2);
    assert.equal(employeeOne.sessions[1].leads[0].id, 401);
    assert.equal(employeeOne.summary.session_count, 2);
    assert.equal(employeeOne.summary.stop_count, 1);
    assert.equal(employeeOne.summary.stop_duration_seconds, 600);
    assert.equal(employeeOne.summary.lead_count, 1);
    assert.ok(employeeOne.summary.distance_km < 0.03);
    assert.equal(data.employees.find((employee) => employee.employee_id === 2).sessions[0].stops[0].id, 302);
    const pointQuery = calls.find(({ sql }) => sql.includes("captured_at >="));
    const stopQuery = calls.find(({ sql }) => sql.includes("FROM public.field_tracking_stops s"));
    const leadQuery = calls.find(({ sql }) => sql.includes("FROM public.field_tracking_leads l"));
    assert.match(pointQuery.sql, /captured_at >= \$2::timestamptz/);
    assert.match(pointQuery.sql, /captured_at < \$3::timestamptz/);
    assert.match(stopQuery.sql, /s\.started_at < \$3::timestamptz/);
    assert.match(leadQuery.sql, /l\.submitted_at >= \$2::timestamptz/);
    assert.match(leadQuery.sql, /l\.submitted_at < \$3::timestamptz/);
  } finally {
    restore();
  }
});

test("admin employee filters constrain the daily map query", async () => {
  const fixtures = createDailyFixtures();
  const calls = [];
  const restore = mockDailyMapQueries(fixtures, null, calls);
  try {
    const data = await getDailyMapData({
      auth: { permissions: ["live_tracking.view_all"] },
      query: { date: fixtures.date, employee_ids: "1" },
    });

    assert.deepEqual(data.employees.map((employee) => employee.employee_id), [1]);
    const sessionQuery = calls.find(({ sql }) => sql.includes("FROM public.field_tracking_sessions s"));
    assert.match(sessionQuery.sql, /s\.employee_id = ANY\(\$3::bigint\[\]\)/);
    assert.deepEqual(sessionQuery.values[2], [1]);
  } finally {
    restore();
  }
});

test("daily map constrains non-admin requests to the authenticated employee", async () => {
  const fixtures = createDailyFixtures();
  const calls = [];
  const restore = mockDailyMapQueries(fixtures, 1, calls);
  try {
    const data = await getDailyMapData({
      auth: { userId: 55, permissions: ["live_tracking.view"] },
      query: { date: fixtures.date, employee_ids: "2" },
    });

    assert.deepEqual(data.employees.map((employee) => employee.employee_id), [1]);
    const sessionQuery = calls.find(({ sql }) => sql.includes("FROM public.field_tracking_sessions s"));
    assert.match(sessionQuery.sql, /s\.employee_id = \$3/);
    assert.equal(sessionQuery.values[2], 1);
  } finally {
    restore();
  }
});

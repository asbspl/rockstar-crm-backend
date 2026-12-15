const pool = require("../models/field-tracking.model");
const ApiError = require("../utils/ApiError");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const PRIVATE_PHOTO_DIRECTORY = path.join(process.cwd(), "uploads", "field-tracking-private");
const LEGACY_PHOTO_DIRECTORY = path.join(process.cwd(), "uploads", "field-tracking");

const SESSION_LIMIT_MS = 10 * 60 * 60 * 1000;
const SESSION_START_TIMESTAMP_TOLERANCE_MS = 5000;
const STOP_RADIUS_METERS = 200;
const GPS_POINT_WRITE_LOCK = 741923;
const SESSION_CLEANUP_LOCK = 741924;
const STOP_AREA_CACHE_MAX_SIZE = 2000;
const STOP_AREA_CACHE_SUCCESS_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const STOP_AREA_CACHE_FAILURE_TTL_MS = 5 * 60 * 1000;
const STOP_MINIMUM_SECONDS = 10 * 60;
const stopAreaCache = new Map();
const stopAreaLookups = new Map();
let nextStopAreaLookupAt = 0;

function cacheStopArea(key, area) {
  if (stopAreaCache.size >= STOP_AREA_CACHE_MAX_SIZE) {
    stopAreaCache.delete(stopAreaCache.keys().next().value);
  }
  stopAreaCache.set(key, {
    area,
    expiresAt: Date.now() + (area ? STOP_AREA_CACHE_SUCCESS_TTL_MS : STOP_AREA_CACHE_FAILURE_TTL_MS),
  });
}

async function reverseGeocodeStopArea(latitude, longitude) {
  const waitMs = Math.max(0, nextStopAreaLookupAt - Date.now());
  nextStopAreaLookupAt = Math.max(Date.now(), nextStopAreaLookupAt) + 1100;
  if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));

  const url = new URL("https://nominatim.openstreetmap.org/reverse");
  url.searchParams.set("format", "jsonv2");
  url.searchParams.set("addressdetails", "1");
  url.searchParams.set("lat", String(latitude));
  url.searchParams.set("lon", String(longitude));

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(url, {
      headers: {
        Accept: "application/json",
        "User-Agent": "RockstarCRM Field Tracking/1.0",
      },
      signal: controller.signal,
    });
    if (!response.ok) return null;

    const result = await response.json();
    const address = result.address || {};
    const locality = address.suburb || address.neighbourhood || address.quarter ||
      address.village || address.hamlet || address.city_district;
    const city = address.city || address.town || address.municipality || address.county;
    if (locality && city && locality.toLocaleLowerCase() !== city.toLocaleLowerCase()) {
      return `${locality}, ${city}`;
    }
    return locality || city || address.state_district || address.state ||
      address.country || result.display_name || null;
  } catch (error) {
    console.warn("Unable to reverse geocode a Field Tracking stop:", error.message);
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

function getStopArea(latitude, longitude) {
  const lat = Number(latitude);
  const lng = Number(longitude);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
    return Promise.resolve(null);
  }

  const key = `${lat.toFixed(5)},${lng.toFixed(5)}`;
  const cached = stopAreaCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.area);
  if (cached) stopAreaCache.delete(key);
  if (stopAreaLookups.has(key)) return stopAreaLookups.get(key);

  const lookup = reverseGeocodeStopArea(lat, lng).then((area) => {
    cacheStopArea(key, area);
    return area;
  }).finally(() => {
    stopAreaLookups.delete(key);
  });
  stopAreaLookups.set(key, lookup);
  return lookup;
}

function isAdminView(req) {
  const permissions = req.auth?.permissions || [];
  return permissions.includes("live_tracking.view_all");
}

async function resolveEmployeeForUser(req) {
  const userId = req.auth?.userId;
  if (!userId) {
    throw new ApiError(403, "No authenticated user is available for employee resolution.");
  }

  const result = await pool.query(
    `SELECT e.*
     FROM public.users u
     JOIN public.employees e ON e.id = u.employee_id
     WHERE u.id = $1
     UNION ALL
     SELECT e.*
     FROM public.users u
     JOIN public.employees e
       ON LOWER(BTRIM(e.email)) = LOWER(BTRIM(u.email))
     WHERE u.id = $1
       AND u.employee_id IS NULL
       AND (
         SELECT COUNT(*)
         FROM public.employees matched
         WHERE LOWER(BTRIM(matched.email)) = LOWER(BTRIM(u.email))
       ) = 1
     LIMIT 1`,
    [userId]
  );

  if (!result.rows[0]?.id) {
    throw new ApiError(403, "No employee record is linked to this account.");
  }
  return result.rows[0];
}

async function expireSessions() {
  const client = await pool.connect();
  let transactionOpen = false;
  try {
    await client.query("BEGIN");
    transactionOpen = true;
    const lock = await client.query(
      "SELECT pg_try_advisory_xact_lock($1, $2) AS acquired",
      [SESSION_CLEANUP_LOCK, 1]
    );
    if (!lock.rows[0]?.acquired) {
      await client.query("COMMIT");
      transactionOpen = false;
      return false;
    }

    await client.query(
      `UPDATE public.field_tracking_sessions
       SET status = 'expired',
           stop_reason = 'expired',
           ended_at = expires_at,
           updated_at = NOW()
       WHERE status = 'active'
         AND expires_at <= NOW()`
    );
    await client.query(
      `UPDATE public.field_tracking_stops s
       SET ended_at = COALESCE(s.ended_at, p.captured_at),
           duration_seconds = GREATEST(0, EXTRACT(EPOCH FROM (p.captured_at - s.started_at))::int),
           stop_status = CASE WHEN EXTRACT(EPOCH FROM (p.captured_at - s.started_at)) >= $1 THEN 'confirmed' ELSE 'candidate' END,
           stop_date = COALESCE(s.stop_date, (s.started_at AT TIME ZONE 'Asia/Kolkata')::date),
           updated_at = NOW()
       FROM public.field_tracking_sessions t
       LEFT JOIN LATERAL (
         SELECT captured_at FROM public.field_tracking_points
         WHERE session_id = t.id
         ORDER BY captured_at DESC LIMIT 1
       ) p ON TRUE
       WHERE s.session_id = t.id
         AND t.status = 'expired'
         AND s.ended_at IS NULL
         AND p.captured_at IS NOT NULL`,
      [STOP_MINIMUM_SECONDS]
    );
    await client.query(
      `DELETE FROM public.field_tracking_stops
       WHERE duration_seconds < $1
         AND session_id IN (
           SELECT id FROM public.field_tracking_sessions
           WHERE status IN ('stopped', 'expired')
         )`,
      [STOP_MINIMUM_SECONDS]
    );
    await client.query("COMMIT");
    transactionOpen = false;
    return true;
  } catch (error) {
    if (transactionOpen) await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function startSessionExpiryJob() {
  await expireSessions();
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await expireSessions();
    } catch (error) {
      console.error("Field Tracking expiry cleanup failed:", error.message);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(run, 30000);
  timer.unref();
  return () => clearInterval(timer);
}

async function monitorTrackingInterruptions() {
  const suspectMs = Number(process.env.FIELD_TRACKING_HEARTBEAT_SUSPECT_MS || 90000);
  const unreachableMs = Number(process.env.FIELD_TRACKING_HEARTBEAT_UNREACHABLE_MS || 300000);
  const suspectAt = new Date(Date.now() - Math.max(30000, suspectMs)).toISOString();
  const unreachableAt = new Date(Date.now() - Math.max(60000, unreachableMs)).toISOString();

  try {
    await expireSessions();
    const result = await pool.query(
      `SELECT s.id AS session_id, s.employee_id,
              h.last_heartbeat_at, h.last_known_latitude, h.last_known_longitude,
              h.status
       FROM public.field_tracking_sessions s
       LEFT JOIN public.field_tracking_health h ON h.employee_id = s.employee_id
       WHERE s.status = 'active'
       ORDER BY s.started_at DESC`
    );

    for (const row of result.rows) {
      if (row.status === "MANUALLY_STOPPED" || row.status === "SESSION_EXPIRED") continue;
      const lastHeartbeat = row.last_heartbeat_at ? new Date(row.last_heartbeat_at).getTime() : null;
      const status = lastHeartbeat && lastHeartbeat <= Date.parse(unreachableAt)
        ? "DEVICE_UNREACHABLE"
        : lastHeartbeat && lastHeartbeat <= Date.parse(suspectAt)
          ? "SUSPECTED_INTERRUPTION"
          : null;
      if (!status) continue;

      await pool.query(
        `INSERT INTO public.field_tracking_health
         (employee_id, session_id, status, last_heartbeat_at,
          last_known_latitude, last_known_longitude,
          interruption_started_at, interruption_detected_at, interruption_reason, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,NOW(),$8,NOW())
         ON CONFLICT (employee_id) DO UPDATE SET
           session_id = EXCLUDED.session_id,
           status = CASE
             WHEN public.field_tracking_health.status = 'DEVICE_UNREACHABLE'
               THEN 'DEVICE_UNREACHABLE'
             ELSE EXCLUDED.status
           END,
           interruption_started_at = COALESCE(public.field_tracking_health.interruption_started_at, EXCLUDED.last_heartbeat_at),
           interruption_detected_at = COALESCE(public.field_tracking_health.interruption_detected_at, NOW()),
           interruption_reason = EXCLUDED.interruption_reason,
           updated_at = NOW()`,
        [
          row.employee_id, row.session_id, status,
          row.last_heartbeat_at,
          row.last_known_latitude, row.last_known_longitude,
          row.last_heartbeat_at, status,
        ]
      );

      const open = await pool.query(
        `SELECT id FROM public.field_tracking_interruptions
         WHERE employee_id = $1 AND resumed_at IS NULL
         ORDER BY started_at DESC LIMIT 1`,
        [row.employee_id]
      );
      if (!open.rows[0]) {
        const event = await pool.query(
          `INSERT INTO public.field_tracking_events
           (employee_id, session_id, event_type, classification, reason, source,
            server_detected_at, last_known_latitude, last_known_longitude,
            last_heartbeat_at)
           VALUES ($1,$2,$3,'inferred',$4,'server',NOW(),$5,$6,$7)
           RETURNING id`,
          [
            row.employee_id, row.session_id, status,
            "Heartbeat timeout detected by the server",
            row.last_known_latitude, row.last_known_longitude, row.last_heartbeat_at,
          ]
        );
        const interruption = await pool.query(
          `INSERT INTO public.field_tracking_interruptions
           (employee_id, session_id, event_id, status, reason, classification,
            started_at, detected_at, last_known_latitude, last_known_longitude)
           VALUES ($1,$2,$3,$4,'Heartbeat timeout detected by the server','inferred',
                   COALESCE($5::timestamptz,NOW()),NOW(),$6,$7)
           RETURNING id`,
          [
            row.employee_id, row.session_id, event.rows[0].id, status,
            row.last_heartbeat_at, row.last_known_latitude, row.last_known_longitude,
          ]
        );
        await pool.query(
          `INSERT INTO public.field_tracking_alerts
           (employee_id, session_id, event_id, interruption_id, event_type,
            status, title, classification)
           VALUES ($1,$2,$3,$4,$5,'open',$6,'inferred')`,
          [
            row.employee_id, row.session_id, event.rows[0].id,
            interruption.rows[0].id, status,
            `Employee tracking interrupted: ${status}`,
          ]
        );
      }
    }
  } catch (error) {
    if (error.code !== "42P01") {
      console.error("Field Tracking heartbeat monitor failed:", error.message);
    }
  }
}

function startTrackingHeartbeatJob() {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await monitorTrackingInterruptions();
    } finally {
      running = false;
    }
  };
  run();
  const timer = setInterval(run, 30000);
  timer.unref();
  return () => clearInterval(timer);
}
function validateCoordinates(latitude, longitude) {
  const lat = Number(latitude);
  const lng = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) ||
      lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    throw new ApiError(400, "A valid latitude and longitude are required.");
  }
  return { latitude: lat, longitude: lng };
}

function haversineMeters(aLat, aLng, bLat, bLng) {
  const earthRadius = 6371000;
  const toRadians = (value) => value * Math.PI / 180;
  const dLat = toRadians(bLat - aLat);
  const dLng = toRadians(bLng - aLng);
  const lat1 = toRadians(aLat);
  const lat2 = toRadians(bLat);
  const h = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * earthRadius * Math.asin(Math.sqrt(h));
}

function calculateRouteStatistics(points) {
  let distanceMeters = 0;
  let travelSeconds = 0;
  let previous = null;
  for (const point of points) {
    const accuracy = point.accuracy_meters == null ? 100 : Number(point.accuracy_meters);
    if (accuracy > 200) continue;
    if (previous) {
      const segment = haversineMeters(
        Number(previous.latitude), Number(previous.longitude),
        Number(point.latitude), Number(point.longitude)
      );
      const elapsed = (new Date(point.captured_at).getTime() - new Date(previous.captured_at).getTime()) / 1000;
      if (segment >= 5 && segment <= 250 && elapsed > 0 && elapsed <= 15 * 60) {
        distanceMeters += segment;
        travelSeconds += elapsed;
      }
    }
    previous = point;
  }
  return { distanceMeters, travelSeconds };
}

async function hydrateDailyStatistics(rows) {
  if (!rows.length) return rows;
  const sessionIds = rows.map((row) => row.id);
  const [pointsResult, stopsResult] = await Promise.all([
    pool.query(
      `SELECT session_id, latitude, longitude, accuracy_meters, captured_at
       FROM public.field_tracking_points
       WHERE session_id = ANY($1::bigint[])
       ORDER BY session_id, captured_at`,
      [sessionIds]
    ),
    pool.query(
      `SELECT session_id, COALESCE(SUM(duration_seconds), 0)::int AS stop_duration_seconds,
              COUNT(*)::int AS stop_count
       FROM public.field_tracking_stops
       WHERE session_id = ANY($1::bigint[])
         AND duration_seconds >= $2
       GROUP BY session_id`,
      [sessionIds, STOP_MINIMUM_SECONDS]
    ),
  ]);

  const pointsBySession = new Map();
  for (const point of pointsResult.rows) {
    if (!pointsBySession.has(point.session_id)) pointsBySession.set(point.session_id, []);
    pointsBySession.get(point.session_id).push(point);
  }
  const stopStats = new Map(stopsResult.rows.map((row) => [row.session_id, row]));

  return rows.map((row) => {
    const points = pointsBySession.get(row.id) || [];
    const { distanceMeters, travelSeconds } = calculateRouteStatistics(points);
    const stop = stopStats.get(row.id);
    const started = new Date(row.started_at).getTime();
    const ended = new Date(row.ended_at || row.expires_at).getTime();
    const trackingSeconds = Number.isFinite(started) && Number.isFinite(ended)
      ? Math.max(0, Math.floor((ended - started) / 1000))
      : 0;
    return {
      ...row,
      distance_km: Number((distanceMeters / 1000).toFixed(2)),
      tracking_duration_seconds: trackingSeconds,
      stop_duration_seconds: stop ? Number(stop.stop_duration_seconds) : 0,
      stop_count: stop ? Number(stop.stop_count) : 0,
      travel_seconds: Math.floor(travelSeconds),
    };
  });
}

async function closeOrUpdateStop(db, sessionId, employeeId, latitude, longitude, capturedAt, accuracy, pointId) {
if (accuracy !== null &&
    (!Number.isFinite(Number(accuracy)) || Number(accuracy) > 200)) {
  return;
}
  const open = await db.query(
    `SELECT * FROM public.field_tracking_stops
     WHERE session_id = $1 AND employee_id = $2 AND ended_at IS NULL
     ORDER BY started_at DESC LIMIT 1`,
    [sessionId, employeeId]
  );

  if (!open.rows[0]) {
    await db.query(
      `INSERT INTO public.field_tracking_stops
       (employee_id, session_id, latitude, longitude, accuracy_meters, started_at, stop_date, stop_status)
       VALUES ($1, $2, $3, $4, $5, $6, ($6::timestamptz AT TIME ZONE 'Asia/Kolkata')::date, 'candidate')`,
      [employeeId, sessionId, latitude, longitude, accuracy, capturedAt]
    );
    return;
  }

  const stop = open.rows[0];
  const distance = haversineMeters(
    Number(stop.latitude), Number(stop.longitude), latitude, longitude
  );

  if (distance <= STOP_RADIUS_METERS) {
    const elapsedSeconds = Math.max(
      0,
      Math.floor((new Date(capturedAt).getTime() - new Date(stop.started_at).getTime()) / 1000)
    );
    await db.query(
      `UPDATE public.field_tracking_stops
       SET ended_at = NULL,
           duration_seconds = GREATEST(0, EXTRACT(EPOCH FROM ($2::timestamptz - started_at))::int),
           stop_status = CASE
             WHEN EXTRACT(EPOCH FROM ($2::timestamptz - started_at)) >= $3
             THEN 'confirmed' ELSE 'candidate' END,
           stop_date = COALESCE(stop_date, (started_at AT TIME ZONE 'Asia/Kolkata')::date),
           updated_at = NOW()
       WHERE id = $1`,
      [stop.id, capturedAt, STOP_MINIMUM_SECONDS]
    );
    return;
  }

  const elapsedSeconds = Math.max(
    0,
    Math.floor((new Date(capturedAt).getTime() - new Date(stop.started_at).getTime()) / 1000)
  );
  if (elapsedSeconds < STOP_MINIMUM_SECONDS) {
    await db.query(
      `DELETE FROM public.field_tracking_stops WHERE id = $1`,
      [stop.id]
    );
    return;
  }

  await db.query(
    `UPDATE public.field_tracking_stops
     SET ended_at = $2::timestamptz,
         duration_seconds = GREATEST(0, EXTRACT(EPOCH FROM ($2::timestamptz - started_at))::int),
         stop_status = 'confirmed',
         stop_date = COALESCE(stop_date, (started_at AT TIME ZONE 'Asia/Kolkata')::date),
         updated_at = NOW()
     WHERE id = $1`,
    [stop.id, capturedAt]
  );
}

async function getStatus(req) {
  const employee = await resolveEmployeeForUser(req);
  const result = await pool.query(
    `SELECT s.*
     FROM public.field_tracking_sessions s
     WHERE s.employee_id = $1
     ORDER BY s.started_at DESC
     LIMIT 1`,
    [employee.id]
  );
  return { employee, session: result.rows[0] || null };
}

async function startSession(req) {
  const employee = await resolveEmployeeForUser(req);
  await pool.query(
    `UPDATE public.field_tracking_sessions
     SET status = 'expired',
         stop_reason = 'expired',
         ended_at = expires_at,
         updated_at = NOW()
     WHERE employee_id = $1
       AND status = 'active'
       AND expires_at <= NOW()`,
    [employee.id]
  );
  const active = await pool.query(
    `SELECT id, started_at, expires_at
     FROM public.field_tracking_sessions
     WHERE employee_id = $1 AND status = 'active'
     LIMIT 1`,
    [employee.id]
  );
  if (active.rows[0]) {
    throw new ApiError(409, "An active tracking session already exists.");
  }

  const startedAt = new Date();
  const expiresAt = new Date(startedAt.getTime() + SESSION_LIMIT_MS);
  const result = await pool.query(
    `INSERT INTO public.field_tracking_sessions
     (employee_id, started_by_user_id, started_at, expires_at, status)
     VALUES ($1, $2, $3, $4, 'active')
     RETURNING *`,
    [employee.id, Number(req.auth.userId), startedAt.toISOString(), expiresAt.toISOString()]
  );
  return { employee, session: result.rows[0] };
}

async function stopSession(req, sessionId) {
  const employee = await resolveEmployeeForUser(req);
  const result = await pool.query(
    `UPDATE public.field_tracking_sessions
     SET status = CASE WHEN status = 'expired' OR expires_at <= NOW() THEN 'expired' ELSE 'stopped' END,
         stop_reason = CASE WHEN status = 'expired' OR expires_at <= NOW() THEN 'expired' ELSE 'manual' END,
         ended_at = CASE WHEN status = 'expired' OR expires_at <= NOW() THEN expires_at ELSE NOW() END,
         updated_at = NOW()
     WHERE id = $1 AND employee_id = $2
     RETURNING *`,
    [sessionId, employee.id]
  );
  if (!result.rows[0]) throw new ApiError(403, "Tracking session not found.");

  await pool.query(
    `UPDATE public.field_tracking_stops
     SET ended_at = COALESCE(
           ended_at,
           (SELECT captured_at FROM public.field_tracking_points
            WHERE session_id = $1 ORDER BY captured_at DESC LIMIT 1),
           $3::timestamptz
         ),
         duration_seconds = GREATEST(0, EXTRACT(EPOCH FROM (
           COALESCE(
             ended_at,
             (SELECT captured_at FROM public.field_tracking_points
              WHERE session_id = $1 ORDER BY captured_at DESC LIMIT 1),
             $3::timestamptz
           ) - started_at
         ))::int),
         stop_status = CASE WHEN EXTRACT(EPOCH FROM (
           COALESCE(
             ended_at,
             (SELECT captured_at FROM public.field_tracking_points
              WHERE session_id = $1 ORDER BY captured_at DESC LIMIT 1),
             $3::timestamptz
           ) - started_at
         )) >= $4 THEN 'confirmed' ELSE 'candidate' END,
         stop_date = COALESCE(stop_date, (started_at AT TIME ZONE 'Asia/Kolkata')::date),
         updated_at = NOW()
     WHERE session_id = $1 AND employee_id = $2 AND ended_at IS NULL`,
    [sessionId, employee.id, new Date().toISOString(), STOP_MINIMUM_SECONDS]
  );
  await pool.query(
    `DELETE FROM public.field_tracking_stops
     WHERE session_id=$1 AND employee_id=$2 AND duration_seconds < $3`,
    [sessionId, employee.id, STOP_MINIMUM_SECONDS]
  );
  return result.rows[0];
}

async function uploadPoints(req) {
  const employee = await resolveEmployeeForUser(req);
  const body = req.body;
  const points = Array.isArray(body.points) ? body.points : [body];
  if (!points.length) throw new ApiError(400, "At least one GPS point is required.");

  const client = await pool.connect();
  let transactionOpen = false;
  try {
    await client.query("BEGIN");
    transactionOpen = true;
    await client.query("SELECT pg_advisory_xact_lock($1, $2)", [GPS_POINT_WRITE_LOCK, 1]);

    const sessions = new Map();
    const validated = [];
    for (const raw of points) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new ApiError(400, "Every GPS point must be an object.");
      }
      const sessionId = Number(raw.session_id);
      if (!Number.isSafeInteger(sessionId) || sessionId <= 0) {
        throw new ApiError(400, "A valid tracking session ID is required.");
      }
      if (!sessions.has(sessionId)) {
        const session = await client.query(
          `SELECT id, started_at, expires_at, status
           FROM public.field_tracking_sessions
           WHERE id = $1 AND employee_id = $2`,
          [sessionId, employee.id]
        );
        if (!session.rows[0]) throw new ApiError(403, "Tracking session not found.");
        if (session.rows[0].status !== "active" ||
            new Date(session.rows[0].expires_at).getTime() <= Date.now()) {
          throw new ApiError(409, "This tracking session is stopped or expired.");
        }
        sessions.set(sessionId, session.rows[0]);
      }

      const session = sessions.get(sessionId);
      const coords = validateCoordinates(raw.latitude, raw.longitude);
      const accuracy = raw.accuracy_meters === undefined || raw.accuracy_meters === null
        ? null
        : Number(raw.accuracy_meters);
      if (accuracy !== null && (!Number.isFinite(accuracy) || accuracy < 0)) {
        throw new ApiError(400, "GPS accuracy is invalid.");
      }
      const capturedAt = raw.captured_at ? new Date(raw.captured_at) : new Date();
      if (Number.isNaN(capturedAt.getTime())) throw new ApiError(400, "GPS timestamp is invalid.");
const capturedAtMs = capturedAt.getTime();
const sessionStartedAtMs = new Date(session.started_at).getTime();
const sessionExpiresAtMs = new Date(session.expires_at).getTime();

// GPS points captured after session expiry are never accepted.
if (capturedAtMs > sessionExpiresAtMs) {
  throw new ApiError(409, "GPS point is outside the tracking session.");
}

// Allow a maximum 5-second device timestamp difference
// immediately before tracking session starts.
if (capturedAtMs < sessionStartedAtMs) {
  const earlyByMs = sessionStartedAtMs - capturedAtMs;

  if (earlyByMs > SESSION_START_TIMESTAMP_TOLERANCE_MS) {
    throw new ApiError(409, "GPS point is outside the tracking session.");
  }

  // Normalize the initial GPS timestamp to session start.
  capturedAt.setTime(sessionStartedAtMs);
}

      const speed = raw.speed_mps == null ? null : Number(raw.speed_mps);
      const heading = raw.heading_degrees == null ? null : Number(raw.heading_degrees);
      if (speed !== null && (!Number.isFinite(speed) || speed < 0)) {
        throw new ApiError(400, "GPS speed is invalid.");
      }
      if (heading !== null && (!Number.isFinite(heading) || heading < 0 || heading > 360)) {
        throw new ApiError(400, "GPS heading is invalid.");
      }
      const devicePointId = raw.device_point_id == null || raw.device_point_id === ""
        ? null
        : String(raw.device_point_id);
      if (devicePointId !== null && devicePointId.length > 128) {
        throw new ApiError(400, "GPS point ID is invalid.");
      }

      validated.push({
        sessionId,
        latitude: coords.latitude,
        longitude: coords.longitude,
        accuracy,
        speed,
        heading,
        capturedAt: capturedAt.toISOString(),
        devicePointId,
      });
    }

    validated.sort((left, right) =>
      left.capturedAt.localeCompare(right.capturedAt) ||
      String(left.devicePointId || "").localeCompare(String(right.devicePointId || ""))
    );

    const inserted = [];
    const chunkSize = 100;
    for (let offset = 0; offset < validated.length; offset += chunkSize) {
      const chunk = validated.slice(offset, offset + chunkSize);
      if (!chunk.length) continue;
      const values = [];
      const placeholders = chunk.map((point, index) => {
        const base = index * 9;
        values.push(
          employee.id, point.sessionId, point.devicePointId, point.latitude,
          point.longitude, point.accuracy, point.speed, point.heading, point.capturedAt
        );
        return `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7},$${base + 8},$${base + 9})`;
      });
      const result = await client.query(
        `INSERT INTO public.field_tracking_points
         (employee_id, session_id, device_point_id, latitude, longitude,
          accuracy_meters, speed_mps, heading_degrees, captured_at)
         VALUES ${placeholders.join(",")}
         ON CONFLICT DO NOTHING
         RETURNING *`,
        values
      );
      inserted.push(...result.rows);
    }

    inserted.sort((left, right) =>
      new Date(left.captured_at).getTime() - new Date(right.captured_at).getTime() ||
      Number(left.id) - Number(right.id)
    );
    for (const point of inserted) {
      await closeOrUpdateStop(
        client,
        Number(point.session_id),
        employee.id,
        Number(point.latitude),
        Number(point.longitude),
        new Date(point.captured_at).toISOString(),
        point.accuracy_meters == null ? null : Number(point.accuracy_meters),
        Number(point.id)
      );
    }

    await client.query("COMMIT");
    transactionOpen = false;
    return inserted;
  } catch (error) {
    if (transactionOpen) await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function uploadHeartbeat(req) {
  const employee = await resolveEmployeeForUser(req);
  const body = req.body || {};
  const sessionId = body.session_id == null ? null : Number(body.session_id);
  if (sessionId !== null && (!Number.isSafeInteger(sessionId) || sessionId <= 0)) {
    throw new ApiError(400, "A valid tracking session ID is required.");
  }
  if (sessionId) {
    const owned = await pool.query(
      `SELECT id FROM public.field_tracking_sessions WHERE id = $1 AND employee_id = $2`,
      [sessionId, employee.id]
    );
    if (!owned.rows[0]) throw new ApiError(403, "Tracking session not found.");
  }
  const status = String(body.status || "ACTIVE").toUpperCase();
  const allowed = new Set([
    "ACTIVE","GPS_DISABLED","LOCATION_PERMISSION_REVOKED","BACKGROUND_PERMISSION_RESTRICTED",
    "NETWORK_OFFLINE","AIRPLANE_MODE","SERVICE_STOPPED","DEVICE_UNREACHABLE",
    "SUSPECTED_INTERRUPTION","DEVICE_RESTARTED","BATTERY_CRITICAL","MANUALLY_STOPPED",
    "SESSION_EXPIRED","RESUMED"
  ]);
  if (!allowed.has(status)) throw new ApiError(400, "Invalid tracking status.");
  const timestamp = (value) => {
    if (!value) return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  };
  const heartbeatAt = timestamp(body.last_heartbeat_at) || new Date().toISOString();
  const lat = body.last_known_latitude == null ? null : Number(body.last_known_latitude);
  const lng = body.last_known_longitude == null ? null : Number(body.last_known_longitude);
  if ((lat !== null && (!Number.isFinite(lat) || lat < -90 || lat > 90)) ||
      (lng !== null && (!Number.isFinite(lng) || lng < -180 || lng > 180))) {
    throw new ApiError(400, "Last known GPS coordinates are invalid.");
  }
  const result = await pool.query(
    `INSERT INTO public.field_tracking_health
     (employee_id, session_id, status, last_heartbeat_at, last_gps_point_at,
      last_successful_sync_at, last_known_latitude, last_known_longitude,
      gps_status, network_status, location_permission_status, battery_level,
      interruption_started_at, interruption_detected_at, interruption_reason,
      tracking_resumed_at, updated_at)
     VALUES ($1,$2,$3::varchar(48),$4::timestamptz,$5,$6,$7,$8,$9,$10,$11,$12,
             CASE WHEN $3::varchar(48) IN ('ACTIVE','RESUMED') THEN NULL ELSE $4::timestamptz END,
             CASE WHEN $3::varchar(48) IN ('ACTIVE','RESUMED') THEN NULL ELSE NOW() END,
             CASE WHEN $3::varchar(48) IN ('ACTIVE','RESUMED') THEN NULL ELSE $13::text END,
             CASE WHEN $3::varchar(48) IN ('ACTIVE','RESUMED') THEN $4::timestamptz ELSE NULL END,NOW())
     ON CONFLICT (employee_id) DO UPDATE SET
       session_id = EXCLUDED.session_id,
       status = EXCLUDED.status,
       last_heartbeat_at = EXCLUDED.last_heartbeat_at,
       last_gps_point_at = COALESCE(EXCLUDED.last_gps_point_at, public.field_tracking_health.last_gps_point_at),
       last_successful_sync_at = COALESCE(EXCLUDED.last_successful_sync_at, public.field_tracking_health.last_successful_sync_at),
       last_known_latitude = COALESCE(EXCLUDED.last_known_latitude, public.field_tracking_health.last_known_latitude),
       last_known_longitude = COALESCE(EXCLUDED.last_known_longitude, public.field_tracking_health.last_known_longitude),
       gps_status = EXCLUDED.gps_status,
       network_status = EXCLUDED.network_status,
       location_permission_status = EXCLUDED.location_permission_status,
       battery_level = EXCLUDED.battery_level,
       interruption_started_at = EXCLUDED.interruption_started_at,
       interruption_detected_at = EXCLUDED.interruption_detected_at,
       interruption_reason = EXCLUDED.interruption_reason,
       tracking_resumed_at = EXCLUDED.tracking_resumed_at,
       updated_at = NOW()
     RETURNING *`,
    [
      employee.id, sessionId, status, heartbeatAt,
      timestamp(body.last_gps_point_at), timestamp(body.last_successful_sync_at),
      lat, lng, body.gps_status || null, body.network_status || null,
      body.location_permission_status || null,
      body.battery_level == null ? null : Math.max(0, Math.min(100, Number(body.battery_level))),
      String(body.reason || status),
    ]
  );
  if (status !== "ACTIVE" && status !== "RESUMED") {
    const open = await pool.query(
      `SELECT id FROM public.field_tracking_interruptions
       WHERE employee_id = $1 AND resumed_at IS NULL LIMIT 1`,
      [employee.id]
    );
    if (!open.rows[0]) {
      await pool.query(
        `INSERT INTO public.field_tracking_interruptions
         (employee_id, session_id, status, reason, classification, started_at, detected_at,
          last_known_latitude, last_known_longitude)
         VALUES ($1,$2,$3,$4,$5,$6,NOW(),$7,$8)`,
        [employee.id, sessionId, status, String(body.reason || status),
         body.classification === "inferred" ? "inferred" : "confirmed",
         heartbeatAt, lat, lng]
      );
    }
  } else {
    await pool.query(
      `UPDATE public.field_tracking_interruptions
       SET resumed_at = COALESCE(resumed_at,$2),
           duration_seconds = GREATEST(0, EXTRACT(EPOCH FROM ($2 - started_at))::int),
           updated_at = NOW()
       WHERE employee_id=$1 AND resumed_at IS NULL`,
      [employee.id, heartbeatAt]
    );
  }
  return result.rows[0];
}

async function uploadTrackingEvents(req) {
  const employee = await resolveEmployeeForUser(req);
  const events = Array.isArray(req.body?.events) ? req.body.events : [req.body];
  if (!events.length) throw new ApiError(400, "At least one tracking event is required.");
  if (events.length > 100) throw new ApiError(400, "A maximum of 100 events is allowed.");
  let accepted = 0;
  for (const raw of events) {
    if (!raw || typeof raw !== "object") throw new ApiError(400, "Every tracking event must be an object.");
    const eventType = String(raw.event_type || raw.status || "").toUpperCase();
    if (!eventType) throw new ApiError(400, "Tracking event type is required.");
    const sessionId = raw.session_id == null ? null : Number(raw.session_id);
    if (sessionId !== null) {
      const owned = await pool.query(
        `SELECT id FROM public.field_tracking_sessions WHERE id=$1 AND employee_id=$2`,
        [sessionId, employee.id]
      );
      if (!owned.rows[0]) throw new ApiError(403, "Tracking session not found.");
    }
    const parseTimestamp = (value) => {
      if (!value) return null;
      const date = new Date(value);
      return Number.isNaN(date.getTime()) ? null : date.toISOString();
    };
    const lat = raw.last_known_latitude == null ? null : Number(raw.last_known_latitude);
    const lng = raw.last_known_longitude == null ? null : Number(raw.last_known_longitude);
    const result = await pool.query(
      `INSERT INTO public.field_tracking_events
       (employee_id, session_id, device_event_id, event_type, classification, reason, source,
        device_timestamp, server_detected_at, last_known_latitude, last_known_longitude,
        last_gps_point_at, last_heartbeat_at, metadata)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW(),$9,$10,$11,$12,$13::jsonb)
       ON CONFLICT DO NOTHING
       RETURNING *`,
      [
        employee.id, sessionId,
        raw.device_event_id ? String(raw.device_event_id).slice(0, 128) : null,
        eventType, raw.classification === "inferred" ? "inferred" : "confirmed",
        raw.reason || null, String(raw.source || "android").slice(0, 32),
        parseTimestamp(raw.device_timestamp), lat, lng,
        parseTimestamp(raw.last_gps_point_at), parseTimestamp(raw.last_heartbeat_at),
        JSON.stringify(raw.metadata && typeof raw.metadata === "object" ? raw.metadata : {}),
      ]
    );
    if (!result.rows[0]) continue;
    accepted += 1;
    if (eventType === "RESUMED" || eventType === "ACTIVE") {
      await pool.query(
        `UPDATE public.field_tracking_interruptions
         SET resumed_at=COALESCE(resumed_at,NOW()),
             duration_seconds=GREATEST(0,EXTRACT(EPOCH FROM (NOW()-started_at))::int),
             updated_at=NOW()
         WHERE employee_id=$1 AND resumed_at IS NULL`,
        [employee.id]
      );
      continue;
    }
    const open = await pool.query(
      `SELECT id FROM public.field_tracking_interruptions
       WHERE employee_id=$1 AND resumed_at IS NULL LIMIT 1`,
      [employee.id]
    );
    if (open.rows[0]) continue;
    const interruption = await pool.query(
      `INSERT INTO public.field_tracking_interruptions
       (employee_id, session_id, event_id, status, reason, classification,
        started_at, detected_at, last_known_latitude, last_known_longitude)
       VALUES ($1,$2,$3,$4,$5,$6,COALESCE($7::timestamptz,NOW()),NOW(),$8,$9)
       RETURNING id`,
      [
        employee.id, sessionId, result.rows[0].id, eventType,
        raw.reason || eventType,
        raw.classification === "inferred" ? "inferred" : "confirmed",
        parseTimestamp(raw.device_timestamp), lat, lng,
      ]
    );
    await pool.query(
      `INSERT INTO public.field_tracking_alerts
       (employee_id,session_id,event_id,interruption_id,event_type,status,title,classification)
       VALUES ($1,$2,$3,$4,$5,'open',$6,$7)`,
      [
        employee.id, sessionId, result.rows[0].id, interruption.rows[0].id,
        eventType, `Employee tracking interrupted: ${eventType}`,
        raw.classification === "inferred" ? "inferred" : "confirmed",
      ]
    );
  }
  return { accepted };
}

async function getTrackingAlerts(req) {
  const result = await pool.query(
    `SELECT a.*, e.employee_name, e.employee_code
     FROM public.field_tracking_alerts a
     JOIN public.employees e ON e.id=a.employee_id
     WHERE ($1::varchar IS NULL OR a.status=$1)
       AND ($2::varchar IS NULL OR a.event_type=$2)
       AND ($3::bigint IS NULL OR a.employee_id=$3)
       AND ($4::date IS NULL OR a.server_detected_at::date=$4)
     ORDER BY a.server_detected_at DESC LIMIT 500`,
    [
      req.query.status || null,
      req.query.event_type || null,
      req.query.employee_id ? Number(req.query.employee_id) : null,
      req.query.date || null,
    ]
  );
  return result.rows;
}

async function getHistory(req) {
  const employee = await resolveEmployeeForUser(req);
  const conditions = ["s.employee_id = $1"];
  const values = [employee.id];
  if (req.query.start_date) {
    values.push(req.query.start_date);
    conditions.push(`s.started_at >= $${values.length}::date`);
  }
  if (req.query.end_date) {
    values.push(req.query.end_date);
    conditions.push(`s.started_at < ($${values.length}::date + 1)`);
  }
  const result = await pool.query(
    `SELECT s.*,
      (SELECT COUNT(*)::int FROM public.field_tracking_points p WHERE p.session_id = s.id) AS point_count,
      (SELECT COUNT(*)::int FROM public.field_tracking_stops t WHERE t.session_id = s.id AND t.duration_seconds >= ${STOP_MINIMUM_SECONDS}) AS stop_count,
      (SELECT COUNT(*)::int FROM public.field_tracking_leads l WHERE l.tracking_session_id = s.id) AS lead_count,
      (SELECT COUNT(*)::int FROM public.field_tracking_leads l WHERE l.tracking_session_id = s.id AND l.status = 'converted') AS converted_lead_count
     FROM public.field_tracking_sessions s
     WHERE ${conditions.join(" AND ")}
     ORDER BY s.started_at DESC`,
    values
  );
  return { employee, sessions: await hydrateDailyStatistics(result.rows) };
}

async function getRoute(req, sessionId) {
  if (isAdminView(req)) {
    const result = await pool.query(
      `SELECT p.* FROM public.field_tracking_points p
       WHERE p.session_id = $1
       ORDER BY p.captured_at`,
      [sessionId]
    );
    if (!result.rows.length) {
      const owner = await pool.query(
        "SELECT employee_id FROM public.field_tracking_sessions WHERE id = $1",
        [sessionId]
      );
      if (!owner.rows[0]) throw new ApiError(404, "Tracking session not found.");
    }
    return result.rows;
  }
  const employee = await resolveEmployeeForUser(req);
  const result = await pool.query(
    `SELECT p.* FROM public.field_tracking_points p
     JOIN public.field_tracking_sessions s ON s.id = p.session_id
     WHERE p.session_id = $1 AND s.employee_id = $2
     ORDER BY p.captured_at`,
    [sessionId, employee.id]
  );
  if (!result.rows.length) {
    const owner = await pool.query(
      "SELECT employee_id FROM public.field_tracking_sessions WHERE id = $1",
      [sessionId]
    );
    if (!owner.rows[0] || Number(owner.rows[0].employee_id) !== Number(employee.id)) {
      throw new ApiError(403, "Tracking session not found.");
    }
  }
  return result.rows;
}

async function getStops(req, sessionId) {
  if (!sessionId) throw new ApiError(400, "Tracking session ID is required.");
  if (isAdminView(req)) {
    const result = await pool.query(
      `SELECT s.*, e.employee_name
       FROM public.field_tracking_stops s
       JOIN public.employees e ON e.id = s.employee_id
       WHERE s.session_id = $1 AND s.duration_seconds >= $2
       ORDER BY s.started_at`,
      [sessionId, STOP_MINIMUM_SECONDS]
    );
    if (!result.rows.length) {
      const exists = await pool.query(
        "SELECT id FROM public.field_tracking_sessions WHERE id = $1",
        [sessionId]
      );
      if (!exists.rows[0]) throw new ApiError(404, "Tracking session not found.");
    }
    return result.rows;
  }
  const employee = await resolveEmployeeForUser(req);
  const result = await pool.query(
    `SELECT s.*, e.employee_name
     FROM public.field_tracking_stops s
     JOIN public.employees e ON e.id = s.employee_id
     WHERE s.session_id = $1 AND s.employee_id = $2 AND s.duration_seconds >= $3
     ORDER BY s.started_at`,
    [sessionId, employee.id, STOP_MINIMUM_SECONDS]
  );
  if (!result.rows.length) {
    const owner = await pool.query(
      "SELECT employee_id FROM public.field_tracking_sessions WHERE id = $1",
      [sessionId]
    );
    if (!owner.rows[0] || Number(owner.rows[0].employee_id) !== Number(employee.id)) {
      throw new ApiError(403, "Tracking session not found.");
    }
  }
  return result.rows;
}

async function getAdminActiveStatus() {
  const result = await pool.query(
    `SELECT EXISTS (
       SELECT 1
       FROM public.field_tracking_sessions
       WHERE status = 'active'
         AND expires_at > NOW()
     ) AS has_active_tracking`
  );

  return {
    has_active_tracking: result.rows[0].has_active_tracking,
  };
}

async function getAdminEmployees() {
  const result = await pool.query(
    `SELECT DISTINCT e.id AS employee_id, e.employee_name, e.employee_code
     FROM public.employees e
     JOIN public.users u
       ON u.employee_id = e.id
       OR (
         u.employee_id IS NULL
         AND LOWER(BTRIM(e.email)) = LOWER(BTRIM(u.email))
         AND (
           SELECT COUNT(*)
           FROM public.employees matched
           WHERE LOWER(BTRIM(matched.email)) = LOWER(BTRIM(u.email))
         ) = 1
       )
     JOIN public.permissions p
       ON p.key IN ('live_tracking.view', 'live_tracking.view_all')
      AND p.is_active = TRUE
     JOIN public.permission_modules m
       ON m.id = p.module_id
      AND m.is_active = TRUE
     WHERE e.status = 'active'
       AND u.status = 'active'
       AND u.account_status = 'approved'
       AND u.is_deleted = FALSE
       AND NOT EXISTS (
         SELECT 1
         FROM public.user_permissions denied
         WHERE denied.user_id = u.id
           AND denied.permission_id = p.id
           AND denied.effect = 'deny'
       )
       AND (
         EXISTS (
           SELECT 1
           FROM public.user_roles ur
           JOIN public.roles r
             ON r.id = ur.role_id
            AND r.is_active = TRUE
           JOIN public.role_permissions rp
             ON rp.role_id = ur.role_id
           WHERE ur.user_id = u.id
             AND rp.permission_id = p.id
         )
         OR EXISTS (
           SELECT 1
           FROM public.user_permissions granted
           WHERE granted.user_id = u.id
             AND granted.permission_id = p.id
             AND granted.effect = 'grant'
         )
       )
     ORDER BY e.employee_name`,
  );
  return result.rows;
}

async function getAdminLive(req) {
  const employeeIds = req.query.employee_ids
    ? String(req.query.employee_ids).split(",").map(Number).filter(Number.isSafeInteger)
    : null;
  const values = [];
  let filter = "";
  if (employeeIds?.length) {
    values.push(employeeIds);
    filter = `AND s.employee_id = ANY($1::bigint[])`;
  }
  const result = await pool.query(
    `SELECT s.id AS session_id, s.started_at, s.expires_at, s.status,
            e.id AS employee_id, e.employee_name, e.employee_code,
            p.latitude, p.longitude, p.accuracy_meters, p.heading_degrees, p.speed_mps, p.captured_at,
            (
              SELECT COALESCE(
                json_agg(json_build_object(
                  'latitude', sp.latitude,
                  'longitude', sp.longitude,
                  'started_at', sp.started_at,
                  'ended_at', sp.ended_at,
                  'duration_seconds', sp.duration_seconds
                ) ORDER BY sp.started_at),
                '[]'::json
              )
              FROM public.field_tracking_stops sp
              WHERE sp.session_id = s.id
                AND sp.duration_seconds >= ${STOP_MINIMUM_SECONDS}
            ) AS stops
     FROM public.field_tracking_sessions s
     JOIN public.employees e ON e.id = s.employee_id
     LEFT JOIN LATERAL (
       SELECT latitude, longitude, accuracy_meters, heading_degrees, speed_mps, captured_at
       FROM public.field_tracking_points
       WHERE session_id = s.id
       ORDER BY captured_at DESC LIMIT 1
     ) p ON TRUE
     WHERE s.status = 'active' ${filter}
     ORDER BY e.employee_name`,
    values
  );
  return hydrateDailyStatistics(result.rows);
}

async function getAdminLiveDashboard(req) {
  const employeeIds = req.query.employee_ids
    ? String(req.query.employee_ids).split(",").map(Number).filter(Number.isSafeInteger)
    : null;
  const values = [];
  let filter = "";
  if (employeeIds?.length) {
    values.push(employeeIds);
    filter = `AND s.employee_id = ANY($1::bigint[])`;
  }
  const result = await pool.query(
    `SELECT s.id AS session_id, s.started_at, s.expires_at, s.status,
            e.id AS employee_id, e.employee_name, e.employee_code,
            p.latitude, p.longitude, p.accuracy_meters, p.heading_degrees, p.speed_mps, p.captured_at,
            (
              SELECT COALESCE(
                json_agg(json_build_object(
                  'latitude', sp.latitude,
                  'longitude', sp.longitude,
                  'started_at', sp.started_at,
                  'ended_at', sp.ended_at,
                  'duration_seconds', sp.duration_seconds
                ) ORDER BY sp.started_at),
                '[]'::json
              )
              FROM public.field_tracking_stops sp
              WHERE sp.session_id = s.id
                AND sp.duration_seconds >= ${STOP_MINIMUM_SECONDS}
            ) AS stops
     FROM public.field_tracking_sessions s
     JOIN public.employees e ON e.id = s.employee_id
     LEFT JOIN LATERAL (
       SELECT latitude, longitude, accuracy_meters, heading_degrees, speed_mps, captured_at
       FROM public.field_tracking_points
       WHERE session_id = s.id
       ORDER BY captured_at DESC, id DESC
       LIMIT 1
     ) p ON TRUE
     WHERE s.status = 'active'
       AND s.expires_at > NOW()
       ${filter}
     ORDER BY e.employee_name`,
    values
  );
  const employees = result.rows;
  return {
    has_active_tracking: employees.length > 0,
    employees,
  };
}


async function getAdminHistory(req) {
  const conditions = [];
  const values = [];
  if (req.query.employee_id) {
    values.push(Number(req.query.employee_id));
    conditions.push(`s.employee_id = $${values.length}`);
  }
  if (req.query.start_date) {
    values.push(req.query.start_date);
    conditions.push(`s.started_at >= $${values.length}::date`);
  }
  if (req.query.end_date) {
    values.push(req.query.end_date);
    conditions.push(`s.started_at < ($${values.length}::date + 1)`);
  }
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const result = await pool.query(
    `SELECT s.*, e.employee_name, e.employee_code,
      (SELECT COUNT(*)::int FROM public.field_tracking_points p WHERE p.session_id=s.id) AS point_count,
      (SELECT COUNT(*)::int FROM public.field_tracking_stops t WHERE t.session_id=s.id AND t.duration_seconds >= ${STOP_MINIMUM_SECONDS}) AS stop_count,
      (SELECT COUNT(*)::int FROM public.field_tracking_leads l WHERE l.tracking_session_id=s.id) AS lead_count,
      (SELECT COUNT(*)::int FROM public.field_tracking_leads l WHERE l.tracking_session_id=s.id AND l.status='converted') AS converted_lead_count
     FROM public.field_tracking_sessions s
     JOIN public.employees e ON e.id=s.employee_id
     ${where}
     ORDER BY s.started_at DESC`,
    values
  );
  return await hydrateDailyStatistics(result.rows);
}

function parseUtcDay(dateValue) {
  const date = String(dateValue || "");
  const start = new Date(`${date}T00:00:00.000+05:30`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      Number.isNaN(start.getTime())) {
    throw new ApiError(400, "A valid tracking date is required.");
  }
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  return { date, start: start.toISOString(), end: end.toISOString() };
}


const FIELD_TRACKING_OSRM_URL =
  process.env.FIELD_TRACKING_OSRM_URL ||
  "https://router.project-osrm.org";

const FIELD_TRACKING_MATCH_TIMEOUT_MS = 15000;
const FIELD_TRACKING_MATCH_MAX_POINTS = 10;
const FIELD_TRACKING_MATCH_MAX_GAP_SECONDS = 120;
const FIELD_TRACKING_MATCH_MAX_SPEED_MPS = 55;
const FIELD_TRACKING_MATCH_MAX_ACCURACY_METERS = 200;
const FIELD_TRACKING_MIN_MATCH_CONFIDENCE = Number(
  process.env.FIELD_TRACKING_MIN_MATCH_CONFIDENCE || 0.5
);

// Road matching cache - process local, no database/schema changes.
const FIELD_TRACKING_ROUTE_CACHE_TTL_MS = 5 * 60 * 1000;
const FIELD_TRACKING_ROUTE_FAILURE_CACHE_TTL_MS = 20 * 1000;
const FIELD_TRACKING_ROUTE_CACHE_MAX_ENTRIES = 500;

const fieldTrackingRouteCache = new Map();
const fieldTrackingRouteInFlight = new Map();
const FIELD_TRACKING_MATCH_CHUNK_CACHE_MAX_ENTRIES = 2000;
const fieldTrackingMatchChunkCache = new Map();
const fieldTrackingMatchChunkInFlight = new Map();

const FIELD_TRACKING_OSRM_MAX_CONCURRENT = 2;
const FIELD_TRACKING_OSRM_MAX_QUEUE = 20;

// Persistent road-route gap recovery configuration.
const FIELD_TRACKING_GAP_RECOVERY_TIMEOUT_MS = 15000;
const FIELD_TRACKING_GAP_RECOVERY_MAX_ATTEMPTS = 6;
const FIELD_TRACKING_GAP_RECOVERY_MAX_SNAP_METERS = 100;
const FIELD_TRACKING_GAP_RECOVERY_MAX_SPEED_MPS = 55;
const FIELD_TRACKING_GAP_RECOVERY_MAX_STRAIGHT_RATIO = 8;

const FIELD_TRACKING_GAP_RECOVERY_RETRY_DELAYS_MS = [
  30000,
  120000,
  600000,
  1800000,
  3600000,
];

const fieldTrackingGapRecoveryInFlight = new Map();
const fieldTrackingGapScanCache = new Map();

let activeOsrmRequests = 0;
const osrmRequestQueue = [];

function runOsrmWithLimit(task) {
  return new Promise((resolve, reject) => {
    const execute = () => {
      activeOsrmRequests++;

      Promise.resolve()
        .then(task)
        .then(resolve, reject)
        .finally(() => {
          activeOsrmRequests--;

          const next = osrmRequestQueue.shift();
          if (next) next();
        });
    };

    if (activeOsrmRequests < FIELD_TRACKING_OSRM_MAX_CONCURRENT) {
      execute();
    } else if (
      osrmRequestQueue.length < FIELD_TRACKING_OSRM_MAX_QUEUE
    ) {
      osrmRequestQueue.push(execute);
    } else {
      reject(new Error("OSRM request queue is full."));
    }
  });
}

function getRoutePointsSignature(points) {
  return crypto.createHash("sha256")
    .update(points.map((point) => [
      point.id,
      point.latitude,
      point.longitude,
      point.accuracy_meters,
      point.captured_at,
    ].join(":")).join("|"))
    .digest("hex");
}



function validateRecoveredRoute(startPoint, endPoint, route, elapsedSeconds) {
  const coordinates = route?.geometry?.coordinates;

  if (
    route?.geometry?.type !== "LineString" ||
    !Array.isArray(coordinates) ||
    coordinates.length < 2 ||
    !coordinates.every((coordinate) =>
      Array.isArray(coordinate) &&
      Number.isFinite(Number(coordinate[0])) &&
      Number(coordinate[0]) >= -180 &&
      Number(coordinate[0]) <= 180 &&
      Number.isFinite(Number(coordinate[1])) &&
      Number(coordinate[1]) >= -90 &&
      Number(coordinate[1]) <= 90
    )
  ) {
    return { accepted: false, reason: "invalid_geometry" };
  }

  const startSnap = haversineMeters(
    Number(startPoint.latitude),
    Number(startPoint.longitude),
    Number(route.geometry.coordinates[0][1]),
    Number(route.geometry.coordinates[0][0])
  );

  const lastCoordinate = coordinates[coordinates.length - 1];

  const endSnap = haversineMeters(
    Number(endPoint.latitude),
    Number(endPoint.longitude),
    Number(lastCoordinate[1]),
    Number(lastCoordinate[0])
  );

  if (
    startSnap > FIELD_TRACKING_GAP_RECOVERY_MAX_SNAP_METERS ||
    endSnap > FIELD_TRACKING_GAP_RECOVERY_MAX_SNAP_METERS
  ) {
    return { accepted: false, reason: "endpoint_snap_too_far" };
  }

  const routeDistance = Number(route.distance);
  const routeDuration = Number(route.duration);

  const straightDistance = haversineMeters(
    Number(startPoint.latitude),
    Number(startPoint.longitude),
    Number(endPoint.latitude),
    Number(endPoint.longitude)
  );

  if (
    !Number.isFinite(routeDistance) ||
    routeDistance <= 0 ||
    !Number.isFinite(routeDuration) ||
    routeDuration <= 0
  ) {
    return { accepted: false, reason: "invalid_route_metrics" };
  }

  if (
    straightDistance > 5 &&
    routeDistance / straightDistance >
      FIELD_TRACKING_GAP_RECOVERY_MAX_STRAIGHT_RATIO
  ) {
    return { accepted: false, reason: "detour_ratio_too_high" };
  }

  if (
    Number.isFinite(elapsedSeconds) &&
    elapsedSeconds > 0 &&
    routeDistance / elapsedSeconds >
      FIELD_TRACKING_GAP_RECOVERY_MAX_SPEED_MPS
  ) {
    return { accepted: false, reason: "impossible_average_speed" };
  }

  return {
    accepted: true,
    geometry: {
      type: "LineString",
      coordinates: coordinates.map((coordinate) => [
        Number(coordinate[0]),
        Number(coordinate[1]),
      ]),
    },
    distanceMeters: routeDistance,
    durationSeconds: routeDuration,
    startSnapMeters: startSnap,
    endSnapMeters: endSnap,
  };
}

async function requestOsrmRecoveredRoute(startPoint, endPoint) {
  const coordinates = [
    `${Number(startPoint.longitude)},${Number(startPoint.latitude)}`,
    `${Number(endPoint.longitude)},${Number(endPoint.latitude)}`,
  ].join(";");

  const url = new URL(
    `/route/v1/driving/${coordinates}`,
    FIELD_TRACKING_OSRM_URL
  );

  url.searchParams.set("overview", "full");
  url.searchParams.set("geometries", "geojson");
  url.searchParams.set("steps", "false");
  url.searchParams.set("alternatives", "false");

  return runOsrmWithLimit(async () => {
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      FIELD_TRACKING_GAP_RECOVERY_TIMEOUT_MS
    );

    try {
      const response = await fetch(url, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });

      if (!response.ok) {
        const body = await response.text();
        const error = new Error(
          `OSRM route returned HTTP ${response.status}: ${body.slice(0, 500)}`
        );
        error.status = response.status;
        throw error;
      }

      const result = await response.json();

      if (
        result.code !== "Ok" ||
        !Array.isArray(result.routes) ||
        !result.routes.length
      ) {
        return {
          accepted: false,
          reason: "no_road_route",
        };
      }

      const elapsedSeconds = (
        new Date(endPoint.captured_at).getTime() -
        new Date(startPoint.captured_at).getTime()
      ) / 1000;

      return validateRecoveredRoute(
        startPoint,
        endPoint,
        result.routes[0],
        elapsedSeconds
      );
    } finally {
      clearTimeout(timeout);
    }
  });
}

function normalizeMatchedRouteGeometry(geometry) {
  if (!geometry || !Array.isArray(geometry.coordinates)) {
    return [];
  }

  if (geometry.type === "LineString") {
    return geometry.coordinates.length >= 2
      ? [geometry.coordinates]
      : [];
  }

  if (geometry.type === "MultiLineString") {
    return geometry.coordinates.filter(
      (line) => Array.isArray(line) && line.length >= 2
    );
  }

  return [];
}

function findNearestMatchedCoordinate(line, location) {
  if (!Array.isArray(line) || !Array.isArray(location)) {
    return { index: -1, distance: Infinity };
  }

  let nearestIndex = -1;
  let nearestDistance = Infinity;

  for (let i = 0; i < line.length; i++) {
    const coordinate = line[i];
    const distance = haversineMeters(
      Number(location[1]),
      Number(location[0]),
      Number(coordinate[1]),
      Number(coordinate[0])
    );

    if (distance < nearestDistance) {
      nearestDistance = distance;
      nearestIndex = i;
    }
  }

  return { index: nearestIndex, distance: nearestDistance };
}

function appendMatchedRouteGeometry(
  existingGeometry,
  incomingGeometry,
  matchedSegments = [],
  anchorPointId = null
) {
  const existingLines = normalizeMatchedRouteGeometry(existingGeometry)
    .map((line) => line.map((coordinate) => [...coordinate]));

  const segments = Array.isArray(matchedSegments)
    ? matchedSegments.filter((segment) =>
        Array.isArray(segment.coordinates) &&
        segment.coordinates.length >= 2 &&
        Array.isArray(segment.tracepoints)
      )
    : [];

  if (!segments.length) {
    const incomingLines = normalizeMatchedRouteGeometry(incomingGeometry);
    return {
      geometry: {
        type: "MultiLineString",
        coordinates: [
          ...existingLines,
          ...incomingLines.map((line) =>
            line.map((coordinate) => [...coordinate])
          ),
        ],
      },
      continuityVerified: !existingLines.length,
    };
  }

  let anchorFound = existingLines.length === 0;
  let previousSegment = null;
  let continuityVerified = true;

  for (const segment of segments) {
    const line = segment.coordinates;
    const tracepoints = segment.tracepoints;

    if (!existingLines.length) {
      existingLines.push(line.map((coordinate) => [...coordinate]));
      previousSegment = segment;
      continue;
    }

    if (!anchorFound) {
      const anchor = tracepoints.find(
        (tracepoint) =>
          tracepoint.pointId != null &&
          String(tracepoint.pointId) === String(anchorPointId) &&
          Array.isArray(tracepoint.snappedLocation)
      );

      if (!anchor) {
        continue;
      }

      const lastLine = existingLines[existingLines.length - 1];
      const lastCoordinate = lastLine[lastLine.length - 1];

      const oldEndpointDistance = haversineMeters(
        Number(lastCoordinate[1]),
        Number(lastCoordinate[0]),
        Number(anchor.snappedLocation[1]),
        Number(anchor.snappedLocation[0])
      );

      const nearest = findNearestMatchedCoordinate(
        line,
        anchor.snappedLocation
      );

      anchorFound = true;
      previousSegment = segment;

      if (
        oldEndpointDistance <= 30 &&
        nearest.index >= 0 &&
        nearest.distance <= 30 &&
        nearest.index < line.length - 1
      ) {
        lastLine.push(
          ...line.slice(nearest.index + 1).map(
            (coordinate) => [...coordinate]
          )
        );
      } else {
        existingLines.push(line.map((coordinate) => [...coordinate]));
        continuityVerified = false;
      }

      continue;
    }

    const sharedPoints = tracepoints
      .filter((currentTracepoint) =>
        currentTracepoint.pointId &&
        Array.isArray(currentTracepoint.snappedLocation)
      )
      .map((currentTracepoint) => {
        const previousTracepoint = previousSegment?.tracepoints?.find(
          (item) =>
            item.pointId === currentTracepoint.pointId &&
            Array.isArray(item.snappedLocation)
        );

        return previousTracepoint
          ? {
              previous: previousTracepoint,
              current: currentTracepoint,
            }
          : null;
      })
      .filter(Boolean)
      .sort((a, b) =>
        b.current.inputIndex - a.current.inputIndex
      );

    // Don chunks madhla latest common GPS point anchor mhanun vapra.
    const sharedPoint = sharedPoints[0] || null;

    const lastLine = existingLines[existingLines.length - 1];
    const lastCoordinate = lastLine[lastLine.length - 1];

    if (sharedPoint) {
      const sharedDistance = haversineMeters(
        Number(sharedPoint.previous.snappedLocation[1]),
        Number(sharedPoint.previous.snappedLocation[0]),
        Number(sharedPoint.current.snappedLocation[1]),
        Number(sharedPoint.current.snappedLocation[0])
      );

      const endpointDistance = haversineMeters(
        Number(lastCoordinate[1]),
        Number(lastCoordinate[0]),
        Number(sharedPoint.current.snappedLocation[1]),
        Number(sharedPoint.current.snappedLocation[0])
      );

      const nearest = findNearestMatchedCoordinate(
        line,
        sharedPoint.current.snappedLocation
      );

      if (
        sharedDistance <= 30 &&
        endpointDistance <= 30 &&
        nearest.index >= 0 &&
        nearest.distance <= 30 &&
        nearest.index < line.length - 1
      ) {
        lastLine.push(
          ...line.slice(nearest.index + 1).map(
            (coordinate) => [...coordinate]
          )
        );
        previousSegment = segment;
        continue;
      }
    }

    // Connection verify nahi zala: separate road segment, no fake line.
    existingLines.push(line.map((coordinate) => [...coordinate]));
    previousSegment = segment;
    continuityVerified = false;
  }

  if (!anchorFound) {
    // Existing endpoint la overlap match nahi: incoming geometry separate theva.
    for (const segment of segments) {
      existingLines.push(
        segment.coordinates.map((coordinate) => [...coordinate])
      );
    }
    continuityVerified = false;
  }

  return {
    geometry: existingLines.length
      ? { type: "MultiLineString", coordinates: existingLines }
      : null,
    continuityVerified,
  };
}

async function getCachedSessionRoadRoute(sessionId, routeDate, points) {
  const numericSessionId = Number(sessionId);

  if (!Number.isSafeInteger(numericSessionId) || numericSessionId <= 0) {
    throw new Error("Invalid Field Tracking session ID.");
  }

  const cacheKey = `${numericSessionId}:${routeDate}`;
  const sortedPoints = [...points].sort((a, b) =>
    new Date(a.captured_at).getTime() -
      new Date(b.captured_at).getTime() ||
    Number(a.id) - Number(b.id)
  );

  const signature = getRoutePointsSignature(sortedPoints);
  const cached = fieldTrackingRouteCache.get(cacheKey);

  if (
    cached &&
    cached.signature === signature &&
    cached.expiresAt > Date.now()
  ) {
    return cached.result;
  }

  const requestKey = `${cacheKey}:${signature}`;
  const existingRequest = fieldTrackingRouteInFlight.get(requestKey);

  if (existingRequest) {
    return existingRequest;
  }

  const request = (async () => {
    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      // First request asel tar row create kara.
      // ON CONFLICT mule simultaneous first requests safe rahtil.
      await client.query(
        `INSERT INTO public.field_tracking_matched_routes
          (session_id, route_date, match_status)
         VALUES ($1, $2::date, 'pending')
         ON CONFLICT (session_id, route_date) DO NOTHING`,
        [numericSessionId, routeDate]
      );

      // Same session/date route ekach veli update hou naye.
      const savedResult = await client.query(
        `SELECT route_geometry,
                match_status,
                match_confidence,
                matched_point_count,
                last_point_id,
                last_captured_at
         FROM public.field_tracking_matched_routes
         WHERE session_id = $1
           AND route_date = $2::date
         FOR UPDATE`,
        [numericSessionId, routeDate]
      );

      const saved = savedResult.rows[0];

      const existingGeometry = saved.route_geometry || null;
      const existingCount = Number(saved.matched_point_count || 0);
      const lastPointId = saved.last_point_id == null
        ? null
        : BigInt(saved.last_point_id);

      if (!sortedPoints.length) {
        const emptyResult = {
          match_status: saved.match_status || "insufficient_points",
          route_geometry: existingGeometry,
          match_confidence: saved.match_confidence == null
            ? null
            : Number(saved.match_confidence),
          matched_point_count: existingCount,
        };

        await client.query("COMMIT");
        return emptyResult;
      }

      // New uploads identify karayche using monotonically increasing DB IDs.
      let newPoints = lastPointId === null
        ? sortedPoints
        : sortedPoints.filter(
            (point) => BigInt(point.id) > lastPointId
          );

      if (!newPoints.length) {
        const savedRoute = {
          match_status: saved.match_status || "insufficient_points",
          route_geometry: existingGeometry,
          match_confidence: saved.match_confidence == null
            ? null
            : Number(saved.match_confidence),
          matched_point_count: existingCount,
        };

        await client.query("COMMIT");
        return savedRoute;
      }

      // Offline uploads mule old captured_at points late aale tar
      // chronological route rebuild karava lagel.
      const firstNewCaptureTime = Math.min(
        ...newPoints.map((point) =>
          new Date(point.captured_at).getTime()
        )
      );

      const isOutOfOrder = saved.last_captured_at != null &&
        firstNewCaptureTime <=
          new Date(saved.last_captured_at).getTime();

      let pointsToMatch;
      let isRebuild = false;

      if (lastPointId === null || isOutOfOrder) {
        pointsToMatch = sortedPoints;
        isRebuild = isOutOfOrder;
      } else {
        // Existing route chya last points cha overlap gheun
        // navin route continuity maintain kara.
        const previousPoints = sortedPoints.filter(
          (point) => BigInt(point.id) <= lastPointId
        );

        const overlapPoints = previousPoints.slice(-3);

        pointsToMatch = [
          ...overlapPoints,
          ...newPoints,
        ];
      }

let matchedResult;

if (pointsToMatch.length < 2) {
  matchedResult = {
    match_status: existingGeometry ? "partial_match" : "insufficient_points",
    route_geometry: null,
    match_confidence: null,
  };
} else {
  matchedResult = await matchSessionRoadRoute(pointsToMatch);
}

      // OSRM failure/rate limit asel tar watermark advance karu naka.
      // Next request la same points retry hotil.
      if (!matchedResult.route_geometry) {
        const failureResult = {
          match_status: existingGeometry
            ? (matchedResult.match_status === "partial_match"
                ? "partial_match"
                : saved.match_status)
            : matchedResult.match_status,
          route_geometry: existingGeometry,
          match_confidence: saved.match_confidence == null
            ? matchedResult.match_confidence
            : Number(saved.match_confidence),
          matched_point_count: matchedResult.match_status === "insufficient_points"
            ? sortedPoints.length
            : existingGeometry
              ? sortedPoints.length
              : existingCount,
        };

        await client.query(
          `UPDATE public.field_tracking_matched_routes
           SET match_status = $3,
               updated_at = NOW()
           WHERE session_id = $1
             AND route_date = $2::date`,
          [
            numericSessionId,
            routeDate,
            failureResult.match_status || matchedResult.match_status,
          ]
        );

        await client.query("COMMIT");
        return failureResult;
      }

      const mergeResult = appendMatchedRouteGeometry(
        isRebuild ? null : existingGeometry,
        matchedResult.route_geometry,
        matchedResult.matched_segments || [],
        isRebuild || lastPointId === null
          ? null
          : String(lastPointId)
      );

      const finalGeometry = mergeResult.geometry;
      const continuityVerified = mergeResult.continuityVerified;

      const previousConfidence = saved.match_confidence == null
        ? null
        : Number(saved.match_confidence);

      const incomingConfidence = matchedResult.match_confidence == null
        ? null
        : Number(matchedResult.match_confidence);

      const finalConfidence = previousConfidence === null
        ? incomingConfidence
        : incomingConfidence === null
          ? previousConfidence
          : Math.min(previousConfidence, incomingConfidence);

      const finalStatus = !continuityVerified
        ? "partial_match"
        : isRebuild || !existingGeometry
          ? matchedResult.match_status
          : (
              saved.match_status === "matched" &&
              matchedResult.match_status === "matched"
                ? "matched"
                : "partial_match"
            );

      const processedCount = isRebuild
        ? sortedPoints.length
        : existingCount + newPoints.length;

      const highestPointId = newPoints.reduce(
        (highest, point) => {
          const current = BigInt(point.id);
          return current > highest ? current : highest;
        },
        lastPointId === null ? 0n : lastPointId
      );

      const latestCapturedAt = sortedPoints.reduce(
        (latest, point) => {
          const timestamp = new Date(point.captured_at).getTime();
          return timestamp > latest ? timestamp : latest;
        },
        0
      );

      await client.query(
        `UPDATE public.field_tracking_matched_routes
         SET route_geometry = $3::jsonb,
             match_status = $4,
             match_confidence = $5,
             matched_point_count = $6,
             last_point_id = $7,
             last_captured_at = $8::timestamptz,
             updated_at = NOW()
         WHERE session_id = $1
           AND route_date = $2::date`,
        [
          numericSessionId,
          routeDate,
          JSON.stringify(finalGeometry),
          finalStatus,
          finalConfidence,
          processedCount,
          highestPointId.toString(),
          new Date(latestCapturedAt).toISOString(),
        ]
      );

      await client.query("COMMIT");

      return {
        match_status: finalStatus,
        route_geometry: finalGeometry,
        match_confidence: finalConfidence,
        matched_point_count: processedCount,
      };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  })()
    .then((result) => {
      const ttl = result.match_status === "matched"
        ? FIELD_TRACKING_ROUTE_CACHE_TTL_MS
        : FIELD_TRACKING_ROUTE_FAILURE_CACHE_TTL_MS;

      fieldTrackingRouteCache.set(cacheKey, {
        signature,
        result,
        expiresAt: Date.now() + ttl,
      });

      while (
        fieldTrackingRouteCache.size >
        FIELD_TRACKING_ROUTE_CACHE_MAX_ENTRIES
      ) {
        const oldestKey = fieldTrackingRouteCache.keys().next().value;
        if (oldestKey === undefined) break;
        fieldTrackingRouteCache.delete(oldestKey);
      }

      return result;
    })
    .finally(() => {
      fieldTrackingRouteInFlight.delete(requestKey);
    });

  fieldTrackingRouteInFlight.set(requestKey, request);

  return request;
}


function splitPointsForRoadMatching(points) {
  const chunks = [];
  const matchablePoints = new Set();
  let current = [];

  const flushCurrent = (preserveOverlap = false) => {
    if (current.length >= 2) {
      chunks.push(current);
      current.forEach((point) => matchablePoints.add(point));
    }

    current = preserveOverlap ? current.slice(-2) : [];
  };

  for (const point of points) {
    const latitude = Number(point.latitude);
    const longitude = Number(point.longitude);
    const capturedAt = new Date(point.captured_at).getTime();
    const accuracy = point.accuracy_meters == null
      ? null
      : Number(point.accuracy_meters);

    if (
      !Number.isFinite(latitude) ||
      latitude < -90 ||
      latitude > 90 ||
      !Number.isFinite(longitude) ||
      longitude < -180 ||
      longitude > 180 ||
      !Number.isFinite(capturedAt) ||
      (accuracy !== null && (
        !Number.isFinite(accuracy) ||
        accuracy < 0 ||
        accuracy > FIELD_TRACKING_MATCH_MAX_ACCURACY_METERS
      ))
    ) {
      flushCurrent();
      continue;
    }

    const previous = current[current.length - 1];

    if (previous) {
      const gapSeconds = (
        capturedAt - new Date(previous.captured_at).getTime()
      ) / 1000;

      const distanceMeters = haversineMeters(
        Number(previous.latitude),
        Number(previous.longitude),
        latitude,
        longitude
      );

      if (
        gapSeconds <= 0 ||
        gapSeconds > FIELD_TRACKING_MATCH_MAX_GAP_SECONDS ||
        distanceMeters / gapSeconds > FIELD_TRACKING_MATCH_MAX_SPEED_MPS
      ) {
        flushCurrent();
      } else if (current.length >= FIELD_TRACKING_MATCH_MAX_POINTS) {
        flushCurrent(true);
      }
    }

    current.push(point);
  }

  flushCurrent();

  return {
    chunks,
    matchablePointCount: matchablePoints.size,
  };
}
async function requestOsrmMatchedChunk(points) {
  const coordinates = points
    .map((point) => `${Number(point.longitude)},${Number(point.latitude)}`)
    .join(";");

  const timestamps = points
    .map((point) => Math.floor(new Date(point.captured_at).getTime() / 1000))
    .join(";");

  const FIELD_TRACKING_OSRM_MAX_RADIUS_METERS = 10;

  const radiuses = points
    .map((point) => {
      const accuracy = point.accuracy_meters == null
        ? 25
        : Number(point.accuracy_meters);

      return Math.min(
        FIELD_TRACKING_OSRM_MAX_RADIUS_METERS,
        Math.max(5, accuracy)
      );
    })
    .join(";");

  const url = new URL(
    `/match/v1/driving/${coordinates}`,
    FIELD_TRACKING_OSRM_URL
  );

  url.searchParams.set("geometries", "geojson");
  url.searchParams.set("overview", "full");
  url.searchParams.set("steps", "false");
  url.searchParams.set("timestamps", timestamps);
  url.searchParams.set("radiuses", radiuses);
  url.searchParams.set("gaps", "split");
  url.searchParams.set("tidy", "false");

  return runOsrmWithLimit(async () => {
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      FIELD_TRACKING_MATCH_TIMEOUT_MS
    );

    try {
      const response = await fetch(url, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });

      if (!response.ok) {
        const responseBody = await response.text();

        const error = new Error(
          `OSRM returned HTTP ${response.status}: ${responseBody.slice(0, 1000)}`
        );

        error.status = response.status;
        error.responseBody = responseBody;
        throw error;
      }

      const result = await response.json();

      if (
        result.code !== "Ok" ||
        !Array.isArray(result.matchings)
      ) {
        return [];
      }

      const tracepoints = Array.isArray(result.tracepoints)
        ? result.tracepoints
        : [];

      return result.matchings
        .map((matching, matchingIndex) => {
          const coordinates = matching.geometry?.coordinates;

          if (
            matching.geometry?.type !== "LineString" ||
            !Array.isArray(coordinates) ||
            coordinates.length < 2 ||
            !coordinates.every((coordinate) =>
              Array.isArray(coordinate) &&
              Number.isFinite(Number(coordinate[0])) &&
              Number(coordinate[0]) >= -180 &&
              Number(coordinate[0]) <= 180 &&
              Number.isFinite(Number(coordinate[1])) &&
              Number(coordinate[1]) >= -90 &&
              Number(coordinate[1]) <= 90
            )
          ) {
            return null;
          }

          const confidence = Number(matching.confidence);

          if (
            !Number.isFinite(confidence) ||
            confidence < 0 ||
            confidence > 1
          ) {
            return null;
          }

          const mappedTracepoints = tracepoints
            .map((tracepoint, inputIndex) => {
              if (
                !tracepoint ||
                Number(tracepoint.matchings_index) !== matchingIndex ||
                !Number.isInteger(Number(tracepoint.waypoint_index)) ||
                !points[inputIndex]
              ) {
                return null;
              }

              const snappedLocation = tracepoint.location;

              if (
                !Array.isArray(snappedLocation) ||
                snappedLocation.length < 2 ||
                !Number.isFinite(Number(snappedLocation[0])) ||
                !Number.isFinite(Number(snappedLocation[1])) ||
                Number(snappedLocation[0]) < -180 ||
                Number(snappedLocation[0]) > 180 ||
                Number(snappedLocation[1]) < -90 ||
                Number(snappedLocation[1]) > 90
              ) {
                return null;
              }

              return {
                pointId: points[inputIndex].id == null
                  ? null
                  : String(points[inputIndex].id),
                inputIndex,
                waypointIndex: Number(tracepoint.waypoint_index),
                snappedLocation: [
                  Number(snappedLocation[0]),
                  Number(snappedLocation[1]),
                ],
              };
            })
            .filter(Boolean)
            .sort((a, b) =>
              a.waypointIndex - b.waypointIndex ||
              a.inputIndex - b.inputIndex
            );

          const pointIds = [
            ...new Set(
              mappedTracepoints
                .map((tracepoint) => tracepoint.pointId)
                .filter(Boolean)
            ),
          ];

          return {
            coordinates: coordinates.map((coordinate) => [
              Number(coordinate[0]),
              Number(coordinate[1]),
            ]),
            confidence,
            matchingIndex,
            pointIds,
            inputPointIndexes: mappedTracepoints.map(
              (tracepoint) => tracepoint.inputIndex
            ),
            tracepoints: mappedTracepoints,
            tracepointCount: mappedTracepoints.length,
          };
        })
        .filter(Boolean);
    } finally {
      clearTimeout(timeout);
    }
  });
}

function cacheOsrmMatchedChunk(signature, value) {
  fieldTrackingMatchChunkCache.set(signature, value);
  while (fieldTrackingMatchChunkCache.size > FIELD_TRACKING_MATCH_CHUNK_CACHE_MAX_ENTRIES) {
    const oldestKey = fieldTrackingMatchChunkCache.keys().next().value;
    if (oldestKey === undefined) break;
    fieldTrackingMatchChunkCache.delete(oldestKey);
  }
}

async function getCachedOsrmMatchedChunk(points) {
  const signature = getRoutePointsSignature(points);
  const cached = fieldTrackingMatchChunkCache.get(signature);
  if (cached && cached.expiresAt > Date.now()) {
    if (cached.errorMessage) {
      const error = new Error(cached.errorMessage);
      error.status = cached.errorStatus;
      throw error;
    }
    return cached.matches;
  }
  if (cached) fieldTrackingMatchChunkCache.delete(signature);

  const existingRequest = fieldTrackingMatchChunkInFlight.get(signature);
  if (existingRequest) return existingRequest;

  const request = requestOsrmMatchedChunk(points)
    .then((matches) => {
      cacheOsrmMatchedChunk(signature, {
        matches,
        errorMessage: null,
        errorStatus: null,
        expiresAt: Date.now() + (
          matches.length
            ? FIELD_TRACKING_ROUTE_CACHE_TTL_MS
            : FIELD_TRACKING_ROUTE_FAILURE_CACHE_TTL_MS
        ),
      });
      return matches;
    })
    .catch((error) => {
      cacheOsrmMatchedChunk(signature, {
        matches: null,
        errorMessage: error.message,
        errorStatus: error.status || null,
        expiresAt: Date.now() + FIELD_TRACKING_ROUTE_FAILURE_CACHE_TTL_MS,
      });
      throw error;
    })
    .finally(() => {
      fieldTrackingMatchChunkInFlight.delete(signature);
    });

  fieldTrackingMatchChunkInFlight.set(signature, request);
  return request;
}

function emptyMatchedRoute(matchStatus, pointCount, confidence = null) {
  return {
    match_status: matchStatus,
    route_geometry: null,
    match_confidence: confidence,
    matched_point_count: pointCount,
  };
}

async function matchSessionRoadRoute(points) {
  const sortedPoints = [...points].sort((a, b) =>
    new Date(a.captured_at).getTime() -
      new Date(b.captured_at).getTime() ||
    Number(a.id) - Number(b.id)
  );

  const { chunks, matchablePointCount } = splitPointsForRoadMatching(sortedPoints);

  if (!chunks.length) {
    return emptyMatchedRoute("insufficient_points", points.length);
  }

  const chunkResults = new Array(chunks.length);
  let nextChunkIndex = 0;
  let rateLimited = false;
  const worker = async () => {
    while (nextChunkIndex < chunks.length && !rateLimited) {
      const chunkIndex = nextChunkIndex++;
      try {
        chunkResults[chunkIndex] = {
          matches: await getCachedOsrmMatchedChunk(chunks[chunkIndex]),
        };
      } catch (error) {
        chunkResults[chunkIndex] = { error };
        if (error.status === 429) rateLimited = true;
        console.warn("OSRM road matching failed for a Field Tracking segment:", error.message);
      }
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(FIELD_TRACKING_OSRM_MAX_CONCURRENT, chunks.length) },
      worker
    )
  );

  const matchedSegments = [];
  let matchedChunkCount = 0;
  let lowConfidenceCount = 0;
  let lowestRejectedConfidence = null;
  for (const chunkResult of chunkResults) {
    if (!chunkResult) continue;
    const matches = chunkResult.matches || [];
    const confidentMatches = matches.filter((segment) =>
      segment.confidence >= FIELD_TRACKING_MIN_MATCH_CONFIDENCE
    );
    if (confidentMatches.length) {
      matchedChunkCount += 1;
      matchedSegments.push(...confidentMatches);
      if (confidentMatches.length < matches.length) {
        lowConfidenceCount += 1;
        const rejectedConfidence = Math.min(
          ...matches
            .filter((segment) => segment.confidence < FIELD_TRACKING_MIN_MATCH_CONFIDENCE)
            .map((segment) => segment.confidence)
        );
        lowestRejectedConfidence = lowestRejectedConfidence === null
          ? rejectedConfidence
          : Math.min(lowestRejectedConfidence, rejectedConfidence);
      }
    } else if (matches.length) {
      lowConfidenceCount += 1;
      const rejectedConfidence = Math.min(...matches.map((segment) => segment.confidence));
      lowestRejectedConfidence = lowestRejectedConfidence === null
        ? rejectedConfidence
        : Math.min(lowestRejectedConfidence, rejectedConfidence);
    }
  }

  if (!matchedSegments.length) {
    const status = rateLimited
      ? "rate_limited"
      : lowConfidenceCount
        ? "low_confidence"
        : "matching_failed";
    return emptyMatchedRoute(status, points.length, lowestRejectedConfidence);
  }

  const confidence = Math.min(
    ...matchedSegments.map((segment) => segment.confidence)
  );
  return {
    match_status: matchedChunkCount === chunks.length &&
      matchablePointCount === points.length &&
      lowConfidenceCount === 0
      ? "matched"
      : "partial_match",
    route_geometry: {
      type: "MultiLineString",
      coordinates: matchedSegments.map((segment) => segment.coordinates),
    },
    matched_segments: matchedSegments,
    match_confidence: confidence,
    matched_point_count: points.length,
  };
}


async function scanSessionRouteGaps(points) {
  const sortedPoints = [...points].sort((a, b) =>
    new Date(a.captured_at).getTime() -
      new Date(b.captured_at).getTime() ||
    Number(a.id) - Number(b.id)
  );

  if (sortedPoints.length < 2) {
    return [];
  }

  const signature = getRoutePointsSignature(sortedPoints);
  const cached = fieldTrackingGapScanCache.get(signature);

  if (cached && cached.expiresAt > Date.now()) {
    return cached.candidates;
  }

  if (cached) {
    fieldTrackingGapScanCache.delete(signature);
  }

  const { chunks } = splitPointsForRoadMatching(sortedPoints);
  const coveredPairs = new Set();

  // A failed Match API request must not be interpreted as proof
  // that every pair in that chunk is an actual route gap.
const chunkResults = new Array(chunks.length);
let nextChunkIndex = 0;

const worker = async () => {
  while (nextChunkIndex < chunks.length) {
    const chunkIndex = nextChunkIndex++;

    chunkResults[chunkIndex] = await getCachedOsrmMatchedChunk(
      chunks[chunkIndex]
    );
  }
};

await Promise.all(
  Array.from(
    {
      length: Math.min(
        FIELD_TRACKING_OSRM_MAX_CONCURRENT,
        chunks.length
      ),
    },
    () => worker()
  )
);

  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
    const chunk = chunks[chunkIndex];
    const matches = chunkResults[chunkIndex] || [];

    for (const segment of matches) {
      if (
        !Number.isFinite(Number(segment.confidence)) ||
        Number(segment.confidence) < FIELD_TRACKING_MIN_MATCH_CONFIDENCE
      ) {
        continue;
      }

      const tracepoints = [...(segment.tracepoints || [])]
        .filter((tracepoint) =>
          tracepoint.pointId != null &&
          Number.isInteger(tracepoint.inputIndex) &&
          Number.isInteger(tracepoint.waypointIndex)
        )
        .sort((a, b) => a.inputIndex - b.inputIndex);

      for (let index = 1; index < tracepoints.length; index += 1) {
        const previous = tracepoints[index - 1];
        const current = tracepoints[index];

        if (
          current.inputIndex !== previous.inputIndex + 1 ||
          current.waypointIndex !== previous.waypointIndex + 1
        ) {
          continue;
        }

        const startPoint = chunk[previous.inputIndex];
        const endPoint = chunk[current.inputIndex];

        if (!startPoint || !endPoint) continue;

        coveredPairs.add(`${String(startPoint.id)}:${String(endPoint.id)}`);
      }
    }
  }

  const candidates = [];

  for (let index = 1; index < sortedPoints.length; index += 1) {
    const startPoint = sortedPoints[index - 1];
    const endPoint = sortedPoints[index];

    const startLatitude = Number(startPoint.latitude);
    const startLongitude = Number(startPoint.longitude);
    const endLatitude = Number(endPoint.latitude);
    const endLongitude = Number(endPoint.longitude);

    const validCoordinates =
      Number.isFinite(startLatitude) &&
      startLatitude >= -90 &&
      startLatitude <= 90 &&
      Number.isFinite(startLongitude) &&
      startLongitude >= -180 &&
      startLongitude <= 180 &&
      Number.isFinite(endLatitude) &&
      endLatitude >= -90 &&
      endLatitude <= 90 &&
      Number.isFinite(endLongitude) &&
      endLongitude >= -180 &&
      endLongitude <= 180;

    const startTime = new Date(startPoint.captured_at).getTime();
    const endTime = new Date(endPoint.captured_at).getTime();

    if (
      !validCoordinates ||
      !Number.isFinite(startTime) ||
      !Number.isFinite(endTime) ||
      startPoint.id == null ||
      endPoint.id == null
    ) {
      continue;
    }

        const gapSeconds = (endTime - startTime) / 1000;

    if (gapSeconds <= 30) {
      continue;
    }

    const pairKey = `${String(startPoint.id)}:${String(endPoint.id)}`;

    if (coveredPairs.has(pairKey)) {
      continue;
    }

    candidates.push({
      startPoint,
      endPoint,
      gapSeconds,
      straightDistanceMeters: haversineMeters(
        startLatitude,
        startLongitude,
        endLatitude,
        endLongitude
      ),
    });
  }

  fieldTrackingGapScanCache.set(signature, {
    candidates,
    expiresAt: Date.now() + FIELD_TRACKING_ROUTE_CACHE_TTL_MS,
  });

  while (fieldTrackingGapScanCache.size > 500) {
    const oldestKey = fieldTrackingGapScanCache.keys().next().value;
    if (oldestKey === undefined) break;
    fieldTrackingGapScanCache.delete(oldestKey);
  }

  return candidates;
}


async function persistSessionRouteGapCandidates(sessionId, routeDate, points) {
  const candidates = await scanSessionRouteGaps(points);

  if (!candidates.length) {
    return { candidate_count: 0 };
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    for (const candidate of candidates) {
      const { startPoint, endPoint } = candidate;

      const gapKey = crypto.createHash("sha256")
        .update([
          String(sessionId),
          String(startPoint.id),
          String(endPoint.id),
          new Date(startPoint.captured_at).toISOString(),
          new Date(endPoint.captured_at).toISOString(),
        ].join(":"))
        .digest("hex");

      await client.query(
        `INSERT INTO public.field_tracking_route_gap_recoveries (
           session_id,
           route_date,
           gap_key,
           start_point_id,
           end_point_id,
           start_captured_at,
           end_captured_at,
           start_latitude,
           start_longitude,
           end_latitude,
           end_longitude,
           status,
           next_attempt_at
         )
         VALUES (
           $1, $2::date, $3, $4, $5, $6, $7, $8, $9, $10, $11,
           'pending',
           NOW()
         )
         ON CONFLICT (session_id, route_date, gap_key)
         DO NOTHING`,
        [
          sessionId,
          routeDate,
          gapKey,
          startPoint.id,
          endPoint.id,
          startPoint.captured_at,
          endPoint.captured_at,
          Number(startPoint.latitude),
          Number(startPoint.longitude),
          Number(endPoint.latitude),
          Number(endPoint.longitude),
        ]
      );
    }

    await client.query("COMMIT");

    return {
      candidate_count: candidates.length,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}


async function processSessionRouteGapRecoveries(sessionId, routeDate, points) {
  await persistSessionRouteGapCandidates(sessionId, routeDate, points);


  // Claim due rows atomically. The temporary next_attempt_at lease
  // prevents another worker from claiming the same row simultaneously.
  const client = await pool.connect();
  let claimedRows = [];

  try {
    await client.query("BEGIN");

    const dueResult = await client.query(
      `SELECT id
       FROM public.field_tracking_route_gap_recoveries
       WHERE session_id = $1
         AND route_date = $2::date
         AND status IN ('pending', 'retry_wait')
         AND (next_attempt_at IS NULL OR next_attempt_at <= NOW())
         AND attempt_count < $3
       ORDER BY start_captured_at, id
       LIMIT 10
       FOR UPDATE SKIP LOCKED`,
      [
        sessionId,
        routeDate,
        FIELD_TRACKING_GAP_RECOVERY_MAX_ATTEMPTS,
      ]
    );

    if (dueResult.rows.length) {
      const ids = dueResult.rows.map((row) => row.id);

      const claimResult = await client.query(
        `UPDATE public.field_tracking_route_gap_recoveries
         SET status = 'retry_wait',
             attempt_count = attempt_count + 1,
             next_attempt_at = NOW() + INTERVAL '2 minutes',
             updated_at = NOW()
         WHERE id = ANY($1::bigint[])
         RETURNING *`,
        [ids]
      );

      claimedRows = claimResult.rows;
    }

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }

  for (const gap of claimedRows) {
    const inFlightKey = `${sessionId}:${routeDate}:${gap.gap_key}`;

    if (fieldTrackingGapRecoveryInFlight.has(inFlightKey)) {
      continue;
    }

    fieldTrackingGapRecoveryInFlight.set(inFlightKey, true);

    try {
      const startPoint = {
        id: gap.start_point_id,
        latitude: gap.start_latitude,
        longitude: gap.start_longitude,
        captured_at: gap.start_captured_at,
      };

      const endPoint = {
        id: gap.end_point_id,
        latitude: gap.end_latitude,
        longitude: gap.end_longitude,
        captured_at: gap.end_captured_at,
      };

      const result = await requestOsrmRecoveredRoute(
        startPoint,
        endPoint
      );

      if (!result.accepted) {
        await pool.query(
          `UPDATE public.field_tracking_route_gap_recoveries
           SET status = 'rejected',
               next_attempt_at = NULL,
               last_error = $2,
               updated_at = NOW()
           WHERE id = $1`,
          [gap.id, result.reason || "route_not_reliable"]
        );

        continue;
      }

      await pool.query(
        `UPDATE public.field_tracking_route_gap_recoveries
         SET status = 'recovered',
             recovered_geometry = $2::jsonb,
             recovery_distance_meters = $3,
             recovery_duration_seconds = $4,
             recovery_confidence = NULL,
             last_error = NULL,
             next_attempt_at = NULL,
             recovered_at = NOW(),
             updated_at = NOW()
         WHERE id = $1`,
        [
          gap.id,
          JSON.stringify(result.geometry),
          result.distanceMeters,
          result.durationSeconds,
        ]
      );
    } catch (error) {
const attemptCount = Number(gap.attempt_count);

const queueFull =
  error.message === "OSRM request queue is full.";

const exhausted =
  !queueFull &&
  attemptCount >= FIELD_TRACKING_GAP_RECOVERY_MAX_ATTEMPTS;

const retryDelay = queueFull
  ? 30000
  : FIELD_TRACKING_GAP_RECOVERY_RETRY_DELAYS_MS[
      Math.min(
        Math.max(attemptCount - 1, 0),
        FIELD_TRACKING_GAP_RECOVERY_RETRY_DELAYS_MS.length - 1
      )
    ];


      await pool.query(
        `UPDATE public.field_tracking_route_gap_recoveries
SET status = $2,
    attempt_count = CASE
      WHEN $5 THEN GREATEST(attempt_count - 1, 0)
      ELSE attempt_count
    END,
    next_attempt_at = CASE
      WHEN $2 = 'retry_wait'
      THEN NOW() + ($3::bigint * INTERVAL '1 millisecond')
      ELSE NULL
    END,
    last_error = $4,
    updated_at = NOW()
         WHERE id = $1`,
       [
  gap.id,
  exhausted ? "rejected" : "retry_wait",
  retryDelay,
  String(error.message || error).slice(0, 2000),
  queueFull,
]
      );

      console.warn(
        `Field Tracking gap recovery failed for gap ${gap.gap_key}:`,
        error.message
      );
    } finally {
      fieldTrackingGapRecoveryInFlight.delete(inFlightKey);
    }
  }

  const recoveredResult = await pool.query(
    `SELECT gap_key,
            start_point_id,
            end_point_id,
            recovered_geometry,
            recovery_distance_meters,
            recovery_duration_seconds,
            recovered_at
     FROM public.field_tracking_route_gap_recoveries
     WHERE session_id = $1
       AND route_date = $2::date
       AND status = 'recovered'
     ORDER BY start_captured_at, id`,
    [sessionId, routeDate]
  );

  const pendingResult = await pool.query(
    `SELECT COUNT(*)::integer AS pending_count,
            MIN(next_attempt_at) AS next_attempt_at
     FROM public.field_tracking_route_gap_recoveries
     WHERE session_id = $1
       AND route_date = $2::date
       AND status IN ('pending', 'retry_wait')`,
    [sessionId, routeDate]
  );

  return {
    recovered_segments: recoveredResult.rows.map((row) => ({
      gap_key: row.gap_key,
      start_point_id: Number(row.start_point_id),
      end_point_id: Number(row.end_point_id),
      geometry: row.recovered_geometry,
      distance_meters: row.recovery_distance_meters,
      duration_seconds: row.recovery_duration_seconds,
      recovered_at: row.recovered_at,
    })),
    recovery_pending: Number(pendingResult.rows[0]?.pending_count || 0) > 0,
    recovery_next_attempt_at: pendingResult.rows[0]?.next_attempt_at || null,
  };
}

async function getDailyMatchedRoutes(req) {
  const day = parseUtcDay(req.query.date);

  const values = [day.start, day.end];
  let employeeFilter = "";

  if (isAdminView(req)) {
    const rawEmployeeIds = req.query.employee_ids ?? req.query.employee_id;

    if (rawEmployeeIds !== undefined && String(rawEmployeeIds).trim() !== "") {
      const employeeIds = [...new Set(
        String(rawEmployeeIds).split(",").map((value) => {
          const id = Number(value.trim());

          if (!Number.isSafeInteger(id) || id <= 0) {
            throw new ApiError(400, "Employee filters must contain valid employee IDs.");
          }

          return id;
        })
      )];

      values.push(employeeIds);
      employeeFilter = `AND s.employee_id = ANY($${values.length}::bigint[])`;
    }
  } else {
    const employee = await resolveEmployeeForUser(req);
    values.push(employee.id);
    employeeFilter = `AND s.employee_id = $${values.length}`;
  }

  const sessionsResult = await pool.query(
    `SELECT s.id AS session_id,
            s.employee_id,
            e.employee_name,
            e.employee_code
     FROM public.field_tracking_sessions s
     JOIN public.employees e ON e.id = s.employee_id
     WHERE s.started_at < $2::timestamptz
       AND COALESCE(s.ended_at, s.expires_at) > $1::timestamptz
       ${employeeFilter}
     ORDER BY e.employee_name, s.started_at, s.id`,
    values
  );

  if (!sessionsResult.rows.length) {
    return {
      date: day.date,
      employees: [],
    };
  }

  const sessionIds = sessionsResult.rows.map((row) => row.session_id);

  const pointsResult = await pool.query(
    `SELECT id, session_id, latitude, longitude,
            accuracy_meters, captured_at
     FROM public.field_tracking_points
     WHERE session_id = ANY($1::bigint[])
       AND captured_at >= $2::timestamptz
       AND captured_at < $3::timestamptz
     ORDER BY session_id, captured_at, id`,
    [sessionIds, day.start, day.end]
  );

  const pointsBySession = new Map();

  for (const point of pointsResult.rows) {
    const key = String(point.session_id);

    if (!pointsBySession.has(key)) {
      pointsBySession.set(key, []);
    }

    pointsBySession.get(key).push(point);
  }

  const employeesById = new Map();

  for (const session of sessionsResult.rows) {
    const employeeKey = String(session.employee_id);
    const sessionKey = String(session.session_id);

    if (!employeesById.has(employeeKey)) {
      employeesById.set(employeeKey, {
        employee_id: Number(session.employee_id),
        employee_name: session.employee_name,
        employee_code: session.employee_code,
        sessions: [],
      });
    }

    const points = pointsBySession.get(sessionKey) || [];

    let matchedRoute;

    try {
matchedRoute = await getCachedSessionRoadRoute(
  sessionKey,
  day.date,
  points
);
    } catch (error) {
      console.error(
        `Road matching failed for Field Tracking session ${sessionKey}:`,
        error.message
      );

      matchedRoute = {
        match_status: "matching_failed",
        route_geometry: null,
        match_confidence: null,
        matched_point_count: points.length,
      };
    }

    let gapRecovery = {
      recovered_segments: [],
      recovery_pending: false,
      recovery_next_attempt_at: null,
    };

    try {
      gapRecovery = await processSessionRouteGapRecoveries(
        sessionKey,
        day.date,
        points
      );
    } catch (error) {
      console.error(
        `Route gap recovery failed for Field Tracking session ${sessionKey}:`,
        error.message
      );
    }

    employeesById.get(employeeKey).sessions.push({
      session_id: Number(session.session_id),
      ...matchedRoute,
      ...gapRecovery,
    });
  }

  return {
    date: day.date,
    employees: [...employeesById.values()],
  };
}

async function getDailyMapData(req) {
  if (req.query.since_point_id !== undefined) {
    return getDailyMapDelta(req);
  }

  const day = parseUtcDay(req.query.date);

  const values = [day.start, day.end];
  let employeeFilter = "";
  if (isAdminView(req)) {
    const rawEmployeeIds = req.query.employee_ids ?? req.query.employee_id;
    if (rawEmployeeIds !== undefined && String(rawEmployeeIds).trim() !== "") {
      const employeeIds = [...new Set(String(rawEmployeeIds).split(",").map((value) => {
        const id = Number(value.trim());
        if (!Number.isSafeInteger(id) || id <= 0) {
          throw new ApiError(400, "Employee filters must contain valid employee IDs.");
        }
        return id;
      }))];
      values.push(employeeIds);
      employeeFilter = `AND s.employee_id = ANY($${values.length}::bigint[])`;
    }
  } else {
    const employee = await resolveEmployeeForUser(req);
    values.push(employee.id);
    employeeFilter = `AND s.employee_id = $${values.length}`;
  }

  const sessionsResult = await pool.query(
    `SELECT s.id, s.employee_id, s.started_at, s.ended_at, s.expires_at,
            s.status, s.stop_reason,
            e.employee_name, e.employee_code,
            GREATEST(s.started_at, $1::timestamptz) AS day_started_at,
            LEAST(COALESCE(s.ended_at, s.expires_at), $2::timestamptz) AS day_ended_at
     FROM public.field_tracking_sessions s
     JOIN public.employees e ON e.id = s.employee_id
     WHERE s.started_at < $2::timestamptz
       AND COALESCE(s.ended_at, s.expires_at) > $1::timestamptz
       ${employeeFilter}
     ORDER BY e.employee_name, s.started_at, s.id`,
    values
  );
  if (!sessionsResult.rows.length) {
    return {
      date: day.date,
      employees: [],
      sync_cursor: "0",
      sync_at: new Date().toISOString(),
    };
  }

  const sessionIds = sessionsResult.rows.map((row) => row.id);
  const [pointsResult, stopsResult, leadsResult, interruptionsResult] = await Promise.all([
    pool.query(
      `SELECT *
       FROM public.field_tracking_points
       WHERE session_id = ANY($1::bigint[])
         AND captured_at >= $2::timestamptz
         AND captured_at < $3::timestamptz
       ORDER BY session_id, captured_at, id`,
      [sessionIds, day.start, day.end]
    ),
    pool.query(
      `SELECT s.*,
              latest.last_point_at,
              (s.started_at >= $2::timestamptz AND s.started_at < $3::timestamptz) AS started_on_date,
              GREATEST(0, EXTRACT(EPOCH FROM (
                LEAST(COALESCE(s.ended_at, latest.last_point_at, $3::timestamptz), $3::timestamptz)
                - GREATEST(s.started_at, $2::timestamptz)
              ))::int) AS day_duration_seconds
       FROM public.field_tracking_stops s
       LEFT JOIN LATERAL (
         SELECT MAX(p.captured_at) AS last_point_at
         FROM public.field_tracking_points p
         WHERE p.session_id = s.session_id
       ) latest ON TRUE
       WHERE s.session_id = ANY($1::bigint[])
         AND s.started_at < $3::timestamptz
         AND COALESCE(s.ended_at, latest.last_point_at, s.started_at) > $2::timestamptz
         AND s.duration_seconds >= $4
       ORDER BY s.session_id, s.started_at, s.id`,
      [sessionIds, day.start, day.end, STOP_MINIMUM_SECONDS]
    ),
    pool.query(
      `SELECT l.*, e.employee_name, e.employee_code
       FROM public.field_tracking_leads l
       JOIN public.employees e ON e.id = l.employee_id
       WHERE l.tracking_session_id = ANY($1::bigint[])
         AND l.submitted_at >= $2::timestamptz
         AND l.submitted_at < $3::timestamptz
       ORDER BY l.submitted_at, l.id`,
      [sessionIds, day.start, day.end]
    ),
    pool.query(
      `SELECT i.*
       FROM public.field_tracking_interruptions i
       WHERE i.session_id = ANY($1::bigint[])
         AND i.started_at < $3::timestamptz
         AND COALESCE(i.resumed_at, $3::timestamptz) > $2::timestamptz
       ORDER BY i.started_at, i.id`,
      [sessionIds, day.start, day.end]
    ),
  ]);
  const syncCursor = pointsResult.rows.reduce(
    (maximum, point) => BigInt(point.id) > maximum ? BigInt(point.id) : maximum,
    0n
  ).toString();

  const pointsBySession = new Map();
  for (const point of pointsResult.rows) {
    const key = String(point.session_id);
    if (!pointsBySession.has(key)) pointsBySession.set(key, []);
    pointsBySession.get(key).push(point);
  }
  const stopsBySession = new Map();
  for (const stop of stopsResult.rows) {
    const key = String(stop.session_id);
    if (!stopsBySession.has(key)) stopsBySession.set(key, []);
    stopsBySession.get(key).push(stop);
  }
  const leadsBySession = new Map();
  for (const lead of leadsResult.rows) {
    const key = String(lead.tracking_session_id);
    if (!leadsBySession.has(key)) leadsBySession.set(key, []);
    leadsBySession.get(key).push(lead);
  }
  const interruptionsByEmployee = new Map();
  for (const interruption of interruptionsResult.rows) {
    const key = String(interruption.employee_id);
    if (!interruptionsByEmployee.has(key)) interruptionsByEmployee.set(key, []);
    interruptionsByEmployee.get(key).push(interruption);
  }

  const employeesById = new Map();
  const dayStartMs = new Date(day.start).getTime();
  const dayEndMs = new Date(day.end).getTime();
  const nowMs = Date.now();
  for (const row of sessionsResult.rows) {
    const employeeId = Number(row.employee_id);
    const sessionId = Number(row.id);
    const sessionKey = String(row.id);
    const points = pointsBySession.get(sessionKey) || [];
    const session = {
      session_id: sessionId,
      started_at: row.started_at,
      ended_at: row.ended_at,
      expires_at: row.expires_at,
      status: row.status,
      stop_reason: row.stop_reason,
      day_started_at: row.day_started_at,
      day_ended_at: row.day_ended_at,
      points,
      stops: stopsBySession.get(sessionKey) || [],
      leads: leadsBySession.get(sessionKey) || [],
    };
    const employeeKey = String(employeeId);
    if (!employeesById.has(employeeKey)) {
      employeesById.set(employeeKey, {
        employee_id: employeeId,
        employee_name: row.employee_name,
        employee_code: row.employee_code,
        sessions: [],
      });
    }
    employeesById.get(employeeKey).sessions.push(session);
  }

  const employees = [...employeesById.values()].map((employee) => {
    let activeSessionCount = 0;
    let trackingDurationSeconds = 0;
    let distanceMeters = 0;
    let travelSeconds = 0;
    let firstStartedAt = null;
    let lastEndedAt = null;
    let stopCount = 0;
    let stopDurationSeconds = 0;
    let leadCount = 0;
    const interruptionRows = interruptionsByEmployee.get(String(employee.employee_id)) || [];
    const interruptionDetails = interruptionRows.map((interruption) => {
      const startMs = Math.max(
        new Date(interruption.started_at).getTime(),
        dayStartMs
      );
      const endMs = Math.min(
        new Date(interruption.resumed_at || day.end).getTime(),
        dayEndMs,
        Date.now()
      );
      const durationSeconds = Math.max(0, Math.floor((endMs - startMs) / 1000));
      return {
        status: interruption.status,
        reason: interruption.reason,
        started_at: interruption.started_at,
        detected_at: interruption.detected_at,
        resumed_at: interruption.resumed_at,
        duration_seconds: durationSeconds,
      };
    });
    const interruptionDurationSeconds = interruptionDetails.reduce(
      (total, interruption) => total + interruption.duration_seconds,
      0
    );

    for (const session of employee.sessions) {
      const startMs = Math.max(new Date(session.started_at).getTime(), dayStartMs);
      const sessionEndMs = new Date(session.ended_at || session.expires_at).getTime();
      const endMs = Math.min(sessionEndMs, dayEndMs, nowMs);
      const duration = Number.isFinite(startMs) && Number.isFinite(endMs)
        ? Math.max(0, Math.floor((endMs - startMs) / 1000))
        : 0;
      trackingDurationSeconds += duration;
      if (firstStartedAt === null || startMs < firstStartedAt) firstStartedAt = startMs;
      if (session.status === "active" && !session.ended_at) {
        activeSessionCount += 1;
      } else if (lastEndedAt === null || endMs > lastEndedAt) {
        lastEndedAt = endMs;
      }

      const routeStats = calculateRouteStatistics(session.points);
      distanceMeters += routeStats.distanceMeters;
      travelSeconds += routeStats.travelSeconds;
      stopCount += session.stops.length;
      stopDurationSeconds += session.stops.reduce(
        (total, stop) => total + Number(stop.day_duration_seconds || 0),
        0
      );
      leadCount += session.leads.length;
    }

    employee.summary = {
      employee_id: employee.employee_id,
      employee_name: employee.employee_name,
      employee_code: employee.employee_code,
      tracking_date: day.date,
      session_count: employee.sessions.length,
      active_session_count: activeSessionCount,
      status: activeSessionCount ? "active" : "stopped",
      started_at: firstStartedAt === null ? null : new Date(firstStartedAt).toISOString(),
      ended_at: activeSessionCount || lastEndedAt === null ? null : new Date(lastEndedAt).toISOString(),
      tracking_duration_seconds: trackingDurationSeconds,
      distance_km: Number((distanceMeters / 1000).toFixed(2)),
      travel_seconds: Math.floor(travelSeconds),
      stop_count: stopCount,
      stop_duration_seconds: stopDurationSeconds,
      lead_count: leadCount,
      interruption_count: interruptionDetails.length,
      interruption_duration_seconds: interruptionDurationSeconds,
      interruption_details: interruptionDetails,
    };
    return employee;
  });

  const stopAreaEntries = await Promise.all(employees.flatMap((employee) =>
    employee.sessions.flatMap((session) => session.stops.map(async (stop) => [
      `${session.session_id}:${stop.id}`,
      await getStopArea(stop.latitude, stop.longitude),
    ]))
  ));
  const stopAreas = new Map(stopAreaEntries);
  const employeesWithStopAreas = employees.map((employee) => ({
    ...employee,
    sessions: employee.sessions.map((session) => ({
      ...session,
      stops: session.stops.map((stop) => ({
        ...stop,
        area_name: stopAreas.get(`${session.session_id}:${stop.id}`) || null,
      })),
    })),
  }));

  return {
    date: day.date,
    employees: employeesWithStopAreas,
    sync_cursor: syncCursor,
    sync_at: new Date().toISOString(),
  };
}

async function getDailyMapDelta(req) {
  const day = parseUtcDay(req.query.date);
  const cursor = String(req.query.since_point_id);
  if (!/^\d+$/.test(cursor)) throw new ApiError(400, "A valid GPS synchronization cursor is required.");
  const previousSyncAt = new Date(String(req.query.updated_after || ""));
  if (Number.isNaN(previousSyncAt.getTime())) {
    throw new ApiError(400, "A valid tracking synchronization timestamp is required.");
  }
  const updatedAfter = new Date(previousSyncAt.getTime() - 2 * 60 * 1000).toISOString();
  const syncAt = new Date().toISOString();
  const values = [day.start, day.end];
  let employeeFilter = "";
  if (isAdminView(req)) {
    const rawEmployeeIds = req.query.employee_ids ?? req.query.employee_id;
    if (rawEmployeeIds !== undefined && String(rawEmployeeIds).trim() !== "") {
      const employeeIds = [...new Set(String(rawEmployeeIds).split(",").map((value) => {
        const id = Number(value.trim());
        if (!Number.isSafeInteger(id) || id <= 0) {
          throw new ApiError(400, "Employee filters must contain valid employee IDs.");
        }
        return id;
      }))];
      values.push(employeeIds);
      employeeFilter = `AND s.employee_id = ANY($${values.length}::bigint[])`;
    }
  } else {
    const employee = await resolveEmployeeForUser(req);
    values.push(employee.id);
    employeeFilter = `AND s.employee_id = $${values.length}`;
  }

  const sessionsResult = await pool.query(
    `SELECT s.id, s.employee_id, s.started_at, s.ended_at, s.expires_at,
            s.status, s.stop_reason,
            e.employee_name, e.employee_code,
            GREATEST(s.started_at, $1::timestamptz) AS day_started_at,
            LEAST(COALESCE(s.ended_at, s.expires_at), $2::timestamptz) AS day_ended_at
     FROM public.field_tracking_sessions s
     JOIN public.employees e ON e.id = s.employee_id
     WHERE s.started_at < $2::timestamptz
       AND COALESCE(s.ended_at, s.expires_at) > $1::timestamptz
       ${employeeFilter}
     ORDER BY e.employee_name, s.started_at, s.id`,
    values
  );
  if (!sessionsResult.rows.length) {
    return {
      date: day.date,
      incremental: true,
      employees: [],
      sync_cursor: cursor,
      sync_at: syncAt,
    };
  }

  const sessionIds = sessionsResult.rows.map((row) => row.id);
  const cursorParameter = 4;
  const updatedAfterParameter = 5;
  const [pointsResult, stopsResult, leadsResult] = await Promise.all([
    pool.query(
      `SELECT *
       FROM public.field_tracking_points
       WHERE session_id = ANY($1::bigint[])
         AND captured_at >= $2::timestamptz
         AND captured_at < $3::timestamptz
         AND id > $${cursorParameter}::bigint
       ORDER BY session_id, captured_at, id`,
      [sessionIds, day.start, day.end, cursor]
    ),
    pool.query(
      `SELECT s.*,
              latest.last_point_at,
              (s.started_at >= $2::timestamptz AND s.started_at < $3::timestamptz) AS started_on_date,
              GREATEST(0, EXTRACT(EPOCH FROM (
                LEAST(COALESCE(s.ended_at, latest.last_point_at, $3::timestamptz), $3::timestamptz)
                - GREATEST(s.started_at, $2::timestamptz)
              ))::int) AS day_duration_seconds
       FROM public.field_tracking_stops s
       LEFT JOIN LATERAL (
         SELECT MAX(p.captured_at) AS last_point_at
         FROM public.field_tracking_points p
         WHERE p.session_id = s.session_id
       ) latest ON TRUE
       WHERE s.session_id = ANY($1::bigint[])
         AND s.started_at < $3::timestamptz
         AND COALESCE(s.ended_at, latest.last_point_at, s.started_at) > $2::timestamptz
         AND s.duration_seconds >= $4
         AND s.updated_at >= $${updatedAfterParameter}::timestamptz
       ORDER BY s.session_id, s.started_at, s.id`,
      [sessionIds, day.start, day.end, STOP_MINIMUM_SECONDS, updatedAfter]
    ),
    pool.query(
      `SELECT l.*, e.employee_name, e.employee_code
       FROM public.field_tracking_leads l
       JOIN public.employees e ON e.id = l.employee_id
       WHERE l.tracking_session_id = ANY($1::bigint[])
         AND l.submitted_at >= $2::timestamptz
         AND l.submitted_at < $3::timestamptz
         AND l.updated_at >= $4::timestamptz
       ORDER BY l.submitted_at, l.id`,
      [sessionIds, day.start, day.end, updatedAfter]
    ),
  ]);
  const nextCursor = pointsResult.rows.reduce(
    (maximum, point) => BigInt(point.id) > maximum ? BigInt(point.id) : maximum,
    BigInt(cursor)
  ).toString();

  const pointsBySession = new Map();
  for (const point of pointsResult.rows) {
    const key = String(point.session_id);
    if (!pointsBySession.has(key)) pointsBySession.set(key, []);
    pointsBySession.get(key).push(point);
  }
  const stopsBySession = new Map();
  for (const stop of stopsResult.rows) {
    const key = String(stop.session_id);
    if (!stopsBySession.has(key)) stopsBySession.set(key, []);
    stopsBySession.get(key).push(stop);
  }
  const leadsBySession = new Map();
  for (const lead of leadsResult.rows) {
    const key = String(lead.tracking_session_id);
    if (!leadsBySession.has(key)) leadsBySession.set(key, []);
    leadsBySession.get(key).push(lead);
  }

  const employeesById = new Map();
  for (const row of sessionsResult.rows) {
    const employeeKey = String(row.employee_id);
    if (!employeesById.has(employeeKey)) {
      employeesById.set(employeeKey, {
        employee_id: Number(row.employee_id),
        employee_name: row.employee_name,
        employee_code: row.employee_code,
        sessions: [],
      });
    }
    const sessionKey = String(row.id);
    employeesById.get(employeeKey).sessions.push({
      session_id: Number(row.id),
      started_at: row.started_at,
      ended_at: row.ended_at,
      expires_at: row.expires_at,
      status: row.status,
      stop_reason: row.stop_reason,
      day_started_at: row.day_started_at,
      day_ended_at: row.day_ended_at,
      points: pointsBySession.get(sessionKey) || [],
      stops: stopsBySession.get(sessionKey) || [],
      leads: leadsBySession.get(sessionKey) || [],
    });
  }

  const stopEntries = [...stopsBySession.values()].flat();
  const stopAreas = await Promise.all(stopEntries.map(async (stop) => [
    String(stop.id),
    await getStopArea(stop.latitude, stop.longitude),
  ]));
  const stopAreaById = new Map(stopAreas);
  const employees = [...employeesById.values()].map((employee) => ({
    ...employee,
    sessions: employee.sessions.map((session) => ({
      ...session,
      stops: session.stops.map((stop) => ({
        ...stop,
        area_name: stopAreaById.get(String(stop.id)) || null,
      })),
    })),
  }));
  return {
    date: day.date,
    incremental: true,
    employees,
    sync_cursor: nextCursor,
    sync_at: syncAt,
  };
}

async function validateLeadPhoto(file) {
  const handle = await fs.promises.open(file.path, "r");
  let header;
  try {
    header = Buffer.alloc(12);
    await handle.read(header, 0, header.length, 0);
  } finally {
    await handle.close();
  }
  const isJpeg = file.mimetype === "image/jpeg" &&
    header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
  const isPng = file.mimetype === "image/png" &&
    header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const isWebp = file.mimetype === "image/webp" &&
    header.toString("ascii", 0, 4) === "RIFF" &&
    header.toString("ascii", 8, 12) === "WEBP";
  if (!isJpeg && !isPng && !isWebp) {
    throw new ApiError(400, "The uploaded file is not a valid JPG, PNG, or WEBP photo.");
  }
}

async function uploadLeadPhoto(req, file) {
  if (!file) throw new ApiError(400, "A camera-captured shop/site photo is required.");
  try {
    await validateLeadPhoto(file);
    const employee = await resolveEmployeeForUser(req);
    const expiredUploads = await pool.query(
      `DELETE FROM public.field_tracking_photo_uploads
       WHERE expires_at <= NOW() AND consumed_at IS NULL
       RETURNING file_name`
    );
    await Promise.all(expiredUploads.rows.map(async (row) => {
      const expiredPath = path.join(PRIVATE_PHOTO_DIRECTORY, path.basename(row.file_name));
      await fs.promises.unlink(expiredPath).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
    }));
    const uploadId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO public.field_tracking_photo_uploads
       (upload_id, uploaded_by_user_id, employee_id, file_name, mime_type)
       VALUES ($1, $2, $3, $4, $5)`,
      [uploadId, Number(req.auth.userId), employee.id, file.filename, file.mimetype]
    );
    return { upload_id: uploadId };
  } catch (error) {
    await fs.promises.unlink(file.path).catch((cleanupError) => {
      if (cleanupError.code !== "ENOENT") console.error("Unable to remove rejected field photo:", cleanupError);
    });
    throw error;
  }
}

async function discardLeadPhoto(req, uploadId) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(uploadId)) {
    throw new ApiError(400, "A valid photo upload ID is required.");
  }
  const employee = await resolveEmployeeForUser(req);
  const result = await pool.query(
    `DELETE FROM public.field_tracking_photo_uploads
     WHERE upload_id = $1 AND uploaded_by_user_id = $2 AND employee_id = $3
       AND consumed_at IS NULL
     RETURNING file_name`,
    [uploadId, Number(req.auth.userId), employee.id]
  );
  if (result.rows[0]) {
    const filePath = path.join(PRIVATE_PHOTO_DIRECTORY, path.basename(result.rows[0].file_name));
    await fs.promises.unlink(filePath).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
  return { discarded: Boolean(result.rows[0]) };
}

function resolveLeadClassification(body, existingLead = null) {
  const requestedType = String(body.lead_type ?? existingLead?.lead_type ?? "retail").trim().toLowerCase();
  const legacyRetailType = requestedType === "dealer" || requestedType === "shop" ? requestedType : null;
  const leadType = legacyRetailType ? "retail" : requestedType;
  if (!["retail", "project"].includes(leadType)) {
    throw new ApiError(400, "Lead type must be Retail or Project.");
  }

  if (leadType === "project") {
    if (body.retail_type != null && String(body.retail_type).trim()) {
      throw new ApiError(400, "Retail Type can only be selected for a Retail lead.");
    }
    return { leadType, retailType: null };
  }

  const submittedRetailType = Object.prototype.hasOwnProperty.call(body, "retail_type")
    ? body.retail_type
    : (existingLead?.lead_type === "retail" ? existingLead.retail_type : "");
  const retailType = String(legacyRetailType || submittedRetailType || "").trim().toLowerCase();
  if (!["dealer", "shop"].includes(retailType)) {
    throw new ApiError(400, "Retail Type is required and must be Dealer or Shop.");
  }
  if (legacyRetailType && body.retail_type && String(body.retail_type).trim().toLowerCase() !== legacyRetailType) {
    throw new ApiError(400, "Retail Type does not match the selected Retail lead subtype.");
  }
  return { leadType, retailType };
}

async function createLead(req) {
  const employee = await resolveEmployeeForUser(req);
  const coords = validateCoordinates(req.body.latitude, req.body.longitude);
  const { leadType, retailType } = resolveLeadClassification(req.body);
  const shopName = String(req.body.shop_name || "").trim();
  const dealerName = String(req.body.dealer_name || "").trim();
  const siteName = String(req.body.site_name || "").trim();
  const contactPerson = String(req.body.contact_person || "").trim();
  const designation = String(req.body.contact_person_designation || "").trim();
  const leadName = leadType === "project" ? siteName : retailType === "dealer" ? dealerName : shopName;
  if (leadType === "retail" && retailType === "shop" && !shopName) {
    throw new ApiError(400, "Shop name is required for a Shop lead.");
  }
  if (leadType === "retail" && retailType === "dealer") {
    if (!dealerName) throw new ApiError(400, "Dealer name is required for a Dealer lead.");
  } else if (leadType === "project") {
    if (!siteName) throw new ApiError(400, "Site name is required for a Project lead.");
    if (!contactPerson) throw new ApiError(400, "Contact person is required for a Project lead.");
  }
  const uploadId = String(req.body.shop_photo_upload_id || "");
  const validUploadId = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(uploadId);
  if (!validUploadId) {
    throw new ApiError(400, "Capture and upload a new shop/site photo before submitting the lead.");
  }
  const accuracy = Number(req.body.gps_accuracy_meters);
  if (!Number.isFinite(accuracy) || accuracy < 0) {
    throw new ApiError(400, "A valid GPS accuracy is required.");
  }

  const client = await pool.connect();
  let transactionOpen = false;
  try {
    await client.query("BEGIN");
    transactionOpen = true;
    let photoResult = { rows: [] };
    if (uploadId) {
      photoResult = await client.query(
        `SELECT upload_id, file_name
         FROM public.field_tracking_photo_uploads
         WHERE upload_id = $1
           AND uploaded_by_user_id = $2
           AND employee_id = $3
           AND consumed_at IS NULL
           AND expires_at > NOW()
         FOR UPDATE`,
        [uploadId, Number(req.auth.userId), employee.id]
      );
      if (!photoResult.rows[0]) {
        throw new ApiError(400, "The captured photo is missing, expired, or already used. Capture and upload it again.");
      }
    }

  let sessionId = null;
  if (req.body.tracking_session_id) {
    sessionId = Number(req.body.tracking_session_id);
    const session = await client.query(
      `SELECT id FROM public.field_tracking_sessions
       WHERE id=$1 AND employee_id=$2 AND status='active'
       AND expires_at > NOW()`,
      [sessionId, employee.id]
    );
    if (!session.rows[0]) throw new ApiError(403, "Tracking session is invalid.");
  }

  const shortName = String(req.body.short_name || "").trim() ||
    leadName.split(/\s+/).slice(0, 3).map(word => word[0]).join("").toUpperCase();
  const currentBrandRate = req.body.current_brand_rate === "" || req.body.current_brand_rate == null
    ? null
    : Number(req.body.current_brand_rate);
  if (currentBrandRate !== null && (!Number.isFinite(currentBrandRate) || currentBrandRate < 0)) {
    throw new ApiError(400, "Currently used brand rate must be a valid positive amount.");
  }
  const photoPath = `/uploads/field-tracking-private/${path.basename(photoResult.rows[0].file_name)}`;
  const result = await client.query(
    `INSERT INTO public.field_tracking_leads
     (employee_id, submitted_by_user_id, tracking_session_id, lead_name, short_name,
      contact_person, phone, email, address, latitude, longitude,
      gps_accuracy_meters, submitted_at, shop_photo_path, lead_type, shop_name,
      current_brand, current_brand_rate, site_name, contact_person_designation,
      dealer_name, dealer_capacity, group_name, retail_type)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NOW(),$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)
     RETURNING *`,
    [
      employee.id, Number(req.auth.userId), sessionId,
      leadName, shortName,
      contactPerson || null, req.body.phone || null,
      req.body.email || null, req.body.address || null,
      coords.latitude, coords.longitude, accuracy,
      photoPath,
      leadType,
      retailType === "shop" ? shopName : null,
      leadType === "retail" ? String(req.body.current_brand || "").trim() || null : null,
      leadType === "retail" ? currentBrandRate : null,
      leadType === "project" ? siteName : null,
      leadType === "project" || Boolean(retailType) ? designation || null : null,
      retailType === "dealer" ? dealerName : null,
      retailType === "dealer" ? String(req.body.dealer_capacity || "").trim() || null : null,
      leadType === "project" ? String(req.body.group_name || "").trim() || null : null,
      retailType || null,
    ]
  );
  if (uploadId) {
    await client.query(
      `UPDATE public.field_tracking_photo_uploads
       SET consumed_at = NOW(), lead_id = $2
       WHERE upload_id = $1`,
      [uploadId, result.rows[0].id]
    );
  }
  await client.query("COMMIT");
  transactionOpen = false;
  return result.rows[0];
  } catch (error) {
    if (transactionOpen) await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function getLeadPhoto(req, leadId) {
  const lead = await getLead(req, leadId);
  const fileName = path.basename(lead.shop_photo_path || "");
  if (!fileName) throw new ApiError(404, "Lead photo not found.");
  const filePath = lead.shop_photo_path.startsWith("/uploads/field-tracking-private/")
    ? path.join(PRIVATE_PHOTO_DIRECTORY, fileName)
    : lead.shop_photo_path.startsWith("/uploads/field-tracking/")
      ? path.join(LEGACY_PHOTO_DIRECTORY, fileName)
      : null;
  if (!filePath) throw new ApiError(404, "Lead photo not found.");
  return {
    filePath,
    contentType: path.extname(fileName).toLowerCase() === ".png"
      ? "image/png"
      : path.extname(fileName).toLowerCase() === ".webp"
        ? "image/webp"
        : "image/jpeg",
  };
}

async function getLeads(req) {
  if (isAdminView(req)) {
    const conditions = [];
    const values = [];
    if (req.query.employee_id) {
      values.push(Number(req.query.employee_id));
      conditions.push(`l.employee_id = $${values.length}`);
    }
    if (req.query.start_date) {
      values.push(req.query.start_date);
      conditions.push(`l.submitted_at >= $${values.length}::date`);
    }
    if (req.query.end_date) {
      values.push(req.query.end_date);
      conditions.push(`l.submitted_at < ($${values.length}::date + 1)`);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const result = await pool.query(
      `SELECT l.*, e.employee_name, e.employee_code
       FROM public.field_tracking_leads l
       JOIN public.employees e ON e.id=l.employee_id
       ${where}
       ORDER BY l.submitted_at DESC`,
      values
    );
    return result.rows;
  }
  const employee = await resolveEmployeeForUser(req);
  const conditions = ["l.employee_id=$1"];
  const values = [employee.id];
  if (req.query.start_date) {
    values.push(req.query.start_date);
    conditions.push(`l.submitted_at >= $${values.length}::date`);
  }
  if (req.query.end_date) {
    values.push(req.query.end_date);
    conditions.push(`l.submitted_at < ($${values.length}::date + 1)`);
  }
  const result = await pool.query(
    `SELECT l.*, e.employee_name, e.employee_code
     FROM public.field_tracking_leads l
     JOIN public.employees e ON e.id=l.employee_id
     WHERE ${conditions.join(" AND ")}
     ORDER BY l.submitted_at DESC`,
    values
  );
  return result.rows;
}

async function getLead(req, leadId) {
  if (isAdminView(req)) {
    const result = await pool.query(
      `SELECT l.*, e.employee_name, e.employee_code
       FROM public.field_tracking_leads l
       JOIN public.employees e ON e.id=l.employee_id
       WHERE l.id=$1`,
      [leadId]
    );
    if (!result.rows[0]) throw new ApiError(403, "Lead not found.");
    return result.rows[0];
  }
  const employee = await resolveEmployeeForUser(req);
  const result = await pool.query(
    `SELECT l.*, e.employee_name, e.employee_code
     FROM public.field_tracking_leads l
     JOIN public.employees e ON e.id=l.employee_id
     WHERE l.id=$1 AND l.employee_id=$2`,
    [leadId, employee.id]
  );
  if (!result.rows[0]) throw new ApiError(403, "Lead not found.");
  return result.rows[0];
}

async function updateLeadStatus(req, leadId) {
  const status = String(req.body.status || "").trim();
  if (!["follow_up", "converted", "not_converted", "lost"].includes(status)) {
    throw new ApiError(400, "Invalid lead status.");
  }

  if (!isAdminView(req)) {
    const lead = await getLead(req, leadId);
    if (lead.status !== status && status === "converted") {
      throw new ApiError(403, "Only authorized CRM users can mark a lead converted.");
    }
  }

  const lead = await getLead(req, leadId);
  let clientId = lead.converted_client_id;
  if (status === "converted") {
    if (!clientId) {
      const clientCode = `FT-${Date.now()}`;
      const client = await pool.query(
        `INSERT INTO public.clients
         (client_code, client_name, client_phone, client_email, address_line1,
          under_employee_id, client_status, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,'Active',NOW(),NOW())
         RETURNING id`,
        [
          clientCode, lead.lead_name, lead.phone, lead.email,
          lead.address, lead.employee_id,
        ]
      );
      clientId = client.rows[0].id;
    }
  }
  const result = await pool.query(
    `UPDATE public.field_tracking_leads
     SET status=$1,
         converted_client_id=$2,
         converted_at=CASE WHEN $1='converted' THEN COALESCE(converted_at,NOW()) ELSE converted_at END,
         updated_at=NOW()
     WHERE id=$3
     RETURNING *`,
    [status, clientId, leadId]
  );
  return result.rows[0];
}

async function updateLead(req, leadId) {
  const lead = await getLead(req, leadId);
  const { leadType, retailType } = resolveLeadClassification(req.body, lead);
  const shopName = String(req.body.shop_name ?? (lead.retail_type === "shop" ? lead.shop_name : "") ?? "").trim();
  const dealerName = String(req.body.dealer_name ?? (lead.retail_type === "dealer" ? lead.dealer_name : "") ?? "").trim();
  const siteName = String(req.body.site_name ?? (lead.lead_type === "project" ? lead.site_name : "") ?? "").trim();
  const contactPerson = String(req.body.contact_person ?? lead.contact_person ?? "").trim();
  const designation = String(req.body.contact_person_designation ?? lead.contact_person_designation ?? "").trim();
  if (leadType === "retail" && retailType === "shop" && !shopName) {
    throw new ApiError(400, "Shop name is required for a Shop lead.");
  }
  if (leadType === "retail" && retailType === "dealer" && !dealerName) {
    throw new ApiError(400, "Dealer name is required for a Dealer lead.");
  }
  if (leadType === "project") {
    if (!siteName) throw new ApiError(400, "Site name is required for a Project lead.");
    if (!contactPerson) throw new ApiError(400, "Contact person is required for a Project lead.");
  }
  const leadName = leadType === "project" ? siteName : retailType === "dealer" ? dealerName : shopName;
  const currentBrandRate = req.body.current_brand_rate === undefined
    ? (lead.lead_type === "retail" ? lead.current_brand_rate : null)
    : req.body.current_brand_rate;
  const brandRate = leadType !== "project"
    ? (currentBrandRate == null || currentBrandRate === "" ? null : Number(currentBrandRate))
    : null;
  if (brandRate !== null && (!Number.isFinite(brandRate) || brandRate < 0)) {
    throw new ApiError(400, "Currently used brand rate must be a valid positive amount.");
  }
  const result = await pool.query(
    `UPDATE public.field_tracking_leads
     SET lead_name=$1, short_name=$2, contact_person=$3, phone=$4, email=$5, address=$6,
         lead_type=$7, shop_name=$8, current_brand=$9, current_brand_rate=$10,
         site_name=$11, contact_person_designation=$12, dealer_name=$13,
         dealer_capacity=$14, group_name=$15, retail_type=$16, updated_at=NOW()
     WHERE id=$17
     RETURNING *`,
    [
      leadName,
      String(req.body.short_name ?? lead.short_name ?? "").trim() || null,
      leadType === "retail" ? null : contactPerson || null,
      req.body.phone ?? lead.phone,
      req.body.email ?? lead.email,
      req.body.address ?? lead.address,
      leadType,
      retailType === "shop" ? shopName : null,
      leadType === "retail" ? String(req.body.current_brand ?? (lead.lead_type === "retail" ? lead.current_brand : "") ?? "").trim() || null : null,
      brandRate,
      leadType === "project" ? siteName : null,
      leadType === "project" || leadType === "retail" ? designation || null : null,
      retailType === "dealer" ? dealerName : null,
      retailType === "dealer" ? String(req.body.dealer_capacity ?? (lead.retail_type === "dealer" ? lead.dealer_capacity : "") ?? "").trim() || null : null,
      leadType === "project" ? String(req.body.group_name ?? (lead.lead_type === "project" ? lead.group_name : "") ?? "").trim() || null : null,
      retailType || null,
      leadId,
    ]
  );
  return result.rows[0];
}

async function exportReport(req) {
  const result = isAdminView(req)
    ? await getAdminHistory(req)
    : (await getHistory(req)).sessions;

  const escape = (value) => {
    if (value === null || value === undefined) return "";
    return `"${String(value).replace(/"/g, '""')}"`;
  };
  const headers = [
    "employee_name", "session_id", "started_at", "ended_at", "status",
    "expires_at", "point_count", "stop_count", "lead_count", "converted_lead_count",
    "tracking_duration_seconds", "distance_km", "stop_duration_seconds",
  ];
  const lines = [headers.join(",")];
  for (const row of result) {
    lines.push(headers.map((header) => escape(row[header])).join(","));
  }
  return lines.join("\n");
}

module.exports = {
  startSessionExpiryJob,
  startTrackingHeartbeatJob,
  getStatus,
  startSession,
  stopSession,
  uploadPoints,
  uploadHeartbeat,
  uploadTrackingEvents,
  getTrackingAlerts,
  getHistory,
  getRoute,
  getStops,
  getAdminLive,
  getAdminLiveDashboard,
    getAdminActiveStatus,
  getAdminEmployees,
  getAdminHistory,
  getDailyMapData,
    getDailyMatchedRoutes,
  uploadLeadPhoto,
  discardLeadPhoto,
  createLead,
  getLeadPhoto,
  getLeads,
  getLead,
  updateLead,
  updateLeadStatus,
  exportReport,
  __testables: {
    appendMatchedRouteGeometry,
  },
};

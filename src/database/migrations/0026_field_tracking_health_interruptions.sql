BEGIN;

CREATE TABLE IF NOT EXISTS public.field_tracking_health (
  id BIGSERIAL PRIMARY KEY,
  employee_id BIGINT NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  session_id BIGINT REFERENCES public.field_tracking_sessions(id) ON DELETE CASCADE,
  status VARCHAR(48) NOT NULL DEFAULT 'ACTIVE',
  last_heartbeat_at TIMESTAMPTZ,
  last_gps_point_at TIMESTAMPTZ,
  last_successful_sync_at TIMESTAMPTZ,
  last_known_latitude NUMERIC(10,7),
  last_known_longitude NUMERIC(10,7),
  gps_status VARCHAR(32),
  network_status VARCHAR(32),
  location_permission_status VARCHAR(32),
  battery_level SMALLINT CHECK (battery_level BETWEEN 0 AND 100),
  interruption_started_at TIMESTAMPTZ,
  interruption_detected_at TIMESTAMPTZ,
  interruption_reason TEXT,
  tracking_resumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(employee_id)
);

CREATE INDEX IF NOT EXISTS field_tracking_health_session_idx
  ON public.field_tracking_health(session_id);
CREATE INDEX IF NOT EXISTS field_tracking_health_heartbeat_idx
  ON public.field_tracking_health(status, last_heartbeat_at);

CREATE TABLE IF NOT EXISTS public.field_tracking_events (
  id BIGSERIAL PRIMARY KEY,
  employee_id BIGINT NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  session_id BIGINT REFERENCES public.field_tracking_sessions(id) ON DELETE CASCADE,
  device_event_id VARCHAR(128),
  event_type VARCHAR(48) NOT NULL,
  classification VARCHAR(16) NOT NULL DEFAULT 'confirmed'
    CHECK (classification IN ('confirmed', 'inferred')),
  reason TEXT,
  source VARCHAR(32) NOT NULL,
  device_timestamp TIMESTAMPTZ,
  server_detected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_known_latitude NUMERIC(10,7),
  last_known_longitude NUMERIC(10,7),
  last_gps_point_at TIMESTAMPTZ,
  last_heartbeat_at TIMESTAMPTZ,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS field_tracking_events_device_unique
  ON public.field_tracking_events(employee_id, device_event_id)
  WHERE device_event_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS field_tracking_events_employee_time_idx
  ON public.field_tracking_events(employee_id, server_detected_at DESC);
CREATE INDEX IF NOT EXISTS field_tracking_events_type_time_idx
  ON public.field_tracking_events(event_type, server_detected_at DESC);

CREATE TABLE IF NOT EXISTS public.field_tracking_interruptions (
  id BIGSERIAL PRIMARY KEY,
  employee_id BIGINT NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  session_id BIGINT REFERENCES public.field_tracking_sessions(id) ON DELETE CASCADE,
  event_id BIGINT REFERENCES public.field_tracking_events(id) ON DELETE RESTRICT,
  status VARCHAR(48) NOT NULL,
  reason TEXT,
  classification VARCHAR(16) NOT NULL DEFAULT 'confirmed'
    CHECK (classification IN ('confirmed', 'inferred')),
  started_at TIMESTAMPTZ NOT NULL,
  detected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resumed_at TIMESTAMPTZ,
  duration_seconds INTEGER NOT NULL DEFAULT 0 CHECK (duration_seconds >= 0),
  last_known_latitude NUMERIC(10,7),
  last_known_longitude NUMERIC(10,7),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS field_tracking_interruptions_open_idx
  ON public.field_tracking_interruptions(employee_id, resumed_at)
  WHERE resumed_at IS NULL;
CREATE INDEX IF NOT EXISTS field_tracking_interruptions_employee_time_idx
  ON public.field_tracking_interruptions(employee_id, started_at DESC);

CREATE TABLE IF NOT EXISTS public.field_tracking_alerts (
  id BIGSERIAL PRIMARY KEY,
  employee_id BIGINT NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  session_id BIGINT REFERENCES public.field_tracking_sessions(id) ON DELETE CASCADE,
  event_id BIGINT REFERENCES public.field_tracking_events(id) ON DELETE RESTRICT,
  interruption_id BIGINT REFERENCES public.field_tracking_interruptions(id) ON DELETE RESTRICT,
  event_type VARCHAR(48) NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'open',
  title VARCHAR(180) NOT NULL,
  classification VARCHAR(16) NOT NULL DEFAULT 'confirmed',
  server_detected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS field_tracking_alerts_open_idx
  ON public.field_tracking_alerts(status, server_detected_at DESC);
CREATE INDEX IF NOT EXISTS field_tracking_alerts_employee_time_idx
  ON public.field_tracking_alerts(employee_id, server_detected_at DESC);

COMMIT;

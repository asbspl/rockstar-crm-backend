BEGIN;

ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS employee_id BIGINT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.users'::regclass
      AND conname = 'users_employee_id_fkey'
  ) THEN
    ALTER TABLE public.users
      ADD CONSTRAINT users_employee_id_fkey
      FOREIGN KEY (employee_id) REFERENCES public.employees(id) ON DELETE SET NULL;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS users_employee_id_unique
  ON public.users(employee_id)
  WHERE employee_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.field_tracking_sessions (
  id BIGSERIAL PRIMARY KEY,
  employee_id BIGINT NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  started_by_user_id BIGINT NOT NULL REFERENCES public.users(id),
  started_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ,
  status VARCHAR(16) NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'stopped', 'expired')),
  stop_reason VARCHAR(32),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (expires_at = started_at + INTERVAL '10 hours')
);

CREATE UNIQUE INDEX IF NOT EXISTS field_tracking_one_active_session
  ON public.field_tracking_sessions(employee_id)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS field_tracking_sessions_employee_started_idx
  ON public.field_tracking_sessions(employee_id, started_at DESC);

CREATE TABLE IF NOT EXISTS public.field_tracking_points (
  id BIGSERIAL PRIMARY KEY,
  employee_id BIGINT NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  session_id BIGINT NOT NULL REFERENCES public.field_tracking_sessions(id) ON DELETE CASCADE,
  device_point_id VARCHAR(128),
  latitude NUMERIC(10,7) NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude NUMERIC(10,7) NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  accuracy_meters NUMERIC(10,2) CHECK (accuracy_meters >= 0),
  speed_mps NUMERIC(10,2) CHECK (speed_mps >= 0),
  heading_degrees NUMERIC(6,2) CHECK (heading_degrees BETWEEN 0 AND 360),
  captured_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS field_tracking_points_device_unique
  ON public.field_tracking_points(employee_id, session_id, device_point_id)
  WHERE device_point_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS field_tracking_points_session_time_idx
  ON public.field_tracking_points(session_id, captured_at);

CREATE TABLE IF NOT EXISTS public.field_tracking_stops (
  id BIGSERIAL PRIMARY KEY,
  employee_id BIGINT NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  session_id BIGINT NOT NULL REFERENCES public.field_tracking_sessions(id) ON DELETE CASCADE,
  latitude NUMERIC(10,7) NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude NUMERIC(10,7) NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  accuracy_meters NUMERIC(10,2),
  started_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ,
  duration_seconds INTEGER NOT NULL DEFAULT 0 CHECK (duration_seconds >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS field_tracking_stops_employee_time_idx
  ON public.field_tracking_stops(employee_id, started_at DESC);
CREATE INDEX IF NOT EXISTS field_tracking_stops_session_idx
  ON public.field_tracking_stops(session_id);

CREATE TABLE IF NOT EXISTS public.field_tracking_leads (
  id BIGSERIAL PRIMARY KEY,
  employee_id BIGINT NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  submitted_by_user_id BIGINT NOT NULL REFERENCES public.users(id),
  tracking_session_id BIGINT REFERENCES public.field_tracking_sessions(id),
  lead_name VARCHAR(180) NOT NULL,
  short_name VARCHAR(30),
  contact_person VARCHAR(180),
  phone VARCHAR(20),
  email VARCHAR(254),
  address TEXT,
  latitude NUMERIC(10,7) NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude NUMERIC(10,7) NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  gps_accuracy_meters NUMERIC(10,2) CHECK (gps_accuracy_meters >= 0),
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  shop_photo_path TEXT NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'follow_up'
    CHECK (status IN ('follow_up', 'converted', 'not_converted', 'lost')),
  converted_client_id BIGINT REFERENCES public.clients(id),
  converted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS field_tracking_leads_employee_submitted_idx
  ON public.field_tracking_leads(employee_id, submitted_at DESC);
CREATE INDEX IF NOT EXISTS field_tracking_leads_session_idx
  ON public.field_tracking_leads(tracking_session_id);

INSERT INTO public.permission_modules (key, name, description)
VALUES ('field_tracking', 'Field Tracking', 'Employee field tracking and market visit access.')
ON CONFLICT (key) DO UPDATE
SET name = EXCLUDED.name,
    description = EXCLUDED.description,
    updated_at = NOW();

INSERT INTO public.permissions (key, name, description, module_id, is_active)
SELECT seed.key, seed.name, seed.description, m.id, TRUE
FROM (
  VALUES
    ('live_tracking.view', 'Live Tracking View', 'View own live and historical tracking.'),
    ('live_tracking.view_all', 'Live Tracking View All', 'View authorized employees live tracking.'),
    ('live_tracking.start', 'Live Tracking Start', 'Start own tracking sessions.'),
    ('live_tracking.stop', 'Live Tracking Stop', 'Stop own tracking sessions.'),
    ('live_tracking.history', 'Live Tracking History', 'View tracking history.'),
    ('live_tracking.leads.view', 'Field Leads View', 'View field leads.'),
    ('live_tracking.reports.export', 'Live Tracking Reports Export', 'Export tracking reports.')
) AS seed(key, name, description)
JOIN public.permission_modules m ON m.key = 'field_tracking'
ON CONFLICT (key) DO UPDATE
SET name = EXCLUDED.name,
    description = EXCLUDED.description,
    module_id = EXCLUDED.module_id,
    is_active = TRUE,
    updated_at = NOW();

INSERT INTO public.role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM public.roles r
JOIN public.permissions p
  ON p.key LIKE 'live_tracking.%'
WHERE r.code IN ('SUPER_ADMIN', 'ADMIN')
ON CONFLICT DO NOTHING;

INSERT INTO public.role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM public.roles r
JOIN public.permissions p
  ON p.key IN (
    'live_tracking.view',
    'live_tracking.start',
    'live_tracking.stop',
    'live_tracking.history',
    'live_tracking.leads.view',
    'live_tracking.reports.export'
  )
WHERE r.code IN ('SALES_EXECUTIVE', 'MANAGER')
ON CONFLICT DO NOTHING;

COMMIT;

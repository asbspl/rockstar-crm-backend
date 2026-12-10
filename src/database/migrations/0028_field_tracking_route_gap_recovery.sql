CREATE TABLE IF NOT EXISTS public.field_tracking_route_gap_recoveries (
  id BIGSERIAL PRIMARY KEY,

  session_id BIGINT NOT NULL
    REFERENCES public.field_tracking_sessions(id) ON DELETE CASCADE,

  route_date DATE NOT NULL,
  gap_key VARCHAR(64) NOT NULL,

  start_point_id BIGINT NOT NULL,
  end_point_id BIGINT NOT NULL,

  start_captured_at TIMESTAMPTZ NOT NULL,
  end_captured_at TIMESTAMPTZ NOT NULL,

  start_latitude DOUBLE PRECISION NOT NULL,
  start_longitude DOUBLE PRECISION NOT NULL,
  end_latitude DOUBLE PRECISION NOT NULL,
  end_longitude DOUBLE PRECISION NOT NULL,

  status VARCHAR(24) NOT NULL DEFAULT 'pending'
    CHECK (
      status IN (
        'pending',
        'retry_wait',
        'recovered',
        'rejected'
      )
    ),

  attempt_count INTEGER NOT NULL DEFAULT 0,

  next_attempt_at TIMESTAMPTZ,

  recovered_geometry JSONB,
  recovery_distance_meters DOUBLE PRECISION,
  recovery_duration_seconds DOUBLE PRECISION,
  recovery_confidence DOUBLE PRECISION,

  last_error TEXT,
  recovered_at TIMESTAMPTZ,

  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  UNIQUE(session_id, route_date, gap_key)
);

CREATE INDEX IF NOT EXISTS field_tracking_gap_recovery_retry_idx
  ON public.field_tracking_route_gap_recoveries(status, next_attempt_at);

CREATE INDEX IF NOT EXISTS field_tracking_gap_recovery_session_idx
  ON public.field_tracking_route_gap_recoveries(session_id, route_date);

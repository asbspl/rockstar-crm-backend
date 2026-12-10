CREATE TABLE IF NOT EXISTS public.field_tracking_matched_routes (
  id BIGSERIAL PRIMARY KEY,
  session_id BIGINT NOT NULL
    REFERENCES public.field_tracking_sessions(id) ON DELETE CASCADE,
  route_date DATE NOT NULL,
  route_geometry JSONB,
  match_status VARCHAR(32) NOT NULL DEFAULT 'pending',
  match_confidence DOUBLE PRECISION,
  matched_point_count INTEGER NOT NULL DEFAULT 0,
  last_point_id BIGINT,
  last_captured_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(session_id, route_date)
);

CREATE INDEX IF NOT EXISTS field_tracking_matched_routes_date_idx
  ON public.field_tracking_matched_routes(route_date);

CREATE INDEX IF NOT EXISTS field_tracking_matched_routes_session_idx
  ON public.field_tracking_matched_routes(session_id);

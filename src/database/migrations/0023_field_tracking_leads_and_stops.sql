BEGIN;

ALTER TABLE public.field_tracking_leads
  ADD COLUMN IF NOT EXISTS lead_type VARCHAR(16),
  ADD COLUMN IF NOT EXISTS shop_name VARCHAR(180),
  ADD COLUMN IF NOT EXISTS current_brand VARCHAR(180),
  ADD COLUMN IF NOT EXISTS current_brand_rate NUMERIC(12,2),
  ADD COLUMN IF NOT EXISTS site_name VARCHAR(180),
  ADD COLUMN IF NOT EXISTS contact_person_designation VARCHAR(180);

UPDATE public.field_tracking_leads
SET lead_type = 'retail'
WHERE lead_type IS NULL;

ALTER TABLE public.field_tracking_leads
  ALTER COLUMN lead_type SET DEFAULT 'retail',
  ALTER COLUMN lead_type SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.field_tracking_leads'::regclass
      AND conname = 'field_tracking_leads_lead_type_check'
  ) THEN
    ALTER TABLE public.field_tracking_leads
      ADD CONSTRAINT field_tracking_leads_lead_type_check
      CHECK (lead_type IN ('retail', 'project'));
  END IF;
END $$;

ALTER TABLE public.field_tracking_stops
  ADD COLUMN IF NOT EXISTS stop_status VARCHAR(16) NOT NULL DEFAULT 'candidate',
  ADD COLUMN IF NOT EXISTS stop_date DATE;

UPDATE public.field_tracking_stops
SET stop_status = CASE
      WHEN duration_seconds >= 600 THEN 'confirmed'
      ELSE 'candidate'
    END,
    stop_date = COALESCE(stop_date, (started_at AT TIME ZONE 'UTC')::date)
WHERE stop_status IS NULL OR stop_status = 'candidate';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.field_tracking_stops'::regclass
      AND conname = 'field_tracking_stops_status_check'
  ) THEN
    ALTER TABLE public.field_tracking_stops
      ADD CONSTRAINT field_tracking_stops_status_check
      CHECK (stop_status IN ('candidate', 'confirmed'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS field_tracking_stops_confirmed_idx
  ON public.field_tracking_stops(session_id, started_at)
  WHERE duration_seconds >= 600;

CREATE INDEX IF NOT EXISTS field_tracking_leads_type_idx
  ON public.field_tracking_leads(lead_type, submitted_at DESC);

COMMIT;

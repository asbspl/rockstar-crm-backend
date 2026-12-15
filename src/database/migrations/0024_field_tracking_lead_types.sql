BEGIN;

ALTER TABLE public.field_tracking_leads
  ADD COLUMN IF NOT EXISTS dealer_name VARCHAR(180),
  ADD COLUMN IF NOT EXISTS dealer_capacity VARCHAR(120),
  ADD COLUMN IF NOT EXISTS group_name VARCHAR(180),
  ALTER COLUMN shop_photo_path DROP NOT NULL;

ALTER TABLE public.field_tracking_leads
  DROP CONSTRAINT IF EXISTS field_tracking_leads_lead_type_check;

ALTER TABLE public.field_tracking_leads
  ADD CONSTRAINT field_tracking_leads_lead_type_check
  CHECK (lead_type IN ('retail', 'dealer', 'shop', 'project'));

COMMIT;

BEGIN;

ALTER TABLE public.field_tracking_leads
  ADD COLUMN IF NOT EXISTS retail_type VARCHAR(16);

UPDATE public.field_tracking_leads
SET retail_type = CASE
      WHEN lead_type = 'dealer' THEN 'dealer'
      WHEN lead_type = 'shop' THEN 'shop'
      WHEN lead_type = 'retail' THEN COALESCE(retail_type, 'shop')
      ELSE NULL
    END,
    lead_type = CASE
      WHEN lead_type IN ('dealer', 'shop') THEN 'retail'
      ELSE lead_type
    END;

ALTER TABLE public.field_tracking_leads
  DROP CONSTRAINT IF EXISTS field_tracking_leads_lead_type_check,
  DROP CONSTRAINT IF EXISTS field_tracking_leads_retail_type_check;

ALTER TABLE public.field_tracking_leads
  ADD CONSTRAINT field_tracking_leads_lead_type_check
    CHECK (lead_type IN ('retail', 'project')),
  ADD CONSTRAINT field_tracking_leads_retail_type_check
    CHECK (
      (lead_type = 'retail' AND retail_type IS NOT NULL AND retail_type IN ('dealer', 'shop'))
      OR (lead_type = 'project' AND retail_type IS NULL)
    );

COMMIT;

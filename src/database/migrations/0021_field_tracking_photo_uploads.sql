CREATE TABLE IF NOT EXISTS public.field_tracking_photo_uploads (
  upload_id UUID PRIMARY KEY,
  uploaded_by_user_id BIGINT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  employee_id BIGINT NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  file_name VARCHAR(255) NOT NULL UNIQUE,
  mime_type VARCHAR(32) NOT NULL
    CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '2 hours'),
  consumed_at TIMESTAMPTZ,
  lead_id BIGINT REFERENCES public.field_tracking_leads(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS field_tracking_photo_uploads_owner_expiry_idx
  ON public.field_tracking_photo_uploads(uploaded_by_user_id, employee_id, expires_at);

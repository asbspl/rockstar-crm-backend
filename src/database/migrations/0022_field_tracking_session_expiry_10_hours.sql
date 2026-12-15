DO $$
DECLARE
  expiry_constraint RECORD;
BEGIN
  FOR expiry_constraint IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.field_tracking_sessions'::regclass
      AND contype = 'c'
      AND POSITION('expires_at' IN pg_get_constraintdef(oid)) > 0
      AND POSITION('started_at' IN pg_get_constraintdef(oid)) > 0
      AND POSITION('interval' IN pg_get_constraintdef(oid)) > 0
  LOOP
    EXECUTE format(
      'ALTER TABLE public.field_tracking_sessions DROP CONSTRAINT %I',
      expiry_constraint.conname
    );
  END LOOP;

  UPDATE public.field_tracking_sessions
  SET expires_at = started_at + INTERVAL '10 hours'
  WHERE expires_at IS DISTINCT FROM started_at + INTERVAL '10 hours';

  ALTER TABLE public.field_tracking_sessions
    ADD CONSTRAINT field_tracking_sessions_expiry_10_hours_check
    CHECK (expires_at = started_at + INTERVAL '10 hours');
END $$;

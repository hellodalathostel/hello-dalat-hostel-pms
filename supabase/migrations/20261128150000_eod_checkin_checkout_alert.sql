-- Bao cao cuoi ngay: booking chua check-in / chua check-out -> Telegram bot 1
-- Edge Function: eod-checkin-checkout-alert (verify_jwt = true)
-- Lich: 22:00 ICT = 15:00 UTC hang ngay
-- Khong tao bang moi -> khong can GRANT/RLS.

-- 1) Dang ky heartbeat cho ops-guardian (reportRun nem UNKNOWN_JOB neu thieu dong nay)
INSERT INTO automation.job_registry
  (job_name, description, expected_interval, grace_period, severity, cron_job_name)
VALUES
  ('eod-checkin-checkout-alert',
   'Bao cao 22:00 ICT: booking chua check-in / chua check-out (gom ca qua han)',
   interval '1 day', interval '01:00:00', 'Binh Thuong', 'eod-checkin-checkout-alert')
ON CONFLICT (job_name) DO UPDATE
  SET description = EXCLUDED.description,
      cron_job_name = EXCLUDED.cron_job_name,
      updated_at = now();

-- 2) Cron — JWT doc tu Vault (pms_service_role_jwt), giong daily-revenue / room-report-bot
SELECT cron.schedule(
  'eod-checkin-checkout-alert',
  '0 15 * * *',
  $$
  SELECT net.http_post(
    url := 'https://rcfhhgywjdwqcgnpkbtl.supabase.co/functions/v1/eod-checkin-checkout-alert',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'pms_service_role_jwt')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 20000
  );
  $$
);

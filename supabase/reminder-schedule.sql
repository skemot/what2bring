-- OPTIONAL: run reminders every 15 minutes from Supabase (free, works on any Vercel plan).
-- Vercel's Hobby plan only allows a once-a-day cron, which would send a "10am" reminder
-- whenever that daily run happens. This makes reminders go out within 15 minutes of the
-- chosen local time.
--
-- 1. In Supabase: Database > Extensions, enable "pg_cron" and "pg_net".
-- 2. In Vercel: Settings > Environment Variables, add CRON_SECRET (any long random string), redeploy.
-- 3. Replace YOUR_CRON_SECRET below with the same value and run this in the SQL editor.

select cron.schedule(
  'what2bring-send-reminders',
  '*/15 * * * *',
  $$
  select net.http_get(
    url := 'https://what2bring.app/api/send-reminders',
    headers := jsonb_build_object('Authorization', 'Bearer YOUR_CRON_SECRET'),
    timeout_milliseconds := 60000
  );
  $$
);

-- To stop it later:  select cron.unschedule('what2bring-send-reminders');

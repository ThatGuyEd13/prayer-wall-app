-- Runs the archive-old-posts function every day at 9:00 UTC (4 AM Central).
-- Replace REPLACE_WITH_CRON_SECRET with the same value stored as the
-- CRON_SECRET secret on the function before running this. Do not commit the
-- real value.
create extension if not exists pg_cron;
create extension if not exists pg_net;

select cron.schedule(
  'archive-old-posts-daily',
  '0 9 * * *',
  $$
  select net.http_post(
    url := 'https://fvxemzuhovbofxxpbdhl.supabase.co/functions/v1/archive-old-posts',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', 'REPLACE_WITH_CRON_SECRET'),
    body := '{}'::jsonb
  );
  $$
);

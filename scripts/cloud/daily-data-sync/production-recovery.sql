-- Production operations only. No credential or collection parameters in cron.
-- Relay only enabled schedule names to the runtime, never private settings.
BEGIN;
DO $guard$
BEGIN
  IF current_user <> 'postgres' OR current_database() <> 'postgres' OR
    (SELECT count(*) FROM daily_data_sync_prod_ops.settings
      WHERE singleton AND origin = 'https://patimagroup-work.com' AND target_id = 'bundle-loopback-api') <> 1 OR
    NOT EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'daily-data-sync-prod-tick' AND active)
  THEN RAISE EXCEPTION 'Wrong recovery target'; END IF;
END $guard$;

CREATE VIEW meta_ads.active_recovery_schedules WITH (security_barrier = true) AS
  SELECT s.key FROM daily_data_sync_prod_ops.schedules s
  WHERE NOT s.paused AND EXISTS (SELECT 1 FROM daily_data_sync_prod_ops.settings WHERE singleton AND NOT stopped)
    AND EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'daily-data-sync-prod-tick' AND active)
    AND EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'daily-data-sync-recovery-wake' AND active);
REVOKE ALL ON meta_ads.active_recovery_schedules FROM PUBLIC, anon, authenticated, service_role, meta_ads_prod_runtime;
GRANT SELECT ON meta_ads.active_recovery_schedules TO meta_ads_prod_runtime;

-- UTC 19,21,23 = 04,06,08 Asia/Seoul. A second wake covers cold-start failures.
SELECT cron.schedule('daily-data-sync-recovery-wake','0,5 19,21,23 * * *',$job$
  SELECT net.http_get(url := 'https://patimagroup-work.com/backend-api/health/live',
    timeout_milliseconds := 45000)
  WHERE EXISTS (SELECT 1 FROM meta_ads.active_recovery_schedules);
$job$);

SELECT json_build_object('active', (SELECT count(*) FROM meta_ads.active_recovery_schedules),
  'runtimeRead', has_table_privilege('meta_ads_prod_runtime','meta_ads.active_recovery_schedules','SELECT'),
  'publicRead',has_table_privilege('anon','meta_ads.active_recovery_schedules','SELECT')) AS review;
COMMIT;

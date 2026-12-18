BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '10s';

-- Production only. One replica, one outgoing generation, session pooling.
-- No changes to login, grants, passwords, global limits or per-process pool sizes.
DO $guard$
BEGIN
  IF (SELECT count(*) FROM pg_roles
      WHERE ((rolname = 'meta_ads_prod_runtime' AND rolconnlimit IN (5, 8))
          OR (rolname = 'meta_ads_unified_report' AND rolconnlimit IN (3, 6)))
        AND rolcanlogin AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole
        AND NOT rolreplication AND NOT rolbypassrls) <> 2 THEN
    RAISE EXCEPTION 'Unexpected production role or connection limit';
  END IF;
  IF current_setting('max_connections')::int - current_setting('superuser_reserved_connections')::int
      - coalesce(current_setting('reserved_connections', true)::int, 0) <
      14 + (SELECT count(*) FROM pg_stat_activity WHERE backend_type = 'client backend'
            AND usename NOT IN ('meta_ads_prod_runtime', 'meta_ads_unified_report')) THEN
    RAISE EXCEPTION 'Insufficient database capacity for overlapping releases';
  END IF;
END
$guard$;

ALTER ROLE meta_ads_prod_runtime CONNECTION LIMIT 8;
ALTER ROLE meta_ads_unified_report CONNECTION LIMIT 6;

SELECT rolname, rolconnlimit FROM pg_roles
WHERE rolname IN ('meta_ads_prod_runtime','meta_ads_unified_report') ORDER BY rolname;
COMMIT;

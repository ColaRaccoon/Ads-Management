-- Derived results only. No triggers, locks or changes on collection tables.
CREATE TABLE "cafe24_daily_results" (
  "business_date" date PRIMARY KEY,
  "input_key" text,
  "state" varchar(12) NOT NULL DEFAULT 'PENDING',
  "attempts" integer NOT NULL DEFAULT 0,
  "manual" boolean NOT NULL DEFAULT false,
  "queued_at" timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "retry_at" timestamptz(3),
  "saved_at" timestamptz(3),
  "issues" text[] NOT NULL DEFAULT '{}',
  "payload" jsonb,
  CONSTRAINT "cafe24_daily_state" CHECK ("state" IN ('PENDING','READY','FAILED','MISSING') AND attempts >= 0),
  CONSTRAINT "cafe24_daily_payload" CHECK (
    ("saved_at" IS NULL) = ("payload" IS NULL) AND ("state" <> 'READY' OR "payload" IS NOT NULL)
    AND ("payload" IS NULL OR (jsonb_typeof("payload") = 'object'
      AND "payload" ?& ARRAY['rows','summary','totals'] AND jsonb_typeof("payload"->'rows') = 'array'))
  )
);

-- The server may replace derived JSON, never delete history or expose it to browser roles.
ALTER TABLE "cafe24_daily_results" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE "cafe24_daily_results" FROM PUBLIC;
DO $daily$
DECLARE db_role text;
BEGIN
  FOREACH db_role IN ARRAY ARRAY['anon','authenticated','service_role','meta_ads_stg_runtime',
     'meta_ads_prod_runtime','phase08_runtime','meta_ads_prod_backup','meta_ads_stg_backup'] LOOP
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = db_role) THEN
      EXECUTE format('REVOKE ALL ON TABLE cafe24_daily_results FROM %I', db_role);
      IF db_role IN ('anon','authenticated','service_role') THEN CONTINUE; END IF;
      EXECUTE format('GRANT SELECT ON TABLE cafe24_daily_results TO %I', db_role);
      EXECUTE format('CREATE POLICY %I ON cafe24_daily_results FOR SELECT TO %I USING (true)',db_role || '_read',db_role);
      IF db_role NOT IN ('meta_ads_prod_backup','meta_ads_stg_backup') THEN
        EXECUTE format('GRANT INSERT, UPDATE ON TABLE cafe24_daily_results TO %I', db_role);
        EXECUTE format('CREATE POLICY %I ON cafe24_daily_results FOR INSERT TO %I WITH CHECK (true)',db_role || '_insert',db_role);
        EXECUTE format('CREATE POLICY %I ON cafe24_daily_results FOR UPDATE TO %I USING (true) WITH CHECK (true)',db_role || '_update',db_role);
      END IF;
    END IF;
  END LOOP;
END $daily$;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
CREATE TABLE "promotion_items" (
  "promotion_id" UUID NOT NULL REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "product_id" UUID NOT NULL REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "position" INTEGER NOT NULL,
  PRIMARY KEY ("promotion_id", "product_id"),
  CHECK ("promotion_id" <> "product_id")
);
CREATE UNIQUE INDEX "promotion_items_promotion_id_position_key" ON "promotion_items" ("promotion_id", "position");
CREATE INDEX "promotion_items_product_id_idx" ON "promotion_items" ("product_id");
ALTER TABLE "product_cost_rules" ADD COLUMN "is_inherited" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "cafe24_product_rules" DROP CONSTRAINT "cafe24_rule_match_target_check",
  ADD CONSTRAINT "cafe24_rule_match_target_check"
    CHECK ("match_target" IN ('LEGACY_COMBINED', 'SEPARATE', 'PROMOTION_NUMBER')),
  ADD CONSTRAINT "promotion_number_only" CHECK ("match_target" <> 'PROMOTION_NUMBER' OR (
    jsonb_typeof("product_numbers") = 'array' AND jsonb_array_length("product_numbers") = 1
    AND jsonb_typeof("product_numbers"->0) = 'string' AND "product_numbers"->>0 ~ '^[0-9]{1,64}$'
    AND "product_name_aliases" = '[]'::jsonb AND "product_name_include_keywords" = '[]'::jsonb
    AND "product_name_exclude_keywords" = '[]'::jsonb AND "option_include_keywords" = '[]'::jsonb
    AND "option_exclude_keywords" = '[]'::jsonb AND "ad_cost_source_product_id" IS NULL
    AND "sale_price_krw_override" IS NULL AND "product_cost_krw_override" IS NULL
    AND "shipping_krw_override" IS NULL AND "extra_cost_krw_override" IS NULL
  ));
CREATE UNIQUE INDEX "promotion_one_active_number" ON "cafe24_product_rules" (("product_numbers"->>0))
  WHERE "is_active" AND "match_target" = 'PROMOTION_NUMBER';
CREATE UNIQUE INDEX "promotion_one_number_rule" ON "cafe24_product_rules" ("product_id")
  WHERE "match_target" = 'PROMOTION_NUMBER';
-- The API and backup users are distinct from the owner on hosted installations.
ALTER TABLE "promotion_items" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE "promotion_items" FROM PUBLIC;
DO $promotion$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON TABLE promotion_items FROM %I', role_name);
    END IF;
  END LOOP;
  FOREACH role_name IN ARRAY ARRAY['meta_ads_stg_runtime', 'meta_ads_prod_runtime', 'phase08_runtime',
                                   'meta_ads_prod_backup', 'meta_ads_stg_backup'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON TABLE promotion_items FROM %I', role_name);
      EXECUTE format('GRANT SELECT ON TABLE promotion_items TO %I', role_name);
      EXECUTE format('CREATE POLICY %I ON promotion_items FOR SELECT TO %I USING (true)',
        role_name || '_promotion_read', role_name);
      IF role_name NOT IN ('meta_ads_prod_backup', 'meta_ads_stg_backup') THEN
        EXECUTE format('GRANT INSERT ON TABLE promotion_items TO %I', role_name);
        EXECUTE format('CREATE POLICY %I ON promotion_items FOR INSERT TO %I WITH CHECK (true)',
          role_name || '_promotion_create', role_name);
      END IF;
    END IF;
  END LOOP;
END $promotion$;
COMMIT;

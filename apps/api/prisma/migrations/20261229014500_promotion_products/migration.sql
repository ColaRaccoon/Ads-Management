BEGIN;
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
COMMIT;

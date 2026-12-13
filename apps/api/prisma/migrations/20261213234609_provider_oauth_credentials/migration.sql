-- Add durable encrypted credentials for the existing Meta and Google connections.
-- No table, role, grant, RLS policy or existing credential is changed.
ALTER TABLE "source_credentials" DROP CONSTRAINT "source_credentials_kind_check";
ALTER TABLE "source_credentials" ADD CONSTRAINT "source_credentials_kind_check"
  CHECK ("kind" IN ('CAFE24_REFRESH', 'CAFE24_ACCESS', 'META_TOKEN', 'GOOGLE_OAUTH'));

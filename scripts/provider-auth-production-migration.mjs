// Follow the existing production migration wrapper; owner authority never survives commit.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
const name = '20261213234609_provider_oauth_credentials';
const bytes = readFileSync(new URL(`../apps/api/prisma/migrations/${name}/migration.sql`, import.meta.url));
const checksum = createHash('sha256').update(bytes).digest('hex');
const rollback = process.argv.includes('--rollback');
if (!process.argv[2]) throw Error('OUTPUT_REQUIRED');
const sql = `BEGIN;
SET LOCAL search_path=meta_ads,pg_catalog;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='20s';
DO $pre$ BEGIN
 IF current_database()<>'postgres' OR current_user<>'postgres'
 OR EXISTS(SELECT 1 FROM meta_ads._prisma_migrations WHERE migration_name='${name}')
 OR pg_has_role('postgres','meta_ads_app','SET')
 OR NOT EXISTS(SELECT 1 FROM pg_class WHERE oid='meta_ads.source_credentials'::regclass
   AND relowner='meta_ads_app'::regrole AND relrowsecurity AND relforcerowsecurity)
 THEN RAISE EXCEPTION 'PROVIDER_AUTH_MIGRATION_PRECONDITION'; END IF;
END $pre$;
CREATE TEMP TABLE provider_auth_memberships ON COMMIT DROP AS SELECT * FROM pg_auth_members
 WHERE roleid='meta_ads_app'::regrole AND member='postgres'::regrole;
GRANT meta_ads_app TO postgres WITH ADMIN FALSE, INHERIT FALSE, SET TRUE GRANTED BY postgres;
SET LOCAL ROLE meta_ads_app;
LOCK TABLE meta_ads._prisma_migrations IN SHARE ROW EXCLUSIVE MODE;
${bytes.toString('utf8')}
INSERT INTO meta_ads._prisma_migrations(id,checksum,finished_at,migration_name,started_at,applied_steps_count)
 VALUES('${randomUUID()}','${checksum}',clock_timestamp(),'${name}',transaction_timestamp(),1);
RESET ROLE;
REVOKE meta_ads_app FROM postgres GRANTED BY postgres;
DO $post$ BEGIN
 IF pg_has_role('postgres','meta_ads_app','SET')
 OR (SELECT jsonb_agg(to_jsonb(a) ORDER BY oid) FROM pg_auth_members a WHERE roleid='meta_ads_app'::regrole AND member='postgres'::regrole)
 IS DISTINCT FROM (SELECT jsonb_agg(to_jsonb(b) ORDER BY oid) FROM provider_auth_memberships b)
 THEN RAISE EXCEPTION 'PROVIDER_AUTH_AUTHORITY_NOT_RESTORED'; END IF;
END $post$;
SELECT '${name}' migration,'${checksum}' checksum,${!rollback} committed,
 (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid='meta_ads.source_credentials'::regclass
 AND conname='source_credentials_kind_check') definition;
${rollback ? 'ROLLBACK' : 'COMMIT'};
`;
writeFileSync(process.argv[2], sql, { flag: 'wx' });
console.log(JSON.stringify({ migration: name, checksum, rollback, sqlSha256: createHash('sha256').update(sql).digest('hex') }));

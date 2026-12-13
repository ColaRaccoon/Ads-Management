import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { GoogleAuth } from "google-auth-library";
import { PrismaService } from "../common/prisma.service";
import { ProviderCredentialStore } from "./provider-credential-store";
import { MetaCredentialRequest, MetaCredentialResolver } from "./meta-credential-resolver";
import { configuredMetaCredentialResolver, ProtectedFileMetaCredentialResolver } from "./meta-protected-credential-resolver";
import { accountAllowlist, accountKey } from "./source-connections.service";
import { syncError } from "./sync-contract";

export const GOOGLE_PRINCIPAL = "daily-data-automation-ads-read@meta-ads-daily-automation.iam.gserviceaccount.com";
export const GOOGLE_CLOUD_SCOPE = "https://www.googleapis.com/auth/cloud-platform";
const ADS_SCOPE = "https://www.googleapis.com/auth/adwords";

export class StoredMetaCredentialResolver extends MetaCredentialResolver {
  constructor(private readonly store: ProviderCredentialStore,
    private readonly fallback: MetaCredentialResolver = configuredMetaCredentialResolver()) { super(); }
  async resolve(input: MetaCredentialRequest, signal: AbortSignal) {
    if (process.env.DAILY_SYNC_PROVIDER_OAUTH_ENABLED !== "true") return this.fallback.resolve(input, signal);
    const saved = await this.store.read(input.connectionId, "META_TOKEN");
    if (!saved) return this.fallback.resolve(input, signal);
    return new ProtectedFileMetaCredentialResolver("", "").validateMaterial(input,
      { ...input, token: saved.value, inspectorToken: saved.value }, signal);
  }
}

export async function googleOAuthCredentials(refreshToken: string) {
  const filename = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  if (!filename) syncError("PROVIDER_AUTH_REQUIRED");
  const raw = await readFile(filename, "utf8");
  if (raw.length > 32768) syncError("PROVIDER_AUTH_REQUIRED");
  const original = JSON.parse(raw);
  if (original.type !== "impersonated_service_account" ||
      original.service_account_impersonation_url !== `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${GOOGLE_PRINCIPAL}:generateAccessToken`)
    syncError("PROVIDER_AUTH_REQUIRED");
  const clientId = process.env.DAILY_SYNC_GOOGLE_OAUTH_CLIENT_ID;
  const clientSecret = process.env.DAILY_SYNC_GOOGLE_OAUTH_CLIENT_SECRET;
  if (!clientId || !clientSecret || !refreshToken || refreshToken.length > 4096) syncError("PROVIDER_AUTH_REQUIRED");
  return { type: "impersonated_service_account", delegates: [],
    service_account_impersonation_url: original.service_account_impersonation_url,
    source_credentials: { type: "authorized_user", client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken } };
}

export class StoredGoogleTokenProvider {
  private fallback = new GoogleAuth({ scopes: [ADS_SCOPE] });
  private cache = new Map<string, { digest: string; auth: GoogleAuth }>();
  constructor(private readonly prisma: PrismaService, private readonly store: ProviderCredentialStore) {}
  reset(customerId: string) { this.cache.delete(customerId); this.fallback = new GoogleAuth({ scopes: [ADS_SCOPE] }); }
  async getAccessToken(customerId?: string) {
    if (process.env.DAILY_SYNC_PROVIDER_OAUTH_ENABLED !== "true") return this.fallback.getAccessToken();
    if (!customerId) syncError("ACCOUNT_SCOPE_MISMATCH");
    const connections = await this.prisma.sourceConnection.findMany({ where: { provider: "GOOGLE", externalAccountId: customerId }, take: 2 });
    if (connections.length !== 1 || !accountAllowlist().has(accountKey("GOOGLE", customerId, connections[0].shopKey)))
      syncError("ACCOUNT_SCOPE_MISMATCH");
    const saved = await this.store.read(connections[0].id, "GOOGLE_OAUTH");
    if (!saved) return this.fallback.getAccessToken();
    if (saved.expiresAt && saved.expiresAt <= new Date()) syncError("PROVIDER_AUTH_REQUIRED");
    const credentials = await googleOAuthCredentials(saved.value);
    const digest = createHash("sha256").update(JSON.stringify(credentials)).digest("hex");
    let entry = this.cache.get(customerId);
    if (!entry || entry.digest !== digest) {
      entry = { digest, auth: new GoogleAuth({ credentials, scopes: [ADS_SCOPE] }) };
      this.cache.set(customerId, entry);
    }
    return entry.auth.getAccessToken();
  }
}

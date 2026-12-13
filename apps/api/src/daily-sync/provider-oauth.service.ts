import { Injectable } from "@nestjs/common";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { OAuth2Client, GoogleAuth, CodeChallengeMethod } from "google-auth-library";
import { PrismaService } from "../common/prisma.service";
import { AuthenticatedUser } from "../auth/auth.types";
import { credentialKey, activeCredentialKeyVersion } from "./credential-vault";
import { ProviderCredentialStore } from "./provider-credential-store";
import { configuredMetaAuthPolicy, configuredMetaTransport } from "./meta-credential-resolver";
import { ProtectedFileMetaCredentialResolver } from "./meta-protected-credential-resolver";
import { GOOGLE_CLOUD_SCOPE, googleOAuthCredentials } from "./stored-provider-auth";
import { GoogleAdsClient } from "./google-ads.client";
import { accountAllowlist, accountKey } from "./source-connections.service";
import { assertSourceAdministrationEnabled, syncError } from "./sync-contract";

const META_APP = "4474691502806219";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
function sign(value: string, version = activeCredentialKeyVersion()) {
  const key = credentialKey(version);
  try { return createHmac("sha256", key).update(`PROVIDER_OAUTH_V1:${value}`).digest("base64url"); }
  finally { key.fill(0); }
}
export function providerOAuthSettings(provider: string) {
  const origin = process.env.DAILY_SYNC_OAUTH_ORIGIN;
  if (process.env.DAILY_SYNC_PROVIDER_OAUTH_ENABLED !== "true" || origin !== "https://patimagroup-work.com" ||
      !["META", "GOOGLE"].includes(provider)) return null;
  const clientId = provider === "META" ? META_APP : process.env.DAILY_SYNC_GOOGLE_OAUTH_CLIENT_ID;
  const clientSecret = provider === "META" ? process.env.DAILY_SYNC_META_APP_SECRET : process.env.DAILY_SYNC_GOOGLE_OAUTH_CLIENT_SECRET;
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret, redirect: `${origin}/storefront/oauth/${provider.toLowerCase()}` };
}
type State = { nonce: string; provider: string; updatedAt: string; session: string; version: number };
function readState(state: string, actor: AuthenticatedUser): State {
  if (state.length > 2048 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(state)) syncError("PROVIDER_AUTH_REQUIRED");
  const [payload, signature] = state.split(".");
  let parsed: State;
  try { parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")); }
  catch { return syncError("PROVIDER_AUTH_REQUIRED"); }
  if (!parsed || !Number.isInteger(parsed.version) || typeof parsed.nonce !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(parsed.nonce) ||
      !["META", "GOOGLE"].includes(parsed.provider) || typeof parsed.updatedAt !== "string" ||
      !timingSafeEqual(Buffer.from(sign(payload, parsed.version)), Buffer.from(signature)) ||
      parsed.session !== sign(`session:${actor.id}:${actor.sessionId}`, parsed.version)) syncError("PROVIDER_AUTH_REQUIRED");
  return parsed;
}

@Injectable()
export class ProviderOauthService {
  constructor(private readonly prisma: PrismaService, private readonly store: ProviderCredentialStore) {}
  private async connection(id: string) {
    assertSourceAdministrationEnabled();
    const row = await this.prisma.sourceConnection.findUnique({ where: { id } });
    if (!row || row.accessState === "BLOCKED" || !row.credentialRef ||
        !["META", "GOOGLE"].includes(row.provider) ||
        !accountAllowlist().has(accountKey(row.provider, row.externalAccountId, row.shopKey))) syncError("ACCOUNT_SCOPE_MISMATCH");
    return row;
  }

  async begin(id: string, actor: AuthenticatedUser, expectedUpdatedAt: string) {
    const connection = await this.connection(id), config = providerOAuthSettings(connection.provider);
    if (!config || connection.updatedAt.toISOString() !== expectedUpdatedAt) syncError("PROVIDER_AUTH_REQUIRED");
    const version = activeCredentialKeyVersion();
    const payload = Buffer.from(JSON.stringify({ nonce: randomBytes(32).toString("base64url"), provider: connection.provider,
      updatedAt: expectedUpdatedAt, session: sign(`session:${actor.id}:${actor.sessionId}`, version), version })).toString("base64url");
    const state = `${payload}.${sign(payload, version)}`;
    // The legacy table name is retained; connection.provider separates authorization attempts.
    await this.prisma.cafe24OauthAttempt.create({ data: { connectionId: id, actorUserId: actor.id,
      stateHash: digest(state), expiresAt: new Date(Date.now() + 5 * 60000) } });
    if (connection.provider === "GOOGLE") {
      const oauth = new OAuth2Client(config.clientId, config.clientSecret, config.redirect);
      return { authorizeUrl: oauth.generateAuthUrl({ access_type: "offline", prompt: "consent", state,
        scope: [GOOGLE_CLOUD_SCOPE], code_challenge: createHash("sha256").update(sign(`pkce:${state}`, version)).digest("base64url"),
        code_challenge_method: CodeChallengeMethod.S256, include_granted_scopes: false }), expiresInSeconds: 300 };
    }
    const url = new URL("https://www.facebook.com/v26.0/dialog/oauth");
    url.search = new URLSearchParams({ client_id: config.clientId, redirect_uri: config.redirect, response_type: "code",
      state, scope: "ads_read,ads_mcp_management", auth_type: "rerequest" }).toString();
    return { authorizeUrl: url.href, expiresInSeconds: 300 };
  }

  async complete(input: { provider: string; state: string; code: string }, actor: AuthenticatedUser) {
    const state = readState(input.state, actor);
    if (state.provider !== input.provider || !input.code || input.code.length > 4096 || /[\r\n\x00]/.test(input.code)) syncError("PROVIDER_AUTH_REQUIRED");
    const attempt = await this.prisma.cafe24OauthAttempt.findUnique({ where: { stateHash: digest(input.state) } });
    if (!attempt || attempt.actorUserId !== actor.id || attempt.consumedAt || attempt.expiresAt <= new Date()) syncError("PROVIDER_AUTH_REQUIRED");
    const connection = await this.connection(attempt.connectionId);
    if (connection.provider !== state.provider || connection.updatedAt.toISOString() !== state.updatedAt) syncError("PROVIDER_AUTH_REQUIRED");
    const config = providerOAuthSettings(connection.provider);
    if (!config) syncError("PROVIDER_AUTH_REQUIRED");
    const claim = await this.prisma.cafe24OauthAttempt.updateMany({ where: { id: attempt.id, consumedAt: null,
      expiresAt: { gt: new Date() } }, data: { consumedAt: new Date() } });
    if (claim.count !== 1) syncError("PROVIDER_AUTH_REQUIRED");
    const kind = connection.provider === "META" ? "META_TOKEN" : "GOOGLE_OAUTH";
    const previous = await this.store.read(connection.id, kind);
    try {
      if (connection.provider === "META") {
        const short = await this.metaExchange({ code: input.code, redirect_uri: config.redirect });
        const long = await this.metaExchange({ grant_type: "fb_exchange_token", fb_exchange_token: short });
        await this.saveMeta(connection, long, previous?.revision ?? null, actor.id);
      } else {
        const oauth = new OAuth2Client(config.clientId, config.clientSecret, config.redirect);
        const { tokens } = await oauth.getToken({ code: input.code, codeVerifier: sign(`pkce:${input.state}`, state.version) });
        if (!tokens.refresh_token || !tokens.scope?.split(" ").includes(GOOGLE_CLOUD_SCOPE)) syncError("PROVIDER_AUTH_REQUIRED");
        const auth = new GoogleAuth({ credentials: await googleOAuthCredentials(tokens.refresh_token), scopes: ["https://www.googleapis.com/auth/adwords"] });
        const account = await new GoogleAdsClient(auth).verifyAuthentication(connection.externalAccountId);
        if (account.currencyCode !== connection.currencyCode || account.timeZone !== connection.timeZone) syncError("ACCOUNT_SCOPE_MISMATCH");
        await this.store.save(connection, "GOOGLE_OAUTH", tokens.refresh_token, null, previous?.revision ?? null, actor.id);
      }
    } catch { return syncError("PROVIDER_AUTH_REQUIRED"); }
    return { connected: true, connectionId: connection.id, provider: connection.provider };
  }

  async refreshMeta(id: string, actorUserId: string, expectedUpdatedAt: string) {
    const connection = await this.connection(id);
    if (connection.provider !== "META" || connection.updatedAt.toISOString() !== expectedUpdatedAt || !providerOAuthSettings("META"))
      syncError("PROVIDER_AUTH_REQUIRED");
    const saved = await this.store.read(id, "META_TOKEN");
    const input = this.metaInput(connection);
    const old = saved?.value ?? (await new ProtectedFileMetaCredentialResolver(process.env.DAILY_SYNC_META_VAULT_DIRECTORY ?? "",
      process.env.DAILY_SYNC_META_VAULT_KEY ?? "").readMaterial(input, AbortSignal.timeout(20000))).token;
    const renewed = await this.metaExchange({ grant_type: "fb_exchange_token", fb_exchange_token: old });
    const expires = await this.saveMeta(connection, renewed, saved?.revision ?? null, actorUserId);
    return { extended: !connection.credentialExpiresAt || expires > connection.credentialExpiresAt };
  }

  private metaInput(connection: { id: string; externalAccountId: string; credentialRef: string | null }) {
    const transport = configuredMetaTransport();
    return { connectionId: connection.id, accountId: connection.externalAccountId, credentialRef: connection.credentialRef!,
      transport, ...configuredMetaAuthPolicy(transport) };
  }
  private async saveMeta(connection: Awaited<ReturnType<ProviderOauthService["connection"]>>, token: string, revision: number | null, actor: string) {
    const input = this.metaInput(connection);
    const credential = await new ProtectedFileMetaCredentialResolver("", "").validateMaterial(input,
      { ...input, token, inspectorToken: token }, AbortSignal.timeout(20000));
    await this.store.save(connection, "META_TOKEN", token, credential.expiresAt, revision, actor);
    return credential.expiresAt;
  }
  private async metaExchange(fields: Record<string, string>) {
    const config = providerOAuthSettings("META");
    if (!config) syncError("PROVIDER_AUTH_REQUIRED");
    const params = new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, ...fields });
    try {
      const response = await fetch(`https://graph.facebook.com/v26.0/oauth/access_token?${params}`, { signal: AbortSignal.timeout(20000), redirect: "error" });
      if (!response.ok || !response.body) syncError("PROVIDER_AUTH_REQUIRED");
      const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let bytes = 0;
      try { for (;;) { const part = await reader.read(); if (part.done) break; bytes += part.value.length;
        if (bytes > 32768) syncError("PROVIDER_AUTH_REQUIRED"); chunks.push(part.value); } }
      finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
      const result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (typeof result.access_token !== "string" || !/^[\x21-\x7e]{40,4096}$/.test(result.access_token)) syncError("PROVIDER_AUTH_REQUIRED");
      return result.access_token as string;
    } catch { return syncError("PROVIDER_AUTH_REQUIRED"); }
  }
}

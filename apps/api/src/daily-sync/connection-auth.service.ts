import { Injectable } from "@nestjs/common";
import { PrismaService } from "../common/prisma.service";
import { Cafe24OauthService } from "./cafe24-oauth.service";
import { GoogleAdsClient } from "./google-ads.client";
import { MetaCredentialResolver, configuredMetaTransport, resolveMetaCredential } from "./meta-credential-resolver";
import { accountAllowlist, accountKey } from "./source-connections.service";
import { assertSourceAdministrationEnabled, syncError } from "./sync-contract";
import { writeSecurityAudit } from "../security-audit/security-audit.types";
import { ProviderOauthService, providerOAuthSettings } from "./provider-oauth.service";

export function authenticationStatus(connection: {
  provider: string; accessState: string; credentialExpiresAt: Date | null;
}, now = Date.now()) {
  const expires = connection.credentialExpiresAt?.getTime() ?? null;
  const cutoff = expires === null ? null : expires - (connection.provider === "META" ? 7 * 86400000 : 0);
  const state = connection.accessState === "BLOCKED" ? "BLOCKED" :
    connection.accessState === "REAUTH_REQUIRED" || (cutoff !== null && cutoff <= now) ? "REAUTH_REQUIRED" :
    expires !== null && expires <= now + 14 * 86400000 ? "EXPIRING" :
    connection.accessState === "READY" ? "READY" : "UNVERIFIED";
  return { state, expiresAt: connection.credentialExpiresAt?.toISOString() ?? null,
    collectionCutoffAt: cutoff === null ? null : new Date(cutoff).toISOString(),
    expiryKind: connection.provider === "CAFE24" ? "REFRESH_TOKEN" : connection.provider === "META" ? "ACCESS_TOKEN" : "UNKNOWN",
    canRefresh: state !== "BLOCKED" && (connection.provider === "GOOGLE" ||
      connection.provider === "CAFE24" && expires !== null && expires > now),
    canReconnect: state !== "BLOCKED" && connection.provider === "CAFE24",
    reconnectHelp: connection.provider === "META" ? "현재 연결은 개인 사용자 인증입니다. 새 Meta 인증을 서버에 등록해야 합니다. 사이트 내 로그인 연결 설정은 아직 준비되지 않았습니다." :
      connection.provider === "GOOGLE" ? "인증 갱신에 실패하면 서버의 Google 사용자 인증을 다시 등록해야 합니다. 사이트 내 로그인 연결 설정은 아직 준비되지 않았습니다." :
      "갱신할 수 없으면 Cafe24에 다시 로그인하고 주문 조회 권한을 허용하세요.",
    checkedAt: null as string | null };
}

@Injectable()
export class ConnectionAuthService {
  constructor(private readonly prisma: PrismaService, private readonly cafe24: Cafe24OauthService,
    private readonly meta: MetaCredentialResolver, private readonly oauth: ProviderOauthService,
    private readonly google: GoogleAdsClient) {}

  private async connection(id: string) {
    assertSourceAdministrationEnabled();
    const row = await this.prisma.sourceConnection.findUnique({ where: { id } });
    if (!row || !accountAllowlist().has(accountKey(row.provider, row.externalAccountId, row.shopKey)))
      syncError("ACCOUNT_SCOPE_MISMATCH");
    return row;
  }

  async status(id: string) {
    const connection = await this.connection(id), result = authenticationStatus(connection);
    if (result.state !== "BLOCKED" && providerOAuthSettings(connection.provider)) {
      result.canReconnect = true;
      if (connection.provider === "META") result.canRefresh = !!connection.credentialExpiresAt && connection.credentialExpiresAt > new Date();
      result.reconnectHelp = "다시 연결을 눌러 기존 연결 계정으로 로그인하세요. 인증 후 누락 날짜를 선택해 수집할 수 있습니다.";
    }
    return result;
  }

  async refresh(id: string, actorUserId: string, expectedUpdatedAt: string) {
    const connection = await this.connection(id);
    if (connection.accessState === "BLOCKED" || connection.updatedAt.toISOString() !== expectedUpdatedAt)
      syncError("PROVIDER_AUTH_REQUIRED");
    const lease = await this.prisma.syncLease.findFirst({ where: { connectionId: id,
      expiresAt: { gt: new Date() } }, select: { connectionId: true } });
    if (lease) syncError("LEASE_LOST");
    let expiresAt = connection.credentialExpiresAt;
    let metaExtended: boolean | null = null;
    if (connection.provider === "CAFE24") {
      await this.cafe24.refreshConnection(id, actorUserId, expectedUpdatedAt);
    } else if (connection.provider === "GOOGLE") {
      if (!connection.credentialRef || connection.credentialRef !== process.env.DAILY_SYNC_GOOGLE_CREDENTIAL_REF)
        syncError("PROVIDER_AUTH_REQUIRED");
      // A fresh client renews the access token instead of reusing its process cache.
      const account = await this.google.verifyAuthentication(connection.externalAccountId, true);
      if (account.currencyCode !== connection.currencyCode || account.timeZone !== connection.timeZone)
        syncError("ACCOUNT_SCOPE_MISMATCH");
    } else if (providerOAuthSettings("META")) {
      metaExtended = (await this.oauth.refreshMeta(id, actorUserId, expectedUpdatedAt)).extended;
    } else {
      if (!connection.credentialRef) syncError("PROVIDER_AUTH_REQUIRED");
      const credential = await resolveMetaCredential(this.meta, { connectionId: id,
        accountId: connection.externalAccountId, credentialRef: connection.credentialRef,
        transport: configuredMetaTransport() });
      expiresAt = credential.expiresAt;
    }
    if (connection.provider !== "CAFE24" && metaExtended === null) {
      await this.prisma.$transaction(async tx => {
        const mayRestore = connection.accessState === "REAUTH_REQUIRED" &&
          await tx.sourcePolicy.count({ where: { connectionId: id } }) > 0;
        const changed = await tx.sourceConnection.updateMany({ where: { id,
          updatedAt: connection.updatedAt, accessState: { not: "BLOCKED" } }, data: {
          credentialExpiresAt: expiresAt,
          // Initial activation and collection policies remain separate from authentication.
          ...(mayRestore ? { accessState: "READY" as const } : {})
        } });
        if (changed.count !== 1) syncError("LEASE_LOST");
        if (await tx.syncLease.findFirst({ where: { connectionId: id, expiresAt: { gt: new Date() } } }))
          syncError("LEASE_LOST");
        await writeSecurityAudit(tx, { actorType: "USER", actorUserId,
          action: "SOURCE_AUTHENTICATION_VERIFIED", targetType: "SOURCE_CONNECTION", targetId: id,
          result: "SUCCESS", afterJson: { provider: connection.provider } });
      });
    }
    return { ...await this.status(id), checkedAt: new Date().toISOString(),
      message: metaExtended === true ? "Meta 인증 유효기간을 갱신했습니다." : metaExtended === false ? "Meta가 현재 유효기간을 유지했습니다. 기간 연장이 필요하면 다시 연결을 눌러 로그인하세요." :
      connection.provider === "META" ? "Meta 인증을 확인했습니다. 토큰의 유효기간을 연장한 것은 아닙니다." :
        "인증을 갱신하고 확인했습니다. 수집이 중지된 연결은 수집 재개 후 누락 날짜를 선택하세요." };
  }
}

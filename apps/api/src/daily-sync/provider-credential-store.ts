import { Injectable } from "@nestjs/common";
import { PrismaService } from "../common/prisma.service";
import { SourceConnection } from "@prisma/client";
import { activeCredentialKeyVersion, openCredential, sealCredential } from "./credential-vault";
import { syncError } from "./sync-contract";
import { writeSecurityAudit } from "../security-audit/security-audit.types";

export type ProviderCredentialKind = "META_TOKEN" | "GOOGLE_OAUTH";

@Injectable()
export class ProviderCredentialStore {
  constructor(private readonly prisma: PrismaService) {}

  async read(connectionId: string, kind: ProviderCredentialKind) {
    const row = await this.prisma.sourceCredential.findUnique({ where: { connectionId_kind: { connectionId, kind } } });
    return row ? { value: openCredential(row, connectionId, kind), revision: row.revision, expiresAt: row.expiresAt } : null;
  }

  async save(connection: SourceConnection, kind: ProviderCredentialKind, value: string,
    expiresAt: Date | null, expectedRevision: number | null, actorUserId: string) {
    if (kind === "META_TOKEN" ? connection.provider !== "META" : connection.provider !== "GOOGLE")
      syncError("ACCOUNT_SCOPE_MISMATCH");
    if (!connection.credentialRef || (expiresAt && expiresAt <= new Date())) syncError("PROVIDER_AUTH_REQUIRED");
    const sealed = sealCredential(value, connection.id, kind, activeCredentialKeyVersion());
    await this.prisma.$transaction(async tx => {
      // CAS locks the connection and prevents a stale callback from replacing newer auth.
      const changed = await tx.sourceConnection.updateMany({ where: { id: connection.id,
        updatedAt: connection.updatedAt, credentialRef: connection.credentialRef,
        accessState: { not: "BLOCKED" } }, data: { credentialExpiresAt: expiresAt } });
      if (changed.count !== 1) syncError("LEASE_LOST");
      if (await tx.syncLease.findFirst({ where: { connectionId: connection.id, expiresAt: { gt: new Date() } } }))
        syncError("LEASE_LOST");
      if (expectedRevision === null) await tx.sourceCredential.create({ data: {
        connectionId: connection.id, kind, ...sealed, expiresAt } });
      else {
        const replaced = await tx.sourceCredential.updateMany({ where: { connectionId: connection.id,
          kind, revision: expectedRevision }, data: { ...sealed, expiresAt, revision: { increment: 1 } } });
        if (replaced.count !== 1) syncError("LEASE_LOST");
      }
      // Never bypass initial accounting activation or silently resume a stopped schedule.
      if (connection.accessState === "REAUTH_REQUIRED" &&
          await tx.sourcePolicy.count({ where: { connectionId: connection.id } }) > 0)
        await tx.sourceConnection.update({ where: { id: connection.id }, data: { accessState: "READY" } });
      await writeSecurityAudit(tx, { actorType: "USER", actorUserId, action: "PROVIDER_CREDENTIAL_RECONNECTED",
        targetType: "SOURCE_CONNECTION", targetId: connection.id, result: "SUCCESS",
        afterJson: { provider: connection.provider, expiresAt: expiresAt?.toISOString() ?? null } });
    }, { timeout: 5000 });
  }
}

import { BadRequestException } from "@nestjs/common";
import { performance } from "node:perf_hooks";
import {
  resolveUploadStructureLimits,
  type XlsxUploadInspection,
} from "../../file-security/upload-preflight";

const MiB = 1024 * 1024;

const messages = {
  timeout: "광고 파일 처리 시간 120초를 초과했습니다. 파일을 나누어 업로드해 주세요.",
  workbook: "압축 해제 후 파일당 8MiB, 전체 96MiB, 전체 10만 행 이내로 업로드해 주세요.",
  campaigns: "대기 캠페인 2만 건 또는 예상 처리 용량 16MiB를 초과했습니다. 파일을 나누어 업로드해 주세요.",
} as const;

// Only these fixed messages may be returned to an administrator.
export class AdUploadLimitException extends BadRequestException {
  constructor(reason: keyof typeof messages) {
    super({ code: "SMARTSTORE_UPLOAD_LIMIT", message: messages[reason] });
  }
}

// Provisional limits for isolated validation of the shared 1 GiB container.
// Disk uploads keep the PC per-file / file-count contract, but inflated XML and the rows kept
// until the atomic commit need separate bounds, even across many tiny files.
export class AdUploadBudget {
  readonly maxFileBytes = 10 * MiB;
  private readonly deadline: number;
  private expandedBytes = 96 * MiB;
  private rows = 100_000;
  private campaigns = 20_000;
  private preparedBytes = 16 * MiB;

  constructor(private readonly now = () => performance.now()) {
    this.deadline = now() + 120_000;
  }

  checkDeadline() {
    if (this.now() > this.deadline) {
      throw new AdUploadLimitException("timeout");
    }
  }

  fileLimits() {
    this.checkDeadline();
    const limits = resolveUploadStructureLimits();
    return {
      ...limits,
      maxXlsxExpandedBytes: Math.min(limits.maxXlsxExpandedBytes, 8 * MiB, this.expandedBytes),
      maxXlsxEntryBytes: Math.min(limits.maxXlsxEntryBytes, 8 * MiB, this.expandedBytes),
      maxXlsxRows: Math.min(limits.maxXlsxRows, this.rows),
    };
  }

  chargeWorkbook(info: Pick<XlsxUploadInspection, "expandedBytes" | "rowCount">) {
    this.checkDeadline();
    this.expandedBytes -= info.expandedBytes;
    this.rows -= info.rowCount;
    if (this.rows < 0 || this.expandedBytes < 0) {
      throw new AdUploadLimitException("workbook");
    }
  }

  // Count repeated shared strings at every use. Compressed file size and
  // sharedStrings.xml size alone do not bound the prepared campaign data.
  reserveCampaigns(items: ReadonlyArray<{
    campaignId: string; campaignName: string; adType: string | null; status: string | null;
  }>) {
    this.checkDeadline();
    const bytes = items.reduce((sum, item) => sum + 512 + 2 * (item.campaignId.length +
      item.campaignName.length + (item.adType?.length ?? 0) + (item.status?.length ?? 0)), 0);
    if (this.campaigns < items.length || this.preparedBytes < bytes) {
      throw new AdUploadLimitException("campaigns");
    }
    this.campaigns -= items.length;
    this.preparedBytes -= bytes;
  }
}

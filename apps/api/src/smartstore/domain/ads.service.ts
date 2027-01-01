import {
  BadRequestException,
  Injectable,
  NotFoundException,
  HttpException,
} from "@nestjs/common";
import {
  AdCampaignDailyCost,
  AdExcelUpload,
  DatabaseShape,
  normalizeText,
  parseAdUploadFileName,
} from "./shared";
import { readFile, stat } from "node:fs/promises";
import ExcelJS from "exceljs";
import { AdUploadBudget, AdUploadLimitException } from "./ad-upload-budget";
import { inspectXlsxBuffer } from "../../file-security/upload-preflight";
import type { MappingStatusFilter } from "./shared";
import { AuditLogService } from "./audit-log.service";
import {
  createAdCampaignSignatureIndex,
  recalculateAdCampaignSignaturesForStore,
  upsertAdCampaignSignature,
} from "./ad-mapping-engine";
import { DatabaseService } from "./database.service";
import {
  createId,
  ensureDateString,
  formatApiSuccess,
  getActiveConfirmedUploadIds,
  getAdMappingStatus,
  getWeekdayNameKo,
  hashBuffer,
  nowIso,
  paginate,
  repairMojibakeText,
} from "./helpers";
import { ProfitSummaryService } from "./profit-summary.service";
import { StoreService } from "./store.service";

export const AD_UPLOAD_REQUIRED_HEADERS = [
  "캠페인 ID",
  "캠페인 이름",
  "총비용",
  "노출수",
  "클릭수",
  "총 전환수",
  "총 전환매출액",
];

const WEEKDAYS = new Set([
  "월요일",
  "화요일",
  "수요일",
  "목요일",
  "금요일",
  "토요일",
  "일요일",
]);

interface AdUploadCampaign {
  campaignId: string;
  campaignName: string;
  weekday: string | null;
  adType: string | null;
  status: string | null;
  totalCost: number;
  impressions: number;
  clicks: number;
  totalConversions: number;
  totalConversionSales: number;
}
interface PreparedAdUpload {
  originalFileName: string;
  fileHash: string;
  detectedWeekday: string | null;
  campaigns: AdUploadCampaign[];
}
interface PreparedAdUploadTarget {
  index: number;
  storeId: string;
  reportDate: string;
  prepared: PreparedAdUpload;
}
interface AdUploadFileResult {
  index: number;
  fileName: string;
  success: boolean;
  uploadId?: string;
  message?: string;
  limitExceeded?: true;
}

@Injectable()
export class AdsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly storeService: StoreService,
    private readonly auditLogService: AuditLogService,
    private readonly profitSummaryService: ProfitSummaryService,
  ) {}

  async previewUpload(
    storeId: string,
    reportDate: string,
    file: Express.Multer.File,
  ) {
    this.storeService.ensureWritable(storeId);
    ensureDateString(reportDate, "reportDate");
    const prepared = await this.parseUpload(reportDate, file);
    const results = await this.commitPreparedUploads(
      storeId,
      reportDate,
      [{ index: 0, prepared }],
      false,
    );
    const result = results[0];
    return formatApiSuccess({
      uploadId: result.uploadId!,
      reportDate,
      detectedWeekday: prepared.detectedWeekday,
      weekdayValidationStatus: "PASSED" as const,
      status: "CONFIRMED",
      confirmedRowCount: prepared.campaigns.length,
    });
  }

  async previewUploads(
    storeId: string,
    reportDate: string,
    files: Express.Multer.File[],
  ) {
    this.storeService.ensureWritable(storeId);
    ensureDateString(reportDate, "reportDate");
    if (!files?.length || files.length > 10) {
      throw new BadRequestException({
        success: false,
        message: "광고 파일은 한 번에 1~10개까지 업로드할 수 있습니다.",
      });
    }
    const results: AdUploadFileResult[] = [];
    const prepared: Array<{ index: number; prepared: PreparedAdUpload }> = [];
    const budget = new AdUploadBudget();
    for (const [index, file] of files.entries()) {
      try {
        prepared.push({ index, prepared: await this.parseUpload(reportDate, file, budget) });
      } catch (error) {
        results.push({
          index,
          fileName: repairMojibakeText(file?.originalname),
          success: false,
          limitExceeded: error instanceof AdUploadLimitException ? true : undefined,
          message:
            error instanceof BadRequestException
              ? error.message
              : "광고 파일을 읽을 수 없습니다.",
        });
      }
    }
    if (prepared.length)
      results.push(
        ...(await this.commitPreparedUploads(
          storeId,
          reportDate,
          prepared,
          true,
        )),
      );
    results.sort((left, right) => left.index - right.index);
    return formatApiSuccess({
      results,
      confirmedFileCount: results.filter((result) => result.success).length,
    });
  }

  async uploadBatch(files: Express.Multer.File[]) {
    if (!files?.length || files.length > 100) {
      throw new BadRequestException("1~100개의 엑셀 파일을 선택하세요.");
    }
    const snapshot = this.databaseService.getSnapshot();
    const prepared: PreparedAdUploadTarget[] = [];
    const budget = new AdUploadBudget();
    for (const [index, file] of files.entries()) {
      const fileName = repairMojibakeText(file?.originalname);
      const target = parseAdUploadFileName(fileName);
      if (!target) {
        throw new BadRequestException({
          success: false,
          message:
            "파일명은 YYMMDD_인피니티[메인/서브].xlsx 또는 YYMMDD_파티마[메인/서브].xlsx 형식이어야 합니다. 날짜도 확인하세요.",
          fileName,
          errors: [{ field: "file", reason: "AD_UPLOAD_INVALID_FILENAME" }],
        });
      }
      const stores = snapshot.stores.filter(
        (store) => store.name.normalize("NFC").trim() === target.storeName,
      );
      if (stores.length !== 1) {
        throw new BadRequestException({
          success: false,
          message: `${target.storeName}를 하나로 식별할 수 없습니다. 스토어 설정을 확인하세요.`,
          fileName,
          errors: [
            {
              field: "storeId",
              reason: "AD_UPLOAD_STORE_AMBIGUOUS_OR_MISSING",
            },
          ],
        });
      }
      this.storeService.ensureWritable(stores[0].id);
      prepared.push({
        index,
        storeId: stores[0].id,
        reportDate: target.reportDate,
        prepared: await this.parseUpload(target.reportDate, file, budget),
      });
    }
    // Decompress and validate before taking the shared order/profit lock.
    return this.databaseService.withAdTransaction(() => this.commitBatch(prepared));
  }

  private async commitBatch(prepared: PreparedAdUploadTarget[]) {
    const snapshot = this.databaseService.getSnapshot();
    const results = await this.databaseService.commitAdUploadBatchCommitted({
      scopes: prepared.map(({ storeId, reportDate, prepared: upload }) => ({
        storeId,
        reportDate,
        campaignIds: upload.campaigns.map((campaign) => campaign.campaignId),
      })),
      build: (draft) => this.buildPreparedUploads(draft, prepared, false),
    });
    const datesByStore = new Map<string, Set<string>>();
    for (const target of prepared) {
      const dates = datesByStore.get(target.storeId) ?? new Set<string>();
      dates.add(target.reportDate);
      datesByStore.set(target.storeId, dates);
    }
    for (const [storeId, dates] of datesByStore) {
      await this.profitSummaryService.recalculateStoreDateList({ storeId, dates: [...dates], reason: "AD_UPLOAD" });
    }
    const items = results.map((result) => {
      const { storeId, reportDate, prepared: upload } = prepared[result.index];
      return {
        uploadId: result.uploadId!,
        originalFileName: upload.originalFileName,
        storeId,
        storeName: snapshot.stores.find((store) => store.id === storeId)!.name,
        reportDate,
        detectedWeekday: upload.detectedWeekday,
        weekdayValidationStatus: "PASSED" as const,
        status: "CONFIRMED" as const,
        confirmedRowCount: upload.campaigns.length,
        summaryStatus: "SUCCEEDED" as const,
      };
    });
    return formatApiSuccess({
      items,
      fileCount: items.length,
      confirmedRowCount: items.reduce(
        (sum, item) => sum + item.confirmedRowCount,
        0,
      ),
    });
  }

  private async parseUpload(
    reportDate: string,
    file: Express.Multer.File,
    budget = new AdUploadBudget(),
  ): Promise<PreparedAdUpload> {
    const originalFileName = repairMojibakeText(file?.originalname);
    if (!file || !/\.xlsx$/i.test(originalFileName)) {
      throw new BadRequestException({
        success: false,
        message: "엑셀(.xlsx) 파일만 업로드할 수 있습니다.",
        errors: [{ field: "file", reason: "EXCEL_REQUIRED_COLUMNS_MISSING" }],
        fileName: originalFileName,
      });
    }
    const maximum = budget.maxFileBytes;
    const limits = budget.fileLimits();
    const oversized = () => new BadRequestException("파일당 최대 10MB까지 업로드할 수 있습니다.");
    if (file.size > maximum || (file.path && (await stat(file.path)).size > maximum)) throw oversized();
    // path is assigned by Multer, never taken from a request field or client-supplied filename.
    const buffer = file.buffer ?? (file.path ? await readFile(file.path) : undefined);
    if (!buffer?.length) throw new BadRequestException("빈 엑셀 파일은 업로드할 수 없습니다.");
    if (buffer.length > maximum) throw oversized();

    const rows: string[][] = [];
    try {
      const inspection = await inspectXlsxBuffer(buffer, limits, "smartstore-ads");
      budget.chargeWorkbook(inspection);
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(new Uint8Array(buffer).buffer);
      // The shared preflight reports the largest worksheet, not their sum.
      const totalRows = workbook.worksheets.reduce((total, ws) => total + ws.rowCount, 0);
      budget.chargeWorkbook({ expandedBytes: 0, rowCount: Math.max(0, totalRows - inspection.rowCount) });
      const sheet = workbook.worksheets[0];
      if (!sheet) throw new Error("MISSING_SHEET");
      sheet.eachRow((row, index) => {
        if (index > limits.maxXlsxRows) throw new Error("ROW_LIMIT_EXCEEDED");
        const values: string[] = [];
        row.eachCell((cell, column) => {
          if (column > limits.maxXlsxColumns) throw new Error("COLUMN_LIMIT_EXCEEDED");
          // Formula text, uncached formulas and error cells are not sales amounts.
          if (cell.type === ExcelJS.ValueType.Error ||
            (cell.type === ExcelJS.ValueType.Formula && (cell.result == null || typeof cell.result === "object"))) {
            throw new Error("INVALID_CELL_VALUE");
          }
          values[column - 1] = cell.text;
        });
        rows[index - 1] = values;
      });
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      const details = error instanceof HttpException ? error.getResponse() : undefined;
      const code = details && typeof details === "object" && "code" in details ? details.code : undefined;
      if (/^UPLOAD_XLSX_(ROW_LIMIT|EXPANDED_SIZE|ENTRY_SIZE)_EXCEEDED$/.test(String(code))) {
        throw new AdUploadLimitException("workbook");
      }
      const reason = code === "UPLOAD_XLSX_MACRO_NOT_ALLOWED" || code === "UPLOAD_XLSX_EXTERNAL_LINK_NOT_ALLOWED"
        ? code : "AD_UPLOAD_INVALID_WORKBOOK";
      throw new BadRequestException({
        message: "엑셀 구조, 크기 또는 파일 형식을 확인하세요.",
        fileName: originalFileName,
        errors: [{ field: "file", reason }],
      });
    }
    const header = Array.from(rows[0] ?? [], (value) => this.normalizeHeaderCell(value));
    for (const requiredHeader of AD_UPLOAD_REQUIRED_HEADERS) {
      const requiredColumn = this.normalizeHeaderCell(requiredHeader);
      if (header.indexOf(requiredColumn) !== header.lastIndexOf(requiredColumn)) {
        throw new BadRequestException("필수 엑셀 컬럼이 중복되었습니다.");
      }
      if (!header.includes(requiredColumn)) {
        throw new BadRequestException({
          success: false,
          message: "필수 엑셀 컬럼이 누락되었습니다.",
          errors: [
            { field: requiredHeader, reason: "EXCEL_REQUIRED_COLUMNS_MISSING" },
          ],
          fileName: originalFileName,
        });
      }
    }
    const campaigns = this.parseCampaignRows(rows, header);
    this.assertNoDuplicateCampaignIds(
      campaigns.map((campaign) => campaign.campaignId),
      "AD_UPLOAD_DUPLICATE_IN_FILE",
      originalFileName,
    );
    const detectedWeekdays = Array.from(
      new Set(campaigns.map((item) => item.weekday).filter(Boolean)),
    ) as string[];
    const weekdayValidationStatus =
      detectedWeekdays.length === 0
        ? "MISSING"
        : detectedWeekdays.length > 1
          ? "MULTIPLE"
          : detectedWeekdays[0] !== getWeekdayNameKo(reportDate)
            ? "MISMATCH"
            : "PASSED";
    if (weekdayValidationStatus !== "PASSED") {
      throw new BadRequestException({
        success: false,
        message: this.describeWeekdayFailure(
          weekdayValidationStatus,
          detectedWeekdays,
          reportDate,
        ),
        errors: [
          { field: "file", reason: "AD_UPLOAD_WEEKDAY_VALIDATION_FAILED" },
        ],
        fileName: originalFileName,
        weekdayValidationStatus,
        detectedWeekday: detectedWeekdays[0] ?? null,
      });
    }
    budget.reserveCampaigns(campaigns);
    return {
      originalFileName,
      fileHash: hashBuffer(buffer),
      detectedWeekday: detectedWeekdays[0],
      campaigns,
    };
  }

  private async commitPreparedUploads(
    storeId: string,
    reportDate: string,
    files: Array<{ index: number; prepared: PreparedAdUpload }>,
    allowPartial: boolean,
  ): Promise<AdUploadFileResult[]> {
    return this.databaseService.withAdTransaction(async () => {
      const results = await this.databaseService.commitAdUploadsCommitted({
        storeId,
        reportDate,
        campaignIds: files.flatMap(({ prepared }) =>
          prepared.campaigns.map((campaign) => campaign.campaignId),
        ),
        build: (draft) =>
          this.buildPreparedUploads(
            draft,
            files.map((file) => ({ ...file, storeId, reportDate })),
            allowPartial,
          ),
      });
      if (results.some((result) => result.success))
        await this.recalculateProfitSummaryForAdDate(storeId, reportDate);
      return results;
    });
  }

  private buildPreparedUploads(
    draft: DatabaseShape,
    files: PreparedAdUploadTarget[],
    allowPartial: boolean,
  ) {
    const signatureIndex = createAdCampaignSignatureIndex(draft);
    const touchedSignatureIds = new Set<string>();
    const uploads: AdExcelUpload[] = [];
    const confirmedRows: AdCampaignDailyCost[] = [];
    const auditLogs: DatabaseShape["auditLogs"] = [];
    const fileResults: AdUploadFileResult[] = [];
    const timestamp = nowIso();
    const activeCampaignsByScope = new Map<string, Set<string>>();
    for (const { index, storeId, reportDate, prepared } of files) {
      const scopeKey = JSON.stringify([storeId, reportDate]);
      let activeCampaignIds = activeCampaignsByScope.get(scopeKey);
      if (!activeCampaignIds) {
        activeCampaignIds = new Set(
          this.getActiveConfirmedRows(draft, storeId, reportDate).map((row) =>
            row.campaignId.trim(),
          ),
        );
        activeCampaignsByScope.set(scopeKey, activeCampaignIds);
      }
      try {
        this.assertNoCampaignIdOverlap(
          prepared.campaigns.map((campaign) => campaign.campaignId),
          activeCampaignIds,
          "AD_UPLOAD_DUPLICATE_WITH_ACTIVE_UPLOAD",
          prepared.originalFileName,
        );
      } catch (error) {
        if (!allowPartial) throw error;
        fileResults.push({
          index,
          fileName: prepared.originalFileName,
          success: false,
          message:
            error instanceof Error ? error.message : "중복 캠페인이 있습니다.",
        });
        continue;
      }
      const upload: AdExcelUpload = {
        id: createId(),
        storeId,
        sourceType: "NAVER_DA_XLSX",
        originalFileName: prepared.originalFileName,
        fileHash: prepared.fileHash,
        reportDate,
        detectedWeekday: prepared.detectedWeekday,
        weekdayValidationStatus: "PASSED",
        replacedUploadId: null,
        // These files are confirmed immediately; preview-staleness hashes are only needed by legacy previews.
        previewRuleSnapshotHash: null,
        previewOverrideSnapshotHash: null,
        previewCreatedAt: null,
        previewExpiresAt: null,
        state: "CONFIRMED",
        isActive: true,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      uploads.push(upload);
      for (const campaign of prepared.campaigns) {
        activeCampaignIds.add(campaign.campaignId);
        const normalizedCampaignName = normalizeText(campaign.campaignName);
        const signature = upsertAdCampaignSignature(
          draft,
          {
            storeId,
            campaignId: campaign.campaignId,
            campaignName: campaign.campaignName,
            normalizedCampaignName,
            reportDate,
          },
          signatureIndex,
        );
        touchedSignatureIds.add(signature.id);
        confirmedRows.push({
          ...campaign,
          id: createId(),
          uploadId: upload.id,
          sourceUploadId: upload.id,
          adCampaignSignatureId: signature.id,
          storeId,
          reportDate,
          normalizedCampaignName,
          matchedRuleCount: signature.matchedRuleCount,
          canonicalSalesUnitId: signature.canonicalSalesUnitId,
          mappingReason: signature.mappingReason,
          reasonNote: signature.reasonNote,
          reasonNoteInherited: signature.reasonNoteInherited,
          createdAt: timestamp,
          updatedAt: timestamp,
        });
      }
      auditLogs.push(
        this.auditLogService.createAuditLog({
          storeId,
          domain: "AD_UPLOAD",
          action: "CREATE",
          targetId: upload.id,
          actorIdentifier: this.databaseService.actorId,
          beforeJson: null,
          afterJson: {
            reportDate,
            confirmedRowCount: prepared.campaigns.length,
          },
        }),
      );
      fileResults.push({
        index,
        fileName: prepared.originalFileName,
        success: true,
        uploadId: upload.id,
      });
    }
    const rowsByStore = new Map<string, AdCampaignDailyCost[]>();
    for (const row of confirmedRows) {
      const rows = rowsByStore.get(row.storeId) ?? [];
      rows.push(row);
      rowsByStore.set(row.storeId, rows);
    }
    for (const [storeId, rows] of rowsByStore) {
      recalculateAdCampaignSignaturesForStore(draft, storeId, {
        signatureIds: new Set(rows.map((row) => row.adCampaignSignatureId!)),
        applyToRows: true,
        rows,
      });
    }
    return {
      uploads,
      rows: confirmedRows,
      auditLogs,
      signatures: draft.adCampaignSignatures.filter((signature) =>
        touchedSignatureIds.has(signature.id),
      ),
      result: fileResults,
    };
  }

  listUploads(storeId: string, page?: number, pageSize?: number) {
    const formatRow = (item: import("./shared").AdExcelUpload) => ({
        uploadId: item.id,
        reportDate: item.reportDate,
        detectedWeekday: item.detectedWeekday,
        weekdayValidationStatus: item.weekdayValidationStatus,
        uploadStatus: item.state,
        isActive: item.isActive,
        originalFileName: repairMojibakeText(item.originalFileName),
        createdAt: item.createdAt,
        previewExpiresAt: item.previewExpiresAt,
        ruleSnapshotHash: item.previewRuleSnapshotHash,
        overrideSnapshotHash: item.previewOverrideSnapshotHash,
      });
    if (this.databaseService.usesScopedPostgres?.()) {
      return this.databaseService.queryAdPage("adExcelUploads", { storeId, page, pageSize }).then(result =>
        formatApiSuccess({ ...result, items: result.items.map(formatRow) }));
    }
    const snapshot = this.databaseService.getSnapshot();
    const items = snapshot.adExcelUploads
      .filter((item) => item.storeId === storeId && item.state !== "DELETED")
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || left.id.localeCompare(right.id))
      .map(formatRow);
    return formatApiSuccess(paginate(items, page, pageSize));
  }

  listAdCosts(query: {
    storeId: string;
    dateFrom?: string;
    dateTo?: string;
    mappingStatus?: "ALL" | "MAPPED" | "UNMAPPED" | "CONFLICT";
    page?: number;
    pageSize?: number;
  }) {
    const formatRow = (item: import("./shared").AdCampaignDailyCost) => ({
        ...item,
        campaignName: repairMojibakeText(item.campaignName),
        weekday: repairMojibakeText(item.weekday),
        adType: repairMojibakeText(item.adType),
        status: repairMojibakeText(item.status),
        reasonNote: repairMojibakeText(item.reasonNote),
      });
    if (this.databaseService.usesScopedPostgres?.()) {
      return this.databaseService.queryAdPage("adCampaignDailyCosts", query).then(result =>
        formatApiSuccess({ ...result, items: result.items.map(formatRow) }));
    }
    const snapshot = this.databaseService.getSnapshot();
    const activeUploadIds = getActiveConfirmedUploadIds(
      snapshot,
      query.storeId,
    );

    const items = snapshot.adCampaignDailyCosts
      .filter(
        (item) =>
          item.storeId === query.storeId &&
          activeUploadIds.has(item.sourceUploadId),
      )
      .filter((item) =>
        query.dateFrom && query.dateTo
          ? item.reportDate >= query.dateFrom && item.reportDate <= query.dateTo
          : true,
      )
      .filter((item) =>
        query.mappingStatus && query.mappingStatus !== "ALL"
          ? getAdMappingStatus(item) === query.mappingStatus
          : true,
      )
      .sort((left, right) => right.reportDate.localeCompare(left.reportDate))
      .map(formatRow);
    return formatApiSuccess(paginate(items, query.page, query.pageSize));
  }

  async listAdCampaignSignatures(query: {
    storeId: string;
    dateFrom?: string;
    dateTo?: string;
    mappingStatus?: MappingStatusFilter;
    excludeZeroCost?: boolean;
    q?: string;
    page?: number;
    pageSize?: number;
  }) {
    const result = await this.databaseService.queryAdCampaignSignatures(query);

    return formatApiSuccess({
      ...result,
      items: result.items.map(
        ({ signature, latestRow, totalCost, rowCount }) => ({
          id: signature.id,
          adCampaignSignatureId: signature.id,
          uploadId: latestRow?.sourceUploadId ?? signature.id,
          sourceUploadId: latestRow?.sourceUploadId ?? signature.id,
          storeId: signature.storeId,
          reportDate: signature.lastSeenDate ?? latestRow?.reportDate ?? "",
          campaignId: signature.campaignId ?? latestRow?.campaignId ?? "",
          campaignName: repairMojibakeText(signature.campaignNameSnapshot),
          normalizedCampaignName: signature.normalizedCampaignName,
          totalCost,
          matchedRuleCount: signature.matchedRuleCount,
          canonicalSalesUnitId: signature.canonicalSalesUnitId,
          mappingReason: signature.mappingReason,
          reasonNote: repairMojibakeText(signature.reasonNote),
          reasonNoteInherited: signature.reasonNoteInherited,
          usageCount: signature.usageCount ?? rowCount,
          firstSeenDate: signature.firstSeenDate,
          lastSeenDate: signature.lastSeenDate,
          confirmedAt: signature.confirmedAt,
        }),
      ),
    });
  }

  async setIntentionalUnmapped(
    adCostId: string,
    payload: { reasonNote: string },
  ) {
    await this.setIntentionalUnmappedInternal([adCostId], payload);

    return formatApiSuccess({
      adCostId,
      mappingReason: "INTENTIONALLY_UNMAPPED",
      reasonNote: payload.reasonNote,
    });
  }

  async setIntentionalUnmappedMany(
    adCostIds: string[],
    payload: { reasonNote: string },
  ) {
    const result = await this.setIntentionalUnmappedInternal(
      adCostIds,
      payload,
    );
    return formatApiSuccess({
      adCostIds: result.adCostIds,
      updatedCount: result.adCostIds.length,
      mappingReason: "INTENTIONALLY_UNMAPPED",
      reasonNote: payload.reasonNote,
    });
  }

  async saveManualMapping(
    adCostId: string,
    payload: { canonicalSalesUnitId: string },
  ) {
    await this.saveManualMappingsInternal([adCostId], payload);
    return formatApiSuccess({
      adCostId,
      canonicalSalesUnitId: payload.canonicalSalesUnitId,
      mappingReason: "MANUAL_MAPPED",
    });
  }

  async saveManualMappings(
    adCostIds: string[],
    payload: { canonicalSalesUnitId: string; requireUnmapped?: boolean },
  ) {
    const result = await this.saveManualMappingsInternal(adCostIds, payload);
    return formatApiSuccess({
      adCostIds: result.adCostIds,
      canonicalSalesUnitId: payload.canonicalSalesUnitId,
      updatedCount: result.adCostIds.length,
      mappingReason: "MANUAL_MAPPED",
    });
  }

  async recalculateMapping(adCostId: string) {
    const result = await this.recalculateMappingsInternal([adCostId]);
    return formatApiSuccess({
      adCostId,
      canonicalSalesUnitId: result.mappings[0]?.canonicalSalesUnitId ?? null,
      mappingReason: result.mappings[0]?.mappingReason ?? "NO_RULE",
      matchedRuleCount: result.mappings[0]?.matchedRuleCount ?? 0,
    });
  }

  async recalculateMappings(adCostIds: string[]) {
    const result = await this.recalculateMappingsInternal(adCostIds);
    return formatApiSuccess({
      adCostIds: result.adCostIds,
      updatedCount: result.adCostIds.length,
      mappings: result.mappings,
    });
  }

  private async setIntentionalUnmappedInternal(
    adCostIds: string[],
    payload: { reasonNote: string },
  ) {
    const { dedupedIds, storeId } = this.resolveAdSignatureBatch(adCostIds);
    this.storeService.ensureWritable(storeId);
    const timestamp = nowIso();
    const commitResult =
      await this.databaseService.saveAdCampaignMappingsCommitted({
        storeId,
        targetIds: dedupedIds,
        action: {
          type: "INTENTIONALLY_UNMAPPED",
          reasonNote: payload.reasonNote,
          timestamp,
        },
      });
    await this.recalculateProfitSummariesForAdDates(
      storeId,
      commitResult.affectedDates,
    );

    return { adCostIds: dedupedIds };
  }

  private async saveManualMappingsInternal(
    adCostIds: string[],
    payload: { canonicalSalesUnitId: string; requireUnmapped?: boolean },
  ) {
    const snapshot = this.databaseService.getSnapshot();
    const { dedupedIds, storeId } = this.resolveAdSignatureBatch(
      adCostIds,
      snapshot,
    );
    const salesUnit = snapshot.canonicalSalesUnits.find(
      (item) => item.id === payload.canonicalSalesUnitId,
    );
    if (!salesUnit) {
      throw new NotFoundException({
        success: false,
        message: "판매단위를 찾을 수 없습니다.",
        errors: [
          {
            field: "canonicalSalesUnitId",
            reason: "CANONICAL_SALES_UNIT_NOT_FOUND",
          },
        ],
      });
    }

    if (salesUnit.storeId !== storeId) {
      throw new BadRequestException({
        success: false,
        message: "같은 스토어의 판매단위만 연결할 수 있습니다.",
        errors: [
          { field: "canonicalSalesUnitId", reason: "CROSS_STORE_REFERENCE" },
        ],
      });
    }

    if (!salesUnit.isActive) {
      throw new BadRequestException({
        success: false,
        message: "비활성화된 판매단위에는 매핑할 수 없습니다.",
        errors: [{ field: "canonicalSalesUnitId", reason: "INVALID_VALUE" }],
      });
    }

    this.storeService.ensureWritable(storeId);
    const timestamp = nowIso();
    const commitResult =
      await this.databaseService.saveAdCampaignMappingsCommitted({
        storeId,
        targetIds: dedupedIds,
        action: {
          type: "MANUAL_MAPPED",
          canonicalSalesUnitId: payload.canonicalSalesUnitId,
          timestamp,
          requireUnmapped: payload.requireUnmapped === true,
        },
      });
    await this.recalculateProfitSummariesForAdDates(
      storeId,
      commitResult.affectedDates,
    );

    return { adCostIds: dedupedIds };
  }

  private async recalculateMappingsInternal(adCostIds: string[]) {
    const snapshot = this.databaseService.getSnapshot();
    const { dedupedIds, storeId } = this.resolveAdSignatureBatch(
      adCostIds,
      snapshot,
    );
    this.storeService.ensureWritable(storeId);
    const commitResult =
      await this.databaseService.saveAdCampaignMappingsCommitted({
        storeId,
        targetIds: dedupedIds,
        action: { type: "RECALCULATE" },
      });
    await this.recalculateProfitSummariesForAdDates(
      storeId,
      commitResult.affectedDates,
    );
    const nextSnapshot = this.databaseService.getSnapshot();
    const signaturesById = new Map(
      nextSnapshot.adCampaignSignatures.map((signature) => [
        signature.id,
        signature,
      ]),
    );
    const rowsById = new Map(
      nextSnapshot.adCampaignDailyCosts.map((row) => [row.id, row]),
    );
    const mappings = dedupedIds.map((id) => {
      const row = rowsById.get(id);
      const signature = signaturesById.get(row?.adCampaignSignatureId ?? id);
      return {
        adCostId: id,
        canonicalSalesUnitId:
          signature?.canonicalSalesUnitId ?? row?.canonicalSalesUnitId ?? null,
        mappingReason:
          signature?.mappingReason ?? row?.mappingReason ?? "NO_RULE",
        matchedRuleCount:
          signature?.matchedRuleCount ?? row?.matchedRuleCount ?? 0,
      };
    });

    return {
      adCostIds: dedupedIds,
      mappings,
    };
  }

  private async recalculateProfitSummariesForAdDates(
    storeId: string,
    affectedDates: string[],
  ) {
    const dates = Array.from(new Set(affectedDates.filter(Boolean))).sort(
      (left, right) => left.localeCompare(right),
    );
    if (dates.length === 0) {
      return;
    }

    await this.profitSummaryService?.refreshStoreDateListBestEffort({
      storeId,
      dates,
      reason: "MAPPING_CHANGE",
    });
  }

  private resolveAdSignatureBatch(
    ids: string[],
    snapshot = this.databaseService.getSnapshot(),
  ) {
    const dedupedIds = Array.from(new Set(ids.filter(Boolean)));
    if (!dedupedIds.length) {
      throw new BadRequestException({
        success: false,
        message: "수정할 광고 캠페인을 하나 이상 선택해 주세요.",
        errors: [{ field: "adCostIds", reason: "INVALID_VALUE" }],
      });
    }

    const rowsById = new Map(
      snapshot.adCampaignDailyCosts.map((row) => [row.id, row]),
    );
    const signaturesById = new Map(
      snapshot.adCampaignSignatures.map((signature) => [
        signature.id,
        signature,
      ]),
    );
    const storeIds = new Set<string>();

    dedupedIds.forEach((id) => {
      const row = rowsById.get(id);
      const signature = signaturesById.get(id);
      if (!row && !signature) {
        throw new NotFoundException({
          success: false,
          message: "광고 캠페인을 찾을 수 없습니다.",
          errors: [{ field: "adCostIds", reason: "MANUAL_OVERRIDE_NOT_FOUND" }],
        });
      }
      if (row) {
        storeIds.add(row.storeId);
      }
      if (signature) {
        storeIds.add(signature.storeId);
      }
    });

    if (storeIds.size !== 1) {
      throw new BadRequestException({
        success: false,
        message: "같은 스토어의 광고 캠페인만 함께 수정할 수 있습니다.",
        errors: [{ field: "adCostIds", reason: "CROSS_STORE_REFERENCE" }],
      });
    }

    return {
      dedupedIds,
      storeId: Array.from(storeIds)[0],
    };
  }

  private parseCampaignRows(rows: string[][], header: string[]) {
    const headerIndex = new Map(header.map((value, index) => [value, index]));
    const getColumnIndex = (columnName: string) =>
      headerIndex.get(this.normalizeHeaderCell(columnName));
    const campaigns: AdUploadCampaign[] = [];

    for (let index = 1; index < rows.length; index += 1) {
      const row = rows[index] ?? [];
      const campaignId = repairMojibakeText(
        row[getColumnIndex("캠페인 ID")!] ?? "",
      ).trim();
      const campaignName = this.normalizeCampaignNameForStorage(
        repairMojibakeText(row[getColumnIndex("캠페인 이름")!] ?? ""),
      );

      if (!campaignId || campaignId.includes("결과")) {
        continue;
      }

      const nextRow = rows[index + 1] ?? [];
      const detailName = repairMojibakeText(
        nextRow[getColumnIndex("캠페인 이름")!] ?? "",
      );
      const weekday = WEEKDAYS.has(detailName) ? detailName : null;
      campaigns.push({
        campaignId,
        campaignName,
        weekday,
        adType: repairMojibakeText(row[getColumnIndex("광고 구분")!] ?? null),
        status: repairMojibakeText(row[getColumnIndex("상태")!] ?? null),
        totalCost: this.parseNumericCell(row[getColumnIndex("총비용")!] ?? 0),
        impressions: this.parseNumericCell(row[getColumnIndex("노출수")!] ?? 0),
        clicks: this.parseNumericCell(row[getColumnIndex("클릭수")!] ?? 0),
        totalConversions: this.parseNumericCell(
          row[getColumnIndex("총 전환수")!] ?? 0,
        ),
        totalConversionSales: this.parseNumericCell(
          row[getColumnIndex("총 전환매출액")!] ?? 0,
        ),
      });
    }

    return campaigns;
  }

  private async recalculateProfitSummaryForAdDate(
    storeId: string,
    reportDate: string,
  ) {
    await this.profitSummaryService.recalculateStoreDates({
      storeId,
      dateFrom: reportDate,
      dateTo: reportDate,
      reason: "AD_UPLOAD",
    });
  }

  private getActiveConfirmedRows(
    snapshot: DatabaseShape,
    storeId: string,
    reportDate: string,
  ) {
    const activeUploadIds = getActiveConfirmedUploadIds(
      snapshot,
      storeId,
      reportDate,
    );
    return snapshot.adCampaignDailyCosts.filter(
      (item) =>
        item.storeId === storeId &&
        item.reportDate === reportDate &&
        activeUploadIds.has(item.sourceUploadId),
    );
  }

  private assertNoDuplicateCampaignIds(
    campaignIds: string[],
    reason: string,
    fileName?: string,
  ) {
    const duplicateCampaignIds = this.findDuplicateCampaignIds(campaignIds);
    if (duplicateCampaignIds.length === 0) {
      return;
    }

    throw new BadRequestException({
      success: false,
      message: `파일 안에 같은 캠페인 ID가 중복되어 있습니다. (${this.summarizeCampaignIds(duplicateCampaignIds)})`,
      fileName,
      errors: [{ field: "campaignId", reason }],
    });
  }

  private assertNoCampaignIdOverlap(
    candidateCampaignIds: string[],
    activeConfirmedRows: AdCampaignDailyCost[] | Set<string>,
    reason: string,
    fileName?: string,
  ) {
    const activeConfirmedCampaignIds =
      activeConfirmedRows instanceof Set
        ? activeConfirmedRows
        : new Set(activeConfirmedRows.map((item) => item.campaignId.trim()));
    const duplicateCampaignIds = Array.from(
      new Set(
        candidateCampaignIds
          .map((campaignId) => campaignId.trim())
          .filter((campaignId) => activeConfirmedCampaignIds.has(campaignId)),
      ),
    );
    if (duplicateCampaignIds.length === 0) {
      return;
    }

    throw new BadRequestException({
      success: false,
      message: `같은 보고일에 이미 업로드된 캠페인 ID가 있습니다. (${this.summarizeCampaignIds(duplicateCampaignIds)})`,
      fileName,
      errors: [{ field: "campaignId", reason }],
    });
  }

  private findDuplicateCampaignIds(campaignIds: string[]) {
    const counts = new Map<string, number>();
    campaignIds.forEach((campaignId) => {
      counts.set(campaignId, (counts.get(campaignId) ?? 0) + 1);
    });
    return Array.from(counts.entries())
      .filter(([, count]) => count > 1)
      .map(([campaignId]) => campaignId)
      .sort((left, right) => left.localeCompare(right));
  }

  private summarizeCampaignIds(campaignIds: string[]) {
    const head = campaignIds.slice(0, 5).join(", ");
    return campaignIds.length > 5
      ? `${head} and ${campaignIds.length - 5} more`
      : head;
  }

  private describeWeekdayFailure(
    status: "MISSING" | "MULTIPLE" | "MISMATCH",
    detectedWeekdays: string[],
    reportDate: string,
  ): string {
    if (status === "MISSING") {
      return "엑셀에 요일 정보가 없습니다.";
    }
    if (status === "MULTIPLE") {
      return `여러 요일이 혼재되어 있습니다 (감지: ${detectedWeekdays.join(", ")}).`;
    }
    // MISMATCH
    const expected = getWeekdayNameKo(reportDate);
    return `reportDate(${reportDate}, ${expected})와 엑셀 요일(${detectedWeekdays[0]})이 일치하지 않습니다.`;
  }

  private normalizeHeaderCell(value: string | null | undefined) {
    return String(value ?? "")
      .replace(/\uFEFF/g, "")
      .trim();
  }

  private normalizeCampaignNameForStorage(value: string) {
    const trimmed = value.trim();
    const withoutDatePrefix = trimmed.replace(/^\d{4}_+/, "").trim();
    return withoutDatePrefix || trimmed;
  }

  private parseNumericCell(value: string | number | null | undefined) {
    if (typeof value === "number") {
      return Number.isFinite(value) ? value : 0;
    }

    if (typeof value === "string") {
      const normalized = value.replace(/,/g, "").trim();
      if (!normalized) {
        return 0;
      }

      const parsed = Number(normalized);
      return Number.isFinite(parsed) ? parsed : 0;
    }

    return 0;
  }
}

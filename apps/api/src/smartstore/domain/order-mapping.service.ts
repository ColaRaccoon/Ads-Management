import { BadRequestException, Injectable, NotFoundException, OnModuleInit } from "@nestjs/common";
import { DatabaseService } from "./database.service";
import {
  ensureNoCrossStoreReference,
  formatApiSuccess,
  getSignatureIndex,
  nowIso,
} from "./helpers";
import { OperationService } from "./operation.service";
import { ProfitSummaryService } from "./profit-summary.service";
import { recalculateOrderMappingsForStore } from "./sales-unit-auto-mapper";
import { StoreService } from "./store.service";

@Injectable()
export class OrderMappingService implements OnModuleInit {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly operationService: OperationService,
    private readonly storeService: StoreService,
    private readonly profitSummaryService?: ProfitSummaryService,
  ) {}

  async onModuleInit(): Promise<void> {
    this.operationService.registerRetryExecutor("RECALCULATE_ORDER_MAPPING", async (operation) => {
      return this.recalculate(operation.storeId);
    });
  }

  async saveMapping(signatureId: string, payload: { canonicalSalesUnitId: string }) {
    const result = await this.saveMappingsInternal([signatureId], payload);
    return formatApiSuccess({
      signatureId,
      canonicalSalesUnitId: payload.canonicalSalesUnitId,
      operationId: result.operationId,
    });
  }

  async enqueueRecalculate(storeId: string) {
    this.storeService.ensureWritable(storeId);
    const operation = await this.operationService.enqueue(
      storeId,
      "RECALCULATE_ORDER_MAPPING",
      { storeId, reason: "MANUAL_RECALCULATE_ORDER_MAPPING" },
      () => this.recalculate(storeId),
    );

    return formatApiSuccess({
      operationId: operation.id,
      operationType: operation.operationType,
      status: operation.status,
      requestSummary: operation.requestJson,
    });
  }

  async saveMappings(signatureIds: string[], payload: { canonicalSalesUnitId: string; requireUnmapped?: boolean }) {
    const result = await this.saveMappingsInternal(signatureIds, payload);
    return formatApiSuccess({
      signatureIds: result.signatureIds,
      canonicalSalesUnitId: payload.canonicalSalesUnitId,
      updatedCount: result.signatureIds.length,
      operationId: result.operationId,
    });
  }

  private async saveMappingsInternal(signatureIds: string[], payload: { canonicalSalesUnitId: string; requireUnmapped?: boolean }) {
    const { snapshot, storeId, dedupedIds } = this.resolveSignatureBatch(signatureIds);
    this.storeService.ensureWritable(storeId);

    const salesUnit = snapshot.canonicalSalesUnits.find((item) => item.id === payload.canonicalSalesUnitId);
    if (!salesUnit) {
      throw new NotFoundException({
        success: false,
        message: "표준 판매단위를 찾을 수 없습니다.",
        errors: [{ field: "canonicalSalesUnitId", reason: "CANONICAL_SALES_UNIT_NOT_FOUND" }],
      });
    }
    ensureNoCrossStoreReference(storeId, salesUnit.storeId, "canonicalSalesUnitId");
    if (!salesUnit.isActive) {
      throw new BadRequestException({
        success: false,
        message: "비활성화된 판매단위에는 매핑할 수 없습니다.",
        errors: [{ field: "canonicalSalesUnitId", reason: "INVALID_VALUE" }],
      });
    }
    // 그룹 판매단위에는 주문을 직접 매핑할 수 없음 (자식 또는 단독 유닛만 가능)
    if (salesUnit.isGroup) {
      throw new BadRequestException({
        success: false,
        message: "그룹 판매단위에는 주문을 직접 매핑할 수 없습니다.",
        errors: [{ field: "canonicalSalesUnitId", reason: "CANNOT_MAP_TO_GROUP" }],
      });
    }

    const timestamp = nowIso();
    const commitResult = await this.databaseService.saveOrderManualMappingsCommitted({
      storeId,
      signatureIds: dedupedIds,
      canonicalSalesUnitId: payload.canonicalSalesUnitId,
      timestamp,
      requireUnmapped: payload.requireUnmapped === true,
    });
    await this.refreshProfitSummariesForDates(storeId, commitResult.affectedDates);

    return {
      signatureIds: commitResult.signatureIds,
      operationId: null,
    };
  }

  private resolveSignatureBatch(signatureIds: string[]) {
    const dedupedIds = Array.from(new Set(signatureIds.filter(Boolean)));
    if (!dedupedIds.length) {
      throw new BadRequestException({
        success: false,
        message: "매핑할 주문 원본 조합을 하나 이상 선택해 주세요.",
        errors: [{ field: "signatureIds", reason: "INVALID_VALUE" }],
      });
    }

    const snapshot = this.databaseService.getSnapshot();
    const signaturesById = getSignatureIndex(snapshot);
    const signatures = dedupedIds.map((signatureId) => {
      const signature = signaturesById.get(signatureId);
      if (!signature) {
        throw new NotFoundException({
          success: false,
          message: "주문 원본 조합을 찾을 수 없습니다.",
          errors: [{ field: "signatureIds", reason: "ORDER_SOURCE_SIGNATURE_NOT_FOUND" }],
        });
      }
      return signature;
    });

    const storeIds = Array.from(new Set(signatures.map((signature) => signature.storeId)));
    if (storeIds.length !== 1) {
      throw new BadRequestException({
        success: false,
        message: "같은 스토어의 주문 원본 조합만 함께 매핑할 수 있습니다.",
        errors: [{ field: "signatureIds", reason: "CROSS_STORE_REFERENCE" }],
      });
    }

    return {
      snapshot,
      storeId: storeIds[0],
      dedupedIds,
    };
  }

  async recalculate(storeId: string) {
    await this.databaseService.writeCommitted((draft) => {
      recalculateOrderMappingsForStore(draft, storeId);
    });
    await this.recalculateProfitSummariesForOrderDates(storeId);

    return {
      recalculatedOrderItems: this.databaseService.mappedOrderCount?.(storeId) ?? this.databaseService
        .getSnapshot()
        .orderItems.filter((item) => item.storeId === storeId).length,
    };
  }

  private async refreshProfitSummariesForDates(storeId: string, affectedDates: string[]) {
    const dates = Array.from(new Set(affectedDates.filter(Boolean))).sort((left, right) => left.localeCompare(right));
    if (dates.length === 0) {
      return;
    }

    await this.profitSummaryService?.refreshStoreDateListBestEffort({
      storeId,
      dates,
      reason: "MAPPING_CHANGE",
    });
  }

  private async recalculateProfitSummariesForOrderDates(storeId: string) {
    const dates = this.databaseService
      .getSnapshot()
      .orderItems.filter((item) => item.storeId === storeId && item.paymentDate)
      .map((item) => item.paymentDate!);

    await this.profitSummaryService?.refreshStoreDateListBestEffort({
      storeId,
      dates,
      reason: "MAPPING_CHANGE",
    });
  }
}

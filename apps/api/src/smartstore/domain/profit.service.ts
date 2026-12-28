import { Injectable, NotFoundException } from "@nestjs/common";
import { VAT_RATE, SalesUnitCostSnapshotEntry } from "./shared";
import type { DailySalesUnitProfit } from "./shared";
import { DatabaseService } from "./database.service";
import {
  calculateDashboardSummary,
  calculateDailyProfitRows,
  calculateFee,
  calculateStoreDeliverySummary,
  calculateVatAmount,
  formatApiSuccess,
  getActiveConfirmedUploadIds,
  getAdMappingStatus,
  getCostSettingForDate,
  getOrderItemMappingStatus,
  paginate,
  repairMojibakeText,
} from "./helpers";
import { ProfitSummaryService } from "./profit-summary.service";

@Injectable()
export class ProfitService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly profitSummaryService?: ProfitSummaryService,
  ) {}

  getLatestActivityDate(storeId: string) {
    const snapshot = this.databaseService.getSnapshot();
    const activeUploadIds = getActiveConfirmedUploadIds(snapshot, storeId);
    const salesUnitIds = new Set(
      snapshot.canonicalSalesUnits.filter((item) => item.storeId === storeId).map((item) => item.id),
    );
    const eligibleOrderDates = snapshot.orderItems
      .filter(
        (item) =>
          item.storeId === storeId &&
          item.paymentDate &&
          item.saleStatus === "SALE" &&
          item.canonicalSalesUnitId &&
          salesUnitIds.has(item.canonicalSalesUnitId),
      )
      .map((item) => item.paymentDate!)
      .sort((left, right) => left.localeCompare(right));
    const eligibleAdDates = snapshot.adCampaignDailyCosts
      .filter(
        (item) =>
          item.storeId === storeId &&
          item.canonicalSalesUnitId &&
          salesUnitIds.has(item.canonicalSalesUnitId) &&
          activeUploadIds.has(item.sourceUploadId),
      )
      .map((item) => item.reportDate)
      .sort((left, right) => left.localeCompare(right));
    const latestOrderDate = eligibleOrderDates.at(-1) ?? null;
    const latestAdDate = eligibleAdDates.at(-1) ?? null;
    const orderDates = new Set(eligibleOrderDates);
    const latestOverlapDate = eligibleAdDates
      .filter((date) => orderDates.has(date))
      .sort((left, right) => left.localeCompare(right))
      .at(-1) ?? null;
    const date = latestOverlapDate ?? latestOrderDate ?? latestAdDate ?? null;

    return formatApiSuccess({
      date,
      latestOrderDate,
      latestAdDate,
      latestOverlapDate,
    });
  }

  getDashboardSummary(storeId: string, date: string) {
    return formatApiSuccess(
      this.profitSummaryService?.getDashboardSummary(storeId, date) ??
        calculateDashboardSummary(this.databaseService.getSnapshot(), storeId, date),
    );
  }

  listDailySalesUnits(query: {
    storeId: string;
    dateFrom: string;
    dateTo: string;
    canonicalSalesUnitId?: string;
    includeGroupChildren?: boolean;
    page?: number;
    pageSize?: number;
  }) {
    const rows =
      this.profitSummaryService?.listDailySalesUnitRows(query) ??
      calculateDailyProfitRows(
        this.databaseService.getSnapshot(),
        query.storeId,
        query.dateFrom,
        query.dateTo,
        query.canonicalSalesUnitId,
        query.includeGroupChildren,
      );
    return formatApiSuccess(paginate(rows, query.page, query.pageSize));
  }

  getDailySalesUnitDetail(storeId: string, salesUnitId: string, date: string) {
    const snapshot = this.databaseService.getSnapshot();
    const activeUploadIds = getActiveConfirmedUploadIds(snapshot, storeId, date);
    const salesUnit = snapshot.canonicalSalesUnits.find((item) => item.id === salesUnitId && item.storeId === storeId);
    if (!salesUnit) {
      throw new NotFoundException({
        success: false,
        message: "표준 판매단위를 찾을 수 없습니다.",
        errors: [{ field: "salesUnitId", reason: "CANONICAL_SALES_UNIT_NOT_FOUND" }],
      });
    }

    const summary = this.getDailySalesUnitDetailSummary(snapshot, storeId, salesUnit, date) ?? {
        date,
        canonicalSalesUnitId: salesUnitId,
        displayName: salesUnit.displayName,
        totalQuantity: 0,
        totalRevenue: 0,
        totalProductRevenue: 0,
        totalDeliveryFeeAmount: 0,
        totalAdCost: 0,
        totalUnitCost: 0,
        totalFeeCost: 0,
        totalOtherCost: 0,
        roughProfit: 0,
        estimatedNetProfit: 0,
        profitStatus: "COMPLETE" as const,
        vatAmount: 0,
        vatAdjustedRevenue: 0,
      };

    // 스냅샷 기반 비용 조회 구축 (새 모델)
    const snapshots = snapshot.salesUnitCostSnapshots
      .filter((item) => item.storeId === storeId)
      .sort((left, right) => left.effectiveFrom.localeCompare(right.effectiveFrom));

    const entryIndex = new Map<string, SalesUnitCostSnapshotEntry>();
    for (const entry of snapshot.salesUnitCostSnapshotEntries) {
      if (entry.storeId === storeId && entry.canonicalSalesUnitId === salesUnitId) {
        entryIndex.set(entry.snapshotId, entry);
      }
    }

    const costSettingsByUnit = snapshots.map((snapshot) => ({
      snapshot,
      entry: entryIndex.get(snapshot.id) ?? null,
    }));
    const manualSettings = snapshot.salesUnitCostSettings.filter((item) =>
      item.storeId === storeId && item.canonicalSalesUnitId === salesUnitId);

    const orderItems: typeof snapshot.orderItems = [];
    const excludedOrderStatusCounts = {
      CANCELED: 0,
      CANCEL_REQUESTED: 0,
      RETURNED: 0,
      EXCHANGED: 0,
    };
    for (const item of snapshot.orderItems) {
      if (item.storeId !== storeId || item.paymentDate !== date) continue;
      if (item.saleStatus === "SALE" && item.canonicalSalesUnitId === salesUnitId) {
        orderItems.push(item);
      } else if (
        item.saleStatus === "CANCELED" || item.saleStatus === "CANCEL_REQUESTED" ||
        item.saleStatus === "RETURNED" || item.saleStatus === "EXCHANGED"
      ) {
        excludedOrderStatusCounts[item.saleStatus] += 1;
      }
    }
    const requestedOrderIds = new Set(orderItems.map((item) => item.orderId));
    const externalOrderIds = new Map<string, string>();
    if (requestedOrderIds.size > 0) {
      for (const order of snapshot.orders) {
        if (!requestedOrderIds.has(order.id)) continue;
        externalOrderIds.set(order.id, order.externalOrderId);
        requestedOrderIds.delete(order.id);
        if (requestedOrderIds.size === 0) break;
      }
    }
    const adCampaigns = snapshot.adCampaignDailyCosts.filter(
      (item) =>
        item.storeId === storeId &&
        item.canonicalSalesUnitId === salesUnitId &&
        item.reportDate === date &&
        activeUploadIds.has(item.sourceUploadId),
    );

    const aggregatedFeeCandidates = orderItems.reduce(
      (totals, item) => {
        totals.paymentCommission += item.paymentCommission ?? 0;
        totals.knowledgeShoppingSellingInterlockCommission +=
          item.knowledgeShoppingSellingInterlockCommission ?? 0;
        totals.saleCommission += item.saleCommission ?? 0;
        totals.channelCommission += item.channelCommission ?? 0;
        return totals;
      },
      {
        paymentCommission: 0,
        knowledgeShoppingSellingInterlockCommission: 0,
        saleCommission: 0,
        channelCommission: 0,
      },
    );
    const activeCostSetting = getCostSettingForDate(costSettingsByUnit, date, manualSettings);
    const fallbackFeeCostPortion = orderItems.reduce((total, item) => {
      const fee = calculateFee(item, activeCostSetting);
      return total + (fee.usedFallback ? fee.totalFeeCost : 0);
    }, 0);
    const excludedSummary = this.profitSummaryService?.getDashboardSummary(storeId, date) ??
      calculateDashboardSummary(snapshot, storeId, date);
    const deliverySummary = calculateStoreDeliverySummary(snapshot, storeId, date, date);

    return formatApiSuccess({
      date,
      canonicalSalesUnitId: salesUnitId,
      displayName: salesUnit.displayName,
      summary,
      orderItems: orderItems.map((item) => ({
        orderItemId: item.id,
        orderId: externalOrderIds.get(item.orderId) ?? item.orderId,
        orderStatus: item.orderStatus,
        saleStatus: item.saleStatus,
        quantity: item.quantity,
        productPaymentAmount: item.productPaymentAmount,
        deliveryFeeAmount: item.deliveryFeeAmount,
      })),
      adCampaigns: adCampaigns.map((item) => ({
        adCostId: item.id,
        campaignName: repairMojibakeText(item.campaignName),
        reportDate: item.reportDate,
        totalCost: item.totalCost,
      })),
      revenueBreakdown: {
        productRevenueOriginal: summary.totalProductRevenue,
        vatRate: VAT_RATE,
        vatAmount: calculateVatAmount(summary.totalProductRevenue),
        vatAdjustedRevenue: summary.vatAdjustedRevenue,
        appliedInEstimatedNetProfit: true,
      },
      deliveryContext: {
        uniquePackageCount: deliverySummary.uniquePackageCount,
        deliveryUnitCost: deliverySummary.deliveryUnitCost,
        estimatedDeliveryBaseCost: deliverySummary.estimatedDeliveryBaseCost,
        customerPaidDeliveryFee: deliverySummary.customerPaidDeliveryFee,
        deliveryMargin: deliverySummary.deliveryMargin,
        includedInThisSalesUnitNetProfit: false,
        note: "스토어 공통 배송 마진으로 대시보드에서만 순이익에 반영됩니다",
      },
      costBreakdown: {
        costSettingStatus: summary.profitStatus,
        unitCostPerQuantity: activeCostSetting?.unitCost ?? 0,
        otherCostPerQuantity: activeCostSetting?.otherCost ?? 0,
        feeRateFallback: activeCostSetting?.feeRate ?? null,
        computedFeeCost: summary.totalFeeCost,
        fallbackFeeCostPortion,
        aggregatedFeeCandidates,
      },
      excludedSummary: {
        excludedOrderRevenue: excludedSummary.excludedOrderRevenue,
        excludedAdCost: excludedSummary.excludedAdCost,
        excludedUnmappedOrderRevenue: excludedSummary.excludedUnmappedOrderRevenue,
        excludedConflictOrderRevenue: excludedSummary.excludedConflictOrderRevenue,
        excludedNonSaleOrderRevenue: excludedSummary.excludedNonSaleOrderRevenue,
        excludedUnmappedAdCost: excludedSummary.excludedUnmappedAdCost,
        excludedConflictAdCost: excludedSummary.excludedConflictAdCost,
        excludedIntentionalUnmappedAdCost: excludedSummary.excludedIntentionalUnmappedAdCost,
        excludedOrderStatusCounts,
      },
    });
  }

  private getDailySalesUnitDetailSummary(
    snapshot: ReturnType<DatabaseService["getSnapshot"]>,
    storeId: string,
    salesUnit: { id: string; parentSalesUnitId?: string | null },
    date: string,
  ): DailySalesUnitProfit | null {
    const storedRow = this.profitSummaryService?.listDailySalesUnitRows({
      storeId,
      dateFrom: date,
      dateTo: date,
      canonicalSalesUnitId: salesUnit.id,
      includeGroupChildren: true,
    })?.find((row) => row.canonicalSalesUnitId === salesUnit.id);
    if (storedRow) {
      return storedRow;
    }

    const liveRows = calculateDailyProfitRows(
      snapshot,
      storeId,
      date,
      date,
      salesUnit.parentSalesUnitId ?? salesUnit.id,
      true,
    );
    return (
      liveRows.find((row) => row.canonicalSalesUnitId === salesUnit.id) ??
      liveRows
        .flatMap((row) => row.childRows ?? [])
        .find((row) => row.canonicalSalesUnitId === salesUnit.id) ??
      liveRows[0] ??
      null
    );
  }

  getUnmappedSummary(storeId: string, dateFrom: string, dateTo: string) {
    const snapshot = this.databaseService.getSnapshot();
    const activeUploadIds = getActiveConfirmedUploadIds(snapshot, storeId);

    // Single pass for order items
    let unmappedOrderItemCount = 0;
    let unmappedOrderRevenue = 0;
    let conflictOrderItemCount = 0;
    let conflictOrderRevenue = 0;

    for (const item of snapshot.orderItems) {
      if (item.storeId !== storeId) continue;
      if (!item.paymentDate || item.paymentDate < dateFrom || item.paymentDate > dateTo) continue;
      if (item.saleStatus !== "SALE") continue;

      const status = getOrderItemMappingStatus(snapshot, item);
      if (status === "UNMAPPED") {
        unmappedOrderItemCount++;
        unmappedOrderRevenue += item.productPaymentAmount;
      } else if (status === "CONFLICT") {
        conflictOrderItemCount++;
        conflictOrderRevenue += item.productPaymentAmount;
      }
    }

    // Single pass for ad campaigns
    let unmappedCampaignCount = 0;
    let unmappedAdCost = 0;
    let conflictCampaignCount = 0;
    let conflictAdCost = 0;
    let intentionalUnmappedCampaignCount = 0;
    let intentionalUnmappedAdCost = 0;

    for (const item of snapshot.adCampaignDailyCosts) {
      if (item.storeId !== storeId) continue;
      if (item.reportDate < dateFrom || item.reportDate > dateTo) continue;
      if (!activeUploadIds.has(item.sourceUploadId)) continue;

      const status = getAdMappingStatus(item);
      if (item.mappingReason === "INTENTIONALLY_UNMAPPED") {
        intentionalUnmappedCampaignCount++;
        intentionalUnmappedAdCost += item.totalCost;
      } else if (status === "UNMAPPED") {
        unmappedCampaignCount++;
        unmappedAdCost += item.totalCost;
      } else if (status === "CONFLICT") {
        conflictCampaignCount++;
        conflictAdCost += item.totalCost;
      }
    }

    return formatApiSuccess({
      unmappedOrderItemCount,
      unmappedOrderRevenue,
      conflictOrderItemCount,
      conflictOrderRevenue,
      unmappedCampaignCount,
      unmappedAdCost,
      conflictCampaignCount,
      conflictAdCost,
      intentionalUnmappedCampaignCount,
      intentionalUnmappedAdCost,
    });
  }
}

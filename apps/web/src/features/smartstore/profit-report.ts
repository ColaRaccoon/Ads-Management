type Profit = {
  date: string; totalProductRevenue: number; totalAdCost: number; estimatedNetProfit: number | null;
  profitStatus: "COMPLETE" | "INCOMPLETE_COST";
};
export type Summary = Profit & {
  totalVatAdjustedRevenue: number; roughProfit: number; estimatedDeliveryBaseCost: number; customerPaidDeliveryFee: number;
  totalVatAmount: number; deliveryMargin: number; fakePurchaseAmount: number; excludedIntentionalUnmappedAdCost: number;
};
export type Row = Profit & {
  canonicalSalesUnitId: string; displayName: string; totalQuantity: number; totalUnitCost: number;
  totalFeeCost: number; totalOtherCost: number; vatAmount: number; childRows?: Row[];
  isStoreLevel?: boolean; isGroup?: boolean;
};
export type Report = {
  summaries: Summary[]; items: Row[]; missingDates: string[]; latestAt: string | null;
  unmapped: { orderCount: number; orderAmount: number; adCount: number; adAmount: number };
};

export function totalProfit(summaries: Summary[], missingDates: string[]) {
  if (missingDates.length || !summaries.length || summaries.some(day => day.profitStatus !== "COMPLETE" ||
    day.estimatedNetProfit == null || !Number.isFinite(day.fakePurchaseAmount))) return null;
  // Native store summaries already include ads, fees, VAT and delivery. Deduct fake purchases once.
  return summaries.reduce((sum, day) => sum + (day.estimatedNetProfit! - day.fakePurchaseAmount), 0);
}

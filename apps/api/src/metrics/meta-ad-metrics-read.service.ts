import { BadRequestException, Injectable } from "@nestjs/common";
import { AdStage, Prisma, SourceDataKind } from "@prisma/client";
import { PrismaService } from "../common/prisma.service";
import { selectCurrentSourceRows } from "../common/source-read-policy";
import { dateRangeDays, parseDateRange } from "../common/date-range";
import { formatDateOnly, toDateOnly } from "../domain/date-number";
import { CreativeNameParser } from "../domain/creative-name-parser";
import { aggregateCreativeLifetimes, creativeLifetimeKey } from "./meta-creative-lifetimes";
import { PeriodMetricCalculator } from "../domain/period-metric-calculator";
import { adDeliveryStatusWhere, isUuid, parseDeliveryStatusFilter } from "./metric-filters";
import {
  aggregateAdDailyRows,
  aggregateAddToCartRatePct,
  aggregateCreativeDailyRows,
  firstNonNull,
  groupBy,
  singleUniqueNonEmpty,
  summarizeDeliveryStatus,
  summarizeParseStatus,
  uniqueNonEmpty
} from "./meta-ad-metric-aggregates";
import {
  AdDailyMetricRow,
  AdMetricQuery,
  CampaignMetricQuery,
  CostRule,
  CreativeFinancialContext,
  CreativeMetricQuery,
  CreativeVideoTrendQuery,
  ExchangeRateRow
} from "./metric-types";

@Injectable()
export class MetaAdMetricsReadService {
  private readonly periodCalculator = new PeriodMetricCalculator();
  private readonly creativeNameParser = new CreativeNameParser();

  constructor(private readonly prisma: PrismaService) {}

  async campaignMetrics(query: CampaignMetricQuery) {
    const metrics = await this.currentAdMetrics(query);
    const groups = groupBy(metrics, (row) => `${row.connectionId ?? "legacy"}:${row.metaCampaignId}`);
    return Array.from(groups.values()).map((rows) => {
      const aggregate = aggregateAdDailyRows(this.periodCalculator, rows);
      const last = rows[rows.length - 1];
      const observation = latestMetadataRow(rows);
      return {
        connectionId: last.connectionId,
        metaCampaignId: last.metaCampaignId,
        campaignName: last.campaignNameSnapshot,
        currentMetadata: observation?.currentMetadata ?? null,
        metadataObservedAt: observation?.metadataObservedAt ?? null,
        adsetCount: new Set(rows.map((row) => row.metaAdsetId)).size,
        adCount: new Set(rows.map((row) => `${row.metaAdsetId}:${row.adIdentityKey}`)).size,
        deliveryStatus: summarizeDeliveryStatus(rows.map((row) => row.adDeliveryStatus)),
        stage: last.stage,
        totals: aggregate.totals,
        dataDays: aggregate.dataDays
      };
    });
  }

  async adMetrics(query: AdMetricQuery) {
    const metrics = await this.currentAdMetrics(query);
    const groups = groupBy(metrics, (row) => `${row.connectionId ?? "legacy"}:${row.metaCampaignId}:${row.metaAdsetId}:${row.adIdentityKey}`);
    return Array.from(groups.entries()).map(([, rows]) => {
      const aggregate = aggregateAdDailyRows(this.periodCalculator, rows);
      const first = rows[0];
      const last = rows[rows.length - 1];
      const observation = latestMetadataRow(rows);
      return {
        connectionId: last.connectionId,
        metaAdRefId: last.metaAdRefId,
        metaCampaignId: last.metaCampaignId,
        campaignName: last.campaignNameSnapshot,
        metaAdsetId: last.metaAdsetId,
        metaAdsetRefId: last.metaAdsetRefId,
        adsetName: last.adsetNameSnapshot,
        metaAdId: last.metaAdId,
        syntheticAdKey: last.syntheticAdKey,
        adIdentityKey: last.adIdentityKey,
        adName: last.adNameSnapshot,
        currentMetadata: observation?.currentMetadata ?? null,
        metadataObservedAt: observation?.metadataObservedAt ?? null,
        productId: last.productId,
        stage: last.stage,
        deliveryStatus: summarizeDeliveryStatus(rows.map((row) => row.adDeliveryStatus)),
        totals: aggregate.totals,
        dataDays: aggregate.dataDays,
        firstSeenOn: formatDateOnly(first.metricDate),
        lastSeenOn: formatDateOnly(last.metricDate)
      };
    });
  }

  async creativeMetrics(query: CreativeMetricQuery) {
    const metrics = await this.currentAdMetrics(query);
    const financialContext = await this.creativeFinancialContext(metrics);
    const parsedMetrics = this.parseCreativeRows(metrics);
    const groups = groupBy(parsedMetrics, (item) =>
      `${item.row.connectionId ?? "legacy"}:${item.parsedName.creativeKey}`
    );
    const lifetimesByCreativeKey = await this.creativeLifetimes(
      uniqueNonEmpty(parsedMetrics.map((item) => item.parsedName.creativeKey)),
      parseDateRange(query.from, query.to).toDate
    );
    const normalizedQuery = query.q?.trim().toLowerCase() ?? "";

    return Array.from(groups.entries())
      .map(([, items]) => {
        const rows = items.map((item) => item.row);
        const aggregate = aggregateCreativeDailyRows(this.periodCalculator, rows, financialContext);
        const first = rows[0];
        const last = rows[rows.length - 1];
        const creativeKey = items[0].parsedName.creativeKey;
        const lastParsedName = items[items.length - 1].parsedName;
        const dateCodes = uniqueNonEmpty(items.map((item) => item.parsedName.dateCode)).sort();
        const settings = uniqueNonEmpty(items.map((item) => item.parsedName.setting));
        const originalAdNames = uniqueNonEmpty(rows.map((row) => row.adNameSnapshot));
        const lifetime = lifetimesByCreativeKey.get(creativeLifetimeKey(last.connectionId, creativeKey));
        const firstSeenOn = lifetime?.firstSeenOn ?? first.metricDate;
        const lastSeenOn = lifetime?.lastSeenOn ?? last.metricDate;

        return {
          connectionId: last.connectionId,
          creativeId: firstNonNull(rows.map((row) => row.creativeId)),
          creativeIds: uniqueNonEmpty(rows.map((row) => row.creativeId)),
          creativeKey,
          displayName: lastParsedName.displayName,
          productName: lastParsedName.productName,
          productId: singleUniqueNonEmpty(rows.map((row) => row.productId)),
          materialNo: lastParsedName.materialNo,
          dateCodes,
          settings,
          parseStatus: summarizeParseStatus(items.map((item) => item.parsedName.parseStatus)),
          originalAdNames,
          campaignCount: new Set(rows.map((row) => row.metaCampaignId)).size,
          adsetCount: new Set(rows.map((row) => `${row.metaCampaignId}:${row.metaAdsetId}`)).size,
          adCount: new Set(rows.map((row) => `${row.metaCampaignId}:${row.metaAdsetId}:${row.adIdentityKey}`)).size,
          deliveryStatus: summarizeDeliveryStatus(rows.map((row) => row.adDeliveryStatus)),
          currentMetadataObservations: latestMetadataObservations(rows),
          totals: aggregate.totals,
          dataDays: dateRangeDays(formatDateOnly(firstSeenOn), formatDateOnly(lastSeenOn)) || aggregate.dataDays,
          firstSeenOn: formatDateOnly(firstSeenOn),
          lastSeenOn: formatDateOnly(lastSeenOn)
        };
      })
      .filter((row) => {
        if (!normalizedQuery) {
          return true;
        }
        return [
          row.creativeKey,
          row.displayName,
          row.productName,
          row.materialNo,
          ...row.dateCodes,
          ...row.originalAdNames
        ]
          .filter((value): value is string => Boolean(value))
          .some((value) => value.toLowerCase().includes(normalizedQuery));
      })
      .sort((a, b) => b.totals.spendUsd - a.totals.spendUsd);
  }

  async creativeVideoTrends(query: CreativeVideoTrendQuery) {
    const productId = query.productId?.trim();
    if (!productId) {
      throw new BadRequestException({ code: "PRODUCT_ID_REQUIRED", message: "productId 값이 필요합니다." });
    }
    if (!isUuid(productId)) {
      throw new BadRequestException({ code: "INVALID_PRODUCT_ID", message: "productId UUID 형식이 올바르지 않습니다." });
    }

    const range = parseDateRange(query.from, query.to);
    const metrics = await this.currentAdMetrics({
      from: range.from,
      to: range.to,
      productId,
      deliveryStatus: query.deliveryStatus
    });
    const groups = groupBy(this.parseCreativeRows(metrics), (item) => item.parsedName.creativeKey);
    const creatives = Array.from(groups.entries())
      .map(([creativeKey, unsortedItems]) => {
        const items = [...unsortedItems].sort(
          (a, b) => a.row.metricDate.getTime() - b.row.metricDate.getTime()
        );
        const rows = items.map((item) => item.row);
        const latestParsedName = items[items.length - 1].parsedName;
        const dateGroups = groupBy(items, (item) => formatDateOnly(item.row.metricDate));
        const points = Array.from(dateGroups.entries())
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([date, dateItems]) => {
            const dateRows = dateItems.map((item) => item.row);
            const aggregate = aggregateAdDailyRows(this.periodCalculator, dateRows, "creative");
            return {
              date,
              metricUnavailableReasons: aggregate.totals.metricUnavailableReasons,
              reach: aggregate.totals.reach,
              cpmUsd: aggregate.totals.cpmUsd,
              cpcLinkUsd: aggregate.totals.cpcLinkUsd,
              ctrLinkPct: aggregate.totals.ctrLinkPct,
              addToCartRatePct: aggregateAddToCartRatePct(dateRows),
              videoPlay3sRatePct: aggregate.totals.videoPlay3sRatePct,
              videoPlay25RatePct: aggregate.totals.videoPlay25RatePct,
              videoPlay50RatePct: aggregate.totals.videoPlay50RatePct,
              videoPlay75RatePct: aggregate.totals.videoPlay75RatePct,
              videoPlay100RatePct: aggregate.totals.videoPlay100RatePct
            };
          });

        return {
          creativeKey,
          displayName: latestParsedName.displayName,
          productName: latestParsedName.productName,
          materialNo: latestParsedName.materialNo,
          deliveryStatus: summarizeDeliveryStatus(rows.map((row) => row.adDeliveryStatus)),
          originalAdNames: uniqueNonEmpty(rows.map((row) => row.adNameSnapshot).reverse()).reverse(),
          dataDays: points.length,
          points
        };
      })
      .sort((a, b) => {
        if (a.materialNo && !b.materialNo) return -1;
        if (!a.materialNo && b.materialNo) return 1;
        const materialComparison = (a.materialNo ?? "").localeCompare(b.materialNo ?? "", "ko-KR", {
          numeric: true,
          sensitivity: "base"
        });
        const displayNameComparison = a.displayName.localeCompare(b.displayName, "ko-KR", {
          numeric: true,
          sensitivity: "base"
        });
        return materialComparison || displayNameComparison || a.creativeKey.localeCompare(b.creativeKey, "ko-KR", {
          numeric: true,
          sensitivity: "base"
        });
      });
    const dataDays = new Set(
      creatives.flatMap((creative) => creative.points.map((point) => point.date))
    ).size;

    return {
      productId,
      period: {
        from: range.from,
        to: range.to,
        selectedDays: dateRangeDays(range.from, range.to),
        dataDays
      },
      creatives
    };
  }

  async compareAdsByName(adName: string | undefined, from?: string, to?: string, deliveryStatus?: string) {
    if (!adName?.trim()) {
      throw new BadRequestException({ code: "AD_NAME_REQUIRED", message: "adName 값이 필요합니다." });
    }
    return this.adMetrics({ from, to, deliveryStatus }).then((rows) =>
      rows.filter((row) => row.adName === adName.trim()).sort((a, b) => b.totals.spendUsd - a.totals.spendUsd)
    );
  }

  async adsForAdset(metaAdsetId: string, from?: string, to?: string, deliveryStatusInput?: string) {
    const range = parseDateRange(from, to);
    const deliveryStatus = parseDeliveryStatusFilter(deliveryStatusInput);
    const candidates = await this.prisma.metaAdDailyMetric.findMany({
      where: {
        isCurrent: true,
        metricDate: { gte: range.fromDate, lte: range.toDate },
        ...adDeliveryStatusWhere(deliveryStatus),
        ...(isUuid(metaAdsetId) ? { OR: [{ metaAdsetRefId: metaAdsetId }, { metaAdsetId }] } : { metaAdsetId })
      },
      orderBy: [{ metricDate: "asc" }, { adNameSnapshot: "asc" }]
    });
    const metrics = await selectCurrentSourceRows(
      this.prisma, SourceDataKind.META_AD, candidates, (row) => row.metricDate
    );
    const groups = groupBy(metrics, (row) => `${row.connectionId ?? "legacy"}:${row.metaCampaignId}:${row.metaAdsetId}:${row.adIdentityKey}`);
    return Array.from(groups.values()).map((rows) => {
      const aggregate = aggregateAdDailyRows(this.periodCalculator, rows);
      const last = rows[rows.length - 1];
      return {
        connectionId: last.connectionId,
        metaAdRefId: last.metaAdRefId,
        metaAdId: last.metaAdId,
        syntheticAdKey: last.syntheticAdKey,
        adIdentityKey: last.adIdentityKey,
        adName: last.adNameSnapshot,
        deliveryStatus: summarizeDeliveryStatus(rows.map((row) => row.adDeliveryStatus)),
        totals: aggregate.totals,
        dataDays: aggregate.dataDays
      };
    });
  }

  async adsetsForCampaign(metaCampaignId: string, from?: string, to?: string, deliveryStatusInput?: string) {
    const range = parseDateRange(from, to);
    const deliveryStatus = parseDeliveryStatusFilter(deliveryStatusInput);
    const candidates = await this.prisma.metaAdDailyMetric.findMany({
      where: {
        isCurrent: true,
        metricDate: { gte: range.fromDate, lte: range.toDate },
        ...adDeliveryStatusWhere(deliveryStatus),
        ...(isUuid(metaCampaignId) ? { OR: [{ campaignRefId: metaCampaignId }, { metaCampaignId }] } : { metaCampaignId })
      },
      orderBy: [{ metricDate: "asc" }, { adsetNameSnapshot: "asc" }]
    });
    const metrics = await selectCurrentSourceRows(
      this.prisma, SourceDataKind.META_AD, candidates, (row) => row.metricDate
    );
    const groups = groupBy(metrics, (row) => `${row.connectionId ?? "legacy"}:${row.metaCampaignId}:${row.metaAdsetId}`);
    return Array.from(groups.values()).map((rows) => {
      const aggregate = aggregateAdDailyRows(this.periodCalculator, rows);
      const last = rows[rows.length - 1];
      return {
        connectionId: last.connectionId,
        metaAdsetRefId: last.metaAdsetRefId,
        metaAdsetId: last.metaAdsetId,
        adsetName: last.adsetNameSnapshot,
        adCount: new Set(rows.map((row) => row.adIdentityKey)).size,
        deliveryStatus: summarizeDeliveryStatus(rows.map((row) => row.adDeliveryStatus)),
        totals: aggregate.totals,
        dataDays: aggregate.dataDays
      };
    });
  }

  async currentAdMetrics(query: AdMetricQuery) {
    const range = parseDateRange(query.from, query.to);
    const deliveryStatus = parseDeliveryStatusFilter(query.deliveryStatus);
    const and: Prisma.MetaAdDailyMetricWhereInput[] = [];
    if (query.campaignId) {
      and.push(
        isUuid(query.campaignId)
          ? { OR: [{ campaignRefId: query.campaignId }, { metaCampaignId: query.campaignId }] }
          : { metaCampaignId: query.campaignId }
      );
    }
    if (query.adsetId) {
      and.push(
        isUuid(query.adsetId)
          ? { OR: [{ metaAdsetRefId: query.adsetId }, { metaAdsetId: query.adsetId }] }
          : { metaAdsetId: query.adsetId }
      );
    }
    const candidates = await this.prisma.metaAdDailyMetric.findMany({
      where: {
        isCurrent: true,
        metricDate: { gte: range.fromDate, lte: range.toDate },
        ...adDeliveryStatusWhere(deliveryStatus),
        ...(query.productId ? { productId: query.productId } : {}),
        ...(query.stage ? { stage: query.stage as AdStage } : {}),
        ...(and.length > 0 ? { AND: and } : {})
      },
      orderBy: [{ metricDate: "asc" }, { campaignNameSnapshot: "asc" }, { adsetNameSnapshot: "asc" }, { adNameSnapshot: "asc" }]
    });
    return selectCurrentSourceRows(this.prisma, SourceDataKind.META_AD, candidates, (row) => row.metricDate);
  }

  async creativeLifetimes(creativeKeys: string[], through: Date) {
    if (creativeKeys.length === 0) {
      return new Map<string, { firstSeenOn: Date | null; lastSeenOn: Date | null }>();
    }

    const placements = await this.prisma.creativePlacement.findMany({
      where: { creative: { platform: "META", creativeKey: { in: creativeKeys } } },
      select: { connectionId: true, metaCampaignId: true, firstSeenOn: true, lastSeenOn: true,
        creative: { select: { creativeKey: true } } }
    });
    return aggregateCreativeLifetimes(placements, through);
  }

  creativeFinancialContext(metrics: AdDailyMetricRow[]) {
    return loadCreativeFinancialContext(this.prisma, metrics);
  }

  private parseCreativeRows(rows: AdDailyMetricRow[]) {
    return rows.map((row) => ({
      row,
      parsedName: this.creativeNameParser.parse(row.adNameSnapshot)
    }));
  }
}

export async function loadCreativeFinancialContext(
  client: Prisma.TransactionClient,
  metrics: readonly Pick<AdDailyMetricRow, "productId" | "metricDate">[]
): Promise<CreativeFinancialContext> {
  if (metrics.length === 0) {
    return { costRulesByProductId: new Map(), exchangeRateByDate: new Map() };
  }

  const productIds = Array.from(new Set(metrics.map((metric) => metric.productId).filter(Boolean))) as string[];
  const metricDates = Array.from(new Set(metrics.map((metric) => formatDateOnly(metric.metricDate))));
  const rateDates = metricDates.map((date) => toDateOnly(date)).filter((date): date is Date => Boolean(date));
  const costRulesPromise =
    productIds.length > 0
      ? client.productCostRule.findMany({
          where: { productId: { in: productIds } },
          orderBy: [{ effectiveFrom: "desc" }, { createdAt: "desc" }, { id: "desc" }]
        })
      : Promise.resolve([] as CostRule[]);
  const exchangeRatesPromise =
    rateDates.length > 0
      ? client.exchangeRate.findMany({
          where: {
            baseCurrency: "USD",
            quoteCurrency: "KRW",
            provider: "KOREA_EXIM",
            rateDate: { in: rateDates }
          }
        })
      : Promise.resolve([] as ExchangeRateRow[]);
  const [costRules, exchangeRates] = await Promise.all([costRulesPromise, exchangeRatesPromise]);

  return {
    costRulesByProductId: groupBy(costRules, (rule) => rule.productId),
    exchangeRateByDate: new Map(exchangeRates.map((rate) => [formatDateOnly(rate.rateDate), rate]))
  };
}

function latestMetadataObservations(rows: AdDailyMetricRow[]) {
  const latest = new Map<string, AdDailyMetricRow>();
  for (const row of rows) {
    if (!row.currentMetadata || !row.metadataObservedAt) continue;
    const key = `${row.metaCampaignId}:${row.metaAdsetId}:${row.adIdentityKey}`;
    const previous = latest.get(key);
    if (!previous || row.metadataObservedAt > previous.metadataObservedAt!) latest.set(key, row);
  }
  return [...latest.values()].map((row) => ({ adId: row.metaAdId, adsetId: row.metaAdsetId,
    currentMetadata: row.currentMetadata, metadataObservedAt: row.metadataObservedAt }));
}
function latestMetadataRow(rows: AdDailyMetricRow[]) {
  return rows.filter((row) => row.currentMetadata && row.metadataObservedAt)
    .sort((a, b) => b.metadataObservedAt!.getTime() - a.metadataObservedAt!.getTime())[0];
}

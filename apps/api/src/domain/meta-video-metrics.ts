export const META_VIDEO_PLAY_COLUMNS = [
  {
    csvColumn: "동영상 3초 이상 재생",
    countField: "videoPlay3sCount",
    rateField: "videoPlay3sRatePct"
  },
  {
    csvColumn: "동영상 25% 재생",
    countField: "videoPlay25Count",
    rateField: "videoPlay25RatePct"
  },
  {
    csvColumn: "동영상 50% 재생",
    countField: "videoPlay50Count",
    rateField: "videoPlay50RatePct"
  },
  {
    csvColumn: "동영상 75% 재생",
    countField: "videoPlay75Count",
    rateField: "videoPlay75RatePct"
  },
  {
    csvColumn: "동영상 100% 재생",
    countField: "videoPlay100Count",
    rateField: "videoPlay100RatePct"
  }
] as const;

export type MetaVideoPlayCountField = (typeof META_VIDEO_PLAY_COLUMNS)[number]["countField"];
export type MetaVideoPlayRateField = (typeof META_VIDEO_PLAY_COLUMNS)[number]["rateField"];

export type MetaVideoMetricRow = {
  reach: number; source?: string; impressions?: number | bigint;
} & Record<MetaVideoPlayCountField, number | null>;

export type MetaVideoMetricTotals = Record<MetaVideoPlayCountField, number | null> & {
  reach: number | null;
} & Record<MetaVideoPlayRateField, number | null>;

/**
 * Ad/day reach is only valid for one row. A separate provider period query is
 * required for deduplicated reach across ads or dates, regardless of source.
 */
export function aggregateMetaVideoMetrics(rows: readonly MetaVideoMetricRow[], scope: "standard" | "creative" = "standard"): MetaVideoMetricTotals {
  const reach = rows.length > 1
    ? null : rows.reduce((sum, row) => sum + row.reach, 0);
  const totals: MetaVideoMetricTotals = {
    reach,
    videoPlay3sCount: null,
    videoPlay25Count: null,
    videoPlay50Count: null,
    videoPlay75Count: null,
    videoPlay100Count: null,
    videoPlay3sRatePct: null,
    videoPlay25RatePct: null,
    videoPlay50RatePct: null,
    videoPlay75RatePct: null,
    videoPlay100RatePct: null
  };

  const summedReach = rows.reduce((sum, row) => sum + row.reach, 0);
  for (const column of META_VIDEO_PLAY_COLUMNS) {
    const weighted = scope === "creative" && ["videoPlay25Count", "videoPlay50Count", "videoPlay75Count"].includes(column.countField);
    // A missing count on an ad/day with no impressions or reach contributes
    // nothing. A delivered ad with a missing measurement still blocks the rate.
    const contributingRows = weighted ? rows.filter(row => row[column.countField] !== null ||
      row.reach !== 0 || Number(row.impressions) !== 0) : rows;
    const complete = contributingRows.length > 0 && contributingRows.every(
      (row) => row[column.countField] !== null || !weighted && row.source !== "API" && row.reach === 0
    );
    const count = complete
      ? contributingRows.reduce((sum, row) => sum + (row[column.countField] ?? 0), 0)
      : null;
    totals[column.countField] = count;
    const denominator = weighted ? summedReach : reach;
    totals[column.rateField] = count === null || !denominator ? null : count / denominator * 100;
  }

  return totals;
}

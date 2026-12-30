import { Controller, Get, HttpCode, Post, Query } from "@nestjs/common";
import { DailySalesService } from "./daily-sales.service";
import { DateRangeQueryDto } from "../validation/transport-validation";
import { AuthenticatedUser } from "../auth/auth.types";
import { SalesMetricsService } from "./sales-metrics.service";
import { CurrentUser, RequirePermissions } from "../auth/route-decorators";
import {
  Cafe24UnmatchedQueryDto,
  CouponMatchesQueryDto,
  ProductPerformanceQueryDto
} from "./dto/sales-transport.dto";

@Controller("sales")
export class SalesMetricsController {
  constructor(private readonly salesMetricsService: SalesMetricsService, private readonly daily: DailySalesService) {}

  @Get("daily-results")
  @RequirePermissions("data.read")
  dailyResults(@Query() query: DateRangeQueryDto) {
    return this.daily.read(query);
  }

  @Post("daily-results/refresh")
  @HttpCode(202)
  @RequirePermissions("imports.manage")
  refreshDailyResults(@Query() query: DateRangeQueryDto, @CurrentUser() actor: AuthenticatedUser) {
    return this.daily.refresh(query, actor.id);
  }

  @Get("product-performance")
  @RequirePermissions("data.read")
  productPerformance(@Query() query: ProductPerformanceQueryDto) {
    return this.salesMetricsService.productPerformance(query);
  }

  @Get("cafe24/coupon-matches")
  @RequirePermissions("data.read")
  couponMatches(@Query() query: CouponMatchesQueryDto) {
    return this.salesMetricsService.couponMatches(query);
  }

  @Get("cafe24/unmatched")
  @RequirePermissions("data.read")
  unmatchedCafe24Lines(@Query() query: Cafe24UnmatchedQueryDto) {
    return this.salesMetricsService.unmatchedCafe24Lines({
      from: query.from,
      to: query.to,
      take: query.take === undefined ? undefined : String(query.take)
    });
  }
}

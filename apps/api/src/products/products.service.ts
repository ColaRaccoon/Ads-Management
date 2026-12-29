import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma, SecurityAuditActorType, SecurityAuditResult } from "@prisma/client";
import { PrismaService } from "../common/prisma.service";
import { asDateOnly } from "../common/date-range";
import { dateValuesDiffer, previousUtcDate } from "../domain/effective-rule";
import { AdsetNameNormalizer } from "../domain/adset-name-normalizer";
import { CreatePromotionDto } from "./dto/product-transport.dto";
import { assertPromotionFields, promotionAmounts, syncPromotionCosts } from "./promotion-costs";
import { formatDateOnly } from "../domain/date-number";
import { UpdateCoupangManualPurchaseVendorFeeDto } from "./dto/update-coupang-manual-purchase-vendor-fee.dto";
import { writeSecurityAudit } from "../security-audit/security-audit.types";

const COUPANG_MANUAL_PURCHASE_VENDOR_FEE_SETTING_KEY = "coupang_manual_purchase_vendor_fee_per_unit_krw";
const COUPANG_MANUAL_PURCHASE_VENDOR_FEE_DESCRIPTION = "Default vendor fee per Coupang manual purchase unit";

const PRODUCT_RULE_TRANSACTION_OPTIONS = {
  maxWait: 30_000,
  timeout: 60_000
};

const promotionItems = { select: { productId: true }, orderBy: { position: "asc" } } as const;
const COST_SNAPSHOT_FIELDS = ["salePriceKrw", "productCostKrw", "shippingKrw", "extraCostKrw", "note"] as const;
const COST_REQUIRED_FIRST_SNAPSHOT_FIELDS = ["salePriceKrw", "productCostKrw", "shippingKrw", "extraCostKrw"] as const;
const CPA_SNAPSHOT_FIELDS = ["targetRatio", "watchRatio", "stopRatio", "note"] as const;
const CPA_REQUIRED_FIRST_SNAPSHOT_FIELDS = ["targetRatio", "watchRatio", "stopRatio"] as const;

@Injectable()
export class ProductsService {
  constructor(private readonly prisma: PrismaService) {}

  async listProducts(includeInactive = false) {
    return this.prisma.product.findMany({
      where: includeInactive ? undefined : { isActive: true },
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
      include: {
        promotionItems,
        costRules: { orderBy: [{ effectiveFrom: "desc" }, { createdAt: "desc" }, { id: "desc" }], take: 3 },
        cpaRules: { orderBy: [{ effectiveFrom: "desc" }, { createdAt: "desc" }, { id: "desc" }], take: 3 }
      }
    });
  }

  async deleteProduct(id: string, actorId?: string) {
    const product = await this.assertProduct(id);
    const [
      currentAdsetCount,
      adsetHistoryCount,
      uploadRowCount,
      dailyMetricCount,
      decisionLogCount,
      changeLogCount,
      productChangeLogCount,
      cafe24OrderLineCount,
      cafe24ProductRuleCount,
      cafe24AdCostSourceRuleCount,
      influencerCollaborationCount,
      promotionCount
    ] = await Promise.all([
      this.prisma.metaAdset.count({ where: { currentProductId: id } }),
      this.prisma.adsetProductHistory.count({ where: { productId: id } }),
      this.prisma.uploadRow.count({ where: { productId: id } }),
      this.prisma.metaAdsetDailyMetric.count({ where: { productId: id } }),
      this.prisma.decisionLog.count({ where: { productId: id } }),
      this.prisma.changeLog.count({ where: { productId: id } }),
      this.prisma.productChangeLog.count({ where: { productId: id } }),
      this.prisma.cafe24OrderLine.count({ where: { productId: id } }),
      this.prisma.cafe24ProductRule.count({ where: { productId: id } }),
      this.prisma.cafe24ProductRule.count({ where: { adCostSourceProductId: id } }),
      this.prisma.influencerCollaboration.count({ where: { productId: id } }),
      this.prisma.promotionItem.count({ where: { productId: id } })
    ]);
    const hasOperationalData =
      currentAdsetCount +
        adsetHistoryCount +
        uploadRowCount +
        dailyMetricCount +
        decisionLogCount +
        changeLogCount +
        productChangeLogCount +
        cafe24OrderLineCount +
        cafe24ProductRuleCount +
        cafe24AdCostSourceRuleCount +
        influencerCollaborationCount + promotionCount >
      0;

    if (hasOperationalData) {
      const deletedCode = `${product.code}__deleted__${Date.now()}`;
      const updated = await this.prisma.$transaction(async (tx) => {
        await this.assertCanRemove(tx, product);
        await tx.productMatchRule.updateMany({ where: { productId: id }, data: { isActive: false } });
        await tx.cafe24ProductRule.updateMany({ where: { productId: id }, data: { isActive: false } });
        await tx.cafe24CouponRule.updateMany({ where: { productId: id }, data: { isActive: false } });
        await tx.cafe24ProductRule.updateMany({ where: { adCostSourceProductId: id }, data: { adCostSourceProductId: null } });
        await tx.metaAdset.updateMany({ where: { currentProductId: id }, data: { currentProductId: null } });
        const result = await tx.product.update({
          where: { id },
          data: {
            code: deletedCode,
            isActive: false,
            sortOrder: 9999
          }
        });
        if (actorId) {
          await writeSecurityAudit(tx, {
            actorUserId: actorId,
            actorType: SecurityAuditActorType.USER,
            action: "PRODUCT_DEACTIVATED",
            targetType: "PRODUCT",
            targetId: id,
            result: SecurityAuditResult.SUCCESS,
            beforeJson: productAuditSnapshot(product),
            afterJson: productAuditSnapshot(result)
          });
        }
        return result;
      });

      return { mode: "deactivated", product: updated };
    }

    const deleted = await this.prisma.$transaction(async (tx) => {
      await this.assertCanRemove(tx, product);
      await tx.productMatchRule.deleteMany({ where: { productId: id } });
      await tx.cafe24ProductRule.deleteMany({ where: { productId: id } });
      await tx.cafe24CouponRule.deleteMany({ where: { productId: id } });
      await tx.cafe24ProductRule.updateMany({ where: { adCostSourceProductId: id }, data: { adCostSourceProductId: null } });
      await tx.productCpaRule.deleteMany({ where: { productId: id } });
      await tx.productCostRule.deleteMany({ where: { productId: id } });
      const result = await tx.product.delete({ where: { id } });
      if (actorId) {
        await writeSecurityAudit(tx, {
          actorUserId: actorId,
          actorType: SecurityAuditActorType.USER,
          action: "PRODUCT_DELETED",
          targetType: "PRODUCT",
          targetId: id,
          result: SecurityAuditResult.SUCCESS,
          beforeJson: productAuditSnapshot(product),
          afterJson: { deleted: true }
        });
      }
      return result;
    });

    return { mode: "deleted", product: deleted };
  }

  async createProduct(body: Record<string, unknown>) {
    const code = requiredString(body.code, "code");
    const name = requiredString(body.name, "name");
    return this.prisma.product.create({
      data: {
        code,
        name,
        displayName: String(body.displayName ?? name),
        sku: optionalString(body.sku),
        sortOrder: numberOrDefault(body.sortOrder, 100),
        isActive: booleanValue(body.isActive, true)
      }
    });
  }

  private async assertCanRemove(tx: Prisma.TransactionClient, product: { id: string }) {
    await this.lockProductRuleWrites(tx, "costs-and-promotions");
    if (await tx.promotionItem.findFirst({ where: { productId: product.id, promotion: { isActive: true } } })) {
      throw new BadRequestException("연결된 프로모션을 먼저 비활성화해 주세요.");
    }
  }

  async createPromotion(body: CreatePromotionDto, actorId: string) {
    const effectiveFrom = asDateOnly(body.effectiveFrom);
    const name = requiredString(body.name, "name");
    const code = requiredString(body.code, "code");
    const salePriceKrw = decimal(body.salePriceKrw, "salePriceKrw");
    const productIds = body.productIds.map(id => id.toLowerCase());
    try {
      return await this.prisma.$transaction(async tx => {
        // A component can belong to many sets. Serialize price and component writes across shared sets.
        await this.lockProductRuleWrites(tx, "costs-and-promotions");
        const bases = await tx.product.findMany({
          where: { id: { in: productIds }, isActive: true, promotionItems: { none: {} } },
          select: { id: true, name: true, costRules: true }
        });
        if (!productIds.length || bases.length !== productIds.length) {
          throw new BadRequestException("활성 상태의 일반 제품을 중복 없이 선택해 주세요.");
        }
        const items = productIds.map(id => bases.find(row => row.id === id)!);
        for (const item of items) assertNoDuplicateEffectiveDates(item.costRules, "PRODUCT_COST_RULE_DUPLICATE_DATES");
        const amounts = promotionAmounts(items.map(item => item.costRules), effectiveFrom, salePriceKrw);
        const isSet = items.length > 1;
        const pattern = body.metaKeyword?.trim() || (isSet ? items.map(item => item.name.trim()).join("+") : "");
        if (pattern.length > 512) throw new BadRequestException("Meta 키워드를 512자 이내로 입력해 주세요.");
        const patternKey = pattern ? AdsetNameNormalizer.toKey(pattern) : null;
        if (isSet && patternKey) {
          const active = await tx.productMatchRule.findMany({
            where: { isActive: true, matchType: "CONTAINS", product: { isActive: true, promotionItems: { some: {} } },
              OR: [{ validTo: null }, { validTo: { gte: effectiveFrom } }] }, select: { pattern: true }
          });
          if (active.some(rule => setKeywordKey(rule.pattern) === setKeywordKey(patternKey))) {
            throw new ConflictException("이미 사용 중인 세트 키워드입니다. 구별할 수 있는 광고 키워드를 입력해 주세요.");
          }
        }
        const product = await tx.product.create({
          data: { code, name, displayName: name,
            promotionItems: { create: productIds.map((productId, position) => ({ productId, position })) } },
          include: { promotionItems }
        });
        await tx.productCostRule.create({ data: { productId: product.id, effectiveFrom, ...amounts } });
        await syncPromotionCosts(tx, product.id, true);
        const cafe24Rule = await tx.cafe24ProductRule.create({ data: {
          productId: product.id, displayName: name, matchTarget: "PROMOTION_NUMBER",
          productNumbers: [body.cafe24ProductNo], validFrom: effectiveFrom
        } });
        const metaRule = pattern ? await tx.productMatchRule.create({ data: {
          productId: product.id, matchType: "CONTAINS", pattern, patternKey,
          priority: isSet ? -items.length : 100, validFrom: effectiveFrom, createdBy: actorId
        } }) : null;
        await writeSecurityAudit(tx, {
          actorUserId: actorId, actorType: SecurityAuditActorType.USER, action: "PRODUCT_PROMOTION_CREATED",
          targetType: "PRODUCT", targetId: product.id, result: SecurityAuditResult.SUCCESS,
          afterJson: { productIds, effectiveFrom: body.effectiveFrom, salePriceKrw: salePriceKrw.toString(),
            cafe24RuleId: cafe24Rule.id, metaRuleId: metaRule?.id ?? null }
        });
        return product;
      }, PRODUCT_RULE_TRANSACTION_OPTIONS);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw new ConflictException("이미 등록된 제품 코드 또는 프로모션 상품번호입니다.");
      }
      throw error;
    }
  }

  async updateProduct(id: string, body: Record<string, unknown>, actorId?: string) {
    const existing = await this.assertProduct(id);
    const data = {
      code: optionalString(body.code),
      name: optionalString(body.name),
      displayName: optionalString(body.displayName),
      sku: body.sku === null ? null : optionalString(body.sku),
      sortOrder: body.sortOrder === undefined ? undefined : numberOrDefault(body.sortOrder, 100),
      isActive: body.isActive === undefined ? undefined : booleanValue(body.isActive, true)
    };
    if (existing.promotionItems.length && data.isActive !== undefined && data.isActive !== existing.isActive) {
      throw new BadRequestException("프로모션은 제품 삭제 메뉴에서 매핑과 함께 비활성화해 주세요.");
    }
    if (data.isActive === false) {
      return this.prisma.$transaction(async (tx) => {
        await this.assertCanRemove(tx, existing);
        await tx.cafe24CouponRule.updateMany({
          where: { productId: id },
          data: { isActive: false }
        });
        const result = await tx.product.update({ where: { id }, data });
        if (actorId) {
          await writeSecurityAudit(tx, {
            actorUserId: actorId,
            actorType: SecurityAuditActorType.USER,
            action: "PRODUCT_DEACTIVATED",
            targetType: "PRODUCT",
            targetId: id,
            result: SecurityAuditResult.SUCCESS,
            beforeJson: productAuditSnapshot(existing),
            afterJson: productAuditSnapshot(result)
          });
        }
        return result;
      });
    }
    return this.prisma.product.update({ where: { id }, data });
  }

  listCostRules(productId?: string) {
    return this.prisma.productCostRule.findMany({
      where: productId ? { productId } : undefined,
      orderBy: [{ effectiveFrom: "desc" }, { createdAt: "desc" }, { id: "desc" }],
      include: { product: true }
    });
  }

  async createCostRule(body: Record<string, unknown>, actorId?: string) {
    const productId = requiredString(body.productId, "productId");
    return this.saveCostRuleSnapshot(productId, body, actorId);
  }

  async saveCostRuleSnapshot(productId: string, body: Record<string, unknown>, actorId?: string) {
    assertServerManagedEffectiveTo(body, "PRODUCT_COST_RULE_EFFECTIVE_TO_MANAGED");
    assertAtLeastOneField(body, COST_SNAPSHOT_FIELDS, "PRODUCT_COST_RULE_SNAPSHOT_EMPTY");
    const effectiveFrom = asDateOnly(requiredString(body.effectiveFrom, "effectiveFrom"));

    return this.prisma.$transaction(async (tx) => {
      await this.lockProductRuleWrites(tx, "costs-and-promotions");
      const product = await this.assertActiveProductWithClient(tx, productId);
      const isPromotion = product.promotionItems.length > 0;
      if (isPromotion) assertPromotionFields(body);
      const existingRules = await tx.productCostRule.findMany({
        where: { productId },
        orderBy: [{ effectiveFrom: "asc" }, { createdAt: "asc" }, { id: "asc" }]
      });
      assertNoDuplicateEffectiveDates(existingRules, "PRODUCT_COST_RULE_DUPLICATE_DATES");
      const sameDateRule = existingRules.find((rule) => sameDate(rule.effectiveFrom, effectiveFrom)) ?? null;
      const baseRule = sameDateRule ?? latestRuleAtOrBefore(existingRules, effectiveFrom);
      if (!baseRule && isPromotion) throw new BadRequestException("프로모션 시작일 이전에는 판매가를 저장할 수 없습니다.");
      if (!baseRule) {
        assertRequiredFields(body, COST_REQUIRED_FIRST_SNAPSHOT_FIELDS, "PRODUCT_COST_RULE_BASE_REQUIRED");
      }

      const salePriceKrw = hasProvidedField(body, "salePriceKrw")
        ? decimal(body.salePriceKrw, "salePriceKrw")
        : baseRule!.salePriceKrw;
      const snapshot = {
        isInherited: false,
        salePriceKrw,
        vatKrw: hasProvidedField(body, "salePriceKrw") || !baseRule ? salePriceKrw.mul(0.1) : baseRule.vatKrw,
        productCostKrw: hasProvidedField(body, "productCostKrw")
          ? decimal(body.productCostKrw, "productCostKrw")
          : baseRule!.productCostKrw,
        shippingKrw: hasProvidedField(body, "shippingKrw")
          ? decimal(body.shippingKrw, "shippingKrw")
          : baseRule!.shippingKrw,
        extraCostKrw: hasProvidedField(body, "extraCostKrw")
          ? decimal(body.extraCostKrw, "extraCostKrw")
          : baseRule!.extraCostKrw,
        fxRateKrwPerUsd: baseRule?.fxRateKrwPerUsd ?? await this.resolveLegacyFxRate(body.fxRateKrwPerUsd, tx),
        effectiveFrom,
        effectiveTo: null,
        note: hasProvidedField(body, "note") ? nullableString(body.note) : baseRule?.note ?? null
      };
      const saved = sameDateRule
        ? await tx.productCostRule.update({ where: { id: sameDateRule.id }, data: snapshot })
        : await tx.productCostRule.create({ data: { productId, ...snapshot } });
      await this.normalizeCostRuleRanges(tx, productId);
      await syncPromotionCosts(tx, productId, isPromotion);
      const result = await this.costRuleWriteResult(
        tx,
        productId,
        saved.id,
        sameDateRule ? "UPDATED_SAME_DATE" : "CREATED"
      );
      if (actorId) {
        await writeSecurityAudit(tx, {
          actorUserId: actorId,
          actorType: SecurityAuditActorType.USER,
          action: sameDateRule ? "PRODUCT_COST_RULE_UPDATED" : "PRODUCT_COST_RULE_CREATED",
          targetType: "PRODUCT_COST_RULE",
          targetId: result.rule.id,
          result: SecurityAuditResult.SUCCESS,
          beforeJson: sameDateRule ? productCostRuleAuditSnapshot(sameDateRule) : undefined,
          afterJson: productCostRuleAuditSnapshot(result.rule)
        });
      }
      return result;
    }, PRODUCT_RULE_TRANSACTION_OPTIONS);
  }

  async correctCostRule(
    productId: string,
    ruleId: string,
    body: Record<string, unknown>,
    actorId?: string
  ) {
    assertServerManagedEffectiveTo(body, "PRODUCT_COST_RULE_EFFECTIVE_TO_MANAGED");
    assertAtLeastOneField(
      body,
      ["salePriceKrw", "productCostKrw", "shippingKrw", "extraCostKrw", "fxRateKrwPerUsd", "effectiveFrom", "note"],
      "PRODUCT_COST_RULE_CORRECTION_EMPTY"
    );

    return this.prisma.$transaction(async (tx) => {
      await this.lockProductRuleWrites(tx, "costs-and-promotions");
      const product = await this.assertProductWithClient(tx, productId);
      const isPromotion = product.promotionItems.length > 0;
      const existing = await tx.productCostRule.findUnique({ where: { id: ruleId } });
      if (!existing) {
        throw new NotFoundException({ code: "PRODUCT_COST_RULE_NOT_FOUND", message: "원가 규칙을 찾을 수 없습니다." });
      }
      if (existing.productId !== productId) {
        throw new BadRequestException({
          code: "PRODUCT_COST_RULE_PRODUCT_MISMATCH",
          message: "다른 제품의 원가 이력은 정정할 수 없습니다."
        });
      }

      const effectiveFrom = hasProvidedField(body, "effectiveFrom")
        ? asDateOnly(requiredString(body.effectiveFrom, "effectiveFrom"))
        : existing.effectiveFrom;
      if (isPromotion) {
        assertPromotionFields(body);
        if (!product.isActive || existing.isInherited || !sameDate(effectiveFrom, existing.effectiveFrom)) {
          throw new BadRequestException("활성 프로모션에서 직접 지정한 날짜의 판매가와 메모만 정정할 수 있습니다.");
        }
      }
      const collision = await tx.productCostRule.findFirst({
        where: { productId, effectiveFrom, NOT: { id: ruleId } },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }]
      });
      if (collision) {
        throw new BadRequestException({
          code: "PRODUCT_COST_RULE_DATE_EXISTS",
          message: "같은 적용 시작일의 원가 이력이 이미 있습니다. 해당 이력을 정정해주세요."
        });
      }

      const salePriceKrw = hasProvidedField(body, "salePriceKrw") ? decimal(body.salePriceKrw, "salePriceKrw") : undefined;
      await tx.productCostRule.update({
        where: { id: ruleId },
        data: {
          salePriceKrw,
          vatKrw: salePriceKrw?.mul(0.1),
          productCostKrw: decimalIfPresent(body, "productCostKrw"),
          shippingKrw: decimalIfPresent(body, "shippingKrw"),
          extraCostKrw: decimalIfPresent(body, "extraCostKrw"),
          fxRateKrwPerUsd: decimalIfPresent(body, "fxRateKrwPerUsd"),
          effectiveFrom: hasProvidedField(body, "effectiveFrom") ? effectiveFrom : undefined,
          note: hasProvidedField(body, "note") ? nullableString(body.note) : undefined
        }
      });
      await this.normalizeCostRuleRanges(tx, productId);
      await syncPromotionCosts(tx, productId, isPromotion);
      const result = await this.costRuleWriteResult(tx, productId, ruleId, "CORRECTED");
      if (actorId) {
        await writeSecurityAudit(tx, {
          actorUserId: actorId,
          actorType: SecurityAuditActorType.USER,
          action: "PRODUCT_COST_RULE_CORRECTED",
          targetType: "PRODUCT_COST_RULE",
          targetId: ruleId,
          result: SecurityAuditResult.SUCCESS,
          beforeJson: productCostRuleAuditSnapshot(existing),
          afterJson: productCostRuleAuditSnapshot(result.rule)
        });
      }
      return result;
    }, PRODUCT_RULE_TRANSACTION_OPTIONS);
  }

  listCpaRules(productId?: string) {
    return this.prisma.productCpaRule.findMany({
      where: productId ? { productId } : undefined,
      orderBy: [{ effectiveFrom: "desc" }, { createdAt: "desc" }, { id: "desc" }],
      include: { product: true }
    });
  }

  async createCpaRule(body: Record<string, unknown>, actorId?: string) {
    const productId = requiredString(body.productId, "productId");
    return this.saveCpaRuleSnapshot(productId, body, actorId);
  }

  async saveCpaRuleSnapshot(productId: string, body: Record<string, unknown>, actorId?: string) {
    assertServerManagedEffectiveTo(body, "PRODUCT_CPA_RULE_EFFECTIVE_TO_MANAGED");
    assertAtLeastOneField(body, CPA_SNAPSHOT_FIELDS, "PRODUCT_CPA_RULE_SNAPSHOT_EMPTY");
    const effectiveFrom = asDateOnly(requiredString(body.effectiveFrom, "effectiveFrom"));

    return this.prisma.$transaction(async (tx) => {
      await this.assertActiveProductWithClient(tx, productId);
      await this.lockProductRuleWrites(tx, productId);
      const existingRules = await tx.productCpaRule.findMany({
        where: { productId },
        orderBy: [{ effectiveFrom: "asc" }, { createdAt: "asc" }, { id: "asc" }]
      });
      assertNoDuplicateEffectiveDates(existingRules, "PRODUCT_CPA_RULE_DUPLICATE_DATES");
      const sameDateRule = existingRules.find((rule) => sameDate(rule.effectiveFrom, effectiveFrom)) ?? null;
      const baseRule = sameDateRule ?? latestRuleAtOrBefore(existingRules, effectiveFrom);
      if (!baseRule) {
        assertRequiredFields(body, CPA_REQUIRED_FIRST_SNAPSHOT_FIELDS, "PRODUCT_CPA_RULE_BASE_REQUIRED");
      }

      const snapshot = {
        targetRatio: hasProvidedField(body, "targetRatio") ? decimal(body.targetRatio, "targetRatio") : baseRule!.targetRatio,
        watchRatio: hasProvidedField(body, "watchRatio") ? decimal(body.watchRatio, "watchRatio") : baseRule!.watchRatio,
        stopRatio: hasProvidedField(body, "stopRatio") ? decimal(body.stopRatio, "stopRatio") : baseRule!.stopRatio,
        effectiveFrom,
        effectiveTo: null,
        note: hasProvidedField(body, "note") ? nullableString(body.note) : baseRule?.note ?? null
      };
      const saved = sameDateRule
        ? await tx.productCpaRule.update({ where: { id: sameDateRule.id }, data: snapshot })
        : await tx.productCpaRule.create({ data: { productId, ...snapshot } });
      await this.normalizeCpaRuleRanges(tx, productId);
      const result = await this.cpaRuleWriteResult(
        tx,
        productId,
        saved.id,
        sameDateRule ? "UPDATED_SAME_DATE" : "CREATED"
      );
      if (actorId) {
        await writeSecurityAudit(tx, {
          actorUserId: actorId,
          actorType: SecurityAuditActorType.USER,
          action: sameDateRule ? "PRODUCT_CPA_RULE_UPDATED" : "PRODUCT_CPA_RULE_CREATED",
          targetType: "PRODUCT_CPA_RULE",
          targetId: result.rule.id,
          result: SecurityAuditResult.SUCCESS,
          beforeJson: sameDateRule ? productCpaRuleAuditSnapshot(sameDateRule) : undefined,
          afterJson: productCpaRuleAuditSnapshot(result.rule)
        });
      }
      return result;
    }, PRODUCT_RULE_TRANSACTION_OPTIONS);
  }

  async correctCpaRule(
    productId: string,
    ruleId: string,
    body: Record<string, unknown>,
    actorId?: string
  ) {
    assertServerManagedEffectiveTo(body, "PRODUCT_CPA_RULE_EFFECTIVE_TO_MANAGED");
    assertAtLeastOneField(
      body,
      ["targetRatio", "watchRatio", "stopRatio", "effectiveFrom", "note"],
      "PRODUCT_CPA_RULE_CORRECTION_EMPTY"
    );

    return this.prisma.$transaction(async (tx) => {
      await this.assertProductWithClient(tx, productId);
      await this.lockProductRuleWrites(tx, productId);
      const existing = await tx.productCpaRule.findUnique({ where: { id: ruleId } });
      if (!existing) {
        throw new NotFoundException({ code: "PRODUCT_CPA_RULE_NOT_FOUND", message: "CPA 규칙을 찾을 수 없습니다." });
      }
      if (existing.productId !== productId) {
        throw new BadRequestException({
          code: "PRODUCT_CPA_RULE_PRODUCT_MISMATCH",
          message: "다른 제품의 CPA 이력은 정정할 수 없습니다."
        });
      }

      const effectiveFrom = hasProvidedField(body, "effectiveFrom")
        ? asDateOnly(requiredString(body.effectiveFrom, "effectiveFrom"))
        : existing.effectiveFrom;
      const collision = await tx.productCpaRule.findFirst({
        where: { productId, effectiveFrom, NOT: { id: ruleId } },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }]
      });
      if (collision) {
        throw new BadRequestException({
          code: "PRODUCT_CPA_RULE_DATE_EXISTS",
          message: "같은 적용 시작일의 CPA 이력이 이미 있습니다. 해당 이력을 정정해주세요."
        });
      }

      await tx.productCpaRule.update({
        where: { id: ruleId },
        data: {
          targetRatio: decimalIfPresent(body, "targetRatio"),
          watchRatio: decimalIfPresent(body, "watchRatio"),
          stopRatio: decimalIfPresent(body, "stopRatio"),
          effectiveFrom: hasProvidedField(body, "effectiveFrom") ? effectiveFrom : undefined,
          note: hasProvidedField(body, "note") ? nullableString(body.note) : undefined
        }
      });
      await this.normalizeCpaRuleRanges(tx, productId);
      const result = await this.cpaRuleWriteResult(tx, productId, ruleId, "CORRECTED");
      if (actorId) {
        await writeSecurityAudit(tx, {
          actorUserId: actorId,
          actorType: SecurityAuditActorType.USER,
          action: "PRODUCT_CPA_RULE_CORRECTED",
          targetType: "PRODUCT_CPA_RULE",
          targetId: ruleId,
          result: SecurityAuditResult.SUCCESS,
          beforeJson: productCpaRuleAuditSnapshot(existing),
          afterJson: productCpaRuleAuditSnapshot(result.rule)
        });
      }
      return result;
    }, PRODUCT_RULE_TRANSACTION_OPTIONS);
  }

  async productRuleDuplicateDiagnostics() {
    const [costRules, cpaRules] = await Promise.all([
      this.prisma.productCostRule.findMany({
        orderBy: [{ productId: "asc" }, { effectiveFrom: "asc" }, { createdAt: "desc" }, { id: "desc" }]
      }),
      this.prisma.productCpaRule.findMany({
        orderBy: [{ productId: "asc" }, { effectiveFrom: "asc" }, { createdAt: "desc" }, { id: "desc" }]
      })
    ]);
    return {
      dryRun: true,
      costRules: duplicateRuleDiagnostics(costRules, [
        "salePriceKrw", "vatKrw", "productCostKrw", "shippingKrw", "extraCostKrw", "fxRateKrwPerUsd", "effectiveTo", "note"
      ]),
      cpaRules: duplicateRuleDiagnostics(cpaRules, ["targetRatio", "watchRatio", "stopRatio", "effectiveTo", "note"])
    };
  }

  listSettings() {
    return this.prisma.appSetting.findMany({ orderBy: { key: "asc" } });
  }

  async updateSetting(key: string, body: { valueJson?: unknown; description?: string }, actorId: string) {
    if (body.valueJson === undefined) {
      throw new BadRequestException({ code: "VALUE_REQUIRED", message: "valueJson 값이 필요합니다." });
    }
    return this.prisma.$transaction(async (tx) => {
      const before = await tx.appSetting.findUnique({ where: { key } });
      const updated = await tx.appSetting.upsert({
        where: { key },
        update: { valueJson: body.valueJson as Prisma.InputJsonValue, description: body.description, updatedBy: actorId },
        create: { key, valueJson: body.valueJson as Prisma.InputJsonValue, description: body.description, updatedBy: actorId }
      });
      await writeSecurityAudit(tx, {
        actorUserId: actorId,
        actorType: SecurityAuditActorType.USER,
        action: "APP_SETTING_CHANGED",
        targetType: "APP_SETTING",
        targetId: key,
        result: SecurityAuditResult.SUCCESS,
        beforeJson: { exists: Boolean(before) },
        afterJson: {
          exists: true,
          valueChanged: true,
          descriptionChanged: before?.description !== updated.description
        }
      });
      return updated;
    });
  }

  updateCoupangManualPurchaseVendorFee(body: UpdateCoupangManualPurchaseVendorFeeDto, actorId: string) {
    return this.updateSetting(
      COUPANG_MANUAL_PURCHASE_VENDOR_FEE_SETTING_KEY,
      {
        valueJson: body.valueJson,
        description: COUPANG_MANUAL_PURCHASE_VENDOR_FEE_DESCRIPTION
      },
      actorId
    );
  }

  async assertProduct(id: string) {
    const product = await this.prisma.product.findUnique({ where: { id }, include: { promotionItems } });
    if (!product) {
      throw new NotFoundException({ code: "PRODUCT_NOT_FOUND", message: "제품을 찾을 수 없습니다." });
    }
    return product;
  }

  private async assertProductWithClient(client: Pick<Prisma.TransactionClient, "product">, id: string) {
    const product = await client.product.findUnique({ where: { id }, include: { promotionItems } });
    if (!product) {
      throw new NotFoundException({ code: "PRODUCT_NOT_FOUND", message: "제품을 찾을 수 없습니다." });
    }
    return product;
  }

  private async assertActiveProductWithClient(client: Pick<Prisma.TransactionClient, "product">, id: string) {
    const product = await this.assertProductWithClient(client, id);
    if (!product.isActive) {
      throw new BadRequestException({
        code: "PRODUCT_INACTIVE",
        message: "비활성 제품에는 새 규칙 이력을 저장할 수 없습니다."
      });
    }
    return product;
  }

  private async lockProductRuleWrites(tx: Prisma.TransactionClient, productId: string) {
    await tx.$queryRaw(Prisma.sql`
      SELECT pg_advisory_xact_lock(
        hashtextextended(${`meta-product-rule:${productId}`}, 0)
      )::text AS lock_result
    `);
  }

  private async normalizeCostRuleRanges(tx: Prisma.TransactionClient, productId: string) {
    const rules = await tx.productCostRule.findMany({
      where: { productId },
      orderBy: [{ effectiveFrom: "asc" }, { createdAt: "asc" }, { id: "asc" }]
    });
    assertNoDuplicateEffectiveDates(rules, "PRODUCT_COST_RULE_DUPLICATE_DATES");
    for (let index = 0; index < rules.length; index += 1) {
      const effectiveTo = rules[index + 1] ? previousUtcDate(rules[index + 1].effectiveFrom) : null;
      if (dateValuesDiffer(rules[index].effectiveTo, effectiveTo)) {
        await tx.productCostRule.update({ where: { id: rules[index].id }, data: { effectiveTo } });
      }
    }
  }

  private async normalizeCpaRuleRanges(tx: Prisma.TransactionClient, productId: string) {
    const rules = await tx.productCpaRule.findMany({
      where: { productId },
      orderBy: [{ effectiveFrom: "asc" }, { createdAt: "asc" }, { id: "asc" }]
    });
    assertNoDuplicateEffectiveDates(rules, "PRODUCT_CPA_RULE_DUPLICATE_DATES");
    for (let index = 0; index < rules.length; index += 1) {
      const effectiveTo = rules[index + 1] ? previousUtcDate(rules[index + 1].effectiveFrom) : null;
      if (dateValuesDiffer(rules[index].effectiveTo, effectiveTo)) {
        await tx.productCpaRule.update({ where: { id: rules[index].id }, data: { effectiveTo } });
      }
    }
  }

  private async costRuleWriteResult(
    tx: Prisma.TransactionClient,
    productId: string,
    ruleId: string,
    operation: "CREATED" | "UPDATED_SAME_DATE" | "CORRECTED"
  ) {
    const rules = await tx.productCostRule.findMany({
      where: { productId },
      orderBy: [{ effectiveFrom: "asc" }, { createdAt: "asc" }, { id: "asc" }]
    });
    const index = rules.findIndex((rule) => rule.id === ruleId);
    const rule = rules[index];
    if (!rule) {
      throw new NotFoundException({ code: "PRODUCT_COST_RULE_NOT_FOUND", message: "저장된 원가 규칙을 찾을 수 없습니다." });
    }
    return ruleWriteResult(operation, rule, rules[index - 1] ?? null, rules[index + 1] ?? null);
  }

  private async cpaRuleWriteResult(
    tx: Prisma.TransactionClient,
    productId: string,
    ruleId: string,
    operation: "CREATED" | "UPDATED_SAME_DATE" | "CORRECTED"
  ) {
    const rules = await tx.productCpaRule.findMany({
      where: { productId },
      orderBy: [{ effectiveFrom: "asc" }, { createdAt: "asc" }, { id: "asc" }]
    });
    const index = rules.findIndex((rule) => rule.id === ruleId);
    const rule = rules[index];
    if (!rule) {
      throw new NotFoundException({ code: "PRODUCT_CPA_RULE_NOT_FOUND", message: "저장된 CPA 규칙을 찾을 수 없습니다." });
    }
    return ruleWriteResult(operation, rule, rules[index - 1] ?? null, rules[index + 1] ?? null);
  }

  private async resolveLegacyFxRate(
    value: unknown,
    client: Pick<Prisma.TransactionClient, "exchangeRate"> | PrismaService = this.prisma
  ) {
    if (value !== undefined && value !== null && String(value).trim() !== "") {
      return decimal(value, "fxRateKrwPerUsd");
    }

    const latestRate = await client.exchangeRate.findFirst({
      where: { baseCurrency: "USD", quoteCurrency: "KRW", provider: "KOREA_EXIM" },
      orderBy: [{ sourceDate: "desc" }, { rateDate: "desc" }]
    });
    return latestRate?.rate ?? new Prisma.Decimal(0);
  }
}

function setKeywordKey(pattern: string) {
  return AdsetNameNormalizer.toKey(pattern).split("+").map(term => term.trim()).sort().join("+");
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new BadRequestException({ code: "FIELD_REQUIRED", message: `${field} 값이 필요합니다.` });
  }
  return value.trim();
}

function optionalString(value: unknown): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return undefined;
  }
  const text = String(value).trim();
  return text ? text : undefined;
}

function nullableString(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return String(value).trim() || null;
}

function decimalIfPresent(body: Record<string, unknown>, field: string): Prisma.Decimal | undefined {
  return hasProvidedField(body, field) ? decimal(body[field], field) : undefined;
}

function hasProvidedField(body: Record<string, unknown>, field: string) {
  // ES2022 DTO instances own optional fields even when the request omitted them.
  // Keep explicit null values so numeric validation and note clearing still apply.
  return Object.prototype.hasOwnProperty.call(body, field) && body[field] !== undefined;
}

function assertServerManagedEffectiveTo(body: Record<string, unknown>, code: string) {
  if (hasProvidedField(body, "effectiveTo")) {
    throw new BadRequestException({
      code,
      message: "effectiveTo는 다음 규칙의 시작일을 기준으로 서버가 자동 계산합니다."
    });
  }
}

function assertAtLeastOneField(
  body: Record<string, unknown>,
  fields: readonly string[],
  code: string
) {
  if (!fields.some((field) => hasProvidedField(body, field))) {
    throw new BadRequestException({ code, message: "저장할 규칙 값을 하나 이상 입력해주세요." });
  }
}

function assertRequiredFields(
  body: Record<string, unknown>,
  fields: readonly string[],
  code: string
) {
  const missingFields = fields.filter((field) => !hasProvidedField(body, field));
  if (missingFields.length > 0) {
    throw new BadRequestException({
      code,
      message: `기준 규칙이 없는 첫 저장에는 ${missingFields.join(", ")} 값이 필요합니다.`,
      missingFields
    });
  }
}

function sameDate(left: Date, right: Date) {
  return left.getTime() === right.getTime();
}

function latestRuleAtOrBefore<T extends { id: string; effectiveFrom: Date; createdAt: Date }>(
  rules: readonly T[],
  date: Date
): T | null {
  return (
    rules
      .filter((rule) => rule.effectiveFrom <= date)
      .sort((left, right) =>
        right.effectiveFrom.getTime() - left.effectiveFrom.getTime() ||
        right.createdAt.getTime() - left.createdAt.getTime() ||
        right.id.localeCompare(left.id)
      )[0] ?? null
  );
}

function assertNoDuplicateEffectiveDates<T extends { effectiveFrom: Date }>(rules: readonly T[], code: string) {
  const counts = new Map<string, number>();
  for (const rule of rules) {
    const date = formatDateOnly(rule.effectiveFrom);
    counts.set(date, (counts.get(date) ?? 0) + 1);
  }
  const duplicateDates = [...counts.entries()].filter(([, count]) => count > 1).map(([date]) => date);
  if (duplicateDates.length > 0) {
    throw new BadRequestException({
      code,
      message: "같은 적용 시작일의 기존 중복 규칙이 있어 저장을 중단했습니다. 중복 진단 결과를 먼저 확인해주세요.",
      duplicateDates
    });
  }
}

function ruleWriteResult<
  T extends { effectiveFrom: Date; effectiveTo: Date | null },
  O extends "CREATED" | "UPDATED_SAME_DATE" | "CORRECTED"
>(operation: O, rule: T, previousRule: T | null, nextRule: T | null) {
  return {
    operation,
    rule,
    effectiveFrom: formatDateOnly(rule.effectiveFrom),
    effectiveTo: rule.effectiveTo ? formatDateOnly(rule.effectiveTo) : null,
    previousRuleEffectiveTo: previousRule?.effectiveTo ? formatDateOnly(previousRule.effectiveTo) : null,
    nextRuleEffectiveFrom: nextRule ? formatDateOnly(nextRule.effectiveFrom) : null
  };
}

function duplicateRuleDiagnostics<
  T extends { id: string; productId: string; effectiveFrom: Date; createdAt: Date }
>(rules: readonly T[], valueFields: readonly string[]) {
  const grouped = new Map<string, T[]>();
  for (const rule of rules) {
    const key = `${rule.productId}:${formatDateOnly(rule.effectiveFrom)}`;
    grouped.set(key, [...(grouped.get(key) ?? []), rule]);
  }
  const groups = [...grouped.values()]
    .filter((group) => group.length > 1)
    .map((group) => {
      const ordered = [...group].sort((left, right) =>
        right.createdAt.getTime() - left.createdAt.getTime() || right.id.localeCompare(left.id)
      );
      const fingerprints = ordered.map((rule) => ruleValueFingerprint(rule, valueFields));
      return {
        productId: ordered[0].productId,
        effectiveFrom: formatDateOnly(ordered[0].effectiveFrom),
        rowCount: ordered.length,
        keepCandidateId: ordered[0].id,
        duplicateRuleIds: ordered.slice(1).map((rule) => rule.id),
        identicalValues: fingerprints.every((fingerprint) => fingerprint === fingerprints[0]),
        candidates: ordered.map((rule) => ({ id: rule.id, createdAt: rule.createdAt.toISOString() }))
      };
    });
  return {
    duplicateGroupCount: groups.length,
    duplicateRowCount: groups.reduce((sum, group) => sum + group.rowCount, 0),
    groups
  };
}

function ruleValueFingerprint(rule: object, fields: readonly string[]) {
  const record = rule as Record<string, unknown>;
  return JSON.stringify(fields.map((field) => serializableRuleValue(record[field])));
}

function serializableRuleValue(value: unknown): unknown {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (value && typeof value === "object" && "toString" in value) {
    return String(value);
  }
  return value ?? null;
}

function productAuditSnapshot(product: {
  id: string;
  code: string;
  name: string;
  isActive: boolean;
}) {
  return {
    id: product.id,
    code: product.code,
    name: product.name,
    isActive: product.isActive
  } satisfies Prisma.InputJsonObject;
}

function productCostRuleAuditSnapshot(rule: {
  id: string;
  productId: string;
  salePriceKrw: Prisma.Decimal;
  vatKrw: Prisma.Decimal;
  productCostKrw: Prisma.Decimal;
  shippingKrw: Prisma.Decimal;
  extraCostKrw: Prisma.Decimal;
  fxRateKrwPerUsd: Prisma.Decimal;
  effectiveFrom: Date;
  effectiveTo: Date | null;
}) {
  return {
    id: rule.id,
    productId: rule.productId,
    salePriceKrw: String(rule.salePriceKrw),
    vatKrw: String(rule.vatKrw),
    productCostKrw: String(rule.productCostKrw),
    shippingKrw: String(rule.shippingKrw),
    extraCostKrw: String(rule.extraCostKrw),
    fxRateKrwPerUsd: String(rule.fxRateKrwPerUsd),
    effectiveFrom: formatDateOnly(rule.effectiveFrom),
    effectiveTo: rule.effectiveTo ? formatDateOnly(rule.effectiveTo) : null
  } satisfies Prisma.InputJsonObject;
}

function productCpaRuleAuditSnapshot(rule: {
  id: string;
  productId: string;
  targetRatio: Prisma.Decimal;
  watchRatio: Prisma.Decimal;
  stopRatio: Prisma.Decimal;
  effectiveFrom: Date;
  effectiveTo: Date | null;
}) {
  return {
    id: rule.id,
    productId: rule.productId,
    targetRatio: String(rule.targetRatio),
    watchRatio: String(rule.watchRatio),
    stopRatio: String(rule.stopRatio),
    effectiveFrom: formatDateOnly(rule.effectiveFrom),
    effectiveTo: rule.effectiveTo ? formatDateOnly(rule.effectiveTo) : null
  } satisfies Prisma.InputJsonObject;
}

function numberOrDefault(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function booleanValue(value: unknown, fallback: boolean): boolean {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "boolean") {
    throw new BadRequestException({
      code: "INVALID_BOOLEAN",
      message: "isActive must be a boolean."
    });
  }
  return value;
}

function decimal(value: unknown, field: string): Prisma.Decimal {
  if (value === null || value === undefined || typeof value === "boolean" || String(value).trim() === "") {
    throw new BadRequestException({ code: "INVALID_NUMBER", message: `${field} 숫자 값이 올바르지 않습니다.` });
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new BadRequestException({ code: "INVALID_NUMBER", message: `${field} 숫자 값이 올바르지 않습니다.` });
  }
  return new Prisma.Decimal(parsed);
}

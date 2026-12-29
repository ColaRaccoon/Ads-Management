import { formatDateOnly } from "./date-number";
import { ParsedCafe24OrderRow } from "./cafe24-csv";

export type Cafe24RuleInput = {
  id: string;
  productId: string;
  displayName?: string | null;
  productNumbers: string[];
  productNameAliases: string[];
  matchTarget?: string;
  productNameIncludeKeywords?: string[];
  productNameExcludeKeywords?: string[];
  optionIncludeKeywords: string[];
  optionExcludeKeywords: string[];
  priority: number;
  validFrom?: string | Date | null;
  validTo?: string | Date | null;
  isActive?: boolean;
  adCostSourceProductId?: string | null;
  roasGroup?: string | null;
};

export type Cafe24MatchResult = {
  productId: string | null;
  source: "RULE" | "UNMATCHED";
  matchRuleId: string | null;
  reason: "MATCHED" | "NO_MATCH" | "AMBIGUOUS_MATCH";
  candidates: string[];
};

export class Cafe24ProductMatcher {
  match(row: Cafe24MatchRow, rules: Cafe24RuleInput[]): Cafe24MatchResult {
    const orderedRules = rules
      .filter((rule) => rule.isActive !== false)
      .filter((rule) => isRuleEffective(rule, row.orderDate))
      .sort((a, b) => a.priority - b.priority || ruleLabel(a).localeCompare(ruleLabel(b)));

    const candidates = orderedRules.filter((rule) => matchesRule(row, rule));
    const promotions = candidates.filter((rule) => rule.matchTarget === "PROMOTION_NUMBER");
    const matches = promotions.length ? promotions : candidates;
    if (matches.length === 0) {
      return unmatched("NO_MATCH", []);
    }
    if (matches.length > 1) {
      return unmatched("AMBIGUOUS_MATCH", matches.map(ruleLabel));
    }

    const match = matches[0];
    return {
      productId: match.productId,
      source: "RULE",
      matchRuleId: match.id,
      reason: "MATCHED",
      candidates: [ruleLabel(match)]
    };
  }
}

export function matchesRule(
  row: Cafe24MatchRow,
  rule: Cafe24RuleInput
) {
  const productNo = normalizeProductNo(row.productNo);
  if (rule.matchTarget === "PROMOTION_NUMBER") {
    return /^[0-9]{1,64}$/.test(productNo) && rule.productNumbers.length === 1 && rule.productNumbers[0] === productNo;
  }
  const productName = normalizeCafe24Text(row.productName);
  const separate = rule.matchTarget === "SEPARATE";
  if (rule.matchTarget && !["SEPARATE", "LEGACY_COMBINED"].includes(rule.matchTarget)) return false;
  // Never infer an original option by splitting the combined display text.
  if (separate && row.optionValue == null) return false;
  const optionName = normalizeCafe24Text(separate ? row.optionValue : row.optionName);

  const productNumbers = uniqueNormalized(rule.productNumbers, normalizeProductNo);
  if (productNumbers.length > 0 && !productNumbers.includes(productNo)) {
    return false;
  }

  const aliases = uniqueNormalized(rule.productNameAliases, normalizeCafe24Text);
  if (aliases.length > 0 && aliases.every((alias) => !productName.includes(alias) && (separate || !optionName.includes(alias)))) {
    return false;
  }

  const productInclude = uniqueNormalized(rule.productNameIncludeKeywords ?? [], normalizeCafe24Text);
  const productExclude = uniqueNormalized(rule.productNameExcludeKeywords ?? [], normalizeCafe24Text);
  if (productInclude.some((keyword) => !productName.includes(keyword)) ||
      productExclude.some((keyword) => productName.includes(keyword))) return false;

  const includeKeywords = uniqueNormalized(rule.optionIncludeKeywords, normalizeCafe24Text);
  if (includeKeywords.length > 0 && includeKeywords.some((keyword) => !optionName.includes(keyword))) {
    return false;
  }

  const excludeKeywords = uniqueNormalized(rule.optionExcludeKeywords, normalizeCafe24Text);
  if (excludeKeywords.some((keyword) => optionName.includes(keyword))) {
    return false;
  }

  return true;
}

export function normalizeCafe24Text(value: string | null | undefined) {
  return String(value ?? "")
    .split(/\s+/)
    .join("")
    .toLowerCase();
}

type Cafe24MatchRow = Pick<ParsedCafe24OrderRow, "productNo" | "productName" | "optionName" | "orderDate"> & {
  optionValue?: string | null;
};

export function normalizeProductNo(value: string | number | null | undefined) {
  const text = String(value ?? "").trim();
  return text.endsWith(".0") ? text.slice(0, -2) : text;
}

function isRuleEffective(rule: Cafe24RuleInput, orderDate: Date | null) {
  if (!orderDate) {
    return true;
  }
  const dateKey = formatDateOnly(orderDate);
  const validFrom = dateKeyOrNull(rule.validFrom);
  const validTo = dateKeyOrNull(rule.validTo);
  return (!validFrom || validFrom <= dateKey) && (!validTo || validTo >= dateKey);
}

function dateKeyOrNull(value: string | Date | null | undefined) {
  if (!value) {
    return null;
  }
  return value instanceof Date ? formatDateOnly(value) : value.slice(0, 10);
}

function uniqueNormalized(values: string[], normalize: (value: string) => string) {
  return Array.from(new Set(values.map((value) => normalize(value)).filter(Boolean)));
}

function ruleLabel(rule: Cafe24RuleInput) {
  return rule.displayName?.trim() || rule.id;
}

function unmatched(reason: Cafe24MatchResult["reason"], candidates: string[]): Cafe24MatchResult {
  return {
    productId: null,
    source: "UNMATCHED",
    matchRuleId: null,
    reason,
    candidates
  };
}

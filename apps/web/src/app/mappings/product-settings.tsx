import { ChevronDown, History, Plus, Search, SlidersHorizontal, Trash2, X } from "lucide-react";
import type { FormEvent } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiDelete, apiGet, apiPatch, apiPost } from "@/lib/api";
import { DataTable } from "@/components/data-table";
import { money } from "@/lib/date-range";
import { koreaTodayDateInput } from "@/lib/korea-date";
import {
  currentMetaProductCostRuleMap,
  currentMetaProductRuleMap,
  META_PRODUCT_RULE_DEPENDENT_QUERY_KEYS,
  metaProductCostCorrectionPath,
  metaProductCostRulePayload,
  metaProductCostSnapshotPath,
  metaProductCpaCorrectionPath,
  metaProductCpaRulePayload,
  metaProductCpaSnapshotPath,
  metaProductRuleHistory,
  previewMetaProductRuleHistory,
  type MetaProductCostRule,
  type MetaProductEffectiveRule
} from "@/lib/meta-product-cost";
import { useCan } from "@/features/auth/use-auth";
import { Field } from "./field";
import { PromotionForm, promotionVat } from "./promotion-form";

export type ProductRow = {
  id: string;
  code: string;
  name: string;
  displayName?: string | null;
  sku?: string | null;
  promotionItems?: Array<{ productId: string }>;
  isActive?: boolean;
};

type MetaProductCpaRule = MetaProductEffectiveRule & {
  targetRatio: number | string;
  watchRatio: number | string;
  stopRatio: number | string;
};

type Mapping = { productId?: string; isActive?: boolean };

function countActive(rules?: Mapping[]) {
  const counts = new Map<string, number>();
  for (const { productId, isActive } of rules ?? []) {
    if (productId && isActive !== false) counts.set(productId, (counts.get(productId) ?? 0) + 1);
  }
  return counts;
}

export function ProductSettings({
  products, loading, selectedProductId, onSelect, metaRules, cafeRules
}: {
  products: ProductRow[];
  loading: boolean;
  selectedProductId: string;
  onSelect: (id: string) => void;
  metaRules?: Mapping[];
  cafeRules?: Mapping[];
}) {
  const canManageProducts = useCan("products.manage");
  const canManageMappings = useCan("mappings.manage");
  const queryClient = useQueryClient();
  const tableRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLDivElement>(null);
  const [search, setSearch] = useState("");
  const [unconfiguredOnly, setUnconfiguredOnly] = useState(false);
  const [adding, setAdding] = useState(false);
  const [promoting, setPromoting] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [showCpa, setShowCpa] = useState(false);
  const [correctingCostRuleId, setCorrectingCostRuleId] = useState<string | null>(null);
  const [correctingCpaRuleId, setCorrectingCpaRuleId] = useState<string | null>(null);
  const costRules = useQuery({
    queryKey: ["product-cost-rules"],
    queryFn: () => apiGet<MetaProductCostRule[]>("/product-cost-rules")
  });
  const cpaRules = useQuery({
    queryKey: ["product-cpa-rules"],
    queryFn: () => apiGet<MetaProductCpaRule[]>("/product-cpa-rules")
  });
  const onCreated = (product: ProductRow) => {
    queryClient.setQueryData<ProductRow[]>(["products"], (rows = []) =>
      [product, ...rows.filter(row => row.id !== product.id)]
    );
    setSearch("");
    setUnconfiguredOnly(false);
    setAdding(false);
    setPromoting(false);
    selectProduct(product.id);
    const keys = product.promotionItems?.length
      ? ["products", "product-rules", "cafe24-rules", "product-cost-rules", "product-cpa-rules"]
      : ["products"];
    return Promise.all(keys.map(key => queryClient.invalidateQueries({ queryKey: [key] })));
  };
  const createProduct = useMutation({
    mutationFn: (body: unknown) => apiPost<ProductRow>("/products", body),
    onSuccess: onCreated
  });
  const createPromotion = useMutation({
    mutationFn: (body: unknown) => apiPost<ProductRow>("/products/promotions", body),
    onSuccess: onCreated
  });
  const deleteProduct = useMutation({
    mutationFn: (id: string) => apiDelete(`/products/${id}`),
    onSuccess: async (_, id) => {
      if (id === selectedProductId) selectProduct("");
      await Promise.all(["products", "product-rules", "cafe24-rules", "product-cost-rules", "product-cpa-rules", "cafe24-coupon-rules"]
        .map(key => queryClient.invalidateQueries({ queryKey: [key] })));
    }
  });
  const invalidateProductRuleQueries = () => Promise.all(
    META_PRODUCT_RULE_DEPENDENT_QUERY_KEYS.map((queryKey) =>
      queryClient.invalidateQueries({ queryKey: [...queryKey] })
    )
  );
  const saveCostRule = useMutation({
    mutationFn: ({ productId, ruleId, body }: { productId: string; ruleId?: string; body: unknown }) =>
      ruleId
        ? apiPatch(metaProductCostCorrectionPath(productId, ruleId), body)
        : apiPost(metaProductCostSnapshotPath(productId), body),
    onSuccess: async () => {
      setCorrectingCostRuleId(null);
      await invalidateProductRuleQueries();
    }
  });
  const saveCpaRule = useMutation({
    mutationFn: ({ productId, ruleId, body }: { productId: string; ruleId?: string; body: unknown }) =>
      ruleId
        ? apiPatch(metaProductCpaCorrectionPath(productId, ruleId), body)
        : apiPost(metaProductCpaSnapshotPath(productId), body),
    onSuccess: async () => {
      setCorrectingCpaRuleId(null);
      await invalidateProductRuleQueries();
    }
  });
  const today = koreaTodayDateInput();
  const currentCostRules = useMemo(
    () => currentMetaProductCostRuleMap(costRules.data ?? [], today),
    [costRules.data, today]
  );
  const currentCpaRules = useMemo(
    () => currentMetaProductRuleMap(cpaRules.data ?? [], today),
    [cpaRules.data, today]
  );
  const metaCounts = useMemo(() => countActive(metaRules), [metaRules]);
  const cafeCounts = useMemo(() => countActive(cafeRules), [cafeRules]);
  const term = search.trim().toLowerCase();
  const rows = products.filter(row =>
    (!unconfiguredOnly || !currentCostRules.has(row.id)) &&
    [row.code, row.name, row.displayName, row.sku].some(value => value?.toLowerCase().includes(term))
  );
  const selectedProduct = products.find(row => row.id === selectedProductId);
  const baseNames = selectedProduct?.promotionItems?.map(item =>
    products.find(row => row.id === item.productId)?.name
  ).filter(Boolean).join(" + ");
  const selectedCostRule = currentCostRules.get(selectedProductId);
  const selectedCpaRule = currentCpaRules.get(selectedProductId);
  const selectedCostHistory = useMemo(
    () => metaProductRuleHistory(costRules.data ?? [], selectedProductId),
    [costRules.data, selectedProductId]
  );
  const selectedCpaHistory = useMemo(
    () => metaProductRuleHistory(cpaRules.data ?? [], selectedProductId),
    [cpaRules.data, selectedProductId]
  );
  const correctingCostRule = selectedCostHistory.find((rule) => rule.id === correctingCostRuleId);
  const correctingCpaRule = selectedCpaHistory.find((rule) => rule.id === correctingCpaRuleId);
  const ruleHistoriesUnavailable =
    costRules.data === undefined || cpaRules.data === undefined ||
    costRules.isFetching || cpaRules.isFetching || costRules.isError || cpaRules.isError;

  useEffect(() => {
    const active = tableRef.current?.querySelector<HTMLElement>("tr.active");
    const viewport = active?.closest(".table-wrap");
    if (active && viewport) {
      const offset = active.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
      if (offset < 32 || offset + active.offsetHeight > viewport.clientHeight) {
        viewport.scrollTop += offset - viewport.clientHeight / 2;
      }
    }
  }, [selectedProductId, products]);

  function selectProduct(id: string) {
    if (id === selectedProductId) return;
    setCorrectingCostRuleId(null);
    setCorrectingCpaRuleId(null);
    setShowCpa(false);
    setShowHistory(false);
    saveCostRule.reset();
    saveCpaRule.reset();
    onSelect(id);
  }

  const onProduct = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const name = String(form.get("name")).trim();
    createProduct.mutate({
      code: String(form.get("code")).trim(), name,
      displayName: String(form.get("displayName")).trim() || name,
      sku: String(form.get("sku")).trim() || undefined
    });
  };
  const error = createPromotion.error ?? createProduct.error ?? deleteProduct.error ?? costRules.error ?? cpaRules.error ?? saveCostRule.error ?? saveCpaRule.error;
  const busy = createPromotion.isPending || saveCostRule.isPending || saveCpaRule.isPending || createProduct.isPending || deleteProduct.isPending;
  const editing = canManageProducts && (adding || (!loading && !products.length));
  const historyCount = selectedCostHistory.length + selectedCpaHistory.length;

  return (
    <>
      <div className="mp-heading">
        <h1>Meta 제품·매핑</h1>
        <div className="toolbar">
          <label className="mp-search">
            <Search size={15} />
            <input type="search" aria-label="제품 검색" placeholder="제품명, 코드, SKU 검색" value={search}
              onChange={event => setSearch(event.target.value)} />
          </label>
          <label className="mp-check">
            <input type="checkbox" checked={unconfiguredOnly} disabled={!costRules.data || costRules.isError}
              onChange={event => setUnconfiguredOnly(event.target.checked)} />원가 미설정
          </label>
          {canManageProducts && canManageMappings && !editing && !promoting && products.some(row => !row.promotionItems?.length) && (
            <button className="button" type="button" disabled={busy} onClick={() => setPromoting(true)}>
              <Plus size={15} />프로모션 등록
            </button>
          )}
          {canManageProducts && !editing && !promoting && (
            <button className="button primary" type="button" disabled={busy} onClick={() => setAdding(true)}>
              <Plus size={15} />새 제품 등록
            </button>
          )}
        </div>
      </div>
      <section className="panel mp-catalog">
        {promoting && canManageProducts && canManageMappings && !editing && (
          <PromotionForm products={products} selectedId={selectedProductId} costs={costRules.isError ? undefined : costRules.data}
            today={today} busy={busy || costRules.isFetching} onSave={body => createPromotion.mutate(body)}
            onCancel={() => { setPromoting(false); createPromotion.reset(); }} />
        )}
        {editing && (
          <form className="mp-create" onSubmit={onProduct}>
            <Field label="제품 코드"><input autoFocus className="input" name="code" required pattern=".*\S.*" /></Field>
            <Field label="제품명"><input className="input" name="name" required pattern=".*\S.*" /></Field>
            <Field label="표시명"><input className="input" name="displayName" placeholder="비우면 제품명 사용" /></Field>
            <Field label="SKU"><input className="input" name="sku" placeholder="선택" /></Field>
            <div className="toolbar">
              <button className="button primary" type="submit" disabled={busy}>
                {createProduct.isPending ? "등록 중" : "등록 후 설정"}
              </button>
              {products.length > 0 && <button type="button" className="button" disabled={createProduct.isPending}
                onClick={() => { setAdding(false); createProduct.reset(); }}>취소</button>}
            </div>
          </form>
        )}
        <div className="mp-line">
          <h2>제품 목록 <span className="mp-count">{rows.length === products.length ? rows.length : `${rows.length} / ${products.length}`}</span></h2>
          <span className="muted">{today} 기준 · 매핑 수는 활성 규칙만 표시</span>
        </div>
        <div ref={tableRef}>
          <DataTable<ProductRow>
            rows={rows}
            getRowKey={row => row.id}
            empty={loading ? "제품을 불러오는 중입니다." : products.length ? "조건에 맞는 제품이 없습니다." : "등록된 제품이 없습니다."}
            onRowClick={busy ? undefined : row => selectProduct(row.id)}
            rowClassName={row => row.id === selectedProductId ? "active" : undefined}
            columns={[
              { key: "name", header: "제품명", render: row => <strong title={productLabel(row)}>{Boolean(row.promotionItems?.length) && <span className="mp-count">프로모션</span>} {productLabel(row)}</strong> },
              { key: "code", header: "코드", render: row => <span title={row.code}>{row.code}</span> },
              { key: "meta", header: "Meta", render: row => metaRules ? metaCounts.get(row.id) ?? 0 : "–" },
              { key: "cafe24", header: "카페24", render: row => cafeRules ? cafeCounts.get(row.id) ?? 0 : "–" },
              { key: "sale", header: "판매가", render: row => costRules.isError ? "조회 실패" : costRules.isLoading ? "…" :
                currentCostRules.has(row.id) ? costRuleMoney(currentCostRules.get(row.id)?.salePriceKrw) : <span className="mp-missing">미설정</span> },
              { key: "cost", header: "상품 원가", render: row => costRuleMoney(currentCostRules.get(row.id)?.productCostKrw) },
              { key: "shipping", header: "배송비", render: row => costRuleMoney(currentCostRules.get(row.id)?.shippingKrw) },
              { key: "extra", header: "기타 비용", render: row => costRuleMoney(currentCostRules.get(row.id)?.extraCostKrw) },
              { key: "vat", header: "부가세", render: row => costRuleMoney(currentCostRules.get(row.id)?.vatKrw) },
              { key: "cpa", header: "CPA 목표", render: row => currentCpaRules.get(row.id)?.targetRatio ?? "–" },
              { key: "period", header: "원가 적용 기간", render: row => costRulePeriod(currentCostRules.get(row.id)) },
              { key: "sku", header: "SKU", render: row => <span title={row.sku ?? undefined}>{row.sku || "–"}</span> },
              ...(canManageProducts ? [{
                key: "delete", header: "",
                render: (row: ProductRow) => (
                  <button className="icon-button danger" type="button" aria-label={`${productLabel(row)} 삭제`} title="제품 삭제"
                    disabled={busy} onClick={event => {
                      event.stopPropagation();
                      if (window.confirm(`${productLabel(row)} 제품을 삭제할까요?`)) deleteProduct.mutate(row.id);
                    }}>
                    <Trash2 size={14} />
                  </button>
                )
              }] : [])
            ]}
          />
        </div>
        {error && <p role="alert" className="warning-strip">{error.message}</p>}
        <div className="mp-selection" ref={editorRef}>
          <div className="mp-line">
            <div className="toolbar">
              <label className="mp-product">
                설정 제품
                <select className="select" value={selectedProductId} disabled={busy}
                  onChange={event => selectProduct(event.target.value)}>
                  <option value="">전체 제품</option>
                  {products.map(row => <option key={row.id} value={row.id}>{productLabel(row)} · {row.code}</option>)}
                </select>
              </label>
              {baseNames && <span className="muted mp-bases" title={baseNames}>{baseNames} · 비용 상속</span>}
              {selectedProduct ? (
                <button type="button" className="mp-clear" disabled={busy} onClick={() => selectProduct("")}>
                  <X size={14} />선택 해제
                </button>
              ) : (
                <span className="muted">제품을 선택하면 원가와 매핑 규칙을 함께 {canManageProducts ? "설정" : "확인"}할 수 있습니다.</span>
              )}
            </div>
            {selectedProduct && (
              <div className="toolbar">
                {canManageProducts && <button type="button" className="button" aria-expanded={showCpa}
                  onClick={() => { setShowCpa(!showCpa); setCorrectingCpaRuleId(null); }}>
                  <SlidersHorizontal size={14} />CPA 설정<ChevronDown size={14} />
                </button>}
                <button type="button" className="button" aria-expanded={showHistory} onClick={() => setShowHistory(!showHistory)}>
                  <History size={14} />원가·CPA 이력 {historyCount}<ChevronDown size={14} />
                </button>
              </div>
            )}
          </div>
          {selectedProduct && canManageProducts && (
            <>
              <CostRuleForm
                key={`cost:${selectedProductId}:${correctingCostRuleId}:${costRuleHistoryRevision(selectedCostHistory)}`}
                isPromotion={Boolean(selectedProduct.promotionItems?.length)}
                correctingRule={correctingCostRule}
                currentRule={selectedCostRule}
                history={selectedCostHistory}
                isHistoryUnavailable={ruleHistoriesUnavailable}
                isSaving={saveCostRule.isPending}
                onCancelCorrection={() => setCorrectingCostRuleId(null)}
                onSave={(body, ruleId) => saveCostRule.mutate({ body, productId: selectedProductId, ruleId })}
                today={today}
              />
              {showCpa && <CpaRuleForm
                key={`cpa:${selectedProductId}:${correctingCpaRuleId}:${cpaRuleHistoryRevision(selectedCpaHistory)}`}
                correctingRule={correctingCpaRule}
                currentRule={selectedCpaRule}
                history={selectedCpaHistory}
                isHistoryUnavailable={ruleHistoriesUnavailable}
                isSaving={saveCpaRule.isPending}
                onCancelCorrection={() => setCorrectingCpaRuleId(null)}
                onSave={(body, ruleId) => saveCpaRule.mutate({ body, productId: selectedProductId, ruleId })}
                today={today}
              />}
              {(saveCostRule.isSuccess || saveCpaRule.isSuccess) && (
                <span className="mp-success" role="status">{[saveCostRule.isSuccess && "원가", saveCpaRule.isSuccess && "CPA"].filter(Boolean).join("·")} 저장 완료</span>
              )}
            </>
          )}
          {selectedProduct && showHistory && (
            <ProductRuleHistoryTables
              canManage={canManageProducts}
              correctingCostRuleId={correctingCostRuleId}
              correctingCpaRuleId={correctingCpaRuleId}
              costHistory={selectedCostHistory}
              cpaHistory={selectedCpaHistory}
              currentCostRuleId={selectedCostRule?.id}
              currentCpaRuleId={selectedCpaRule?.id}
              isLoading={ruleHistoriesUnavailable}
              onCorrectCost={id => {
                setCorrectingCostRuleId(id);
                editorRef.current?.scrollIntoView({ block: "nearest" });
              }}
              onCorrectCpa={id => {
                setShowCpa(true);
                setCorrectingCpaRuleId(id);
                editorRef.current?.scrollIntoView({ block: "nearest" });
              }}
            />
          )}
        </div>
      </section>
    </>
  );
}

type CostRuleDraft = {
  salePriceKrw: string;
  productCostKrw: string;
  shippingKrw: string;
  extraCostKrw: string;
  effectiveFrom: string;
  note: string;
};

function CostRuleForm({
  isPromotion,
  currentRule,
  correctingRule,
  history,
  today,
  isSaving,
  isHistoryUnavailable,
  onSave,
  onCancelCorrection
}: {
  isPromotion: boolean;
  currentRule?: MetaProductCostRule;
  correctingRule?: MetaProductCostRule;
  history: MetaProductCostRule[];
  today: string;
  isSaving: boolean;
  isHistoryUnavailable: boolean;
  onSave: (body: unknown, ruleId?: string) => void;
  onCancelCorrection: () => void;
}) {
  const isCorrection = Boolean(correctingRule);
  const start = isPromotion ? ruleDateInput(history[history.length - 1]?.effectiveFrom) : "";
  const defaultDate = start > today ? start : today;
  const initialBasis = correctingRule ?? currentRule ?? previewMetaProductRuleHistory(history, defaultDate, today).basisRule;
  const [draft, setDraft] = useState<CostRuleDraft>(() => costRuleDraft(initialBasis, correctingRule?.effectiveFrom ?? defaultDate));
  const preview = useMemo(
    () => previewMetaProductRuleHistory(history, draft.effectiveFrom, today, correctingRule?.id),
    [correctingRule?.id, draft.effectiveFrom, history, today]
  );
  useEffect(() => {
    if (correctingRule) return;
    setDraft((value) => ({ ...costRuleDraft(preview.basisRule, value.effectiveFrom), effectiveFrom: value.effectiveFrom }));
  }, [correctingRule, preview.basisRule?.id, preview.basisRule?.updatedAt]);
  const change = (field: keyof CostRuleDraft, value: string) => setDraft((current) => ({ ...current, [field]: value }));
  const dateCollision = Boolean(preview.dateCollisionRule);
  const payloadBasis = correctingRule
    ? costRuleDraft(correctingRule, correctingRule.effectiveFrom)
    : preview.basisRule
      ? costRuleDraft(preview.basisRule, draft.effectiveFrom)
      : null;
  const payload = metaProductCostRulePayload(draft, payloadBasis, isCorrection ? "CORRECTION" : "SNAPSHOT");
  const isEmptySave = isCorrection
    ? Object.keys(payload).length === 0
    : Object.keys(payload).every((field) => field === "effectiveFrom");
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isSaving || isHistoryUnavailable || dateCollision) return;
    if (isEmptySave) {
      window.alert(isCorrection ? "정정할 원가 값을 하나 이상 변경해주세요." : "새로 적용할 원가 값을 하나 이상 변경해주세요.");
      return;
    }
    if (isCorrection && !window.confirm("이 이력을 직접 정정하면 해당 기간의 과거 보고서 값이 바뀔 수 있습니다. 계속할까요?")) return;
    onSave(payload, correctingRule?.id);
  };

  return (
    <form className={`mp-prices mp-cost${isCorrection ? " rule-correction-form" : ""}`} onSubmit={submit}>
      {isCorrection && <strong className="mp-wide">과거 원가 이력 정정 · {ruleDateInput(correctingRule?.effectiveFrom)}</strong>}
      <Field label={isPromotion ? `판매가 · VAT ${promotionVat(draft.salePriceKrw)}` : "판매가"} help="변경하면 부가세가 판매가의 10%로 다시 계산됩니다">
        <AmountInput minimum={isPromotion ? 1 : 0} onChange={(value) => change("salePriceKrw", value)} placeholder="예: 50000" required value={draft.salePriceKrw} />
      </Field>
      <Field label="상품 원가" help="구매 1건당 제품 매입/제조 원가">
        <AmountInput disabled={isPromotion} onChange={(value) => change("productCostKrw", value)} required value={draft.productCostKrw} />
      </Field>
      <Field label="배송비" help="구매 1건당 배송/포장 비용">
        <AmountInput disabled={isPromotion} onChange={(value) => change("shippingKrw", value)} required value={draft.shippingKrw} />
      </Field>
      <Field label="기타 비용" help="수수료, 포장재 등 추가 차감 비용">
        <AmountInput disabled={isPromotion} onChange={(value) => change("extraCostKrw", value)} required value={draft.extraCostKrw} />
      </Field>
      <Field label="적용 시작일" help={isCorrection ? "선택 이력의 시작일을 정정" : `기본값은 한국시간 오늘(${today})`}>
        <input className="input" min={start || undefined} disabled={isPromotion && isCorrection} onChange={(event) => change("effectiveFrom", event.target.value)} required type="date" value={draft.effectiveFrom} />
      </Field>
      <Field label="메모">
        <input className="input" placeholder="선택" onChange={event => change("note", event.target.value)} value={draft.note} />
      </Field>
      <div className="toolbar">
        <button className="button primary" disabled={isSaving || isHistoryUnavailable || dateCollision || isEmptySave} type="submit">
          {isSaving ? "저장 중" : isPromotion ? (isCorrection ? "판매가 정정" : "판매가 저장") : isCorrection ? "원가 정정" : "원가 저장"}
        </button>
        {isCorrection && <button className="button" disabled={isSaving} onClick={onCancelCorrection} type="button">취소</button>}
      </div>
      {dateCollision && <span className="mp-wide" role="alert">같은 시작일의 이력이 있습니다. 다른 날짜를 선택해 주세요.</span>}
    </form>
  );
}

type CpaRuleDraft = {
  targetRatio: string;
  watchRatio: string;
  stopRatio: string;
  effectiveFrom: string;
  note: string;
};

function CpaRuleForm({
  currentRule,
  correctingRule,
  history,
  today,
  isSaving,
  isHistoryUnavailable,
  onSave,
  onCancelCorrection
}: {
  currentRule?: MetaProductCpaRule;
  correctingRule?: MetaProductCpaRule;
  history: MetaProductCpaRule[];
  today: string;
  isSaving: boolean;
  isHistoryUnavailable: boolean;
  onSave: (body: unknown, ruleId?: string) => void;
  onCancelCorrection: () => void;
}) {
  const isCorrection = Boolean(correctingRule);
  const initialBasis = correctingRule ?? currentRule ?? previewMetaProductRuleHistory(history, today, today).basisRule;
  const [draft, setDraft] = useState<CpaRuleDraft>(() => cpaRuleDraft(initialBasis, correctingRule?.effectiveFrom ?? today));
  const preview = useMemo(
    () => previewMetaProductRuleHistory(history, draft.effectiveFrom, today, correctingRule?.id),
    [correctingRule?.id, draft.effectiveFrom, history, today]
  );
  useEffect(() => {
    if (correctingRule) return;
    setDraft((value) => ({ ...cpaRuleDraft(preview.basisRule, value.effectiveFrom), effectiveFrom: value.effectiveFrom }));
  }, [correctingRule, preview.basisRule?.id, preview.basisRule?.updatedAt]);
  const change = (field: keyof CpaRuleDraft, value: string) => setDraft((current) => ({ ...current, [field]: value }));
  const dateCollision = Boolean(preview.dateCollisionRule);
  const payloadBasis = correctingRule
    ? cpaRuleDraft(correctingRule, correctingRule.effectiveFrom)
    : preview.basisRule
      ? cpaRuleDraft(preview.basisRule, draft.effectiveFrom)
      : null;
  const payload = metaProductCpaRulePayload(draft, payloadBasis, isCorrection ? "CORRECTION" : "SNAPSHOT");
  const isEmptySave = isCorrection
    ? Object.keys(payload).length === 0
    : Object.keys(payload).every((field) => field === "effectiveFrom");
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isSaving || isHistoryUnavailable || dateCollision) return;
    if (isEmptySave) {
      window.alert(isCorrection ? "정정할 CPA 값을 하나 이상 변경해주세요." : "새로 적용할 CPA 값을 하나 이상 변경해주세요.");
      return;
    }
    if (isCorrection && !window.confirm("이 CPA 이력을 직접 정정하면 해당 기간의 과거 판단 기준이 바뀔 수 있습니다. 계속할까요?")) return;
    onSave(payload, correctingRule?.id);
  };

  return (
    <form className={`mp-prices mp-cpa${isCorrection ? " rule-correction-form" : ""}`} onSubmit={submit}>
      {isCorrection && <strong className="mp-wide">과거 CPA 이력 정정 · {ruleDateInput(correctingRule?.effectiveFrom)}</strong>}
      <Field label="CPA 목표" help="0.8이면 손익분기 CPA의 80%">
        <RatioInput onChange={(value) => change("targetRatio", value)} value={draft.targetRatio} />
      </Field>
      <Field label="CPA 관찰" help="1.1이면 손익분기 CPA의 110%">
        <RatioInput onChange={(value) => change("watchRatio", value)} value={draft.watchRatio} />
      </Field>
      <Field label="CPA 중단" help="1.25이면 손익분기 CPA의 125%">
        <RatioInput onChange={(value) => change("stopRatio", value)} value={draft.stopRatio} />
      </Field>
      <Field label="적용 시작일" help={isCorrection ? "선택 이력의 시작일을 정정" : `기본값은 한국시간 오늘(${today})`}>
        <input className="input" onChange={(event) => change("effectiveFrom", event.target.value)} required type="date" value={draft.effectiveFrom} />
      </Field>
      <Field label="메모">
        <input className="input" placeholder="선택" onChange={event => change("note", event.target.value)} value={draft.note} />
      </Field>
      <div className="toolbar">
        <button className="button primary" disabled={isSaving || isHistoryUnavailable || dateCollision || isEmptySave} type="submit">
          {isSaving ? "저장 중" : isCorrection ? "CPA 정정" : "CPA 저장"}
        </button>
        {isCorrection && <button className="button" disabled={isSaving} onClick={onCancelCorrection} type="button">취소</button>}
      </div>
      {dateCollision && <span className="mp-wide" role="alert">같은 시작일의 이력이 있습니다. 다른 날짜를 선택해 주세요.</span>}
    </form>
  );
}

function ProductRuleHistoryTables({
  canManage,
  costHistory,
  cpaHistory,
  currentCostRuleId,
  currentCpaRuleId,
  correctingCostRuleId,
  correctingCpaRuleId,
  isLoading,
  onCorrectCost,
  onCorrectCpa
}: {
  canManage: boolean;
  costHistory: MetaProductCostRule[];
  cpaHistory: MetaProductCpaRule[];
  currentCostRuleId?: string;
  currentCpaRuleId?: string;
  correctingCostRuleId: string | null;
  correctingCpaRuleId: string | null;
  isLoading: boolean;
  onCorrectCost: (id: string) => void;
  onCorrectCpa: (id: string) => void;
}) {
  return (
    <div className="rule-history-sections">
      <div>
        <div className="rule-form-title">
          <strong>원가 이력</strong>
          <span>정정은 과거 보고서를 바꿀 수 있으므로 오입력 수정에만 사용하세요.</span>
        </div>
        <DataTable<MetaProductCostRule>
          empty={isLoading ? "원가 이력을 불러오는 중입니다." : "원가 이력이 없습니다."}
          getRowKey={(row) => row.id}
          rows={isLoading ? [] : costHistory}
          columns={[
            { key: "from", header: "적용 시작일", render: (row) => ruleDateInput(row.effectiveFrom) },
            { key: "to", header: "적용 종료일", render: (row) => ruleDateInput(row.effectiveTo, "계속") },
            { key: "sale", header: "판매가", render: (row) => costRuleMoney(row.salePriceKrw) },
            { key: "cost", header: "상품 원가", render: (row) => costRuleMoney(row.productCostKrw) },
            { key: "shipping", header: "배송비", render: (row) => costRuleMoney(row.shippingKrw) },
            { key: "extra", header: "기타 비용", render: (row) => costRuleMoney(row.extraCostKrw) },
            { key: "vat", header: "부가세", render: (row) => costRuleMoney(row.vatKrw) },
            { key: "current", header: "현재 적용 여부", render: (row) => row.id === currentCostRuleId ? <span className="badge scale">적용 중</span> : "-" },
            { key: "created", header: "생성 시각", render: (row) => ruleDateTime(row.createdAt) },
            { key: "updated", header: "수정 시각", render: (row) => ruleDateTime(row.updatedAt) },
            { key: "note", header: "메모", render: (row) => row.note || "-" },
            ...(canManage ? [{
              key: "correct",
              header: "관리",
              render: (row: MetaProductCostRule) => row.isInherited ? <span className="muted">원가 상속</span> : <button className="button" disabled={correctingCostRuleId === row.id} onClick={() => onCorrectCost(row.id)} type="button">
                {correctingCostRuleId === row.id ? "정정 중" : "이 이력 정정"}
              </button>
            }] : [])
          ]}
        />
      </div>
      <div>
        <div className="rule-form-title">
          <strong>CPA 이력</strong>
          <span>Target/Watch/Stop의 적용 기간을 서버가 연속되도록 관리합니다.</span>
        </div>
        <DataTable<MetaProductCpaRule>
          empty={isLoading ? "CPA 이력을 불러오는 중입니다." : "CPA 이력이 없습니다."}
          getRowKey={(row) => row.id}
          rows={isLoading ? [] : cpaHistory}
          columns={[
            { key: "from", header: "적용 시작일", render: (row) => ruleDateInput(row.effectiveFrom) },
            { key: "to", header: "적용 종료일", render: (row) => ruleDateInput(row.effectiveTo, "계속") },
            { key: "target", header: "CPA Target", render: (row) => row.targetRatio },
            { key: "watch", header: "CPA Watch", render: (row) => row.watchRatio },
            { key: "stop", header: "CPA Stop", render: (row) => row.stopRatio },
            { key: "current", header: "현재 적용 여부", render: (row) => row.id === currentCpaRuleId ? <span className="badge scale">적용 중</span> : "-" },
            { key: "created", header: "생성 시각", render: (row) => ruleDateTime(row.createdAt) },
            { key: "updated", header: "수정 시각", render: (row) => ruleDateTime(row.updatedAt) },
            { key: "note", header: "메모", render: (row) => row.note || "-" },
            ...(canManage ? [{
              key: "correct",
              header: "관리",
              render: (row: MetaProductCpaRule) => <button className="button" disabled={correctingCpaRuleId === row.id} onClick={() => onCorrectCpa(row.id)} type="button">
                {correctingCpaRuleId === row.id ? "정정 중" : "이 이력 정정"}
              </button>
            }] : [])
          ]}
        />
      </div>
    </div>
  );
}

function AmountInput({
  minimum = 0,
  disabled,
  placeholder,
  required,
  value,
  onChange
}: {
  minimum?: number;
  disabled?: boolean;
  placeholder?: string;
  required?: boolean;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="input-with-unit">
      <input
        className="input"
        inputMode="decimal"
        min={minimum}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        required={required}
        step="1"
        type="number"
        value={value}
      />
      <span>원</span>
    </div>
  );
}

function RatioInput({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <input
      className="input"
      inputMode="decimal"
      min="0"
      onChange={(event) => onChange(event.target.value)}
      required
      step="0.0001"
      type="number"
      value={value}
    />
  );
}

function productLabel(product: ProductRow) {
  return product.displayName ?? product.name ?? product.code;
}

function ruleInputValue(value: number | string | null | undefined, fallback = "") {
  return value === null || value === undefined ? fallback : String(value);
}

function ruleDateInput(value: string | null | undefined, fallback = "") {
  return value?.slice(0, 10) || fallback;
}

function costRuleDraft(rule: MetaProductCostRule | null | undefined, effectiveFrom: string): CostRuleDraft {
  return {
    salePriceKrw: ruleInputValue(rule?.salePriceKrw),
    productCostKrw: ruleInputValue(rule?.productCostKrw, "0"),
    shippingKrw: ruleInputValue(rule?.shippingKrw, "0"),
    extraCostKrw: ruleInputValue(rule?.extraCostKrw, "0"),
    effectiveFrom: ruleDateInput(effectiveFrom),
    note: rule?.note ?? ""
  };
}

function cpaRuleDraft(rule: MetaProductCpaRule | null | undefined, effectiveFrom: string): CpaRuleDraft {
  return {
    targetRatio: ruleInputValue(rule?.targetRatio, "0.8"),
    watchRatio: ruleInputValue(rule?.watchRatio, "1.1"),
    stopRatio: ruleInputValue(rule?.stopRatio, "1.25"),
    effectiveFrom: ruleDateInput(effectiveFrom),
    note: rule?.note ?? ""
  };
}

function costRuleHistoryRevision(rules: readonly MetaProductCostRule[]) {
  return rules.map((rule) => [
    rule.id,
    rule.updatedAt ?? "",
    rule.effectiveFrom,
    rule.effectiveTo ?? "",
    rule.salePriceKrw,
    rule.productCostKrw,
    rule.shippingKrw,
    rule.extraCostKrw,
    rule.note ?? ""
  ].join(":"))
    .join("|");
}

function cpaRuleHistoryRevision(rules: readonly MetaProductCpaRule[]) {
  return rules.map((rule) => [
    rule.id,
    rule.updatedAt ?? "",
    rule.effectiveFrom,
    rule.effectiveTo ?? "",
    rule.targetRatio,
    rule.watchRatio,
    rule.stopRatio,
    rule.note ?? ""
  ].join(":"))
    .join("|");
}

function ruleDateTime(value: string | null | undefined) {
  if (!value) return "-";
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString("ko-KR", { timeZone: "Asia/Seoul" });
}

function costRuleMoney(value: number | string | null | undefined) {
  if (value === null || value === undefined || String(value).trim() === "") {
    return "-";
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? money(parsed) : "-";
}

function costRulePeriod(rule: MetaProductCostRule | undefined) {
  if (!rule) {
    return "-";
  }
  return `${rule.effectiveFrom.slice(0, 10)} ~ ${rule.effectiveTo?.slice(0, 10) ?? "계속"}`;
}

"use client";

import { ChevronDown, RefreshCw, Save, Trash2 } from "lucide-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ClipboardEvent, FormEvent } from "react";
import { useState } from "react";
import { apiDelete, apiGet, apiPatch, apiPost, rangeQuery } from "@/lib/api";
import { koreaYesterdayDateInput } from "@/lib/korea-date";
import { useRange } from "@/lib/use-range";
import { DataTable } from "@/components/data-table";
import { useCan } from "@/features/auth/use-auth";
import { MetaMappingRules, type MetaMappingRule } from "@/components/meta-mapping-rules";
import { CouponSettings } from "./coupon-settings";
import { Field } from "./field";
import { ProductSettings, type ProductRow } from "./product-settings";
import "./mappings.css";

export default function MappingsPage() {
  const canManageMappings = useCan("mappings.manage");
  const range = useRange();
  const queryClient = useQueryClient();
  const [selection, setSelection] = useState("");
  const unmatched = useQuery({
    queryKey: ["unmatched", range],
    queryFn: () => apiGet<Array<Record<string, any>>>(`/metrics/unmatched?${rangeQuery(range)}`)
  });
  const products = useQuery({ queryKey: ["products"], queryFn: () => apiGet<ProductRow[]>("/products") });
  const rules = useQuery({ queryKey: ["product-rules"], queryFn: () => apiGet<MetaMappingRule[]>("/mappings/product-rules") });
  const cafe24Rules = useQuery({
    queryKey: ["cafe24-rules"],
    queryFn: () => apiGet<Array<Record<string, any>>>("/sales/cafe24/rules?includeInactive=true")
  });
  const createRule = useMutation({
    mutationFn: (body: unknown) => apiPost("/mappings/product-rules", body),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["product-rules"] })
  });
  const updateRule = useMutation({
    mutationFn: ({ id, body }: { id: string; body: unknown }) => apiPatch(`/mappings/product-rules/${id}`, body),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["product-rules"] })
  });
  const applyRule = useMutation({
    mutationFn: (id: string) => apiPost<{ changedAdsets: number; changedAds: number; unmatchedAds: number }>(`/mappings/product-rules/${id}/apply`, range),
    onSuccess: () => queryClient.invalidateQueries()
  });
  const createCafe24Rule = useMutation({
    mutationFn: (body: unknown) => apiPost("/sales/cafe24/rules", body),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["cafe24-rules"] })
  });
  const updateCafe24Rule = useMutation({
    mutationFn: ({ id, body }: { id: string; body: unknown }) => apiPatch(`/sales/cafe24/rules/${id}`, body),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["cafe24-rules"] })
  });
  const deleteCafe24Rule = useMutation({
    mutationFn: (id: string) => apiDelete(`/sales/cafe24/rules/${id}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["cafe24-rules"] })
  });
  const refreshUnmatched = () => queryClient.invalidateQueries({ queryKey: ["unmatched"] });
  const manualProduct = useMutation({ mutationFn: (body: unknown) => apiPost("/mappings/product/manual", body), onSuccess: refreshUnmatched });
  const manualStage = useMutation({ mutationFn: (body: unknown) => apiPost("/mappings/stage/manual", body), onSuccess: refreshUnmatched });
  const rematch = useMutation({
    mutationFn: () => apiPost<{ scannedCount: number; rematchedCount: number; stillUnmatchedCount: number }>("/mappings/rematch", range),
    onSuccess: () => queryClient.invalidateQueries()
  });

  const productList = products.data ?? [];
  const selectedProduct = productList.find(product => product.id === selection);
  const productId = selectedProduct?.id ?? "";
  const cafeRules = (cafe24Rules.data ?? []).filter(rule => !productId || (rule.productId ?? rule.product?.id) === productId);
  const ruleError = rules.error ?? createRule.error ?? updateRule.error ?? applyRule.error;
  const manualError = manualProduct.error ?? manualStage.error;
  const clearMappingStatus = () => {
    createRule.reset();
    updateRule.reset();
    applyRule.reset();
  };
  const selectProduct = (id: string) => {
    setSelection(id);
    clearMappingStatus();
    manualProduct.reset();
    manualStage.reset();
  };

  return (
    <section className="page meta-products">
      {products.error && <p className="warning-strip" role="alert">제품 목록 조회 실패 · {products.error.message}</p>}
      <ProductSettings
        products={productList}
        loading={products.isLoading}
        selectedProductId={productId}
        onSelect={selectProduct}
        metaRules={rules.data}
        cafeRules={cafe24Rules.data}
      />
      <MetaMappingRules
        key={productId}
        productId={productId}
        rules={rules.data ?? []}
        products={productList}
        canManage={canManageMappings}
        busy={createRule.isPending || updateRule.isPending || applyRule.isPending}
        from={range.from}
        to={range.to}
        onCreate={(body, onSuccess) => {
          clearMappingStatus();
          createRule.mutate(body, { onSuccess });
        }}
        onUpdate={(id, body, onSuccess) => {
          clearMappingStatus();
          updateRule.mutate({ id, body }, { onSuccess });
        }}
        onApply={id => {
          clearMappingStatus();
          applyRule.mutate(id);
        }}
      >
        {ruleError && <p className="warning-strip" role="alert">{ruleError.message}</p>}
        {(updateRule.isSuccess || createRule.isSuccess) && <p role="status">규칙을 저장했습니다. 기존 광고는 아래에서 선택 기간 다시 적용을 실행하세요.</p>}
        {applyRule.data && <p role="status">광고세트 {applyRule.data.changedAdsets}건 · 광고 {applyRule.data.changedAds}건 변경 · 미매칭 광고 {applyRule.data.unmatchedAds}건</p>}
      </MetaMappingRules>
      <details className="panel mp-fold">
        <summary>
          <ChevronDown size={16} />{selectedProduct?.promotionItems?.length ? "카페24 상품번호 매핑" : "카페24 상품·옵션 매핑"} <span className="mp-count">{cafeRules.length}</span>
          {selectedProduct && <span className="mp-scope" title={productLabel(selectedProduct)}>{productLabel(selectedProduct)}</span>}
        </summary>
        <Cafe24MappingRules
          key={productId}
          productId={productId}
          canManage={canManageMappings}
          error={cafe24Rules.error ?? createCafe24Rule.error ?? updateCafe24Rule.error ?? deleteCafe24Rule.error}
          isLoading={cafe24Rules.isLoading}
          isSaving={createCafe24Rule.isPending || updateCafe24Rule.isPending || deleteCafe24Rule.isPending}
          onCreate={(body) => createCafe24Rule.mutate(body)}
          onDelete={(id) => deleteCafe24Rule.mutate(id)}
          onUpdate={(id, body) => updateCafe24Rule.mutate({ id, body })}
          products={productList}
          rules={cafeRules}
        />
      </details>
      <details className="panel mp-fold">
        <summary><ChevronDown size={16} />수동 매핑 · 미매칭 광고세트 <span className="mp-count">{unmatched.data?.length ?? "–"}</span></summary>
        <div className="mp-line">
          <span className="muted">전체 제품 · {range.from} ~ {range.to}</span>
          {canManageMappings && <button className="button" type="button" onClick={() => rematch.mutate()} disabled={rematch.isPending}>
            <RefreshCw size={14} />{rematch.isPending ? "계산 중" : "자동 매핑 계산"}
          </button>}
        </div>
        {rematch.data && <p role="status">총 {rematch.data.scannedCount}건 · 매핑 {rematch.data.rematchedCount}건 · 미매칭 {rematch.data.stillUnmatchedCount}건</p>}
        {rematch.error && <p className="warning-strip" role="alert">{rematch.error.message}</p>}
        {canManageMappings && <ManualForm
          key={productId}
          products={productList}
          productId={productId}
          busy={manualProduct.isPending || manualStage.isPending}
          onProduct={body => manualProduct.mutate(body)}
          onStage={body => manualStage.mutate(body)}
        />}
        {manualError && <p role="alert" className="warning-strip">{manualError.message}</p>}
        {!manualError && (manualProduct.isSuccess || manualStage.isSuccess) && <p role="status">수동 지정을 저장했습니다.</p>}
        {unmatched.error && <p className="warning-strip" role="alert">{unmatched.error.message}</p>}
        <DataTable rows={unmatched.data ?? []} columns={[
          { key: "date", header: "일자", render: (row) => String(row.metricDate).slice(0, 10) },
          { key: "adset", header: "광고세트", render: (row) => row.adsetName },
          { key: "externalAdsetId", header: "Meta 광고세트 ID", render: (row) => row.metaAdset?.externalAdsetId ?? "-" },
          { key: "stage", header: "단계", render: (row) => row.stage },
          { key: "spend", header: "광고비 USD", render: (row) => row.spendUsd }
        ]} />
      </details>
      <CouponSettings selectedProductId={productId} />
    </section>
  );
}

function ManualForm({ products, productId, busy, onProduct, onStage }: {
  products: ProductRow[];
  productId: string;
  busy: boolean;
  onProduct: (body: unknown) => void;
  onStage: (body: unknown) => void;
}) {
  const [target, setTarget] = useState(productId);
  const [stage, setStage] = useState("");
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const shared = {
      adsetName: form.get("adsetName"),
      externalAdsetId: form.get("externalAdsetId"),
      effectiveFrom: form.get("effectiveFrom"),
      applyCurrentMetrics: form.get("applyCurrentMetrics") === "on"
    };
    if (target) onProduct({ ...shared, productId: target });
    if (stage) onStage({ ...shared, stage });
  };
  return (
    <form className="mp-manual" onSubmit={submit}>
      <Field label="광고세트 이름"><input className="input" name="adsetName" required /></Field>
      <Field label="Meta 광고세트 ID"><input className="input" name="externalAdsetId" placeholder="선택" /></Field>
      <Field label="제품">
        <select className="select" name="productId" value={target} onChange={event => setTarget(event.target.value)}>
          <option value="">제품 미지정</option>
          {products.map(product => <option key={product.id} value={product.id}>{productLabel(product)}</option>)}
        </select>
      </Field>
      <Field label="단계">
        <select className="select" name="stage" value={stage} onChange={event => setStage(event.target.value)}>
          <option value="">단계 미지정</option>
          <option>SC</option><option>CBO</option><option>ASC</option>
        </select>
      </Field>
      <Field label="적용 시작일"><input className="input" defaultValue={koreaYesterdayDateInput()} name="effectiveFrom" type="date" required /></Field>
      <label className="mp-check"><input name="applyCurrentMetrics" type="checkbox" />과거 실적 재매칭</label>
      <button className="button primary" type="submit" disabled={busy || (!stage && !target)}>수동 지정</button>
    </form>
  );
}

function Cafe24MappingRules({
  productId,
  canManage,
  products,
  rules,
  isLoading,
  isSaving,
  error,
  onCreate,
  onUpdate,
  onDelete
}: {
  productId: string;
  canManage: boolean;
  products: Array<Record<string, any>>;
  rules: Array<Record<string, any>>;
  isLoading: boolean;
  isSaving: boolean;
  error: Error | null;
  onCreate: (body: unknown) => void;
  onUpdate: (id: string, body: unknown) => void;
  onDelete: (id: string) => void;
}) {
  const groups = cafe24RuleGroups(rules, products);
  const regularProducts = products.filter(row => !row.promotionItems?.length);
  const numberOnly = products.some(row => row.id === productId && row.promotionItems?.length);

  return (
    <div className="rule-editor">
      {error ? <div className="warning-strip"><span>카페24 매핑 규칙 오류: {error.message}</span></div> : null}
      {numberOnly ? null : canManage ? (
        <Cafe24RuleForm
          productId={productId}
          isSaving={isSaving}
          onSubmit={(body) => onCreate(body)}
          products={regularProducts}
          submitLabel="규칙 등록"
        />
      ) : (
        <div className="warning-strip"><span>읽기 전용입니다. 저장된 카페24 매핑 조건은 아래에서 확인할 수 있습니다.</span></div>
      )}
      <div className="rule-form-title">
        <strong>저장된 규칙</strong>
        <span>{isLoading ? "규칙을 불러오는 중" : `비활성 포함 ${rules.length}개 규칙`}</span>
      </div>
      {groups.length === 0 && !isLoading ? <p className="muted">아직 카페24 상품/옵션 규칙이 없습니다.</p> : null}
      {groups.map((group) => (
        <div className="rule-editor" key={group.key}>
          {!productId && <strong>{group.label} · {group.rules.length}개</strong>}
          {group.rules.map(rule => (
            <Cafe24SavedRule
              key={cafe24RuleFormKey(rule)}
              canManage={canManage}
              isSaving={isSaving}
              onDelete={() => onDelete(String(rule.id))}
              onSubmit={body => onUpdate(String(rule.id), body)}
              products={regularProducts}
              rule={rule}
            />
          ))}
        </div>
      ))}
    </div>
  );
}

function Cafe24SavedRule({
  products, rule, canManage, isSaving, onSubmit, onDelete
}: {
  products: Array<Record<string, any>>;
  rule: Record<string, any>;
  canManage: boolean;
  isSaving: boolean;
  onSubmit: (body: unknown) => void;
  onDelete: () => void;
}) {
  const [opened, setOpened] = useState(false);
  const title = String(rule.displayName || productLabel(rule.product) || "카페24 규칙");
  if (rule.matchTarget === "PROMOTION_NUMBER") {
    const number = listArray(rule.productNumbers)[0] ?? "";
    return (
      <form className="mp-number" onSubmit={event => {
        event.preventDefault();
        const value = String(new FormData(event.currentTarget).get("number") ?? "");
        if (canManage && rule.isActive && value !== number) onSubmit({ productNumbers: [value] });
      }}>
        <Field label="카페24 상품번호">
          <input name="number" className="input" defaultValue={number} required inputMode="numeric"
            pattern="[0-9]{1,64}" maxLength={64} disabled={!canManage || !rule.isActive || isSaving} />
        </Field>
        {canManage && rule.isActive && <button type="submit" className="button" disabled={isSaving}>번호 저장</button>}
        <span className="muted">{title} · {rule.isActive ? `${dateInputText(rule.validFrom)}부터 이 번호만 매칭` : "비활성"}</span>
      </form>
    );
  }
  const keywords = [
    ["번호", rule.productNumbers], ["상품명", rule.productNameIncludeKeywords],
    ["제외", rule.productNameExcludeKeywords], ["별칭", rule.productNameAliases],
    ["옵션", rule.optionIncludeKeywords], ["옵션 제외", rule.optionExcludeKeywords]
  ].flatMap(([label, values]) => {
    const items = listArray(values);
    return items.length ? [`${label} ${items.join(", ")}`] : [];
  });
  return (
    <details className="mp-cafe-rule" onToggle={event => { if (event.currentTarget.open) setOpened(true); }}>
      <summary>
        <ChevronDown size={15} /><strong title={title}>{title}</strong>
        <span className={rule.isActive === false ? "badge keep" : "badge scale"}>{rule.isActive === false ? "비활성" : "활성"}</span>
        <span className="muted">우선순위 {rule.priority ?? 100}</span>
        <span className="mp-summary" title={keywords.join(" · ")}>{keywords.join(" · ") || "키워드 제한 없음"}</span>
      </summary>
      {canManage ? opened && (
        <Cafe24RuleForm isSaving={isSaving} onDelete={onDelete} onSubmit={onSubmit}
          products={products} rule={rule} submitLabel="규칙 저장" />
      ) : (
        <div className="mp-conditions">
          <span>{rule.matchTarget === "SEPARATE" ? "상품명 / 원본 옵션값 분리" : "기존 상품명 포함 옵션 문자열"} · {dateInputText(rule.validFrom) || "-"} ~ {dateInputText(rule.validTo) || "계속"}</span>
          <span>{keywords.join(" · ")}</span>
          {rule.note && <span>{String(rule.note)}</span>}
        </div>
      )}
    </details>
  );
}

function Cafe24RuleForm({
  products,
  rule,
  isSaving,
  submitLabel,
  onSubmit,
  onDelete,
  productId
}: {
  products: Array<Record<string, any>>;
  rule?: Record<string, any>;
  isSaving: boolean;
  submitLabel: string;
  onSubmit: (body: unknown) => void;
  onDelete?: () => void;
  productId?: string;
}) {
  const [matchTarget, setMatchTarget] = useState(String(rule?.matchTarget ?? (rule ? "LEGACY_COMBINED" : "SEPARATE")));
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    onSubmit(cafe24RulePayload(new FormData(event.currentTarget)));
  };
  const deleteRule = () => {
    const label = String(rule?.displayName ?? "이 카페24 규칙");
    if (window.confirm(`${label} 규칙을 삭제 또는 비활성화할까요? 이미 주문 행에 사용된 규칙은 비활성화됩니다.`)) {
      onDelete?.();
    }
  };

  return (
    <form className="mp-cafe" onSubmit={submit}>
      <div className="mp-wide mp-line">
        <strong>{rule ? "규칙 수정" : "새 규칙"}</strong>
        <span className="muted">쉼표로 구분 · 포함 키워드는 모두 일치해야 하고 제외 키워드는 하나만 있어도 제외됩니다.</span>
      </div>
      <Field label="매핑 제품" help="이 카페24 규칙이 맞을 때 연결할 제품">
        <Cafe24ProductSelect
          defaultValue={inputText(rule?.productId ?? productId)}
          fallbackLabel={productLabel(rule?.product)}
          products={products}
          required
        />
      </Field>
      <Field label="규칙 표시명" help="규칙 목록과 매칭 기록에 표시되는 이름">
        <input className="input" defaultValue={inputText(rule?.displayName)} name="displayName" placeholder="비우면 제품명 사용" />
      </Field>
      <Field label="카페24 상품번호" help="쉼표 또는 줄바꿈으로 구분">
        <KeywordInput defaultValue={listText(rule?.productNumbers)} name="productNumbers" placeholder="12345, 67890" />
      </Field>
      <Field label="매핑 방식" help="기존 규칙은 기존 검사 대상을 유지합니다. 분리 방식은 카페24 원본 옵션값이 있는 주문만 검사합니다.">
        <select className="select" name="matchTarget" value={matchTarget} onChange={(event) => setMatchTarget(event.target.value)}>
          <option value="SEPARATE">상품명 / 옵션값 분리</option>
          <option value="LEGACY_COMBINED">기존 상품명 포함 옵션 문자열</option>
        </select>
      </Field>
      <Field label="상품명 포함 키워드" help="상품명에 모든 키워드가 있어야 합니다. 쉼표 또는 줄바꿈으로 구분합니다.">
        <KeywordInput defaultValue={listText(rule?.productNameIncludeKeywords)} name="productNameIncludeKeywords" placeholder="방한, 마스크" />
      </Field>
      <Field label="상품명 제외 키워드" help="상품명에 하나라도 있으면 제외합니다. 옵션값은 검사하지 않습니다.">
        <KeywordInput defaultValue={listText(rule?.productNameExcludeKeywords)} name="productNameExcludeKeywords" placeholder="공동구매, 유튜브" />
      </Field>
      <Field label="상품명 별칭 (하나 이상)" help={matchTarget === "SEPARATE" ? "입력하면 별칭 중 하나가 상품명에 있어야 합니다. 비워도 됩니다." : "기존 규칙: 상품명 또는 상품명 포함 옵션 문자열에서 검사합니다."}>
        <KeywordInput defaultValue={listText(rule?.productNameAliases)} name="productNameAliases" placeholder="웨이브바, 슬라이드 매트" />
      </Field>
      <Field label="옵션명 포함 키워드" help="옵션에 모든 키워드가 있어야 합니다. 여러 선택지를 넣으면 모두 포함해야 하므로 선택지별 규칙을 만드세요.">
        <KeywordInput defaultValue={listText(rule?.optionIncludeKeywords)} name="optionIncludeKeywords" placeholder="+, 블랙, 2개" />
      </Field>
      <Field label="옵션명 제외 키워드" help="옵션에 키워드가 하나라도 있으면 제외합니다.">
        <KeywordInput defaultValue={listText(rule?.optionExcludeKeywords)} name="optionExcludeKeywords" placeholder="+, 샘플, 리필" />
      </Field>
      <Field label="우선순위" help="낮은 숫자가 먼저 매칭됨">
        <input className="input" defaultValue={inputText(rule?.priority ?? 100)} inputMode="numeric" name="priority" type="number" />
      </Field>
      <Field label="적용 시작일" help="이 규칙이 매칭될 첫 주문일">
        <input className="input" defaultValue={dateInputText(rule?.validFrom) || koreaYesterdayDateInput()} name="validFrom" required type="date" />
      </Field>
      <Field label="적용 종료일" help="종료일이 없으면 비워 둡니다">
        <input className="input" defaultValue={dateInputText(rule?.validTo)} name="validTo" type="date" />
      </Field>
      <Field label="활성 여부" help="비활성 규칙은 목록에만 보이고 매칭에는 사용되지 않음">
        <span className="toolbar">
          <input defaultChecked={rule?.isActive !== false} name="isActive" type="checkbox" />
          활성
        </span>
      </Field>
      <Field label="메모"><input className="input" defaultValue={inputText(rule?.note)} name="note" placeholder="선택" /></Field>
      <details className="mp-wide mp-overrides">
        <summary><ChevronDown size={15} />보고서·비용 우선 적용값
          {[rule?.roasGroup, rule?.adCostSourceProductId, rule?.salePriceKrwOverride, rule?.productCostKrwOverride,
            rule?.shippingKrwOverride, rule?.extraCostKrwOverride].some(value => value != null && value !== "") &&
            <span className="badge scale">설정됨</span>}
        </summary>
        <div className="mp-grid">
          <Field label="ROAS 그룹" help="선택 입력용 보고 그룹">
            <input className="input" defaultValue={inputText(rule?.roasGroup)} name="roasGroup" placeholder="그룹명" />
          </Field>
          <Field label="광고비 기준 제품 (참고값)" help="저장용 참고값입니다. 메타 광고 연결은 위의 메타 광고 매핑 규칙에서 설정합니다.">
            <Cafe24ProductSelect
              defaultValue={inputText(rule?.adCostSourceProductId)}
              fallbackLabel={productLabel(rule?.adCostSourceProduct)}
              name="adCostSourceProductId"
              products={products}
            />
          </Field>
          <Field label="판매가 우선 적용값" help="선택 입력용 원화 판매가">
            <AmountInput defaultValue={inputText(rule?.salePriceKrwOverride)} name="salePriceKrwOverride" />
          </Field>
          <Field label="상품 원가 우선 적용값" help="선택 입력용 원화 상품 원가">
            <AmountInput defaultValue={inputText(rule?.productCostKrwOverride)} name="productCostKrwOverride" />
          </Field>
          <Field label="배송비 우선 적용값" help="선택 입력용 원화 배송비">
            <AmountInput defaultValue={inputText(rule?.shippingKrwOverride)} name="shippingKrwOverride" />
          </Field>
          <Field label="기타 비용 우선 적용값" help="선택 입력용 원화 기타 비용">
            <AmountInput defaultValue={inputText(rule?.extraCostKrwOverride)} name="extraCostKrwOverride" />
          </Field>
        </div>
      </details>
      <div className="toolbar mp-wide">
        <button className="button primary" disabled={isSaving} type="submit"><Save size={16} />{submitLabel}</button>
        {onDelete ? (
          <button className="button danger" disabled={isSaving} onClick={deleteRule} type="button">
            <Trash2 size={16} />삭제 / 비활성화
          </button>
        ) : null}
      </div>
    </form>
  );
}

function Cafe24ProductSelect({
  products,
  defaultValue,
  fallbackLabel,
  name = "productId",
  required = false
}: {
  products: Array<Record<string, any>>;
  defaultValue?: string;
  fallbackLabel?: string;
  name?: string;
  required?: boolean;
}) {
  const needsFallback = Boolean(defaultValue) && !products.some((product) => String(product.id) === defaultValue);
  return (
    <select className="select" defaultValue={defaultValue} key={`${defaultValue ?? ""}:${needsFallback}`} name={name} required={required}>
      <option value="">{required ? "제품 선택" : "매칭된 제품 사용"}</option>
      {needsFallback ? <option value={defaultValue}>{fallbackLabel || "현재 제품"}</option> : null}
      {products.map((product) => (
        <option key={String(product.id)} value={String(product.id)}>{productLabel(product)}</option>
      ))}
    </select>
  );
}

function AmountInput({ name, defaultValue }: { name: string; defaultValue?: string }) {
  return (
    <div className="input-with-unit">
      <input
        className="input"
        defaultValue={defaultValue}
        inputMode="decimal"
        min="0"
        name={name}
        step="1"
        type="number"
      />
      <span>원</span>
    </div>
  );
}

function KeywordInput({ name, defaultValue, placeholder }: { name: string; defaultValue?: string; placeholder?: string }) {
  const paste = (event: ClipboardEvent<HTMLInputElement>) => {
    const text = event.clipboardData.getData("text");
    if (!/[\r\n]/.test(text)) return;
    event.preventDefault();
    const input = event.currentTarget;
    input.setRangeText(text.replace(/[\r\n]+/g, ", "), input.selectionStart ?? 0, input.selectionEnd ?? 0, "end");
  };
  return <input className="input" defaultValue={defaultValue} name={name} placeholder={placeholder} onPaste={paste} />;
}

function cafe24RuleGroups(rules: Array<Record<string, any>>, products: Array<Record<string, any>>) {
  const productById = new Map(products.map((product) => [String(product.id), product]));
  const groups = new Map<string, { key: string; label: string; rules: Array<Record<string, any>> }>();

  for (const rule of rules) {
    const productId = String(rule.productId ?? rule.product?.id ?? "");
    const product = rule.product ?? productById.get(productId);
    const key = productId || "unknown";
    const label = productLabel(product) || (productId ? `제품 ${productId}` : "제품 미지정");
    const group = groups.get(key) ?? { key, label, rules: [] };
    group.rules.push(rule);
    groups.set(key, group);
  }

  return Array.from(groups.values())
    .map((group) => ({
      ...group,
      rules: group.rules.sort((left, right) => Number(left.priority ?? 100) - Number(right.priority ?? 100))
    }))
    .sort((left, right) => left.label.localeCompare(right.label));
}

function cafe24RuleFormKey(rule: Record<string, any>) {
  return [
    rule.id,
    rule.updatedAt,
    rule.isActive,
    rule.productId,
    rule.adCostSourceProductId
  ].map((value) => String(value ?? "")).join(":");
}

function cafe24RulePayload(form: FormData) {
  return {
    productId: textValue(form.get("productId")),
    displayName: textValue(form.get("displayName")),
    productNumbers: listValue(form.get("productNumbers")),
    productNameAliases: listValue(form.get("productNameAliases")),
    matchTarget: textValue(form.get("matchTarget")),
    productNameIncludeKeywords: listValue(form.get("productNameIncludeKeywords")),
    productNameExcludeKeywords: listValue(form.get("productNameExcludeKeywords")),
    optionIncludeKeywords: listValue(form.get("optionIncludeKeywords")),
    optionExcludeKeywords: listValue(form.get("optionExcludeKeywords")),
    roasGroup: nullableTextValue(form.get("roasGroup")),
    adCostSourceProductId: nullableTextValue(form.get("adCostSourceProductId")),
    salePriceKrwOverride: nullableNumberValue(form.get("salePriceKrwOverride")),
    productCostKrwOverride: nullableNumberValue(form.get("productCostKrwOverride")),
    shippingKrwOverride: nullableNumberValue(form.get("shippingKrwOverride")),
    extraCostKrwOverride: nullableNumberValue(form.get("extraCostKrwOverride")),
    priority: integerValue(form.get("priority")) ?? 100,
    isActive: form.get("isActive") === "on",
    validFrom: textValue(form.get("validFrom")),
    validTo: nullableTextValue(form.get("validTo")),
    note: nullableTextValue(form.get("note"))
  };
}

function listValue(value: FormDataEntryValue | null) {
  return Array.from(
    new Set(
      String(value ?? "")
        .split(/[\n,]/)
        .map((item) => item.trim())
        .filter(Boolean)
    )
  );
}

function listArray(value: unknown) {
  return Array.isArray(value) ? value.map((item) => String(item)).filter(Boolean) : listValue(inputText(value));
}

function textValue(value: FormDataEntryValue | null) {
  const text = String(value ?? "").trim();
  return text || undefined;
}

function nullableTextValue(value: FormDataEntryValue | null) {
  return textValue(value) ?? null;
}

function nullableNumberValue(value: FormDataEntryValue | null) {
  const text = textValue(value);
  if (text === undefined) {
    return null;
  }
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : null;
}

function integerValue(value: FormDataEntryValue | null) {
  const text = textValue(value);
  if (text === undefined) {
    return undefined;
  }
  const parsed = Number(text);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : undefined;
}

function inputText(value: unknown) {
  return value === null || value === undefined ? "" : String(value);
}

function dateInputText(value: unknown) {
  return inputText(value).slice(0, 10);
}

function listText(value: unknown) {
  return listArray(value).join(", ");
}

function productLabel(product: Record<string, any> | null | undefined) {
  return inputText(product?.displayName ?? product?.name ?? product?.code);
}

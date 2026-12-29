import { Ban, ChevronDown, Pencil, Save, X } from "lucide-react";
import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiGet, apiPatch, apiPost } from "@/lib/api";
import { DataTable } from "@/components/data-table";
import { money } from "@/lib/date-range";
import { koreaYesterdayDateInput } from "@/lib/korea-date";
import {
  type Cafe24CouponRule,
  type Cafe24CouponScope,
  CAFE24_COUPON_DEPENDENT_QUERY_KEYS,
  CAFE24_COUPON_PRODUCTS_QUERY_KEY,
  CAFE24_COUPON_PRODUCTS_QUERY_PATH,
  couponScopeLabel,
  dateInputText
} from "@/lib/cafe24-coupon";
import { useCan } from "@/features/auth/use-auth";
import { Field } from "./field";
import type { ProductRow } from "./product-settings";

type CouponRuleDraft = {
  name: string;
  scope: Cafe24CouponScope;
  productId: string;
  discountKrw: string;
  priority: string;
  validFrom: string;
  validTo: string;
  note: string;
  isActive: boolean;
};

type CouponRulePayload = {
  name: string;
  scope: Cafe24CouponScope;
  productId: string | null;
  discountKrw: number;
  priority: number;
  validFrom: string;
  validTo: string | null;
  note: string | null;
  isActive: boolean;
};

export function CouponSettings({ selectedProductId }: { selectedProductId: string }) {
  const canManage = useCan("products.manage");
  const queryClient = useQueryClient();
  const couponProducts = useQuery({
    queryKey: [...CAFE24_COUPON_PRODUCTS_QUERY_KEY],
    queryFn: () => apiGet<ProductRow[]>(CAFE24_COUPON_PRODUCTS_QUERY_PATH)
  });
  const couponRules = useQuery({
    queryKey: ["cafe24-coupon-rules"],
    queryFn: () => apiGet<Cafe24CouponRule[]>("/sales/cafe24/coupon-rules?includeInactive=true")
  });
  const invalidateCouponQueries = () =>
    Promise.all(
      CAFE24_COUPON_DEPENDENT_QUERY_KEYS.map((queryKey) =>
        queryClient.invalidateQueries({ queryKey: [...queryKey] })
      )
    );
  const createCouponRule = useMutation({
    mutationFn: (body: CouponRulePayload) => apiPost<Cafe24CouponRule>("/sales/cafe24/coupon-rules", body),
    onSuccess: () => invalidateCouponQueries()
  });
  const updateCouponRule = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Partial<CouponRulePayload> }) =>
      apiPatch<Cafe24CouponRule>(`/sales/cafe24/coupon-rules/${id}`, body),
    onSuccess: () => invalidateCouponQueries()
  });
  const rules = (couponRules.data ?? []).filter(rule =>
    !selectedProductId || rule.productId === selectedProductId || rule.scope === "GLOBAL"
  );

  return (
    <details className="panel mp-fold">
      <summary><ChevronDown size={16} />카페24 쿠폰 <span className="mp-count">{rules.length}</span></summary>
      <CouponSettingsPanel
        key={selectedProductId}
        selectedProductId={selectedProductId}
        canManage={canManage}
        error={(couponRules.error ?? couponProducts.error ?? createCouponRule.error ?? updateCouponRule.error) as Error | null}
        isLoading={couponRules.isLoading || couponProducts.isLoading}
        isSaving={createCouponRule.isPending || updateCouponRule.isPending}
        onCreate={(body, onSuccess) => createCouponRule.mutate(body, { onSuccess })}
        onUpdate={(id, body, onSuccess) => updateCouponRule.mutate({ id, body }, { onSuccess })}
        products={couponProducts.data ?? []}
        rules={rules}
      />
    </details>
  );
}

function CouponSettingsPanel({
  selectedProductId,
  canManage,
  products,
  rules,
  isLoading,
  isSaving,
  error,
  onCreate,
  onUpdate
}: {
  selectedProductId: string;
  canManage: boolean;
  products: ProductRow[];
  rules: Cafe24CouponRule[];
  isLoading: boolean;
  isSaving: boolean;
  error: Error | null;
  onCreate: (body: CouponRulePayload, onSuccess: () => void) => void;
  onUpdate: (id: string, body: Partial<CouponRulePayload>, onSuccess?: () => void) => void;
}) {
  const [editingRule, setEditingRule] = useState<Cafe24CouponRule | null>(null);
  const [draft, setDraft] = useState<CouponRuleDraft>(() => newCouponRuleDraft(selectedProductId));

  const startEditing = (rule: Cafe24CouponRule) => {
    setEditingRule(rule);
    setDraft(couponRuleDraft(rule));
  };
  const stopEditing = () => {
    setEditingRule(null);
    setDraft(newCouponRuleDraft(selectedProductId));
  };
  const submit = (payload: CouponRulePayload) => {
    if (!editingRule) {
      onCreate(payload, () => setDraft(newCouponRuleDraft(selectedProductId)));
      return;
    }
    if (
      Number(editingRule.discountKrw) !== payload.discountKrw &&
      !window.confirm(
        "기존 규칙을 수정하면 과거 기간의 마진도 다시 계산될 수 있습니다.\n금액 변경 이력을 유지하려면 기존 규칙의 종료일을 설정하고 새 규칙을 추가하세요.\n\n그래도 금액을 수정할까요?"
      )
    ) {
      return;
    }
    onUpdate(editingRule.id, payload, stopEditing);
  };
  const deactivate = (rule: Cafe24CouponRule) => {
    if (window.confirm(`${rule.name} 규칙을 비활성화할까요? 과거 계산을 위해 규칙 이력은 보존됩니다.`)) {
      onUpdate(rule.id, { isActive: false }, editingRule?.id === rule.id ? stopEditing : undefined);
    }
  };

  return (
    <div>
      <p className="muted">결제 차이에 가장 잘 맞는 쿠폰 한 개를 주문마다 적용합니다. 금액 변경 시 기존 규칙을 종료하고 새 규칙을 추가하세요.</p>
      {error ? <div className="warning-strip"><span>쿠폰 규칙 오류: {error.message}</span></div> : null}
      <div className="rule-editor">
        {canManage ? (
          <CouponRuleForm
            draft={draft}
            isEditing={Boolean(editingRule)}
            isSaving={isSaving}
            onCancel={editingRule ? stopEditing : undefined}
            onChange={setDraft}
            onSubmit={submit}
            products={products}
          />
        ) : (
          <div className="warning-strip"><span>읽기 전용입니다. 저장된 쿠폰 규칙은 계속 확인할 수 있습니다.</span></div>
        )}
        <div className="rule-form-title">
          <strong>저장된 쿠폰 규칙</strong>
          <span>{isLoading ? "규칙을 불러오는 중입니다." : `비활성 포함 ${rules.length}개 규칙`}</span>
        </div>
        <DataTable<Cafe24CouponRule>
          rows={rules}
          empty={isLoading ? "규칙을 불러오는 중입니다." : "등록된 쿠폰 규칙이 없습니다."}
          getRowKey={(rule) => rule.id}
          columns={[
            {
              key: "active",
              header: "활성 상태",
              render: (rule: Cafe24CouponRule) => (
                <span className={rule.isActive ? "badge scale" : "badge stop_candidate"}>
                  {rule.isActive ? "활성" : "비활성"}
                </span>
              )
            },
            { key: "scope", header: "범위", render: (rule) => couponScopeLabel(rule.scope) },
            { key: "product", header: "상품", render: (rule) => couponRuleProductLabel(rule) },
            { key: "name", header: "쿠폰명", render: (rule) => rule.name },
            { key: "amount", header: "금액", render: (rule) => money(Number(rule.discountKrw)) },
            {
              key: "period",
              header: "적용 기간",
              render: (rule) => `${dateInputText(rule.validFrom)} ~ ${dateInputText(rule.validTo) || "계속"}`
            },
            { key: "priority", header: "우선순위", render: (rule) => rule.priority },
            { key: "note", header: "메모", render: (rule) => rule.note || "-" },
            ...(canManage ? [{
              key: "edit",
              header: "편집",
              render: (rule: Cafe24CouponRule) => (
                <button
                  aria-label={`${rule.name} 편집`}
                  className="icon-button"
                  disabled={isSaving}
                  onClick={() => startEditing(rule)}
                  title="쿠폰 규칙 편집"
                  type="button"
                >
                  <Pencil size={15} />
                </button>
              )
            }, {
              key: "deactivate",
              header: "비활성화",
              render: (rule: Cafe24CouponRule) =>
                rule.isActive ? (
                  <button
                    aria-label={`${rule.name} 비활성화`}
                    className="icon-button danger"
                    disabled={isSaving}
                    onClick={() => deactivate(rule)}
                    title="쿠폰 규칙 비활성화"
                    type="button"
                  >
                    <Ban size={15} />
                  </button>
                ) : (
                  "-"
                )
            }] : [])
          ]}
        />
      </div>
    </div>
  );
}

function CouponRuleForm({
  products,
  draft,
  isEditing,
  isSaving,
  onChange,
  onSubmit,
  onCancel
}: {
  products: ProductRow[];
  draft: CouponRuleDraft;
  isEditing: boolean;
  isSaving: boolean;
  onChange: (draft: CouponRuleDraft) => void;
  onSubmit: (body: CouponRulePayload) => void;
  onCancel?: () => void;
}) {
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!draft.name.trim()) {
      window.alert("쿠폰명을 입력해주세요.");
      return;
    }
    if (draft.scope === "PRODUCT" && !draft.productId) {
      window.alert("상품별 쿠폰은 상품 선택이 필요합니다.");
      return;
    }
    if (draft.validTo && draft.validTo < draft.validFrom) {
      window.alert("적용 종료일은 시작일보다 빠를 수 없습니다.");
      return;
    }
    const discountKrw = Number(draft.discountKrw);
    const priority = Number(draft.priority);
    if (!Number.isInteger(discountKrw) || discountKrw < 1) {
      window.alert("쿠폰 금액은 1원 이상의 정수로 입력해주세요.");
      return;
    }
    if (!Number.isInteger(priority)) {
      window.alert("우선순위는 정수로 입력해주세요.");
      return;
    }
    onSubmit({
      name: draft.name.trim(),
      scope: draft.scope,
      productId: draft.scope === "PRODUCT" ? draft.productId : null,
      discountKrw,
      priority,
      validFrom: draft.validFrom,
      validTo: draft.validTo || null,
      note: draft.note.trim() || null,
      isActive: draft.isActive
    });
  };
  const change = <K extends keyof CouponRuleDraft>(key: K, value: CouponRuleDraft[K]) =>
    onChange({ ...draft, [key]: value });

  return (
    <form className="mp-coupon" onSubmit={submit}>
      {isEditing && <strong className="mp-wide">쿠폰 규칙 수정</strong>}
      <Field label="쿠폰명" help="설정 목록과 점검 표에 표시할 이름">
        <input className="input" onChange={(event) => change("name", event.target.value)} required value={draft.name} />
      </Field>
      <Field label="범위" help="상품별 쿠폰 또는 모든 상품에 적용할 쿠폰">
        <select
          className="select"
          onChange={(event) => {
            const scope = event.target.value as Cafe24CouponScope;
            onChange({ ...draft, scope, productId: scope === "GLOBAL" ? "" : draft.productId });
          }}
          value={draft.scope}
        >
          <option value="PRODUCT">상품별</option>
          <option value="GLOBAL">전체 상품</option>
        </select>
      </Field>
      <Field label="상품 선택" help={draft.scope === "PRODUCT" ? "상품별 쿠폰은 필수" : "전체 상품 쿠폰은 상품을 지정하지 않음"}>
        <select
          className="select"
          disabled={draft.scope === "GLOBAL"}
          onChange={(event) => change("productId", event.target.value)}
          required={draft.scope === "PRODUCT"}
          value={draft.scope === "GLOBAL" ? "" : draft.productId}
        >
          <option value="">제품 선택</option>
          {products.map((product) => (
            <option disabled={product.isActive === false} key={product.id} value={product.id}>
              {product.displayName ?? product.name ?? product.code}{product.isActive === false ? " (비활성)" : ""}
            </option>
          ))}
        </select>
      </Field>
      <Field label="쿠폰 금액" help="1원 이상의 원 단위 정수">
        <div className="input-with-unit">
          <input
            className="input"
            inputMode="numeric"
            min="1"
            onChange={(event) => change("discountKrw", event.target.value)}
            required
            step="1"
            type="number"
            value={draft.discountKrw}
          />
          <span>원</span>
        </div>
      </Field>
      <Field label="우선순위" help="같은 금액이면 숫자가 낮은 규칙을 우선">
        <input
          className="input"
          inputMode="numeric"
          onChange={(event) => change("priority", event.target.value)}
          required
          step="1"
          type="number"
          value={draft.priority}
        />
      </Field>
      <Field label="적용 시작일" help="이 날짜 주문부터 후보로 사용">
        <input
          className="input"
          onChange={(event) => change("validFrom", event.target.value)}
          required
          type="date"
          value={draft.validFrom}
        />
      </Field>
      <Field label="적용 종료일" help="종료일이 없으면 비워 둡니다">
        <input
          className="input"
          min={draft.validFrom}
          onChange={(event) => change("validTo", event.target.value)}
          type="date"
          value={draft.validTo}
        />
      </Field>
      <Field label="활성 여부" help="비활성 규칙은 과거 이력만 보존">
        <span className="toolbar">
          <input
            checked={draft.isActive}
            onChange={(event) => change("isActive", event.target.checked)}
            type="checkbox"
          />
          활성
        </span>
      </Field>
      <Field label="메모" help="선택 입력용 내부 메모">
        <input
          className="input"
          onChange={(event) => change("note", event.target.value)}
          placeholder="예: 자사몰 상품 쿠폰"
          value={draft.note}
        />
      </Field>
      <div className="toolbar">
        <button className="button primary" disabled={isSaving} type="submit">
          <Save size={16} />{isEditing ? "변경 저장" : "쿠폰 추가"}
        </button>
        {onCancel ? (
          <button className="button" disabled={isSaving} onClick={onCancel} type="button">
            <X size={16} />취소
          </button>
        ) : null}
      </div>
    </form>
  );
}

function newCouponRuleDraft(selectedProductId: string): CouponRuleDraft {
  return {
    name: "",
    scope: "PRODUCT",
    productId: selectedProductId,
    discountKrw: "",
    priority: "100",
    validFrom: koreaYesterdayDateInput(),
    validTo: "",
    note: "",
    isActive: true
  };
}

function couponRuleDraft(rule: Cafe24CouponRule): CouponRuleDraft {
  return {
    name: rule.name,
    scope: rule.scope,
    productId: rule.productId ?? "",
    discountKrw: String(rule.discountKrw),
    priority: String(rule.priority),
    validFrom: dateInputText(rule.validFrom),
    validTo: dateInputText(rule.validTo),
    note: rule.note ?? "",
    isActive: rule.isActive
  };
}

function couponRuleProductLabel(rule: Cafe24CouponRule) {
  if (rule.scope === "GLOBAL") {
    return "전체 상품";
  }
  return rule.product?.displayName ?? rule.product?.name ?? rule.product?.code ?? rule.productId ?? "-";
}

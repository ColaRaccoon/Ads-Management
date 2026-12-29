import { useMemo, useState } from "react";
import { currentMetaProductCostRuleMap, type MetaProductCostRule } from "@/lib/meta-product-cost";
import { Field } from "./field";
import type { ProductRow } from "./product-settings";

const productNames = new Intl.Collator("ko-KR", { numeric: true, sensitivity: "base" });

export function promotionVat(price: string) {
  return price && Number(price) > 0 ? (Number(price) / 10).toLocaleString("ko-KR") + "원" : "–";
}

export function PromotionForm({ products, costs, today, busy, onSave, onCancel }: {
  products: ProductRow[];
  costs?: MetaProductCostRule[];
  today: string;
  busy: boolean;
  onSave: (body: unknown) => void;
  onCancel: () => void;
}) {
  const bases = useMemo(() => products
    .filter(row => !row.promotionItems?.length && row.isActive !== false)
    .sort((left, right) => productNames.compare(left.name, right.name)), [products]);
  const [productIds, setProductIds] = useState<string[]>([]);
  const [effectiveFrom, setDate] = useState(today);
  const [price, setPrice] = useState("");
  const [customKeyword, setCustomKeyword] = useState<string | null>(null);
  const selected = productIds.map(id => bases.find(row => row.id === id));
  const isSet = productIds.length > 1;
  const keyword = isSet ? selected.map(row => row?.name.trim()).join("+") : "";
  const updateItems = (ids: string[]) => {
    setProductIds(ids);
    setCustomKeyword(null);
  };
  const costMap = useMemo(() => currentMetaProductCostRuleMap(costs ?? [], effectiveFrom), [costs, effectiveFrom]);
  const amounts = productIds.map(id => costMap.get(id));
  const missing = selected.filter((_, index) => !amounts[index]).map(row => row?.name);
  const ready = Boolean(productIds.length && effectiveFrom && selected.every(Boolean) && !missing.length);
  const sum = (field: "productCostKrw" | "extraCostKrw") =>
    amounts.reduce((total, cost) => total + Number(cost?.[field] ?? 0), 0).toLocaleString("ko-KR");
  const shipping = Math.max(0, ...amounts.map(cost => Number(cost?.shippingKrw ?? 0))).toLocaleString("ko-KR");
  return (
    <form className="mp-promotion" aria-label="프로모션 등록" onSubmit={event => {
      event.preventDefault();
      if (!ready || busy) return;
      const data = new FormData(event.currentTarget);
      const get = (key: string) => String(data.get(key) ?? "").trim();
      onSave({
        productIds, code: get("code"), name: get("name"), effectiveFrom,
        salePriceKrw: Number(price), cafe24ProductNo: get("cafe24ProductNo"), metaKeyword: get("metaKeyword") || undefined
      });
    }}>
      <div className="mp-line mp-wide">
        <div className="toolbar">
          <h2>프로모션 등록</h2>
          <span className="mp-count" aria-live="polite">{productIds.length} / {bases.length}개 선택</span>
          {productIds.length > 0 && (
            <button className="mp-clear" type="button" disabled={busy} onClick={() => updateItems([])}>전체 해제</button>
          )}
        </div>
        <span className="muted" aria-live="polite">
          {ready ? `원가 ${sum("productCostKrw")}원 · ${isSet ? "묶음 " : ""}배송비 ${shipping}원 · 기타 ${sum("extraCostKrw")}원`
            : !productIds.length ? "제품명을 눌러 선택하고 다시 눌러 해제하세요."
            : !costs ? "원가 조회 중" : !effectiveFrom ? "적용 시작일을 선택하세요."
            : !selected.every(Boolean) ? "사용할 수 없는 제품이 있습니다. 전체 해제 후 다시 선택하세요."
            : <span className="mp-missing">적용일 원가 없음 · {missing.join(", ")}</span>}
        </span>
      </div>
      <div className="mp-items mp-wide" role="group" aria-label="구성 제품">
        {bases.map(row => {
          const pressed = productIds.includes(row.id);
          return (
            <button type="button" className="mp-item" key={row.id} aria-pressed={pressed}
              title={`${row.name} · ${row.code}`} disabled={busy || (!pressed && productIds.length >= 50)}
              onClick={() => updateItems(pressed ? productIds.filter(id => id !== row.id) : [...productIds, row.id])}>
              {row.name}
            </button>
          );
        })}
      </div>
      <Field label="프로모션명"><input required className="input" name="name" maxLength={200} pattern=".*\S.*" placeholder="예: 연말 특가" /></Field>
      <Field label="내부 제품 코드" help="앱에서 제품을 구분하는 고유값입니다. 기존 제품과 겹치지 않게 입력하세요.">
        <input required className="input" name="code" maxLength={80} pattern=".*\S.*" placeholder="중복 없이 입력 · 예: FLOW-AIR-01" />
      </Field>
      <Field label="적용 시작일"><input required className="input" type="date" value={effectiveFrom} onChange={e => setDate(e.target.value)} /></Field>
      <Field label={`판매가 (원) · VAT ${promotionVat(price)}`}>
        <input required className="input" type="number" inputMode="numeric" min="1" max="999999999999" step="1" value={price} onChange={e => setPrice(e.target.value)} />
      </Field>
      <Field label="카페24 상품번호" help="적용일부터 이 번호만 연결합니다. 상품명과 옵션은 검사하지 않습니다.">
        <input required className="input" name="cafe24ProductNo" inputMode="numeric" pattern="[0-9]{1,64}" maxLength={64} placeholder="상품번호 하나만 입력" />
      </Field>
      <div className="mp-keyword">
        <Field label={isSet ? "Meta 세트 키워드 · 제품명 자동 조합" : "Meta 키워드 (포함)"}>
          <input className="input" name="metaKeyword" maxLength={512} value={customKeyword ?? keyword}
            onChange={event => setCustomKeyword(event.target.value)} onBlur={() => { if (!customKeyword?.trim()) setCustomKeyword(null); }}
            placeholder={keyword || "선택 · 등록 후 추가 가능"} />
        </Field>
      </div>
      <div className="toolbar">
        <button className="button primary" type="submit" disabled={!ready || busy || (customKeyword ?? keyword).length > 512}>등록 후 설정</button>
        <button className="button" type="button" disabled={busy} onClick={onCancel}>취소</button>
      </div>
      {(customKeyword ?? keyword).length > 512 && <span className="mp-wide" role="alert">Meta 키워드를 512자 이내로 줄여 주세요.</span>}
    </form>
  );
}

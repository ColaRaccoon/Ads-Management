"use client";

import React, { useState, type FormEvent } from "react";
import { koreaYesterdayDateInput } from "@/lib/korea-date";

export type MetaMappingRule = {
  id: string; productId: string; product?: { displayName?: string }; pattern: string;
  matchType: string; priority: number; isActive: boolean; validFrom: string;
  validTo: string | null; note?: string | null; updatedAt: string;
};
type Product = { id: string; displayName?: string | null; name?: string; code?: string };
export function metaRuleBody(rule: MetaMappingRule) {
  return { productId: rule.productId, pattern: rule.pattern, matchType: rule.matchType, priority: rule.priority,
    isActive: rule.isActive, validFrom: rule.validFrom.slice(0, 10), validTo: rule.validTo?.slice(0, 10) ?? null,
    note: rule.note ?? null, expectedUpdatedAt: rule.updatedAt };
}

export function MetaMappingRuleForm({ products, productId, rule, busy, onSave, onCancel }: {
  products: Product[]; productId?: string; rule?: MetaMappingRule; busy: boolean;
  onSave: (body: Record<string, unknown>) => void; onCancel?: () => void;
}) {
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget);
    onSave({
      productId: form.get("productId"), matchType: form.get("matchType"), pattern: form.get("pattern"),
      priority: Number(form.get("priority")), validFrom: form.get("validFrom"), validTo: form.get("validTo") || null,
      isActive: form.get("isActive") === "on", note: form.get("note") || null,
      ...(rule ? { expectedUpdatedAt: rule.updatedAt } : {})
    });
  };
  return <form className={rule || !productId ? "mp-ad-form mp-edit" : "mp-ad-form mp-new"} onSubmit={submit}>
    {rule || !productId ? (
      <label>연결 제품<select className="select" name="productId" required defaultValue={rule?.productId ?? ""}>
        <option value="">제품 선택</option>
        {products.map(p => <option key={p.id} value={p.id}>{p.displayName ?? p.name ?? p.code}</option>)}
      </select></label>
    ) : <input type="hidden" name="productId" value={productId} />}
    <label>광고 이름 패턴<input className="input" name="pattern" required maxLength={512}
      defaultValue={rule?.pattern ?? ""} placeholder="광고·광고세트·캠페인명" /></label>
    <label>매칭 방식<select className="select" name="matchType" defaultValue={rule?.matchType ?? "CONTAINS"}>
      <option value="CONTAINS">포함</option><option value="EXACT">정확히 일치</option><option value="REGEX">정규식</option>
    </select></label>
    <label>우선순위<input className="input" name="priority" type="number" min={-1000000} max={1000000} required defaultValue={rule?.priority ?? 100} /></label>
    <label>적용 시작일<input className="input" name="validFrom" type="date" required defaultValue={rule?.validFrom.slice(0, 10) ?? koreaYesterdayDateInput()} /></label>
    <label>적용 종료일<input className="input" name="validTo" type="date" defaultValue={rule?.validTo?.slice(0, 10) ?? ""} /></label>
    <label>메모<input className="input" name="note" maxLength={2000} defaultValue={rule?.note ?? ""} placeholder="선택" /></label>
    <label className="mp-check"><input name="isActive" type="checkbox" defaultChecked={rule?.isActive ?? true} />활성</label>
    <div className="toolbar">
      <button className="button primary" disabled={busy} type="submit">{busy ? "저장 중" : rule ? "규칙 저장" : "규칙 등록"}</button>
      {onCancel && <button className="button" type="button" onClick={onCancel}>수정 취소</button>}
    </div>
  </form>;
}

export function MetaMappingRules({ rules, canManage, busy, from, to, onUpdate, onApply, products, productId, onCreate, children }: {
  rules: MetaMappingRule[]; products: Product[]; canManage: boolean; busy: boolean; from: string; to: string;
  productId?: string;
  onCreate?: (body: Record<string, unknown>, onSuccess: () => void) => void;
  onUpdate: (id: string, body: Record<string, unknown>, onSuccess?: () => void) => void;
  onApply: (id: string) => void;
  children?: React.ReactNode;
}) {
  const [editing, setEditing] = useState<MetaMappingRule>();
  const [revision, setRevision] = useState(0);
  const visible = productId ? rules.filter(rule => rule.productId === productId) : rules;
  const current = editing && visible.find(rule => rule.id === editing.id);
  const selected = products.find(product => product.id === productId);
  return <section className="panel mp-ads">
    <div className="mp-line">
      <h2>메타 광고 매핑 <span className="mp-count">{visible.length}</span>
        {selected && <span className="mp-scope" title={selected.displayName ?? selected.name}>{selected.displayName ?? selected.name}</span>}
      </h2>
      <span className="muted">재적용 기간 {from} ~ {to} · 수동 지정은 유지됩니다.</span>
    </div>
    {canManage && current ? (
      <MetaMappingRuleForm key={current.id + current.updatedAt} products={products} rule={current} busy={busy}
        onCancel={() => setEditing(undefined)} onSave={body => onUpdate(current.id, body, () => setEditing(undefined))} />
    ) : canManage && productId && onCreate ? (
      <MetaMappingRuleForm key={revision} products={products} productId={productId} busy={busy}
        onSave={body => onCreate(body, () => setRevision(value => value + 1))} />
    ) : null}
    {children}
    <div className="table-wrap">
      <table>
        <thead><tr>
          <th>제품</th><th>방식</th><th>패턴</th><th>적용 기간</th><th>우선순위</th><th>상태</th>{canManage && <th>관리</th>}
        </tr></thead>
        <tbody>
          {visible.map(rule => (
            <tr key={rule.id} className={current?.id === rule.id ? "active" : undefined}>
              <td title={rule.product?.displayName ?? rule.productId}>{rule.product?.displayName ?? rule.productId}</td>
              <td>{rule.matchType === "CONTAINS" ? "포함" : rule.matchType === "EXACT" ? "정확히 일치" : "정규식"}</td>
              <td title={rule.pattern}>{rule.pattern}</td>
              <td>{rule.validFrom.slice(0, 10)} ~ {rule.validTo?.slice(0, 10) ?? "계속"}</td>
              <td>{rule.priority}</td>
              <td><span className={rule.isActive ? "badge scale" : "badge keep"}>{rule.isActive ? "활성" : "비활성"}</span></td>
              {canManage && <td><div className="toolbar">
                <button className="button" type="button" disabled={busy} aria-label={`${rule.pattern} 규칙 수정`} onClick={() => setEditing(rule)}>수정</button>
                <button className="button" type="button" disabled={busy} aria-label={`${rule.pattern} 규칙 ${rule.isActive ? "비활성화" : "활성화"}`}
                  onClick={() => onUpdate(rule.id, { ...metaRuleBody(rule), isActive: !rule.isActive })}>{rule.isActive ? "비활성화" : "활성화"}</button>
                <button className="button" type="button" disabled={busy} aria-label={`${rule.pattern} 선택 기간 다시 적용`} onClick={() => onApply(rule.id)}>선택 기간 다시 적용</button>
              </div></td>}
            </tr>
          ))}
          {!visible.length && <tr><td colSpan={canManage ? 7 : 6}>저장된 메타 광고 규칙이 없습니다.</td></tr>}
        </tbody>
      </table>
    </div>
  </section>;
}

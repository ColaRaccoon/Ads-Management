import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { DataTable } from "@/components/data-table";
import { useCan } from "@/features/auth/use-auth";
import { ApiError, apiErrorMessage, apiRequest } from "@/lib/api";
import { formatKrw, formatNumber } from "@/lib/format";
import { api } from "./access";
import { labelForUnit, type Mapping, type MappingKind, type Page, type Scope, type Unit, smartstoreKey, useRead, useUnits } from "./model";
import { Pages, Read, Search } from "./shared";

const states: Record<string, string> = {
  ALL: "전체", UNRESOLVED: "미해결", UNMAPPED: "미매핑", CONFLICT: "충돌", MAPPED: "연결 완료"
};
const kinds = [["orders", "주문 상품"], ["ads", "광고 캠페인"], ["rules", "캠페인 규칙"]] as const;
const reason: Record<string, string> = {
  MULTIPLE_RULES: "규칙 중복", NO_RULE: "일치 규칙 없음", MANUAL_MAPPED: "수동 연결",
  RULE_MATCHED: "규칙 적용", INTENTIONALLY_UNMAPPED: "의도적 제외"
};
type Action = "map" | "ignore" | "recalculate";
type Result = { success: boolean; warning?: string };
type Save = { path: string; method: "POST" | "PATCH"; body: Record<string, unknown> };
type SaveFunction = (request: Save) => Promise<void>;

export function validTargets(units: Unit[], kind: MappingKind) {
  return units.filter(u => u.isActive && (kind === "orders" ? !u.isGroup && !u.isStoreLevel :
    u.isGroup || u.isStoreLevel || !u.parentSalesUnitId));
}

export function batchMapping(storeId: string, kind: "orders" | "ads", selected: Mapping[],
  action: Action, unitId: string, note: string): Save {
  if (!selected.length || selected.some(row => !row.id || !row.version) ||
      (kind === "orders" && action !== "map") || (action === "map" && !unitId) ||
      (action === "ignore" && !note.trim())) throw new Error("Invalid mapping selection");
  return { path: "/mappings/" + kind + "/batch", method: "POST",
    body: { storeId, targets: selected.map(({ id, version }) => ({ id, version })), action,
      ...action === "map" ? { canonicalSalesUnitId: unitId } : action === "ignore" ? { reasonNote: note.trim() } : {} } };
}

export function Mappings({ scope }: { scope: Scope }) {
  const [kind, setKind] = useState<MappingKind>("orders");
  const [notice, setNotice] = useState<{ text: string; warning: boolean }>();
  const [busy, setBusy] = useState(false);
  const [revision, refresh] = useState(0);
  const writing = useRef(false);
  const client = useQueryClient();
  const hasPermission = useCan("mappings.manage");
  const writable = scope.flags.mapping && hasPermission && scope.store.isActive;
  const save: SaveFunction = async ({ path, method, body }) => {
    if (!writable || writing.current || body.storeId !== scope.store.id) return;
    writing.current = true;
    setBusy(true);
    setNotice(undefined);
    try {
      const result = await apiRequest<Result>(api + path, { method, body });
      if (result?.success !== true) throw new Error("Unconfirmed result");
      setNotice({ warning: !!result.warning, text: result.warning || "변경 내용을 저장했습니다." });
      refresh(n => n + 1);
    } catch (err) {
      const conflict = err instanceof ApiError && err.status === 409;
      if (conflict) refresh(n => n + 1);
      setNotice({ warning: true, text: conflict ? "변경을 적용할 수 없습니다. 새 목록에서 상태를 확인한 뒤 다시 선택해 주세요."
        : apiErrorMessage(err, "저장 여부를 확인하지 못했습니다. 다시 저장하기 전에 목록을 확인해 주세요.") });
    } finally {
      try { await client.invalidateQueries({ queryKey: smartstoreKey(scope.userId) }); }
      finally { writing.current = false; setBusy(false); }
    }
  };
  return <article className="panel">
    <div className="ss-toolbar" role="group" aria-label="매핑 유형">
      {kinds.map(([id, name]) => <button key={id} type="button" className="button" aria-pressed={id === kind}
        disabled={busy} onClick={() => { setKind(id); setNotice(undefined); }}>{name}</button>)}
    </div>
    {busy && <p role="status">저장 결과를 확인하고 있습니다…</p>}
    {notice && <p className={"ss-notice" + (notice.warning ? " ss-warning" : "")}
      role={notice.warning ? "alert" : "status"}>{notice.text}</p>}
    <MappingList key={kind} scope={scope} kind={kind} revision={revision} save={writable ? save : undefined} busy={busy} />
  </article>;
}

function MappingList({ scope, kind, revision, save, busy }: { scope: Scope; kind: MappingKind; revision: number; save?: SaveFunction; busy: boolean }) {
  const rules = kind === "rules";
  const [status, setStatus] = useState(rules ? "ALL" : "UNRESOLVED");
  const [includeZero, setIncludeZero] = useState(false);
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);
  const params = new URLSearchParams({ storeId: scope.store.id, kind, status, includeZero: String(includeZero), page: String(page) });
  if (q) params.set("q", q);
  const units = useUnits(scope);
  const query = useRead<Page<Mapping>>(scope.userId, "/mappings?" + params);
  return <>
    <div className="ss-toolbar">
      <Search query={q} label={kind === "orders" ? "상품명 또는 옵션" : "캠페인 검색"} onSearch={text => { setQ(text); setPage(1); }} />
      {!rules && <>
        <select aria-label="매핑 상태" className="select" value={status} onChange={event => { setStatus(event.target.value); setPage(1); }}>
          {Object.entries(states).map(([id, name]) => <option value={id} key={id}>{name}</option>)}
        </select>
        <label className="ss-check"><input type="checkbox" checked={includeZero}
          onChange={event => { setIncludeZero(event.target.checked); setPage(1); }} />
          {kind === "orders" ? "주문 0건 포함" : "광고비 0원 포함"}
        </label>
      </>}
    </div>
    <Read query={units}>{({ items }) => <Read query={query}>{data => <>
      <Editor key={params.toString() + ":" + revision} kind={kind} units={items} rows={data.items} scope={scope}
        save={save} busy={busy || query.isFetching || units.isFetching} />
      <Pages data={data} change={setPage} />
    </>}</Read>}</Read>
  </>;
}

function Editor({ scope, kind, units, rows, save, busy }: {
  scope: Scope; kind: MappingKind; units: Unit[]; rows: Mapping[]; save?: SaveFunction; busy: boolean;
}) {
  const [selected, setSelected] = useState<Mapping[]>([]);
  const [unitId, setUnitId] = useState("");
  const [note, setNote] = useState("");
  const rules = kind === "rules";
  const current = selected[0];
  const storeId = scope.store.id;
  const options = validTargets(units, kind);
  const hasUnit = options.some(unit => unit.id === unitId);
  const stale = selected.some(s => !rows.some(r => r.id === s.id && r.version === s.version));
  function toggle(row: Mapping) {
    const included = selected.some(item => item.id === row.id);
    if (rules) {
      setSelected(included ? [] : [row]);
      setNote(included ? "" : row.name);
      setUnitId(included ? "" : row.canonicalSalesUnitId ?? "");
    } else {
      setSelected(included ? selected.filter(s => s.id !== row.id) : [...selected, row]);
    }
  }
  function apply(action: Action) {
    if (kind === "rules" || !save || busy || stale) return;
    const change = action === "map" ? labelForUnit(options, unitId) + "에 연결" : action === "ignore" ? "의도적으로 제외" : "자동 매핑을 재계산";
    if (window.confirm(scope.store.name + "에서 선택한 " + selected.length + "건을 " + change + "할까요?")) {
      void save(batchMapping(storeId, kind, selected, action, unitId, note));
    }
  }
  return <>
    {save && <fieldset disabled={busy} className="ss-editor">
      <div className="ss-toolbar">
        {rules && <label>캠페인 포함 문구<input type="text" className="input" maxLength={200} value={note}
          onChange={event => setNote(event.target.value)} /></label>}
        <label>연결할 판매단위<select className="select" value={unitId} onChange={event => setUnitId(event.target.value)}>
          <option value="">선택해 주세요</option>
          {options.map(unit => <option key={unit.id} value={unit.id}>{unit.displayName}{unit.isGroup ? " (그룹)" : ""}</option>)}
        </select></label>
        {rules ? <>
          <button className="button primary" disabled={stale || !hasUnit || !note.trim()} onClick={() => {
            const body = { storeId, campaignPattern: note.trim(), canonicalSalesUnitId: unitId };
            void save(current ? { method: "PATCH", path: "/campaign-rules/" + encodeURIComponent(current.id),
              body: { ...body, version: current.version, action: "edit" } } : { method: "POST", path: "/campaign-rules", body });
          }}>{current ? "규칙 수정" : "규칙 등록"}</button>
          {current && <>
            <button className="button" disabled={stale} onClick={() => void save({ method: "PATCH",
              path: "/campaign-rules/" + encodeURIComponent(current.id),
              body: { storeId, version: current.version, action: current.isEnabled ? "deactivate" : "activate" }
            })}>{current.isEnabled ? "규칙 중지" : "규칙 활성화"}</button>
            <button className="button" onClick={() => toggle(current)}>선택 해제</button>
          </>}
        </> : <>
          <button className="button primary" disabled={stale || !hasUnit || !selected.length}
            onClick={() => apply("map")}>선택 {selected.length}건 연결</button>
          {kind === "orders" ? <button className="button" onClick={() => {
            if (window.confirm(scope.store.name + "의 전체 주문 자동 매핑을 다시 계산할까요?"))
              void save({ method: "POST", path: "/mappings/recalculate", body: { storeId } });
          }}>전체 주문 자동 매핑 재계산</button> :
            <button className="button" disabled={stale || !selected.length} onClick={() => apply("recalculate")}>선택 재계산</button>}
        </>}
      </div>
      {kind === "ads" && <div className="ss-toolbar">
        <label>제외 사유<input type="text" className="input" value={note} onChange={e => setNote(e.target.value)} maxLength={250} /></label>
        <button className="button" disabled={stale || !selected.length || !note.trim()} onClick={() => apply("ignore")}>선택 항목 제외</button>
      </div>}
      {stale && <p className="ss-warning" role="alert">선택한 항목이 변경되었습니다. 선택을 해제하고 다시 확인해 주세요.
        <button className="button" onClick={() => { setSelected([]); setNote(""); setUnitId(""); }}>선택 초기화</button>
      </p>}
    </fieldset>}
    <DataTable rows={rows} getRowKey={row => row.id} empty="현재 조건에 해당하는 항목이 없습니다." columns={[
      ...save ? [{ key: "pick", header: "선택", render: (row: Mapping) => <label className="ss-check">
        <input type="checkbox" aria-label={row.name + " 선택"} disabled={busy} checked={selected.some(s => s.id === row.id)}
          onChange={() => toggle(row)} /></label> }] : [],
      { key: "title", header: rules ? "캠페인 포함 문구" : kind === "ads" ? "캠페인명" : "상품 / 옵션",
        render: row => <div className="ss-name">{row.name}<small>{row.option}</small></div> },
      ...rules ? [] : [{ key: "usage", header: kind === "orders" ? "주문" : "광고비",
        render: (row: Mapping) => kind === "orders" ? formatNumber(row.usageCount) + "건" : formatKrw(row.totalCost) }],
      { key: "state", header: "상태", render: row => rules ? (row.isEnabled ? "활성" : "중지") :
        <>{states[row.mappingStatus] ?? "확인 필요"}<small className="muted"> {reason[row.mappingReason ?? ""]}</small></> },
      { key: "unit", header: "판매단위", render: row => <div className="ss-name">{labelForUnit(units, row.canonicalSalesUnitId)}</div> }
    ]} />
    {save && !rules && rows.length > 0 && <label className="ss-check"><input type="checkbox" disabled={busy}
      checked={selected.length === rows.length && !stale} onChange={e => setSelected(e.target.checked ? rows : [])} />
      현재 페이지 전체 선택 ({rows.length}건)</label>}
  </>;
}

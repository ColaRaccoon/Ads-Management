import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { apiErrorMessage, apiRequest } from "@/lib/api";
import { formatKrw, shiftDate } from "@/lib/format";
import { formatKrwInputValue, parseKrwIntegerInput } from "@/lib/krw-input";
import { api } from "./access";
import { kst, smartstoreKey, type Scope, useRead } from "./model";
import { Read } from "./shared";

type Purchase = { storeId: string; date: string; amount: number; updatedAt: string | null };
const path = "/fake-purchases";

export function DailyPurchase({ scope, writable, pending, setPending }: {
  scope: Scope; writable: boolean; pending: boolean; setPending: (value: boolean) => void;
}) {
  const client = useQueryClient();
  const [date, setDate] = useState(scope.dateTo);
  const [notice, setNotice] = useState<{ error: boolean; message: string }>();
  const lock = useRef(false);
  const storeId = scope.store.id;
  const queryPath = path + "?" + new URLSearchParams({ storeId, date });
  const query = useRead<Purchase>(scope.userId, queryPath);
  const days = (Date.parse(scope.dateTo) - Date.parse(scope.dateFrom)) / 86400000 + 1;

  async function save(previous: Purchase, amount: number) {
    if (!writable || lock.current || query.isFetching || previous.storeId !== storeId || previous.date !== date) return;
    const target = scope.store.name + " · " + date;
    const before = previous.updatedAt ? formatKrw(previous.amount) : "미입력";
    if (!window.confirm(target + "\n가구매 금액을 " + before + " → " + formatKrw(amount) + "으로 저장할까요?")) return;
    lock.current = true;
    setPending(true);
    setNotice(undefined);
    try {
      const result = await apiRequest<Purchase>(api + path, {
        method: "POST", body: { storeId, date, amount, version: previous.updatedAt },
      });
      if (result.storeId !== storeId || result.date !== date || result.amount !== amount || !result.updatedAt)
        throw new Error("Unconfirmed purchase");
      client.setQueryData(smartstoreKey(scope.userId, queryPath), result);
      setNotice({ error: false, message: target + " 가구매 금액 " + formatKrw(amount) + "을 저장했습니다." });
    } catch (error) {
      setNotice({ error: true, message: apiErrorMessage(error, "저장 결과를 확인하지 못했습니다. 저장된 금액을 다시 확인해 주세요.") });
    } finally {
      try { await client.invalidateQueries({ queryKey: smartstoreKey(scope.userId) }); }
      finally { lock.current = false; setPending(false); }
    }
  }

  return <article className="panel">
    <div className="ss-heading">
      <h2>일별 가구매 · {scope.store.name}</h2>
      <span>해당 날짜의 순익에서 한 번 차감합니다. 차감을 취소하려면 0원을 저장하세요.</span>
    </div>
    <div className="ss-toolbar">
      <label>적용일
        <select className="select" value={date} disabled={pending} onChange={event => {
          setDate(event.target.value);
          setNotice(undefined);
        }}>
          {Array.from({ length: days }, (_, index) => {
            const day = shiftDate(scope.dateTo, -index);
            return <option key={day} value={day}>{day}</option>;
          })}
        </select>
      </label>
      <Read query={query}>{row => <>
        <div><small className="muted">저장된 금액</small><br />
          <strong>{row.updatedAt ? formatKrw(row.amount) : "미입력"}</strong>
          {row.updatedAt && <small className="muted"> · {kst(row.updatedAt)}</small>}
        </div>
        {writable ? <PurchaseForm key={date + ":" + row.updatedAt} row={row}
          disabled={pending || query.isFetching} pending={pending} onSave={amount => void save(row, amount)}
          onEdit={() => setNotice(undefined)} /> : <span className="muted">조회만 가능합니다.</span>}
      </>}</Read>
    </div>
    {notice && <p role={notice.error ? "alert" : "status"} className={notice.error ? "ss-notice ss-warning" : "ss-notice"}>
      {notice.message}
    </p>}
  </article>;
}

export function PurchaseForm({ row, disabled, pending, onSave, onEdit }: {
  row: Purchase; disabled: boolean; pending: boolean; onSave: (amount: number) => void; onEdit: () => void;
}) {
  const [text, setText] = useState(row.updatedAt ? formatKrwInputValue(row.amount) : "");
  const parsed = parseKrwIntegerInput(text);
  const canSave = !disabled && parsed.kind === "valid" && (!row.updatedAt || row.amount !== parsed.value);
  return <form className="ss-toolbar" onSubmit={event => {
    event.preventDefault();
    if (canSave && parsed.kind === "valid") onSave(parsed.value);
  }}>
    <label>가구매 금액 (원)
      <input type="text" className="input" inputMode="numeric" required placeholder="금액 입력" value={text}
        disabled={disabled} aria-invalid={parsed.kind === "invalid"} onFocus={event => event.target.select()}
        onChange={event => { setText(event.target.value); onEdit(); }}
        onBlur={() => setText(formatKrwInputValue(text))} />
    </label>
    <button className="button primary" disabled={!canSave}>{pending ? "저장 중…" : "가구매 저장"}</button>
    {parsed.kind === "invalid" && <span role="alert" className="ss-warning">{parsed.message}</span>}
  </form>;
}

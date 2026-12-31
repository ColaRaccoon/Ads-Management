import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useCan } from "@/features/auth/use-auth";
import { apiErrorCode, apiErrorMessage, apiRequest } from "@/lib/api";
import { api } from "./access";
import { autoTarget, confirmedResults, type UploadResult, uploadBatches, uploadIssue } from "./upload-plan";
import { DataTable } from "@/components/data-table";
import { kst, smartstoreKey, type Page, type Scope, type Upload, useRead } from "./model";
import { Pages, Read } from "./shared";

const statuses: Record<string, string> = {
  CONFIRMED: "확정", REPLACED: "교체", EXPIRED: "만료", DELETED: "삭제", PREVIEW_PARSED: "검토 중"
};

export function Uploads({ scope }: { scope: Scope }) {
  const canImport = useCan("imports.manage");
  const [page, setPage] = useState(1);
  const params = new URLSearchParams({ storeId: scope.store.id, page: String(page) });
  const uploads = useRead<Page<Upload>>(scope.userId, "/uploads?" + params);
  return <>
    {canImport && scope.flags.upload ? <UploadForm scope={scope} resetPage={() => setPage(1)} /> :
      <p className="panel ss-notice" role="status">{canImport
        ? "현재 서버에서 광고 업로드가 꺼져 있습니다. 기존 업로드 이력은 조회할 수 있습니다."
        : "광고 업로드 권한이 없어 이력만 조회할 수 있습니다."}</p>}
    <article className="panel">
      <h2>{scope.store.name} 업로드 이력</h2>
      <Read query={uploads}>{data => <>
        <DataTable rows={data.items} getRowKey={item => item.uploadId} empty="저장된 광고 파일이 없습니다." columns={[
          { key: "date", header: "보고일", render: item => item.reportDate },
          { key: "name", header: "파일명", render: item => <div className="ss-name">{item.originalFileName}</div> },
          { key: "status", header: "상태", render: item => statuses[item.uploadStatus] ?? "확인 필요" },
          { key: "active", header: "사용 여부", render: item => item.isActive ? "활성" : "비활성" },
          { key: "created", header: "업로드 시각 (한국)", render: item => kst(item.createdAt) }
        ]} />
        <Pages data={data} change={setPage} />
      </>}</Read>
    </article>
  </>;
}

function UploadForm({ scope, resetPage }: { scope: Scope; resetPage: () => void }) {
  const client = useQueryClient();
  const [manual, setManual] = useState(false);
  const [reportDate, setDate] = useState(scope.dateTo);
  const [files, setFiles] = useState<File[]>([]);
  const [results, setResults] = useState<UploadResult[]>([]);
  const [error, setError] = useState("");
  const [progress, setProgress] = useState("");
  const sending = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const issue = manual && !scope.store.isActive ? "직접 지정하려면 활성 스토어를 선택해 주세요." :
    uploadIssue(files, manual ? reportDate : undefined);

  async function upload() {
    if (sending.current || issue || !files.length || error) return;
    const target = manual ? scope.store.name + " · " + reportDate : "파일명에 표시된 각 스토어와 보고일";
    if (!window.confirm("광고 파일 " + files.length + "개를 " + target + " 기준으로 저장할까요?")) return;
    sending.current = true;
    const done: UploadResult[] = [];
    let rejected = false;
    setResults([]);
    setError("");
    try {
      const batches = uploadBatches(files, manual ? { storeId: scope.store.id, reportDate } : undefined);
      for (const { body, sources } of batches) {
        // Logout, permission loss or navigation must not start an additional request.
        if (!mounted.current) break;
        setProgress(files.length + "개 중 " + done.length + "개 처리 완료 · 전송 중입니다. 이 화면을 유지해 주세요.");
        const response = await apiRequest<{ items: UploadResult[] }>(api + "/uploads/batches", { method: "POST", body });
        done.push(...confirmedResults(sources, response.items));
        setResults([...done]);
      }
    } catch (err) {
      // Only explicit, pre-commit validation failures are safe to resubmit as a batch.
      const code = apiErrorCode(err);
      if (!manual && (code === "SMARTSTORE_UPLOAD_INVALID" || code === "SMARTSTORE_UPLOAD_LIMIT")) {
        rejected = true;
        setError(apiErrorMessage(err, "광고 보고서를 확인해 주세요.") + " 저장된 파일은 없습니다. 문제가 있는 파일을 취소하거나 다시 선택해 주세요.");
        return;
      }
      setError(apiErrorMessage(err, "저장 결과를 확인하지 못했습니다.") +
        " 전송을 중단했습니다. 대상 스토어의 이력에서 저장 여부를 확인한 후 미저장 파일만 다시 선택해 주세요.");
    } finally {
      // Retain explicit per-file failures. Never replay ambiguous results or successful rows with a summary warning.
      const failed = new Set(done.filter(row => !row.success).map(row => row.fileName.normalize("NFC")));
      if (!rejected) setFiles(files.filter(file => failed.has(file.name.normalize("NFC"))));
      resetPage();
      try { await client.invalidateQueries({ queryKey: smartstoreKey(scope.userId) }); }
      finally { setProgress(""); sending.current = false; }
    }
  }

  return <article className="panel">
    <h2>네이버 광고 보고서</h2>
    <fieldset disabled={!!progress} className="ss-editor">
      <div className="ss-toolbar">
        <button className="button" aria-pressed={!manual} onClick={() => setManual(false)}>파일명 자동 분류</button>
        <button className="button" aria-pressed={manual} disabled={!scope.store.isActive}
          onClick={() => { setManual(true); if (files.length) setError(""); }}>직접 지정</button>
        {manual && <label>{scope.store.name} 보고일<input className="input" type="date" value={reportDate} onChange={e => setDate(e.target.value)} /></label>}
      </div>
      {manual ? <p>선택한 모든 파일을 {scope.store.name}에 10개씩 전송합니다. 파일별로 저장됩니다.</p> :
        <p>여러 날짜와 스토어의 파일을 한 번에 선택하세요. 위 스토어는 이력 조회에만 사용합니다.
          <br />파일명은 YYMMDD_인피니티.xlsx 또는 YYMMDD_파티마.xlsx 형식입니다. 메인·서브는 같은 스토어로 분류합니다.
          <br />예시 · 261201_인피니티.xlsx, 261201_파티마메인.xlsx, 261201_파티마서브.xlsx
          <br />최대 100개까지 파일명과 보고서 요일, 캠페인 중복을 확인한 뒤 함께 저장합니다.</p>}
      <label>광고 XLSX 선택 (파일당 최대 10MiB)
        <input type="file" accept=".xlsx" multiple onChange={e => {
          setFiles(Array.from(e.target.files ?? []));
          e.target.value = "";
          setError("");
          setResults([]);
        }} />
      </label>
      {issue && <p className="ss-warning" role="alert">{issue}</p>}
      {files.map((file, i) => {
        const inferred = autoTarget(file);
        const target = manual ? { storeName: scope.store.name, reportDate } : inferred;
        const mismatch = manual && inferred && (inferred.storeName !== scope.store.name || inferred.reportDate !== reportDate);
        return <div className="ss-line" key={i}>
          <span>{file.name}<br />{target ? target.storeName + " · " + target.reportDate : "분류 불가"}
            {mismatch && <strong className="ss-warning"> · 파일명의 스토어나 날짜와 다릅니다.</strong>}
          </span>
          <button type="button" aria-label={file.name + " 취소"} className="button"
            onClick={() => { setFiles(files.filter((_, index) => i !== index)); setError(""); }}>취소</button>
        </div>;
      })}
      <button type="button" className="button primary" disabled={!!issue || !files.length || !!error}
        onClick={() => void upload()}>{results.length && files.length ? "실패 파일 재시도" : "광고 업로드"} ({files.length}개)</button>
    </fieldset>
    {progress && <p role="status">{progress}</p>}
    {error && <p className="ss-warning ss-notice" role="alert">{error}</p>}
    {results.length > 0 && <div role="status">
      <h3>저장 {results.filter(row => row.success).length}개 · 실패 {results.filter(row => !row.success).length}개</h3>
      {results.map(row => <div className="ss-line" key={row.fileName}>
        <span>{row.fileName}<br />{row.storeName} {row.reportDate}</span>
        <span className={row.warning || !row.success ? "ss-warning" : ""}>{row.success ? row.warning ?? "저장 완료" : row.error ?? "저장 실패"}</span>
      </div>)}
    </div>}
  </article>;
}

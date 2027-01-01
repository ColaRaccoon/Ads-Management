import { validDate } from "./date";

type Source = Pick<File, "name" | "size">;
export type UploadResult = { fileName: string; success: boolean; storeName?: string; reportDate?: string; warning?: string; error?: string };

export function autoTarget(file: Source) {
  const parts = /^(\d{2})(\d{2})(\d{2})_(인피니티|파티마)(?:메인|서브)?\.xlsx$/i.exec(file.name.normalize("NFC"));
  if (!parts) return null;
  const reportDate = "20" + parts[1] + "-" + parts[2] + "-" + parts[3];
  return validDate(reportDate) ? { storeName: parts[4] + "스토어", reportDate } : null;
}

export function uploadIssue(files: Source[], manualDate?: string) {
  if (manualDate !== undefined && !validDate(manualDate)) return "보고일을 확인해 주세요.";
  if (manualDate === undefined && files.length > 100) return "자동 분류는 한 번에 최대 100개까지 가능합니다.";
  const names = new Set<string>();
  for (const file of files) {
    const name = file.name.normalize("NFC").toLowerCase();
    if (!name.endsWith(".xlsx") || file.size < 1 || file.size > 10 * 1024 * 1024) return "비어 있지 않은 10MiB 이하 XLSX 파일만 선택해 주세요.";
    if (names.has(name)) return "동일한 파일명이 있습니다. 중복을 제거해 주세요.";
    if (manualDate === undefined && /^\d{4}-\d{2}-\d{2}_판매성과\.xlsx$/.test(name)) {
      return name + "은 판매성과 보고서입니다. 해당 파일을 취소하고 네이버 광고 보고서만 업로드해 주세요.";
    }
    if (manualDate === undefined && !autoTarget(file)) return "자동 분류할 수 없는 파일의 이름과 날짜를 확인해 주세요.";
    names.add(name);
  }
  return "";
}

export function uploadBatches(files: File[], manual?: { storeId: string; reportDate: string }) {
  if (!files.length || uploadIssue(files, manual?.reportDate) || (manual && !manual.storeId)) throw new Error("Invalid upload");
  const size = manual ? 10 : 100;
  const batches = [];
  for (let i = 0; i < files.length; i += size) {
    const body = new FormData();
    if (manual) {
      body.append("storeId", manual.storeId);
      body.append("reportDate", manual.reportDate);
    }
    const sources = files.slice(i, i + size);
    for (const file of sources) body.append("files", file);
    batches.push({ body, sources });
  }
  return batches;
}

export function confirmedResults(sources: Source[], items: UploadResult[]) {
  if (!Array.isArray(items) || items.length !== sources.length) throw new Error("Incomplete upload results");
  const byName = new Map(items.map(item => [item.fileName.normalize("NFC"), item]));
  return sources.map(file => {
    const row = byName.get(file.name.normalize("NFC"));
    if (typeof row?.success !== "boolean") throw new Error("Unknown upload result");
    return row;
  });
}

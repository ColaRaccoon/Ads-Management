"use client";

import { useQuery } from "@tanstack/react-query";
import { apiGet } from "@/lib/api";
import { DataTable } from "@/components/data-table";

type Metric = {
  id:string; name:string; campaign:string|null; set:string|null; missing:boolean;
  spend:string; clicks:string|null; linkClicks:string|null; impressions:string|null; purchases:string|null;
};
type Review = {day:string; observedAt:string; published:number;
  levels:{level:string; spend:string; rows:Metric[]}[]};
const names:Record<string,string> = {ad_account:"계정",campaign:"캠페인",adset:"광고세트",ad:"광고"};

export function MetaReview({runId,day}:{runId:string;day:string}) {
  const result = useQuery({
    queryKey:["meta-review",runId,day],retry:false,
    queryFn:()=>apiGet<Review>(`/sync-runs/${runId}/meta-review?day=${day}`)
  });
  if(result.isError) return <p role="alert">원본을 열 수 없습니다. 실행 이력에서 수집 날짜와 보관 여부를 확인하세요.</p>;
  if(!result.data) return <p role="status">보관한 원본을 확인하고 있습니다.</p>;
  const review=result.data;
  return <section className="panel">
    <h1>{day} Meta 수집 원본</h1>
    <p>{new Date(review.observedAt).toLocaleString("ko-KR",{timeZone:"Asia/Seoul"})} KST 수집 · {review.published ? "집계 반영 "+review.published+"행" : "검토 대기 · 이번 원본은 대시보드 집계에서 제외"}</p>
    <p>단계별 광고비는 각각 같은 기간을 나타냅니다. 합산하지 마세요. 빈 수치는 —로 표시합니다.</p>
    {review.levels.map(group=>{
      const rows=[...group.rows].sort((a,b)=>Number(b.missing)-Number(a.missing));
      const missing=rows.filter(r=>r.missing).length;
      return <details key={group.level} open={missing>0} style={{marginBlock:16}}>
        <summary>{names[group.level]} {rows.length}행 · USD {group.spend}{missing>0 && " · 상위 정보 누락 "+missing+"행"}</summary>
        <DataTable rows={rows} getRowKey={r=>r.id} columns={[
          {key:"name",header:"이름",render:r=><>{r.missing && <strong>상위 정보 누락 · </strong>}{r.name}<br/>{r.id}</>},
          {key:"parent",header:"캠페인 / 광고세트",render:r=>[r.campaign,r.set].filter(Boolean).join(" / ")||"—"},
          {key:"cost",header:"광고비 (USD)",render:r=>r.spend},
          {key:"imps",header:"노출",render:r=>r.impressions??"—"},
          {key:"clicks",header:"클릭",render:r=>r.clicks??"—"},
          {key:"links",header:"링크 클릭",render:r=>r.linkClicks??"—"},
          {key:"buy",header:"구매",render:r=>r.purchases??"—"}
        ]}/>
      </details>;
    })}
    <a href="/storefront">수집 이력으로 돌아가기</a>
  </section>;
}

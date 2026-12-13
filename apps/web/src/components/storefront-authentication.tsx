"use client";

import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { apiGet, apiPost } from "@/lib/api";
import { storefrontError, storefrontTime, STOREFRONT_QUERY_OPTIONS } from "@/lib/storefront-display";
import { StorefrontConnection } from "@/types/storefront";

type Authentication = {
  state: string; expiresAt: string | null; collectionCutoffAt: string | null;
  expiryKind: string; canRefresh: boolean; canReconnect: boolean;
  reconnectHelp: string; checkedAt: string | null; message?: string;
};
const labels: Record<string, string> = { READY: "인증 등록됨", EXPIRING: "인증 만료 임박",
  REAUTH_REQUIRED: "인증 복구 필요", BLOCKED: "연결 차단", UNVERIFIED: "인증 미확인" };

export function StorefrontAuthentication({ connection, canManage, onRefresh }: {
  connection: StorefrontConnection; canManage: boolean; onRefresh: () => Promise<unknown>;
}) {
  const [help, setHelp] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const authentication = useQuery({ ...STOREFRONT_QUERY_OPTIONS,
    queryKey: ["storefront-authentication", connection.id, connection.updatedAt],
    queryFn: () => apiGet<Authentication>(`/source-connections/${connection.id}/authentication`)
  });
  const refresh = useMutation({
    mutationFn: () => apiPost<Authentication>(`/source-connections/${connection.id}/authentication/refresh`,
      { expectedUpdatedAt: connection.updatedAt }),
    onSuccess: async result => {
      setNotice(result.message ?? "인증 상태를 확인했습니다.");
      await Promise.allSettled([authentication.refetch(), onRefresh()]);
    },
    onError: async () => { setNotice(null); setHelp(true); await Promise.allSettled([authentication.refetch(), onRefresh()]); }
  });
  const reconnect = useMutation({
    mutationFn: () => connection.provider === "CAFE24" ? apiPost<{ authorizeUrl: string }>(`/cafe24/connections/${connection.id}/authorize`) :
      apiPost<{ authorizeUrl: string }>(`/source-connections/${connection.id}/authentication/authorize`, { expectedUpdatedAt: connection.updatedAt }),
    onSuccess: ({ authorizeUrl }) => {
      const url = new URL(authorizeUrl);
      const valid = connection.provider === "CAFE24" ? url.hostname === `${connection.externalAccountId}.cafe24api.com` && url.pathname === "/api/v2/oauth/authorize" :
        connection.provider === "META" ? url.hostname === "www.facebook.com" && url.pathname === "/v26.0/dialog/oauth" :
          url.hostname === "accounts.google.com" && url.pathname === "/o/oauth2/v2/auth";
      if (url.protocol !== "https:" || url.username || url.password || url.port || !valid) throw new Error("인증 주소를 확인할 수 없습니다.");
      window.location.assign(url.href);
    }
  });
  const data = authentication.data;
  const busy = refresh.isPending || reconnect.isPending;
  return <div className="collection-authentication" aria-label={`${connection.provider} 인증 관리`}>
    <div><strong>{data ? labels[data.state] ?? "인증 확인 필요" : authentication.isError ? "인증 조회 실패" : "인증 조회 중"}</strong>
      <span> · {data?.expiryKind === "REFRESH_TOKEN" ? "갱신 인증 만료" : "인증 만료"} {storefrontTime(data?.expiresAt ?? connection.credentialExpiresAt)}</span></div>
    {connection.provider === "META" && data?.collectionCutoffAt ? <span className="collection-attention">수집 차단 시작 {storefrontTime(data.collectionCutoffAt)} · 만료 7일 전</span> : null}
    {connection.provider === "GOOGLE" ? <span className="muted">접근 토큰 자동 갱신 · 개인 인증의 만료일은 제공되지 않음</span> : null}
    {connection.provider === "CAFE24" ? <span className="muted">수집 시 자동 갱신 · 갱신 인증이 만료되면 다시 연결</span> : null}
    {canManage ? <div className="collection-date-actions">
      <button type="button" className="button" disabled={busy || !data || data.state === "BLOCKED" ||
        (connection.provider !== "META" && !data.canRefresh)} onClick={() => { setNotice(null); refresh.mutate(); }}>
        {refresh.isPending ? "인증 처리 중…" : connection.provider === "META" && !data?.canRefresh ? "인증 확인" : "인증 갱신"}</button>
      <button type="button" className="button" disabled={busy || !data || data.state === "BLOCKED"}
        onClick={() => data?.canReconnect ? reconnect.mutate() : setHelp(value => !value)}>
        {data?.canReconnect ? "다시 연결" : "재연결 안내"}</button>
      {authentication.isError ? <button type="button" className="button" onClick={() => authentication.refetch()}>상태 다시 조회</button> : null}
    </div> : <span className="muted">인증 변경은 설정 관리 권한 필요</span>}
    {help && data ? <p role="status">{data.reconnectHelp}</p> : null}
    {notice ? <p role="status">{notice}</p> : null}
    {refresh.isError || reconnect.isError ? <p role="alert">{storefrontError(refresh.error ?? reconnect.error)} 인증 복구가 완료되지 않았습니다.</p> : null}
  </div>;
}

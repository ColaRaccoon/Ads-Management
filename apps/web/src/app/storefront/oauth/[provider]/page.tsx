"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { apiPost } from "@/lib/api";

export default function ProviderOauthCallbackPage() {
  const started = useRef(false);
  const [status, setStatus] = useState("인증 결과를 확인하고 있습니다…");
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const url = new URL(window.location.href), provider = url.pathname.split("/").at(-1)?.toUpperCase();
    const state = url.searchParams.get("state"), code = url.searchParams.get("code");
    const error = url.searchParams.has("error");
    // Remove one-use authorization material from the visible URL before any further navigation.
    window.history.replaceState(null, "", url.pathname);
    if (error || !state || !code || !provider || !["META", "GOOGLE"].includes(provider)) {
      setFailed(true); setStatus("로그인이 취소되었거나 인증 요청이 올바르지 않습니다. 데이터 수동 수집에서 다시 연결을 시작하세요."); return;
    }
    void apiPost("/source-connections/authentication/complete", { provider, state, code }).then(() => {
      setStatus("인증을 연결했습니다. 수집이 중지된 계정은 수집 재개 후 필요한 날짜를 선택하세요.");
    }).catch(() => {
      setFailed(true); setStatus("인증을 저장하지 못했습니다. 기존 연결 계정과 같은 계정인지 확인하고, 데이터 수동 수집에서 다시 연결을 시작하세요.");
    });
  }, []);
  return <section className="page"><div className="panel"><h1>데이터 수집 인증 연결</h1>
    <p role={failed ? "alert" : "status"}>{status}</p>
    <Link className="button primary" href="/storefront">데이터 수동 수집으로 돌아가기</Link>
  </div></section>;
}

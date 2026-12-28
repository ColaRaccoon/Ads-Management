import { Suspense } from "react";
import { SmartstorePage } from "@/features/smartstore/smartstore-page";

export default function Page() {
  return <Suspense fallback={<section className="page" aria-busy="true">스마트스토어 조회 중…</section>}>
    <SmartstorePage tab="mappings" />
  </Suspense>;
}

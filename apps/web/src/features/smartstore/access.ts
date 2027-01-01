"use client";

import { useQuery } from "@tanstack/react-query";
import type { AuthUser } from "@/features/auth/auth-types";
import { useAuth } from "@/features/auth/use-auth";
import { apiRequest } from "@/lib/api";

export const api = "/smartstore/v1";
export const tabs = [
  ["orders", "주문 데이터"], ["mappings", "매핑 관리"], ["uploads", "광고 업로드"], ["profits", "순익 분석"]
] as const;
export type Tab = typeof tabs[number][0];
export type Capabilities = { enabled: boolean; tabletCheck?: boolean; fakePurchase?: boolean; sync: boolean; syncAll?: boolean; recalculate?: boolean; mapping: boolean; upload: boolean };
export const capabilityKey = (userId: string) => ["smartstore", userId, "capabilities"] as const;

export function isManager(user: AuthUser | null) {
  return !!user && user.isActive && user.inviteStatus === "ACTIVE" &&
    (user.role === "ADMIN" || user.role === "SUPER_ADMIN");
}

export function useSmartstoreAccess() {
  const { user, can } = useAuth();
  const allowed = isManager(user) && can("data.read");
  const access = useQuery({
    queryKey: capabilityKey(user?.id ?? ""),
    queryFn: ({ signal }) => apiRequest<Capabilities>(api + "/capabilities", { signal, cache: "no-store" }),
    enabled: allowed,
    staleTime: 30_000,
    retry: false
  });
  const flags = allowed && access.isSuccess && access.data?.enabled === true ? access.data : null;
  return { allowed, flags, access };
}

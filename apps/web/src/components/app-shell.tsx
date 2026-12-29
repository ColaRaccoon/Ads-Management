"use client";

import Link from "next/link";
import { useQueryClient } from "@tanstack/react-query";
import { usePathname, useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";
import {
  Activity,
  BarChart3,
  ClipboardList,
  History,
  Home,
  LogOut,
  Menu,
  Package,
  Settings,
  ShieldCheck,
  ShoppingCart,
  Shuffle,
  TableProperties,
  TrendingUp,
  Upload,
  Users
} from "lucide-react";
import { Permission, roleLabel } from "@/features/auth/auth-types";
import { useAuth } from "@/features/auth/use-auth";
import { tabs, useSmartstoreAccess } from "@/features/smartstore/access";
import { influencerListOptions, influencerResource } from "@/features/influencers/influencer-queries";
import { DateRangePicker } from "./date-range-picker";
import { GoogleDateRangePicker } from "./google-date-range-picker";

type NavItem = {
  href: string;
  label: string;
  icon: typeof Home;
  requiredPermission: Permission;
};

const navGroups: Array<{ label: string; items: NavItem[] }> = [
  { label: "제품 통합", items: [
    { href: "/products/performance", label: "제품 통합 성과", icon: BarChart3, requiredPermission: "data.read" },
    { href: "/products/mappings", label: "제품명과 배분 설정", icon: Settings, requiredPermission: "data.read" }
  ] },
  {
    label: "자사몰",
    items: [
      { href: "/storefront", label: "데이터 수동 수집", icon: History, requiredPermission: "data.read" },
      { href: influencerResource, label: "인플루언서 성과측정", icon: Users, requiredPermission: "data.read" },
      { href: "/dashboard", label: "Meta Dashboard", icon: Home, requiredPermission: "data.read" },
      { href: "/uploads", label: "자사몰 데이터 업로드", icon: Upload, requiredPermission: "data.read" },
      { href: "/sales", label: "Cafe24 판매 / 상품 마진", icon: ShoppingCart, requiredPermission: "data.read" },
      { href: "/campaigns", label: "Meta Campaigns", icon: BarChart3, requiredPermission: "data.read" },
      { href: "/adsets", label: "Meta Adsets", icon: TableProperties, requiredPermission: "data.read" },
      { href: "/ads", label: "Meta Ads", icon: Package, requiredPermission: "data.read" },
      { href: "/creative-trends", label: "Meta 소재 추이", icon: TrendingUp, requiredPermission: "data.read" },
      { href: "/daily-report", label: "Meta Daily Report", icon: ClipboardList, requiredPermission: "data.read" },
      { href: "/mappings", label: "Meta 제품·매핑", icon: Shuffle, requiredPermission: "data.read" },
      { href: "/change-logs", label: "Meta Change Logs", icon: History, requiredPermission: "data.read" }
    ]
  },
  {
    label: "Google",
    items: [
      { href: "/google/dashboard", label: "Google 요약", icon: Home, requiredPermission: "data.read" },
      { href: "/google/campaigns", label: "Google 캠페인", icon: BarChart3, requiredPermission: "data.read" },
      { href: "/google/mappings", label: "Google 상품 연결", icon: Shuffle, requiredPermission: "data.read" },
      { href: "/google/profit", label: "Google 마진", icon: TableProperties, requiredPermission: "data.read" },
      { href: "/google/daily-report", label: "Google Daily Report", icon: ClipboardList, requiredPermission: "data.read" },
      { href: "/google/diagnostics", label: "Google 데이터 점검", icon: TableProperties, requiredPermission: "data.read" }
    ]
  },
  {
    label: "쿠팡",
    items: [
      { href: "/coupang/dashboard", label: "Coupang Dashboard", icon: Home, requiredPermission: "data.read" },
      { href: "/coupang/uploads", label: "Coupang Uploads", icon: Upload, requiredPermission: "data.read" },
      { href: "/coupang/products", label: "쿠팡 상품 설정", icon: Settings, requiredPermission: "data.read" },
      { href: "/coupang/profit", label: "Coupang Profit Table", icon: TableProperties, requiredPermission: "data.read" },
      { href: "/coupang/ads", label: "Coupang Ads Analysis", icon: Package, requiredPermission: "data.read" },
      { href: "/coupang/daily-report", label: "Coupang Daily Report", icon: ClipboardList, requiredPermission: "data.read" },
      { href: "/coupang/mappings", label: "쿠팡 매핑관리", icon: Shuffle, requiredPermission: "data.read" }
    ]
  },
  {
    label: "관리",
    items: [
      { href: "/settings/users", label: "사용자 관리", icon: Users, requiredPermission: "users.manage" },
      { href: "/settings/security-audit", label: "보안 감사", icon: ShieldCheck, requiredPermission: "audit.read" }
    ]
  }
];

const smartstoreGroup = {
  label: "스마트스토어",
  items: tabs.map(([tab, label]): NavItem => ({
    href: "/smartstore/" + tab,
    label,
    icon: ({ orders: ShoppingCart, mappings: Shuffle, uploads: Upload, profits: TrendingUp })[tab],
    requiredPermission: "data.read"
  }))
};

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const { user, can, logout } = useAuth();
  const queryClient = useQueryClient();
  const { flags } = useSmartstoreAccess();
  const onSmartstore = pathname.startsWith("/smartstore/");
  const [menuOpen, setMenuOpen] = useState(false);
  const visibleGroups = visibleNavGroups(can, !!flags);
  const prefetchInfluencers = () => {
    void queryClient.prefetchQuery(influencerListOptions(1));
  };
  return (
    <div className={onSmartstore ? "app-shell smartstore-shell" : "app-shell"}>
      <aside className="sidebar" id="site-navigation" data-open={onSmartstore && menuOpen}>
        <div className="brand">
          <strong>Meta Ads Performance Hub</strong>
          <span>CSV performance operations</span>
        </div>
        {pathname === "/mappings" && (
          <button className="button mp-menu" type="button" aria-controls="app-navigation"
            aria-expanded={menuOpen} onClick={() => setMenuOpen(open => !open)}>
            <Menu size={16} />{menuOpen ? "메뉴 닫기" : "전체 메뉴"}
          </button>
        )}
        <nav className="nav" id="app-navigation">
          {visibleGroups.map((group) => (
            <div className="nav-group" key={group.label}>
              <span className="nav-group-label">{group.label}</span>
              {group.items.map((item) => {
                const Icon = item.icon;
                const active = pathname === item.href || (item.href !== "/storefront" && pathname.startsWith(`${item.href}/`));
                const prefetchData = item.href === influencerResource && !active ? prefetchInfluencers : undefined;
                if (onSmartstore && item.href.startsWith("/smartstore/")) return (
                  <Suspense key={item.href} fallback={null}>
                    <SmartstoreLink item={item} active={active} close={() => setMenuOpen(false)} />
                  </Suspense>
                );
                return (
                  <Link key={item.href} className={active ? "active" : ""} href={item.href}
                    onClick={menuOpen ? () => setMenuOpen(false) : undefined}
                    onMouseEnter={prefetchData} onFocus={prefetchData} onNavigate={prefetchData}>
                    <Icon size={17} />
                    {item.label}
                  </Link>
                );
              })}
            </div>
          ))}
        </nav>
      </aside>
      <main className="main">
        <header className="topbar">
          <div className="toolbar">
            {onSmartstore && <button type="button" className="button smartstore-menu" aria-expanded={menuOpen}
              aria-controls="site-navigation" onClick={() => setMenuOpen(open => !open)}><Menu size={16} />전체 메뉴</button>}
            <Activity size={18} color="#146c63" />
            <strong>운영 대시보드</strong>
          </div>
          <Suspense fallback={<div className="toolbar" />}>
            {onSmartstore || pathname === "/products/performance" || pathname === "/storefront/influencers" || pathname.startsWith("/storefront/oauth/") ? null : pathname.startsWith("/google/") ? <GoogleDateRangePicker /> : <DateRangePicker />}
          </Suspense>
          <div className="account-toolbar">
            <div className="account-summary">
              <strong>{user?.name ?? "사용자"}</strong>
              <span>{user?.username ?? user?.email ?? "식별자 없음"} · {roleLabel(user?.role)}</span>
            </div>
            <button className="button" type="button" onClick={() => void logout()}>
              <LogOut size={15} />
              로그아웃
            </button>
          </div>
        </header>
        {children}
      </main>
    </div>
  );
}

export function visibleNavGroups(can: (permission: Permission) => boolean, showSmartstore = false) {
  const groups = showSmartstore ? [...navGroups.slice(0, -1), smartstoreGroup, ...navGroups.slice(-1)] : navGroups;
  return groups
    .map((group) => ({
      ...group,
      items: group.items.filter((item) => can(item.requiredPermission))
    }))
    .filter((group) => group.items.length > 0);
}

function SmartstoreLink({ item, active, close }: { item: NavItem; active: boolean; close: () => void }) {
  const search = useSearchParams();
  const params = new URLSearchParams();
  for (const key of ["storeId", "dateFrom", "dateTo"]) {
    const value = search.get(key);
    if (value) params.set(key, value);
  }
  const Icon = item.icon;
  return <Link className={active ? "active" : ""} aria-current={active ? "page" : undefined}
    href={params.size ? item.href + "?" + params : item.href} onClick={close}>
    <Icon size={17} />{item.label}
  </Link>;
}

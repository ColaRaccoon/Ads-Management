import {
  Body, ConflictException, Controller, Get, Header, HttpCode, NotFoundException, Post, Req,
  UseGuards, applyDecorators,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type { Request } from "express";
import type { AuthenticatedUser } from "../auth/auth.types";
import { CurrentUser, Public, RequirePermissions } from "../auth/route-decorators";
import { SmartstoreAdminGuard } from "./access";
import { input, invalid, type Input } from "./query";
import { authenticateDevice, denied, NativeTabletCheck, proofHash, requireNativeRequest, tabletCheckEnabled, tabletDevice } from "./tablet-device";

type Check = {
  id: string; actor: string; code: string; expires: number; verified?: number;
};
const noStore = () => Header("Cache-Control", "private, no-store");
const admin = () => applyDecorators(noStore(), HttpCode(200), UseGuards(SmartstoreAdminGuard),
  RequirePermissions("data.read", "operations.run", "settings.manage"));

// Standalone deployment for the installed v0.1 app. No collection controller,
// grant, page, confirmation, database or Naver client is wired into this route.
// A restart simply loses the check. Run on a single replica.
@Controller("smartstore/v1/tablet")
export class TabletCheckController {
  private active?: Check;
  private used = new Map<string, number>();

  private current() {
    if (!tabletCheckEnabled()) throw new NotFoundException();
    if (this.active && this.active.expires <= Date.now()) this.active = undefined;
    return this.active;
  }

  private owner(user: AuthenticatedUser, req?: Request) {
    const check = this.current();
    if (!user?.id || user.role !== "SUPER_ADMIN" ||
        (req && req.headers.origin !== tabletDevice()?.origin)) denied();
    return check?.actor === user.id ? check : undefined;
  }

  @Get("check")
  @admin()
  status(@CurrentUser() user: AuthenticatedUser) {
    const check = this.owner(user);
    return { check: check ? { id: check.id, expires: check.expires, verified: check.verified ?? null } : null };
  }

  @Post("check")
  @admin()
  start(@CurrentUser() user: AuthenticatedUser, @Req() req: Request, @Body() body: Input) {
    this.owner(user, req);
    const raw = input(body, ["code"]).code;
    if (typeof raw !== "string" || !/^[0-9a-fA-F]{16}$/.test(raw)) invalid();
    const code = raw.toLowerCase();
    const now = Date.now();
    for (const [key, until] of this.used) if (until <= now) this.used.delete(key);
    if (this.active || this.used.size >= 512 || this.used.has(code)) {
      throw new ConflictException("진행 중인 확인을 종료한 후 새 코드를 사용해 주세요.");
    }
    this.used.set(code, now + 86400000);
    this.active = { id: randomUUID(), actor: user.id, code, expires: now + 180000 };
    return this.status(user);
  }

  @Post("check/end")
  @admin()
  end(@CurrentUser() user: AuthenticatedUser, @Req() req: Request, @Body() body: Input) {
    const check = this.owner(user, req);
    if (!check || input(body, ["id"]).id !== check.id) denied();
    this.active = undefined;
    return { check: null };
  }

  @Post("claim")
  @NativeTabletCheck()
  @Public()
  @HttpCode(200)
  @noStore()
  claim(@Req() req: Request, @Body() body: Input) {
    const check = this.current();
    requireNativeRequest(req);
    if (!check || check.verified || proofHash(body?.proof).slice(0, 16) !== check.code) denied();
    authenticateDevice(body);
    check.verified = Date.now();
    check.expires = check.verified + 300000;
    check.code = "";
    // Deliberately omit jobId, stores and date. The v0.1 client stops here
    // and shows its generic no-job notice. The authenticated web UI confirms success.
    return { verified: true };
  }
}

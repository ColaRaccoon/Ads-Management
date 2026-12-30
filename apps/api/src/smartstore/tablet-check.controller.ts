import {
  Body, ConflictException, Controller, Get, Header, HttpCode, NotFoundException, Post, Req,
  ForbiddenException, Inject, UseGuards, applyDecorators,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type { Request } from "express";
import type { AuthenticatedUser } from "../auth/auth.types";
import { CurrentUser, Public, RequirePermissions } from "../auth/route-decorators";
import { SmartstoreAdminGuard } from "./access";
import { SmartstoreReader } from "./connection";
import { TabletPreview, minutes } from "./tablet-preview";
import { issueTabletForm, previewEnabled, tabletTargets } from "./tablet-vault";
import { savingEnabled } from "./tablet-save";
import { safeFailure } from "./runtime";
import { input, invalid, type Input } from "./query";
import { authenticateDevice, denied, NativeTabletCheck, proofHash, requireNativeRequest, tabletCheckEnabled, tabletDevice } from "./tablet-device";

type Check = {
  id: string; actor: string; code: string; expires: number; verified?: number;
  preview?: TabletPreview;
};
const noStore = () => Header("Cache-Control", "private, no-store");
const admin = () => applyDecorators(noStore(), HttpCode(200), UseGuards(SmartstoreAdminGuard),
  RequirePermissions("data.read", "operations.run", "settings.manage"));

// The web owner must confirm after the device completes every selected store.
@Controller("smartstore/v1/tablet")
export class TabletCheckController {
  private active?: Check;
  private used = new Map<string, number>();
  private timer?: NodeJS.Timeout;
  constructor(@Inject(SmartstoreReader) private readonly reader?: SmartstoreReader) {}

  private clear() {
    clearTimeout(this.timer);
    this.active?.preview?.dispose();
    this.active = undefined;
  }
  private expire(check: Check) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (this.active === check && !check.preview?.saving) this.clear();
    }, Math.max(1, check.expires - Date.now()));
    this.timer.unref();
  }

  private current() {
    if (!tabletCheckEnabled()) throw new NotFoundException();
    if (this.active && !this.active.preview?.saving && this.active.expires <= Date.now()) this.clear();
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
    return {
      ...(previewEnabled() ? { options: tabletTargets().map(t => t.name), saveEnabled: savingEnabled() } : {}),
      check: check ? { id: check.id, expires: check.expires, verified: check.verified ?? null,
        ...(check.preview ? { preview: check.preview.summary() } : {}) } : null,
    };
  }

  @Post("check")
  @admin()
  start(@CurrentUser() user: AuthenticatedUser, @Req() req: Request, @Body() body: Input) {
    this.owner(user, req);
    this.begin(user, input(body, ["code"]).code);
    return this.status(user);
  }

  private available(raw: unknown) {
    if (typeof raw !== "string" || !/^[0-9a-fA-F]{16}$/.test(raw)) invalid();
    const code = raw.toLowerCase();
    const now = Date.now();
    for (const [key, until] of this.used) if (until <= now) this.used.delete(key);
    if (this.active || this.used.size >= 512 || this.used.has(code)) {
      throw new ConflictException("진행 중인 확인을 종료한 후 새 코드를 사용해 주세요.");
    }
    return code;
  }
  private begin(user: AuthenticatedUser, raw: unknown, preview?: TabletPreview) {
    const code = this.available(raw);
    this.used.set(code, Date.now() + 86400000);
    this.active = { id: randomUUID(), actor: user.id, code, expires: Date.now() + 180000, preview };
    this.expire(this.active);
  }

  @Post("preview")
  @admin()
  async preview(@CurrentUser() user: AuthenticatedUser, @Req() req: Request, @Body() body: Input) {
    this.owner(user, req);
    if (!previewEnabled() || !this.reader) denied();
    const { code, date, selection } = input(body, ["code", "date", "selection"]);
    this.available(code);
    if (selection !== "both" && selection !== "0" && selection !== "1") invalid();
    const targets = tabletTargets().filter((_, i) => selection === "both" || String(i) === selection)
      .map(({ storeId, channelNo }) => ({ storeId, channelNo }));
    const preview = await TabletPreview.prepare(this.reader, date, targets);
    this.begin(user, code, preview);
    return this.status(user);
  }

  @Post("confirm")
  @admin()
  async confirm(@CurrentUser() user: AuthenticatedUser, @Req() req: Request, @Body() body: Input) {
    const check = this.owner(user, req);
    const { id, date, count } = input(body, ["id", "date", "count"]);
    if (!savingEnabled() || !check?.verified || !check.preview || id !== check.id) denied();
    try {
      await check.preview.confirm(user.id, check.id, date, count);
    } catch (error) {
      if (error instanceof ForbiddenException) denied();
      throw safeFailure(error);
    } finally {
      if (!check.preview.saving && check.expires <= Date.now()) this.clear();
    }
    return this.status(user);
  }

  @Post("check/end")
  @admin()
  end(@CurrentUser() user: AuthenticatedUser, @Req() req: Request, @Body() body: Input) {
    const check = this.owner(user, req);
    if (!check || input(body, ["id"]).id !== check.id) denied();
    if (check.preview?.saving) throw new ConflictException();
    this.clear();
    return this.status(user);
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
    const digest = authenticateDevice(body);
    check.verified = Date.now();
    check.expires = check.verified + (check.preview ? minutes : 300000);
    this.expire(check);
    check.code = "";
    if (check.preview) {
      if (!previewEnabled()) denied();
      return check.preview.claim(check.id, digest);
    }
    // Deliberately omit jobId, stores and date. The v0.1 client stops here
    // and shows its generic no-job notice. The authenticated web UI confirms success.
    return { verified: true };
  }

  private approved(req: Request, body: Input) {
    requireNativeRequest(req);
    const check = this.current();
    if (!check?.verified || !check.preview || check.id !== body?.jobId || !previewEnabled()) denied();
    return check.preview;
  }

  @Post("grant")
  @NativeTabletCheck()
  @Public()
  @HttpCode(200)
  @noStore()
  grant(@Req() req: Request, @Body() body: Input) {
    return this.approved(req, body).grant(body, issueTabletForm);
  }

  @Post("page")
  @NativeTabletCheck()
  @Public()
  @HttpCode(200)
  @noStore()
  page(@Req() req: Request, @Body() body: Input) {
    return this.approved(req, body).page(body);
  }
}

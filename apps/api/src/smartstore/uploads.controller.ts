import { Controller, HttpCode, PayloadTooLargeException, Post, Req, Res, UseGuards } from "@nestjs/common";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import multer from "multer";
import type { Request, Response } from "express";
import { CurrentUser, RequirePermissions } from "../auth/route-decorators";
import type { AuthenticatedUser } from "../auth/auth.types";
import { hostedUploadEnabled, patimaImportUrl, SmartstoreAdminGuard, unavailable, verifyPatimaWriter } from "./access";
import { day, identifier, input, invalid, store } from "./query";
import { mutate, safeFailure } from "./runtime";
import { busy, requireAction } from "./write-control";
import { createSmartstoreDomain, requestSnapshotScope, type SmartstoreDomain } from "./domain";

let receiving = false;

// Keep the PC connection out of the generic writer, mapping and sync routes.
async function runUpload<T>(actorId: string, storeId: string | undefined,
  work: (domain: Pick<SmartstoreDomain, "ads" | "database">) => Promise<T>) {
  if (!hostedUploadEnabled()) {
    return mutate("upload", actorId, async (domain, session) => {
      if (storeId) await store(session, storeId, true);
      return work(domain);
    });
  }
  const domain = createSmartstoreDomain({
    actorId,
    connectionString: patimaImportUrl(),
    assertWrite: async client => {
      if (!hostedUploadEnabled() || !await verifyPatimaWriter(client, "ad_excel_uploads")) unavailable();
    },
  });
  try {
    return await work(domain);
  } catch (error) {
    throw safeFailure(error, "upload");
  } finally {
    await domain.close();
  }
}

@Controller("smartstore/v1")
@UseGuards(SmartstoreAdminGuard)
export class SmartstoreUploads {
  @Post("uploads/batches")
  @HttpCode(200)
  @RequirePermissions("imports.manage")
  async upload(
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    requireAction("upload");
    if (!req.is("multipart/form-data")) invalid();
    if (receiving) busy();
    receiving = true;
    let path: string | undefined;
    try {
      // Generated directory and opaque file names. Never join a client-supplied path.
      path = await mkdtemp(join(tmpdir(), "smartstore-"));
      const parse = multer({
        dest: path,
        limits: { fileSize: 10 * 1024 * 1024, files: 100, fields: 2, fieldSize: 256, fieldNameSize: 60 },
      }).array("files", 100);
      try {
        await new Promise<void>((resolve, reject) =>
          parse(req, res, (err) => (err ? reject(err) : resolve())),
        );
      } catch (error) {
        if (error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE")
          throw new PayloadTooLargeException();
        invalid("업로드 파일과 항목 수를 확인해 주세요.");
      }
      const files = req.files;
      if (!Array.isArray(files) || !files.length || req.aborted) invalid();
      const body = input(req.body, ["storeId", "reportDate"]);
      const manual = "storeId" in body || "reportDate" in body;
      if (manual && files.length > 10) invalid();
      const storeId = manual ? identifier(body.storeId) : undefined;
      const reportDate = manual ? day(body.reportDate) : undefined;
      return await runUpload(user.id, storeId, async domain => {
        const scope = requestSnapshotScope({ method: "POST", path: "ad-uploads/batch", body: { storeId } });
        return domain.database.withSnapshot(scope, async () => {
          if (storeId && reportDate) {
            const { data } = await domain.ads.previewUploads(storeId, reportDate, files);
            const storeName = domain.database.getSnapshot().stores.find((s) => s.id === storeId)?.name;
            return {
              items: data.results.map((item) => ({
                fileName: item.fileName,
                success: item.success,
                storeName,
                reportDate,
                error: item.success
                  ? undefined
                  : item.limitExceeded
                    ? item.message
                    : "날짜·형식·중복 여부를 확인해 주세요.",
              })),
            };
          }
          const { data } = await domain.ads.uploadBatch(files);
          return {
            items: data.items.map((item) => ({
              fileName: item.originalFileName,
              success: true,
              storeName: item.storeName,
              reportDate: item.reportDate,
            })),
          };
        });
      });
    } finally {
      try {
        if (path) await rm(path, { recursive: true, force: true, maxRetries: 3 });
      } finally {
        receiving = false;
      }
    }
  }
}

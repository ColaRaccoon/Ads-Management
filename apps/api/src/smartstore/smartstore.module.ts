import { Module } from "@nestjs/common";
import { SmartstoreUploads } from "./uploads.controller";
import { SmartstoreMappings } from "./mappings.controller";
import { SmartstoreSync } from "./sync.service";
import { SmartstoreReader } from "./connection";
import { SmartstoreController } from "./smartstore.controller";
import { SmartstoreAdminGuard } from "./access";

@Module({
  controllers: [SmartstoreController, SmartstoreMappings, SmartstoreUploads],
  providers: [SmartstoreAdminGuard, SmartstoreReader, SmartstoreSync],
})
export class SmartstoreModule {}

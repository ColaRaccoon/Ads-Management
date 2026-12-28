import { BadRequestException, Injectable } from "@nestjs/common";
import { DatabaseService } from "./database.service";
import { ensureStoreExists } from "./helpers";
import { OperationService } from "./operation.service";

@Injectable()
export class StoreService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly operationService: OperationService,
  ) {}

  ensureWritable(storeId: string) {
    const store = ensureStoreExists(this.databaseService.getSnapshot(), storeId);
    if (!store.isActive) {
      throw new BadRequestException({
        success: false,
        message: "비활성화된 스토어에는 쓰기 작업을 할 수 없습니다.",
        errors: [{ field: "storeId", reason: "STORE_INACTIVE" }],
      });
    }
    if (this.operationService.hasRunningOperation(storeId)) {
      throw new BadRequestException({
        success: false,
        message: "실행 중인 작업이 있어 지금은 쓰기 작업을 할 수 없습니다.",
        errors: [{ field: "storeId", reason: "STORE_WRITE_BUSY" }],
      });
    }
  }
}

import { ConflictException, Injectable, NotFoundException, type OnModuleDestroy } from "@nestjs/common";
import { smartstoreFlags, smartstoreUrl, unavailable } from "./access";
import { type SmartstoreDomain, createSmartstoreDomain, requestSnapshotScope } from "./domain";
import type { OrderSyncBatchView } from "./domain/shared";
import { drain, mutate } from "./runtime";
import { day, identifier, input, invalid, type Input } from "./query";
import { requireAction } from "./write-control";

function present(batch: OrderSyncBatchView) {
  function counts(value: Record<string, unknown> | null) {
    if (!value) return null;
    return Object.fromEntries(
      Object.entries(value).filter(
        ([key, v]) =>
          (/Count$/.test(key) && typeof v === "number") ||
          (["summaryStatus", "stage"].includes(key) && typeof v === "string" && /^[A-Z_]{1,48}$/.test(v)),
      ),
    );
  }
  return {
    ...batch,
    statusUrl: "/backend-api/smartstore/v1/sync-batches/" + batch.batchId,
    items: batch.items.map((item) => ({
      ...item,
      progress: counts(item.progress),
      result: counts(item.result),
      error: item.error
        ? {
            code: "ORDER_SYNC_ERROR",
            category: "SYNC",
            safeMessage: batch.homeRoute
              ? "주문 수집을 완료하지 못했습니다. 집 회선 연결과 네이버 등록 IP, 스토어 인증을 확인해 주세요."
              : "주문 수집을 완료하지 못했습니다. 스토어 인증과 수집 범위를 확인해 주세요.",
            actionHint: "실패한 스토어만 재시도할 수 있습니다.",
            retryable: item.error.retryable,
          }
        : null,
    })),
  };
}
async function view(domain: SmartstoreDomain, id?: string) {
  return domain.database.withOrderSyncBatchPage({ id, page: 1, pageSize: id ? 1 : 25 }, (ids) =>
    ids.map((key) => domain.batches.get(key)),
  );
}
function checkBatch(batch: OrderSyncBatchView | undefined) {
  if (!batch) throw new NotFoundException();
  return batch;
}
type Command = "start" | "retry-failed" | "resume" | "retry-summary";

export function requestRoute(value: unknown, allowed: boolean, command: Command) {
  if (value === undefined) return undefined;
  if (value !== true || command === "retry-summary") invalid();
  if (!allowed) throw new ConflictException("집 회선을 사용할 수 없습니다. 설정과 연결 상태를 확인해 주세요.");
  return true as const;
}

@Injectable()
export class SmartstoreSync implements OnModuleDestroy {
  private pending?: {
    key: string;
    fingerprint: string;
    accepted: Promise<OrderSyncBatchView>;
    done: Promise<void>;
  };
  async onModuleDestroy() {
    await this.pending?.done;
  }

  async history(id?: string) {
    if (!smartstoreFlags().enabled) throw new NotFoundException();
    if (id !== undefined) identifier(id);
    const domain = createSmartstoreDomain({
      connectionString: smartstoreUrl(),
      assertWrite: async () => unavailable(),
    });
    try {
      const items = (await view(domain, id)).map(present);
      return id ? checkBatch(items[0]) : { items };
    } finally {
      await domain.close();
    }
  }

  async execute(actor: string, command: Command, body: Input, source?: string) {
    requireAction("sync");
    input(
      body,
      command === "start" ? ["idempotencyKey", "allStores", "storeId", "date", "homeRoute"] : ["idempotencyKey", "homeRoute"],
    );
    const homeRoute = requestRoute(body.homeRoute, smartstoreFlags().homeSync === true, command);
    const key = identifier(body.idempotencyKey);
    if (key.length < 8) invalid();
    const date = command === "start" ? day(body.date) : undefined;
    if (date && date > new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10)) invalid();
    const storeId = command === "start" && body.allStores === false ? identifier(body.storeId) : undefined;
    if (command === "start" && !storeId && (body.allStores !== true || body.storeId != null)) invalid();
    if (command === "start" && !storeId && !smartstoreFlags().syncAll) throw new NotFoundException();
    const id = command === "start" ? undefined : identifier(source);
    const fingerprint = JSON.stringify([command, id, storeId, date, homeRoute]);
    if (this.pending?.key === key) {
      if (this.pending.fingerprint !== fingerprint) throw new ConflictException();
      return this.pending.accepted;
    }
    if (command === "resume" && this.pending) {
      const running = await this.pending.accepted;
      if (running.batchId === id) {
        if (running.homeRoute !== homeRoute) throw new ConflictException();
        return running;
      }
    }
    let resolve!: (batch: OrderSyncBatchView) => void;
    let reject!: (error: unknown) => void;
    const accepted = new Promise<OrderSyncBatchView>((ok, fail) => {
      resolve = ok;
      reject = fail;
    });
    const done = mutate("sync", actor, async (domain, session) => {
      // Keep the writer lease through processing. The client receives the persisted batch immediately.
      const path = id
        ? "order-sync-batches/" + id + "/" + command
        : storeId
          ? "stores/" + storeId + "/order-sync"
          : "stores/order-sync-all";
      const scope = requestSnapshotScope({ method: "POST", path, params: { id, storeId } });
      const batch = await domain.database.withSnapshot(scope, async () => {
        const data = domain.database.getSnapshot();
        const stores = data.stores.filter((s) => !storeId || s.id === storeId);
        if (
          !stores.length ||
          stores.some((s) => s.platformType !== "NAVER_SMARTSTORE") ||
          (storeId && !stores[0].isActive)
        )
          invalid();
        if (command === "start")
          return domain.batches.enqueue(
            { mode: "MANUAL", dateFrom: date, dateTo: date, idempotencyKey: key, homeRoute },
            storeId,
          );
        if (!id) invalid();
        const previous = domain.batches.get(id);
        if (command !== "retry-summary" && previous.homeRoute !== homeRoute)
          throw new ConflictException("기존 작업과 동일한 회선으로만 재개할 수 있습니다.");
        if (previous.counts.target > 1 && !smartstoreFlags().syncAll) throw new NotFoundException();
        if (
          !previous.items.some((item) => item.operationId) ||
          previous.items.some(
            (item) =>
              !stores.some((store) => store.id === item.storeId) ||
              (item.operationId &&
                !data.operations.some(
                  (op) => op.id === item.operationId && op.requestJson?.origin === "SMARTSTORE",
                )),
          )
        )
          invalid();
        if (command === "retry-failed") return domain.batches.enqueue({ idempotencyKey: key, homeRoute }, undefined, id);
        if (command === "retry-summary") {
          for (const item of previous.items) {
            if (item.result?.summaryStatus !== "WARNING" || !item.operationId) continue;
            const dates = Array.isArray(item.result.affectedDates) ? item.result.affectedDates.map(day) : [];
            if (!dates.length) continue;
            const result = await domain.summaries.refreshStoreDateListBestEffort({
              storeId: item.storeId,
              dates,
              reason: "ORDER_SYNC",
            });
            if (result)
              await domain.database.commitOrderSync((draft) => {
                const op = draft.operations.find(
                  (o) => o.id === item.operationId && o.storeId === item.storeId,
                );
                if (op?.resultJson)
                  Object.assign(op.resultJson, {
                    summaryStatus: "SUCCEEDED",
                    summaryWarning: null,
                    summaryRecalculation: result,
                    summaryUpdatedAt: new Date().toISOString(),
                  });
              });
          }
          return domain.batches.get(id);
        }
        return previous;
      });
      resolve(present(batch));
      if (command !== "retry-summary")
        await drain(
          domain,
          session,
          batch.items.flatMap((i) => (i.operationId ? [i.operationId] : [])),
          300000,
        );
    }, homeRoute)
      .catch((error) => {
        reject(error);
        // A persisted but unfinished batch is recoverable via explicit resume.
        if (!(error instanceof ConflictException))
          console.warn("Smart Store sync interrupted. Check stored batch status.");
      })
      .finally(() => {
        if (this.pending?.done === done) this.pending = undefined;
      });
    if (!this.pending) this.pending = { key, fingerprint, accepted, done };
    return accepted;
  }
}

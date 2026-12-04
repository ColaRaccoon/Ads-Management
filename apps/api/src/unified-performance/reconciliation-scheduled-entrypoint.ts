import { runReconciliation } from "./reconciliation-entrypoint";
import { reconciliationOptions } from "./reconciliation";

/** Naver's small stored-result refresh must not wait behind broad source scans
 * or historical catch-up. Each pass closes its own restricted-role DB client.
 * Both retain fingerprint comparison, normal publication and historical rotation.
 */
export async function runScheduledReconciliation(
  run = runReconciliation,
  emit: (value: Record<string, unknown>) => void = value => process.stdout.write(`${JSON.stringify(value)}\n`),
  now = new Date()
) {
  const through = reconciliationOptions([], now).through;
  const passes = [
    { phase: "naver-priority", args: ["--platform=NAVER", "--lookback=2", "--limit=8", "--deadline-seconds=45"] },
    { phase: "all-platforms", args: ["--lookback=2", "--limit=24", "--deadline-seconds=150"] }
  ];
  let failed = false;
  for (const pass of passes) {
    try {
      const result = await run([`--through=${through}`, ...pass.args]);
      emit({ event: "unified.reconciliation", phase: pass.phase, ...result });
      if (result.failed || result.discoveryFailures.length) failed = true;
    } catch (error) {
      // Provider/DB errors may contain SQL or credentials. Emit a code only.
      const code = (error as { code?: unknown })?.code;
      emit({ event: "unified.reconciliation", phase: pass.phase, status: "FAILED",
        ...(typeof code === "string" && /^P\d{4}$/.test(code) ? { databaseCode: code } : {}) });
      failed = true;
    }
  }
  return { failed };
}

if (require.main === module) {
  if (process.argv.length !== 2) {
    process.stderr.write("INVALID_SCHEDULED_RECONCILIATION_ARGUMENTS\n");
    process.exitCode = 1;
  } else {
    runScheduledReconciliation().then(result => { if (result.failed) process.exitCode = 1; })
      .catch(() => { process.stderr.write("UNIFIED_SCHEDULED_RECONCILIATION_FAILED\n"); process.exitCode = 1; });
  }
}

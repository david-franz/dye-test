import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { RunReport } from '../run/run'

/** What the JSON report adds to a run's report (spec §14). */
export interface ReportContext {
  /** The YAML scenario the run came from, if any. */
  scenario?: { name: string; file: string }
  /** The account the guard confirmed. */
  account?: string
  /** `matched` (default) keeps payloads of matched and near-miss observations; `none` drops them. */
  payloads?: 'matched' | 'none'
}

/**
 * A run's JSON report: the run report plus its scenario and account. With `payloads: 'none'`,
 * observations keep only their metadata and HTTP exchanges lose their bodies, for environments
 * where payloads are sensitive.
 */
export function reportJson(
  report: RunReport,
  context: ReportContext = {},
): Record<string, unknown> {
  const redact = context.payloads === 'none'
  return {
    version: 1,
    runId: report.runId,
    name: report.name,
    ...(context.scenario ? { scenario: context.scenario } : {}),
    environment: report.environment,
    ...(context.account ? { account: context.account } : {}),
    ...(report.localstack ? { localstack: true } : {}),
    status: report.status,
    startedAt: new Date(report.startedAt).toISOString(),
    durationMs: report.durationMs,
    entries: report.entries,
    observations: redact
      ? report.observations.map(({ body: _body, attributes: _attributes, ...rest }) => rest)
      : report.observations,
    cleanup: report.cleanup,
    warnings: report.warnings,
    ...(report.error ? { error: report.error } : {}),
    exchanges: redact
      ? report.exchanges.map(({ requestBody: _req, responseBody: _res, ...rest }) => rest)
      : report.exchanges,
    ...(report.ledgerFile ? { ledgerFile: report.ledgerFile } : {}),
  }
}

/** Writes `<dir>/<runId>.json` and returns its path. */
export async function writeRunReport(
  dir: string,
  report: RunReport,
  context: ReportContext = {},
): Promise<string> {
  await mkdir(dir, { recursive: true })
  const file = join(dir, `${report.runId}.json`)
  await writeFile(file, `${JSON.stringify(reportJson(report, context), null, 2)}\n`)
  return file
}

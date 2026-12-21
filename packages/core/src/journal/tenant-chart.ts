/**
 * A tenant's chart of accounts, stored and versioned (issue #213).
 *
 * `postMovement()`, `openAccount()` and accruals read the latest version in
 * their own transaction, so every way of posting (the library, the command
 * line and the server) uses the same codes. A tenant with no stored chart
 * posts with `DEFAULT_CHART`, or the chart its caller passes.
 *
 * A new version affects lines posted from then on. Balances already posted
 * stay where they are; `moveAccount()` (`nostro chart move`) moves them.
 */
import type { Store } from '../store/index.js'
import type { StoredChart, TenantChart } from './chart.js'
import { validateChart } from './chart.js'

export interface SetTenantChartOptions {
  readonly store: Store
  readonly tenantId: string
  /** The chart as JSON: one code per role, the cash template and the rules. */
  readonly chart: StoredChart | unknown
  /** Why it changed; kept with the version. */
  readonly note?: string
}

/** Check a chart and store it as the tenant's next version. */
export async function setTenantChart(options: SetTenantChartOptions): Promise<TenantChart> {
  const chart = validateChart(options.chart)
  return options.store.transaction((tx) =>
    tx.insertTenantChart({ tenantId: options.tenantId, chart, ...(options.note === undefined ? {} : { note: options.note }) }),
  )
}

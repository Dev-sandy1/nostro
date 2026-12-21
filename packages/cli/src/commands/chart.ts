/**
 * `nostro chart <sub-command> [options]`
 *
 * Supported sub-commands:
 *   show     The tenant's chart: the latest version, or --version n (issue #213)
 *   set      Store a new version of the tenant's chart from a JSON file (issue #213)
 *   history  Every version of the tenant's chart (issue #213)
 *   move     Migrate all balances from one account code to another (issue #55)
 */
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { CHART_ROLES, DEFAULT_STORED_CHART, chartJson, moveAccount, setTenantChart, tenantChartJson } from '@nostro-labs/nostro'
import { COMMON, UsageError, date, flag, integer, positionals, string, tenant } from '../args.js'
import type { Command } from '../command.js'
import { COMMON_HELP, withStore } from '../command.js'
import { json, table, write } from '../io.js'

export const chart: Command = {
  name: 'chart',
  summary: 'Show, set and version the chart of accounts, and move balances',
  usage: '<show|set|history|move> [options]',
  help: `The tenant's chart of accounts: one code per role, a cash template and posting rules.

Every way of posting (reconcile, resolve, post, open, serve) reads the tenant's latest stored chart.
A tenant that has set none posts with the default chart.

Subcommands:
  show [--version <n>]       The latest chart, or version n. Without a stored chart, the default.
  set <file> [--note <text>] Store the chart in <file> (JSON) as the next version. It applies to
                             lines posted from then on; balances already posted stay where they are
                             (move them with "nostro chart move").
  history                    Every version, oldest first.
  move                       Move all balances from one account code to another in one auditable
                             entry. Cash accounts (assets:stellar:*) are refused.

The chart file:
  {
    "cash": "assets:stellar:{network}:{account}",
    "receivable": "1200-receivable",
    ...one code for each of: ${CHART_ROLES.join(', ')}
    "rules": [{ "label": "support", "role": "receivable", "metadataKey": "department",
                "metadataValue": "support", "account_code": "1210-receivable-support" }]
  }
  Refused: an empty code, a cash template without {account}, a missing role, a cash code another
  role uses, a rule with an empty account_code, and two rules with the same label.

Options:
  --version <n>        show: this version instead of the latest
  --note <text>        set: why the chart changed; move: entry description
  --from <code>        move: source account code
  --to <code>          move: destination account code
  --effective-at <date> move: date the entry is posted (default: now)
${COMMON_HELP}`,
  options: {
    ...COMMON,
    from: { type: 'string' },
    to: { type: 'string' },
    note: { type: 'string' },
    version: { type: 'string' },
    'effective-at': { type: 'string' },
  },
  async run(args, io) {
    const [sub, file] = positionals(args, 2)
    const tenantId = tenant(args, io)
    const isJson = flag(args, 'json')

    if (sub === 'show') {
      if (file !== undefined) throw new UsageError(`Unexpected argument ${JSON.stringify(file)}.`)
      const version = string(args, 'version') === undefined ? undefined : integer(args, 'version', 1)
      return withStore(args, io, async (store) => {
        const stored = await store.getTenantChart(tenantId, version)
        if (stored === null && version !== undefined) throw new UsageError(`Tenant ${tenantId} has no chart version ${version}.`)
        if (isJson) {
          await write(io.stdout, json(stored === null ? { version: null, note: null, createdAt: null, chart: chartJson(DEFAULT_STORED_CHART) } : tenantChartJson(stored)))
          return 0
        }
        const shown = stored?.chart ?? DEFAULT_STORED_CHART
        await write(io.stdout, stored === null
          ? 'No stored chart: posting uses the default chart.\n\n'
          : `Chart version ${stored.version}, set ${stored.createdAt.toISOString()}${stored.note === null ? '' : ` (${stored.note})`}\n\n`)
        await write(io.stdout, table([['Role', 'Code'], ['cash', shown.cash], ...CHART_ROLES.map((role) => [role, shown[role]])]))
        if (shown.rules.length > 0) {
          await write(io.stdout, '\nRules, first match wins:\n')
          await write(io.stdout, table([
            ['Rule', 'Matches', 'Code'],
            ...shown.rules.map((rule, i) => [
              rule.label ?? `#${i}`,
              Object.entries(rule).filter(([k]) => k !== 'label' && k !== 'account_code').map(([k, v]) => `${k}=${String(v)}`).join(' ') || '(everything)',
              rule.account_code,
            ]),
          ]))
        }
        return 0
      })
    }

    if (sub === 'set') {
      if (file === undefined) throw new UsageError('chart set requires a JSON file: nostro chart set <file> [--note <text>].')
      const note = string(args, 'note')
      const path = resolve(io.cwd, file)
      let parsed: unknown
      try {
        parsed = JSON.parse(await readFile(path, 'utf8'))
      } catch (error) {
        throw new UsageError(`Cannot read chart file ${path}: ${error instanceof Error ? error.message : String(error)}`)
      }
      return withStore(args, io, async (store) => {
        const stored = await setTenantChart({ store, tenantId, chart: parsed, ...(note === undefined ? {} : { note }) })
        if (isJson) {
          await write(io.stdout, json(tenantChartJson(stored)))
        } else {
          await write(io.stdout, `Stored chart version ${stored.version} for ${tenantId}.\n`)
          await write(io.stdout, 'It applies to lines posted from now on; balances already posted stay in their accounts.\n')
          await write(io.stdout, 'To move an old balance: nostro chart move --from <old code> --to <new code>\n')
        }
        return 0
      })
    }

    if (sub === 'history') {
      if (file !== undefined) throw new UsageError(`Unexpected argument ${JSON.stringify(file)}.`)
      return withStore(args, io, async (store) => {
        const versions = await store.listTenantCharts(tenantId)
        if (isJson) {
          await write(io.stdout, json({ versions: versions.map(tenantChartJson) }))
        } else if (versions.length === 0) {
          await write(io.stdout, 'No stored chart: posting uses the default chart.\n')
        } else {
          await write(io.stdout, table([
            ['Version', 'Set at', 'Rules', 'Note'],
            ...versions.map((v) => [String(v.version), v.createdAt.toISOString(), String(v.chart.rules.length), v.note ?? '']),
          ]))
        }
        return 0
      })
    }

    if (sub !== 'move') {
      throw new UsageError(`Unknown chart subcommand ${JSON.stringify(sub)}. Use show, set, history or move.`)
    }
    if (file !== undefined) throw new UsageError(`Unexpected argument ${JSON.stringify(file)}.`)

    const from = string(args, 'from')
    const to = string(args, 'to')
    if (from === undefined) throw new UsageError('chart move requires --from <code>.')
    if (to === undefined) throw new UsageError('chart move requires --to <code>.')

    const note = string(args, 'note')
    const effectiveAt = date(args, 'effective-at')

    return withStore(args, io, async (store) => {
      const result = await moveAccount({
        store,
        tenantId,
        from,
        to,
        ...(note !== undefined ? { note } : {}),
        ...(effectiveAt !== undefined ? { effectiveAt } : {}),
      })

      if (isJson) {
        await write(io.stdout, `${JSON.stringify({ moved: result.moved, assets: result.assets }, null, 2)}\n`)
      } else if (result.moved === 0) {
        await write(io.stdout, `Nothing to move: ${from} has a zero balance in every asset.\n`)
      } else {
        await write(io.stdout, `Moved ${result.moved} balance(s) from "${from}" to "${to}" (assets: ${result.assets.join(', ')}).\n`)
      }
      return 0
    })
  },
}

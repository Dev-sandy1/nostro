import {
  DEFAULT_DISCOVERY_MAX_ACCOUNTS,
  ValidationError,
  discoverAllRules,
  discoverSponsoredAccounts,
  discoveryRuleJson,
  isAccountId,
  isValidAccountId,
} from '@nostro-labs/nostro'
import { COMMON, NETWORK, RATE_LIMIT, UsageError, flag, integer, network, positionals, rateLimit, string, tenant } from '../args.js'
import type { Command } from '../command.js'
import { COMMON_HELP, NETWORK_HELP, RATE_LIMIT_HELP, horizonClient, withStore } from '../command.js'
import { json, table, write } from '../io.js'

function requireSponsor(args: Parameters<Command['run']>[0]): string {
  const sponsor = string(args, 'sponsor')
  if (sponsor === undefined || sponsor.trim() === '') {
    throw new UsageError('Pass --sponsor G....')
  }
  if (!isAccountId(sponsor) || !isValidAccountId(sponsor)) {
    throw new UsageError(`${JSON.stringify(sponsor)} is not a valid G... sponsor account id.`)
  }
  return sponsor
}

export const discover: Command = {
  name: 'discover',
  summary: 'Find and watch customer wallets sponsored by a platform account',
  usage: '<add|list|remove|run> [options]',
  help: `Manages sponsor-based wallet discovery rules per tenant (#183). A rule queries Horizon
GET /accounts?sponsor=G... and adds every wallet whose own account sponsor matches the rule
(ignoring trustline-only sponsorships and any discovered wallet removed via DELETE /v1/accounts).

Subcommands:
  add               Add or update a discovery rule for --sponsor G...
  list              List discovery rules and their last run status
  remove            Remove a discovery rule for --sponsor G...
  run               Run discovery immediately (for all rules or one --sponsor)

Options:
  --sponsor <G...>  Sponsoring account id (add, remove, or filter run)
  --max <n>         Maximum discovered wallets for the rule (default 1000)
${NETWORK_HELP}
${RATE_LIMIT_HELP}
${COMMON_HELP}`,
  options: {
    ...COMMON,
    ...NETWORK,
    ...RATE_LIMIT,
    sponsor: { type: 'string' },
    max: { type: 'string' },
  },
  async run(args, io) {
    const [sub] = positionals(args, 1)
    if (sub === undefined || !['add', 'list', 'remove', 'run'].includes(sub)) {
      throw new UsageError('Usage: nostro discover <add|list|remove|run> [options]')
    }
    const tenantId = tenant(args, io)
    const asJson = flag(args, 'json')

    return withStore(args, io, async (store) => {
      if (sub === 'add') {
        const sponsor = requireSponsor(args)
        const maxAccounts = integer(args, 'max', DEFAULT_DISCOVERY_MAX_ACCOUNTS, 1, 100_000)
        try {
          const rule = await store.transaction((tx) => tx.addDiscoveryRule({ tenantId, sponsor, maxAccounts }))
          if (asJson) {
            await write(io.stdout, json(discoveryRuleJson(rule)))
          } else {
            await write(io.stdout, `Added discovery rule for sponsor ${rule.sponsor} (max ${rule.maxAccounts}).\n`)
          }
          return 0
        } catch (err) {
          if (err instanceof ValidationError) throw new UsageError(err.message)
          throw err
        }
      }

      if (sub === 'list') {
        const rules = await store.listDiscoveryRules(tenantId)
        if (asJson) {
          await write(io.stdout, json(rules.map(discoveryRuleJson)))
          return 0
        }
        if (rules.length === 0) {
          await write(io.stdout, 'No discovery rules.\n')
          return 0
        }
        await write(
          io.stdout,
          table([
            ['SPONSOR', 'MAX', 'LAST RUN', 'COUNT', 'ERROR'],
            ...rules.map((r) => [
              r.sponsor,
              String(r.maxAccounts),
              r.lastRunAt?.toISOString() ?? '-',
              r.lastCount === null ? '-' : String(r.lastCount),
              r.lastError ?? '-',
            ]),
          ]),
        )
        return 0
      }

      if (sub === 'remove') {
        const sponsor = requireSponsor(args)
        const removed = await store.transaction((tx) => tx.removeDiscoveryRule(tenantId, sponsor))
        if (asJson) {
          await write(io.stdout, json({ sponsor, removed }))
        } else {
          await write(io.stdout, removed ? `Removed discovery rule for ${sponsor}.\n` : `No discovery rule for ${sponsor}.\n`)
        }
        return removed ? 0 : 1
      }

      // sub === 'run'
      const client = horizonClient(network(args, io), io, rateLimit(args))
      const sponsorOpt = string(args, 'sponsor')
      if (sponsorOpt !== undefined) {
        const sponsor = requireSponsor(args)
        const report = await discoverSponsoredAccounts({ store, client, tenantId, sponsor })
        if (asJson) await write(io.stdout, json(report))
        else {
          await write(
            io.stdout,
            `Discovery for ${report.sponsor}: added ${report.discovered}, existing ${report.skippedExisting}, ignored ${report.ignoredRemoved}, trustline-only ${report.skippedTrustlineOnly}${report.error ? ` (error: ${report.error})` : ''}.\n`,
          )
        }
        return report.error === null ? 0 : 1
      }

      const reports = await discoverAllRules({ store, client, tenantId })
      if (asJson) await write(io.stdout, json(reports))
      else if (reports.length === 0) await write(io.stdout, 'No discovery rules.\n')
      else {
        for (const report of reports) {
          await write(
            io.stdout,
            `${report.sponsor}: added ${report.discovered}, existing ${report.skippedExisting}, error ${report.error ?? 'none'}\n`,
          )
        }
      }
      return reports.some((r) => r.error !== null) ? 1 : 0
    })
  },
}

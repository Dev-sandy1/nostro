import { randomUUID } from 'node:crypto'
import type { ApiKeyRow } from '@nostro-labs/nostro'
import { NotFoundError } from '@nostro-labs/nostro'
import { ALL_SCOPES, KeyRotationError, generatePlainApiKey, keyDigest, rotateStoredKey, validateNewKeyInput } from '@nostro-labs/server'
import type { Scope } from '@nostro-labs/server'
import { COMMON, CliError, UsageError, database, flag, integer, positionals, string } from '../args.js'
import type { Command } from '../command.js'
import { COMMON_HELP } from '../command.js'
import { clean, json, table, write } from '../io.js'
import { assertCurrent, openStore } from '../store.js'

const HELP = `Manages the API keys that \`nostro serve\` accepts from its store. A key is shown once, when it is
created; only its digest is kept, so a lost key cannot be recovered, only revoked and replaced.
A revoked key is refused on the next request, with no restart, and so is an expired one from the
moment it expires: with the same 401 as a wrong key, so the caller learns nothing.

  nostro keys create --tenant <id> --label <text> --scopes <scope,...> [--expires <date|30d>] [--rate <n>]
  nostro keys list [--tenant <id>]
  nostro keys rotate <id> [--overlap <hours>]
  nostro keys revoke <id>

rotate creates a key with the same tenant, label, scopes and rate, prints it once, and makes the
old key expire after the overlap (default 24 hours), so both work while clients move over. A
revoked or expired key cannot be rotated. list shows each key's state: active, expired or revoked.

Scopes: read, events, webhooks, expectations, exceptions, journal, accounts, audit, operator (see packages/server/README.md).
Keys from NOSTRO_API_KEYS or --keys-file are not in the store, so this command does not list or
revoke them; change those in the environment and restart.

Options:
  --label <text>    What the key is for, e.g. "reporting dashboard" (required for create)
  --scopes <list>   Comma-separated scopes (required for create; a key is never created with silent full access)
  --expires <when>  When the key stops working: a date (2027-01-31), an ISO time, or a span from now
                    in days or hours (30d, 12h). Default: never
  --rate <n>        Requests a minute this key may send. Default: serve's --api-rate (600)
  --overlap <hours> For rotate: how long the old key keeps working beside the new one (default 24; 0 ends it now)
${COMMON_HELP}`

const SUBCOMMANDS = ['create', 'list', 'rotate', 'revoke'] as const

/** `--expires`: a date, an ISO time, or `<n>d` / `<n>h` from now. Must be in the future. */
export function parseExpiry(raw: string, now: Date): Date {
  const span = /^(\d{1,5})([dh])$/.exec(raw.trim())
  let at: Date
  if (span !== null) {
    const n = Number(span[1])
    at = new Date(now.getTime() + n * (span[2] === 'd' ? 86_400_000 : 3_600_000))
  } else if (/^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:\d{2}))?$/.test(raw.trim())) {
    at = new Date(raw.trim())
  } else {
    throw new UsageError(`--expires must be a date (2027-01-31), an ISO time, or a span such as 30d or 12h; not ${clean(raw)}.`)
  }
  if (Number.isNaN(at.getTime())) throw new UsageError(`--expires ${clean(raw)} is not a real date.`)
  if (at.getTime() <= now.getTime()) throw new UsageError('--expires must be in the future.')
  return at
}

/** active, expired or revoked: what a key is now. */
export function keyState(row: ApiKeyRow, now: Date): 'active' | 'expired' | 'revoked' {
  if (row.revokedAt !== null) return 'revoked'
  if (row.expiresAt !== null && row.expiresAt.getTime() <= now.getTime()) return 'expired'
  return 'active'
}

function parseScopes(list: string): Scope[] {
  const names = list.split(',').map((n) => n.trim()).filter((n) => n !== '')
  if (names.length === 0) throw new UsageError(`--scopes needs at least one scope: ${ALL_SCOPES.join(', ')}.`)
  for (const name of names) {
    if (!(ALL_SCOPES as readonly string[]).includes(name)) throw new UsageError(`Unknown scope ${clean(name)}; scopes are ${ALL_SCOPES.join(', ')}.`)
  }
  return [...new Set(names)] as Scope[]
}

const when = (d: Date | null): string => (d === null ? '' : d.toISOString())

export const keys: Command = {
  name: 'keys',
  summary: 'Create, list, rotate and revoke the API keys serve accepts from its store',
  usage: '<create|list|rotate|revoke> [options]',
  help: HELP,
  options: {
    ...COMMON,
    label: { type: 'string' },
    scopes: { type: 'string' },
    expires: { type: 'string' },
    rate: { type: 'string' },
    overlap: { type: 'string' },
  },
  async run(args, io) {
    const [action, ...rest] = positionals(args, 2)
    if (action === undefined || !(SUBCOMMANDS as readonly string[]).includes(action)) {
      throw new UsageError(`keys needs one of: ${SUBCOMMANDS.join(', ')}. See nostro keys --help.`)
    }
    const opened = await openStore(database(args, io), io, { create: false }, args)
    try {
      await assertCurrent(opened)
      const { store } = opened
      if (action === 'create') {
        if (rest.length > 0) throw new UsageError('keys create takes options only.')
        const tenantId = string(args, 'tenant')
        if (tenantId === undefined) throw new UsageError('keys create needs --tenant <id>, without spaces, [ ], or :.')
        const label = string(args, 'label') ?? ''
        if (label.trim() === '') throw new UsageError(`keys create needs --label <text> of 1 to 80 characters.`)
        const scopes = parseScopes(string(args, 'scopes') ?? '')
        let valid: ReturnType<typeof validateNewKeyInput>
        try {
          valid = validateNewKeyInput({ tenant: tenantId, label, scopes }, { allowOperator: true })
        } catch (err) {
          throw new UsageError(err instanceof Error ? err.message : 'Invalid key options.')
        }
        const now = new Date()
        const rawExpiry = string(args, 'expires')
        const expiresAt = rawExpiry === undefined ? null : parseExpiry(rawExpiry, now)
        const ratePerMinute = string(args, 'rate') === undefined ? null : integer(args, 'rate', 0, 1, 1_000_000)
        const plain = generatePlainApiKey()
        const row = await store.transaction((tx) =>
          tx.insertApiKey({
            id: randomUUID(),
            tenantId: valid.tenant,
            label: valid.label,
            digest: keyDigest(plain),
            scopes: valid.scopes,
            createdAt: now,
            expiresAt,
            ratePerMinute,
          }),
        )
        if (flag(args, 'json')) {
          await write(
            io.stdout,
            json({ id: row.id, tenant: valid.tenant, label: valid.label, scopes: valid.scopes, expiresAt: when(row.expiresAt) || null, ratePerMinute: row.ratePerMinute, key: plain }),
          )
        } else {
          const extras = [
            ...(row.expiresAt === null ? [] : [`expires ${when(row.expiresAt)}`]),
            ...(row.ratePerMinute === null ? [] : [`limited to ${row.ratePerMinute} requests a minute`]),
          ]
          await write(
            io.stdout,
            `Created key ${row.id} for tenant ${clean(valid.tenant)} with scopes ${valid.scopes.join(', ')}` +
              `${extras.length === 0 ? '' : `; ${extras.join(', ')}`}.\n` +
              `Key (shown once; store it now):\n${plain}\n`,
          )
        }
        return 0
      }

      if (action === 'rotate') {
        if (rest.length !== 1) throw new UsageError('keys rotate takes one key id.')
        const hours = integer(args, 'overlap', 24, 0, 8_760)
        let rotated: Awaited<ReturnType<typeof rotateStoredKey>>
        try {
          rotated = await rotateStoredKey(store, rest[0]!, { overlapMs: hours * 3_600_000 })
        } catch (err) {
          if (err instanceof KeyRotationError) throw new CliError(clean(err.message))
          throw err
        }
        const { replaced, created, plain } = rotated
        if (flag(args, 'json')) {
          await write(
            io.stdout,
            json({
              id: created.id,
              tenant: created.tenantId,
              label: created.label,
              scopes: created.scopes,
              ratePerMinute: created.ratePerMinute,
              key: plain,
              replaced: { id: replaced.id, expiresAt: when(replaced.expiresAt) || null },
            }),
          )
        } else {
          await write(
            io.stdout,
            `Created key ${created.id} to replace ${replaced.id} (tenant ${clean(created.tenantId)}, scopes ${created.scopes.join(', ')}).\n` +
              `Key ${replaced.id} keeps working until ${when(replaced.expiresAt)}.\n` +
              `Key (shown once; store it now):\n${plain}\n`,
          )
        }
        return 0
      }

      if (action === 'list') {
        if (rest.length > 0) throw new UsageError('keys list takes options only.')
        const tenantId = string(args, 'tenant')
        const rows: ApiKeyRow[] = await store.listApiKeys(tenantId)
        const now = new Date()
        if (flag(args, 'json')) {
          await write(
            io.stdout,
            json(
              rows.map((r) => ({
                id: r.id,
                tenant: r.tenantId,
                label: r.label,
                scopes: r.scopes,
                state: keyState(r, now),
                createdAt: r.createdAt.toISOString(),
                revokedAt: when(r.revokedAt) || null,
                expiresAt: when(r.expiresAt) || null,
                ratePerMinute: r.ratePerMinute,
                replacedBy: r.replacedBy,
                lastUsedAt: when(r.lastUsedAt) || null,
              })),
            ),
          )
        } else if (rows.length === 0) {
          await write(io.stdout, 'No keys.\n')
        } else {
          await write(
            io.stdout,
            table([
              ['ID', 'TENANT', 'LABEL', 'SCOPES', 'STATE', 'CREATED', 'EXPIRES', 'REVOKED', 'RATE', 'LAST USED'],
              ...rows.map((r) => [
                r.id,
                r.tenantId,
                r.label,
                r.scopes.join(','),
                keyState(r, now),
                when(r.createdAt),
                when(r.expiresAt),
                when(r.revokedAt),
                r.ratePerMinute === null ? '' : String(r.ratePerMinute),
                when(r.lastUsedAt),
              ]),
            ]),
          )
        }
        return 0
      }

      // revoke
      if (rest.length !== 1) throw new UsageError('keys revoke takes one key id.')
      try {
        const row = await store.transaction((tx) => tx.revokeApiKey(rest[0]!, new Date()))
        await write(io.stdout, `Key ${row.id} is revoked${row.revokedAt ? ` (since ${when(row.revokedAt)})` : ''}.\n`)
        return 0
      } catch (err) {
        if (err instanceof NotFoundError) throw new CliError(`No key with id ${clean(rest[0]!)}.`)
        throw err
      }
    } finally {
      await opened.store.close()
    }
  },
}


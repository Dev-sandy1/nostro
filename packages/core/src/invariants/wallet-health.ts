/**
 * Wallet health checks (#181): detect frozen trustlines, missing trustlines for
 * expected assets, merged/closed accounts, and low/high spendable balances.
 *
 * Uses CAP-33 reserve calculation: `(2 + subentry_count + num_sponsoring - num_sponsored) * base_reserve`,
 * deducting `selling_liabilities` from balance before comparing XLM limits.
 */
import type { ExceptionRecord, Json, WalletLimit, WalletProblemKind } from '../model/index.js'
import type { AssetId } from '../money/index.js'
import { Money, NATIVE, asset, isNative, issuerOf } from '../money/index.js'
import type { HorizonClient } from '../sources/horizon/client.js'
import { HorizonError } from '../sources/horizon/client.js'
import type { HorizonAccount, HorizonLedgerRecord } from '../sources/horizon/records.js'
import type { Store } from '../store/index.js'

export const DEFAULT_WALLET_CHECK_INTERVAL_SECONDS = 300
const DEFAULT_BASE_RESERVE_STROOPS = 5_000_000n

export interface DetectedWalletProblem {
  readonly problem: WalletProblemKind
  readonly account: string
  readonly asset: AssetId
  readonly amount: Money | null
  readonly detail: string
  readonly evidence: Json
}

export interface WalletCheckReport {
  readonly account: string
  readonly skipped: boolean
  readonly error: string | null
  readonly problems: readonly DetectedWalletProblem[]
  readonly opened: readonly ExceptionRecord[]
  readonly resolved: readonly ExceptionRecord[]
}

export interface SpendableXlmSummary {
  readonly balanceStroops: bigint
  readonly sellingLiabilitiesStroops: bigint
  readonly entries: bigint
  readonly reserveStroops: bigint
  readonly spendableStroops: bigint
  readonly baseReserveInStroops: bigint
}

/** Compute CAP-33 reserve and spendable native XLM balance in stroops. */
export function computeSpendableXlmStroops(
  account: HorizonAccount,
  baseReserveInStroops: bigint = DEFAULT_BASE_RESERVE_STROOPS,
): SpendableXlmSummary {
  const nativeLine = account.balances.find((b) => b.asset_type === 'native')
  const balanceStroops = nativeLine === undefined ? 0n : Money.parse(nativeLine.balance, NATIVE).raw
  const sellingLiabilitiesStroops =
    nativeLine?.selling_liabilities === undefined ? 0n : Money.parse(nativeLine.selling_liabilities, NATIVE).raw
  const rawEntries =
    2 +
    (account.subentry_count ?? 0) +
    (account.num_sponsoring ?? 0) -
    (account.num_sponsored ?? 0)
  const entries = BigInt(Math.max(2, rawEntries))
  const reserveStroops = entries * baseReserveInStroops
  const spendableStroops = balanceStroops - sellingLiabilitiesStroops - reserveStroops
  return {
    balanceStroops,
    sellingLiabilitiesStroops,
    entries,
    reserveStroops,
    spendableStroops,
    baseReserveInStroops,
  }
}

export async function fetchLatestBaseReserveStroops(client: HorizonClient): Promise<bigint> {
  const page = await client.page<HorizonLedgerRecord>('/ledgers', { order: 'desc', limit: 1 })
  const latest = page.records[0]
  if (latest?.base_reserve_in_stroops !== undefined && Number.isFinite(latest.base_reserve_in_stroops)) {
    return BigInt(latest.base_reserve_in_stroops)
  }
  return DEFAULT_BASE_RESERVE_STROOPS
}

function problemKey(assetId: string, problem: string): string {
  return `${assetId}\0${problem}`
}

function extractProblemKey(ex: ExceptionRecord): string | null {
  if (ex.evidence === null || typeof ex.evidence !== 'object' || Array.isArray(ex.evidence)) return null
  const ev = ex.evidence as Record<string, Json>
  const problem = typeof ev.problem === 'string' ? ev.problem : null
  const assetId = typeof ev.asset === 'string' ? ev.asset : NATIVE
  return problem === null ? null : problemKey(assetId, problem)
}

function inspectLiveAccount(
  account: string,
  body: HorizonAccount,
  limits: readonly WalletLimit[],
  expectedCreditAssets: ReadonlySet<AssetId>,
  baseReserveInStroops: bigint,
): DetectedWalletProblem[] {
  const problems: DetectedWalletProblem[] = []
  const heldAssets = new Map<AssetId, { balanceRaw: bigint; sellingRaw: bigint; decimals: number }>()

  for (const line of body.balances) {
    if (line.asset_type === 'liquidity_pool_shares') continue
    const id = line.asset_type === 'native' ? NATIVE : asset(line.asset_code ?? '', line.asset_issuer ?? '')
    const balanceMoney = Money.parse(line.balance, id)
    const sellingMoney =
      line.selling_liabilities === undefined ? Money.zero(id, balanceMoney.decimals) : Money.parse(line.selling_liabilities, id)
    heldAssets.set(id, {
      balanceRaw: balanceMoney.raw,
      sellingRaw: sellingMoney.raw,
      decimals: balanceMoney.decimals,
    })

    if (line.asset_type !== 'native' && line.is_authorized === false) {
      const mayKeepOffers = Boolean(line.is_authorized_to_maintain_liabilities)
      problems.push({
        problem: 'frozen',
        account,
        asset: id,
        amount: null,
        detail: `Trustline for ${id} on ${account} is frozen (is_authorized=false${mayKeepOffers ? '; holder may keep offers' : ''}).`,
        evidence: {
          problem: 'frozen',
          account,
          asset: id,
          isAuthorized: false,
          holderMayKeepOffers: mayKeepOffers,
        },
      })
    }
  }

  for (const assetId of expectedCreditAssets) {
    if (isNative(assetId)) continue
    if (issuerOf(assetId) === account) continue
    if (!heldAssets.has(assetId)) {
      problems.push({
        problem: 'no_trustline',
        account,
        asset: assetId,
        amount: null,
        detail: `Account ${account} has an open expectation in ${assetId} but no trustline for it.`,
        evidence: {
          problem: 'no_trustline',
          account,
          asset: assetId,
        },
      })
    }
  }

  for (const limit of limits) {
    let spendableRaw: bigint
    let decimals = limit.minAmount?.decimals ?? limit.maxAmount?.decimals ?? 7
    let extraEvidence: Record<string, Json> = {}
    if (isNative(limit.asset)) {
      const summary = computeSpendableXlmStroops(body, baseReserveInStroops)
      spendableRaw = summary.spendableStroops
      decimals = 7
      extraEvidence = {
        balance: Money.fromRaw(summary.balanceStroops, NATIVE, 7).toString(),
        sellingLiabilities: Money.fromRaw(summary.sellingLiabilitiesStroops, NATIVE, 7).toString(),
        reserve: Money.fromRaw(summary.reserveStroops, NATIVE, 7).toString(),
        entries: Number(summary.entries),
        baseReserveStroops: summary.baseReserveInStroops.toString(),
      }
    } else {
      const held = heldAssets.get(limit.asset)
      spendableRaw = held === undefined ? 0n : held.balanceRaw - held.sellingRaw
      if (held !== undefined) decimals = held.decimals
    }
    const spendableAbs = spendableRaw < 0n ? 0n : spendableRaw
    const spendableMoney = Money.fromRaw(spendableAbs, limit.asset, decimals)
    const spendableString =
      spendableRaw < 0n
        ? `-${Money.fromRaw(-spendableRaw, limit.asset, decimals).toString()}`
        : spendableMoney.toString()

    if (limit.minAmount !== null && spendableRaw < limit.minAmount.raw) {
      problems.push({
        problem: 'low_balance',
        account,
        asset: limit.asset,
        amount: spendableMoney,
        detail: `Spendable ${limit.asset} on ${account} is ${spendableString}, below minimum ${limit.minAmount.toString()}.`,
        evidence: {
          problem: 'low_balance',
          account,
          asset: limit.asset,
          spendable: spendableString,
          min: limit.minAmount.toString(),
          ...extraEvidence,
        },
      })
    }
    if (limit.maxAmount !== null && spendableRaw > limit.maxAmount.raw) {
      problems.push({
        problem: 'high_balance',
        account,
        asset: limit.asset,
        amount: spendableMoney,
        detail: `Spendable ${limit.asset} on ${account} is ${spendableString}, above maximum ${limit.maxAmount.toString()}.`,
        evidence: {
          problem: 'high_balance',
          account,
          asset: limit.asset,
          spendable: spendableString,
          max: limit.maxAmount.toString(),
          ...extraEvidence,
        },
      })
    }
  }

  return problems
}

export async function checkWallet(options: {
  readonly store: Store
  readonly client: HorizonClient
  readonly tenantId: string
  readonly account: string
  readonly baseReserveInStroops?: bigint
}): Promise<WalletCheckReport> {
  const { store, client, tenantId, account } = options
  let baseReserve = options.baseReserveInStroops
  if (baseReserve === undefined) {
    try {
      baseReserve = await fetchLatestBaseReserveStroops(client)
    } catch (err) {
      return {
        account,
        skipped: true,
        error: err instanceof Error ? err.message : String(err),
        problems: [],
        opened: [],
        resolved: [],
      }
    }
  }

  let body: HorizonAccount | null = null
  let isClosed = false
  try {
    const res = await client.resource<HorizonAccount>(`/accounts/${account}`)
    body = res.body
  } catch (err) {
    if (err instanceof HorizonError && err.status === 404) {
      isClosed = true
    } else {
      // A failed read changes nothing.
      return {
        account,
        skipped: true,
        error: err instanceof Error ? err.message : String(err),
        problems: [],
        opened: [],
        resolved: [],
      }
    }
  }

  const [limits, openExpectations] = await Promise.all([
    store.listWalletLimits({ tenantId, account }),
    store.listExpectations({ tenantId, account, direction: 'credit', status: ['open', 'partially_paid'] }),
  ])
  const expectedAssets = new Set<AssetId>(openExpectations.map((e) => e.amount.asset))

  const detected: DetectedWalletProblem[] = isClosed
    ? [
        {
          problem: 'closed',
          account,
          asset: NATIVE,
          amount: null,
          detail: `Account ${account} returned HTTP 404 (closed or merged away).`,
          evidence: {
            problem: 'closed',
            account,
            asset: NATIVE,
          },
        },
      ]
    : inspectLiveAccount(account, body!, limits, expectedAssets, baseReserve)

  const detectedMap = new Map(detected.map((p) => [problemKey(p.asset, p.problem), p] as const))
  const opened: ExceptionRecord[] = []
  const resolved: ExceptionRecord[] = []

  await store.transaction(async (tx) => {
    const existingOpen = (await tx.listExceptions({ tenantId, code: 'WALLET_PROBLEM', status: 'open' })).filter(
      (ex) => ex.account === account,
    )
    const openByKey = new Map<string, ExceptionRecord>()
    for (const ex of existingOpen) {
      const k = extractProblemKey(ex)
      if (k !== null) openByKey.set(k, ex)
    }

    for (const [k, prob] of detectedMap) {
      if (openByKey.has(k)) continue
      const rec = await tx.openException({
        tenantId,
        code: 'WALLET_PROBLEM',
        account,
        amount: prob.amount,
        detail: prob.detail,
        evidence: prob.evidence,
      })
      opened.push(rec)
    }

    for (const ex of existingOpen) {
      const k = extractProblemKey(ex)
      if (k === null || detectedMap.has(k)) continue
      const res = await tx.resolveException(tenantId, ex.id, {
        status: 'resolved',
        note: `Wallet check cleared ${k.split('\0')[1]} for ${k.split('\0')[0]} on ${account}`,
      })
      resolved.push(res)
    }
  })

  return {
    account,
    skipped: false,
    error: null,
    problems: detected,
    opened,
    resolved,
  }
}

export async function checkAllWallets(options: {
  readonly store: Store
  readonly client: HorizonClient
  readonly tenantId: string
  readonly accounts?: readonly string[]
}): Promise<readonly WalletCheckReport[]> {
  let baseReserve: bigint
  try {
    baseReserve = await fetchLatestBaseReserveStroops(options.client)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const targetAccounts =
      options.accounts ?? (await options.store.listWatchedAccounts(options.tenantId)).map((w) => w.account)
    return targetAccounts.map((account) => ({
      account,
      skipped: true,
      error: msg,
      problems: [],
      opened: [],
      resolved: [],
    }))
  }

  const accounts =
    options.accounts ?? (await options.store.listWatchedAccounts(options.tenantId)).map((w) => w.account)
  const reports: WalletCheckReport[] = []
  for (const account of accounts) {
    reports.push(
      await checkWallet({
        store: options.store,
        client: options.client,
        tenantId: options.tenantId,
        account,
        baseReserveInStroops: baseReserve,
      }),
    )
  }
  return reports
}

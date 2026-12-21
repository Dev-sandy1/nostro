/**
 * The token registry step (#178): fix, at first sight, what an asset is.
 *
 * Classic assets and the native asset carry seven decimals by definition of
 * the network, and every classic asset has a Stellar Asset Contract whose id
 * is derived from the network passphrase and the asset itself
 * (`sacContractId`). Registering a classic asset therefore also registers its
 * `contract:C...` alias, with the classic asset as the canonical id, so a
 * movement that names the SAC and an invoice that names `CODE:ISSUER` are the
 * same money. Contract tokens that are not SACs declare their own decimals
 * over RPC (`readTokenDecimals`) and stay under their own `contract:C...` id.
 *
 * The first registration wins forever: re-registering only refreshes display
 * fields, never `decimals` or the canonical id.
 */
import type { Store, StoreReader, StoreTx } from '../store/index.js'
import {
  NATIVE,
  STROOP_DECIMALS,
  contractAsset,
  contractIdOf,
  isContractAsset,
  isNative,
  parseAsset,
} from '../money/index.js'
import type { AssetId } from '../money/index.js'
import type { NewMovement, TokenRegistration } from '../model/index.js'
import { isValidContractAddress } from '../strkey.js'

export class UnregisteredTokenError extends Error {
  public readonly code = 'UNREGISTERED_TOKEN'
  constructor(
    public readonly asset: AssetId,
    public readonly network: string | null,
  ) {
    const id = asset.startsWith('contract:') ? asset.slice('contract:'.length) : asset
    const netFlag = network === null ? '' : ` --network ${network}`
    super(`Contract token ${asset} is not registered; run "nostro token add ${id}${netFlag}" first.`)
    this.name = 'UnregisteredTokenError'
  }
}

export interface RegisterTokensOptions {
  readonly store: Store
  readonly network: string
  /** The network passphrase; without it a classic asset's SAC id is left null. */
  readonly passphrase?: string | null
  /** Decimals of contract tokens this call may register, by contract asset id. */
  readonly contractDecimals?: Readonly<Record<string, number>>
}

/** Register every asset the movements name, if it is not registered yet. */
export async function registerMovementsTokens(
  movements: readonly NewMovement[],
  options: RegisterTokensOptions,
): Promise<number> {
  const assets = [...new Set(movements.map((m) => m.amount.asset))]
  let registered = 0
  for (const asset of assets) registered += (await registerToken(asset, options)) ? 1 : 0
  return registered
}

/**
 * Register one asset and, for a classic asset, its SAC alias. Returns true
 * when at least one row was new.
 */
export async function registerToken(asset: AssetId, options: RegisterTokensOptions): Promise<boolean> {
  const { store, network } = options
  if (isNative(asset)) {
    if ((await store.getTokenRegistration(network, asset)) !== null) return false
    await inTx(store, (tx) => tx.upsertTokenRegistration({ network, asset, decimals: STROOP_DECIMALS }))
    return true
  }
  if (isContractAsset(asset)) {
    const decimals = options.contractDecimals?.[asset] ?? options.contractDecimals?.[asset.slice('contract:'.length)]
    const existing = await store.getTokenRegistration(network, asset)
    if (existing !== null) return false
    if (decimals === undefined) return false
    await inTx(store, (tx) =>
      tx.upsertTokenRegistration({ network, asset, contractId: asset.slice('contract:'.length), decimals }))
    return true
  }
  const classic = asset
  const existing = await store.getTokenRegistration(network, classic)
  const sac = options.passphrase === undefined || options.passphrase === null
    ? null
    : contractIdOf(classic, options.passphrase)
  await inTx(store, async (tx) => {
    await tx.upsertTokenRegistration({
      network,
      asset: classic,
      contractId: sac,
      decimals: STROOP_DECIMALS,
    })
    if (sac !== null) {
      await tx.upsertTokenRegistration({
        network,
        asset: contractAsset(sac),
        canonicalAsset: classic,
        contractId: sac,
        decimals: STROOP_DECIMALS,
      })
    }
  })
  return existing === null
}

async function inTx<T>(store: Store, fn: (tx: StoreTx) => Promise<T>): Promise<T> {
  return store.transaction(fn)
}

/**
 * The asset id a movement of this token is recorded under: the registry's
 * canonical id for a SAC alias, the id itself otherwise (#178).
 */
export async function canonicalAssetOf(
  store: StoreReader,
  network: string,
  asset: AssetId,
): Promise<AssetId> {
  if (!isContractAsset(asset)) return asset
  const token = await store.getTokenRegistration(network, asset)
  return token?.canonicalAsset ?? asset
}

/**
 * Resolve a user-supplied asset string (`native`, `XLM`, `CODE:ISSUER`,
 * `contract:C...`, or bare `C...`) against the token registry (#178).
 *
 * - Classic assets always have 7 decimals.
 * - Registered contract tokens resolve to their stored `canonicalAsset ?? asset`
 *   and exact `decimals`.
 * - Unregistered contract tokens are refused with `UnregisteredTokenError`.
 */
export async function resolveAssetForAmount(
  store: StoreReader,
  rawAsset: string | undefined,
  network?: string,
): Promise<{ readonly asset: AssetId; readonly decimals: number }> {
  if (rawAsset === undefined || rawAsset === 'native' || rawAsset.toUpperCase() === 'XLM') {
    return { asset: NATIVE, decimals: STROOP_DECIMALS }
  }
  const parsed = isValidContractAddress(rawAsset) ? contractAsset(rawAsset) : parseAsset(rawAsset)
  if (!isContractAsset(parsed)) {
    return { asset: parsed, decimals: STROOP_DECIMALS }
  }
  let reg: TokenRegistration | null = null
  if (network !== undefined) {
    reg = await store.getTokenRegistration(network, parsed)
  } else {
    const matches = (await store.listTokenRegistrations({})).filter((t) => t.asset === parsed)
    if (matches.length === 1) reg = matches[0]!
    else if (matches.length > 1) {
      const sameDecimals = matches.every((m) => m.decimals === matches[0]!.decimals)
      const sameCanonical = matches.every((m) => m.canonicalAsset === matches[0]!.canonicalAsset)
      if (sameDecimals && sameCanonical) reg = matches[0]!
    }
  }
  if (reg === null) {
    throw new UnregisteredTokenError(parsed, network ?? null)
  }
  return {
    asset: reg.canonicalAsset ?? reg.asset,
    decimals: reg.decimals,
  }
}

/**
 * Token metadata over Stellar RPC (#178): decimals, symbol, name and the
 * balance of an address, read through `simulateTransaction`.
 *
 * The envelope sent to `simulateTransaction` is unsigned and involves no key:
 * a transaction whose single operation is `invoke_host_function` calling the
 * token interface method on the contract, with a throwaway source account.
 * RPC only simulates it and returns the method's return value, so a read
 * costs no signature and no fee.
 */
import { decodeAccountAddress, decodeContractAddress } from '../../strkey.js'
import type { SimulateTransactionResult, StellarRpcClient } from './client.js'

export interface TokenMetadata {
  readonly contractId: string
  readonly decimals: number
  readonly symbol: string
  readonly name: string
}

export interface SimulateTokenOptions {
  readonly client: StellarRpcClient
  readonly contractId: string
}

// ─── XDR writer ─────────────────────────────────────────────────────────────

class XdrWriter {
  private readonly chunks: Buffer[] = []
  private length = 0

  int32(value: number): this {
    const b = Buffer.alloc(4)
    b.writeInt32BE(value)
    return this.raw(b)
  }

  int64(value: bigint): this {
    const b = Buffer.alloc(8)
    b.writeBigInt64BE(value)
    return this.raw(b)
  }

  raw(bytes: Buffer): this {
    this.chunks.push(bytes)
    this.length += bytes.length
    return this
  }

  opaque(bytes: Buffer): this {
    return this.raw(bytes)
  }

  opaqueVar(bytes: Buffer): this {
    this.int32(bytes.length)
    this.raw(bytes)
    const pad = (4 - (bytes.length % 4)) % 4
    if (pad > 0) this.raw(Buffer.alloc(pad))
    return this
  }

  toBuffer(): Buffer {
    return Buffer.concat(this.chunks, this.length)
  }
}

/** A throwaway source account: any valid 32-byte ed25519 public key works for simulation. */
const SIMULATION_SOURCE = Buffer.alloc(32, 0x5a)

function scAddressContract(contractId: string, out: XdrWriter): boolean {
  const bytes = decodeContractAddress(contractId)
  if (bytes === null) return false
  out.int32(1) // SC_ADDRESS_TYPE_CONTRACT
  out.opaque(Buffer.from(bytes))
  return true
}

function scValAddress(address: string): Buffer | null {
  const out = new XdrWriter()
  out.int32(18) // SCValType::SCV_ADDRESS
  const account = decodeAccountAddress(address)
  if (account !== null) {
    out.int32(0) // SC_ADDRESS_TYPE_ACCOUNT
    out.int32(0) // PUBLIC_KEY_TYPE_ED25519
    out.opaque(Buffer.from(account))
    return out.toBuffer()
  }
  const contract = decodeContractAddress(address)
  if (contract !== null) {
    out.int32(1) // SC_ADDRESS_TYPE_CONTRACT
    out.opaque(Buffer.from(contract))
    return out.toBuffer()
  }
  return null
}

function scSymbol(value: string, out: XdrWriter): void {
  out.opaqueVar(Buffer.from(value, 'ascii'))
}

const ENVELOPE_TYPE_TX = 2
const OPERATION_TYPE_INVOKE_HOST_FUNCTION = 24
const HOST_FUNCTION_TYPE_INVOKE_CONTRACT = 0

function simulateEnvelope(contractId: string, method: string, args: readonly Buffer[] = []): string | null {
  const out = new XdrWriter()
  out.int32(ENVELOPE_TYPE_TX)
  // Transaction.sourceAccount: MuxedAccount (KEY_TYPE_ED25519 = 0)
  out.int32(0)
  out.opaque(SIMULATION_SOURCE)
  out.int32(100) // fee
  out.int64(1n) // seqNum
  out.int32(0) // cond: PRECOND_NONE
  out.int32(0) // memo: MEMO_NONE
  out.int32(1) // operations length
  out.int32(0) // Operation.sourceAccount: null
  out.int32(OPERATION_TYPE_INVOKE_HOST_FUNCTION)
  out.int32(HOST_FUNCTION_TYPE_INVOKE_CONTRACT)
  if (!scAddressContract(contractId, out)) return null
  scSymbol(method, out)
  out.int32(args.length)
  for (const arg of args) out.raw(arg)
  out.int32(0) // auth: empty SorobanAuthorizationEntry[]
  out.int32(0) // Transaction.ext: 0
  out.int32(0) // signatures: empty
  return out.toBuffer().toString('base64')
}

// ─── Return-value decoding ──────────────────────────────────────────────────

function returnValueOf(result: SimulateTransactionResult): Buffer | null {
  const xdr = result.results?.[0]?.xdr
  if (typeof xdr !== 'string' || xdr === '') return null
  return Buffer.from(xdr, 'base64')
}

/** Read a `u32` (arm 3) or `i32` (arm 4) SCVal. */
function decodeU32(value: Buffer): number | null {
  if (value.length < 8) return null
  const tag = value.readInt32BE(0)
  if (tag !== 3 && tag !== 4) return null
  return tag === 3 ? value.readUInt32BE(4) : value.readInt32BE(4)
}

/** Read a `bytes` (13), `string` (14), or `symbol` (15) SCVal. */
function decodeString(value: Buffer): string | null {
  if (value.length < 8) return null
  const tag = value.readInt32BE(0)
  if (tag !== 13 && tag !== 14 && tag !== 15) return null
  const length = value.readInt32BE(4)
  if (length < 0 || 8 + length > value.length) return null
  return value.subarray(8, 8 + length).toString('utf8')
}

/** Read an `i128` SCVal (arm 10): int64 hi + uint64 lo. */
function decodeI128(value: Buffer): bigint | null {
  if (value.length < 20) return null
  if (value.readInt32BE(0) !== 10) return null
  const hi = value.readBigInt64BE(4)
  const lo = value.readBigUInt64BE(12)
  return (hi << 64n) | lo
}

async function simulateTokenCall(
  options: SimulateTokenOptions,
  method: string,
  args: readonly Buffer[] = [],
): Promise<Buffer | null> {
  const envelope = simulateEnvelope(options.contractId, method, args)
  if (envelope === null) {
    throw new Error(`${JSON.stringify(options.contractId)} is not a contract address.`)
  }
  const result = await options.client.simulateTransaction({ transaction: envelope })
  if (result.error !== undefined) {
    throw new Error(`simulating ${method}() on ${options.contractId} failed: ${result.error}`)
  }
  return returnValueOf(result)
}

/** `decimals(): u32`, read over RPC with an unsigned envelope. */
export async function readTokenDecimals(options: SimulateTokenOptions): Promise<number> {
  const value = await simulateTokenCall(options, 'decimals')
  const decoded = value === null ? null : decodeU32(value)
  if (decoded === null || decoded < 0 || decoded > 38) {
    throw new Error(`${options.contractId} did not return a usable decimals() value.`)
  }
  return decoded
}

/** `symbol(): string`, for display only; it never matches anything. */
export async function readTokenSymbol(options: SimulateTokenOptions): Promise<string> {
  const value = await simulateTokenCall(options, 'symbol')
  return value === null ? '' : (decodeString(value) ?? '')
}

/** `name(): string`, for display only. */
export async function readTokenName(options: SimulateTokenOptions): Promise<string> {
  const value = await simulateTokenCall(options, 'name')
  return value === null ? '' : (decodeString(value) ?? '')
}

/** `balance(address): i128`, in the token's smallest unit. */
export async function readTokenBalance(
  options: SimulateTokenOptions & { readonly address: string },
): Promise<bigint> {
  const arg = scValAddress(options.address)
  if (arg === null) {
    throw new Error(`${JSON.stringify(options.address)} is not a valid Stellar G... or C... address.`)
  }
  const value = await simulateTokenCall(options, 'balance', [arg])
  const decoded = value === null ? null : decodeI128(value)
  return decoded ?? 0n
}

/** decimals, symbol and name in one round of simulations. */
export async function readTokenMetadata(options: SimulateTokenOptions): Promise<TokenMetadata> {
  const [decimals, symbol, name] = await Promise.all([
    readTokenDecimals(options),
    readTokenSymbol(options),
    readTokenName(options),
  ])
  return { contractId: options.contractId, decimals, symbol, name }
}

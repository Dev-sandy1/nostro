/**
 * Asset identity.
 *
 * Stellar assets are identified by a code *and* an issuer. Two assets sharing a
 * code but not an issuer are entirely different assets — a lookalike `USDC`
 * from an arbitrary issuer is not Circle's USDC. Comparing on code alone is a
 * security bug, so this module only ever exposes the canonical form
 * `CODE:ISSUER` (or the sentinel `native` for XLM) and there is deliberately no
 * accessor that returns a bare code for comparison.
 *
 * A third form, `contract:C...`, represents a SEP-41 token that is not a
 * Stellar Asset Contract (#22). It has its own decimals and no classic issuer.
 * A SAC (Stellar Asset Contract) is the same asset as its classic `CODE:ISSUER`
 * form; the two compare equal through the SAC equality helpers below.
 */

import { createHash } from "node:crypto";
import { decodeAccountAddress, encodeContractAddress } from "../strkey.js";

/** Canonical asset identifier: `native`, `CODE:ISSUER`, `contract:C...`, or `pool:<id>`. */
export type AssetId = string & { readonly __brand: "AssetId" };

/** The native asset (XLM). */
export const NATIVE: AssetId = "native" as AssetId;

/** Stellar asset codes are 1-12 alphanumeric characters. */
const CODE_RE = /^[A-Za-z0-9]{1,12}$/;
/** Ed25519 public keys (`G...`) are 56 base32 characters. */
const ISSUER_RE = /^G[A-Z2-7]{55}$/;
/** Stellar contract addresses (`C...`) are 56 base32 characters. */
const CONTRACT_RE = /^C[A-Z2-7]{55}$/;

/** Prefix used in the canonical string form for contract tokens. */
const CONTRACT_PREFIX = "contract:";
const POOL_PREFIX = "pool:";
const POOL_RE = /^[0-9a-f]{64}$/;

/** Build the seven decimal pool share asset for a Stellar liquidity pool. */
export function poolAsset(poolId: string): AssetId {
  if (!POOL_RE.test(poolId)) throw new InvalidAssetError(`Invalid liquidity pool id ${JSON.stringify(poolId)}: expected 64 lowercase hex digits.`);
  return `${POOL_PREFIX}${poolId}` as AssetId;
}

export function isPoolAsset(id: AssetId): boolean { return id.startsWith(POOL_PREFIX); }
export function poolIdOf(id: AssetId): string | null { return isPoolAsset(id) ? id.slice(POOL_PREFIX.length) : null; }

export class InvalidAssetError extends Error {
  public readonly code = "INVALID_ASSET";
  constructor(message: string) {
    super(message);
    this.name = "InvalidAssetError";
  }
}

/** Build a canonical `AssetId` from a code and issuer. */
export function asset(code: string, issuer: string): AssetId {
  if (!CODE_RE.test(code)) {
    throw new InvalidAssetError(
      `Invalid asset code ${JSON.stringify(code)}: expected 1-12 alphanumeric characters.`,
    );
  }
  if (!ISSUER_RE.test(issuer)) {
    throw new InvalidAssetError(
      `Invalid asset issuer ${JSON.stringify(issuer)}: expected a 56-character G... address.`,
    );
  }
  return `${code}:${issuer}` as AssetId;
}

/**
 * Build a canonical `AssetId` for a SEP-41 contract token (#22).
 * The text form is `contract:C...` so it sorts and compares unambiguously
 * and can never be confused with a `CODE:ISSUER` whose code happens to be
 * "contract".
 */
export function contractAsset(contractId: string): AssetId {
  if (!CONTRACT_RE.test(contractId)) {
    throw new InvalidAssetError(
      `Invalid contract id ${JSON.stringify(contractId)}: expected a 56-character C... address.`,
    );
  }
  return `${CONTRACT_PREFIX}${contractId}` as AssetId;
}

/** True when the asset id represents a SEP-41 contract token. */
export function isContractAsset(id: AssetId): boolean {
  return id.startsWith(CONTRACT_PREFIX);
}

/**
 * The contract address a contract asset id names, or null for other forms.
 * Renamed from `contractIdOf`, which now computes a classic asset's SAC id.
 */
export function contractAddressOf(id: AssetId): string | null {
  if (!isContractAsset(id)) return null;
  return id.slice(CONTRACT_PREFIX.length);
}

/** The network passphrases Stellar publishes, keyed by the labels nostro uses. */
export const NETWORK_PASSPHRASES: Readonly<Record<string, string>> = {
  public: "Public Global Stellar Network ; September 2015",
  testnet: "Test SDF Network ; September 2015",
};

/** The passphrase for a network label, when one is known. */
export function passphraseOf(network: string): string | null {
  return NETWORK_PASSPHRASES[network] ?? null;
}


/** Parse a canonical asset id, round-tripping `asset()`, `contractAsset()` and `NATIVE`. */
export function parseAsset(id: string): AssetId {
  if (id === NATIVE) return NATIVE;
  // contract:C... form (#22)
  if (id.startsWith(CONTRACT_PREFIX)) {
    return contractAsset(id.slice(CONTRACT_PREFIX.length));
  }
  if (id.startsWith(POOL_PREFIX)) return poolAsset(id.slice(POOL_PREFIX.length));
  const idx = id.indexOf(":");
  if (idx === -1) {
    throw new InvalidAssetError(
      `Invalid asset id ${JSON.stringify(id)}: expected "native", "CODE:ISSUER", "contract:C...", or "pool:<64 lowercase hex>".`,
    );
  }
  return asset(id.slice(0, idx), id.slice(idx + 1));
}

/**
 * The Stellar Asset Contract id of a classic asset (#178): the strkey-encoded
 * SHA-256 of the XDR `HashIdPreimage` for `CONTRACT_ID_FROM_ASSET`.
 *
 * Every classic asset has one, so a payment that names the SAC compares equal
 * to the `CODE:ISSUER` form of the same asset, never to a contract token. The
 * encoding is hand-rolled (`sacContractPreimage`) and pinned by test vectors:
 * Circle's pubnet USDC, `CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75`,
 * is `USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN`.
 */
export function contractIdOf(id: AssetId, passphrase: string): string | null {
  if (isNative(id)) return null;
  if (isContractAsset(id)) return contractAddressOf(id);
  const issuer = issuerOf(id);
  if (issuer === null) return null;
  const address = decodeAccountAddress(issuer);
  if (address === null) return null;
  const code = id.slice(0, id.indexOf(":"));
  return encodeContractAddress(sacContractId(passphrase, code, address));
}


export function isNative(id: AssetId): boolean {
  return id === NATIVE;
}

/** The issuer of a non-native classic asset, or `null` for native and contract tokens. */
export function issuerOf(id: AssetId): string | null {
  if (id === NATIVE) return null;
  if (isContractAsset(id) || isPoolAsset(id)) return null;
  return id.slice(id.indexOf(":") + 1);
}

/**
 * True when two assets share a code but have different issuers.
 *
 * This is the lookalike-asset case. It exists so callers can raise a
 * `WRONG_ASSET` exception that explains *why* two same-looking assets did not
 * match, rather than reporting a bare inequality.
 *
 * For contract tokens: a contract token whose symbol() happens to equal a
 * classic asset code is NOT the same asset and is NOT considered a lookalike
 * here — the lookalike rule only applies between two classic CODE:ISSUER assets
 * (#22). The check returns false when either side is a contract token or native.
 */
export function isSameCodeDifferentIssuer(a: AssetId, b: AssetId): boolean {
  if (a === b) return false;
  if (a === NATIVE || b === NATIVE) return false;
  if (isContractAsset(a) || isContractAsset(b) || isPoolAsset(a) || isPoolAsset(b)) return false;
  return a.slice(0, a.indexOf(":")) === b.slice(0, b.indexOf(":"));
}

// ─── SAC contract ids ────────────────────────────────────────────────────────

/** `EnvelopeType::ENVELOPE_TYPE_CONTRACT_ID`. */
const ENVELOPE_TYPE_CONTRACT_ID = 8;
/** `ContractIDPreimageType::CONTRACT_ID_PREIMAGE_FROM_ASSET`. */
const CONTRACT_ID_PREIMAGE_FROM_ASSET = 1;
/** `AssetType::ASSET_TYPE_CREDIT_ALPHANUM4` / `_ALPHANUM12`. */
const ASSET_TYPE_ALPHANUM4 = 1;
const ASSET_TYPE_ALPHANUM12 = 2;

/** The raw bytes of a classic asset's XDR `Asset` union. */
function assetXdr(code: string, issuerAddress: Uint8Array): Buffer {
  const arm = code.length <= 4 ? ASSET_TYPE_ALPHANUM4 : ASSET_TYPE_ALPHANUM12
  const width = arm === ASSET_TYPE_ALPHANUM4 ? 4 : 12
  const padded = Buffer.alloc(width)
  padded.write(code, 0, "ascii")
  const issuer = Buffer.alloc(36)
  issuer.writeUInt32BE(0, 0) // AccountID: uint256 arm 0 (ed25519)
  Buffer.from(issuerAddress).copy(issuer, 4)
  return Buffer.concat([Buffer.from(arm === ASSET_TYPE_ALPHANUM4 ? [0, 0, 0, 1] : [0, 0, 0, 2]), padded, issuer])
}

/** The XDR `HashIdPreimage` whose SHA-256 is a classic asset's SAC contract id. */
export function sacContractPreimage(passphrase: string, code: string, issuerAddress: Uint8Array): Buffer {
  const networkId = createHash("sha256").update(passphrase, "utf8").digest()
  const head = Buffer.alloc(4)
  head.writeUInt32BE(ENVELOPE_TYPE_CONTRACT_ID, 0)
  const preimageType = Buffer.alloc(4)
  preimageType.writeUInt32BE(CONTRACT_ID_PREIMAGE_FROM_ASSET, 0)
  return Buffer.concat([head, networkId, preimageType, assetXdr(code, issuerAddress)])
}

/** The 32-byte SAC contract id of a classic asset. */
export function sacContractId(passphrase: string, code: string, issuerAddress: Uint8Array): Buffer {
  return createHash("sha256").update(sacContractPreimage(passphrase, code, issuerAddress)).digest();
}



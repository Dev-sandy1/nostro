/**
 * Structural validation for records entering a store.
 *
 * This rejects only what cannot be true of a real ledger fact: a negative
 * amount, a malformed transaction hash, a muxed id outside uint64. It never
 * rejects data merely for being unusual — a rejected movement is a dropped
 * movement, and invariant I1 forbids dropping anything. Odd-but-possible data
 * is ingested and left for matching to raise as an exception.
 */
import type {
  ClaimableStatus,
  ConfirmationStatus,
  Memo,
  NewAccountEntity,
  NewAccountOpening,
  NewAllocation,
  NewClaimableBalance,
  NewDiscoveryRule,
  NewEntity,
  NewException,
  NewExpectation,
  NewInternalTransferLink,
  NewJournalEntry,
  NewMovement,
  NewTokenRegistration,
  MovementOrigin,
  NewWalletLimit,
} from "./types.js";
import {
  CLAIMABLE_STATUSES,
  EXCEPTION_CODES,
  JOURNAL_ENTRY_KINDS,
  LINE_ROLES,
  MOVEMENT_KINDS,
} from "./types.js";
import type { Money } from "../money/index.js";
import { parseAsset } from "../money/index.js";

export class ValidationError extends Error {
  public readonly code = "INVALID";
  constructor(
    public readonly field: string,
    message: string,
  ) {
    super(`${field}: ${message}`);
    this.name = "ValidationError";
  }
}

/** Classic account: `G` + 55 base32 characters. Checksums are the SDK's job. */
const ACCOUNT_RE = /^G[A-Z2-7]{55}$/;
/** Muxed account: `M` + 68 base32 characters. */
const MUXED_RE = /^M[A-Z2-7]{68}$/;
/** Contract: `C` + 55 base32 characters. */
const CONTRACT_RE = /^C[A-Z2-7]{55}$/;
const HEX32_RE = /^[0-9a-f]{64}$/;
const UINT64_MAX = (1n << 64n) - 1n;
const MAX_TEXT = 256;

export function isAccountId(value: string): boolean {
  return ACCOUNT_RE.test(value);
}

/**
 * PostgreSQL text cannot hold NUL, and a lone surrogate is not text at all: a
 * SQL store would silently save something else. So no store accepts either: a
 * value is valid in every store or in none, and bad input is refused here
 * rather than surfacing as a database error. Memos are the exception: they are
 * facts from the chain, and every store keeps them as bytes.
 */
export function assertStorableText(field: string, value: string): void {
  if (value.includes("\0"))
    throw new ValidationError(field, "must not contain a NUL character");
  if (/\p{Cs}/u.test(value))
    throw new ValidationError(field, "must be well-formed Unicode");
}

function text(field: string, value: unknown, max = MAX_TEXT): void {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ValidationError(field, "must be a non-empty string");
  }
  if (value.length > max) {
    throw new ValidationError(field, `must be at most ${max} characters`);
  }
  assertStorableText(field, value);
}

/**
 * A watched account may be a classic G... key or a C... contract address (#25).
 * Use `classicAccount` where only a G... key is valid (e.g. asset issuers).
 */
function account(field: string, value: unknown): void {
  if (
    typeof value !== "string" ||
    !(ACCOUNT_RE.test(value) || CONTRACT_RE.test(value))
  ) {
    throw new ValidationError(
      field,
      "must be a G... account id or a C... contract address",
    );
  }
}

function classicAccount(field: string, value: unknown): void {
  if (typeof value !== "string" || !ACCOUNT_RE.test(value)) {
    throw new ValidationError(field, "must be a G... account id");
  }
}

function positive(field: string, value: Money): void {
  if (!value.isPositive()) {
    throw new ValidationError(
      field,
      `must be positive, got ${value.toString()}`,
    );
  }
}

function uint64(field: string, value: unknown): void {
  if (typeof value !== "bigint" || value < 0n || value > UINT64_MAX) {
    throw new ValidationError(field, "must be a bigint in the uint64 range");
  }
}

function date(field: string, value: unknown): void {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new ValidationError(field, "must be a valid Date");
  }
}

function direction(field: string, value: unknown): void {
  if (value !== "credit" && value !== "debit") {
    throw new ValidationError(field, 'must be "credit" or "debit"');
  }
}

export function assertValidMemo(field: string, memo: Memo): void {
  switch (memo.type) {
    case "text":
      if (typeof memo.value !== "string")
        throw new ValidationError(field, "text memo must be a string");
      return;
    case "id":
      uint64(`${field}.value`, memo.value);
      return;
    case "hash":
    case "return":
      if (typeof memo.value !== "string" || !HEX32_RE.test(memo.value)) {
        throw new ValidationError(
          field,
          `${memo.type} memo must be 64 lowercase hex characters`,
        );
      }
      return;
    default:
      throw new ValidationError(
        field,
        `unknown memo type ${JSON.stringify((memo as Memo).type)}`,
      );
  }
}

export function assertValidNewEntity(e: NewEntity): void {
  text("tenantId", e.tenantId);
  text("id", e.id, 100);
  text("name", e.name);
}

export function assertValidNewAccountEntity(a: NewAccountEntity): void {
  text("tenantId", a.tenantId);
  text("network", a.network);
  account("account", a.account);
  text("entityId", a.entityId, 100);
}

export function assertValidNewInternalTransferLink(link: NewInternalTransferLink): void {
  text("tenantId", link.tenantId);
  text("network", link.network);
  if (!HEX32_RE.test(link.txHash)) {
    throw new ValidationError("txHash", "must be 64 lowercase hex characters");
  }
  if (
    !Array.isArray(link.movementIds) ||
    link.movementIds.length !== 2 ||
    link.movementIds.some((id) => typeof id !== "string" || id.trim() === "") ||
    link.movementIds[0] === link.movementIds[1]
  ) {
    throw new ValidationError("movementIds", "must name two different movements");
  }
  if (typeof link.sameEntity !== "boolean") {
    throw new ValidationError("sameEntity", "must be a boolean");
  }
}

export function assertValidNewMovement(m: NewMovement): void {
  text("tenantId", m.tenantId);
  text("network", m.network);
  text("source", m.source);
  text("externalId", m.externalId);
  if (
    m.revision !== undefined &&
    (!Number.isSafeInteger(m.revision) || m.revision < 1)
  ) {
    throw new ValidationError("revision", "must be a positive integer");
  }
  account("account", m.account);
  if (m.entityId != null) text("entityId", m.entityId, 100);
  direction("direction", m.direction);
  if (!MOVEMENT_KINDS.includes(m.kind)) {
    throw new ValidationError(
      "kind",
      `must be one of ${MOVEMENT_KINDS.join(", ")}`,
    );
  }
  positive("amount", m.amount);
  if (m.counterAmount != null) positive("counterAmount", m.counterAmount);
  if (m.counterparty != null) {
    const c = m.counterparty;
    if (!(ACCOUNT_RE.test(c) || MUXED_RE.test(c) || CONTRACT_RE.test(c))) {
      throw new ValidationError(
        "counterparty",
        "must be a G..., M... or C... address",
      );
    }
  }
  if (m.muxedId != null) uint64("muxedId", m.muxedId);
  if (m.memo != null) assertValidMemo("memo", m.memo);
  if (!Number.isSafeInteger(m.ledger) || m.ledger < 1) {
    throw new ValidationError("ledger", "must be a positive integer");
  }
  if (
    m.txHash != null &&
    (typeof m.txHash !== "string" || !HEX32_RE.test(m.txHash))
  ) {
    throw new ValidationError("txHash", "must be 64 lowercase hex characters");
  }
  if (m.operationId != null) text("operationId", m.operationId);
  date("occurredAt", m.occurredAt);
  if (
    m.enrichment !== undefined &&
    m.enrichment !== "complete" &&
    m.enrichment !== "missing"
  ) {
    throw new ValidationError("enrichment", 'must be "complete" or "missing"');
  }
  if (m.origin !== undefined && m.origin !== null) assertValidMovementOrigin(m.origin);
}

/** An origin may name a balance and its creator; its memo is any memo. */
export function assertValidMovementOrigin(origin: MovementOrigin): void {
  if (origin.balanceId != null) text("origin.balanceId", origin.balanceId);
  if (origin.creator != null) classicAccount("origin.creator", origin.creator);
  if (origin.memo != null) assertValidMemo("origin.memo", origin.memo);
  if (origin.txHash != null) {
    if (typeof origin.txHash !== "string" || !/^[0-9a-f]{64}$/.test(origin.txHash)) {
      throw new ValidationError("origin.txHash", "must be 64 lowercase hex characters");
    }
  }
  if (origin.ledger != null && (!Number.isSafeInteger(origin.ledger) || origin.ledger < 1)) {
    throw new ValidationError("origin.ledger", "must be a positive integer");
  }
}

/** A token registration fixes an asset's decimals for good (#178). */
export function assertValidNewToken(t: NewTokenRegistration): void {
  text("network", t.network);
  assertAssetId("asset", t.asset);
  if (t.canonicalAsset != null) assertAssetId("canonicalAsset", t.canonicalAsset);
  if (t.decimals === undefined || !Number.isSafeInteger(t.decimals) || t.decimals < 0 || t.decimals > 38) {
    throw new ValidationError("decimals", "must be an integer in [0, 38]");
  }
  if (t.contractId != null) {
    if (typeof t.contractId !== "string" || !/^C[A-Z2-7]{55}$/.test(t.contractId)) {
      throw new ValidationError("contractId", "must be a C... contract address");
    }
  }
  if (t.symbol != null) text("symbol", t.symbol);
  if (t.name != null) text("name", t.name);
}

/** A canonical asset id: `native`, `CODE:ISSUER` or `contract:C...`. */
function assertAssetId(field: string, value: string): void {
  try {
    parseAsset(value);
  } catch {
    throw new ValidationError(field, 'must be "native", "CODE:ISSUER" or "contract:C..."');
  }
}

/** A waiting balance is a fact about the chain, not a record of money moved (#180). */
export function assertValidNewClaimableBalance(c: NewClaimableBalance): void {
  text("tenantId", c.tenantId);
  text("network", c.network);
  classicAccount("account", c.account);
  text("balanceId", c.balanceId);
  positive("amount", c.amount);
  if (c.creator != null) classicAccount("creator", c.creator);
  if (c.memo != null) assertValidMemo("memo", c.memo);
  if (c.txHash != null) {
    if (typeof c.txHash !== "string" || !/^[0-9a-f]{64}$/.test(c.txHash)) {
      throw new ValidationError("txHash", "must be 64 lowercase hex characters");
    }
  }
  if (c.ledger != null && (!Number.isSafeInteger(c.ledger) || c.ledger < 1)) {
    throw new ValidationError("ledger", "must be a positive integer");
  }
  if (c.claimableFrom != null) date("claimableFrom", c.claimableFrom);
  if (c.claimableUntil != null) date("claimableUntil", c.claimableUntil);
  const status: ClaimableStatus | undefined = c.status;
  if (status !== undefined && !CLAIMABLE_STATUSES.includes(status)) {
    throw new ValidationError("status", `must be one of ${CLAIMABLE_STATUSES.join(", ")}`);
  }
}

/** A stored confirmation names one of the four outcomes a second Horizon reports (#182). */
export function assertValidConfirmationStatus(status: ConfirmationStatus): void {
  if (status !== "confirmed" && status !== "different" && status !== "absent" && status !== "unavailable") {
    throw new ValidationError("status", 'must be "confirmed", "different", "absent" or "unavailable"');
  }
}

export function assertValidNewAccountOpening(o: NewAccountOpening): void {
  text("tenantId", o.tenantId);
  text("network", o.network);
  account("account", o.account);
  if (!Number.isSafeInteger(o.ledger) || o.ledger < 1) {
    throw new ValidationError("ledger", "must be a positive integer");
  }
  if (o.occurredAt !== undefined) date("occurredAt", o.occurredAt);
  if (o.note != null) {
    text("note", o.note);
    assertStorableText("note", o.note);
  }
  if (!Array.isArray(o.balances) || o.balances.length === 0) {
    throw new ValidationError("balances", "must cover at least one asset");
  }
  const assets = new Set<string>();
  o.balances.forEach((line, i) => {
    if (line.amount === undefined || !line.amount.isPositive()) {
      throw new ValidationError(`balances[${i}].amount`, "must be positive");
    }
    if (assets.has(line.amount.asset)) {
      throw new ValidationError(`balances[${i}].amount`, `duplicate asset ${line.amount.asset}`);
    }
    assets.add(line.amount.asset);
    if (line.lastModifiedLedger != null && (!Number.isSafeInteger(line.lastModifiedLedger) || line.lastModifiedLedger < 1)) {
      throw new ValidationError(`balances[${i}].lastModifiedLedger`, "must be a positive integer or null");
    }
  });
}

export function assertValidNewExpectation(e: NewExpectation): void {
  text("tenantId", e.tenantId);
  text("reference", e.reference);
  account("account", e.account);
  if (e.direction !== undefined) direction("direction", e.direction);
  positive("amount", e.amount);
  if (e.muxedId != null && e.muxedId !== 'issue') uint64("muxedId", e.muxedId);
  if (e.memo != null) assertValidMemo("memo", e.memo);
  e.payers?.forEach((p, i) => classicAccount(`payers[${i}]`, p));
  if (e.dueAt != null) date("dueAt", e.dueAt);
  if (e.expiresAt != null) date("expiresAt", e.expiresAt);
  if (e.fingerprintSuffix !== undefined && e.fingerprintSuffix !== null && e.fingerprintSuffix !== 'allocate') {
    if (typeof e.fingerprintSuffix !== 'bigint' || e.fingerprintSuffix <= 0n || e.fingerprintSuffix > UINT64_MAX) {
      throw new ValidationError("fingerprintSuffix", 'must be a positive bigint (1..2^64-1) or "allocate"');
    }
  }
  if (e.metadata !== undefined) {
    for (const [k, v] of Object.entries(e.metadata)) {
      if (typeof v !== "string")
        throw new ValidationError(`metadata.${k}`, "must be a string");
      assertStorableText("metadata", k);
      assertStorableText(`metadata.${k}`, v);
    }
  }
}

export function assertValidExpectationChanges(c: import('./types.js').ExpectationChanges): void {
  if ('fingerprintSuffix' in (c as object)) {
    throw new ValidationError('fingerprintSuffix', 'cannot be amended directly; amend amount instead')
  }
  let any = false
  if (c.amount !== undefined) { any = true; positive('amount', c.amount) }
  if (c.muxedId !== undefined) { any = true; if (c.muxedId != null) uint64('muxedId', c.muxedId) }
  if (c.memo !== undefined) { any = true; if (c.memo != null) assertValidMemo('memo', c.memo) }
  if (c.payers !== undefined) { any = true; c.payers.forEach((p, i) => classicAccount(`payers[${i}]`, p)) }
  if (c.dueAt !== undefined) { any = true; if (c.dueAt != null) date('dueAt', c.dueAt) }
  if (c.expiresAt !== undefined) { any = true; if (c.expiresAt != null) date('expiresAt', c.expiresAt) }
  if (c.metadata !== undefined) {
    any = true
    for (const [k, v] of Object.entries(c.metadata)) {
      if (typeof v !== 'string') throw new ValidationError(`metadata.${k}`, 'must be a string')
      assertStorableText('metadata', k)
      assertStorableText(`metadata.${k}`, v)
    }
  }
  if (!any) throw new ValidationError('changes', 'must include at least one field to change')
}

export function assertValidNewAllocation(a: NewAllocation): void {
  text("tenantId", a.tenantId);
  text("movementId", a.movementId);
  text("expectationId", a.expectationId);
  positive("amount", a.amount);
  text("strategy", a.strategy);
  if (
    a.score != null &&
    !(Number.isFinite(a.score) && a.score >= 0 && a.score <= 1)
  ) {
    throw new ValidationError("score", "must be a number in [0, 1]");
  }
}

export function assertValidNewException(e: NewException): void {
  text("tenantId", e.tenantId);
  if (!EXCEPTION_CODES.includes(e.code)) {
    throw new ValidationError(
      "code",
      `unknown exception code ${JSON.stringify(e.code)}`,
    );
  }
  if (e.movementId == null && e.expectationId == null && e.account == null) {
    throw new ValidationError(
      "subject",
      "an exception needs a movementId, expectationId or account",
    );
  }
  if (e.account != null) account("account", e.account);
  text("detail", e.detail, 2_000);
}

export function assertValidNewJournalEntry(e: NewJournalEntry): void {
  text("tenantId", e.tenantId);
  if (!JOURNAL_ENTRY_KINDS.includes(e.kind)) {
    throw new ValidationError(
      "kind",
      `must be one of ${JOURNAL_ENTRY_KINDS.join(", ")}`,
    );
  }
  text('description', e.description, 500)
  if (e.effectiveAt !== undefined) date('effectiveAt', e.effectiveAt)
  if (e.movementId != null) text('movementId', e.movementId)
  if (e.expectationId != null) text('expectationId', e.expectationId)
  if (e.reversesEntryId != null) text('reversesEntryId', e.reversesEntryId)
  const hasMovement = e.movementId != null
  const hasExpectation = e.expectationId != null
  if (hasMovement && hasExpectation) {
    throw new ValidationError(
      'expectationId',
      'cannot be combined with movementId',
    )
  }
  if (
    e.kind === 'accrual' &&
    (!hasExpectation || hasMovement || e.postingNo == null)
  ) {
    throw new ValidationError(
      'expectationId',
      'an accrual needs an expectationId and postingNo',
    )
  }
  if (e.kind !== 'accrual' && hasExpectation) {
    throw new ValidationError(
      'expectationId',
      'is only allowed for accrual entries',
    )
  }
  if (
    e.reversesEntryId != null &&
    (e.kind !== 'manual' || hasMovement || hasExpectation)
  ) {
    throw new ValidationError(
      'reversesEntryId',
      'is only allowed for manual entries',
    )
  }
  if ((hasMovement || hasExpectation) !== (e.postingNo != null)) {
    throw new ValidationError(
      'postingNo',
      'is required with a movementId or accrual expectationId, and only then',
    )
  }
  if (
    e.postingNo != null &&
    (!Number.isSafeInteger(e.postingNo) || e.postingNo < 1)
  ) {
    throw new ValidationError("postingNo", "must be a positive integer");
  }
  if (!Array.isArray(e.lines) || e.lines.length < 2) {
    throw new ValidationError("lines", "an entry needs at least two lines");
  }
  const decimals = new Map<string, number>();
  e.lines.forEach((line, i) => {
    text(`lines[${i}].account`, line.account)
    if (line.entityId != null) text(`lines[${i}].entityId`, line.entityId, 100)
    if (line.rule != null) text(`lines[${i}].rule`, line.rule, 200)
    if (line.dimensions != null) {
      if (
        typeof line.dimensions !== 'object' ||
        Array.isArray(line.dimensions)
      ) {
        throw new ValidationError(
          `lines[${i}].dimensions`,
          'must be an object of string keys and values',
        )
      }
      for (const [key, value] of Object.entries(line.dimensions)) {
        text(`lines[${i}].dimensions.${key}`, key, 1024)
        text(`lines[${i}].dimensions.${key}`, value, 1024)
      }
    }
    if (!LINE_ROLES.includes(line.role)) {
      throw new ValidationError(
        `lines[${i}].role`,
        `must be one of ${LINE_ROLES.join(", ")}`,
      );
    }
    if (line.side !== "debit" && line.side !== "credit") {
      throw new ValidationError(
        `lines[${i}].side`,
        'must be "debit" or "credit"',
      );
    }
    positive(`lines[${i}].amount`, line.amount);
    const seen = decimals.get(line.amount.asset);
    if (seen !== undefined && seen !== line.amount.decimals) {
      throw new ValidationError(
        `lines[${i}].amount`,
        `${line.amount.asset} appears with ${seen} and ${line.amount.decimals} decimals`,
      );
    }
    decimals.set(line.amount.asset, line.amount.decimals);
    if (line.expectationId != null)
      text(`lines[${i}].expectationId`, line.expectationId);
    if (line.exceptionId != null)
      text(`lines[${i}].exceptionId`, line.exceptionId);
  });
}

export function assertValidNewWalletLimit(limit: NewWalletLimit): void {
  text("tenantId", limit.tenantId);
  account("account", limit.account);
  text("asset", limit.asset);
  const min = limit.minAmount ?? null;
  const max = limit.maxAmount ?? null;
  if (min === null && max === null) {
    throw new ValidationError("limit", "at least one of minAmount or maxAmount must be set");
  }
  if (min !== null) {
    if (min.asset !== limit.asset) throw new ValidationError("minAmount", "asset must match limit.asset");
    if (min.raw < 0n) throw new ValidationError("minAmount", "must be non-negative");
  }
  if (max !== null) {
    if (max.asset !== limit.asset) throw new ValidationError("maxAmount", "asset must match limit.asset");
    if (max.raw < 0n) throw new ValidationError("maxAmount", "must be non-negative");
  }
  if (min !== null && max !== null && min.compare(max) > 0) {
    throw new ValidationError("minAmount", "cannot exceed maxAmount");
  }
}

export function assertValidNewDiscoveryRule(rule: NewDiscoveryRule): void {
  text("tenantId", rule.tenantId);
  classicAccount("sponsor", rule.sponsor);
  if (rule.maxAccounts !== undefined && (!Number.isSafeInteger(rule.maxAccounts) || rule.maxAccounts < 1)) {
    throw new ValidationError("maxAccounts", "must be a positive integer");
  }
}

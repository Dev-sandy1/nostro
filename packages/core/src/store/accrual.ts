import type { Direction } from "../model/index.js";
import { Money } from "../money/index.js";
import type { StoreTx } from "./store.js";
import { ValidationError } from "../model/index.js";
import { DEFAULT_CHART } from "../journal/chart.js";

/** Bring the expectation's accrual postings up to its current face amount. */
export async function postAccrual(
  tx: StoreTx,
  expectationId: string,
  tenantId: string,
  direction?: Direction,
  amount?: Money,
  reference?: string,
): Promise<void> {
  const expectation = await tx.getExpectation(tenantId, expectationId);
  if (
    expectation === null ||
    (direction !== undefined && expectation.direction !== direction) ||
    (amount !== undefined && !expectation.amount.equals(amount)) ||
    (reference !== undefined && expectation.reference !== reference)
  ) {
    throw new ValidationError(
      "expectationId",
      "accrual must match the stored expectation",
    );
  }
  const entries = await tx.listJournalEntries({ tenantId, expectationId });
  const role = expectation.direction === "credit" ? "receivable" : "payable";
  const posted = entries
    .filter((entry) => entry.kind === "accrual")
    .flatMap((entry) => entry.lines)
    .filter(
      (line) =>
        line.role === role && line.amount.asset === expectation.amount.asset,
    )
    .reduce(
      (sum, line) =>
        sum + (line.side === "debit" ? line.amount.raw : -line.amount.raw),
      0n,
    );
  const wanted =
    expectation.status === "cancelled"
      ? 0n
      : expectation.direction === "credit"
        ? expectation.amount.raw
        : -expectation.amount.raw;
  const delta = wanted - posted;
  if (delta === 0n) return;

  const magnitude = delta < 0n ? -delta : delta;
  const adjustment = Money.fromRaw(
    magnitude,
    expectation.amount.asset,
    expectation.amount.decimals,
  );
  const increasing =
    expectation.direction === "credit" ? delta > 0n : delta < 0n;
  const receivableSide = increasing ? "debit" : "credit";
  const expenseSide = increasing ? "credit" : "debit";
  const period = await tx.lockJournalPeriod(tenantId);
  let effectiveAt =
    entries.length === 0 ? expectation.createdAt : expectation.updatedAt;
  if (period !== null && effectiveAt.getTime() <= period.through.getTime()) {
    const firstOpenInstant = period.through.getTime() + 1;
    if (!Number.isSafeInteger(firstOpenInstant))
      throw new RangeError(
        "No representable instant exists after the period close.",
      );
    effectiveAt = new Date(firstOpenInstant);
  }

  const first = expectation.direction === "credit";
  const firstRole = first ? "receivable" : "uncategorized_expense";
  const secondRole = first ? "uncategorized_income" : "payable";
  const firstAccount = first
    ? DEFAULT_CHART.receivable
    : DEFAULT_CHART.uncategorized_expense;
  const secondAccount = first
    ? DEFAULT_CHART.uncategorized_income
    : DEFAULT_CHART.payable;
  const firstSide = first ? receivableSide : increasing ? "debit" : "credit";
  const secondSide = first ? expenseSide : increasing ? "credit" : "debit";

  await tx.postJournalEntry({
    tenantId,
    expectationId,
    postingNo: entries.filter((entry) => entry.kind === "accrual").length + 1,
    kind: "accrual",
    effectiveAt,
    description: `Accrual for ${expectation.reference}`,
    lines: [
      {
        account: firstAccount,
        role: firstRole,
        side: firstSide,
        amount: adjustment,
        expectationId,
      },
      {
        account: secondAccount,
        role: secondRole,
        side: secondSide,
        amount: adjustment,
        expectationId,
      },
    ],
  });
}

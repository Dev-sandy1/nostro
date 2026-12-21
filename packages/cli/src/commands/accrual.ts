import { COMMON, UsageError, flag, positionals, tenant } from "../args.js";
import { withStore } from "../command.js";
import type { Command } from "../command.js";
import { COMMON_HELP } from "../command.js";
import { json, write } from "../io.js";

export const accrual: Command = {
  name: "accrual",
  summary: "Turn expectation accruals on or off",
  usage: "<on|off|status> [--backfill] [options]",
  help: `Controls whether expectations post receivable accruals automatically. Turning the mode off
does not reverse existing accruals. --backfill posts accruals for open expectations when turning it on.

Usage:
  nostro accrual on [--backfill] [options]
  nostro accrual off [options]
  nostro accrual status [options]

Options:
  --backfill          Post accruals for open expectations when turning the mode on
${COMMON_HELP}`,
  options: {
    ...COMMON,
    backfill: { type: "boolean" },
  },
  async run(args, io) {
    const [action] = positionals(args, 1);
    if (action !== "on" && action !== "off" && action !== "status") {
      throw new UsageError(
        'Use "nostro accrual on", "nostro accrual off", or "nostro accrual status".',
      );
    }
    const backfill = flag(args, "backfill");
    if (action !== "on" && backfill)
      throw new UsageError("--backfill only applies to accrual on.");
    const tenantId = tenant(args, io);

    if (action === "status") {
      const active = await withStore(args, io, (store) =>
        store.accrualGetMode(tenantId),
      );
      await write(
        io.stdout,
        flag(args, "json")
          ? json({ tenantId, active })
          : `Accrual mode is ${active ? "on" : "off"} for ${tenantId}.\n`,
      );
      return 0;
    }

    const backfilled = await withStore(args, io, (store) =>
      store.transaction(async (tx) => {
        await tx.accrualSetMode(tenantId, action === "on");
        if (action !== "on" || !backfill) return 0;

        let afterSeq: number | undefined;
        let count = 0;
        for (;;) {
          const page = await tx.listExpectations({
            tenantId,
            status: ["open"],
            limit: 500,
            ...(afterSeq === undefined ? {} : { afterSeq }),
          });
          for (const expectation of page) {
            await tx.postAccrualExpectation(
              expectation.id,
              tenantId,
              expectation.direction,
              expectation.amount,
              expectation.reference,
            );
            count++;
          }
          if (page.length < 500) break;
          afterSeq = page[page.length - 1]!.seq;
        }
        return count;
      }),
    );

    const message =
      action === "on"
        ? `Enabled accrual mode for ${tenantId}; backfilled ${backfilled} open expectation(s).\n`
        : `Disabled accrual mode for ${tenantId}; existing accruals are unchanged.\n`;
    await write(
      io.stdout,
      flag(args, "json")
        ? json({ tenantId, active: action === "on", backfilled })
        : message,
    );
    return 0;
  },
};

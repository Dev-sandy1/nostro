import { describe, expect, it } from "vitest";
import { A, migrated, nostro } from "./helpers.js";

describe("nostro accrual", () => {
  it("reports and changes the tenant mode, with an optional backfill", async () => {
    const cwd = await migrated();
    expect(
      await nostro(cwd, ["expect", "INV-1", "--account", A, "--amount", "10"]),
    ).toMatchObject({ code: 0 });

    expect(
      JSON.parse((await nostro(cwd, ["accrual", "status", "--json"])).stdout),
    ).toEqual({
      tenantId: "default",
      active: false,
    });
    expect(
      JSON.parse(
        (await nostro(cwd, ["accrual", "on", "--backfill", "--json"])).stdout,
      ),
    ).toEqual({
      tenantId: "default",
      active: true,
      backfilled: 1,
    });
    expect(
      JSON.parse((await nostro(cwd, ["accrual", "status", "--json"])).stdout)
        .active,
    ).toBe(true);
    expect(await nostro(cwd, ["accrual", "off"])).toMatchObject({
      code: 0,
      stdout:
        "Disabled accrual mode for default; existing accruals are unchanged.\n",
    });
  });

  it("rejects backfill on status or off", async () => {
    const cwd = await migrated();
    for (const action of ["status", "off"]) {
      const result = await nostro(cwd, ["accrual", action, "--backfill"]);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain("--backfill only applies to accrual on");
    }
  });
});

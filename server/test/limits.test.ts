import { beforeEach, describe, expect, test } from "bun:test";
import { canTakeCallSlots, osloDay, purge, resetLimits, takeCallSlot, takeCallSlots } from "../src/store.ts";

describe("daily call cap", () => {
  beforeEach(() => resetLimits());

  test("the day turns at Oslo midnight, not UTC midnight", () => {
    // 23:30 UTC on 17 Dec is 00:30 on 18 Dec in Oslo (winter, UTC+1).
    expect(osloDay(Date.parse("2026-12-17T23:30:00Z"))).toBe("2026-12-18");
    // 22:30 UTC on 1 Jul is 00:30 on 2 Jul in Oslo (summer, UTC+2).
    expect(osloDay(Date.parse("2026-07-01T22:30:00Z"))).toBe("2026-07-02");
  });

  test("slots used late in the Oslo evening reset at Oslo midnight", () => {
    const evening = Date.parse("2026-12-17T22:30:00Z"); // 23:30 Oslo
    expect(takeCallSlot("ip:a", 1, evening)).toBe(true);
    expect(takeCallSlot("ip:a", 1, evening + 10 * 60_000)).toBe(false); // 23:40 Oslo, same day
    expect(takeCallSlot("ip:a", 1, evening + 40 * 60_000)).toBe(true); // 00:10 Oslo, next day
  });

  test("a refused start burns no slot in any bucket", () => {
    expect(takeCallSlots([{ user: "acct:x", max: 1 }])).toBe(true);
    const both = [{ user: "ip:b", max: 5 }, { user: "acct:x", max: 1 }];
    expect(takeCallSlots(both)).toBe(false);
    // ip:b was not counted by the refused start: all five are still there.
    expect(takeCallSlots([{ user: "ip:b", max: 5 }], 5)).toBe(true);
  });

  test("a compare takes all its legs or none", () => {
    expect(takeCallSlots([{ user: "ip:c", max: 4 }], 2)).toBe(true);
    expect(canTakeCallSlots([{ user: "ip:c", max: 4 }], 3)).toBe(false);
    expect(takeCallSlots([{ user: "ip:c", max: 4 }], 3)).toBe(false);
    expect(takeCallSlots([{ user: "ip:c", max: 4 }], 2)).toBe(true);
  });

  test("purge drops counters from earlier days", () => {
    const yesterday = Date.parse("2026-12-17T12:00:00Z");
    expect(takeCallSlot("ip:d", 1, yesterday)).toBe(true);
    purge(Date.parse("2026-12-18T12:00:00Z"));
    expect(canTakeCallSlots([{ user: "ip:d", max: 1 }], 1, yesterday)).toBe(true);
  });
});

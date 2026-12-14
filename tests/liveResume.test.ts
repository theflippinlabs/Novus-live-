import { describe, expect, it } from "vitest";
import type { LiveEvent } from "../shared/types";
import { MemoryRepository } from "../server/persistence/MemoryRepository";
import { createRuntime } from "./helpers";

const started = (roomId: string): LiveEvent => ({ id: `start-${roomId}-${Math.random()}`, sessionId: "", platform: "tiktok", timestamp: Date.now(), type: "stream_status", status: "started", title: "@star LIVE", roomId });
const gift = (user: string, diamonds: number): LiveEvent => ({
  id: `g-${user}-${Math.random()}`,
  sessionId: "",
  platform: "tiktok",
  timestamp: Date.now(),
  type: "gift",
  viewer: { id: `tt:${user}`, username: user },
  giftName: "Lion",
  count: 1,
  value: diamonds,
});

describe("a LIVE seen again after a restart", () => {
  it("continues the same history entry and keeps the donors of both parts", async () => {
    const repo = new MemoryRepository();
    // First server: part one of the LIVE, then the server restarts (the LIVE is cut).
    const a = createRuntime({ repo, account: "star" }).runtime;
    await a.ingestExternal([started("room1"), gift("king", 1000), gift("queen", 300)], "tiktok");
    const first = a.session!.id;
    await a.endSession();

    // Second server: the same TikTok room comes back.
    const b = createRuntime({ repo, account: "star" }).runtime;
    await b.ingestExternal([started("room1"), gift("king", 500), gift("ace", 50)], "tiktok");
    expect(b.session!.id).toBe(first);
    const report = await b.endSession();
    expect(report!.analytics.gifts).toMatchObject({ total: 4, diamonds: 1850 });
    expect(report!.analytics.gifts!.top.map((g) => [g.viewer.username, g.diamonds])).toEqual([
      ["king", 1500],
      ["queen", 300],
      ["ace", 50],
    ]);
    expect((await repo.listSessions(10, { account: "star" })).length).toBe(1);

    // A new LIVE (new room) is a new entry.
    const c = createRuntime({ repo, account: "star" }).runtime;
    await c.ingestExternal([started("room2"), gift("ace", 5)], "tiktok");
    expect(c.session!.id).not.toBe(first);
  });
});

describe("merged statistics", () => {
  it("cover the whole LIVE, from the first part's start to the last part's end", async () => {
    const { mergeSummaries } = await import("../server/analytics/merge");
    const a = createRuntime({ account: "x" }).runtime;
    await a.ingestExternal([started("r1")], "tiktok");
    const first = a.analyticsSummary();
    const part1 = { ...first, session: { ...first.session!, id: "s1", startedAt: 1_000_000 }, durationMs: 3_600_000 };
    const part2 = { ...first, session: { ...first.session!, id: "s2", startedAt: 1_000_000 + 3_660_000 }, durationMs: 74_000 };
    const m = mergeSummaries(part1, part2);
    expect(m.durationMs).toBe(3_660_000 + 74_000);
    expect(m.session!.id).toBe("s1");
  });
});

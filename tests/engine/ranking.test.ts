import { describe, expect, it } from "vitest";
import { computeRankings, ELO_INITIAL, individualStandings, pairStandings } from "@/engine/ranking";
import type { MatchResult } from "@/engine/models";

const m = (a: number[], b: number[], winner: "A" | "B", isoDate: string): MatchResult => ({
  sessionId: "s1", roundIndex: 0, courtType: "doubles",
  teamA: a, teamB: b, winner, at: new Date(isoDate),
});

describe("rankings (§6.5)", () => {
  it("initial Elo is 1500", () => {
    expect(ELO_INITIAL).toBe(1500);
  });

  it("season window restricts the set of matches considered", () => {
    const matches: MatchResult[] = [
      m([1, 2], [3, 4], "A", "2025-06-01"),
      m([1, 2], [3, 4], "A", "2026-06-01"),
    ];
    const r2026 = computeRankings(matches, [], {
      from: new Date("2026-01-01"), to: new Date("2027-01-01"),
    });
    expect(r2026.record.get(1)?.win).toBe(1);
    expect(r2026.record.get(3)?.win).toBeFalsy();
  });

  it("Elo of winner goes up; loser goes down; symmetric magnitude (provisional)", () => {
    const matches: MatchResult[] = [m([1], [2], "A", "2026-06-01")];
    const r = computeRankings(matches, [], {
      from: new Date("2026-01-01"), to: new Date("2027-01-01"),
    });
    const winner = r.elo.get(1)!;
    const loser = r.elo.get(2)!;
    expect(winner).toBeGreaterThan(ELO_INITIAL);
    expect(loser).toBeLessThan(ELO_INITIAL);
    expect(winner - ELO_INITIAL).toBeCloseTo(ELO_INITIAL - loser, 4);
  });

  it("replay is deterministic", () => {
    const matches: MatchResult[] = [
      m([1, 2], [3, 4], "A", "2026-06-01"),
      m([1, 3], [2, 4], "B", "2026-06-02"),
    ];
    const window = { from: new Date("2026-01-01"), to: new Date("2027-01-01") };
    const a = computeRankings(matches, [], window);
    const b = computeRankings(matches, [], window);
    expect([...a.elo.entries()].sort()).toEqual([...b.elo.entries()].sort());
  });

  it("pair winrate requires minimum matches (default 3)", () => {
    const matches: MatchResult[] = [
      m([1, 2], [3, 4], "A", "2026-06-01"),
      m([1, 2], [3, 4], "A", "2026-06-02"),
    ];
    const window = { from: new Date("2026-01-01"), to: new Date("2027-01-01") };
    expect(computeRankings(matches, [], window).pair.size).toBe(0); // 2 matches, below threshold
    matches.push(m([1, 2], [3, 4], "A", "2026-06-03"));
    expect(computeRankings(matches, [], window).pair.size).toBe(2);
  });

  it("attendance count tallies sessions", () => {
    const r = computeRankings([], [
      { sessionId: "s1", date: new Date("2026-01-10"), attendeeMemberIds: [1, 2, 3] },
      { sessionId: "s2", date: new Date("2026-01-17"), attendeeMemberIds: [1, 3] },
      { sessionId: "s3", date: new Date("2025-12-20"), attendeeMemberIds: [1, 4] },
    ], { from: new Date("2026-01-01"), to: new Date("2027-01-01") });
    expect(r.attendance.get(1)).toBe(2);
    expect(r.attendance.get(3)).toBe(2);
    expect(r.attendance.get(4)).toBeUndefined();
  });

  it("guests (no memberId) are excluded from rankings", () => {
    // teamA contains member 1 + guest (simulated by passing -1 as sentinel? no — guests
    // are filtered upstream. Verify that empty memberId arrays are skipped safely.)
    const matches: MatchResult[] = [m([1], [], "A", "2026-06-01")];
    const r = computeRankings(matches, [], {
      from: new Date("2026-01-01"), to: new Date("2027-01-01"),
    });
    // No opponent → match is skipped (cannot compute Elo); winner unchanged.
    expect(r.elo.get(1)).toBeUndefined();
  });
});

describe("individualStandings（規定試合数）", () => {
  const stats = (rows: [id: number, elo: number, win: number, loss: number][]) => ({
    elo: new Map(rows.map(([id, elo]) => [id, elo] as const)),
    record: new Map(rows.map(([id, , win, loss]) => [id, { win, loss }] as const)),
  });

  it("少ない試合数の全勝は、Elo が最高でも順位が付かない", () => {
    const s = individualStandings(stats([[1, 1700, 13, 0], [2, 1650, 42, 21], [3, 1450, 39, 42]]));
    expect(s.requiredMatches).toBe(21); // ceil(81 / 4)
    expect(s.ranked.map((x) => x.id)).toEqual([2, 3]);
    expect(s.unranked).toEqual([{ id: 1, elo: 1700, win: 13, loss: 0, remaining: 8 }]);
  });

  it("ちょうど規定試合数なら順位が付く", () => {
    const s = individualStandings(stats([[1, 1600, 10, 0], [2, 1500, 20, 20]]));
    expect(s.requiredMatches).toBe(10);
    expect(s.ranked.map((x) => x.id)).toEqual([1, 2]);
  });

  it("シーズン序盤は最低3試合、データなしなら空", () => {
    expect(individualStandings(stats([[1, 1520, 3, 1], [2, 1510, 2, 0]])).ranked.map((x) => x.id)).toEqual([1]);
    expect(individualStandings(stats([]))).toEqual({ requiredMatches: 3, ranked: [], unranked: [] });
  });
});

describe("pairStandings（試合数を考慮した並び）", () => {
  it("3勝0敗より、多く組んで勝っているペアを上にする", () => {
    const order = pairStandings(new Map([
      ["1:2", { win: 3, loss: 0 }],
      ["3:4", { win: 5, loss: 1 }],
      ["5:6", { win: 5, loss: 0 }],
      ["7:8", { win: 0, loss: 3 }],
      ["1:3", { win: 0, loss: 5 }],
    ])).map((p) => p.key);
    expect(order).toEqual(["5:6", "3:4", "1:2", "7:8", "1:3"]);
  });
});

import { describe, expect, it, vi } from "vitest";
import { createSessionStore } from "@/state/session-store";
import type { PairHistory } from "@/engine/models";
import { DEFAULT_SHUFFLE_CONFIG } from "@/engine/shuffle-config";
import type { SessionRepository, SessionRow } from "@/data/session-repository";
import type { HistoryRepository } from "@/data/history-repository";
import type { MatchLogRepository } from "@/data/match-log-repository";

const emptyHist = (): PairHistory => ({ partnerW: new Map(), opponentW: new Map() });

function makeDeps() {
  const upsertedRows: SessionRow[] = [];
  const addedMatches: unknown[] = [];
  return {
    upsertedRows,
    addedMatches,
    sessionRepo: {
      loadOngoing: vi.fn().mockResolvedValue(null),
      loadPast: vi.fn().mockResolvedValue([]),
      loadById: vi.fn().mockResolvedValue(null),
      upsert: vi.fn().mockImplementation(async (r: SessionRow) => {
        upsertedRows.push(r);
      }),
      update: vi.fn().mockImplementation(async (r: SessionRow) => {
        upsertedRows.push(r);
      }),
      deleteById: vi.fn().mockResolvedValue(undefined),
      deleteOngoing: vi.fn().mockResolvedValue(undefined),
    } satisfies SessionRepository,
    historyRepo: {
      // 呼ぶたびに新しいオブジェクトを返す。DB から読み直す本物と同じ挙動で、
      // 使い回すとセッション中に積んだ重みが「読み直し」でも消えず、
      // 履歴の組み直し（endSessionAtCurrentRound）を検証できない。
      loadPairHistory: vi.fn().mockImplementation(async () => emptyHist()),
      upsertPairWeights: vi.fn().mockResolvedValue(undefined),
      decayAll: vi.fn().mockResolvedValue(undefined),
    } satisfies HistoryRepository,
    matchLogRepo: {
      list: vi.fn().mockResolvedValue([]),
      add: vi.fn().mockImplementation(async (m: unknown) => {
        addedMatches.push(m);
        return m;
      }),
      deleteBySession: vi.fn().mockResolvedValue(undefined),
      deleteByRoundCourt: vi.fn().mockResolvedValue(undefined),
      editPastCourtWinner: vi.fn().mockResolvedValue(undefined),
    } satisfies MatchLogRepository,
  };
}

const baseInput = {
  date: new Date("2026-05-25"),
  location: "GG Tennis Club",
  courtCount: 2,
  allowSingles: false,
  memberIds: [1, 2, 3, 4, 5, 6, 7, 8],
};

describe("session store", () => {
  // Test 1: session starts null
  it("session.value is null before any action", () => {
    const deps = makeDeps();
    const store = createSessionStore(deps);
    expect(store.session.value).toBeNull();
  });

  // Test 2: startNewSession seeds attendees with todayNumbers 1..N
  it("startNewSession assigns todayNumbers 1..N in memberIds order", async () => {
    const deps = makeDeps();
    const store = createSessionStore(deps);
    await store.startNewSession(baseInput);

    const s = store.session.value!;
    expect(s).not.toBeNull();
    expect(s.attendees).toHaveLength(8);
    for (let i = 0; i < 8; i++) {
      expect(s.attendees[i]!.todayNumber).toBe(i + 1);
      expect(s.attendees[i]!.ref).toEqual({ kind: "member", memberId: baseInput.memberIds[i] });
    }
  });

  // Test 3: startNewSession persists once to sessionRepo.upsert
  it("startNewSession calls sessionRepo.upsert exactly once", async () => {
    const deps = makeDeps();
    const store = createSessionStore(deps);
    await store.startNewSession(baseInput);

    expect(deps.sessionRepo.upsert).toHaveBeenCalledTimes(1);
    expect(deps.upsertedRows).toHaveLength(1);
    const row = deps.upsertedRows[0]!;
    expect(row.status).toBe("ongoing");
    expect(row.location).toBe("GG Tennis Club");
    expect(row.court_count).toBe(2);
  });

  // Test 4: nextRound throws if no active session
  it("nextRound throws if no session is active", async () => {
    const deps = makeDeps();
    const store = createSessionStore(deps);
    await expect(store.nextRound()).rejects.toThrow();
  });

  // Test 5: nextRound generates a Round with correct shape
  // N=8, courtCount=2, allowSingles=false → 2 doubles, 0 singles, 0 resters
  it("nextRound generates a Round with 2 doubles courts, 0 resters for 8 players 2 courts", async () => {
    const deps = makeDeps();
    const store = createSessionStore(deps);
    await store.startNewSession(baseInput);
    await store.nextRound();

    const s = store.session.value!;
    expect(s.rounds).toHaveLength(1);
    const round = s.rounds[0]!;
    expect(round.index).toBe(0);
    expect(round.courts).toHaveLength(2);
    expect(round.courts.every(c => c.type === "doubles")).toBe(true);
    expect(round.resters).toHaveLength(0);
  });

  // Test 6: nextRound increments currentRoundIndex and persists
  it("nextRound increments currentRoundIndex and persists after each call", async () => {
    const deps = makeDeps();
    const store = createSessionStore(deps);
    await store.startNewSession(baseInput);
    const upsertCountAfterStart = deps.upsertedRows.length; // 1

    await store.nextRound();
    expect(store.session.value!.currentRoundIndex).toBe(0);
    expect(deps.upsertedRows.length).toBe(upsertCountAfterStart + 1);

    await store.nextRound();
    expect(store.session.value!.currentRoundIndex).toBe(1);
    expect(deps.upsertedRows.length).toBe(upsertCountAfterStart + 2);
  });

  // Test 7: recordWinner appends a MatchResult to match log AND persists session
  it("recordWinner adds match log entry and persists session", async () => {
    const deps = makeDeps();
    const store = createSessionStore(deps);
    await store.startNewSession(baseInput);
    await store.nextRound();

    const upsertCountBeforeRecord = deps.upsertedRows.length;
    await store.recordWinner(1, "A");

    // Match log was written
    expect(deps.matchLogRepo.add).toHaveBeenCalledTimes(1);
    const match = deps.addedMatches[0] as { winner: string; courtType: string };
    expect(match.winner).toBe("A");
    expect(match.courtType).toBe("doubles");

    // Session was persisted
    expect(deps.upsertedRows.length).toBe(upsertCountBeforeRecord + 1);
  });

  // Test 8: recordWinner does NOT call matchLogRepo when both teams have memberIds=[]
  it("recordWinner skips matchLogRepo.add when both teams are guests-only", async () => {
    const deps = makeDeps();
    // Use guest-only session
    const store = createSessionStore(deps);
    await store.startNewSession({
      ...baseInput,
      memberIds: [], // no member IDs → all guests
      courtCount: 1,
      allowSingles: true,
    });

    // Manually inject a round with guest-only courts so we can test the guard
    const s = store.session.value!;
    const guestRef = (id: string) => ({ kind: "guest" as const, guestId: id });
    // Directly mutate — we're testing the guard path
    const fakeRound = {
      index: 0,
      courts: [
        {
          number: 1,
          type: "singles" as const,
          teamA: [guestRef("g1")],
          teamB: [guestRef("g2")],
          winner: "none" as const,
        },
      ],
      resters: [],
    };
    s.rounds.push(fakeRound);
    s.currentRoundIndex = 0;

    await store.recordWinner(1, "A");

    expect(deps.matchLogRepo.add).not.toHaveBeenCalled();
  });

  it("recordWinner(null) clears court.winner and deletes the match log row", async () => {
    const deps = makeDeps();
    const store = createSessionStore(deps);
    await store.startNewSession(baseInput);
    await store.nextRound();

    await store.recordWinner(1, "A");
    expect(store.session.value!.rounds[0]!.courts[0]!.winner).toBe("A");
    expect(deps.matchLogRepo.add).toHaveBeenCalledTimes(1);

    await store.recordWinner(1, null);
    expect(store.session.value!.rounds[0]!.courts[0]!.winner).toBe("none");
    expect(deps.matchLogRepo.deleteByRoundCourt).toHaveBeenCalled();
  });

  it("recordWinner switching A→B replaces the match log row", async () => {
    const deps = makeDeps();
    const store = createSessionStore(deps);
    await store.startNewSession(baseInput);
    await store.nextRound();

    await store.recordWinner(1, "A");
    await store.recordWinner(1, "B");

    expect(store.session.value!.rounds[0]!.courts[0]!.winner).toBe("B");
    expect(deps.matchLogRepo.add).toHaveBeenCalledTimes(2);
    // Each set call deletes any prior row for this court before inserting.
    expect(deps.matchLogRepo.deleteByRoundCourt).toHaveBeenCalledTimes(2);
  });

  // Test 9: endSession sets status=past, persists, and clears session.value
  it("endSession sets status to past, persists, and clears session signal", async () => {
    const deps = makeDeps();
    const store = createSessionStore(deps);
    await store.startNewSession(baseInput);

    const upsertCountBefore = deps.upsertedRows.length;
    await store.endSession();

    // Persisted with status=past
    expect(deps.upsertedRows.length).toBe(upsertCountBefore + 1);
    const lastRow = deps.upsertedRows[deps.upsertedRows.length - 1]!;
    expect(lastRow.status).toBe("past");

    // Signal cleared
    expect(store.session.value).toBeNull();
  });

  // Bonus: endSession is a no-op when no session is active
  it("endSession returns silently when no session is active", async () => {
    const deps = makeDeps();
    const store = createSessionStore(deps);
    await expect(store.endSession()).resolves.toBeUndefined();
    expect(deps.sessionRepo.upsert).not.toHaveBeenCalled();
  });

  // Test 11: startNewSession → nextRound → endSession flushes pair history
  // The most critical data-persistence path: history accumulated during the
  // session MUST land in historyRepo.upsertPairWeights at endSession time, or
  // ranking drift accumulates across sessions silently.
  it("endSession flushes accumulated pair history via historyRepo.upsertPairWeights", async () => {
    const deps = makeDeps();
    const store = createSessionStore(deps);
    await store.startNewSession({ ...baseInput, memberIds: [1, 2, 3, 4, 5, 6, 7, 8] });
    await store.nextRound();

    // A round of 8 players in 2 doubles courts produces:
    //  - 2 partner pairs (one per team per court ⇒ 4 partner pairs total, but
    //    since each court has 2 teams of 2, that's C(2,2)=1 partner pair per
    //    team × 4 teams = 4 partner pair-events; written into partnerW as 4 keys)
    //  - 4 × 4 = 16 cross-team opponent pair-events on the 2 courts (8 per court).
    // Exact counts don't matter — the test just asserts the flush happened with
    // non-empty data.
    await store.endSession();

    expect(deps.historyRepo.upsertPairWeights).toHaveBeenCalledTimes(1);
    const updates = (deps.historyRepo.upsertPairWeights as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(Array.isArray(updates)).toBe(true);
    expect((updates as unknown[]).length).toBeGreaterThan(0);
    // Each update row should have the canonical pair key shape (a < b)
    for (const u of updates as { a: number; b: number; partnerW: number; opponentW: number }[]) {
      expect(u.a).toBeLessThan(u.b);
      expect(typeof u.partnerW).toBe("number");
      expect(typeof u.opponentW).toBe("number");
    }
  });

  // ----- resume from DB (phone-lock / PWA reload recovery) -----

  it("resume is a no-op when sessionStore already has a session", async () => {
    const deps = makeDeps();
    const store = createSessionStore(deps);
    await store.startNewSession(baseInput);
    // startNewSession itself checks for a stale ongoing row; resume must not
    // hit the repo again once a session is in memory.
    const callsAfterStart = vi.mocked(deps.sessionRepo.loadOngoing).mock.calls.length;
    const before = store.session.value;
    await store.resume();
    expect(store.session.value).toBe(before);
    expect(vi.mocked(deps.sessionRepo.loadOngoing).mock.calls.length).toBe(callsAfterStart);
  });

  it("resume hydrates session from sessionRepo.loadOngoing when memory is empty", async () => {
    const deps = makeDeps();
    // Pre-populate the repo with an ongoing row that includes a round
    const persistedRow = {
      id: "sess-resume",
      status: "ongoing" as const,
      planned_session_id: null,
      date: "2026-05-31",
      location: "Hendon",
      court_count: 2,
      allow_singles: false,
      attendees: [
        { ref: { kind: "member", memberId: 1 }, todayNumber: 1, isGuest: false },
        { ref: { kind: "member", memberId: 2 }, todayNumber: 2, isGuest: false },
        { ref: { kind: "member", memberId: 3 }, todayNumber: 3, isGuest: false },
        { ref: { kind: "member", memberId: 4 }, todayNumber: 4, isGuest: false },
      ],
      rounds: [
        {
          index: 0,
          courts: [
            {
              number: 1,
              type: "doubles",
              teamA: [{ kind: "member", memberId: 1 }, { kind: "member", memberId: 2 }],
              teamB: [{ kind: "member", memberId: 3 }, { kind: "member", memberId: 4 }],
              winner: "A",
            },
          ],
          resters: [],
        },
      ],
      today_stats: {
        '{"kind":"member","memberId":1}': { play: 1, rest: 0 },
        '{"kind":"member","memberId":2}': { play: 1, rest: 0 },
        '{"kind":"member","memberId":3}': { play: 1, rest: 0 },
        '{"kind":"member","memberId":4}': { play: 1, rest: 0 },
      },
      next_today_number: 5,
      current_round_index: 0,
      created_at: "2026-05-31T08:00:00Z",
      host_token: "tok-abc",
      host_label: "Katsu",
    };
    deps.sessionRepo.loadOngoing = vi.fn().mockResolvedValue(persistedRow);

    const store = createSessionStore(deps);
    expect(store.session.value).toBeNull();

    await store.resume();

    const s = store.session.value;
    expect(s).not.toBeNull();
    expect(s!.id).toBe("sess-resume");
    expect(s!.location).toBe("Hendon");
    expect(s!.rounds).toHaveLength(1);
    expect(s!.rounds[0]!.courts[0]!.winner).toBe("A");
    expect(s!.currentRoundIndex).toBe(0);
    expect(s!.attendees).toHaveLength(4);
    expect(s!.hostLabel).toBe("Katsu");
    // today_stats was JSONB Record; should be rebuilt into a Map
    expect(s!.todayStats.size).toBe(4);
    // Pair history should be loaded so the next round-builder call has data
    expect(deps.historyRepo.loadPairHistory).toHaveBeenCalled();
  });

  it("resume is a silent no-op when no ongoing session exists in DB", async () => {
    const deps = makeDeps();
    deps.sessionRepo.loadOngoing = vi.fn().mockResolvedValue(null);
    const store = createSessionStore(deps);
    await store.resume();
    expect(store.session.value).toBeNull();
  });

  it("resume replays persisted rounds into pair history so endSession flushes them", async () => {
    const deps = makeDeps();
    // Ongoing row with one already-played round: 1&2 vs 3&4.
    deps.sessionRepo.loadOngoing = vi.fn().mockResolvedValue({
      id: "sess-replay",
      status: "ongoing",
      planned_session_id: null,
      date: "2026-05-31",
      location: "Hendon",
      court_count: 1,
      allow_singles: false,
      attendees: [1, 2, 3, 4].map((id) => ({
        ref: { kind: "member", memberId: id },
        todayNumber: id,
        isGuest: false,
      })),
      rounds: [
        {
          index: 0,
          courts: [
            {
              number: 1,
              type: "doubles",
              teamA: [{ kind: "member", memberId: 1 }, { kind: "member", memberId: 2 }],
              teamB: [{ kind: "member", memberId: 3 }, { kind: "member", memberId: 4 }],
              winner: "A",
            },
          ],
          resters: [],
        },
      ],
      today_stats: {},
      next_today_number: 5,
      current_round_index: 0,
      created_at: "2026-05-31T08:00:00Z",
      host_token: null,
      host_label: null,
    });

    const store = createSessionStore(deps);
    await store.resume();
    await store.endSession();

    // The pre-reload round MUST reach pair history at endSession, or
    // cross-session fairness silently degrades after every phone-lock reload.
    expect(deps.historyRepo.upsertPairWeights).toHaveBeenCalledTimes(1);
    const updates = (deps.historyRepo.upsertPairWeights as ReturnType<typeof vi.fn>).mock
      .calls[0]![0] as { a: number; b: number; partnerW: number; opponentW: number }[];
    const p12 = updates.find((u) => u.a === 1 && u.b === 2);
    const p34 = updates.find((u) => u.a === 3 && u.b === 4);
    const o13 = updates.find((u) => u.a === 1 && u.b === 3);
    expect(p12?.partnerW ?? 0).toBeGreaterThan(0);
    expect(p34?.partnerW ?? 0).toBeGreaterThan(0);
    expect(o13?.opponentW ?? 0).toBeGreaterThan(0);
  });

  it("nextRound ignores a second call while the first is still in flight (double-tap)", async () => {
    const deps = makeDeps();
    const store = createSessionStore(deps);
    await store.startNewSession(baseInput);

    // Slow the persist so the second tap lands while the first is awaiting.
    deps.sessionRepo.upsert = vi
      .fn()
      .mockImplementation(() => new Promise<void>((res) => setTimeout(res, 20)));

    const p1 = store.nextRound();
    expect(store.generating?.value).toBe(true);
    const p2 = store.nextRound(); // double-tap — must be a no-op
    await Promise.all([p1, p2]);

    expect(store.session.value!.rounds).toHaveLength(1);
    expect(store.session.value!.currentRoundIndex).toBe(0);
    expect(store.generating?.value).toBe(false);
  });

  it("startNewSession rejects when an ongoing session already exists in DB", async () => {
    const deps = makeDeps();
    deps.sessionRepo.loadOngoing = vi.fn().mockResolvedValue({
      id: "sess-stale",
      status: "ongoing",
      planned_session_id: null,
      date: "2026-05-30",
      location: "Hendon",
      court_count: 2,
      allow_singles: false,
      attendees: [],
      rounds: [],
      today_stats: {},
      next_today_number: 1,
      current_round_index: -1,
      created_at: "2026-05-30T08:00:00Z",
      host_token: null,
      host_label: null,
    });

    const store = createSessionStore(deps);
    await expect(store.startNewSession(baseInput)).rejects.toThrow(/未終了/);
    // Must not create a second ongoing row.
    expect(deps.sessionRepo.upsert).not.toHaveBeenCalled();
    expect(store.session.value).toBeNull();
  });

  it("resume → nextRound continues from currentRoundIndex+1, not from R1", async () => {
    const deps = makeDeps();
    // Persisted session sitting at R2 (index 1) of 2 rounds.
    const round = (idx: number) => ({
      index: idx,
      courts: [
        {
          number: 1,
          type: "doubles",
          teamA: [{ kind: "member", memberId: 1 }, { kind: "member", memberId: 2 }],
          teamB: [{ kind: "member", memberId: 3 }, { kind: "member", memberId: 4 }],
          winner: "none",
        },
      ],
      resters: [],
    });
    deps.sessionRepo.loadOngoing = vi.fn().mockResolvedValue({
      id: "sess-x",
      status: "ongoing",
      planned_session_id: null,
      date: "2026-05-31",
      location: "Hendon",
      court_count: 1,
      allow_singles: false,
      attendees: [1, 2, 3, 4].map((id) => ({
        ref: { kind: "member", memberId: id },
        todayNumber: id,
        isGuest: false,
      })),
      rounds: [round(0), round(1)],
      today_stats: {},
      next_today_number: 5,
      current_round_index: 1,
      created_at: "2026-05-31T08:00:00Z",
      host_token: null,
      host_label: null,
    });

    const store = createSessionStore(deps);
    await store.resume();
    expect(store.session.value!.currentRoundIndex).toBe(1);
    expect(store.session.value!.rounds).toHaveLength(2);

    await store.nextRound();
    // Already at the latest persisted round → nextRound generates R3 (index 2)
    expect(store.session.value!.rounds).toHaveLength(3);
    expect(store.session.value!.currentRoundIndex).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// created_at preservation + discardSession (2026-08-02: four same-day rows on
// 2026-07-18 — created_at was rewritten on every save, and never-played
// sessions piled up as junk 'past' rows)
// ---------------------------------------------------------------------------

describe("created_at preservation", () => {
  it("keeps the same created_at across start, rounds, and endSession", async () => {
    const deps = makeDeps();
    const store = createSessionStore(deps);
    await store.startNewSession(baseInput);
    const created = deps.upsertedRows[0]!.created_at;
    expect(created).toBeTruthy();

    await store.nextRound();
    await store.recordWinner(1, "A");
    await store.endSession();

    for (const row of deps.upsertedRows) {
      expect(row.created_at).toBe(created);
    }
  });

  it("resume preserves the DB row's created_at on subsequent saves", async () => {
    const deps = makeDeps();
    deps.sessionRepo.loadOngoing = vi.fn().mockResolvedValue({
      id: "sess-ca",
      status: "ongoing",
      planned_session_id: null,
      date: "2026-05-31",
      location: "Hendon",
      court_count: 2,
      allow_singles: false,
      attendees: [1, 2, 3, 4, 5, 6, 7, 8].map((id) => ({
        ref: { kind: "member", memberId: id },
        todayNumber: id,
        isGuest: false,
      })),
      rounds: [],
      today_stats: {},
      next_today_number: 9,
      current_round_index: -1,
      created_at: "2026-05-31T08:00:00Z",
      host_token: null,
      host_label: null,
    });
    const store = createSessionStore(deps);
    await store.resume();
    await store.nextRound();

    expect(deps.upsertedRows.at(-1)!.created_at).toBe("2026-05-31T08:00:00Z");
  });
});

describe("discardSession", () => {
  it("deletes the ongoing row and does NOT flush pair history", async () => {
    const deps = makeDeps();
    const store = createSessionStore(deps);
    await store.startNewSession(baseInput);
    await store.nextRound();
    const id = store.session.value!.id;

    await store.discardSession();

    expect(deps.sessionRepo.deleteOngoing).toHaveBeenCalledWith(id);
    expect(deps.historyRepo.upsertPairWeights).not.toHaveBeenCalled();
    // No ongoing→past update either — the row is gone, not archived.
    expect(deps.sessionRepo.update).not.toHaveBeenCalled();
    expect(store.session.value).toBeNull();
  });

  it("keeps the in-memory session when the delete is rejected", async () => {
    const deps = makeDeps();
    deps.sessionRepo.deleteOngoing = vi.fn().mockRejectedValue(new Error("discard_blocked"));
    const store = createSessionStore(deps);
    await store.startNewSession(baseInput);

    await expect(store.discardSession()).rejects.toThrow("discard_blocked");
    expect(store.session.value).not.toBeNull();
  });

  it("is a silent no-op without an active session", async () => {
    const deps = makeDeps();
    const store = createSessionStore(deps);
    await store.discardSession();
    expect(deps.sessionRepo.deleteOngoing).not.toHaveBeenCalled();
  });
});

describe("shuffle config + gender (v1.6)", () => {
  it("snapshots shuffleConfig + genders at start and persists shuffle_config", async () => {
    const deps = makeDeps();
    const store = createSessionStore(deps);
    await store.startNewSession({
      ...baseInput,
      memberIds: [1, 2, 3, 4],
      shuffleConfig: { genderBalance: true, genderStrength: "strong", pairStrength: "mid", oppStrength: "mid" },
      memberGenders: new Map([
        [1, "male"],
        [2, "male"],
        [3, "female"],
        [4, "female"],
      ]),
    });
    const s = store.session.value!;
    expect(s.shuffleConfig.genderBalance).toBe(true);
    expect(s.attendees.find(a => a.ref.kind === "member" && a.ref.memberId === 3)?.gender).toBe("female");
    const last = deps.upsertedRows[deps.upsertedRows.length - 1]!;
    expect(last.shuffle_config).toMatchObject({ genderBalance: true, genderStrength: "strong" });
  });

  it("defaults to DEFAULT_SHUFFLE_CONFIG and unknown genders when input omits them", async () => {
    const deps = makeDeps();
    const store = createSessionStore(deps);
    await store.startNewSession(baseInput);
    const s = store.session.value!;
    expect(s.shuffleConfig).toEqual(DEFAULT_SHUFFLE_CONFIG);
    expect(s.attendees[0]!.gender).toBe("unknown");
  });

  it("defaults shuffleConfig for legacy rows on resume", async () => {
    const deps = makeDeps();
    deps.sessionRepo.loadOngoing = vi.fn().mockResolvedValue({
      id: "sess-legacy",
      status: "ongoing" as const,
      planned_session_id: null,
      date: "2026-05-31",
      location: "Hendon",
      court_count: 2,
      allow_singles: false,
      attendees: [
        { ref: { kind: "member", memberId: 1 }, todayNumber: 1, isGuest: false },
        { ref: { kind: "member", memberId: 2 }, todayNumber: 2, isGuest: false },
      ],
      rounds: [],
      today_stats: {
        '{"kind":"member","memberId":1}': { play: 0, rest: 0 },
        '{"kind":"member","memberId":2}': { play: 0, rest: 0 },
      },
      next_today_number: 3,
      current_round_index: -1,
      created_at: "2026-05-31T08:00:00Z",
      host_token: null,
      host_label: null,
      // no shuffle_config key — pre-v1.6 row
    });
    const store = createSessionStore(deps);
    await store.resume();
    expect(store.session.value!.shuffleConfig).toEqual(DEFAULT_SHUFFLE_CONFIG);
  });
});

// ---------------------------------------------------------------------------
// Pre-generating the whole night (2026-08-28)
// ---------------------------------------------------------------------------
//
// LINE の無料枠はメッセージ数×人数で減る。1ラウンド1通で送ると 2時間6ラウンドで
// 114通（19人）。全ラウンドを先に組んで1通で流すため、まとめて生成できるようにする。
// ラウンドを組んだ時点で play/rest/singles とペア履歴が加算されるので、
// 実際に5ラウンドで終わった夜は「やっていない6本目」を捨てて統計を組み直す必要がある。
describe("session store — 全ラウンド先出し", () => {
  it("generateRounds(6) で6ラウンド作り、表示は1ラウンド目に戻す", async () => {
    const deps = makeDeps();
    const store = createSessionStore(deps);
    await store.startNewSession({ ...baseInput, shuffleConfig: DEFAULT_SHUFFLE_CONFIG });

    await store.generateRounds(6);

    expect(store.session.value!.rounds).toHaveLength(6);
    expect(store.session.value!.currentRoundIndex).toBe(0);
  });

  it("先に作ってあっても7ラウンド目は手で作れる", async () => {
    const deps = makeDeps();
    const store = createSessionStore(deps);
    await store.startNewSession({ ...baseInput, shuffleConfig: DEFAULT_SHUFFLE_CONFIG });
    await store.generateRounds(6);

    // 6本目まで進んでから、もう1本
    for (let i = 0; i < 5; i++) await store.nextRound();
    expect(store.session.value!.currentRoundIndex).toBe(5);
    await store.nextRound();

    expect(store.session.value!.rounds).toHaveLength(7);
    expect(store.session.value!.currentRoundIndex).toBe(6);
  });

  it("5ラウンド目で終了すると6本目は捨てられる", async () => {
    const deps = makeDeps();
    const store = createSessionStore(deps);
    await store.startNewSession({ ...baseInput, shuffleConfig: DEFAULT_SHUFFLE_CONFIG });
    await store.generateRounds(6);
    for (let i = 0; i < 4; i++) await store.nextRound();   // 5ラウンド目

    await store.endSessionAtCurrentRound();

    const row = deps.upsertedRows.at(-1)!;
    expect((row.rounds as unknown[])).toHaveLength(5);
  });

  it("捨てたラウンド分の出場・休みカウントが残らない", async () => {
    const deps = makeDeps();
    const store = createSessionStore(deps);
    await store.startNewSession({ ...baseInput, shuffleConfig: DEFAULT_SHUFFLE_CONFIG });
    await store.generateRounds(6);
    for (let i = 0; i < 4; i++) await store.nextRound();

    await store.endSessionAtCurrentRound();

    const row = deps.upsertedRows.at(-1)!;
    const stats = row.today_stats as Record<string, { play: number; rest: number }>;
    for (const [key, v] of Object.entries(stats)) {
      expect(v.play + v.rest, `${key} が5ラウンド分になっていない`).toBe(5);
    }
  });

  it("最終ラウンドで終了すれば全部残る", async () => {
    const deps = makeDeps();
    const store = createSessionStore(deps);
    await store.startNewSession({ ...baseInput, shuffleConfig: DEFAULT_SHUFFLE_CONFIG });
    await store.generateRounds(6);
    for (let i = 0; i < 5; i++) await store.nextRound();

    await store.endSessionAtCurrentRound();

    expect((deps.upsertedRows.at(-1)!.rounds as unknown[])).toHaveLength(6);
  });

  it("捨てたラウンドのペア履歴は保存されない", async () => {
    const deps = makeDeps();
    const store = createSessionStore(deps);
    await store.startNewSession({ ...baseInput, shuffleConfig: DEFAULT_SHUFFLE_CONFIG });
    await store.generateRounds(6);
    // 1ラウンド目で終了 → 2コート×2ペア＝4組だけが履歴に載る
    await store.endSessionAtCurrentRound();

    const updates = deps.historyRepo.upsertPairWeights.mock.calls.at(-1)![0] as
      { partnerW: number }[];
    expect(updates.filter((u) => u.partnerW > 0)).toHaveLength(4);
  });
});

// ---------------------------------------------------------------------------
// 途中参加・途中離脱（changeAttendees）
// ---------------------------------------------------------------------------

const memberIdsIn = (round: { courts: { teamA: unknown[]; teamB: unknown[] }[]; resters: unknown[] }): number[] => {
  const refs = [
    ...round.courts.flatMap((c) => [...c.teamA, ...c.teamB]),
    ...round.resters,
  ] as { kind: string; memberId: number }[];
  return refs.filter((r) => r.kind === "member").map((r) => r.memberId).sort((a, b) => a - b);
};

describe("session store — 途中参加・途中離脱", () => {
  async function sixRoundsAtR2() {
    const deps = makeDeps();
    const store = createSessionStore(deps);
    await store.startNewSession({ ...baseInput, shuffleConfig: DEFAULT_SHUFFLE_CONFIG });
    await store.generateRounds(6);
    await store.nextRound(); // R2 を表示中（index 1）
    return { deps, store };
  }

  it("追加した人は末尾の番号をもらい、既存の番号は変わらない", async () => {
    const { store } = await sixRoundsAtR2();

    await store.changeAttendees({ memberIds: [1, 2, 3, 4, 5, 6, 7, 8, 9] });

    const s = store.session.value!;
    expect(s.attendees).toHaveLength(9);
    expect(s.attendees[8]!.ref).toEqual({ kind: "member", memberId: 9 });
    expect(s.attendees[8]!.todayNumber).toBe(9);
    for (let i = 0; i < 8; i++) expect(s.attendees[i]!.todayNumber).toBe(i + 1);
  });

  it("追加した人は未実施ラウンドにだけ出る（実施済みは変わらない）", async () => {
    const { store } = await sixRoundsAtR2();
    const before = store.session.value!.rounds.map(memberIdsIn);

    await store.changeAttendees({ memberIds: [1, 2, 3, 4, 5, 6, 7, 8, 9] });

    const s = store.session.value!;
    expect(s.rounds).toHaveLength(6);
    expect(s.currentRoundIndex).toBe(1);
    // R1・R2 は手つかず
    expect(memberIdsIn(s.rounds[0]!)).toEqual(before[0]);
    expect(memberIdsIn(s.rounds[1]!)).toEqual(before[1]);
    // R3 以降に 9番が入る
    for (let i = 2; i < 6; i++) expect(memberIdsIn(s.rounds[i]!)).toContain(9);
    expect(memberIdsIn(s.rounds[0]!)).not.toContain(9);
  });

  it("離脱した人は未実施ラウンドに出ない（実施済みの記録は残る）", async () => {
    const { store } = await sixRoundsAtR2();

    await store.changeAttendees({ memberIds: [1, 2, 3, 4, 5, 6, 7] });

    const s = store.session.value!;
    expect(s.attendees.find((a) => a.ref.kind === "member" && a.ref.memberId === 8)!.left).toBe(true);
    for (let i = 2; i < 6; i++) expect(memberIdsIn(s.rounds[i]!)).not.toContain(8);
    expect(memberIdsIn(s.rounds[0]!)).toContain(8);
  });

  it("途中から来た人の出場・休みは0から始まる", async () => {
    const { store } = await sixRoundsAtR2();

    await store.changeAttendees({ memberIds: [1, 2, 3, 4, 5, 6, 7, 8, 9] });

    // R1・R2 の分だけ既存メンバーに載り、新メンバーは 0 のまま組み直しが始まる
    const s = store.session.value!;
    const nine = s.todayStats.get(JSON.stringify({ kind: "member", memberId: 9 }))!;
    const one = s.todayStats.get(JSON.stringify({ kind: "member", memberId: 1 }))!;
    expect(nine.play + nine.rest).toBe(4); // R3-R6 の4本だけ
    expect(one.play + one.rest).toBe(6);
  });

  it("組み直す先が無ければラウンドは増えない（次のラウンドから反映）", async () => {
    const deps = makeDeps();
    const store = createSessionStore(deps);
    await store.startNewSession({ ...baseInput, shuffleConfig: DEFAULT_SHUFFLE_CONFIG });
    await store.nextRound(); // R1 だけ

    const res = await store.changeAttendees({ memberIds: [1, 2, 3, 4, 5, 6, 7, 8, 9] });

    expect(res.regeneratedFrom).toBeNull();
    expect(store.session.value!.rounds).toHaveLength(1);
    await store.nextRound();
    expect(memberIdsIn(store.session.value!.rounds[1]!)).toContain(9);
  });

  it("残り2人未満になる離脱は拒否し、何も変えない", async () => {
    const { store } = await sixRoundsAtR2();

    await expect(store.changeAttendees({ memberIds: [1] })).rejects.toThrow();
    expect(store.session.value!.attendees.every((a) => !a.left)).toBe(true);
    expect(store.session.value!.rounds).toHaveLength(6);
  });

  it("戻ってきた人は再び組まれる", async () => {
    const { store } = await sixRoundsAtR2();
    await store.changeAttendees({ memberIds: [1, 2, 3, 4, 5, 6, 7] });
    await store.changeAttendees({ memberIds: [1, 2, 3, 4, 5, 6, 7, 8] });

    const s = store.session.value!;
    expect(s.attendees.find((a) => a.ref.kind === "member" && a.ref.memberId === 8)!.left).toBe(false);
    expect(memberIdsIn(s.rounds[5]!)).toContain(8);
  });

  it("変更後の状態を保存する", async () => {
    const { deps, store } = await sixRoundsAtR2();
    await store.changeAttendees({ memberIds: [1, 2, 3, 4, 5, 6, 7, 8, 9] });

    const row = deps.upsertedRows.at(-1)!;
    expect((row.attendees as unknown[])).toHaveLength(9);
    expect(row.current_round_index).toBe(1);
  });
});

describe("changeAttendees — 通信が落ちたとき", () => {
  it("ペア履歴の読み直しに失敗しても、セッションを壊さない", async () => {
    const deps = makeDeps();
    const store = createSessionStore(deps);
    await store.startNewSession({ ...baseInput, shuffleConfig: DEFAULT_SHUFFLE_CONFIG });
    await store.generateRounds(6);
    await store.nextRound(); // R2 表示中

    deps.historyRepo.loadPairHistory.mockRejectedValueOnce(new Error("offline"));
    await expect(store.changeAttendees({ memberIds: [1, 2, 3, 4, 5, 6, 7, 8, 9] }))
      .rejects.toThrow("offline");

    // ラウンドも参加者も手つかず。resume() は session が非nullだとDBを読み直さないので、
    // ここが半端に壊れると復旧手段が無くなる。
    const s = store.session.value!;
    expect(s.rounds).toHaveLength(6);
    expect(s.attendees).toHaveLength(8);
    expect(s.currentRoundIndex).toBe(1);
  });

  it("保存に失敗しても以後の操作をブロックしない", async () => {
    const deps = makeDeps();
    const store = createSessionStore(deps);
    await store.startNewSession({ ...baseInput, shuffleConfig: DEFAULT_SHUFFLE_CONFIG });
    await store.generateRounds(6);
    await store.nextRound();

    deps.sessionRepo.upsert.mockRejectedValueOnce(new Error("offline"));
    await expect(store.changeAttendees({ memberIds: [1, 2, 3, 4, 5, 6, 7, 8, 9] }))
      .rejects.toThrow("offline");

    expect(store.generating.value).toBe(false);
    await store.nextRound();
    expect(store.session.value!.currentRoundIndex).toBe(2);
  });

  it("memberIds に同じ人が2回入っていても増やさない", async () => {
    const deps = makeDeps();
    const store = createSessionStore(deps);
    await store.startNewSession({ ...baseInput, shuffleConfig: DEFAULT_SHUFFLE_CONFIG });
    await store.nextRound();

    await store.changeAttendees({ memberIds: [1, 2, 3, 4, 5, 6, 7, 8, 9, 9] });

    expect(store.session.value!.attendees).toHaveLength(9);
  });
});

// ---------------------------------------------------------------------------
// 途中離脱の代役と「先のラウンドは差し替えだけ」（2026-11-21 の夜）
// ---------------------------------------------------------------------------
//
// 13人・2コートで6本先出し → R4 の途中で1人が帰り、休憩の人が
// 代わりに入って勝った。修正前は R4 が一切変わらず、帰った人が休憩だった
// R5 まで顔ぶれが総入れ替えになっていた。

type Ref = { kind: string; memberId: number };
const ids13 = Array.from({ length: 13 }, (_, i) => i + 1);
const onCourt = (round: { courts: { teamA: unknown[]; teamB: unknown[] }[] }): number[] =>
  (round.courts.flatMap((c) => [...c.teamA, ...c.teamB]) as Ref[]).map((r) => r.memberId);
const restersOf = (round: { resters: unknown[] }): number[] => (round.resters as Ref[]).map((r) => r.memberId);
const courtKey = (c: { teamA: unknown[]; teamB: unknown[] }) => JSON.stringify([c.teamA, c.teamB]);

async function thirteenAtR4() {
  const deps = makeDeps();
  const store = createSessionStore(deps);
  await store.startNewSession({
    ...baseInput,
    memberIds: ids13,
    date: new Date("2026-11-21"),
    shuffleConfig: DEFAULT_SHUFFLE_CONFIG,
  });
  await store.generateRounds(6);
  for (let i = 0; i < 3; i++) await store.nextRound(); // R4 を表示中（index 3）
  return { deps, store };
}

describe("session store — 途中離脱は差し替えだけ（組み直さない）", () => {
  it("帰った人が休憩だったラウンドは、休憩から外れるだけで顔ぶれは変わらない", async () => {
    const { store } = await thirteenAtR4();
    const s0 = store.session.value!;
    // R5 で休憩している人を帰らせる
    const leaver = restersOf(s0.rounds[4]!)[0]!;
    const beforeR5 = s0.rounds[4]!.courts.map(courtKey);

    const res = await store.changeAttendees({ memberIds: ids13.filter((x) => x !== leaver) });

    const s = store.session.value!;
    expect(res.futureMode).toBe("patched");
    expect(s.rounds[4]!.courts.map(courtKey)).toEqual(beforeR5);
    expect(restersOf(s.rounds[4]!)).not.toContain(leaver);
  });

  it("帰った人が出るはずだった枠だけ、休憩の人と入れ替わる（他のコートはそのまま）", async () => {
    const { store } = await thirteenAtR4();
    const before = store.session.value!.rounds.map((r) => structuredClone(r));
    // R6 でコートに出る人を帰らせる
    const leaver = onCourt(before[5]!)[0]!;

    await store.changeAttendees({ memberIds: ids13.filter((x) => x !== leaver) });

    const s = store.session.value!;
    expect(s.rounds).toHaveLength(6);
    for (let i = 4; i < 6; i++) {
      const r = s.rounds[i]!;
      expect([...onCourt(r), ...restersOf(r)]).not.toContain(leaver);
      expect(onCourt(r)).toHaveLength(8);
      // 帰った人がいなかったコートは1面も変わらない
      const untouched = before[i]!.courts.filter((c) => !onCourt({ courts: [c] }).includes(leaver));
      for (const c of untouched) {
        expect(r.courts.map(courtKey)).toContain(courtKey(c));
      }
      // 代わりに入った人は、元のラウンドで休憩していた人
      const newcomer = onCourt(r).filter((x) => !onCourt(before[i]!).includes(x));
      for (const n of newcomer) expect(restersOf(before[i]!)).toContain(n);
    }
  });

  it("差し替え後の出場・休み回数がラウンドの中身と一致する", async () => {
    const { store } = await thirteenAtR4();
    const leaver = onCourt(store.session.value!.rounds[5]!)[0]!;
    await store.changeAttendees({ memberIds: ids13.filter((x) => x !== leaver) });

    const s = store.session.value!;
    for (const id of ids13) {
      const st = s.todayStats.get(JSON.stringify({ kind: "member", memberId: id }))!;
      const play = s.rounds.filter((r) => onCourt(r).includes(id)).length;
      const rest = s.rounds.filter((r) => restersOf(r).includes(id)).length;
      expect([st.play, st.rest]).toEqual([play, rest]);
    }
  });

  it("休憩の人がいないラウンドは差し替えられないので組み直す", async () => {
    // 8人・2コート = 休憩なし
    const deps = makeDeps();
    const store = createSessionStore(deps);
    await store.startNewSession({ ...baseInput, shuffleConfig: DEFAULT_SHUFFLE_CONFIG });
    await store.generateRounds(6);
    await store.nextRound();

    const res = await store.changeAttendees({ memberIds: [1, 2, 3, 4, 5, 6, 7] });

    const s = store.session.value!;
    expect(res.futureMode).toBe("regenerated");
    for (let i = 2; i < 6; i++) expect([...onCourt(s.rounds[i]!), ...restersOf(s.rounds[i]!)]).not.toContain(8);
  });

  it("人が増えたときは今までどおり組み直す（新しい人を入れるため）", async () => {
    const { store } = await thirteenAtR4();
    const res = await store.changeAttendees({ memberIds: [...ids13, 14] });
    expect(res.futureMode).toBe("regenerated");
    expect(onCourt(store.session.value!.rounds[4]!).concat(restersOf(store.session.value!.rounds[4]!))).toContain(14);
  });
});

describe("session store — 今のラウンドに代役を入れる", () => {
  it("帰った人の枠に代役が入り、帰った人は今のラウンドから消える", async () => {
    const { store } = await thirteenAtR4();
    const r4 = store.session.value!.rounds[3]!;
    const leaver = onCourt(r4)[0]!;
    const sub = restersOf(r4)[0]!;

    const res = await store.changeAttendees({
      memberIds: ids13.filter((x) => x !== leaver),
      currentSubstitutes: new Map([[leaver, sub]]),
    });

    const s = store.session.value!;
    expect(res.substituted).toBe(1);
    expect(res.regeneratedFrom).toBe(3); // LINE は今のラウンドから送り直す
    expect(s.currentRoundIndex).toBe(3);
    expect(onCourt(s.rounds[3]!)).toContain(sub);
    expect(onCourt(s.rounds[3]!)).not.toContain(leaver);
    expect(restersOf(s.rounds[3]!)).not.toContain(sub);
    expect(restersOf(s.rounds[3]!)).not.toContain(leaver);
    // 代役の位置は帰った人と同じ（同じコート・同じチーム）
    const idx = onCourt(r4).indexOf(leaver);
    expect(onCourt(s.rounds[3]!)[idx]).toBe(sub);
  });

  it("勝敗を付けたあとに代役を入れたら、ランキングの記録も代役で付け直す", async () => {
    const { deps, store } = await thirteenAtR4();
    const r4 = store.session.value!.rounds[3]!;
    const court = r4.courts[0]!;
    const leaver = (court.teamB[0] as Ref).memberId;
    const sub = restersOf(r4)[0]!;
    await store.recordWinner(court.number, "B");
    deps.matchLogRepo.deleteByRoundCourt.mockClear();
    deps.addedMatches.length = 0;

    await store.changeAttendees({
      memberIds: ids13.filter((x) => x !== leaver),
      currentSubstitutes: new Map([[leaver, sub]]),
    });

    const s = store.session.value!;
    expect(s.rounds[3]!.courts[0]!.winner).toBe("B");
    expect(deps.matchLogRepo.deleteByRoundCourt).toHaveBeenCalledWith(
      s.id, 3, (court.teamA as Ref[]).map((r) => r.memberId),
    );
    const added = deps.addedMatches.at(-1) as { teamB: number[]; winner: string };
    expect(added.winner).toBe("B");
    expect(added.teamB).toContain(sub);
    expect(added.teamB).not.toContain(leaver);
  });

  it("代役にコートに出ている人を指定したら拒否し、何も変えない", async () => {
    const { store } = await thirteenAtR4();
    const r4 = structuredClone(store.session.value!.rounds[3]!);
    const [leaver, other] = onCourt(r4);

    await expect(store.changeAttendees({
      memberIds: ids13.filter((x) => x !== leaver),
      currentSubstitutes: new Map([[leaver!, other!]]),
    })).rejects.toThrow();

    const s = store.session.value!;
    expect(s.rounds[3]).toEqual(r4);
    expect(s.attendees.every((a) => !a.left)).toBe(true);
  });

  it("代役の候補は今のラウンドの休憩の人で、出場の少ない人が先", async () => {
    const { store } = await thirteenAtR4();
    const s = store.session.value!;
    const leaver = onCourt(s.rounds[3]!)[0]!;
    const staying = ids13.filter((x) => x !== leaver);

    const ranked = store.suggestSubstitutes(leaver, staying).map((r) => (r as Ref).memberId);

    expect([...ranked].sort((a, b) => a - b)).toEqual([...restersOf(s.rounds[3]!)].sort((a, b) => a - b));
    const playedBefore = (id: number) => s.rounds.slice(0, 3).filter((r) => onCourt(r).includes(id)).length;
    for (let i = 1; i < ranked.length; i++) {
      expect(playedBefore(ranked[i - 1]!)).toBeLessThanOrEqual(playedBefore(ranked[i]!));
    }
  });
});

describe("changeAttendees — レビュー指摘の回帰", () => {
  it("帰った人が先のラウンドで休憩だけなら、LINE の送り直し対象は無い", async () => {
    // 5本先出しで R4 表示中 → 未実施は R5 だけ。R5 で休憩の人が帰る。
    const deps = makeDeps();
    const store = createSessionStore(deps);
    await store.startNewSession({ ...baseInput, memberIds: ids13, date: new Date("2026-11-21"), shuffleConfig: DEFAULT_SHUFFLE_CONFIG });
    await store.generateRounds(5);
    for (let i = 0; i < 3; i++) await store.nextRound();
    const leaver = restersOf(store.session.value!.rounds[4]!)[0]!;

    const res = await store.changeAttendees({ memberIds: ids13.filter((x) => x !== leaver) });

    expect(res.futureMode).toBe("patched");
    expect(res.regeneratedFrom).toBeNull();
  });

  it("送り直しは中身が変わった最初のラウンドから", async () => {
    const { store } = await thirteenAtR4();
    const s0 = store.session.value!;
    // R5 は休憩、R6 でコートに出る人
    const leaver = restersOf(s0.rounds[4]!).find((id) => onCourt(s0.rounds[5]!).includes(id));
    expect(leaver).toBeDefined();

    const res = await store.changeAttendees({ memberIds: ids13.filter((x) => x !== leaver) });
    expect(res.regeneratedFrom).toBe(5);
  });

  it("代役の記録付け直しは、やり直しても二重にならないよう新しい team_a の行も消す", async () => {
    const { deps, store } = await thirteenAtR4();
    const r4 = store.session.value!.rounds[3]!;
    const court = r4.courts[0]!;
    const leaver = (court.teamA[0] as Ref).memberId;
    const sub = restersOf(r4)[0]!;
    await store.recordWinner(court.number, "A");
    deps.matchLogRepo.deleteByRoundCourt.mockClear();

    await store.changeAttendees({
      memberIds: ids13.filter((x) => x !== leaver),
      currentSubstitutes: new Map([[leaver, sub]]),
    });

    const newA = (store.session.value!.rounds[3]!.courts[0]!.teamA as Ref[]).map((r) => r.memberId);
    expect(deps.matchLogRepo.deleteByRoundCourt).toHaveBeenCalledWith(expect.any(String), 3, newA);
  });

  it("「前」で戻ってから離脱させても、勝敗を付けた先のラウンドはそのまま残す（2026-11-24）", async () => {
    const { store } = await thirteenAtR4();
    await store.nextRound(); // R5
    const r5 = structuredClone(store.session.value!.rounds[4]!);
    await store.recordWinner(r5.courts[0]!.number, "A");
    store.goToPreviousRound(); // R4 に戻る

    await store.changeAttendees({ memberIds: ids13.slice(0, 12) });
    const s = store.session.value!;
    // 変更は勝敗のある最後のラウンド（R5）の次から。R5 は組み合わせも勝敗もそのまま。
    expect(s.rounds[4]!.courts.map((c) => [c.teamA, c.teamB])).toEqual(r5.courts.map((c) => [c.teamA, c.teamB]));
    expect(s.rounds[4]!.courts[0]!.winner).toBe("A");
    expect(s.currentRoundIndex).toBe(4); // 画面も最新（R5）に戻る
  });
});

describe("changeAttendees — Codex レビュー指摘の回帰", () => {
  it("代役の記録追加に失敗したら、元の記録を戻してセッションは変えない", async () => {
    const { deps, store } = await thirteenAtR4();
    const r4 = structuredClone(store.session.value!.rounds[3]!);
    const court = r4.courts[0]!;
    const leaver = (court.teamB[0] as Ref).memberId;
    const sub = restersOf(r4)[0]!;
    await store.recordWinner(court.number, "B");
    deps.addedMatches.length = 0;
    deps.matchLogRepo.add.mockRejectedValueOnce(new Error("offline"));

    await expect(store.changeAttendees({
      memberIds: ids13.filter((x) => x !== leaver),
      currentSubstitutes: new Map([[leaver, sub]]),
    })).rejects.toThrow("offline");

    const restored = deps.addedMatches.at(-1) as { teamA: number[]; teamB: number[]; winner: string };
    expect(restored.teamB).toEqual((court.teamB as Ref[]).map((r) => r.memberId));
    expect(restored.winner).toBe("B");
    const s = store.session.value!;
    expect(onCourt(s.rounds[3]!)).toContain(leaver);
    expect(s.attendees.every((a) => !a.left)).toBe(true);
  });

  it("「前」で戻ってから変更しても、勝敗付きの先ラウンドの記録（match_log）は消さない", async () => {
    const { deps, store } = await thirteenAtR4();
    await store.nextRound(); // R5
    const r5court = store.session.value!.rounds[4]!.courts[0]!;
    await store.recordWinner(r5court.number, "A");
    store.goToPreviousRound(); // R4
    deps.matchLogRepo.deleteByRoundCourt.mockClear();

    await store.changeAttendees({ memberIds: ids13.slice(0, 12) });

    expect(deps.matchLogRepo.deleteByRoundCourt).not.toHaveBeenCalled();
  });

  it("「前」で戻ってから途中で抜けた人の代役を選ぶと、勝敗のある最新ラウンドに付く", async () => {
    const { deps, store } = await thirteenAtR4();
    await store.nextRound(); // R5
    const r5 = structuredClone(store.session.value!.rounds[4]!);
    await store.recordWinner(r5.courts[0]!.number, "A");
    store.goToPreviousRound(); // R4
    const leaver = (r5.courts[0]!.teamA[0] as Ref).memberId;
    const sub = restersOf(r5)[0]!;
    const r4 = structuredClone(store.session.value!.rounds[3]!);

    // 候補も R5（最新）のお休みの人から出る
    const cands = store.suggestSubstitutes(leaver, ids13.filter((x) => x !== leaver));
    expect(cands.map((r) => (r as Ref).memberId)).toContain(sub);

    await store.changeAttendees({
      memberIds: ids13.filter((x) => x !== leaver),
      currentSubstitutes: new Map([[leaver, sub]]),
    });
    const s = store.session.value!;
    expect(onCourt(s.rounds[4]!)).toContain(sub);
    expect(onCourt(s.rounds[4]!)).not.toContain(leaver);
    expect(onCourt(s.rounds[3]!)).toEqual(onCourt(r4)); // 戻って見ていた R4 は変えない
    // 記録の付け直しも R5（roundIndex 4）に対して行う
    expect(deps.matchLogRepo.deleteByRoundCourt).toHaveBeenCalledWith(expect.anything(), 4, expect.anything());
    expect(deps.matchLogRepo.deleteByRoundCourt).not.toHaveBeenCalledWith(expect.anything(), 3, expect.anything());
    expect(deps.matchLogRepo.add).toHaveBeenLastCalledWith(expect.objectContaining({ roundIndex: 4 }));
  });
});

// ---------------------------------------------------------------------------
// 代役と「先に組んであるラウンド」のペア重複（2026-12-27、verify スキルで発見）
// ---------------------------------------------------------------------------
//
// 代役はそれより前のラウンドのペアしか見ずに選ばれていたので、R5 に入れた人が
// R6 に組んである相手と同じペアになった。休みの公平（出場の少ない人が先）は崩さず、
// 出場が同じ人の中に重複しない人がいれば、必ずその人を選ぶ。

type AnyRound = { courts: { teamA: unknown[]; teamB: unknown[] }[]; resters: unknown[] };
const pairsOf = (round: AnyRound): string[] =>
  round.courts
    .flatMap((c) => [c.teamA, c.teamB] as Ref[][])
    .filter((team) => team.length === 2)
    .map((team) => team.map((r) => r.memberId).sort((a, b) => a - b).join(":"));
const pairOf = (a: number, b: number) => [a, b].sort((x, y) => x - y).join(":");
const mateOf = (round: AnyRound, id: number): number | undefined =>
  (round.courts.flatMap((c) => [c.teamA, c.teamB]) as Ref[][])
    .find((team) => team.some((r) => r.memberId === id))
    ?.find((r) => r.memberId !== id)?.memberId;
const playsBefore = (rounds: AnyRound[], i: number, id: number) =>
  rounds.slice(0, i).filter((r) => onCourt(r).includes(id)).length;

async function thirteenAtR4On(day: number) {
  const store = createSessionStore(makeDeps());
  await store.startNewSession({
    ...baseInput,
    memberIds: ids13,
    date: new Date(Date.UTC(2026, 11, day)),
    shuffleConfig: DEFAULT_SHUFFLE_CONFIG,
  });
  await store.generateRounds(6);
  for (let i = 0; i < 3; i++) await store.nextRound();
  return store;
}

describe("代役は先に組んであるラウンドのペアとも重ならない", () => {
  it("先のラウンドの差し替え: 避けられる重複を作らない", async () => {
    const avoidable: string[] = [];
    let swaps = 0;
    for (let day = 1; day <= 30; day++) {
      for (const leaver of ids13) {
        const store = await thirteenAtR4On(day);
        const before = store.session.value!.rounds.map((r) => structuredClone(r));
        await store.changeAttendees({ memberIds: ids13.filter((x) => x !== leaver) });
        const after = store.session.value!.rounds;

        for (let i = 4; i < 6; i++) {
          const sub = onCourt(after[i]!).find((x) => !onCourt(before[i]!).includes(x));
          if (sub === undefined) continue;
          swaps += 1;
          const mate = mateOf(after[i]!, sub)!;
          // 前のラウンドは変更後、後のラウンドは選ぶ時点で組んであった形と比べる
          const others = [...after.slice(0, i), ...before.slice(i + 1)].flatMap(pairsOf);
          if (!others.includes(pairOf(sub, mate))) continue;
          const plays = playsBefore(after, i, sub);
          const better = restersOf(before[i]!).filter((x) =>
            x !== leaver && x !== sub &&
            playsBefore(after, i, x) === plays && !others.includes(pairOf(x, mate)));
          if (better.length > 0) avoidable.push(`12/${day} ${leaver}が離脱 R${i + 1}: ${sub}・${mate}（${better.join(",")}なら避けられた）`);
        }
      }
    }
    expect(swaps).toBeGreaterThan(100); // 何も確かめずに通っていないこと
    expect(avoidable).toEqual([]);
  });

  it("今のラウンドの代役: 一番手の候補は避けられる重複を作らない", async () => {
    const avoidable: string[] = [];
    for (let day = 1; day <= 30; day++) {
      const store = await thirteenAtR4On(day);
      const rounds = store.session.value!.rounds;
      const others = rounds.filter((_, i) => i !== 3).flatMap(pairsOf);
      for (const leaver of onCourt(rounds[3]!)) {
        const mate = mateOf(rounds[3]!, leaver)!;
        const ranked = store.suggestSubstitutes(leaver, ids13.filter((x) => x !== leaver))
          .map((r) => (r as Ref).memberId);
        const first = ranked[0]!;
        if (!others.includes(pairOf(first, mate))) continue;
        const better = ranked.filter((x) =>
          playsBefore(rounds, 3, x) === playsBefore(rounds, 3, first) && !others.includes(pairOf(x, mate)));
        if (better.length > 0) avoidable.push(`12/${day} ${leaver}の代役 ${first}・${mate}（${better.join(",")}なら避けられた）`);
      }
    }
    expect(avoidable).toEqual([]);
  });

  it("一緒に帰る人との先のペア・対戦は数えない（その組み合わせはもう無くなる）", async () => {
    for (let day = 1; day <= 30; day++) {
      const store = await thirteenAtR4On(day);
      const rounds = store.session.value!.rounds;
      for (const leaver of onCourt(rounds[3]!)) {
        const mate = mateOf(rounds[3]!, leaver)!;
        const staying = ids13.filter((x) => x !== leaver && x !== mate);
        // 先のラウンドから2人を先に消しておいても、候補の順は同じはず
        const without = structuredClone(rounds);
        for (const c of without.slice(4).flatMap((r) => r.courts)) {
          c.teamA = c.teamA.filter((r) => staying.includes((r as Ref).memberId));
          c.teamB = c.teamB.filter((r) => staying.includes((r as Ref).memberId));
        }
        const other = createSessionStore(makeDeps());
        other.session.value = { ...store.session.value!, rounds: without };
        expect(store.suggestSubstitutes(leaver, staying)).toEqual(other.suggestSubstitutes(leaver, staying));
      }
    }
  });

  it("同時に人が増えるときは先のラウンドを組み直すので、先のペアは数えない", async () => {
    for (let day = 1; day <= 30; day++) {
      const store = await thirteenAtR4On(day);
      const rounds = store.session.value!.rounds;
      for (const leaver of onCourt(rounds[3]!)) {
        const staying = [...ids13.filter((x) => x !== leaver), 14];
        const alone = createSessionStore(makeDeps());
        alone.session.value = { ...store.session.value!, rounds: rounds.slice(0, 4) };
        expect(store.suggestSubstitutes(leaver, staying)).toEqual(alone.suggestSubstitutes(leaver, staying));
      }
    }
  });
});

describe("2人が同時に帰っても、避けられるペア重複を作らない", () => {
  const twoOf = (ids: number[]) => ids.flatMap((a, i) => ids.slice(i + 1).map((b) => [a, b] as [number, number]));
  /** ラウンドの leavers を inc に替えたときの、others と重なるペアの数。 */
  const repeats = (round: AnyRound, leavers: number[], inc: number[], others: string[]) => {
    const to = (id: number) => (leavers.includes(id) ? inc[leavers.indexOf(id)]! : id);
    return pairsOf(round)
      .map((p) => { const [a, b] = p.split(":").map(Number); return pairOf(to(a!), to(b!)); })
      .filter((p) => others.includes(p)).length;
  };
  /** 同じ公平さ（出場数の合計が最小）で入れ替えられる組のうち、重複が一番少ない数。 */
  const fewest = (round: AnyRound, leavers: number[], pool: number[], others: string[], plays: (id: number) => number) => {
    const options = leavers.length === 1
      ? pool.map((x) => [x])
      : pool.flatMap((x) => pool.filter((y) => y !== x).map((y) => [x, y]));
    const sum = (o: number[]) => o.reduce((n, x) => n + plays(x), 0);
    const min = Math.min(...options.map(sum));
    return Math.min(...options.filter((o) => sum(o) === min).map((o) => repeats(round, leavers, o, others)));
  };
  async function atR4(ids: number[], day: number) {
    const store = createSessionStore(makeDeps());
    await store.startNewSession({
      ...baseInput, memberIds: ids, date: new Date(Date.UTC(2026, 11, day)), shuffleConfig: DEFAULT_SHUFFLE_CONFIG,
    });
    await store.generateRounds(6);
    for (let i = 0; i < 3; i++) await store.nextRound();
    return store;
  }

  it.each([11, 12, 13])("%i人: 今のラウンドの既定の代役", async (n) => {
    const ids = ids13.slice(0, n);
    const bad: string[] = [];
    let checked = 0;
    for (let day = 1; day <= 10; day++) {
      const store = await atR4(ids, day);
      const rounds = store.session.value!.rounds;
      for (const pair of twoOf(onCourt(rounds[3]!))) {
        const staying = ids.filter((x) => !pair.includes(x));
        const subs = store.suggestSubstituteSet(pair, staying);
        const inc = pair.map((x) => subs.get(x)!);
        expect(new Set(inc).size).toBe(2);
        // 帰る人が絡む先のペアは無くなるので数えない
        const others = [
          ...rounds.slice(0, 3).flatMap(pairsOf),
          ...rounds.slice(4).flatMap(pairsOf).filter((p) => !p.split(":").some((x) => pair.includes(Number(x)))),
        ];
        const best = fewest(rounds[3]!, pair, restersOf(rounds[3]!), others, (x) => playsBefore(rounds, 3, x));
        checked += 1;
        if (repeats(rounds[3]!, pair, inc, others) > best) bad.push(`12/${day} ${pair.join("・")}`);
      }
    }
    expect(checked).toBe(280);
    expect(bad).toEqual([]);
  });

  it.each([11, 12, 13])("%i人: 先のラウンドの差し替え", async (n) => {
    const ids = ids13.slice(0, n);
    const bad: string[] = [];
    let checked = 0;
    for (let day = 1; day <= 10; day++) {
      for (const pair of twoOf(ids)) {
        const store = await atR4(ids, day);
        const before = store.session.value!.rounds.map((r) => structuredClone(r));
        const res = await store.changeAttendees({ memberIds: ids.filter((x) => !pair.includes(x)) });
        if (res.futureMode !== "patched") continue;
        const after = store.session.value!.rounds;
        for (let i = 4; i < 6; i++) {
          const gone = pair.filter((x) => onCourt(before[i]!).includes(x));
          if (gone.length === 0) continue;
          const others = [
            ...after.slice(0, i).flatMap(pairsOf),
            ...before.slice(i + 1).flatMap(pairsOf).filter((p) => !p.split(":").some((x) => pair.includes(Number(x)))),
          ];
          const pool = restersOf(before[i]!).filter((x) => !pair.includes(x));
          const best = fewest(before[i]!, gone, pool, others, (x) => playsBefore(after, i, x));
          checked += 1;
          if (pairsOf(after[i]!).filter((p) => others.includes(p)).length > best) {
            bad.push(`12/${day} ${pair.join("・")} R${i + 1}`);
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(300);
    expect(bad).toEqual([]);
  });

  it("手で選んだ代役は変えず、残りの人をそれに合わせて決める", async () => {
    for (let day = 1; day <= 10; day++) {
      const store = await atR4(ids13, day);
      const rounds = store.session.value!.rounds;
      for (const [a, b] of twoOf(onCourt(rounds[3]!))) {
        const staying = ids13.filter((x) => x !== a && x !== b);
        const pick = restersOf(rounds[3]!)[1]!;
        const subs = store.suggestSubstituteSet([a, b], staying, new Map([[a, pick]]));
        expect([...subs.keys()]).toEqual([b]); // 決めるのは残りの人だけ
        const inc = subs.get(b)!;
        expect(inc).not.toBe(pick);
        const others = [
          ...rounds.slice(0, 3).flatMap(pairsOf),
          ...rounds.slice(4).flatMap(pairsOf).filter((p) => !p.split(":").some((x) => [a, b].includes(Number(x)))),
        ];
        const plays = (x: number) => playsBefore(rounds, 3, x);
        const rest = restersOf(rounds[3]!).filter((x) => x !== pick);
        const min = Math.min(...rest.map(plays));
        const best = Math.min(...rest.filter((x) => plays(x) === min)
          .map((x) => repeats(rounds[3]!, [a, b], [pick, x], others)));
        expect(repeats(rounds[3]!, [a, b], [pick, inc], others)).toBe(best);
      }
    }
  });

  it("1人だけなら、候補の一番手と同じ人になる", async () => {
    for (let day = 1; day <= 10; day++) {
      const store = await atR4(ids13, day);
      for (const id of onCourt(store.session.value!.rounds[3]!)) {
        const staying = ids13.filter((x) => x !== id);
        const first = store.suggestSubstitutes(id, staying)[0] as Ref;
        expect(store.suggestSubstituteSet([id], staying)).toEqual(new Map([[id, first.memberId]]));
      }
    }
  });
});

describe("休憩の人が帰る人より少ないとき、どの枠を埋めるかも比べる", () => {
  const refs = (ids: number[]) => ids.map((memberId) => ({ kind: "member" as const, memberId }));
  const round = (index: number, a: number[], b: number[], rest: number[]) => ({
    index,
    courts: [{ number: 1, type: "doubles" as const, teamA: refs(a), teamB: refs(b), winner: "none" as const }],
    resters: refs(rest),
  });
  /** 1コートの夜を、決まった組み合わせで作る。最後のラウンドを表示中にする。 */
  async function nightOf(ids: number[], rounds: ReturnType<typeof round>[], females: number[] | null = null) {
    const store = createSessionStore(makeDeps());
    await store.startNewSession({
      ...baseInput,
      courtCount: 1,
      memberIds: ids,
      memberGenders: new Map(ids.map((id) => [id, females?.includes(id) ? "female" : "male"])),
      shuffleConfig: { ...DEFAULT_SHUFFLE_CONFIG, genderBalance: females !== null },
    });
    store.session.value = { ...store.session.value!, rounds, currentRoundIndex: rounds.length - 1 };
    return store;
  }

  it("先に並ぶ人の枠だとペアが重なるなら、別の人の枠に入れる", async () => {
    const store = await nightOf([1, 2, 3, 4, 5], [
      round(0, [2, 5], [3, 4], [1]),
      round(1, [1, 2], [3, 4], [5]),
    ]);
    expect(store.suggestSubstituteSet([1, 3], [2, 4, 5])).toEqual(new Map([[3, 5]]));
  });

  it("入れ替えずに残るペアが前にもあったことは、枠選びに影響しない", async () => {
    // 1+2 は R1 でも組んだ。1の枠に5を入れれば 1+2 は消えるが、2+5 が新しく重なる。
    const store = await nightOf([1, 2, 3, 4, 5], [
      round(0, [1, 2], [3, 5], [4]),
      round(1, [2, 5], [1, 3], [4]),
      round(2, [1, 2], [3, 4], [5]),
    ]);
    expect(store.suggestSubstituteSet([1, 3], [2, 4, 5])).toEqual(new Map([[3, 5]]));
  });

  it("男女バランスがONなら、ペアの重複より先に、同じ性別の人の枠を選ぶ", async () => {
    const rounds = [round(0, [4, 5], [2, 3], [1]), round(1, [1, 2], [3, 4], [5])];
    const on = await nightOf([1, 2, 3, 4, 5], rounds, [3, 5]);
    expect(on.suggestSubstituteSet([1, 3], [2, 4, 5])).toEqual(new Map([[3, 5]]));
    const off = await nightOf([1, 2, 3, 4, 5], rounds);
    expect(off.suggestSubstituteSet([1, 3], [2, 4, 5])).toEqual(new Map([[1, 5]]));
  });

  it("手で選んだ代役が、代わりなしで残る人と重なるなら、その人の枠を埋める", async () => {
    // 1の代役に6を選んだ。2+6 は前に組んだので、残る5は2の枠に入れれば重ならない。
    const store = await nightOf([1, 2, 3, 4, 5, 6], [
      round(0, [2, 6], [3, 4], [1, 5]),
      round(1, [1, 2], [3, 4], [5, 6]),
    ]);
    expect(store.suggestSubstituteSet([1, 3, 2], [4, 5, 6], new Map([[1, 6]]))).toEqual(new Map([[2, 5]]));
  });

  it("差が無ければ、先に並ぶ人の枠から埋める", async () => {
    const store = await nightOf([1, 2, 3, 4, 5], [round(0, [1, 2], [3, 4], [5])]);
    expect(store.suggestSubstituteSet([1, 3], [2, 4, 5])).toEqual(new Map([[1, 5]]));
  });

  it("候補がいなければ誰も入れない", async () => {
    const store = await nightOf([1, 2, 3, 4], [round(0, [1, 2], [3, 4], [])]);
    expect(store.suggestSubstituteSet([1, 3], [2, 4])).toEqual(new Map());
  });

  it("総当たり: 新しくできるペアの重複が、どの枠の選び方より少ない（10人・3人が離脱）", async () => {
    const ids = ids13.slice(0, 10);
    const bad: string[] = [];
    let checked = 0;
    for (let day = 1; day <= 10; day++) {
      const store = createSessionStore(makeDeps());
      await store.startNewSession({
        ...baseInput, memberIds: ids, date: new Date(Date.UTC(2026, 11, day)), shuffleConfig: DEFAULT_SHUFFLE_CONFIG,
      });
      await store.generateRounds(6);
      for (let i = 0; i < 3; i++) await store.nextRound();
      const rounds = store.session.value!.rounds;
      const now = rounds[3]!;
      const pool = restersOf(now);
      expect(pool).toHaveLength(2);
      const court = onCourt(now);
      const threes = court.flatMap((a, i) => court.slice(i + 1).flatMap((b, j) =>
        court.slice(i + j + 2).map((c) => [a, b, c])));
      for (const outs of threes) {
        const others = [
          ...rounds.slice(0, 3).flatMap(pairsOf),
          ...rounds.slice(4).flatMap(pairsOf).filter((p) => !p.split(":").some((x) => outs.includes(Number(x)))),
        ];
        const fresh = (subs: Map<number, number>) =>
          pairsOf(now)
            .map((p) => p.split(":").map((x) => subs.get(Number(x)) ?? Number(x)))
            .filter((p) => p.some((x) => pool.includes(x)))
            .filter(([x, y]) => others.includes(pairOf(x!, y!))).length;
        const subs = store.suggestSubstituteSet(outs, ids.filter((x) => !outs.includes(x)));
        expect(subs.size).toBe(2);
        expect(new Set(subs.values()).size).toBe(2);
        const best = Math.min(...outs.flatMap((x) => outs.filter((y) => y !== x)
          .map((y) => fresh(new Map([[x, pool[0]!], [y, pool[1]!]])))));
        checked += 1;
        if (fresh(subs) > best) bad.push(`12/${day} ${outs.join("・")}`);
      }
    }
    expect(checked).toBe(560);
    expect(bad).toEqual([]);
  });
});

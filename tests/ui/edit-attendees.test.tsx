import { describe, expect, it, vi, beforeEach } from "vitest";
import { DEFAULT_SHUFFLE_CONFIG } from "@/engine/shuffle-config";
import type { Member, Round } from "@/engine/models";

vi.mock("@/ui/stores", async () => {
  const { signal, computed } = await import("@preact/signals");

  const members: Member[] = [
    { id: 1, name: "佐藤", status: "active", gender: "male", createdAt: new Date() },
    { id: 2, name: "山本", status: "active", gender: "female", createdAt: new Date() },
    { id: 3, name: "田中", status: "active", gender: "male", createdAt: new Date() },
    { id: 4, name: "鈴木", status: "active", gender: "female", createdAt: new Date() },
    { id: 5, name: "遅刻太郎", status: "active", gender: "male", createdAt: new Date() },
  ];

  const allSignal = signal(members);
  const activeSignal = computed(() => allSignal.value.filter((m) => m.status === "active"));

  return {
    rosterStore: {
      all: allSignal,
      active: activeSignal,
      archived: signal([] as Member[]),
      load: vi.fn().mockResolvedValue(undefined),
    },
    sessionStore: {
      session: signal(null),
      generating: signal(false),
      changeAttendees: vi.fn().mockResolvedValue({
        added: 1, left: 0, substituted: 0, regeneratedFrom: 2, futureMode: "regenerated", totalRounds: 6,
      }),
      resume: vi.fn().mockResolvedValue(undefined),
      suggestSubstitutes: vi.fn().mockReturnValue([]),
      suggestSubstituteSet: vi.fn().mockReturnValue(new Map()),
    },
  };
});

vi.mock("@/ui/line-notify", () => ({
  offerRemainingRoundsNotify: vi.fn().mockResolvedValue(undefined),
}));

import { render, fireEvent, waitFor, screen } from "@testing-library/preact";
import { EditAttendeesPage, resetEditAttendeesState } from "@/ui/pages/edit-attendees";
import { sessionStore, rosterStore } from "@/ui/stores";
import { offerRemainingRoundsNotify } from "@/ui/line-notify";
import { appDialog } from "@/ui/components/app-dialog";
import { currentPath } from "@/ui/router";

function makeRound(index: number): Round {
  return {
    index,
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
  };
}

/** 6ラウンド先出し済みで R2 を表示中（index 1）。参加は 1-4 番。 */
function makeSession(roundCount = 6, currentRoundIndex = 1) {
  return {
    id: "s1",
    status: "ongoing" as const,
    plannedSessionId: null,
    date: new Date(),
    location: "X",
    courtCount: 1,
    allowSingles: true,
    attendees: [1, 2, 3, 4].map((memberId, i) => ({
      ref: { kind: "member" as const, memberId },
      todayNumber: i + 1,
      isGuest: false,
    })),
    rounds: Array.from({ length: roundCount }, (_, i) => makeRound(i)),
    currentRoundIndex,
    todayStats: new Map(),
    prevResters: [],
    prevSingles: [],
    rngSeed: 1,
    hostToken: null,
    hostLabel: null,
    createdAt: "2026-05-31T08:00:00.000Z",
    shuffleConfig: DEFAULT_SHUFFLE_CONFIG,
  };
}

beforeEach(() => {
  resetEditAttendeesState();
  vi.mocked(sessionStore.changeAttendees).mockClear();
  vi.mocked(sessionStore.suggestSubstitutes).mockReset().mockReturnValue([]);
  // 組み合わせの良し悪しは session-store のテストで見る。ここは「空いている候補を順に当てる」だけ。
  vi.mocked(sessionStore.suggestSubstituteSet).mockReset().mockImplementation((outs, staying, fixed = new Map()) => {
    const used = new Set(fixed.values());
    const result = new Map<number, number>();
    for (const out of outs) {
      const ids = sessionStore.suggestSubstitutes(out, staying).map((r) => (r as { memberId: number }).memberId);
      const id = ids.find((x) => !used.has(x));
      if (id !== undefined) { used.add(id); result.set(out, id); }
    }
    return result;
  });
  vi.mocked(offerRemainingRoundsNotify).mockClear();
  vi.mocked(rosterStore.load).mockClear();
  sessionStore.session.value = makeSession();
  currentPath.value = "/session/attendees";
});

describe("EditAttendeesPage", () => {
  it("今の参加者だけが選択済みで、名簿の全員が並ぶ", async () => {
    render(<EditAttendeesPage />);
    await waitFor(() => expect(screen.getByTestId("edit-member-5")).toBeTruthy());

    // 5人ぶんのボタン、選択済みは 1-4（背景が --ink）
    for (const id of [1, 2, 3, 4]) {
      expect(screen.getByTestId(`edit-member-${id}`).style.background).toContain("--ink");
    }
    expect(screen.getByTestId("edit-member-5").style.background).toContain("--card");
  });

  it("組み直す先があるとき、どのラウンドから組み直すか出す", async () => {
    render(<EditAttendeesPage />);
    await waitFor(() => expect(screen.getByTestId("edit-attendees-hint")).toBeTruthy());
    // R2 表示中 → R2 まで維持、R3 以降を組み直し
    expect(screen.getByTestId("edit-attendees-hint").textContent).toContain("R2");
    expect(screen.getByTestId("edit-attendees-hint").textContent).toContain("R3");
  });

  it("「前」で戻って見ていても、勝敗を付けた最後のラウンドの次から組み直すと出す", async () => {
    const sess = makeSession(6, 1); // R2 を表示中
    sess.rounds[3]!.courts[0]!.winner = "A"; // R4 まで勝敗あり
    sessionStore.session.value = sess;
    render(<EditAttendeesPage />);
    await waitFor(() => expect(screen.getByTestId("edit-attendees-hint")).toBeTruthy());
    const hint = screen.getByTestId("edit-attendees-hint").textContent ?? "";
    expect(hint).toContain("R4");
    expect(hint).toContain("R5");
    expect(hint).not.toContain("R3");
  });

  it("最終ラウンドを表示中なら「次のラウンドから」と出す", async () => {
    sessionStore.session.value = makeSession(2, 1);
    render(<EditAttendeesPage />);
    await waitFor(() => expect(screen.getByTestId("edit-attendees-hint")).toBeTruthy());
    expect(screen.getByTestId("edit-attendees-hint").textContent).toContain("次のラウンド");
  });

  it("変更がなければ反映ボタンは押せない", async () => {
    render(<EditAttendeesPage />);
    await waitFor(() => expect(screen.getByTestId("edit-member-5")).toBeTruthy());
    expect((screen.getByTestId("apply-attendees-btn") as HTMLButtonElement).disabled).toBe(true);
  });

  it("途中から来た人を足して反映すると、追加後の全員で changeAttendees を呼ぶ", async () => {
    const confirmSpy = vi.spyOn(appDialog, "confirm").mockResolvedValue(true);
    render(<EditAttendeesPage />);
    await waitFor(() => expect(screen.getByTestId("edit-member-5")).toBeTruthy());

    fireEvent.click(screen.getByTestId("edit-member-5"));
    fireEvent.click(screen.getByTestId("apply-attendees-btn"));

    await waitFor(() => expect(sessionStore.changeAttendees).toHaveBeenCalled());
    const arg = vi.mocked(sessionStore.changeAttendees).mock.calls[0]![0];
    expect([...arg.memberIds].sort()).toEqual([1, 2, 3, 4, 5]);
    confirmSpy.mockRestore();
  });

  it("途中で帰る人を外して反映すると、その人を除いた全員で呼ぶ", async () => {
    const confirmSpy = vi.spyOn(appDialog, "confirm").mockResolvedValue(true);
    render(<EditAttendeesPage />);
    await waitFor(() => expect(screen.getByTestId("edit-member-4")).toBeTruthy());

    fireEvent.click(screen.getByTestId("edit-member-4"));
    fireEvent.click(screen.getByTestId("apply-attendees-btn"));

    await waitFor(() => expect(sessionStore.changeAttendees).toHaveBeenCalled());
    const arg = vi.mocked(sessionStore.changeAttendees).mock.calls[0]![0];
    expect([...arg.memberIds].sort()).toEqual([1, 2, 3]);
    confirmSpy.mockRestore();
  });

  it("キャンセルしたら何も変えない", async () => {
    const confirmSpy = vi.spyOn(appDialog, "confirm").mockResolvedValue(false);
    render(<EditAttendeesPage />);
    await waitFor(() => expect(screen.getByTestId("edit-member-5")).toBeTruthy());

    fireEvent.click(screen.getByTestId("edit-member-5"));
    fireEvent.click(screen.getByTestId("apply-attendees-btn"));

    await waitFor(() => expect(confirmSpy).toHaveBeenCalled());
    expect(sessionStore.changeAttendees).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });

  it("組み直したら LINE 再送を提案し、ラウンド画面に戻る", async () => {
    const confirmSpy = vi.spyOn(appDialog, "confirm").mockResolvedValue(true);
    render(<EditAttendeesPage />);
    await waitFor(() => expect(screen.getByTestId("edit-member-5")).toBeTruthy());

    fireEvent.click(screen.getByTestId("edit-member-5"));
    fireEvent.click(screen.getByTestId("apply-attendees-btn"));

    await waitFor(() => expect(offerRemainingRoundsNotify).toHaveBeenCalledWith(2));
    await waitFor(() => expect(currentPath.value).toBe("/session/round"));
    confirmSpy.mockRestore();
  });

  it("組み直しがなければ LINE 再送は聞かない", async () => {
    vi.mocked(sessionStore.changeAttendees).mockResolvedValueOnce({
      added: 1, left: 0, substituted: 0, regeneratedFrom: null, futureMode: null, totalRounds: 2,
    });
    const confirmSpy = vi.spyOn(appDialog, "confirm").mockResolvedValue(true);
    render(<EditAttendeesPage />);
    await waitFor(() => expect(screen.getByTestId("edit-member-5")).toBeTruthy());

    fireEvent.click(screen.getByTestId("edit-member-5"));
    fireEvent.click(screen.getByTestId("apply-attendees-btn"));

    await waitFor(() => expect(currentPath.value).toBe("/session/round"));
    expect(offerRemainingRoundsNotify).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });

  it("2人未満になる選択では反映できない", async () => {
    render(<EditAttendeesPage />);
    await waitFor(() => expect(screen.getByTestId("edit-member-4")).toBeTruthy());

    for (const id of [2, 3, 4]) fireEvent.click(screen.getByTestId(`edit-member-${id}`));

    expect((screen.getByTestId("apply-attendees-btn") as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("EditAttendeesPage — ラウンドの途中で帰る人の代役", () => {
  /** 1-5番が参加、R2 表示中で 5番が休憩。 */
  function sessionWithRester() {
    const base = makeSession();
    return {
      ...base,
      attendees: [1, 2, 3, 4, 5].map((memberId, i) => ({
        ref: { kind: "member" as const, memberId },
        todayNumber: i + 1,
        isGuest: false,
      })),
      rounds: base.rounds.map((r) => ({ ...r, resters: [{ kind: "member" as const, memberId: 5 }] })),
    };
  }

  it("コートにいる人を外すと代役を選ぶ欄が出て、一番手の候補が既定で入る", async () => {
    sessionStore.session.value = sessionWithRester();
    vi.mocked(sessionStore.suggestSubstitutes).mockReturnValue([{ kind: "member", memberId: 5 }]);
    const confirmSpy = vi.spyOn(appDialog, "confirm").mockResolvedValue(true);
    render(<EditAttendeesPage />);
    await waitFor(() => expect(screen.getByTestId("edit-member-4")).toBeTruthy());

    fireEvent.click(screen.getByTestId("edit-member-4"));
    await waitFor(() => expect(screen.getByTestId("subs-card")).toBeTruthy());
    expect((screen.getByTestId("sub-select-4") as HTMLSelectElement).value).toBe("5");

    fireEvent.click(screen.getByTestId("apply-attendees-btn"));
    await waitFor(() => expect(sessionStore.changeAttendees).toHaveBeenCalled());
    const arg = vi.mocked(sessionStore.changeAttendees).mock.calls[0]![0];
    expect([...(arg.currentSubstitutes ?? new Map())]).toEqual([[4, 5]]);
    confirmSpy.mockRestore();
  });

  it("「代わりなし」を選べば今のラウンドは変えない", async () => {
    sessionStore.session.value = sessionWithRester();
    vi.mocked(sessionStore.suggestSubstitutes).mockReturnValue([{ kind: "member", memberId: 5 }]);
    const confirmSpy = vi.spyOn(appDialog, "confirm").mockResolvedValue(true);
    render(<EditAttendeesPage />);
    await waitFor(() => expect(screen.getByTestId("edit-member-4")).toBeTruthy());

    fireEvent.click(screen.getByTestId("edit-member-4"));
    await waitFor(() => expect(screen.getByTestId("sub-select-4")).toBeTruthy());
    fireEvent.change(screen.getByTestId("sub-select-4"), { target: { value: "" } });

    fireEvent.click(screen.getByTestId("apply-attendees-btn"));
    await waitFor(() => expect(sessionStore.changeAttendees).toHaveBeenCalled());
    const arg = vi.mocked(sessionStore.changeAttendees).mock.calls[0]![0];
    expect(arg.currentSubstitutes?.size ?? 0).toBe(0);
    confirmSpy.mockRestore();
  });

  it("休憩していた人を外しても代役の欄は出ない", async () => {
    sessionStore.session.value = sessionWithRester();
    render(<EditAttendeesPage />);
    await waitFor(() => expect(screen.getByTestId("edit-member-5")).toBeTruthy());

    fireEvent.click(screen.getByTestId("edit-member-5"));
    expect(screen.queryByTestId("subs-card")).toBeNull();
  });
});

describe("EditAttendeesPage — 代役が2人いるとき", () => {
  it("手で選んだ代役は、別の人の既定値より優先される", async () => {
    // 1-6番参加。コート: 1,2 vs 3,4。休憩: 5,6。1と2が帰る。
    const base = makeSession();
    sessionStore.session.value = {
      ...base,
      attendees: [1, 2, 3, 4, 5, 6].map((memberId, i) => ({
        ref: { kind: "member" as const, memberId }, todayNumber: i + 1, isGuest: false,
      })),
      rounds: base.rounds.map((r) => ({
        ...r,
        resters: [{ kind: "member" as const, memberId: 5 }, { kind: "member" as const, memberId: 6 }],
      })),
    };
    vi.mocked(sessionStore.suggestSubstitutes).mockReturnValue([
      { kind: "member", memberId: 5 }, { kind: "member", memberId: 6 },
    ]);
    const confirmSpy = vi.spyOn(appDialog, "confirm").mockResolvedValue(true);
    render(<EditAttendeesPage />);
    await waitFor(() => expect(screen.getByTestId("edit-member-1")).toBeTruthy());

    fireEvent.click(screen.getByTestId("edit-member-1"));
    fireEvent.click(screen.getByTestId("edit-member-2"));
    await waitFor(() => expect(screen.getByTestId("sub-select-2")).toBeTruthy());
    fireEvent.change(screen.getByTestId("sub-select-2"), { target: { value: "5" } });

    await waitFor(() => expect((screen.getByTestId("sub-select-1") as HTMLSelectElement).value).toBe("6"));
    fireEvent.click(screen.getByTestId("apply-attendees-btn"));
    await waitFor(() => expect(sessionStore.changeAttendees).toHaveBeenCalled());
    const arg = vi.mocked(sessionStore.changeAttendees).mock.calls[0]![0];
    expect(new Map(arg.currentSubstitutes)).toEqual(new Map([[1, 6], [2, 5]]));
    // 手で選んだ人は固定として渡り、残りの人だけを決めてもらう
    expect(vi.mocked(sessionStore.suggestSubstituteSet).mock.lastCall).toEqual([[1], [3, 4, 5, 6], new Map([[2, 5]])]);
    confirmSpy.mockRestore();
  });
});

describe("EditAttendeesPage — 代役を選んだあとで参加者を変えたとき", () => {
  const ref = (memberId: number) => ({ kind: "member" as const, memberId });
  /** 7人1コート。コート: 2+3 vs 4+5。休憩: 1,6,7。 */
  async function open(winner: "none" | "A" = "none") {
    const extra = [6, 7].map((id): Member => ({ id, name: `選手${id}`, status: "active", gender: "male", createdAt: new Date() }));
    rosterStore.all.value = [...rosterStore.all.value.filter((m) => m.id <= 5), ...extra];
    const base = makeSession();
    sessionStore.session.value = {
      ...base,
      attendees: [1, 2, 3, 4, 5, 6, 7].map((id, i) => ({ ref: ref(id), todayNumber: i + 1, isGuest: false })),
      rounds: base.rounds.map((r) => ({
        ...r,
        courts: [{ ...r.courts[0]!, teamA: [ref(2), ref(3)], teamB: [ref(4), ref(5)], winner }],
        resters: [ref(1), ref(6), ref(7)],
      })),
    };
    vi.mocked(sessionStore.suggestSubstitutes).mockImplementation((_out, staying) =>
      [1, 6, 7].filter((id) => staying.includes(id)).map(ref));
    render(<EditAttendeesPage />);
    await waitFor(() => expect(screen.getByTestId("edit-member-7").style.background).toContain("--ink"));
  }
  const toggle = (id: number) => fireEvent.click(screen.getByTestId(`edit-member-${id}`));
  const pick = (out: number, sub: number | "") =>
    fireEvent.change(screen.getByTestId(`sub-select-${out}`), { target: { value: String(sub) } });
  const shown = (out: number) => (screen.getByTestId(`sub-select-${out}`) as HTMLSelectElement).value;
  /** 反映して、送った代役が画面の表示と同じことを確かめる。 */
  async function sentSubs(): Promise<Record<string, number>> {
    const onScreen = Object.fromEntries(
      [...document.querySelectorAll<HTMLSelectElement>('[data-testid^="sub-select-"]')].flatMap((el) => {
        expect(el.selectedIndex).toBeGreaterThanOrEqual(0); // 空白の欄を残さない
        return el.value === "" ? [] : [[el.dataset.testid!.replace("sub-select-", ""), Number(el.value)]];
      }),
    );
    const confirmSpy = vi.spyOn(appDialog, "confirm").mockResolvedValue(true);
    fireEvent.click(screen.getByTestId("apply-attendees-btn"));
    await waitFor(() => expect(sessionStore.changeAttendees).toHaveBeenCalled());
    confirmSpy.mockRestore();
    const arg = vi.mocked(sessionStore.changeAttendees).mock.calls[0]![0];
    const sent = Object.fromEntries(arg.currentSubstitutes ?? new Map<number, number>());
    expect(sent).toEqual(onScreen);
    return sent;
  }

  it("2人の手動選択が同じ人に重なったら、後から選んだ方を残し、もう一方は既定に戻す", async () => {
    await open();
    toggle(2);
    pick(2, 1);
    toggle(2); // 2番を戻す
    toggle(3);
    pick(3, 1);
    toggle(2); // もう一度外す
    expect(shown(3)).toBe("1");
    expect(shown(2)).toBe("6");
    expect(await sentSubs()).toEqual({ 2: 6, 3: 1 });
  });

  it("手で選んだ代役も帰ることになったら、既定の代役を当て直す", async () => {
    await open();
    toggle(2);
    pick(2, 7);
    toggle(7);
    expect(shown(2)).toBe("1");
    expect(await sentSubs()).toEqual({ 2: 1 });
  });

  it("外した代役を戻したら、手で選んだとおりに戻る", async () => {
    await open();
    toggle(2);
    pick(2, 7);
    toggle(7);
    toggle(7);
    expect(shown(2)).toBe("7");
    expect(await sentSubs()).toEqual({ 2: 7 });
  });

  it("本人が選んだ「代わりなし」は、休憩の人を外しても、別の人の代役を選んでもそのまま", async () => {
    await open();
    toggle(2);
    pick(2, "");
    toggle(3);
    pick(3, 6);
    toggle(1);
    expect(shown(2)).toBe("");
    expect(shown(3)).toBe("6");
    expect(await sentSubs()).toEqual({ 3: 6 });
  });

  it("勝敗を付けたコートの既定は「代わりなし」なので、選んだ人がいなくなったらそれに戻る", async () => {
    await open("A");
    toggle(2);
    pick(2, 7);
    toggle(7);
    expect(shown(2)).toBe("");
    expect(await sentSubs()).toEqual({});
  });
});

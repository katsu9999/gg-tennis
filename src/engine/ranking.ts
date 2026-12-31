import type { MatchResult, MemberId } from "./models";
import { pairKey } from "./models";

export const ELO_INITIAL = 1500;
export const ELO_K = 24;
export const ELO_K_PROVISIONAL = 40;
export const PROVISIONAL_MATCHES = 10;
export const PAIR_MIN_MATCHES = 3;
/** 個人の規定試合数 = そのシーズンで最も多く試合した人の 1/4（切り上げ）。 */
export const QUALIFY_FRACTION = 1 / 4;
export const QUALIFY_FLOOR = 3;
/** ペアの評価では、どのペアにも 3勝3敗 を足して計算する。 */
export const PAIR_PRIOR_WINS = 3;
export const PAIR_PRIOR_LOSSES = 3;

export interface SeasonWindow {
  from: Date;
  to: Date;
}

export interface SessionAttendance {
  sessionId: string;
  date: Date;
  attendeeMemberIds: MemberId[];
}

export interface PairWinRate {
  win: number;
  loss: number;
}

export interface RankingStats {
  elo: Map<MemberId, number>;
  record: Map<MemberId, { win: number; loss: number }>;
  pair: Map<string, PairWinRate>; // canonical pairKey
  attendance: Map<MemberId, number>;
}

export function computeRankings(
  matches: readonly MatchResult[],
  attendance: readonly SessionAttendance[],
  window: SeasonWindow,
): RankingStats {
  const inWindow = matches
    .filter(m => m.at >= window.from && m.at < window.to && m.teamA.length > 0 && m.teamB.length > 0)
    .sort((a, b) => a.at.getTime() - b.at.getTime());

  const elo = new Map<MemberId, number>();
  const record = new Map<MemberId, { win: number; loss: number }>();
  const pair = new Map<string, PairWinRate>();
  const matchesPlayed = new Map<MemberId, number>();

  const get = (id: MemberId) => elo.get(id) ?? ELO_INITIAL;
  const ensureRec = (id: MemberId) => {
    let r = record.get(id);
    if (!r) {
      r = { win: 0, loss: 0 };
      record.set(id, r);
    }
    return r;
  };

  for (const match of inWindow) {
    const A = match.teamA;
    const B = match.teamB;
    const Ra = A.reduce((s, id) => s + get(id), 0) / A.length;
    const Rb = B.reduce((s, id) => s + get(id), 0) / B.length;
    const Ea = 1 / (1 + 10 ** ((Rb - Ra) / 400));
    const Sa = match.winner === "A" ? 1 : 0;

    for (const id of A) {
      const k = (matchesPlayed.get(id) ?? 0) < PROVISIONAL_MATCHES ? ELO_K_PROVISIONAL : ELO_K;
      elo.set(id, get(id) + k * (Sa - Ea));
      matchesPlayed.set(id, (matchesPlayed.get(id) ?? 0) + 1);
      const r = ensureRec(id);
      if (Sa === 1) r.win++;
      else r.loss++;
    }
    for (const id of B) {
      const k = (matchesPlayed.get(id) ?? 0) < PROVISIONAL_MATCHES ? ELO_K_PROVISIONAL : ELO_K;
      elo.set(id, get(id) + k * ((1 - Sa) - (1 - Ea)));
      matchesPlayed.set(id, (matchesPlayed.get(id) ?? 0) + 1);
      const r = ensureRec(id);
      if (Sa === 0) r.win++;
      else r.loss++;
    }

    // Pair winrates: only same-team pairs (doubles produce pairs; singles produce none)
    const updatePair = (team: readonly MemberId[], won: boolean) => {
      for (let i = 0; i < team.length; i++) {
        for (let j = i + 1; j < team.length; j++) {
          const k = pairKey(team[i]!, team[j]!);
          const p = pair.get(k) ?? { win: 0, loss: 0 };
          if (won) p.win++;
          else p.loss++;
          pair.set(k, p);
        }
      }
    };
    updatePair(A, Sa === 1);
    updatePair(B, Sa === 0);
  }

  // Apply minimum-matches threshold
  for (const [k, p] of pair) {
    if (p.win + p.loss < PAIR_MIN_MATCHES) pair.delete(k);
  }

  // Attendance: filter sessions to season, count per member
  const attMap = new Map<MemberId, number>();
  for (const s of attendance) {
    if (s.date < window.from || s.date >= window.to) continue;
    for (const id of s.attendeeMemberIds) attMap.set(id, (attMap.get(id) ?? 0) + 1);
  }

  return { elo, record, pair, attendance: attMap };
}

export interface IndividualStanding {
  id: MemberId;
  elo: number;
  win: number;
  loss: number;
  /** 規定試合数まであと何試合か（規定に届いていれば 0）。 */
  remaining: number;
}

export interface IndividualStandings {
  requiredMatches: number;
  /** 規定試合数に届いた人。Elo の高い順。 */
  ranked: IndividualStanding[];
  /** 届いていない人（順位なし）。Elo の高い順。 */
  unranked: IndividualStanding[];
}

/**
 * 少ない試合数で勝ったまま休む「勝ち逃げ」を防ぐため、規定試合数に届いた人だけに
 * 順位を付ける。規定は最多試合数に比例するので、シーズンが進むと一緒に上がる。
 */
export function individualStandings(stats: Pick<RankingStats, "elo" | "record">): IndividualStandings {
  const played = (id: MemberId) => {
    const r = stats.record.get(id);
    return r ? r.win + r.loss : 0;
  };
  const most = Math.max(0, ...[...stats.elo.keys()].map(played));
  const requiredMatches = Math.max(QUALIFY_FLOOR, Math.ceil(most * QUALIFY_FRACTION));
  const all = [...stats.elo.entries()]
    .map(([id, elo]): IndividualStanding => {
      const r = stats.record.get(id) ?? { win: 0, loss: 0 };
      return { id, elo, win: r.win, loss: r.loss, remaining: Math.max(0, requiredMatches - played(id)) };
    })
    .sort((a, b) => b.elo - a.elo);
  return {
    requiredMatches,
    ranked: all.filter((s) => s.remaining === 0),
    unranked: all.filter((s) => s.remaining > 0),
  };
}

export interface PairStanding {
  key: string; // canonical pairKey
  win: number;
  loss: number;
  /** 0〜1。試合数が少ないほど 0.5 に寄る勝率。 */
  score: number;
}

/** 補正した勝率の高い順。同点なら試合数の多いペアを上にする。 */
export function pairStandings(pair: ReadonlyMap<string, PairWinRate>): PairStanding[] {
  return [...pair.entries()]
    .map(([key, { win, loss }]): PairStanding => ({
      key,
      win,
      loss,
      score: (win + PAIR_PRIOR_WINS) / (win + loss + PAIR_PRIOR_WINS + PAIR_PRIOR_LOSSES),
    }))
    .sort((a, b) => b.score - a.score || (b.win + b.loss) - (a.win + a.loss));
}

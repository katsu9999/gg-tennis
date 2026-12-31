import { signal } from "@preact/signals";
import { useEffect } from "preact/hooks";
import { rankingStore, rosterStore } from "@/ui/stores";
import { linkTo } from "@/ui/router";
import { t } from "@/ui/i18n";
import { individualStandings, pairStandings } from "@/engine/ranking";

type Tab = "elo" | "pair" | "attendance";

const tab = signal<Tab>("elo");

export function resetRankingState(): void {
  tab.value = "elo";
}

const tabStyle = (active: boolean) => ({
  background: active ? "var(--ink)" : "transparent",
  color: active ? "#fff" : "var(--ink)",
  border: `2px solid var(--ink)`,
  borderRadius: 12,
  padding: "8px 16px",
  fontWeight: 800,
  fontSize: 14,
  cursor: "pointer" as const,
});

const yearBtnStyle = (disabled?: boolean) => ({
  background: "transparent",
  border: "1.5px solid var(--line)",
  borderRadius: 8,
  padding: "4px 12px",
  fontSize: 14,
  fontWeight: 700,
  cursor: disabled ? ("not-allowed" as const) : ("pointer" as const),
  opacity: disabled ? 0.4 : 1,
});

const rowStyle = (last: boolean) => ({
  display: "flex",
  justifyContent: "space-between",
  gap: 8,
  padding: "6px 0",
  borderBottom: last ? "none" : "1px solid var(--line)",
});

export function RankingPage() {
  useEffect(() => {
    void rosterStore.load();
    void rankingStore.load();
  }, []);

  const r = rankingStore.ranking.value;
  const year = rankingStore.year.value;
  const thisYear = new Date().getUTCFullYear();
  const byMemberId = new Map(rosterStore.all.value.map((m) => [m.id, m.name] as const));
  const nameOf = (id: number) => byMemberId.get(id) ?? `#${id}`;
  const individual = r ? individualStandings(r) : null;

  return (
    <main style={{ maxWidth: 720, margin: "0 auto", padding: 20 }}>
      <h2 style={{ marginTop: 0 }}>{t.ranking.title}</h2>

      <section style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 16 }}>
        <button
          type="button"
          data-testid="year-prev"
          onClick={() => { void rankingStore.setYear(year - 1); }}
          style={yearBtnStyle(false)}
        >
          ← {year - 1}
        </button>
        <strong style={{ fontSize: 18 }} data-testid="year-display">{t.ranking.season(year)}</strong>
        <button
          type="button"
          data-testid="year-next"
          disabled={year >= thisYear}
          onClick={() => { if (year < thisYear) void rankingStore.setYear(year + 1); }}
          style={yearBtnStyle(year >= thisYear)}
        >
          {year + 1} →
        </button>
      </section>

      <section style={{ display: "flex", gap: 8, marginBottom: 16 }}>
        {(["elo", "pair", "attendance"] as const).map((k) => (
          <button
            key={k}
            type="button"
            data-testid={`tab-${k}`}
            onClick={() => { tab.value = k; }}
            style={tabStyle(tab.value === k)}
          >
            {k === "elo" ? t.ranking.tabElo : k === "pair" ? t.ranking.tabPair : t.ranking.tabAttendance}
          </button>
        ))}
      </section>

      {rankingStore.loading.value && (
        <p class="muted" data-testid="ranking-loading">{t.ranking.loading}</p>
      )}

      {!rankingStore.loading.value && !r && (
        <p class="muted">{t.ranking.noData}</p>
      )}

      {r && individual && tab.value === "elo" && (
        <>
          {r.elo.size > 0 && (
            <p class="muted" data-testid="ranking-elo-rule" style={{ fontSize: 13, margin: "0 0 8px" }}>
              {t.ranking.eloRule(individual.requiredMatches)}
            </p>
          )}
          <ol class="card" data-testid="ranking-elo">
            {individual.ranked.map((s, i, arr) => (
              <li key={s.id} style={rowStyle(i === arr.length - 1)}>
                <span><strong>{i + 1}.</strong> {nameOf(s.id)}</span>
                <span>
                  <strong>{Math.round(s.elo)}</strong>
                  <span class="muted" style={{ marginLeft: 8, fontSize: 13 }}>({s.win}–{s.loss})</span>
                </span>
              </li>
            ))}
            {r.elo.size === 0 && <li class="muted">{t.ranking.noMatches}</li>}
            {r.elo.size > 0 && individual.ranked.length === 0 && <li class="muted">{t.ranking.noRanked}</li>}
          </ol>
          {individual.unranked.length > 0 && (
            <>
              <h3 style={{ fontSize: 15, margin: "20px 0 8px" }}>{t.ranking.unrankedTitle}</h3>
              <ul class="card" data-testid="ranking-elo-unranked">
                {individual.unranked.map((s, i, arr) => (
                  <li key={s.id} style={rowStyle(i === arr.length - 1)}>
                    <span>{nameOf(s.id)}</span>
                    <span class="muted" style={{ fontSize: 13 }}>
                      {Math.round(s.elo)} ({s.win}–{s.loss}) · {t.ranking.remaining(s.remaining)}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}

      {r && tab.value === "pair" && (
        <>
          {r.pair.size > 0 && (
            <p class="muted" data-testid="ranking-pair-rule" style={{ fontSize: 13, margin: "0 0 8px" }}>
              {t.ranking.pairRule}
            </p>
          )}
          <ol class="card" data-testid="ranking-pair">
            {pairStandings(r.pair).map((p, i, arr) => {
              const [aIdStr, bIdStr] = p.key.split(":");
              const rate = Math.round((100 * p.win) / (p.win + p.loss));
              return (
                <li key={p.key} style={rowStyle(i === arr.length - 1)}>
                  <span><strong>{i + 1}.</strong> {nameOf(parseInt(aIdStr!, 10))}{t.ranking.pairJoin}{nameOf(parseInt(bIdStr!, 10))}</span>
                  <span style={{ whiteSpace: "nowrap" }}>
                    <strong>{Math.round(100 * p.score)}</strong>
                    <span class="muted" style={{ marginLeft: 8, fontSize: 13 }}>({p.win}–{p.loss} · {rate}%)</span>
                  </span>
                </li>
              );
            })}
            {r.pair.size === 0 && <li class="muted">{t.ranking.noPairs}</li>}
          </ol>
        </>
      )}

      {r && tab.value === "attendance" && (
        <ol class="card" data-testid="ranking-attendance">
          {[...r.attendance.entries()].sort((a, b) => b[1] - a[1]).map(([id, n], i, arr) => (
            <li key={id} style={{ display: "flex", justifyContent: "space-between", padding: "6px 0", borderBottom: i < arr.length - 1 ? "1px solid var(--line)" : "none" }}>
              <span><strong>{i + 1}.</strong> {byMemberId.get(id) ?? `#${id}`}</span>
              <strong>{t.ranking.attendanceCount(n)}</strong>
            </li>
          ))}
          {r.attendance.size === 0 && <li class="muted">{t.ranking.noSessions}</li>}
        </ol>
      )}

      <p class="muted" style={{ marginTop: 24, fontSize: 13 }}>
        <a href={linkTo("/")}>{t.common.backHome}</a>
      </p>
    </main>
  );
}

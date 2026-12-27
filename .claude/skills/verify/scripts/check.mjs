// 偽 DB の中身を見て、画面の操作結果が正しいか判定する。
//   check.mjs          今の状態を検査（違反があれば exit 1）
//   check.mjs mark     今の勝敗を基準として覚える
//   check.mjs reset    データを最初の状態に戻す（ブラウザーも再読み込みすること）
// mark のあとは、覚えた勝敗が1件でも消えたり変わったりすると違反になる。
const API = "http://127.0.0.1:54399";
const cmd = process.argv[2] ?? "check";

if (cmd === "mark" || cmd === "reset") {
  const r = await fetch(`${API}/__${cmd}`, { method: "POST" });
  console.log(r.ok ? `OK ${cmd}` : `NG ${cmd} ${r.status}`);
  process.exit(r.ok ? 0 : 1);
}
if (cmd !== "check") { console.error(`unknown command: ${cmd}`); process.exit(2); }

const db = await fetch(`${API}/__state`).then((r) => r.json());
const ng = [];
const warn = [];
const key = (ref) => (ref.kind === "member" ? `m${ref.memberId}` : `g${ref.guestId}`);
const ids = (refs) => refs.filter((r) => r.kind === "member").map((r) => r.memberId);
const team = (refs) => refs.map(key).join("+");
const name = (k) => db.members.find((m) => `m${m.id}` === k)?.name ?? k;

for (const s of db.sessions) {
  console.log(`\n[${s.status}] ${s.date} ${s.location} club=${s.club_id} 参加${s.attendees.length}人 R${s.current_round_index + 1}/${s.rounds.length}`);
  const known = new Set(s.attendees.map((a) => key(a.ref)));
  const active = s.attendees.filter((a) => !a.left).map((a) => key(a.ref));
  const left = new Set(s.attendees.filter((a) => a.left).map((a) => key(a.ref)));
  const partners = new Map();
  let lastResult = -1;

  for (const a of s.attendees) {
    const m = a.ref.kind === "member" && db.members.find((x) => x.id === a.ref.memberId);
    if (m && m.club_id !== s.club_id) ng.push(`別クラブの会員がいる: ${m.name}`);
  }
  s.rounds.forEach((r, i) => { if (r.courts.some((c) => c.winner !== "none")) lastResult = i; });

  s.rounds.forEach((r, i) => {
    const R = `R${i + 1}`;
    const on = r.courts.flatMap((c) => [...c.teamA, ...c.teamB]).map(key);
    const all = [...on, ...r.resters.map(key)];
    const dup = all.filter((k, n) => all.indexOf(k) !== n);
    if (dup.length) ng.push(`${R}: 同じ人が2か所にいる: ${dup.map(name).join(", ")}`);
    for (const k of all) if (!known.has(k)) ng.push(`${R}: 参加者でない人がいる: ${name(k)}`);
    // まだやっていない先のラウンドは、今いる人だけで過不足なく組まれているはず。
    if (s.status === "ongoing" && i > Math.max(s.current_round_index, lastResult)) {
      for (const k of all) if (left.has(k)) ng.push(`${R}: 帰った人が残っている: ${name(k)}`);
      for (const k of active) if (!all.includes(k)) ng.push(`${R}: 抜けている人がいる: ${name(k)}`);
    }
    for (const c of r.courts) {
      const size = c.type === "doubles" ? 2 : 1;
      if (c.teamA.length !== size || c.teamB.length !== size) ng.push(`${R} C${c.number}: ${c.type} の人数がおかしい`);
      for (const t of [c.teamA, c.teamB]) {
        if (t.length !== 2) continue;
        const p = t.map(key).sort().join("+");
        if (partners.has(p)) warn.push(`${R}: ペアの重複 ${t.map((x) => name(key(x))).join("・")}（${partners.get(p)}と同じ）`);
        else partners.set(p, R);
      }
      // 画面の勝敗（rounds）と成績の元データ（match_log）は1対1。
      const logs = db.match_log.filter((m) =>
        m.session_id === s.id && m.round_index === i && String(m.team_a) === String(ids(c.teamA)));
      const want = c.winner !== "none" && ids(c.teamA).length > 0 && ids(c.teamB).length > 0 ? 1 : 0;
      if (logs.length !== want) ng.push(`${R} C${c.number}: match_log が${logs.length}件（正しくは${want}件）`);
      else if (want && logs[0].winner !== c.winner) ng.push(`${R} C${c.number}: 画面は${c.winner}勝ち、match_log は${logs[0].winner}勝ち`);
      else if (want && String(logs[0].team_b) !== String(ids(c.teamB))) ng.push(`${R} C${c.number}: match_log の相手チームが違う`);
    }
    console.log(`  ${R} ${r.courts.map((c) => `C${c.number}[${c.teamA.map(key).map(name).join("・")} vs ${c.teamB.map(key).map(name).join("・")} 勝:${c.winner}]`).join(" ")} 休:${r.resters.map(key).map(name).join(",") || "なし"}`);
  });
  const courts = s.rounds.reduce((n, r) => n + r.courts.filter((c) => c.winner !== "none" && ids(c.teamA).length && ids(c.teamB).length).length, 0);
  const logs = db.match_log.filter((m) => m.session_id === s.id).length;
  if (logs !== courts) ng.push(`勝敗${courts}件に対し match_log が${logs}件（行き先の無い記録がある）`);
}

for (const old of db.mark?.sessions ?? []) {
  const now = db.sessions.find((s) => s.id === old.id);
  if (!now) { ng.push("mark のセッションが消えた"); continue; }
  old.rounds.forEach((r, i) => r.courts.forEach((c) => {
    if (c.winner === "none") return;
    const same = now.rounds[i]?.courts.find((x) => team(x.teamA) === team(c.teamA) && team(x.teamB) === team(c.teamB));
    if (same?.winner !== c.winner) ng.push(`R${i + 1} C${c.number}: mark 時の勝敗（${c.winner}）が${same ? `${same.winner}に変わった` : "ラウンドごと消えた"}`);
  }));
}

for (const u of db.unhandled) ng.push(`偽 Supabase が未対応の操作: ${u}`);
if (db.sessions.length === 0) warn.push("セッションが1件も無い（操作が保存されていない可能性）");
console.log(`\nLINE送信(偽) ${db.line.length}件 / 勝敗の記録 ${db.match_log.length}件${db.mark ? " / markと比較済み" : ""}`);
for (const w of warn) console.log(`WARN ${w}`);
for (const n of ng) console.log(`NG   ${n}`);
console.log(ng.length ? `RESULT NG ${ng.length}件` : "RESULT OK");
process.exit(ng.length ? 1 : 0);

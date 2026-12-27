// 基本の一晩をブラウザーの中で通す。検証サーバーのページで次を実行する:
//   await (await import("/.claude/skills/verify/scripts/smoke-flow.js")).run()
//   await (await import("/.claude/skills/verify/scripts/smoke-flow.js")).finish()
// run: 13人2面6ラウンド → R1〜R3に勝敗 → 「前」でR1へ → 1人離脱 → R4で途中離脱（代役）。
// finish: セッション終了。未実施の R5・R6 は捨てられるので、check.mjs は run のあとと
// finish のあとの2回動かす。ボタンが無い・押せない・予想外の画面なら例外で止まる。
const API = "http://127.0.0.1:54399";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const byId = (id) => document.querySelector(`[data-testid="${id}"]`);
const byText = (text) => [...document.querySelectorAll("button")].find((b) => b.textContent.includes(text));
const dialog = () => byId("app-dialog-message");

async function until(what, read) {
  for (let i = 0; i < 50; i++) {
    const v = read();
    if (v) return v;
    await sleep(100);
  }
  throw new Error(`5秒待っても出ない: ${what}（画面 ${location.pathname}、ダイアログ「${dialog()?.textContent ?? "なし"}」）`);
}
async function click(what, read) {
  const el = await until(what, () => { const e = read(); return e && !e.disabled ? e : null; });
  if (dialog() && !what.startsWith("dialog")) throw new Error(`${what} を押す前にダイアログが開いている: ${dialog().textContent}`);
  el.click();
  await sleep(150);
}
const tap = (id) => click(id, () => byId(id));
async function answer(ok, expected) {
  await until(`ダイアログ「${expected}」`, () => dialog()?.textContent.includes(expected));
  await click("dialog", () => byId(ok ? "app-dialog-ok" : "app-dialog-cancel"));
}
function type(el, value) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}
const court = (n, side) => click(`court ${n} ${side}`, () =>
  document.querySelector(`[data-court-number="${n}"] [data-testid="team-${side}"]`));
const roundNo = (n) => until(`R${n} の表示`, () => document.querySelector("header strong")?.textContent.includes(`R${n} /`));

export async function run() {
  if (!import.meta.url.startsWith("http://127.0.0.1:5199/")) throw new Error("検証サーバー以外では動かさない");
  if (byId("entry-gate")) {
    type(byId("entry-pin"), "000000");
    await sleep(50);
    await tap("entry-submit");
  }
  await click("セッション開始", () => byText("セッション開始"));
  await until("名簿", () => byId("member-13"));
  type(document.querySelector('input[type="number"]'), "2");
  for (let id = 1; id <= 13; id++) await tap(`member-${id}`);
  await click("番号を抽選", () => byText("番号を抽選"));
  await click("ラウンド開始", () => byText("ラウンド開始"));
  await answer(false, "LINE");
  await tap("generate-all-btn");
  await answer(true, "6ラウンド分");
  await answer(true, "全6ラウンド");

  await roundNo(1); await court(1, "a"); await court(2, "b");
  await tap("next-round-btn"); await roundNo(2); await court(1, "b"); await court(2, "a");
  await tap("next-round-btn"); await roundNo(3); await court(1, "a"); await court(2, "a");
  await tap("prev-round-btn"); await roundNo(2);
  await tap("prev-round-btn"); await roundNo(1);
  await sleep(500);
  await fetch(`${API}/__mark`, { method: "POST" });

  // 「前」で戻ったまま1人帰る（勝敗を付けたR3までは変わらないはず）
  await leave(13);
  await roundNo(3);
  await tap("next-round-btn"); await roundNo(4);

  // R4の途中で、コートにいる人が帰る（休憩の人が代わりに入るはず）
  const state = await (await fetch(`${API}/__state`)).json();
  const s = state.sessions.find((x) => x.status === "ongoing");
  const out = s.rounds[3].courts[0].teamA[0].memberId;
  await leave(out);
  await roundNo(4); await court(1, "a");
  await sleep(500);
  return `run 完了: 選手13がR3の後、会員${out}がR4の途中で離脱。check.mjs で判定してください`;
}

export async function finish() {
  await tap("end-session-btn");
  await answer(true, "終了");
  await answer(true, "成績");
  await until("ホームに戻る", () => location.pathname === "/");
  await sleep(500);
  return "finish 完了。check.mjs でもう一度判定してください";
}

async function leave(id) {
  await tap("edit-attendees-btn");
  await until("参加者の一覧", () => byId(`edit-member-${id}`));
  await sleep(200);
  await tap(`edit-member-${id}`);
  await tap("apply-attendees-btn");
  await answer(true, "メンバーを変更");
  // 組み合わせが変わったときだけ LINE の再送を聞かれる
  await until("ラウンド画面かLINE確認", () => dialog() || location.pathname === "/session/round");
  if (dialog()) await answer(false, "LINE");
  await until("ラウンド画面", () => location.pathname === "/session/round");
}

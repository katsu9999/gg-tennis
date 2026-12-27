// 偽 Supabase と GG 版アプリを起動する。使い方: node .claude/skills/verify/scripts/serve.mjs
//
// 環境変数で接続先を上書きするので .env.local があっても本番にはつながらない。
// さらに、配信されたコードの接続先を実際に読み、偽物でなければ止める。
import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createFakeSupabase, TEST_PIN } from "./fake-supabase.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const API_PORT = 54399;
const APP_PORT = 5199;
const API = `http://127.0.0.1:${API_PORT}`;
const APP = `http://127.0.0.1:${APP_PORT}`;

let vite = null;
const stop = (code) => { vite?.kill(); process.exit(code); };
const fail = (message) => { console.error(`VERIFY_ABORT ${message}`); stop(1); };
process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));

const api = createFakeSupabase({ migrationsDir: path.join(ROOT, "supabase/migrations") });
api.on("error", (e) => fail(`偽 Supabase を起動できない: ${e.message}`));
await new Promise((resolve) => api.listen(API_PORT, "127.0.0.1", resolve));

spawnSync(process.execPath, ["scripts/generate-placeholder-icons.mjs"], { cwd: ROOT, stdio: "ignore" });
vite = spawn(
  process.execPath,
  ["node_modules/vite/bin/vite.js", "--host", "127.0.0.1", "--port", String(APP_PORT), "--strictPort"],
  {
    cwd: ROOT,
    stdio: "inherit",
    env: {
      ...process.env,
      VITE_SUPABASE_URL: API,
      VITE_SUPABASE_ANON_KEY: "fake-anon-key",
      VITE_FLAVOR: "gg",
      VITE_LOCALE: "ja",
      VITE_FIXED_CLUB: "",
      VITE_BASE_URL: "/",
    },
  },
);
vite.on("exit", (code) => fail(`vite が終了した (${code})。npm ci 済みか、ポート ${APP_PORT} が空いているか確認`));

let source = null;
for (let i = 0; i < 60 && source === null; i++) {
  await new Promise((r) => setTimeout(r, 500));
  source = await fetch(`${APP}/src/data/supabase-client.ts`).then((r) => (r.ok ? r.text() : null)).catch(() => null);
}
if (source === null) fail("アプリが30秒以内に応答しない");
if (!source.includes(API) || /[a-z0-9]+\.supabase\.co/.test(source)) fail("接続先が偽 Supabase ではない。本番の可能性があるので停止");

console.log(`VERIFY_READY app=${APP} api=${API} pin=${TEST_PIN}`);

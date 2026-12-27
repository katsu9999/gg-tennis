// verify 用の偽 Supabase。メモリ上だけで動き、本番には一切つながらない。
//
// アプリが使う PostgREST の範囲だけを実装し、知らない操作は 501 で失敗させて
// state.unhandled に残す（新しい DB 操作を「動いたこと」にしないため）。
// 列は supabase/migrations から読むので、マイグレーションの無い列への読み書きは
// 本番と同じくエラーになる。権限は 0006 / 0008 / 0010 / 0012 の RLS を写している。
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/** テスト専用の PIN。本物の PIN は絶対に書かない（このリポジトリは公開）。 */
export const TEST_PIN = "000000";

function readColumns(migrationsDir) {
  const cols = {};
  const files = readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort();
  for (const f of files) {
    const sql = readFileSync(path.join(migrationsDir, f), "utf8").replace(/--.*$/gm, "");
    for (const m of sql.matchAll(/create table (?:if not exists )?(?:public\.)?(\w+)\s*\(([\s\S]*?)\n\);/gi)) {
      const set = (cols[m[1]] ??= new Set());
      for (const line of m[2].split("\n")) {
        const c = /^\s*([a-z_]+)\s+\S/.exec(line)?.[1];
        if (c && !["primary", "check", "unique", "foreign", "constraint"].includes(c)) set.add(c);
      }
    }
    for (const m of sql.matchAll(/alter table (?:public\.)?(\w+)\s+([\s\S]*?);/gi)) {
      for (const a of m[2].matchAll(/add column (?:if not exists )?(\w+)/gi)) (cols[m[1]] ??= new Set()).add(a[1]);
    }
  }
  return cols;
}

function seed() {
  const at = "2026-01-01T00:00:00.000Z";
  const member = (id, name, club_id) => ({
    id, name, club_id, status: "active", gender: id % 3 === 0 ? "female" : "male", created_at: at,
  });
  const club = (id, slug, name, locale, line_enabled) => ({
    id, slug, name, locale, line_enabled, season_start_month: 1,
    show_going_list_on_public_default: true, club_pin_hash: null, created_at: at, updated_at: at,
  });
  return {
    settings: [club(1, "gg", "Verify GG", "ja", true), club(2, "verify-en", "Verify EN", "en", false)],
    members: [
      ...Array.from({ length: 14 }, (_, i) => member(i + 1, `選手${String(i + 1).padStart(2, "0")}`, 1)),
      ...Array.from({ length: 6 }, (_, i) => member(i + 101, `Player ${i + 1}`, 2)),
    ],
    venues: [{ id: 1, name: "テストコート", club_id: 1 }, { id: 2, name: "Test Court", club_id: 2 }],
    sessions: [], match_log: [], pair_history: [], planned_sessions: [], rsvps: [],
  };
}

class DbError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

export function createFakeSupabase({ migrationsDir }) {
  const columns = readColumns(migrationsDir);
  let db = seed();
  let line = [];
  let unhandled = [];
  let mark = null;

  const isOngoing = (id) => db.sessions.some((s) => s.id === id && s.status === "ongoing");
  const denied = (table) => new DbError(403, "42501", `new row violates row-level security policy for table "${table}"`);

  function assertColumns(table, names) {
    for (const n of names) {
      if (!columns[table]?.has(n)) throw new DbError(400, "42703", `column ${table}.${n} does not exist`);
    }
  }

  const literal = (v) => (Array.isArray(v) ? `{${v.join(",")}}` : v === null || v === undefined ? "null" : String(v));

  function buildFilter(table, params) {
    const tests = [];
    for (const [key, raw] of params) {
      if (["select", "order", "limit", "on_conflict", "columns"].includes(key)) continue;
      const m = /^(eq|neq|gte|lte|in)\.([\s\S]*)$/.exec(raw);
      if (!m) throw new DbError(501, "FAKE", `filter ${key}=${raw}`);
      const [, op, want] = m;
      let read;
      if (table === "match_log" && key === "sessions.club_id") {
        read = (r) => db.sessions.find((s) => s.id === r.session_id)?.club_id;
      } else {
        assertColumns(table, [key]);
        read = (r) => r[key];
      }
      const list = op === "in" ? want.replace(/^\(|\)$/g, "").split(",") : null;
      tests.push((r) => {
        const v = literal(read(r));
        if (op === "eq") return v === want;
        if (op === "neq") return v !== want;
        if (op === "gte") return v >= want;
        if (op === "lte") return v <= want;
        return list.includes(v);
      });
    }
    return (r) => tests.every((f) => f(r));
  }

  function project(table, select, rows) {
    const names = (select ?? "*").replace(/,\s*sessions!inner\(club_id\)/, "").split(",").map((s) => s.trim());
    if (names.some((n) => /[(!:]/.test(n))) throw new DbError(501, "FAKE", `select ${select}`);
    if (names.includes("*")) return rows;
    assertColumns(table, names);
    return rows.map((r) => Object.fromEntries(names.map((n) => [n, r[n] ?? null])));
  }

  function rest(method, table, params, body, prefer) {
    if (!db[table]) throw new DbError(501, "FAKE", `table ${table}`);
    const match = buildFilter(table, params);

    if (method === "GET") {
      let rows = db[table].filter(match);
      const order = params.get("order");
      if (order) {
        const [col, dir] = order.split(".");
        assertColumns(table, [col]);
        rows = [...rows].sort((a, b) => (a[col] < b[col] ? -1 : a[col] > b[col] ? 1 : 0) * (dir === "desc" ? -1 : 1));
      }
      if (params.has("limit")) rows = rows.slice(0, Number(params.get("limit")));
      return project(table, params.get("select"), rows);
    }

    // 画面から直接書けるのはこの3表だけ（他は PIN 付き RPC）。
    if (!["sessions", "match_log", "pair_history"].includes(table)) throw denied(table);

    if (method === "POST") {
      const merge = /merge-duplicates/.test(prefer);
      const rows = Array.isArray(body) ? body : [body];
      for (const row of rows) {
        assertColumns(table, Object.keys(row));
        const same =
          table === "sessions" ? (r) => r.id === row.id
          : table === "pair_history" ? (r) => r.member_a === row.member_a && r.member_b === row.member_b
          : () => false;
        const old = merge ? db[table].find(same) : undefined;
        if (table === "sessions" && (row.status !== "ongoing" || (old && old.status !== "ongoing"))) throw denied(table);
        if (table === "match_log" && !isOngoing(row.session_id)) throw denied(table);
        if (old) {
          if (table === "sessions" && row.club_id !== old.club_id) throw new DbError(400, "P0001", "club_id_immutable");
          Object.assign(old, row);
        } else if (db[table].some(same)) {
          throw new DbError(409, "23505", "duplicate key value violates unique constraint");
        } else {
          db[table].push(table === "match_log" ? { id: randomUUID(), ...row } : { ...row });
        }
      }
      return rows;
    }

    // RLS の using に合わない行は、本番と同じく「見えない」だけでエラーにはならない。
    const writable = (r) =>
      table === "sessions" ? r.status === "ongoing" : table === "match_log" ? isOngoing(r.session_id) : true;
    const hit = db[table].filter((r) => match(r) && writable(r));

    if (method === "PATCH") {
      assertColumns(table, Object.keys(body));
      for (const r of hit) {
        if (table === "sessions" && "club_id" in body && body.club_id !== r.club_id) {
          throw new DbError(400, "P0001", "club_id_immutable");
        }
        Object.assign(r, body);
      }
      return project(table, params.get("select"), hit);
    }
    if (method === "DELETE") {
      const out = project(table, params.get("select"), hit);
      db[table] = db[table].filter((r) => !hit.includes(r));
      if (table === "sessions") dropLogs(hit.map((r) => r.id));
      return out;
    }
    throw new DbError(501, "FAKE", `${method} ${table}`);
  }

  function dropLogs(sessionIds) {
    db.match_log = db.match_log.filter((m) => !sessionIds.includes(m.session_id));
  }
  const raise = (message) => { throw new DbError(400, "P0001", message); };
  const needPin = (a) => { if (a.p_pin !== TEST_PIN) raise("invalid_pin"); };

  const rpcs = {
    verify_club_pin: (a) => a.pin_input === TEST_PIN,
    upsert_member(a) {
      needPin(a);
      if (a.p_id === null) {
        const id = Math.max(...db.members.map((m) => m.id)) + 1;
        db.members.push({
          id, name: a.p_name, status: a.p_status, gender: a.p_gender, club_id: a.p_club,
          created_at: new Date().toISOString(),
        });
        return id;
      }
      const m = db.members.find((x) => x.id === a.p_id && x.club_id === a.p_club) ?? raise("not_found");
      Object.assign(m, { name: a.p_name, status: a.p_status, gender: a.p_gender });
      return m.id;
    },
    delete_member(a) {
      needPin(a);
      if (!db.members.some((m) => m.id === a.p_id && m.club_id === a.p_club)) return null;
      db.members = db.members.filter((m) => m.id !== a.p_id);
      db.pair_history = db.pair_history.filter((p) => p.member_a !== a.p_id && p.member_b !== a.p_id);
      return null;
    },
    upsert_venue(a) {
      needPin(a);
      const old = db.venues.find((v) => v.name === a.p_name && v.club_id === a.p_club);
      if (old) return old.id;
      const id = Math.max(0, ...db.venues.map((v) => v.id)) + 1;
      db.venues.push({ id, name: a.p_name, club_id: a.p_club });
      return id;
    },
    delete_session(a) {
      needPin(a);
      const gone = db.sessions.filter((s) => s.id === a.p_session_id && s.club_id === a.p_club);
      db.sessions = db.sessions.filter((s) => !gone.includes(s));
      dropLogs(gone.map((s) => s.id));
      return null;
    },
    edit_past_court_winner(a) {
      needPin(a);
      const s = db.sessions.find((x) => x.id === a.p_session_id && x.status === "past" && x.club_id === a.p_club)
        ?? raise("not_a_past_session");
      if (a.p_winner !== null && !["A", "B"].includes(a.p_winner)) raise("invalid_winner");
      db.match_log = db.match_log.filter((m) => !(
        m.session_id === s.id && m.round_index === a.p_round_index && literal(m.team_a) === literal(a.p_team_a)));
      if (a.p_winner !== null && a.p_team_a.length > 0 && a.p_team_b.length > 0) {
        db.match_log.push({
          id: randomUUID(), session_id: s.id, round_index: a.p_round_index, court_type: a.p_court_type,
          team_a: a.p_team_a, team_b: a.p_team_b, winner: a.p_winner, played_at: new Date().toISOString(),
        });
      }
      s.rounds = a.p_rounds;
      return null;
    },
  };

  const CORS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "*, authorization, apikey, content-type, prefer, x-client-info, x-application, accept-profile, content-profile, x-supabase-api-version, x-retry-count",
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, HEAD, OPTIONS",
  };

  const server = createServer(async (req, res) => {
    const send = (status, value) => {
      res.writeHead(status, { ...CORS, "Content-Type": "application/json" });
      res.end(status === 204 ? undefined : JSON.stringify(value ?? null));
    };
    const url = new URL(req.url, "http://127.0.0.1");
    const what = `${req.method} ${decodeURIComponent(url.pathname + url.search)}`;
    try {
      if (req.method === "OPTIONS") return send(204);
      let text = "";
      for await (const chunk of req) text += chunk;
      const body = text ? JSON.parse(text) : {};

      if (url.pathname === "/__state") return send(200, { ...db, line, unhandled, mark });
      if (url.pathname === "/__reset" && req.method === "POST") {
        db = seed(); line = []; unhandled = []; mark = null;
        return send(200, { ok: true });
      }
      if (url.pathname === "/__mark" && req.method === "POST") {
        mark = structuredClone({ sessions: db.sessions, match_log: db.match_log });
        return send(200, { ok: true });
      }
      // LINE は送らずに貯めるだけ。
      if (url.pathname === "/functions/v1/line-notify" && req.method === "POST") {
        line.push(body);
        return send(200, { ok: true, fake: true });
      }
      const rpc = /^\/rest\/v1\/rpc\/(\w+)$/.exec(url.pathname);
      if (rpc && req.method === "POST") {
        if (!rpcs[rpc[1]]) throw new DbError(501, "FAKE", `rpc ${rpc[1]}`);
        return send(200, rpcs[rpc[1]](body));
      }
      const table = /^\/rest\/v1\/(\w+)$/.exec(url.pathname);
      if (table) {
        const prefer = String(req.headers.prefer ?? "");
        const out = rest(req.method, table[1], url.searchParams, body, prefer);
        if (req.method !== "GET" && !/return=representation/.test(prefer)) return send(req.method === "POST" ? 201 : 204);
        if (/pgrst\.object/.test(String(req.headers.accept))) {
          if (out.length !== 1) throw new DbError(406, "PGRST116", `The result contains ${out.length} rows`);
          return send(200, out[0]);
        }
        return send(200, out);
      }
      throw new DbError(501, "FAKE", "unknown endpoint");
    } catch (e) {
      if (!(e instanceof DbError) || e.code === "FAKE") unhandled.push(`${what} — ${e.message}`);
      return send(e.status ?? 500, { code: e.code ?? "FAKE", message: e.message, details: null, hint: null });
    }
  });
  // Realtime は再現しない（画面は書き込みのたびに自分で読み直すので進行には影響しない）。
  server.on("upgrade", (_req, socket) => socket.destroy());
  return server;
}

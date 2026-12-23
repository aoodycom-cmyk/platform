// Tests only. Start a new network-isolated container for every fixture. No
// Supabase URL, existing database, project keys, host ports or mounted volumes.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";

function docker(args, input = "") {
  return new Promise((resolve, reject) => {
    const child = execFile("docker", args, {
      timeout: 30_000, maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, POSTGRES_PASSWORD: randomBytes(32).toString("hex") }
    }, (error, stdout, stderr) => error ? reject(new Error(stderr || error.message)) : resolve(stdout.trim()));
    child.stdin.on("error", error => { if (error.code !== "EPIPE") reject(error); });
    child.stdin.end(input);
  });
}

export async function cloudPostgres(accounts) {
  const id = await docker(["run", "--rm", "--detach", "--pull=never", "--network=none",
    "--env", "POSTGRES_PASSWORD", "postgres:17"]);
  assert.match(id, /^[a-f0-9]{64}$/);
  const close = () => docker(["rm", "--force", id]);
  const query = sql => docker(["exec", "-i", id, "psql", "-XqAt", "-v", "ON_ERROR_STOP=1", "-U", "postgres"], sql);
  function asUser(userId, sql) {
    assert.match(userId, /^[a-f0-9-]{36}$/);
    return query(`begin; set local role authenticated; set local "request.jwt.claim.sub" = '${userId}';
      ${sql}
      commit;`);
  }
  async function read(userId) {
    // No WHERE clause. Row policies alone must isolate accounts.
    const res = await asUser(userId, "select row_to_json(s) from public.franklin_user_state s;");
    if (!res) return null;
    const row = JSON.parse(res);
    assert.equal(row.user_id, userId);
    return row;
  }
  async function save(userId, body) {
    // Only a base64-encoded fixture crosses the psql input boundary.
    const value = Buffer.from(JSON.stringify(body)).toString("base64");
    try {
      const res = await asUser(userId, `
        with payload as (select convert_from(decode('${value}', 'base64'), 'UTF8')::jsonb as body)
        select row_to_json(result) from payload, lateral public.franklin_save_state(
          (body->>'p_expected_revision')::bigint, body->'p_state', body->>'p_device_id') result;`);
      return JSON.parse(res);
    } catch (error) {
      if (/ERROR:\s+REVISION_CONFLICT\b/.test(error.message)) return null;
      throw error;
    }
  }
  try {
    for (let attempt = 1; ; attempt++) {
      try { await docker(["exec", id, "pg_isready", "-h", "127.0.0.1", "-U", "postgres"]); break; }
      catch (error) { if (attempt >= 60) throw error; await sleep(250); }
    }
    // Stand in for Supabase Auth only. Execute the repository's actual schema,
    // grants, row policies and save function on PostgreSQL, as a non-owner.
    await query(`
      create role anon nologin;
      create role authenticated nologin;
      create schema auth;
      create table auth.users(id uuid primary key);
      create function auth.uid() returns uuid language sql stable as $$
        select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
      $$;
      grant usage on schema auth to authenticated;
    `);
    const dir = new URL("../supabase/migrations/", import.meta.url);
    const files = (await readdir(dir)).filter(f => f.endsWith(".sql")).sort();
    assert.ok(files.length);
    for (const file of files) await query(await readFile(new URL(file, dir), "utf8"));
    const [a, b] = Array.from(accounts.values(), account => account.id);
    await query(`insert into auth.users values ('${a}'), ('${b}');`);
    await assert.rejects(query("set role anon; select * from public.franklin_user_state;"), /permission denied/);
    await assert.rejects(query("set role authenticated; select * from public.franklin_save_state(0, '{}');"), /AUTH_REQUIRED/);
    await asUser(a, `insert into public.franklin_audit_sessions(owner_user_id, token_hash, snapshot, expires_at)
        values ('${a}', 'fixture-only', '{}', now() + interval '1 hour');`);
    assert.equal(await asUser(b, "select count(*) from public.franklin_audit_sessions;"), "0");
    assert.equal(await asUser(a, "select count(*) from public.franklin_audit_sessions;"), "1");
    console.log(`Cloud fixture: PostgreSQL 17, ${files.length} migrations, isolated audit sessions, synthetic authentication.`);
    return { read, save, close };
  } catch (error) {
    await close();
    throw error;
  }
}

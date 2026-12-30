import { readdir, readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import type postgres from "postgres"

const MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations/", import.meta.url))
const BASELINE = "0000_baseline.sql"
/** ベースラインと同じスキーマになる旧Alembicの最新版 */
const ALEMBIC_HEAD = "c7d8e9f0a1b2"

/** 適用済みのマイグレーションを記録する表 */
async function ensureMigrationsTable(sql: postgres.Sql) {
  await sql`CREATE TABLE IF NOT EXISTS public.schema_migrations (
    filename text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`
  // ポリシーを持たないRLSで所有者以外を締め出す。SupabaseのData APIからも読めないようにする
  await sql`ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY`
}

/**
 * 旧Alembicで作った既存DB（本番）を、ベースライン適用済みとして記録する。切替後に1回だけ流す
 * テーブルには触れない。ベースラインは旧Alembicの最新版と同じスキーマなので、流し直さない
 * 旧Alembicが最新版まで適用されていないDBに記録すると、足りない差分が二度と流れないため止める
 */
export async function registerBaseline(sql: postgres.Sql) {
  const [{ version }] = await sql`SELECT to_regclass('public.alembic_version') IS NOT NULL AS version`
  const rows = version ? await sql`SELECT version_num FROM public.alembic_version` : []
  const current = rows.map((r) => r.version_num).join(", ") || "なし"
  if (current !== ALEMBIC_HEAD) {
    throw new Error(
      `旧Alembicの版が ${ALEMBIC_HEAD} ではありません（現在: ${current}）。ベースラインを記録できません`
    )
  }
  await ensureMigrationsTable(sql)
  await sql`INSERT INTO public.schema_migrations (filename) VALUES (${BASELINE}) ON CONFLICT DO NOTHING`
}

/**
 * migrations/*.sql をファイル名順に、未適用のものだけ流す
 * - 所有者（postgres）で実行する。アプリのロールはDDLを持たない
 * - pg_dump由来の複文SQLを流すため simple protocol を使う。1ファイルを1トランザクションで適用する
 */
export async function migrate(sql: postgres.Sql): Promise<string[]> {
  await ensureMigrationsTable(sql)
  const applied = new Set((await sql`SELECT filename FROM public.schema_migrations`).map((r) => r.filename))
  const pending = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql") && !applied.has(f)).sort()

  for (const file of pending) {
    const content = await readFile(`${MIGRATIONS_DIR}${file}`, "utf8")
    await sql.begin(async (tx) => {
      await tx.unsafe(content).simple()
      await tx`INSERT INTO public.schema_migrations (filename) VALUES (${file})`
    })
  }
  return pending
}

/**
 * - `node src/db/migrate.ts`: 未適用のマイグレーションを流す
 * - `node src/db/migrate.ts --baseline`: 旧Alembicで作った既存DBを、ベースライン適用済みとして記録する
 */
if (import.meta.main) {
  const { client } = await import("./index.ts")
  try {
    if (process.argv.includes("--baseline")) {
      await registerBaseline(client)
      console.log(`registered: ${BASELINE}`)
    } else {
      const applied = await migrate(client)
      console.log(applied.length ? `applied: ${applied.join(", ")}` : "up to date")
    }
  } finally {
    await client.end()
  }
}

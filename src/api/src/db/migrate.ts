import { readdir, readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import type postgres from "postgres"

const MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations/", import.meta.url))

/**
 * migrations/*.sql をファイル名順に、未適用のものだけ流す
 * - 所有者（postgres）で実行する。アプリのロールはDDLを持たない
 * - pg_dump由来の複文SQLを流すため simple protocol を使う。1ファイルを1トランザクションで適用する
 */
export async function migrate(sql: postgres.Sql): Promise<string[]> {
  await sql`CREATE TABLE IF NOT EXISTS public.schema_migrations (
    filename text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`
  // ポリシーを持たないRLSで所有者以外を締め出す。SupabaseのData APIからも読めないようにする
  await sql`ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY`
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

if (import.meta.main) {
  const { client } = await import("./index.ts")
  try {
    const applied = await migrate(client)
    console.log(applied.length ? `applied: ${applied.join(", ")}` : "up to date")
  } finally {
    await client.end()
  }
}

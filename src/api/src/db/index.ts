import { sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/postgres-js"
import postgres from "postgres"
import { config } from "../config.ts"
import * as schema from "./schema.ts"

export type Database = ReturnType<typeof createDatabase>["db"]
export type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0]

/**
 * postgres.js の接続とDrizzleを作る
 * - prepare: false: SupabaseのTransaction Pooler（6543）でもSession Pooler（5432）でも動かす
 * - max: Cloud Runのインスタンス数×max がPoolerの上限に収まるように小さくする
 */
export function createDatabase(options: postgres.Options<Record<string, never>>) {
  const client = postgres({ max: 5, idle_timeout: 20, prepare: false, ...options })
  return { client, db: drizzle({ client, schema }) }
}

export const { client, db } = createDatabase({
  host: config.DB_HOST,
  port: config.DB_PORT,
  user: config.DB_USER,
  password: config.DB_PASSWORD,
  database: config.DB_NAME,
})

/**
 * 利用者のデータを読み書きするトランザクション
 * - RLS用のuser_idはトランザクションの間だけ有効。commit/rollbackで消え、接続を使い回しても残らない
 * - fnが例外を投げるとロールバックする。Honoのミドルウェアは下流の例外を握りつぶすため、そこで囲まない
 */
export function withUserTransaction<T>(userId: number, fn: (tx: Tx) => Promise<T>, database: Database = db) {
  return database.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.current_user_id', ${String(userId)}, true)`)
    return fn(tx)
  })
}

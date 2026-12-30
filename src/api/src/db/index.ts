import { sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/postgres-js"
import postgres from "postgres"
import { config } from "../config.ts"
import * as schema from "./schema.ts"

export type Database = ReturnType<typeof createDatabase>["db"]
export type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0]
/** トランザクションの内外どちらでも渡せるクエリ実行先 */
export type Executor = Database | Tx

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"])

/**
 * postgres.js の接続とDrizzleを作る
 * - prepare: false: SupabaseのTransaction Pooler（6543）でもSession Pooler（5432）でも動かす
 * - max: Cloud Runのインスタンス数×max がPoolerの上限に収まるように小さくする
 * - ssl: 手元のコンテナ以外は暗号化を必須にする。SupabaseのCAは同梱しないため証明書の検証はしない
 */
export function createDatabase(options: postgres.Options<Record<string, never>>) {
  const ssl = typeof options.host === "string" && LOOPBACK_HOSTS.has(options.host) ? false : "require"
  const client = postgres({ max: 5, idle_timeout: 20, prepare: false, ssl, ...options })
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
    await setRlsUserId(tx, userId)
    return fn(tx)
  })
}

/** 同じトランザクションの中で、RLSの対象利用者を切り替える（新規利用者の口座作成など） */
export async function setRlsUserId(tx: Tx, userId: number) {
  await tx.execute(sql`SELECT set_config('app.current_user_id', ${String(userId)}, true)`)
}

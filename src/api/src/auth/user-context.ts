import { eq } from "drizzle-orm"
import { db, type Executor } from "../db/index.ts"
import { users } from "../db/schema.ts"
import type { AccessIdentity } from "./cloudflare-access.ts"

export type User = typeof users.$inferSelect

/**
 * Accessの利用者IDからアプリ内の利用者を引く。登録されていなければ undefined
 * - Accessが確認済みのメールアドレスを紐付けキーにする。JWTの sub は Access application ごとに
 *   変わりうるため、WebとMCPで共通の鍵にできない
 */
export async function resolveUser(
  identity: AccessIdentity,
  executor: Executor = db
): Promise<User | undefined> {
  const [user] = await executor.select().from(users).where(eq(users.email, identity.email)).limit(1)
  return user
}

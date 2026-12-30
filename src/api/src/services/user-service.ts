import { eq, or } from "drizzle-orm"
import type { User } from "../auth/user-context.ts"
import { type Database, db, setRlsUserId } from "../db/index.ts"
import { accounts, users } from "../db/schema.ts"
import { logger } from "../logger.ts"
import { InvalidRequestError } from "./errors.ts"

/** 新規利用者に最初から用意する口座の名前 */
const DEFAULT_ACCOUNT_NAME = "自分"

/**
 * 利用者を登録し、デフォルト口座を作る
 * - ここで登録したメールアドレスがCloudflare Accessとの紐付けキーになる
 * - 管理者の操作で動くため、RLSは利用者に束縛しない。口座の作成時だけ新しい利用者へ切り替える
 */
export async function createUser(
  input: { username: string; email: string },
  isAdmin = false,
  database: Database = db
): Promise<User> {
  return database.transaction(async (tx) => {
    const [existing] = await tx
      .select({ user_id: users.user_id })
      .from(users)
      .where(or(eq(users.username, input.username), eq(users.email, input.email)))
      .limit(1)
    if (existing) {
      logger.error("Userが既に存在します", { action: "select", reason: "already_exists" })
      throw new InvalidRequestError("Username or email already registered")
    }

    const [user] = await tx
      .insert(users)
      .values({ username: input.username, email: input.email, is_admin: isAdmin })
      .returning()

    // RLSが効く接続で新規ユーザーのデフォルト口座を作成するため、対象ユーザーへ切り替える
    await setRlsUserId(tx, user.user_id)
    await tx
      .insert(accounts)
      .values({ user_id: user.user_id, name: DEFAULT_ACCOUNT_NAME, nisa_type: "adult" })

    logger.info("Userを登録しました", { action: "create", user_id: user.user_id })
    return user
  })
}

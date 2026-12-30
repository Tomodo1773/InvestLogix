import { eq } from "drizzle-orm"
import { db } from "../db/index.ts"
import { users } from "../db/schema.ts"

export type User = typeof users.$inferSelect

/** Accessが確認済みのメールアドレスからアプリ内の利用者を引く。JWTのsubはapplicationごとに変わるため使わない */
export async function findUserByEmail(email: string): Promise<User | undefined> {
  const [user] = await db.select().from(users).where(eq(users.email, email)).limit(1)
  return user
}

import { boolean, customType, integer, pgEnum, pgTable, serial, varchar } from "drizzle-orm/pg-core"
import { toJstIso } from "../utils/datetime.ts"

// プロパティ名はDBの列名と同じsnake_caseにする。APIのJSON契約をそのまま保てる

/** timestamptzをJSTの `+09:00` 付きISO文字列として読む。各ルートで変換し忘れないよう型で揃える */
const timestamptz = customType<{ data: string; driverData: string }>({
  dataType: () => "timestamp with time zone",
  fromDriver: toJstIso,
})

export const nisaType = pgEnum("nisa_types", ["adult", "minor"])

export const users = pgTable("users", {
  user_id: serial("user_id").primaryKey(),
  username: varchar("username", { length: 50 }).notNull(),
  email: varchar("email", { length: 100 }).notNull(),
  created_at: timestamptz("created_at"),
  is_admin: boolean("is_admin"),
  slack_user_id: varchar("slack_user_id", { length: 100 }),
})

export const accounts = pgTable("accounts", {
  account_id: serial("account_id").primaryKey(),
  user_id: integer("user_id")
    .notNull()
    .references(() => users.user_id),
  name: varchar("name", { length: 50 }).notNull(),
  nisa_type: nisaType("nisa_type").notNull().default("adult"),
  created_at: timestamptz("created_at"),
})

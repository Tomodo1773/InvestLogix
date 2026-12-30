import {
  bigint,
  boolean,
  customType,
  date,
  doublePrecision,
  integer,
  pgEnum,
  pgTable,
  primaryKey,
  serial,
  varchar,
} from "drizzle-orm/pg-core"
import { nowJst, toJstIso } from "../utils/datetime.ts"

// クエリの型付け専用。制約・インデックス・RLSの正は migrations/*.sql にあり、ここからDDLは作らない
// プロパティ名はDBの列名と同じsnake_caseにする。APIのJSON契約をそのまま保てる

/** timestamptzをJSTの `+09:00` 付きISO文字列として読む。各ルートで変換し忘れないよう型で揃える */
const timestamptz = customType<{ data: string; driverData: string }>({
  dataType: () => "timestamp with time zone",
  fromDriver: toJstIso,
})

// 現行（SQLAlchemy）と同じく、登録・更新日時はDBの既定値ではなくアプリで入れる
const createdAt = () => timestamptz("created_at").$defaultFn(nowJst)
const lastUpdated = () => timestamptz("last_updated").$defaultFn(nowJst).$onUpdateFn(nowJst)

export const securityType = pgEnum("security_types", ["STOCK", "ETF", "REIT", "FUND"])
export const nisaType = pgEnum("nisa_types", ["adult", "minor"])
export const transactionType = pgEnum("transaction_types", ["buy", "sell"])
export const accountType = pgEnum("account_types", [
  "ジュニアNISA",
  "旧NISA",
  "NISA(つみたて投資枠)",
  "NISA(成長投資枠)",
  "特定",
])

export const stocks = pgTable("stocks", {
  symbol: varchar("symbol", { length: 15 }).primaryKey(),
  name: varchar("name", { length: 100 }).notNull(),
  name_en: varchar("name_en", { length: 100 }),
  market: varchar("market", { length: 20 }).notNull(),
  security_type: securityType("security_type").notNull(),
  currency: varchar("currency", { length: 3 }).notNull(),
  last_updated: lastUpdated(),
})

export const stockJpxDetails = pgTable("stock_jpx_details", {
  symbol: varchar("symbol", { length: 15 })
    .primaryKey()
    .references(() => stocks.symbol),
  sector_17_code: varchar("sector_17_code", { length: 2 }),
  sector_17_name: varchar("sector_17_name", { length: 50 }),
  sector_33_code: varchar("sector_33_code", { length: 4 }),
  sector_33_name: varchar("sector_33_name", { length: 50 }),
  market_segment: varchar("market_segment", { length: 20 }).notNull(),
  market_code: varchar("market_code", { length: 20 }),
  market_name: varchar("market_name", { length: 50 }),
  margin_trading: boolean("margin_trading").$defaultFn(() => true),
  last_updated: lastUpdated(),
})

export const stockUsDetails = pgTable("stock_us_details", {
  symbol: varchar("symbol", { length: 15 })
    .primaryKey()
    .references(() => stocks.symbol),
  gics_sector: varchar("gics_sector", { length: 50 }),
  gics_industry: varchar("gics_industry", { length: 50 }),
  sp500_component: boolean("sp500_component").$defaultFn(() => false),
  market: varchar("market", { length: 20 }).notNull(),
})

export const users = pgTable("users", {
  user_id: serial("user_id").primaryKey(),
  username: varchar("username", { length: 50 }).notNull(),
  email: varchar("email", { length: 100 }).notNull(),
  created_at: createdAt(),
  slack_user_id: varchar("slack_user_id", { length: 100 }),
  is_admin: boolean("is_admin").$defaultFn(() => false),
})

export const accounts = pgTable("accounts", {
  account_id: serial("account_id").primaryKey(),
  user_id: integer("user_id")
    .notNull()
    .references(() => users.user_id),
  name: varchar("name", { length: 50 }).notNull(),
  nisa_type: nisaType("nisa_type").notNull().default("adult"),
  created_at: createdAt(),
})

export const stockSplits = pgTable("stock_splits", {
  split_id: serial("split_id").primaryKey(),
  user_id: integer("user_id")
    .notNull()
    .references(() => users.user_id),
  symbol: varchar("symbol", { length: 15 })
    .notNull()
    .references(() => stocks.symbol),
  split_date: timestamptz("split_date").notNull(),
  split_ratio: doublePrecision("split_ratio").notNull(),
  created_at: createdAt(),
})

export const holdings = pgTable(
  "holdings",
  {
    user_id: integer("user_id")
      .notNull()
      .references(() => users.user_id),
    symbol: varchar("symbol", { length: 15 })
      .notNull()
      .references(() => stocks.symbol),
    quantity: doublePrecision("quantity").notNull(),
    average_cost: doublePrecision("average_cost").notNull(),
    total_cost: doublePrecision("total_cost").notNull(),
    current_price: doublePrecision("current_price"),
    current_price_usd: doublePrecision("current_price_usd"),
    market_value: doublePrecision("market_value"),
    market_value_usd: doublePrecision("market_value_usd"),
    realized_pl: doublePrecision("realized_pl").$defaultFn(() => 0),
    total_dividend: doublePrecision("total_dividend").$defaultFn(() => 0),
    unrealized_pl: doublePrecision("unrealized_pl"),
    unrealized_pl_percentage: doublePrecision("unrealized_pl_percentage"),
    total_pl: doublePrecision("total_pl"),
    total_pl_percentage: doublePrecision("total_pl_percentage"),
    note: varchar("note", { length: 2000 }),
    last_updated: lastUpdated(),
  },
  (t) => [primaryKey({ name: "uq_user_symbol", columns: [t.user_id, t.symbol] })]
)

export const transactions = pgTable("transactions", {
  transaction_id: serial("transaction_id").primaryKey(),
  user_id: integer("user_id")
    .notNull()
    .references(() => users.user_id),
  account_id: integer("account_id").notNull(),
  symbol: varchar("symbol", { length: 15 })
    .notNull()
    .references(() => stocks.symbol),
  transaction_type: transactionType("transaction_type").notNull(),
  quantity: doublePrecision("quantity").notNull(),
  price: doublePrecision("price").notNull(),
  usd_price: doublePrecision("usd_price"),
  adjusted_price: doublePrecision("adjusted_price"),
  adjusted_quantity: doublePrecision("adjusted_quantity"),
  // DB上はNULL可だが、登録経路はすべて値を入れる（現行も同じ）。NULLを扱う分岐を作らないよう型では必須にする
  transaction_date: timestamptz("transaction_date").notNull().$defaultFn(nowJst),
  // DATEはコンテナのタイムゾーンで日付がずれないよう文字列で読む
  settlement_date: date("settlement_date", { mode: "string" }),
  account_type: accountType("account_type").notNull(),
  fee: doublePrecision("fee").notNull(),
  tax: doublePrecision("tax").notNull(),
  realized_pl: doublePrecision("realized_pl")
    .notNull()
    .$defaultFn(() => 0),
})

export const portfolioHistory = pgTable("portfolio_history", {
  history_id: serial("history_id").primaryKey(),
  user_id: integer("user_id")
    .notNull()
    .references(() => users.user_id),
  // NULLは全口座合算
  account_id: integer("account_id"),
  date: timestamptz("date").notNull().$defaultFn(nowJst),
  total_cost: doublePrecision("total_cost").notNull(),
  total_market_value: doublePrecision("total_market_value").notNull(),
  total_unrealized_pl: doublePrecision("total_unrealized_pl").notNull(),
  total_unrealized_pl_percentage: doublePrecision("total_unrealized_pl_percentage").notNull(),
  total_realized_pl: doublePrecision("total_realized_pl").notNull(),
  total_dividend: doublePrecision("total_dividend").notNull(),
  total_pl: doublePrecision("total_pl").notNull().default(0),
  total_pl_percentage: doublePrecision("total_pl_percentage").notNull().default(0),
})

export const priceHistory = pgTable(
  "price_history",
  {
    symbol: varchar("symbol", { length: 15 })
      .notNull()
      .references(() => stocks.symbol),
    date: date("date", { mode: "string" }).notNull(),
    open: doublePrecision("open").notNull(),
    high: doublePrecision("high").notNull(),
    low: doublePrecision("low").notNull(),
    close: doublePrecision("close").notNull(),
    // int8はpostgres.jsで文字列になる。出来高は2^53未満なので数値で受け取る
    volume: bigint("volume", { mode: "number" }),
    last_updated: lastUpdated(),
  },
  (t) => [primaryKey({ name: "price_history_pkey", columns: [t.symbol, t.date] })]
)

export const dividends = pgTable("dividend", {
  dividend_id: serial("dividend_id").primaryKey(),
  user_id: integer("user_id")
    .notNull()
    .references(() => users.user_id),
  account_id: integer("account_id").notNull(),
  symbol: varchar("symbol", { length: 15 })
    .notNull()
    .references(() => stocks.symbol),
  payment_date: timestamptz("payment_date").notNull().$defaultFn(nowJst),
  shares_owned: doublePrecision("shares_owned").notNull(),
  total_amount: doublePrecision("total_amount").notNull(),
  tax: doublePrecision("tax"),
  fee: doublePrecision("fee"),
})

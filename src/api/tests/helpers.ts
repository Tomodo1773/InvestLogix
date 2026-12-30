import { getGlobalDispatcher, type MockAgent } from "undici"
import { config } from "../src/config.ts"
import { createDatabase } from "../src/db/index.ts"

const connection = () => ({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT),
  database: process.env.DB_NAME,
})

/** RLSを迂回する所有者。テストデータの準備と、アプリ側の絞り込み漏れの検出に使う */
export const ownerDatabase = () =>
  createDatabase({ ...connection(), user: process.env.DB_USER, password: process.env.DB_PASSWORD })

/** 本番と同じ、RLSを迂回できないロール（ADR 0006） */
export const appDatabase = () => createDatabase({ ...connection(), user: "investlogix_app", password: "app" })

/** tests/setup.ts が差し込んだ外部通信のモック */
export const httpMock = () => getGlobalDispatcher() as MockAgent

/** すべてのテーブルを空にする。コンテナを共有するため、DBを使うテストの前に呼ぶ */
export async function resetDatabase(database: ReturnType<typeof ownerDatabase>) {
  await database.client.unsafe(
    `TRUNCATE users, accounts, stocks, stock_jpx_details, stock_us_details, stock_splits, holdings,
      transactions, portfolio_history, price_history, dividend RESTART IDENTITY CASCADE`
  )
}

/** 開発用の認証迂回を使い、この利用者としてAPIを呼ぶ（JWT検証は access-token.test.ts で確認済み） */
export function authenticateAs(email: string) {
  config.DEV_AUTH_EMAIL = email
}

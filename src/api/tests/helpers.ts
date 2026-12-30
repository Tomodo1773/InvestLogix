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

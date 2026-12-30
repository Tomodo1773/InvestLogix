import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql"
import postgres from "postgres"
import { migrate } from "../src/db/migrate.ts"

let container: StartedPostgreSqlContainer

/** 本番と同じPG16を1つ立て、ベースラインを流してから全テストを走らせる */
export async function setup() {
  // Windows では localhost が IPv6 に解決され、コンテナへの接続待ちで止まるため先に固定する
  process.env.TC_HOST ??= "127.0.0.1"
  const { PostgreSqlContainer } = await import("@testcontainers/postgresql")
  container = await new PostgreSqlContainer("postgres:16-alpine").withDatabase("investlogix").start()

  // src/config.ts はテストのワーカーで読まれる。ワーカー起動前に環境変数で接続先を渡す
  Object.assign(process.env, {
    DB_HOST: container.getHost(),
    DB_PORT: String(container.getPort()),
    DB_USER: container.getUsername(),
    DB_PASSWORD: container.getPassword(),
    DB_NAME: container.getDatabase(),
  })

  const sql = postgres(container.getConnectionUri(), { max: 1, onnotice: () => {} })
  try {
    await migrate(sql)
    // ADR 0006: 本番では手で行うログイン許可を、テストではここで行う
    await sql.unsafe("ALTER ROLE investlogix_app LOGIN PASSWORD 'app'")
  } finally {
    await sql.end()
  }
}

export async function teardown() {
  await container?.stop()
}

import { defineConfig } from "@playwright/test"

const baseURL = "http://127.0.0.1:5180"

export default defineConfig({
  testDir: "./e2e",
  forbidOnly: true,
  // 1つの検証用DBを共有するため、順番に実行する
  workers: 1,
  webServer: {
    // ビルドした画面を、本番と同じWorkerを通して配信する
    // pnpmを挟むと、CIではSocket Firewallが先に終了し、サーバーの片付けが中断されるため node で直接起動する
    command: "node src/local/cli.ts dev --built",
    cwd: "../api",
    url: baseURL,
    timeout: 120_000,
    reuseExistingServer: false,
    gracefulShutdown: { signal: "SIGTERM", timeout: 20_000 },
  },
  use: {
    baseURL,
    locale: "ja-JP",
    viewport: { width: 1280, height: 800 },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    // 同梱のChromiumしか使えない環境では、その場所をCHROMIUM_PATHで渡す
    launchOptions: { executablePath: process.env.CHROMIUM_PATH },
  },
})

import { readFileSync } from "node:fs"
import { expect, test } from "@playwright/test"

const OUTBOX = "../api/.local/outbox.jsonl"

/** 代替応答の無い外部通信は、アプリが例外を捕捉していても失敗にする */
function blockedRequests() {
  return readFileSync(OUTBOX, "utf-8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.blocked)
}

test("CSVを選んだ口座に取り込み、読み直しても口座ごとに表示される", async ({ page }) => {
  const csv = [
    "約定日,銘柄,銘柄コード,市場,取引,期限,預り,課税,約定数量,約定単価,手数料/諸経費等,税額,受渡日,受渡金額/決済損益",
    '"2025/03/03","検証銘柄9433","9433","--",株式現物買,"--"," NISA(成) ","--",30,2345,--,--,"2025/03/05",70350',
  ].join("\n")
  const importCsv = async () => {
    await page.goto("/transactions/import")
    await page.getByRole("combobox", { name: "取引履歴の取り込み先口座" }).click()
    await page.getByRole("option", { name: "長男" }).click()
    await page
      .locator("form", { has: page.locator('input[type="file"]') })
      .first()
      .locator('input[type="file"]')
      .setInputFiles({ name: "trades.csv", mimeType: "text/csv", buffer: Buffer.from(csv) })
    await page.getByRole("button", { name: "プレビューを表示" }).first().click()
    await expect(page.getByText("取り込み先口座：長男")).toBeVisible()
  }

  await importCsv()
  await page.getByRole("button", { name: /登録/ }).click()
  await expect(page.getByText("長男 への取引登録が完了しました")).toBeVisible()

  await page.goto("/transactions")
  const imported = page.getByRole("row").filter({ hasText: "検証銘柄9433" })
  await expect(imported).toContainText("長男")

  const accounts = page.getByRole("group", { name: "表示口座の切り替え" })
  await accounts.getByRole("button", { name: "自分" }).click()
  await expect(page.getByRole("row").filter({ hasText: "検証銘柄7203" })).toBeVisible()
  await expect(imported).toHaveCount(0)
  await accounts.getByRole("button", { name: "長男" }).click()
  await expect(imported).toHaveCount(1)

  // 同じCSVをもう一度選んでも、新しい取引は無い
  await importCsv()
  await expect(page.getByText("新規登録数").locator("..")).toContainText("0件")
  expect(blockedRequests()).toEqual([])
})

test("すべてのページがエラーなく開き、未知のURLはトップへ戻る", async ({ page }) => {
  const problems: string[] = []
  page.on("pageerror", (error) => problems.push(error.message))
  page.on("response", (response) => {
    if (response.status() >= 400) problems.push(`${response.status()} ${response.url()}`)
  })

  for (const [path, heading] of [
    ["/", "ダッシュボード"],
    ["/holdings", "保有状況"],
    ["/holdings/8058", "検証銘柄8058"],
    ["/portfolio-history", "資産推移"],
    ["/transactions", "取引履歴"],
    ["/transactions/import", "CSVインポート"],
    ["/dividends", "配当金履歴"],
    ["/stock-splits", "株式分割"],
    ["/stocks", "銘柄マスター"],
  ]) {
    await page.goto(path)
    await expect(page.getByRole("heading", { name: heading }).first()).toBeVisible()
    await page.waitForLoadState("networkidle")
  }

  await page.goto("/login")
  await expect(page).toHaveURL("/")
  await expect(page.getByRole("heading", { name: "ダッシュボード" })).toBeVisible()

  expect(problems).toEqual([])
  expect(blockedRequests()).toEqual([])
})

test("WorkerがリダイレクトをまたいでPOSTを転送し、/mcpはMCPサーバーへ届ける", async ({ request }) => {
  // 末尾のスラッシュが無いとFastAPIが307を返す。本文を送り直せないと500になる（#434）
  const split = await request.post("/api/v1/stock-splits", {
    data: { symbol: "7203", split_date: "2020-01-01T00:00:00+09:00", split_ratio: 2 },
  })
  expect(split.status()).toBe(201)

  const tools = await request.post("/mcp", {
    headers: { Accept: "application/json, text/event-stream" },
    data: { jsonrpc: "2.0", id: 1, method: "tools/list" },
  })
  const { result } = await tools.json()
  expect(result.tools.map((tool: { name: string }) => tool.name)).toContain("get_holding")
})

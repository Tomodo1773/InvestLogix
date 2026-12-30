/** preload.test.ts から子プロセスで動かす。引数のJSONに並べた通信を順に送り、成否を1行ずつ出す */
const requests = JSON.parse(process.argv[2]) as { url: string; method?: string; body?: string }[]
for (const { url, method = "GET", body } of requests) {
  try {
    const response = await fetch(url, { method, body })
    console.log(`ok ${response.status}`)
  } catch {
    console.log("failed")
  }
}

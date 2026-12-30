/** 外部APIの応答がHTTPエラーなら例外にする（httpx の raise_for_status に相当） */
export function ensureOk(response: Response, label: string): Response {
  if (!response.ok) throw new Error(`${label} がHTTP ${response.status} を返しました`)
  return response
}

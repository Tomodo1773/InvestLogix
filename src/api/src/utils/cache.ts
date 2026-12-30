/**
 * 同じ引数での呼び出し結果を seconds 秒だけ使い回す
 * - 失敗（例外）はキャッシュしない。一時的な障害が有効期限いっぱい続かないようにする
 * - キーは引数をJSONにしたもの。外部APIの応答など、短時間で変わらない値に使う
 */
export function timedCache<A extends unknown[], R>(seconds: number, fn: (...args: A) => Promise<R>) {
  const entries = new Map<string, { value: R; storedAt: number }>()

  const cached = async (...args: A): Promise<R> => {
    const key = JSON.stringify(args)
    const hit = entries.get(key)
    if (hit && Date.now() - hit.storedAt < seconds * 1000) return hit.value

    const value = await fn(...args)
    entries.set(key, { value, storedAt: Date.now() })
    return value
  }
  return Object.assign(cached, { clear: () => entries.clear() })
}

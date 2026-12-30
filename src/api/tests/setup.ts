import { type Dispatcher, MockAgent, setGlobalDispatcher } from "undici"
import { afterEach, expect } from "vitest"

// 外部APIへの通信はすべてモックへ向ける。登録していない通信は失敗させ、本物へは出さない
const agent = new MockAgent()
agent.disableNetConnect()

/**
 * 登録していない通信を記録する。アプリが例外を握りつぶしてもテストの後で気づけるようにする
 * 未登録の通信は dispatch の例外ではなく、ハンドラーのエラー通知で届くため、そこだけ横取りする
 */
const unmatched: string[] = []
const dispatch = agent.dispatch.bind(agent)
agent.dispatch = (options: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler) =>
  dispatch(
    options,
    new Proxy(handler, {
      get(target, prop) {
        // ハンドラーはプライベートなメンバーを持つため、メソッドは元のオブジェクトに束縛して渡す
        const value = Reflect.get(target, prop, target)
        if (typeof value !== "function") return value
        if (prop !== "onError" && prop !== "onResponseError") return value.bind(target)
        return (...args: unknown[]) => {
          if ((args.at(-1) as { code?: string }).code === "UND_MOCK_ERR_MOCK_NOT_MATCHED") {
            unmatched.push(`${options.method} ${options.origin}${String(options.path).split("?")[0]}`)
          }
          return value.apply(target, args)
        }
      },
    })
  )
setGlobalDispatcher(agent)

afterEach(() => {
  const requests = unmatched.splice(0)
  expect(requests, "代替応答を登録していない外部通信がありました").toEqual([])
})

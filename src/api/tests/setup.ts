import { MockAgent, setGlobalDispatcher } from "undici"

// 外部APIへの通信はすべてモックへ向ける。登録していない通信は失敗させ、本物へは出さない
const agent = new MockAgent()
agent.disableNetConnect()
setGlobalDispatcher(agent)

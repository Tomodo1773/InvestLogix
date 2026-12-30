import OpenAI from "openai"
import { config } from "../config.ts"

/** OpenAIクライアント。キーは呼び出し時点の設定を使う（キーの未設定は呼び出し側で判定する） */
export function openaiClient(): OpenAI {
  return new OpenAI({ apiKey: config.OPENAI_API_KEY, maxRetries: 1 })
}

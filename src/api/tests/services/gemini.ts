import type { GroundingMetadata } from "@google/genai"
import { GEMINI_MODEL } from "../../src/services/change-reason.ts"
import { httpMock } from "../helpers.ts"

/** Gemini generateContent の応答。本文は response.text として読まれる */
export function geminiResponse(
  text: string,
  options: { finishReason?: string; groundingMetadata?: GroundingMetadata } = {}
) {
  return {
    candidates: [
      {
        content: { role: "model", parts: [{ text }] },
        finishReason: options.finishReason ?? "STOP",
        ...(options.groundingMetadata ? { groundingMetadata: options.groundingMetadata } : {}),
      },
    ],
  }
}

/** Gemini generateContent への1回分の呼び出しを差し替える */
export function mockGeminiGenerateContent(status: number, body: object) {
  httpMock()
    .get("https://generativelanguage.googleapis.com")
    .intercept({ path: `/v1/models/${GEMINI_MODEL}:generateContent`, method: "POST" })
    .reply(status, body, { headers: { "content-type": "application/json" } })
}

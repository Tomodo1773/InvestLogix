import { httpMock } from "../helpers.ts"

/** OpenAI Responses API の応答。本文は output_text として読まれる */
export function openaiResponse(text: string) {
  return {
    id: "resp_test",
    object: "response",
    created_at: 0,
    status: "completed",
    model: "test-model",
    output: [
      {
        type: "message",
        id: "msg_test",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text, annotations: [] }],
      },
    ],
  }
}

/** Responses API への1回分の呼び出しを差し替える */
export function mockOpenaiResponses(status: number, body: object) {
  httpMock()
    .get("https://api.openai.com")
    .intercept({ path: "/v1/responses", method: "POST" })
    .reply(status, body, { headers: { "content-type": "application/json" } })
}

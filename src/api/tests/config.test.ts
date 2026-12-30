import { describe, expect, it } from "vitest"
import { parseConfig } from "../src/config.ts"

describe("parseConfig", () => {
  const production = {
    ENVIRONMENT: "production",
    CF_ACCESS_TEAM_DOMAIN: "example.cloudflareaccess.com",
    CF_ACCESS_AUD: "aud",
  }

  it("productionでCloudflare Accessの設定があれば起動できること", () => {
    expect(parseConfig(production).CF_ACCESS_AUD).toBe("aud")
  })

  it("productionで開発用の認証迂回が設定されていたら起動しないこと", () => {
    expect(() => parseConfig({ ...production, DEV_AUTH_EMAIL: "dev@example.com" })).toThrow("DEV_AUTH_EMAIL")
  })

  it("productionでCloudflare Accessの設定が欠けていたら起動しないこと", () => {
    expect(() => parseConfig({ ENVIRONMENT: "production" })).toThrow("CF_ACCESS_TEAM_DOMAIN")
  })
})

import { z } from "zod"

// 環境変数はここでだけ読む。起動時に検証し、誤設定のまま動き出さないようにする
const schema = z
  .object({
    ENVIRONMENT: z.string().default("development"),
    PORT: z.coerce.number().int().default(8080),
    // 同じイメージでAPIとMCPを別のCloud Runサービスとして動かす。mcpならMCPアプリを起動する
    APP_TARGET: z.enum(["api", "mcp"]).default("api"),

    DB_HOST: z.string().default("localhost"),
    DB_PORT: z.coerce.number().int().default(5432),
    DB_USER: z.string().default("postgres"),
    DB_PASSWORD: z.string().default("postgres"),
    DB_NAME: z.string().default("investlogix"),

    // CF_ACCESS_TEAM_DOMAIN: Zero TrustのチームドメインでJWKSとissuerの導出に使う（例: example.cloudflareaccess.com）
    // CF_ACCESS_AUD: Access applicationのAudienceタグ。他アプリ向けJWTの使い回しを防ぐ
    // DEV_AUTH_EMAIL: Cloudflareを経由しないローカル開発で、このメールアドレスの利用者として扱う
    CF_ACCESS_TEAM_DOMAIN: z.string().default(""),
    CF_ACCESS_AUD: z.string().default(""),
    DEV_AUTH_EMAIL: z.string().default(""),

    JQUANTS_API_KEY: z.string().default(""),
    ALPHAVANTAGE_API_KEY: z.string().default(""),
    TIINGO_API_KEY: z.string().default(""),
    OPENAI_API_KEY: z.string().default(""),
    SLACK_BOT_TOKEN: z.string().default(""),
  })
  .superRefine((c, ctx) => {
    // 本番の認証設定に穴が空いたまま起動しない
    if (c.ENVIRONMENT.toLowerCase() !== "production") return
    if (c.DEV_AUTH_EMAIL)
      ctx.addIssue({ code: "custom", message: "DEV_AUTH_EMAILはproductionでは設定できません" })
    if (!c.CF_ACCESS_TEAM_DOMAIN || !c.CF_ACCESS_AUD) {
      ctx.addIssue({
        code: "custom",
        message: "productionではCF_ACCESS_TEAM_DOMAINとCF_ACCESS_AUDが必要です",
      })
    }
  })

export type Config = z.infer<typeof schema>

export function parseConfig(env: Record<string, string | undefined>): Config {
  return schema.parse(env)
}

export const config = parseConfig(process.env)

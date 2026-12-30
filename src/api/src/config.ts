import { z } from "zod"

// 環境変数はここでだけ読む。起動時に検証し、誤設定のまま動き出さないようにする
const schema = z
  .object({
    ENVIRONMENT: z.string().default("development"),
    DB_HOST: z.string().default("localhost"),
    DB_PORT: z.coerce.number().int().default(5432),
    DB_USER: z.string().default("postgres"),
    DB_PASSWORD: z.string().default("postgres"),
    DB_NAME: z.string().default("investlogix"),
    // ローカル開発だけで使う。Accessを通さず、このメールアドレスの利用者として扱う
    DEV_AUTH_EMAIL: z.string().optional(),
    PORT: z.coerce.number().int().default(8080),
  })
  .refine((c) => !(c.ENVIRONMENT === "production" && c.DEV_AUTH_EMAIL), {
    message: "productionではDEV_AUTH_EMAILを設定できません",
  })

export const config = schema.parse(process.env)

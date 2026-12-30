import react from "@vitejs/plugin-react"
import path from "path"
import { defineConfig } from "vite"

export default defineConfig({
  plugins: [react()],
  server: {
    // 本番のCloudflare Workerと同じ形にするためのdev proxy。
    // これによりフロントは常に同一オリジンの相対パスでAPIを叩ける。
    // 転送先は既定で手元のAPI（src/api の pnpm dev）。検証環境（pnpm local:dev）は API_PROXY_TARGET で差し替える
    proxy: {
      "/api": process.env.API_PROXY_TARGET ?? "http://localhost:8000",
    },
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
})

import express, { Application, Request, Response, NextFunction } from "express"
import "dotenv/config"
import { default as indexRouter } from "@/routes/index.js"
import { default as linebot2000083408Router } from "./routes/linebot_2000083408.js"
import { default as linebot1661278548Router } from "./routes/linebot_1661278548.js"
// https://github.com/microsoft/TypeScript/issues/27481
// 提到.ts檔卻要使用.js解尾的問題，是很長期的issues了
import { default as speechRouter } from "@/routes/speech.js"
import { default as scheduleRouter } from "@/routes/schedule.js"
import { default as webRouter } from "@/routes/web.js"
import { runMigrations } from "@/migrations/index.js"
import { signInBot } from "@/utils/useFirebase.js"

const app: Application = express()
const PORT = process.env.PORT || 3000

app.use("/", indexRouter)
app.use("/linebot/2000083408", linebot2000083408Router)
app.use("/linebot/1661278548", linebot1661278548Router)
app.use("/speech", speechRouter)
app.use("/schedule", scheduleRouter)
app.use("/web", webRouter)
// 依情緒切換的頭像圖片（LINE 訊息的 sender.iconUrl）
app.use("/avatars", express.static("public/avatars", { maxAge: "7d" }))

// error handler
app.use((err: Error, req: Request, res: Response, next: NextFunction) => {
  if (process.env.NODE_ENV === "development") {
    console.error(err)
  }
  res.status(500).send({
    message: err.message,
    stack: process.env.NODE_ENV === "development" ? err.stack : undefined,
  })
})

// 以 bot 帳號登入：Firestore 規則只允許此帳號讀寫 linebot，前端會公開 Firebase config
// 在遷移與 listen 前登入，避免未登入時的讀寫被規則擋下
try {
  if (!(await signInBot())) {
    console.error(
      "未設定 FB_BOT_EMAIL、FB_BOT_PASSWORD，Firestore 讀寫會被規則拒絕"
    )
  }
} catch (error) {
  console.error("bot 帳號登入失敗：", error)
}

// 部署後第一次啟動時執行一次性資料遷移
// 在 listen 前執行，Cloud Run 啟動期間才確定有 CPU 可用
try {
  await runMigrations()
} catch (error) {
  console.error("migration 失敗：", error)
}

app.listen(PORT, () => {
  console.log(`Server is listening on port ${PORT}`)
})

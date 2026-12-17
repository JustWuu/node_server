import Router, { Application, Request, Response } from "express"
import {
  findWebBot,
  handleWebMessage,
  verifyIdToken,
} from "@/controllers/web.js"

const webRouter: Application = Router()

// 網頁訊息長度上限，避免一次送入過長內容消耗 AI 額度
const MAX_MESSAGE_LENGTH = 500

/* 前端部署在 Firebase Hosting，只開放 WEB_ORIGIN 列出的網域（逗號分隔） */
webRouter.use((req, res, next) => {
  const origin = req.get("Origin")
  const allowed = (process.env.WEB_ORIGIN || "").split(",").map((o) => o.trim())
  if (origin && allowed.includes(origin)) {
    res.set({
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Allow-Methods": "GET, POST",
      Vary: "Origin",
    })
  }
  if (req.method === "OPTIONS") {
    res.sendStatus(204)
    return
  }
  next()
})
webRouter.use(Router.json())

/* 前端載入時取得 bot 的公開資訊 */
webRouter.get(
  "/bots/:code",
  async (req: Request, res: Response): Promise<Response> => {
    const { code } = req.params as { code: string }
    const bot = await findWebBot(code)
    if (!bot) return res.status(404).json({ status: "not found" })
    const { liffId, model, motions, expressions } = bot.web!
    return res.status(200).json({
      channelId: bot.channelId,
      name: bot.name,
      liffId,
      model,
      motions: Object.keys(motions || {}),
      expressions: expressions || {},
    })
  }
)

/* 已登入的使用者發話，以 LIFF ID token 驗證身分 */
webRouter.post(
  "/bots/:code/messages",
  async (req: Request, res: Response): Promise<Response> => {
    const { code } = req.params as { code: string }
    const bot = await findWebBot(code)
    if (!bot) return res.status(404).json({ status: "not found" })

    const idToken = req.get("Authorization")?.replace(/^Bearer /, "")
    const profile = idToken
      ? await verifyIdToken(idToken, bot.web!.liffId)
      : undefined
    if (!profile) return res.status(401).json({ status: "unauthorized" })

    const message =
      typeof req.body?.message === "string" ? req.body.message.trim() : ""
    if (!message || message.length > MAX_MESSAGE_LENGTH) {
      return res.status(400).json({ status: "invalid message" })
    }

    // 等 AI 回覆寫入後才回應：Cloud Run 回應後不保證有 CPU 繼續處理
    try {
      await handleWebMessage(bot, profile, message)
      return res.status(200).json({ status: "success" })
    } catch (error) {
      console.log("handleWebMessage error:", error)
      return res.status(500).json({ status: "error" })
    }
  }
)

export default webRouter

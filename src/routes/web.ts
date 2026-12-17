import Router, { Application, Request, Response } from "express"
import {
  findWebBot,
  handleProactive,
  handleWebMessage,
  updatePresence,
  verifyIdToken,
} from "@/controllers/web.js"
import { ChannelData } from "@/types.js"
import { webCors } from "@/utils/useWebCors.js"

const webRouter: Application = Router()

// 網頁訊息長度上限，避免一次送入過長內容消耗 AI 額度
const MAX_MESSAGE_LENGTH = 500

/* 前端部署在 Firebase Hosting，只開放 WEB_ORIGIN 列出的網域 */
webRouter.use(webCors)
webRouter.use(Router.json())

/* 前端載入時取得 bot 的公開資訊 */
webRouter.get(
  "/bots/:code",
  async (req: Request, res: Response): Promise<Response> => {
    const { code } = req.params as { code: string }
    const bot = await findWebBot(code)
    if (!bot) return res.status(404).json({ status: "not found" })
    const { liffId, model, motions, expressions, thinkingMotion } = bot.web!
    return res.status(200).json({
      channelId: bot.channelId,
      name: bot.name,
      liffId,
      model,
      motions: Object.keys(motions || {}),
      expressions: expressions || {},
      thinkingMotion: thinkingMotion || "",
    })
  }
)

// 以 LIFF ID token 驗證身分，無效或過期時回傳 undefined
const authenticate = (req: Request, bot: ChannelData) => {
  const idToken = req.get("Authorization")?.replace(/^Bearer /, "")
  return idToken ? verifyIdToken(idToken, bot.web!.liffId) : undefined
}

/* 已登入的使用者發話 */
webRouter.post(
  "/bots/:code/messages",
  async (req: Request, res: Response): Promise<Response> => {
    const { code } = req.params as { code: string }
    const bot = await findWebBot(code)
    if (!bot) return res.status(404).json({ status: "not found" })

    const profile = await authenticate(req, bot)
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

/* 開著網頁的人通知進入（enter）或冷場（idle），由後端判斷 AI 是否主動說話 */
webRouter.post(
  "/bots/:code/proactive",
  async (req: Request, res: Response): Promise<Response> => {
    const { code } = req.params as { code: string }
    const bot = await findWebBot(code)
    if (!bot) return res.status(404).json({ status: "not found" })

    const type = req.body?.type
    if (type !== "enter" && type !== "idle") {
      return res.status(400).json({ status: "invalid type" })
    }
    // 未登入的訪客只能通知進入（AI 提醒他登入）；冷場開話題只由登入者觸發
    const guest = type === "enter" && !req.get("Authorization")
    const profile = guest ? undefined : await authenticate(req, bot)
    if (!guest && !profile) {
      return res.status(401).json({ status: "unauthorized" })
    }

    // 等 AI 回覆寫入後才回應：Cloud Run 回應後不保證有 CPU 繼續處理
    try {
      const spoke = await handleProactive(bot, profile, type)
      return res.status(200).json({ status: spoke ? "spoke" : "skipped" })
    } catch (error) {
      console.log("handleProactive error:", error)
      return res.status(500).json({ status: "error" })
    }
  }
)

/* 在線心跳：開著網頁的人每 30 秒回報，關閉分頁時 leave；未登入的訪客不帶 token */
webRouter.post(
  "/bots/:code/presence",
  async (req: Request, res: Response): Promise<Response> => {
    const { code } = req.params as { code: string }
    const bot = await findWebBot(code)
    if (!bot) return res.status(404).json({ status: "not found" })

    const sessionId = req.body?.sessionId
    if (typeof sessionId !== "string" || !/^[\w-]{8,64}$/.test(sessionId)) {
      return res.status(400).json({ status: "invalid session" })
    }
    // 帶了 token 卻無效時回 401，不當成訪客，避免登入者被顯示為訪客
    const profile = req.get("Authorization")
      ? await authenticate(req, bot)
      : undefined
    if (req.get("Authorization") && !profile) {
      return res.status(401).json({ status: "unauthorized" })
    }

    try {
      await updatePresence(bot, profile, sessionId, req.body?.leave === true)
      return res.status(200).json({ status: "success" })
    } catch (error) {
      console.log("updatePresence error:", error)
      return res.status(500).json({ status: "error" })
    }
  }
)

export default webRouter

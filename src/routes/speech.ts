import Router, { Application, Request, Response } from "express"
import { getAudio } from "@/utils/useSpeechCache.js"
import { verifySpeechUrl } from "@/utils/useSpeechUrl.js"
import { webCors } from "@/utils/useWebCors.js"

const speechRouter: Application = Router()

// 網頁以 AudioContext 分析語音做 Live2D 對嘴，需要 CORS 標頭
speechRouter.use(webCors)

/* LINE 語音訊息的音檔網址，LINE 取用時才產生 mp3 */
speechRouter.get(
  "/:voice/:text",
  async (req: Request, res: Response): Promise<Response> => {
    const { voice, text } = req.params as { voice: string; text: string }
    const sing = req.query.sing === "1"
    const createdAt = Number(req.query.t) || 0
    // 舊網址沒有 c，套用預設語氣
    const channelId = typeof req.query.c === "string" ? req.query.c : undefined
    // 只接受機器人自己產生的網址，簽章不符時不呼叫語音模型
    if (
      !verifySpeechUrl(voice, text, req.query.sig, sing, createdAt, channelId)
    ) {
      return res.status(403).json({ status: "forbidden" })
    }
    try {
      const audio = await getAudio(channelId, voice, text, sing, createdAt)
      return res
        .set({
          "Content-Type": "audio/mpeg",
          "Content-Length": audio.length,
          // 同一網址的內容不會改變，讓 LINE、手機可以直接重複使用
          "Cache-Control": "public, max-age=31536000, immutable",
        })
        .send(audio)
    } catch (error) {
      // 產生失敗回 500，不可讓錯誤中斷整個服務（舊版 Azure 失敗時會讓程式當掉）
      console.log("textToSpeech error:", error)
      return res.status(500).json({ status: "error" })
    }
  }
)

export default speechRouter

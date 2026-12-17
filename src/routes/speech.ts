import Router, { Application, Request, Response } from "express"
import { textToSpeech } from "@/utils/useAi.js"
import { verifySpeechUrl } from "@/utils/useSpeechUrl.js"
import { webCors } from "@/utils/useWebCors.js"

const speechRouter: Application = Router()

// 網頁以 AudioContext 分析語音做 Live2D 對嘴，需要 CORS 標頭
speechRouter.use(webCors)

// 群組成員各自播放時都會來抓音檔；保存最新的 20 段，同一段語音不重複產生
// 重啟後清空，之後照常重新產生
const CACHE_SIZE = 20
const cache = new Map<string, { createdAt: number; audio: Buffer }>()
// 產生中的語音，多人同時播放時共用同一次產生
const pending = new Map<string, Promise<Buffer>>()

/**
 * 保存產生好的語音；已滿時比保存中的都舊就不保存（多半是有人往前翻紀錄聽一下），否則取代最舊的一段
 */
const saveAudio = (key: string, createdAt: number, audio: Buffer) => {
  if (cache.size >= CACHE_SIZE) {
    const [oldestKey, oldest] = [...cache].reduce((a, b) =>
      b[1].createdAt < a[1].createdAt ? b : a
    )
    if (createdAt <= oldest.createdAt) return
    cache.delete(oldestKey)
  }
  cache.set(key, { createdAt, audio })
}

const getAudio = (
  voice: string,
  text: string,
  sing: boolean,
  createdAt: number
): Promise<Buffer> => {
  const key = `${voice}\n${text}${sing ? "\nsing" : ""}`
  const cached = cache.get(key)
  if (cached) return Promise.resolve(cached.audio)
  let job = pending.get(key)
  if (!job) {
    job = textToSpeech(text, voice, sing).finally(() => pending.delete(key))
    pending.set(key, job)
    job.then((audio) => saveAudio(key, createdAt, audio)).catch(() => {})
  }
  return job
}

/* LINE 語音訊息的音檔網址，LINE 取用時才產生 mp3 */
speechRouter.get(
  "/:voice/:text",
  async (req: Request, res: Response): Promise<Response> => {
    const { voice, text } = req.params as { voice: string; text: string }
    const sing = req.query.sing === "1"
    const createdAt = Number(req.query.t) || 0
    // 只接受機器人自己產生的網址，簽章不符時不呼叫語音模型
    if (!verifySpeechUrl(voice, text, req.query.sig, sing, createdAt)) {
      return res.status(403).json({ status: "forbidden" })
    }
    try {
      const audio = await getAudio(voice, text, sing, createdAt)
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

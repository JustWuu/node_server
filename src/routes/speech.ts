import Router, { Application, Request, Response } from "express"
import { textToSpeech } from "@/utils/useAi.js"
import { verifySpeechUrl } from "@/utils/useSpeechUrl.js"

const speechRouter: Application = Router()

/* LINE 語音訊息的音檔網址，LINE 取用時才產生 mp3 */
speechRouter.get(
  "/:voice/:text",
  async (req: Request, res: Response): Promise<Response> => {
    const sing = req.query.sing === "1"
    // 只接受機器人自己產生的網址，簽章不符時不呼叫語音模型
    if (
      !verifySpeechUrl(req.params.voice!, req.params.text!, req.query.sig, sing)
    ) {
      return res.status(403).json({ status: "forbidden" })
    }
    try {
      const audio = await textToSpeech(
        req.params.text!,
        req.params.voice!,
        sing
      )
      return res
        .set({ "Content-Type": "audio/mpeg", "Content-Length": audio.length })
        .send(audio)
    } catch (error) {
      // 產生失敗回 500，不可讓錯誤中斷整個服務（舊版 Azure 失敗時會讓程式當掉）
      console.log("textToSpeech error:", error)
      return res.status(500).json({ status: "error" })
    }
  }
)

export default speechRouter

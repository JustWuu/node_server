import { createHmac, timingSafeEqual } from "crypto"

// /speech 為公開網址，以 SPEECH_SECRET 簽章，避免他人自行組網址消耗語音額度

// sing、createdAt 一併簽章，避免他人改用唱歌的語氣或竄改時間影響快取
const sign = (voice: string, text: string, sing: boolean, createdAt: number) =>
  createHmac("sha256", process.env.SPEECH_SECRET!)
    .update(`${voice}\n${text}${sing ? "\nsing" : ""}\n${createdAt}`)
    .digest("base64url")

/**
 * 產生帶簽章的語音網址；未設定 SPEECH_SECRET 時回傳 undefined（呼叫端改用文字回覆）
 * sing 為 true 時以唱歌的語氣產生；網址帶上建立時間，供語音快取判斷新舊
 */
export function speechUrl(
  voice: string,
  text: string,
  sing = false
): string | undefined {
  if (!process.env.SPEECH_SECRET || !process.env.SPEECH_URL) return undefined
  const createdAt = Date.now()
  return `${process.env.SPEECH_URL}/${encodeURIComponent(voice)}/${encodeURIComponent(text)}?sig=${sign(voice, text, sing, createdAt)}&t=${createdAt}${sing ? "&sing=1" : ""}`
}

/**
 * 驗證語音網址的簽章
 */
export function verifySpeechUrl(
  voice: string,
  text: string,
  sig: unknown,
  sing: boolean,
  createdAt: number
): boolean {
  if (!process.env.SPEECH_SECRET || typeof sig !== "string") return false
  const expected = Buffer.from(sign(voice, text, sing, createdAt))
  const actual = Buffer.from(sig)
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

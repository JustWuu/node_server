import { createHmac, timingSafeEqual } from "crypto"

// /speech 為公開網址，以 SPEECH_SECRET 簽章，避免他人自行組網址消耗語音額度

// sing 一併簽章，避免他人改用唱歌的語氣
const sign = (voice: string, text: string, sing: boolean) =>
  createHmac("sha256", process.env.SPEECH_SECRET!)
    .update(`${voice}\n${text}${sing ? "\nsing" : ""}`)
    .digest("base64url")

/**
 * 產生帶簽章的語音網址；未設定 SPEECH_SECRET 時回傳 undefined（呼叫端改用文字回覆）
 * sing 為 true 時以唱歌的語氣產生
 */
export function speechUrl(
  voice: string,
  text: string,
  sing = false
): string | undefined {
  if (!process.env.SPEECH_SECRET || !process.env.SPEECH_URL) return undefined
  return `${process.env.SPEECH_URL}/${encodeURIComponent(voice)}/${encodeURIComponent(text)}?sig=${sign(voice, text, sing)}${sing ? "&sing=1" : ""}`
}

/**
 * 驗證語音網址的簽章
 */
export function verifySpeechUrl(
  voice: string,
  text: string,
  sig: unknown,
  sing = false
): boolean {
  if (!process.env.SPEECH_SECRET || typeof sig !== "string") return false
  const expected = Buffer.from(sign(voice, text, sing))
  const actual = Buffer.from(sig)
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

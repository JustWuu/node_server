import { createHmac, timingSafeEqual } from "crypto"

// /speech 為公開網址，以 SPEECH_SECRET 簽章，避免他人自行組網址消耗語音額度

const sign = (voice: string, text: string) =>
  createHmac("sha256", process.env.SPEECH_SECRET!)
    .update(`${voice}\n${text}`)
    .digest("base64url")

/**
 * 產生帶簽章的語音網址；未設定 SPEECH_SECRET 時回傳 undefined（呼叫端改用文字回覆）
 */
export function speechUrl(voice: string, text: string): string | undefined {
  if (!process.env.SPEECH_SECRET || !process.env.SPEECH_URL) return undefined
  return `${process.env.SPEECH_URL}/${encodeURIComponent(voice)}/${encodeURIComponent(text)}?sig=${sign(voice, text)}`
}

/**
 * 驗證語音網址的簽章
 */
export function verifySpeechUrl(
  voice: string,
  text: string,
  sig: unknown
): boolean {
  if (!process.env.SPEECH_SECRET || typeof sig !== "string") return false
  const expected = Buffer.from(sign(voice, text))
  const actual = Buffer.from(sig)
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

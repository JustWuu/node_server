import { textToSpeech } from "@/utils/useAi.js"

// 群組成員各自播放時都會來抓音檔；保存最新的 20 段，同一段語音不重複產生
// 網頁回覆寫入前也會先產生一次放進來，讓文字與語音同時出現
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

/**
 * 取得語音：有快取直接回傳，產生中則共用同一次產生
 */
export const getAudio = (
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

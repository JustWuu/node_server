// MyGO、Ave Mujica 截圖梗圖，來源 https://ave-mujica-images.pages.dev/
// 檔名即台詞，網址含建置雜湊，網站重新部署會改變，因此從網站的 JS 解析並定期更新

export interface Meme {
  caption: string
  url: string
}

const SITE = "https://ave-mujica-images.pages.dev"
const REFRESH_MS = 24 * 60 * 60 * 1000

let memes: Meme[] = []
let loadedAt = 0
let loading: Promise<void> | undefined

/**
 * 從網站的 JS 解析「台詞 ↔ 圖片網址」：
 * 原始路徑 "../../assets/jpg/{系列}/{台詞}.jpg":變數，變數="/assets/{台詞}-{雜湊}.jpg"
 */
async function loadMemes(): Promise<void> {
  const html = await (await fetch(SITE)).text()
  const script = html.match(/src="(\/assets\/index-[^"]+\.js)"/)?.[1]
  if (!script) throw new Error("找不到網站的 JS")
  const js = await (await fetch(SITE + script)).text()

  const urls: Record<string, string> = {}
  for (const m of js.matchAll(/([A-Za-z_$][\w$]*)="(\/assets\/[^"]+\.jpg)"/g)) {
    urls[m[1]!] = m[2]!
  }
  const list = new Map<string, Meme>()
  for (const m of js.matchAll(
    /"\.\.\/\.\.\/assets\/jpg\/(?:ave-mujica|mygo)\/([^"]+)\.jpg":([A-Za-z_$][\w$]*)/g
  )) {
    const url = urls[m[2]!]
    if (url) list.set(m[1]!, { caption: m[1]!, url: SITE + url })
  }
  if (list.size === 0) throw new Error("解析不到任何梗圖")

  memes = [...list.values()]
  loadedAt = Date.now()
  console.log(`梗圖清單載入 ${memes.length} 張`)
}

/**
 * 取得梗圖清單，超過一天重新載入；載入失敗時沿用舊清單
 */
async function getMemes(): Promise<Meme[]> {
  if (Date.now() - loadedAt > REFRESH_MS) {
    loading ??= loadMemes()
      .catch((error) => console.log("loadMemes error:", error))
      .finally(() => (loading = undefined))
    await loading
  }
  return memes
}

/**
 * 隨機抽出 n 張，關鍵詞搜尋不到時讓 AI 從中挑選
 */
export async function sampleMemes(n = 30): Promise<Meme[]> {
  const all = [...(await getMemes())]
  for (let i = all.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[all[i], all[j]] = [all[j]!, all[i]!]
  }
  return all.slice(0, n)
}

// 兩字一組的片段，用於模糊比對（AI 寫的台詞常與原文差一兩個字，例如「這又怎樣」與「是又怎樣」）
const bigrams = (text: string) =>
  [...text].slice(0, -1).map((char, i) => char + text[i + 1])

/**
 * 以關鍵詞模糊搜尋台詞，依相同片段數排序（完全相同的台詞最前面），回傳前 limit 張
 */
export async function searchMemes(
  keywords: string[],
  limit = 20
): Promise<Meme[]> {
  const words = keywords.map((k) => k.trim()).filter(Boolean)
  if (words.length === 0) return []
  const wordBigrams = words.flatMap(bigrams)
  return (await getMemes())
    .map((meme) => ({
      meme,
      score:
        (words.includes(meme.caption) ? 100 : 0) +
        words.filter((w) => meme.caption.includes(w)).length * 10 +
        wordBigrams.filter((b) => meme.caption.includes(b)).length,
    }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ meme }) => meme)
}

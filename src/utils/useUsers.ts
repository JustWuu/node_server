import { ChatMember } from "@/types.js"
import { getDocument, mergeDocument } from "@/utils/useFirebase.js"
import { time as getTime } from "@/utils/useTime.js"

// 交給 AI 的用戶分析最多幾人，避免提示詞過長
const MAX_RELATED_USERS = 10

/**
 * 將名字拆成比對用的片段：去掉表情符號與標點後，中文每兩字一組、英文取 3 個字母以上的單字
 * 例如「王小明🐶」→ 王小、小明；「Kevin Lin」→ kevin、lin；大家只打部分名字也比對得到
 * 單一字（例如「Z」「華」）容易誤判，不比對
 * 另外加上去掉符號的完整名字，例如「d豪V豪b」拆開後每段只有一字，打出完整名字仍要比對得到
 */
export const nameKeys = (name: string): string[] => {
  const keys = new Set<string>()
  const full = name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "")
  if (full.length >= 2) keys.add(full)
  for (const word of name.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    // 中日韓文字與其他文字分開處理，例如「小明Kevin」
    for (const part of word.match(/\p{Script=Han}+|[^\p{Script=Han}]+/gu) ||
      []) {
      if (/\p{Script=Han}/u.test(part)) {
        for (let i = 0; i + 2 <= part.length; i++)
          keys.add(part.slice(i, i + 2))
      } else if (part.length >= 3) {
        keys.add(part)
      }
    }
  }
  return [...keys]
}

/**
 * 挑出這次回覆可能用到分析的人：發話者，以及由新到舊在近期對話中說話或被提到名字、綽號的成員
 * 讓大家談論某人時，即使那個人沒說話，AI 也能參考並更新他的分析
 * aliases 為此群組記錄的綽號（userId → 綽號）
 */
export const pickRelatedUsers = (
  speaker: ChatMember,
  history: Array<{ message: string; userId?: string; displayName?: string }>,
  members: ChatMember[],
  message: string,
  aliases: Record<string, string[]> = {}
): ChatMember[] => {
  const picked = new Map<string, string>()
  const add = (userId?: string, displayName?: string) => {
    if (!userId || userId === "ai" || picked.size >= MAX_RELATED_USERS) return
    if (!picked.has(userId)) picked.set(userId, displayName || "")
  }
  const memberKeys = members.map((m) => ({
    ...m,
    keys: [m.displayName, ...(aliases[m.userId] || [])].flatMap(nameKeys),
  }))
  const addMentioned = (text: string) => {
    const lower = text.toLowerCase()
    // 英文需整個單字相同，避免 lin 比對到 online、link；中文沒有分詞，以包含比對
    const words = new Set(
      lower.split(/[^\p{L}\p{N}]+|(?<=\p{Script=Han})|(?=\p{Script=Han})/u)
    )
    const mentioned = (key: string) =>
      /\p{Script=Han}/u.test(key) ? lower.includes(key) : words.has(key)
    memberKeys
      .filter((m) => m.keys.some(mentioned))
      .forEach((m) => add(m.userId, m.displayName))
  }

  add(speaker.userId, speaker.displayName)
  addMentioned(message)
  for (const doc of [...history].reverse()) {
    add(doc.userId, doc.displayName)
    addMentioned(doc.message)
  }
  return [...picked].map(([userId, displayName]) => ({ userId, displayName }))
}

// 用戶分析快取在記憶體：每次回覆要讀多位成員的分析，避免每次都讀 Firestore
// 用到誰才讀誰（null 代表查過但沒有分析）；分析只由本服務修改，寫入時同步更新快取
// 不整個集合載入：Cloud Run 一天可能冷啟動多次，每次讀全部用戶反而更多讀取
const caches = new Map<string, Map<string, string | null>>()

const usersCol = (channelId: string) => `linebot/${channelId}/users`

const getCache = (channelId: string) => {
  const cache = caches.get(channelId) ?? new Map<string, string | null>()
  caches.set(channelId, cache)
  return cache
}

/**
 * 讀取多位用戶的分析，回傳有分析的 userId → 分析
 */
export async function getUserAnalyses(
  channelId: string,
  userIds: string[]
): Promise<Map<string, string>> {
  const cache = getCache(channelId)
  await Promise.all(
    userIds
      .filter((userId) => !cache.has(userId))
      .map(async (userId) => {
        const doc = await getDocument(usersCol(channelId), userId)
        cache.set(userId, doc?.analysis || null)
      })
  )
  const analyses = new Map<string, string>()
  for (const userId of userIds) {
    const analysis = cache.get(userId)
    if (analysis) analyses.set(userId, analysis)
  }
  return analyses
}

/**
 * 更新用戶分析，並同步更新快取
 */
export async function saveUserAnalysis(
  channelId: string,
  userId: string,
  displayName: string,
  analysis: string
): Promise<void> {
  const cache = getCache(channelId)
  await mergeDocument(usersCol(channelId), userId, {
    userId,
    analysis,
    // 名字查不到時保留原本的名字
    ...(displayName && { displayName }),
    // 第一次建立才寫入建立時間
    ...(!cache.get(userId) && { createdAt: getTime() }),
  })
  cache.set(userId, analysis)
}

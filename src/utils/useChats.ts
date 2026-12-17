import { ChatMember } from "@/types.js"
import { getCollection } from "@/utils/useFirebase.js"

// 網頁 AI 沒有所在群組，認人與查群組紀錄要看所有聊天室；整批讀取，快取避免每則訊息都讀
const CACHE_TTL = 10 * 60 * 1000

interface ChatDoc {
  // 有記錄群組名稱的聊天室才有 chatId（文件 ID）
  chatId?: string
  chatName?: string
  members?: Record<string, string>
  aliases?: Record<string, string[]>
}

export interface KnownUsers {
  // 所有認識的人（用戶分析與各群組成員）
  members: ChatMember[]
  // 各群組記錄的綽號合併
  aliases: Record<string, string[]>
}

export interface ChatsInfo {
  knownUsers: KnownUsers
  // 有名稱的群組（chatName → chatId）
  groups: Array<{ chatId: string; chatName: string }>
}

const caches = new Map<string, { at: number; info: ChatsInfo }>()

/**
 * 讀取此 bot 認識的人與有名稱的群組
 */
export async function getChatsInfo(channelId: string): Promise<ChatsInfo> {
  const cached = caches.get(channelId)
  if (cached && Date.now() - cached.at < CACHE_TTL) return cached.info

  const [users, chats]: [
    Array<{ userId: string; displayName?: string }>,
    ChatDoc[],
  ] = await Promise.all([
    getCollection(`linebot/${channelId}/users`),
    getCollection(`linebot/${channelId}/chats`),
  ])

  const names = new Map<string, string>()
  const aliases: Record<string, string[]> = {}
  for (const user of users) {
    if (user.userId && user.displayName)
      names.set(user.userId, user.displayName)
  }
  for (const chat of chats) {
    for (const [userId, name] of Object.entries(chat.members || {})) {
      if (!names.has(userId)) names.set(userId, String(name))
    }
    for (const [userId, list] of Object.entries(chat.aliases || {})) {
      aliases[userId] = [...new Set([...(aliases[userId] || []), ...list])]
    }
  }

  const info: ChatsInfo = {
    knownUsers: {
      members: [...names].map(([userId, displayName]) => ({
        userId,
        displayName,
      })),
      aliases,
    },
    // 只開放群組（C 開頭），私訊與多人聊天室不查
    groups: chats
      .filter((chat) => chat.chatId?.startsWith("C") && chat.chatName)
      .map((chat) => ({ chatId: chat.chatId!, chatName: chat.chatName! })),
  }
  caches.set(channelId, { at: Date.now(), info })
  return info
}

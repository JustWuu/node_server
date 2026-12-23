import {
  getLinebotMessageCollection,
  mergeDocument,
} from "@/utils/useFirebase.js"
import { generateRandomString } from "@/utils/useRandom.js"

export interface HistoryDoc {
  id: string
  message: string
  userId?: string
  displayName?: string
  aiReplied?: boolean
  // AI 回覆附的快速回覆選項：用戶點按鈕送出的是一般文字，需比對這裡才知道是點選
  quickReplies?: string[]
  createdAt: number
}

// 對話紀錄快取在記憶體，避免每則訊息都讀取整段對話紀錄（Firestore 讀取數）
// 每個聊天室一份，由新到舊，最多 size 筆；Cloud Run 冷啟動後清空，第一次讀取時重新載入
const caches = new Map<string, { docs: HistoryDoc[]; size: number }>()

// 網頁聊天室：對話只存在公開的 webMessages（網頁顯示用），AI 上下文直接讀它，不另存一份
export const WEB_CHAT_ID = "web"

// 依聊天室（群組、多人聊天室、私訊的用戶）分開存放，避免 AI 把別的群組的對話帶進來
const historyCol = (channelId: string, chatId: string) =>
  chatId === WEB_CHAT_ID
    ? `linebot/${channelId}/webMessages`
    : `linebot/${channelId}/chats/${chatId}/history`

/**
 * webMessages 轉成對話紀錄格式：AI 的話改為與 LINE 相同的「[你(名稱)的回覆]」開頭、userId 為 ai
 */
const fromWebMessage = (doc: HistoryDoc & { role?: string }): HistoryDoc =>
  doc.role === "ai"
    ? {
        id: doc.id,
        message: `[你(${doc.displayName})的回覆] ${doc.message}`,
        userId: "ai",
        createdAt: doc.createdAt,
      }
    : {
        id: doc.id,
        message: doc.message,
        userId: doc.userId,
        displayName: doc.displayName,
        createdAt: doc.createdAt,
      }

/**
 * 讀取最新的 size 筆對話紀錄（由新到舊）
 * 先只讀 Firestore 最新的 1 筆比對快取：一致就用快取；
 * 不一致代表有其他執行個體寫入（例如部署時新舊版本短暫並存）或手動修改，重新載入
 */
export async function readHistory(
  channelId: string,
  chatId: string,
  size: number
): Promise<HistoryDoc[]> {
  const col = historyCol(channelId, chatId)
  const cache = caches.get(col)
  // 快取筆數不足（例如 memory 設定調大）時直接重新載入
  if (cache && cache.size >= size) {
    const [latest] = await getLinebotMessageCollection(col, 1)
    if (!latest || cache.docs.some((doc) => doc.id === latest.id)) {
      return cache.docs.slice(0, size)
    }
  }
  const raw: HistoryDoc[] = await getLinebotMessageCollection(col, size)
  const docs = chatId === WEB_CHAT_ID ? raw.map(fromWebMessage) : raw
  caches.set(col, { docs, size })
  return docs.slice()
}

/**
 * 寫入一筆對話紀錄，並同步更新快取
 */
export async function addHistory(
  channelId: string,
  chatId: string,
  data: Omit<HistoryDoc, "id">
): Promise<void> {
  const id = generateRandomString(6)
  const doc = { ...data, id }
  const col = historyCol(channelId, chatId)
  await mergeDocument(col, id, doc)

  const cache = caches.get(col)
  if (!cache) return
  // 依 createdAt 插入：圖片、語音需先轉文字，寫入時間會晚於之後傳的文字訊息
  const index = cache.docs.findIndex((d) => d.createdAt < doc.createdAt)
  cache.docs.splice(index === -1 ? cache.docs.length : index, 0, doc)
  cache.docs.length = Math.min(cache.docs.length, cache.size)
}

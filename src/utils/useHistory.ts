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
  createdAt: number
}

// 對話紀錄快取在記憶體，避免每則訊息都讀取整段對話紀錄（Firestore 讀取數）
// 每個機器人一份，由新到舊，最多 size 筆；Cloud Run 冷啟動後清空，第一次讀取時重新載入
const caches = new Map<string, { docs: HistoryDoc[]; size: number }>()

const historyCol = (channelId: string) => `linebot/${channelId}/history`

/**
 * 讀取最新的 size 筆對話紀錄（由新到舊）
 * 先只讀 Firestore 最新的 1 筆比對快取：一致就用快取；
 * 不一致代表有其他執行個體寫入（例如部署時新舊版本短暫並存）或手動修改，重新載入
 */
export async function readHistory(
  channelId: string,
  size: number
): Promise<HistoryDoc[]> {
  const col = historyCol(channelId)
  const cache = caches.get(channelId)
  // 快取筆數不足（例如 memory 設定調大）時直接重新載入
  if (cache && cache.size >= size) {
    const [latest] = await getLinebotMessageCollection(col, 1)
    if (!latest || cache.docs.some((doc) => doc.id === latest.id)) {
      return cache.docs.slice(0, size)
    }
  }
  const docs: HistoryDoc[] = await getLinebotMessageCollection(col, size)
  caches.set(channelId, { docs, size })
  return docs.slice()
}

/**
 * 寫入一筆對話紀錄，並同步更新快取
 */
export async function addHistory(
  channelId: string,
  data: Omit<HistoryDoc, "id">
): Promise<void> {
  const id = generateRandomString(6)
  const doc = { ...data, id }
  await mergeDocument(historyCol(channelId), id, doc)

  const cache = caches.get(channelId)
  if (!cache) return
  // 依 createdAt 插入：圖片、語音需先轉文字，寫入時間會晚於之後傳的文字訊息
  const index = cache.docs.findIndex((d) => d.createdAt < doc.createdAt)
  cache.docs.splice(index === -1 ? cache.docs.length : index, 0, doc)
  cache.docs.length = Math.min(cache.docs.length, cache.size)
}

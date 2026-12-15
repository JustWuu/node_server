import { messagingApi } from "@line/bot-sdk"
import { ChannelData, Schedule } from "@/types.js"
import {
  getCollection,
  queryCollection,
  updateDocument,
  deleteDocument,
} from "@/utils/useFirebase.js"
import { addHistory } from "@/utils/useHistory.js"
import { chat, scheduleIntervalMinutes } from "@/utils/useAi.js"
import { time as getTime } from "@/utils/useTime.js"
import { buildMessages, getClientConfig } from "./linebot.js"

/**
 * 重複排程的下次執行時間；錯過多次（例如服務停擺）時直接跳到下一個未來的時間
 */
const nextRunAt = (schedule: Schedule, now: number) => {
  const intervalMs = scheduleIntervalMinutes(schedule) * 60 * 1000
  let runAt = schedule.runAt
  while (runAt <= now) runAt += intervalMs
  return runAt
}

/**
 * 交給 AI 執行排程任務，並推播結果到建立排程的聊天室
 */
async function runSchedule(channelData: ChannelData, schedule: Schedule) {
  // 不帶 userId：排程執行時不套用管理員權限、不更新用戶分析；不帶 chatId：避免排程再建立排程
  const result = await chat(
    channelData,
    `【排程任務】這是${schedule.displayName || "群組成員"}先前請你安排的排程，現在時間到了，請執行：${schedule.task}`,
    "",
    "",
    { historyChatId: schedule.chatId }
  )
  if (!result) throw new Error("AI 呼叫失敗")

  await addHistory(channelData.channelId, schedule.chatId, {
    message: `[你(${channelData.name})的排程推播] ${result.message}`,
    userId: "ai",
    createdAt: getTime(),
  })

  // LINE ID 開頭：U 用戶、C 群組、R 多人聊天室
  const isGroup = !schedule.chatId.startsWith("U")
  const type =
    result.type === "image" && !channelData.image ? "text" : result.type
  const messages = await buildMessages(channelData, result.message, type, {
    mentionUserId: isGroup && result.mention ? schedule.userId : undefined,
    quickReplies: result.quickReplies,
    cards: result.cards,
    mood: result.mood,
  })
  await new messagingApi.MessagingApiClient(
    getClientConfig(channelData.channelId)
  ).pushMessage({ to: schedule.chatId, messages })
}

/**
 * 執行所有已到期的排程，由 Cloud Scheduler 定時呼叫
 */
export async function runDueSchedules(): Promise<{
  total: number
  failed: number
}> {
  const now = Date.now()
  const channels: ChannelData[] = await getCollection("linebot")
  let total = 0
  let failed = 0

  for (const channelData of channels) {
    // Debug 模式不呼叫 AI，到期的排程留到切回 Product 後執行
    if (channelData.mod === "[Debug]") continue

    const col = `linebot/${channelData.channelId}/schedules`
    const dueSchedules: Schedule[] = await queryCollection(
      col,
      "runAt",
      "<=",
      now
    )
    for (const schedule of dueSchedules) {
      total++
      try {
        // 先刪除或排定下次時間再執行，執行失敗也不會在下次檢查時重複推播
        if (scheduleIntervalMinutes(schedule) === 0) {
          await deleteDocument(col, schedule.id)
        } else {
          await updateDocument(col, schedule.id, {
            runAt: nextRunAt(schedule, now),
          })
        }
        await runSchedule(channelData, schedule)
      } catch (error) {
        failed++
        console.log(`schedule ${schedule.id} error:`, error)
      }
    }
  }

  return { total, failed }
}

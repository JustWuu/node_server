import { messagingApi } from "@line/bot-sdk"
import {
  ChannelData,
  Machine,
  MachineCommand,
  MacroRun,
  Schedule,
} from "@/types.js"
import {
  getCollection,
  getDocument,
  queryCollection,
  updateDocument,
  deleteDocument,
  signInBot,
  getStorageFile,
} from "@/utils/useFirebase.js"
import { addHistory } from "@/utils/useHistory.js"
import { chat, describeImage, scheduleIntervalMinutes } from "@/utils/useAi.js"
import { time as getTime, formatLocalTime } from "@/utils/useTime.js"
import { buildMessages, getClientConfig } from "./linebot.js"
import { captureScreenshot, describeRun, signatureDiff } from "./machine.js"

/**
 * 推播已結束但尚未通知的巨集執行結果（附結束時的截圖）到要求執行的聊天室，回傳推播筆數
 * 小程式無法直接通知 bot，由 Cloud Scheduler 每 5 分鐘呼叫時檢查
 */
export async function notifyFinishedMacros(): Promise<number> {
  if (!(await signInBot())) return 0
  const machines: Machine[] = await getCollection("machines")
  let count = 0
  for (const machine of machines) {
    if (!machine.channelId) continue
    const channelData: ChannelData | undefined = await getDocument(
      "linebot",
      machine.channelId
    )
    if (!channelData) continue
    const col = `machines/${machine.machineId}/macroRuns`
    const runs: MacroRun[] = await queryCollection(col, "notified", "==", false)
    for (const run of runs) {
      if (run.status === "running") continue
      try {
        // 先標記已通知，推播失敗也不會每 5 分鐘重複推播
        await updateDocument(col, run.id, { notified: true })
        // 紀錄由 VM 寫入，VM 不受信任：只推播 bot 自己下過、名稱與聊天室都相符的執行指令，避免被偽造推播到其他聊天室
        const command: MachineCommand | undefined = await getDocument(
          `machines/${machine.machineId}/commands`,
          run.id
        )
        if (
          command?.action !== "runMacro" ||
          command.macroName !== run.name ||
          command.chatId !== run.chatId
        ) {
          console.log(`macro run ${run.id} 沒有對應的執行指令，不推播`)
          continue
        }
        const message = `🎮 巨集「${run.name}」${describeRun({ ...run, error: run.error?.slice(0, 200) })}`
        const messages: messagingApi.Message[] = [
          { type: "text", text: message },
        ]
        // 截圖讀取失敗（例如已被生命週期規則刪除）時只送文字
        const image = run.imagePath
          ? await getStorageFile(run.imagePath).catch(() => undefined)
          : undefined
        if (image) {
          messages.push({
            type: "image",
            originalContentUrl: image.url,
            previewImageUrl: image.url,
          })
        }
        await new messagingApi.MessagingApiClient(
          getClientConfig(machine.channelId)
        ).pushMessage({ to: run.chatId, messages })
        await addHistory(machine.channelId, run.chatId, {
          message: `[你(${channelData.name})的巨集通知] ${message}`,
          userId: "ai",
          createdAt: getTime(),
        })
        count++
      } catch (error) {
        console.log(`notify macro run ${run.id} error:`, error)
      }
    }
  }
  return count
}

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
 * 附 VM 截圖的排程：截圖交給 AI 判斷，只在 AI 認為需要時推播（附截圖）
 * 截圖失敗（電腦沒回應、VM 沒在執行）連續發生時只通知第一次，恢復時再通知
 */
async function runVmSchedule(channelData: ChannelData, schedule: Schedule) {
  const col = `linebot/${channelData.channelId}/schedules`
  // 只執行一次的排程在執行前已刪除，不保存狀態
  const saveState = (state: Partial<Schedule>) =>
    scheduleIntervalMinutes(schedule) === 0
      ? Promise.resolve()
      : updateDocument(col, schedule.id, state)
  const client = new messagingApi.MessagingApiClient(
    getClientConfig(channelData.channelId)
  )
  const now = getTime()

  const shot = await captureScreenshot(channelData.channelId)
  if (!shot.ok) {
    if (!schedule.vmFailing) {
      const message = `🖥️ VM 截圖失敗：${shot.message}`
      await client.pushMessage({
        to: schedule.chatId,
        messages: [{ type: "text", text: message }],
      })
      await addHistory(channelData.channelId, schedule.chatId, {
        message: `[你(${channelData.name})的排程推播] ${message}`,
        userId: "ai",
        createdAt: now,
      })
    }
    await saveState({ vmFailing: true })
    return
  }

  const recovered = !!schedule.vmFailing
  const description = await describeImage(shot.data, "image/jpeg")
  const diff =
    schedule.vmSignature && schedule.vmCheckedAt
      ? signatureDiff(schedule.vmSignature, shot.signature)
      : undefined
  const diffText =
    diff !== undefined
      ? `與上次截圖（${formatLocalTime(schedule.vmCheckedAt!)}）相比，畫面差異 ${diff.toFixed(1)}%（0% 為完全相同；時鐘、游標等小變化約 1% 以內）`
      : "沒有上次的截圖可以比較"
  const result = await chat(
    channelData,
    `【排程任務】這是${schedule.displayName || "群組成員"}先前請你安排的 VM 監看排程，現在時間到了，請執行：${schedule.task}\n\n【VM 截圖】${formatLocalTime(now)} 擷取「${shot.name}」的畫面\n畫面描述：${description || "無法取得"}\n${diffText}\n你上次的判斷：${schedule.vmVerdict || "無（第一次執行）"}`,
    "",
    "",
    { historyChatId: schedule.chatId, vmCheck: true }
  )
  if (!result) throw new Error("AI 呼叫失敗")

  await saveState({
    vmSignature: shot.signature,
    vmCheckedAt: now,
    vmVerdict: result.vmVerdict || "",
    vmFailing: false,
  })
  // AI 判斷不需通知時不推播，也不寫入對話紀錄；恢復連線時一定通知
  if (!result.notify && !recovered) return

  const message = result.notify ? result.message : ""
  const notes = recovered ? "🖥️ VM 截圖已恢復" : undefined
  await addHistory(channelData.channelId, schedule.chatId, {
    message: `[你(${channelData.name})的排程推播] ${[message, notes].filter(Boolean).join("\n")}（附 VM 截圖）`,
    userId: "ai",
    createdAt: getTime(),
  })
  const messages = message
    ? await buildMessages(channelData, message, "text", {
        notes,
        mood: result.mood,
      })
    : [{ type: "text", text: notes }]
  messages.push({
    type: "image",
    originalContentUrl: shot.url,
    previewImageUrl: shot.url,
  })
  await client.pushMessage({ to: schedule.chatId, messages })
}

/**
 * 交給 AI 執行排程任務，並推播結果到建立排程的聊天室
 */
async function runSchedule(channelData: ChannelData, schedule: Schedule) {
  if (schedule.vmScreenshot) return runVmSchedule(channelData, schedule)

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
    ...(result.quickReplies?.length && { quickReplies: result.quickReplies }),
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

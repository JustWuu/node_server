import { deleteField } from "firebase/firestore"
import { Machine, MachineAction, MachineCommand } from "@/types.js"
import {
  queryCollection,
  setDocument,
  updateDocument,
  signInBot,
  waitForDocument,
  getStorageFile,
} from "@/utils/useFirebase.js"
import { generateRandomString } from "@/utils/useRandom.js"
import { time as getTime, formatLocalTime } from "@/utils/useTime.js"

const ACTIONS: Record<string, MachineAction> = {
  狀態: "status",
  截圖: "screenshot",
}

// 小程式啟動時產生配對碼，超過時間需重新啟動取得新的
const PAIR_CODE_TTL_MS = 10 * 60 * 1000
// 等待電腦回報結果的時間（正常截圖只需幾秒）；小程式只執行 15 秒內的指令，逾時未接收的不會再執行
// 加上前後兩次 AI 呼叫仍需在 LINE 回覆 token 失效（約 1 分鐘）前完成
const COMMAND_TIMEOUT_MS = 20_000
// 小程式每分鐘更新 lastSeenAt，超過此時間視為離線，不下指令直接回報；正常關閉時 lastSeenAt 設為 0
const OFFLINE_AFTER_MS = 3 * 60 * 1000

/**
 * 以配對碼將電腦綁定到此 bot，原本綁定的電腦解除
 */
const pairMachine = async (channelId: string, code: string) => {
  const [machine]: Machine[] = await queryCollection(
    "machines",
    "pairCode",
    "==",
    code
  )
  if (!machine || Date.now() - (machine.pairCodeAt || 0) > PAIR_CODE_TTL_MS) {
    return "配對碼錯誤或已過期，請重新啟動電腦上的小程式取得新的配對碼"
  }
  const bound: Machine[] = await queryCollection(
    "machines",
    "channelId",
    "==",
    channelId
  )
  for (const other of bound) {
    if (other.machineId === machine.machineId) continue
    await updateDocument("machines", other.machineId, {
      channelId: deleteField(),
    })
  }
  await updateDocument("machines", machine.machineId, {
    channelId,
    pairCode: deleteField(),
    pairCodeAt: deleteField(),
  })
  return `已綁定電腦「${machine.name}」`
}

const noResponse = (machine: Machine) =>
  `電腦「${machine.name}」沒有回應（最後上線：${formatLocalTime(machine.lastSeenAt)}），請確認電腦開著且小程式正在執行`

/**
 * 寫入指令並等待綁定的電腦完成，失敗時回傳原因
 */
const sendCommand = async (
  channelId: string,
  action: MachineAction
): Promise<
  { ok: true; command: MachineCommand } | { ok: false; message: string }
> => {
  if (!(await signInBot())) {
    return {
      ok: false,
      message: "未設定 FB_BOT_EMAIL、FB_BOT_PASSWORD，無法操控電腦",
    }
  }
  const [machine]: Machine[] = await queryCollection(
    "machines",
    "channelId",
    "==",
    channelId
  )
  if (!machine) {
    return {
      ok: false,
      message: "尚未綁定電腦，請在電腦上啟動小程式，再傳「綁定電腦 配對碼」",
    }
  }
  if (!machine.lastSeenAt) {
    return {
      ok: false,
      message: `電腦「${machine.name}」的小程式已關閉，請在電腦上重新執行`,
    }
  }
  if (Date.now() - machine.lastSeenAt > OFFLINE_AFTER_MS) {
    return { ok: false, message: noResponse(machine) }
  }

  const col = `machines/${machine.machineId}/commands`
  const command: MachineCommand = {
    id: generateRandomString(12),
    action,
    status: "pending",
    createdAt: getTime(),
  }
  await setDocument(col, command.id, command)

  const result: MachineCommand | undefined = await waitForDocument(
    col,
    command.id,
    (data) => data.status === "done" || data.status === "failed",
    COMMAND_TIMEOUT_MS
  )
  if (result?.status === "done") return { ok: true, command: result }
  if (result?.status === "failed") {
    return { ok: false, message: result.result || "執行失敗" }
  }
  if (result?.status === "running") {
    return {
      ok: false,
      message: `電腦「${machine.name}」已開始執行，但 ${COMMAND_TIMEOUT_MS / 1000} 秒內沒有完成`,
    }
  }
  return { ok: false, message: noResponse(machine) }
}

/**
 * 擷取綁定 VM 的畫面，回傳電腦名稱、圖片內容、下載網址與縮圖灰階值
 */
export async function captureScreenshot(
  channelId: string
): Promise<
  | { ok: true; name: string; data: Buffer; url: string; signature: string }
  | { ok: false; message: string }
> {
  try {
    const sent = await sendCommand(channelId, "screenshot")
    if (!sent.ok) return sent
    const { command } = sent
    if (!command.imagePath || !command.signature) {
      return { ok: false, message: "電腦沒有回傳截圖" }
    }
    const file = await getStorageFile(command.imagePath)
    // 截圖時 result 為電腦名稱
    return {
      ok: true,
      name: command.result || "VM",
      signature: command.signature,
      ...file,
    }
  } catch (error) {
    console.log("captureScreenshot error:", error)
    return { ok: false, message: `截圖失敗：${error}` }
  }
}

/**
 * 兩張截圖縮圖灰階值的平均差異（%），0 為完全相同；格式不符時回傳 undefined
 */
export function signatureDiff(a: string, b: string): number | undefined {
  const x = Buffer.from(a, "base64")
  const y = Buffer.from(b, "base64")
  if (x.length === 0 || x.length !== y.length) return undefined
  let sum = 0
  for (let i = 0; i < x.length; i++) sum += Math.abs(x[i]! - y[i]!)
  return (sum / x.length / 255) * 100
}

/**
 * 處理管理員的電腦指令，不是電腦指令時回傳 undefined；截圖時附上圖片網址
 * 「綁定電腦 123456」、「VM 狀態」、「VM 截圖」
 */
export async function handleMachineCommand(
  channelId: string,
  text: string
): Promise<{ text: string; imageUrl?: string } | undefined> {
  const pair = text.trim().match(/^綁定電腦\s*(\d{6})$/)
  const vm = text.trim().match(/^VM\s*(狀態|截圖)$/i)
  if (!pair && !vm) return undefined

  try {
    if (pair) {
      if (!(await signInBot())) {
        return { text: "未設定 FB_BOT_EMAIL、FB_BOT_PASSWORD，無法操控電腦" }
      }
      return { text: await pairMachine(channelId, pair[1]!) }
    }
    const action = ACTIONS[vm![1]!]!
    if (action === "screenshot") {
      const shot = await captureScreenshot(channelId)
      if (!shot.ok) return { text: shot.message }
      return {
        text: `🖥️「${shot.name}」${formatLocalTime(getTime(), "HH:mm")} 的畫面`,
        imageUrl: shot.url,
      }
    }
    const sent = await sendCommand(channelId, action)
    return { text: sent.ok ? sent.command.result || "完成" : sent.message }
  } catch (error) {
    console.log("handleMachineCommand error:", error)
    return { text: `電腦指令失敗：${error}` }
  }
}

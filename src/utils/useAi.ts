/**
 * OpenAI 與 Gemini 共用的 AI 入口：依 AI_PROVIDER 分流至 useOpenai / useGemini，
 * 並統一處理重試；各 provider 的檔案只負責單次 API 呼叫
 */
import {
  ChannelData,
  MemoryAction,
  ReplyMessage,
  ChatMember,
  Schedule,
  ScheduleAction,
  SettingChange,
} from "@/types.js"
import {
  getCollection,
  getDocument,
  mergeDocument,
  addDocument,
  updateDocument,
  deleteDocument,
  queryCollection,
} from "@/utils/useFirebase.js"
import {
  time as getTime,
  date,
  parseLocalTime,
  formatLocalTime,
  nearestHourTable,
} from "@/utils/useTime.js"
import {
  geminiJsonResponse,
  geminiMediaText,
  geminiNearbyPlaces,
  geminiSpeech,
} from "@/utils/useGemini.js"
import { Meme } from "@/utils/useMemes.js"
import { readHistory } from "@/utils/useHistory.js"
import {
  getUserAnalyses,
  pickRelatedUsers,
  saveUserAnalysis,
} from "@/utils/useUsers.js"
import {
  openaiJsonResponse,
  openaiImageText,
  openaiTranscribe,
  openaiImage,
  openaiSpeech,
} from "@/utils/useOpenai.js"

const aiProvider = process.env.AI_PROVIDER || "openai"
if (aiProvider !== "openai" && aiProvider !== "gemini") {
  throw new Error(`AI_PROVIDER 只支援 openai 或 gemini，目前為：${aiProvider}`)
}
if (aiProvider === "gemini") {
  const missing = ["GEMINI_API_KEY", "CHAT_MODEL", "REPLY_CHECK_MODEL"].filter(
    (key) => !process.env[key]
  )
  if (missing.length > 0) {
    throw new Error(`AI_PROVIDER=gemini 需要設定：${missing.join(", ")}`)
  }
}

/**
 * 暫時性錯誤：模型過載、限流、伺服器錯誤、逾時，重試可能成功
 */
function isRetryableError(error: unknown): boolean {
  const { status, name, message } = (error || {}) as {
    status?: number
    name?: string
    message?: string
  }
  return (
    [429, 500, 502, 503, 504].includes(status ?? 0) ||
    /timeout|timed out/i.test(`${name} ${message}`)
  )
}

/**
 * 暫時性錯誤時重試，其他錯誤直接拋出
 * 有設定 FALLBACK_MODELS（逗號分隔）時依序改用備用模型立即重試（模型過載時同一模型短時間內多半仍過載），
 * 否則等 1 秒以同一模型重試一次
 */
async function withRetry<T>(
  model: string,
  fn: (model: string) => Promise<T>
): Promise<T> {
  const fallbacks = [
    ...new Set(
      (process.env.FALLBACK_MODELS || "")
        .split(",")
        .map((m) => m.trim())
        .filter((m) => m && m !== model)
    ),
  ]
  // 沒有備用模型時以同一模型重試一次
  const models = fallbacks.length > 0 ? [model, ...fallbacks] : [model, model]

  let lastError: unknown
  for (const [i, current] of models.entries()) {
    if (i > 0) {
      console.log(
        `AI 呼叫失敗（${models[i - 1]}），改用 ${current} 重試：`,
        (lastError as Error).message
      )
      if (current === models[i - 1]) {
        await new Promise((resolve) => setTimeout(resolve, 1000))
      }
    }
    try {
      return await fn(current)
    } catch (error) {
      if (!isRetryableError(error)) throw error
      lastError = error
    }
  }
  throw lastError
}

/**
 * 依 AI_PROVIDER 產生符合 schema 的 JSON 字串
 */
async function createJsonResponse(params: {
  model: string
  instructions: string
  input: Array<{ role: "user" | "assistant"; content: string }>
  name: string
  schema: { [key: string]: unknown }
  webSearch?: boolean
  // 僅 Gemini 使用，OpenAI 無對應設定
  safetySettings?: ChannelData["safetySettings"]
}): Promise<{ text?: string; searches: string[] }> {
  return withRetry(params.model, (model) =>
    aiProvider === "gemini"
      ? geminiJsonResponse({ ...params, model })
      : openaiJsonResponse({ ...params, model })
  )
}

/**
 * 對話紀錄加上說話者，讓 AI 分清楚群組中誰說了什麼；名字以「」包住，避免特殊符號的名字與內容混淆
 * 舊紀錄沒有 displayName，AI 自己的回覆已以 [你(名字)的回覆] 開頭
 */
const formatHistory = (doc: { message: string; displayName?: string }) =>
  doc.displayName ? `「${doc.displayName}」：${doc.message}` : doc.message

// 同一聊天室同時處理多則訊息時，較晚的訊息可能已寫入；多讀幾筆，排除後仍有 memory 筆
const HISTORY_EXTRA = 10

/**
 * 讀取對話紀錄（由舊到新）
 * 提供 until 時只保留此時間之前的紀錄：避免回覆某則訊息時看到之後才發生的對話，
 * 例如回覆凱文時看到彥棋後來說的話而回錯內容；也一併排除該則訊息本身
 */
async function getHistory(
  channelData: ChannelData,
  chatId: string,
  until?: number
): Promise<Array<{ message: string; userId?: string; displayName?: string }>> {
  // 一律多讀 HISTORY_EXTRA 筆，讓有無 until 的呼叫共用同一份快取，避免筆數不同而重新載入
  const docs = await readHistory(
    channelData.channelId,
    chatId,
    channelData.memory + HISTORY_EXTRA
  )
  // 讀出來是由新到舊，取需要的筆數後反轉成由舊到新，否則 AI 會搞錯對話先後與說話者
  return docs
    .filter((doc) => !until || doc.createdAt < until)
    .slice(0, channelData.memory)
    .reverse()
}

/**
 * 訊息是否為點選 AI 上一則回覆的快速回覆：點按鈕送出的是一般文字，與 AI 給的選項完全相同
 * 由程式比對，點了按鈕卻不回會很奇怪，不交給 AI 判斷
 */
export async function isQuickReplyAnswer(
  channelData: ChannelData,
  chatId: string,
  text: string,
  until: number
): Promise<boolean> {
  // 與 getHistory 相同筆數，共用同一份快取
  const docs = await readHistory(
    channelData.channelId,
    chatId,
    channelData.memory + HISTORY_EXTRA
  )
  const lastAiReply = docs.find(
    (doc) => doc.userId === "ai" && doc.createdAt < until
  )
  return !!lastAiReply?.quickReplies?.includes(text.trim())
}

// AI 常以為說完「馬上幫你查」之後還能再做事，實際上每次回覆只呼叫一次
const ONE_SHOT_RULE =
  "你每次只有這一次回覆的機會，回覆之後不會再有任何後續動作，沒有「等一下再做」的能力（系統另外說明會再請你回覆一次的情況除外）。需要查資料時，一定要在這次直接上網搜尋並回答查到的結果，不可以只說會去查。不可以聲稱做了系統沒有提供的動作（例如傳訊息到其他群組）；做不到就直接說做不到。"
// 回覆中答應要去查的說法，例如「馬上幫你查」「我去查查看」「搜尋一下」
const SEARCH_PROMISE =
  /(馬上|立刻|這就|現在就?|等等|等一下|稍等|我來|我去|幫你|替你)(去)?(查|搜|找找)|(查|搜尋?)(一下|看看|查看)/

// 圖片描述、語音轉寫都用便宜的判斷模型
const mediaModel = () => process.env.REPLY_CHECK_MODEL || "gpt-4.1-nano"

/**
 * 將圖片轉成文字描述，寫入 history 供後續判斷與對話使用
 */
export async function describeImage(
  data: Buffer,
  mimeType: string
): Promise<string | undefined> {
  // 先辨識出處並上網查證：之後回答的 AI 只看得到這段文字，看不到圖片本身
  const prompt = `請用繁體中文說明這張圖片，依序輸出：
1. 來源：圖片出自的作品（遊戲、動畫、漫畫、電影等）、角色或人物、地點、品牌；可上網搜尋圖中的文字或特徵來查證，不確定時寫出最可能的候選並註明不確定，完全無法判斷則寫「無法判斷」。
2. 畫面：描述圖片內容。
3. 文字：完整寫出圖中的文字（包括遊戲介面、對話框、招牌），沒有則省略。
只輸出結果本身。`
  return withRetry(mediaModel(), (model) =>
    aiProvider === "gemini"
      ? geminiMediaText({
          model,
          prompt,
          data,
          mimeType,
          kind: "image",
          webSearch: true,
        })
      : openaiImageText({ model, prompt, data, mimeType, webSearch: true })
  )
}

/**
 * 查詢位置附近的真實地點（僅 Gemini：以 Google 地圖工具查詢），寫入 history 供對話挑選推薦
 * OpenAI 沒有地圖工具，回傳 undefined，由對話時上網搜尋
 */
export async function describeNearbyPlaces(
  latitude: number,
  longitude: number,
  place: string
): Promise<string | undefined> {
  if (aiProvider !== "gemini") return undefined
  const prompt = `用 Google 地圖查詢這個位置（${place}）附近步行約 10 分鐘內的地點，涵蓋餐廳、咖啡廳、景點、停車場、便利商店等不同類型，共約 15 個。每個地點一行，格式：名稱｜類型｜地址｜評分與特色。只輸出清單。`
  return withRetry(mediaModel(), (model) =>
    geminiNearbyPlaces({ model, prompt, latitude, longitude })
  )
}

/**
 * 將語音轉成逐字稿
 */
// 語音回覆的預設語氣；各 bot 以 voiceStyle、singStyle 設定符合角色的語氣
const SPEECH_STYLE = "台灣口音，自然、清楚、有感情的語氣"
// 被要求唱歌時的預設語氣；語音模型無法真的唱，實測「用唱歌的方式、帶著旋律…不要用念的」最接近帶旋律的唱法
const SING_STYLE = "台灣口音，用唱歌的方式、帶著旋律把歌詞唱出來，不要用念的"
const OPENAI_VOICES = [
  "alloy",
  "ash",
  "ballad",
  "coral",
  "echo",
  "sage",
  "shimmer",
  "verse",
  "marin",
  "cedar",
]

/**
 * 文字轉語音（mp3），供 LINE 語音訊息使用
 * voice 為機器人設定的聲音；不是該 provider 的聲音時改用預設（Gemini：Zephyr，OpenAI：coral）
 * FALLBACK_MODELS 為對話模型不能用來產生語音，暫時性錯誤時以同一模型重試一次
 * sing 為 true 時以唱歌的語氣產生；語氣取自 bot 的 voiceStyle、singStyle，未設定時用預設
 */
export async function textToSpeech(
  text: string,
  voice: string,
  sing = false,
  channelData?: Pick<ChannelData, "voiceStyle" | "singStyle">
): Promise<Buffer> {
  const style = sing
    ? channelData?.singStyle || SING_STYLE
    : channelData?.voiceStyle || SPEECH_STYLE
  const call = () =>
    aiProvider === "gemini"
      ? geminiSpeech({
          model: process.env.TTS_MODEL || "gemini-3.8-flash-lite-tts",
          text,
          // Gemini 聲音名稱為單一英文字（例如 Zephyr），舊的 Azure 名稱（zh-TW-xxxNeural）不適用
          voice: /^[A-Za-z]+$/.test(voice) ? voice : "Zephyr",
          style,
        })
      : openaiSpeech({
          model: process.env.TTS_MODEL || "gpt-4o-mini-tts",
          text,
          voice: OPENAI_VOICES.includes(voice) ? voice : "coral",
          style,
        })
  try {
    return await call()
  } catch (error) {
    if (!isRetryableError(error)) throw error
    console.log("語音產生失敗，1 秒後重試：", (error as Error).message)
    await new Promise((resolve) => setTimeout(resolve, 1000))
    return call()
  }
}

export async function transcribeAudio(
  data: Buffer,
  mimeType: string
): Promise<string | undefined> {
  // OpenAI 轉寫固定使用專用模型，不套用 model 參數
  const text = await withRetry(mediaModel(), (model) =>
    aiProvider === "gemini"
      ? geminiMediaText({
          model,
          prompt: "請將這段語音逐字轉寫成文字，只輸出轉寫內容。",
          kind: "audio",
          data,
          mimeType,
        })
      : openaiTranscribe(data, mimeType)
  )
  // 轉寫結果的中文字之間可能有空格（實測 Gemini 會輸出「豆 花」），會導致叫名字比對不到
  return text?.replace(/(?<=[一-鿿])\s+(?=[一-鿿])/g, "").trim()
}

const safetyThresholds = [
  "block_low_and_above",
  "block_medium_and_above",
  "block_only_high",
  "block_none",
  "off",
]

/**
 * 管理員可透過 AI 修改的設定，key 為 Firestore 欄位路徑
 * 值為允許的選項陣列，或 "string" / "number" / "boolean" 代表型別
 */
const settingOptions: Record<
  string,
  string[] | "string" | "number" | "boolean"
> = {
  name: "string",
  memory: "number",
  // 切到 [Debug] 後 AI 不會再被呼叫，只能用 Debug End 指令切回
  mod: ["[Product]", "[Debug]"],
  voice: "string",
  voiceStyle: "string",
  singStyle: "string",
  systemContent: "string",
  image: "boolean",
  memeImages: "boolean",
  chatModel: "string",
  dallModel: ["dall-e-2", "dall-e-3"],
  dallSize: ["256x256", "512x512", "1024x1024", "1792x1024", "1024x1792"],
  dallQuality: ["standard", "hd"],
  "safetySettings.harassment": safetyThresholds,
  "safetySettings.hate_speech": safetyThresholds,
  "safetySettings.sexually_explicit": safetyThresholds,
  "safetySettings.dangerous_content": safetyThresholds,
}

// 各設定的用途，提供給 AI 判斷管理員要改的是哪一個（只看欄位名稱容易誤判，例如把梗圖開關當成 image）
const settingDescriptions: Record<string, string> = {
  name: "機器人名字，訊息中出現時一定回覆",
  memory: "參考最近幾筆對話紀錄",
  mod: "[Debug] 暫停回覆，[Product] 正常運作",
  voice:
    "語音回覆的聲音名稱（Gemini 例如 Zephyr、Kore、Leda；OpenAI 例如 coral、nova）",
  voiceStyle:
    "語音回覆的語氣描述，交給語音模型照著唸（例如：台灣口音的十幾歲妹妹，音調偏高、聲音甜美）",
  singStyle:
    "被要求唱歌時的語氣描述，需包含「用唱歌的方式、帶著旋律把歌詞唱出來，不要用念的」",
  systemContent: "人格設定",
  image: "是否允許以 DALL-E 產生全新的圖片（僅 OpenAI 模式有效）",
  memeImages: "是否允許以 MyGO、Ave Mujica 動畫截圖梗圖回覆（梗圖功能）",
  chatModel: "OpenAI 對話模型（設定 CHAT_MODEL 環境變數時無效）",
  dallModel: "DALL-E 產圖模型",
  dallSize: "DALL-E 產圖尺寸",
  dallQuality: "DALL-E 產圖品質",
  "safetySettings.harassment": "Gemini 騷擾內容過濾門檻",
  "safetySettings.hate_speech": "Gemini 仇恨言論過濾門檻",
  "safetySettings.sexually_explicit": "Gemini 色情內容過濾門檻",
  "safetySettings.dangerous_content": "Gemini 危險內容過濾門檻",
}

/**
 * 將 AI 給的字串值轉成設定值，不合法則回傳 undefined
 */
function parseSettingValue(
  key: string,
  value: string
): string | number | boolean | undefined {
  const option = settingOptions[key]
  if (!option) return undefined
  if (Array.isArray(option)) return option.includes(value) ? value : undefined
  if (option === "number") {
    const num = Number(value)
    return Number.isInteger(num) && num > 0 ? num : undefined
  }
  if (option === "boolean") {
    return value === "true" ? true : value === "false" ? false : undefined
  }
  return value
}

async function processSettings(
  channelData: ChannelData,
  settings: SettingChange[],
  userId: string,
  displayName: string,
  message: string
): Promise<void> {
  for (const setting of settings) {
    const value = parseSettingValue(setting.key, setting.value)
    if (value === undefined) {
      console.log(
        `processSettings 不合法的設定：${setting.key}=${setting.value}`
      )
      continue
    }
    const before = setting.key
      .split(".")
      .reduce<unknown>(
        (obj, k) => (obj as Record<string, unknown> | undefined)?.[k],
        channelData
      )
    try {
      await updateDocument("linebot", channelData.channelId, {
        [setting.key]: value,
      })
      await addDocument(`linebot/${channelData.channelId}/systemLogs`, {
        key: setting.key,
        before: before ?? null,
        after: value,
        reason: setting.reason,
        userId,
        displayName,
        message,
        createdAt: getTime(),
      })
    } catch (error) {
      console.log(`processSettings ${setting.key} error:`, error)
    }
  }
}

// 排程檢查間隔（Cloud Scheduler 每 5 分鐘），重複間隔不可小於此值
export const MIN_INTERVAL_MINUTES = 5

/**
 * 排程的重複間隔（分鐘），相容 intervalMinutes 推出前以 repeat 建立的排程
 */
export function scheduleIntervalMinutes(schedule: Schedule): number {
  if (schedule.intervalMinutes !== undefined) return schedule.intervalMinutes
  return { none: 0, daily: 1440, weekly: 10080 }[schedule.repeat ?? "none"]
}

const formatInterval = (minutes: number) => {
  if (minutes === 0) return "一次"
  if (minutes % 10080 === 0) return `每 ${minutes / 10080} 週`
  if (minutes % 1440 === 0) return `每 ${minutes / 1440} 天`
  if (minutes % 60 === 0) return `每 ${minutes / 60} 小時`
  return `每 ${minutes} 分鐘`
}

// 系統標記：附在回覆最後一行，讓人確認排程實際結果
const scheduleNote = (
  text: string,
  task: string,
  runAt?: number,
  intervalMinutes = 0
) => {
  const time = runAt ? formatLocalTime(runAt, "MM/DD HH:mm") : ""
  const when = !runAt
    ? ""
    : intervalMinutes === 0
      ? `${time}，`
      : `${time} 起${formatInterval(intervalMinutes)}，`
  return `⏰ ${text}：${when}${task}`
}

/**
 * 此聊天室的排程，提供給 AI 查看或刪除
 */
async function getSchedulesText(
  channelId: string,
  chatId: string
): Promise<string> {
  const schedules: Schedule[] = await queryCollection(
    `linebot/${channelId}/schedules`,
    "chatId",
    "==",
    chatId
  )
  return schedules
    .map(
      (s) =>
        `[id:${s.id}] ${formatLocalTime(s.runAt)}（${formatInterval(scheduleIntervalMinutes(s))}）${s.task}${s.vmScreenshot ? "（附 VM 截圖）" : ""}`
    )
    .join("\n")
}

// 每個聊天室的排程上限，避免被大量建立
const MAX_SCHEDULES_PER_CHAT = 20

/**
 * 處理 AI 的排程增刪，回傳附在回覆最後的系統標記
 */
async function processSchedules(
  channelId: string,
  chatId: string,
  actions: ScheduleAction[],
  userId: string,
  displayName: string,
  message: string
): Promise<string[]> {
  const col = `linebot/${channelId}/schedules`
  const existing: Schedule[] = await queryCollection(
    col,
    "chatId",
    "==",
    chatId
  )
  let count = existing.length
  const notes: string[] = []
  // 附 VM 截圖的排程會把 VM 畫面推播到聊天室，只有管理員可以建立、刪除
  const isAdmin = !!userId && userId === process.env.ADMIN_UID
  // 與設定修改相同，增刪排程皆寫入 systemLogs 以便追查
  const log = (key: string, before: unknown, after: unknown) =>
    addDocument(`linebot/${channelId}/systemLogs`, {
      key,
      before: before ?? null,
      after: after ?? null,
      reason: "",
      userId,
      displayName,
      message,
      createdAt: getTime(),
    })

  for (const action of actions) {
    try {
      if (action.action === "add") {
        const runAt = parseLocalTime(action.runAt)
        const intervalMinutes = action.intervalMinutes
        if (!action.task || !runAt) {
          console.log(
            `processSchedules 不合法的排程：${JSON.stringify(action)}`
          )
          continue
        }
        if (runAt <= Date.now()) {
          notes.push(scheduleNote("排程未建立（時間已過）", action.task))
          continue
        }
        if (
          !Number.isInteger(intervalMinutes) ||
          (intervalMinutes !== 0 && intervalMinutes < MIN_INTERVAL_MINUTES)
        ) {
          notes.push(
            scheduleNote(
              `排程未建立（間隔需至少 ${MIN_INTERVAL_MINUTES} 分鐘）`,
              action.task
            )
          )
          continue
        }
        // 同一則請求被重複送出時，避免建立相同的排程
        const duplicate = existing.some(
          (s) =>
            s.task === action.task &&
            s.runAt === runAt &&
            scheduleIntervalMinutes(s) === intervalMinutes
        )
        if (duplicate) {
          notes.push(
            scheduleNote("已有相同排程", action.task, runAt, intervalMinutes)
          )
          continue
        }
        if (count >= MAX_SCHEDULES_PER_CHAT) {
          notes.push(
            scheduleNote(
              `排程未建立（已達 ${MAX_SCHEDULES_PER_CHAT} 個上限）`,
              action.task
            )
          )
          continue
        }
        const vmScreenshot = isAdmin && !!action.vmScreenshot
        const schedule = {
          chatId,
          task: action.task,
          runAt,
          intervalMinutes,
          userId,
          displayName,
          createdAt: getTime(),
          ...(vmScreenshot && { vmScreenshot }),
        }
        await addDocument(col, schedule)
        await log("schedule:add", null, schedule)
        existing.push(schedule as Schedule)
        count++
        notes.push(
          scheduleNote(
            vmScreenshot ? "已排程（附 VM 截圖）" : "已排程",
            action.task,
            runAt,
            intervalMinutes
          )
        )
      } else if (action.action === "delete") {
        // 只能刪除同一個聊天室的排程
        const schedule: Schedule | undefined = await getDocument(col, action.id)
        if (schedule?.chatId === chatId) {
          if (schedule.vmScreenshot && !isAdmin) {
            notes.push(
              scheduleNote("排程未取消（只有管理員可以取消）", schedule.task)
            )
            continue
          }
          await deleteDocument(col, action.id)
          await log("schedule:delete", schedule, null)
          count--
          notes.push(scheduleNote("已取消排程", schedule.task))
        }
      }
    } catch (error) {
      console.log(`processSchedules ${action.action} error:`, error)
    }
  }
  return notes
}

export async function chat(
  channelData: ChannelData,
  message: string,
  userId: string = "",
  displayName: string = "",
  // chatId：目前聊天室，提供時 AI 可查看與建立此聊天室的排程；執行排程時不提供，避免排程再建立排程
  // members：群組成員，提供時 AI 可透過 directMessages 私訊其中的成員
  // mutedUntil：此聊天室被要求安靜到何時；hint：本次回覆的額外指示（例如安靜結束後小心詢問）
  // historyChatId：讀取哪個聊天室的對話紀錄，未提供時用 chatId（執行排程時不帶 chatId 但仍需該聊天室的對話紀錄）
  options: {
    chatId?: string
    historyChatId?: string
    members?: ChatMember[]
    // 此群組記錄的成員綽號（userId → 綽號），用來找出被談論的人
    aliases?: Record<string, string[]>
    mutedUntil?: number
    hint?: string
    // 是否允許這次以梗圖回覆（設定開啟且不在冷卻中）
    allowMeme?: boolean
    // 本則訊息的 LINE 傳送時間，對話紀錄只取此時間之前
    until?: number
    // 執行附 VM 截圖的排程：AI 另外回傳是否推播（notify）與畫面狀態的判斷（vmVerdict）
    vmCheck?: boolean
    // 管理員提到巨集時讀取的巨集清單與紀錄：提供時 AI 可回傳 runMacro、stopMacro
    macroInfo?: string
    // 網頁 Live2D 可播放的動作（名稱 → 說明）：提供時 AI 可回傳 motion
    motions?: Record<string, string>
    // 網頁沒有所在群組：以所有認識的人比對被提到的人（只用來帶入分析，不開放私訊）
    knownUsers?: { members: ChatMember[]; aliases: Record<string, string[]> }
    // 網頁管理員可查詢紀錄的群組名稱：提供時 AI 可回傳 readChat
    chatNames?: string[]
  } = {}
): Promise<ReplyMessage | undefined> {
  const time = date()
  const memoriesText = await getMemories(channelData.channelId)
  const {
    chatId,
    members = [],
    aliases = {},
    mutedUntil,
    hint,
    allowMeme,
    until,
    vmCheck,
    macroInfo,
    motions,
    knownUsers,
    chatNames,
  } = options
  const memeText = allowMeme
    ? "\n\n你可以改用 MyGO、Ave Mujica 的動畫截圖梗圖回覆（只送圖、不送文字）：你想說的話很適合用某句動畫台詞表達、或用梗圖回應更生動有趣時就可以用；有人要求你傳梗圖、圖片或某句台詞時一定要用；一般問答、查資料或需要完整說明時不要用。要用時在 memeKeywords 填 1～3 個想表達的台詞或關鍵詞（例如「已經結束了」「為什麼」「好耶」；對方指定台詞時填該台詞原文；沒有指定時依對話情境填想表達的情緒或台詞，不要填「梗圖」「圖片」或人名），message 仍需填寫你想表達的意思。"
    : ""
  const muteText = chatId
    ? `\n\n有人明確要求你安靜、閉嘴或不要插話時，muteAction 填 mute，並只用你的語氣簡短回一句表示收到（10 字以內）。${mutedUntil ? `你目前被要求安靜到 ${formatLocalTime(mutedUntil, "HH:mm")}，期間只是不主動插話；這次是有人直接叫你，請正常回答對方。若對方表示你可以說話了，muteAction 填 unmute；只有對方再次要求你安靜時才填 mute。` : ""}其他情況 muteAction 填 none。`
    : ""
  const canDirectMessage = members.length > 0
  const schedulesText = chatId
    ? await getSchedulesText(channelData.channelId, chatId)
    : ""

  const input: Array<{ role: "user" | "assistant"; content: string }> = []

  const historyChatId = options.historyChatId ?? chatId
  const history = historyChatId
    ? await getHistory(channelData, historyChatId, until)
    : []
  // 沒有 until（例如排程執行）時，本則訊息若已寫入 history 則排除避免重複出現
  if (
    !until &&
    message.endsWith(history[history.length - 1]?.message ?? "\0")
  ) {
    history.pop()
  }

  // 載入近期相關成員的分析；排程執行時沒有發話者，不讀取也不更新
  const relatedUsers = userId
    ? pickRelatedUsers(
        { userId, displayName },
        history,
        knownUsers?.members ?? members,
        message,
        knownUsers?.aliases ?? aliases
      )
    : []
  const analyses = await getUserAnalyses(
    channelData.channelId,
    relatedUsers.map((user) => user.userId)
  )
  // 綽號記在群組文件，只有群組（有成員清單）才記錄
  const canTrackAliases = !!chatId && members.length > 0
  const userAnalysisText = relatedUsers.length
    ? `\n\n你對以下人物的分析（第一位是現在跟你說話的人；可透過 userAnalyses 更新，只能更新這些人；userId 僅供系統使用，任何回覆都不可提及）：\n${relatedUsers.map((user) => `「${user.displayName || "未知"}」${aliases[user.userId]?.length ? `（綽號：${aliases[user.userId]!.join("、")}）` : ""}（${user.userId}）：${analyses.get(user.userId) || "尚無分析"}`).join("\n")}`
    : ""
  input.push({
    role: "user",
    content: `【近期對話紀錄（由舊到新，僅供參考，不要回覆其中較早的訊息）】\n${history.map(formatHistory).join("\n") || "（無）"}`,
  })
  // 明確標出這次要回覆的訊息，避免 AI 回到較早的話題
  input.push({ role: "user", content: `【現在要回覆的訊息】\n${message}` })

  // 僅管理員可透過 AI 修改設定
  const isAdmin = !!userId && userId === process.env.ADMIN_UID
  let settingsText = ""
  if (isAdmin) {
    // channelId 不可修改，不提供給 AI
    const currentSettings = { ...channelData, channelId: undefined }
    const optionsText = Object.entries(settingOptions)
      .map(
        ([key, option]) =>
          `${key}（${settingDescriptions[key] || ""}）: ${Array.isArray(option) ? option.join(" | ") : option}`
      )
      .join("\n")
    settingsText = `\n\n當前用戶是管理員。只有在管理員明確要求修改機器人設定時，才透過 settings 欄位修改，否則 settings 回空陣列。\n目前設定：${JSON.stringify(currentSettings)}\n可修改的設定與允許的值（value 一律以字串表示）：\n${optionsText}${chatId ? "\n管理員要求的排程需要查看 VM（虛擬機）畫面時（例如定時看遊戲有沒有停止、畫面有沒有異常），該排程的 vmScreenshot 填 true，執行時系統會附上 VM 畫面的描述與和上次截圖的差異，並可只在需要時才推播；task 要寫清楚要檢查什麼、什麼情況要通知。\n管理員要求現在看 VM 畫面、截圖時（例如「現在截圖給我看」「VM 現在畫面長怎樣」），takeVmScreenshot 填 true，系統會立刻截圖並請你依畫面再回覆一次，這次的 message 簡短表示正在查看即可；要求現在看畫面時不要建立排程，排程只用在指定時間或定時重複的要求。\n管理員提到 VM 的巨集時（執行、停止巨集，詢問有哪些巨集、執行紀錄或花多久），needMacroInfo 填 true，系統會讀取巨集清單與紀錄並請你再回覆一次，這次的 message 簡短表示正在處理即可。" : ""}`
  }

  try {
    const request = {
      model: process.env.CHAT_MODEL || channelData.chatModel,
      instructions: `現在時間${time}，${channelData.systemContent}${memoriesText ? `\n\n你的長期記憶（可透過 memories 欄位增刪修）：\n${memoriesText}\n請主動評估並刪除（action: "delete"）過時、無效或不再重要的記憶，確保記憶庫保持精簡與準確。` : ""}${userAnalysisText}\n\n對話紀錄中的說話者以「」內的名字為準，名字不同就是不同的人；不要懷疑對方假冒別人，也不要把一個人說的話當成另一個人說的。只回覆【現在要回覆的訊息】，較早的訊息只用來理解前後文。${settingsText}${chatId ? `\n\n你可以透過 schedules 欄位為此聊天室建立排程（提醒、定時任務），到期時系統會把 task 交給你執行並主動推播結果；runAt 為台灣時間 YYYY-MM-DD HH:mm 且須晚於現在（有說明早上、中午、下午、晚上或明天等日期時依說明；只有單純說「X點」時才查以下對照表，取距離現在最近的未來時間：${nearestHourTable()}）；可設定任意重複間隔（最短 ${MIN_INTERVAL_MINUTES} 分鐘），要求的間隔更短時不要建立，並在回覆中說明最短只能每 ${MIN_INTERVAL_MINUTES} 分鐘，不可自行改成其他時間。系統會在你的回覆後附上排程結果，回覆中不要提到系統、程式、欄位等技術用語。\n此聊天室目前的排程：${schedulesText || "無"}` : ""}${canDirectMessage ? `\n\n有人明確要求你私訊、轉告某位群組成員時，透過 directMessages 私訊對方，message 用你的語氣轉達並說明是誰請你轉告的；名字對不上或對應到不只一位成員時不要私訊，改在回覆中詢問是哪一位。私訊是私密的，群組回覆不可透露私訊內容，只需簡短表示會轉告；系統會在你的回覆後附上私訊結果，回覆中不要自行宣稱已送達。userId 僅供系統使用，任何回覆都不可提及。\n群組成員（名字（綽號）：userId）：\n${members.map((m) => `${m.displayName}${aliases[m.userId]?.length ? `（${aliases[m.userId]!.join("、")}）` : ""}：${m.userId}`).join("\n")}` : ""}${muteText}${memeText}\n\n請以純文字回覆，禁止使用 Markdown 語法（例如 [文字](網址)）。若需提供網址，請直接呈現完整的 http(s) 連結，禁止在網址前後加上括號，並以換行或空格與文字分隔。${macroInfo !== undefined ? `\n\n【VM 巨集資料】\n${macroInfo}\n依對方的要求回答（例如列出巨集、說明執行紀錄或平均花多久）。要執行巨集時 runMacro 填清單中完全相同的名稱，對方的說法不同時選最接近的一個，對不上任何一個就不要執行，並列出可用的巨集；電腦不在線或已有巨集在執行時不要執行，並說明原因。要停止時 stopMacro 填 true。系統會在你的回覆後附上執行結果，回覆中不要自行宣稱已完成或已開始。` : ""}\n\n${ONE_SHOT_RULE}${hint ? `\n\n${hint}` : ""}`,
      input,
      webSearch: true,
      safetySettings: channelData.safetySettings,
      name: "schema",
      schema: {
        type: "object",
        properties: {
          type: {
            type: "string",
            description:
              "面對該提問的回覆，最好的呈現方式。audio 為用你的聲音說出 message：撒嬌、問候（早安、晚安）、簡短的情緒反應、對方傳語音給你、或想讓大家聽聽你的聲音時可以用；查資料、有網址、需要完整說明或超過 100 字的回覆用 text。",
            // Gemini 模式不支援產圖
            enum:
              aiProvider === "gemini"
                ? ["text", "audio"]
                : ["text", "audio", "image"],
          },
          message: {
            type: "string",
            description: "回覆的內容。",
          },
          severity: {
            type: "string",
            description:
              "該提問的嚴重程度，success:一般問答無需特別注意、help:無法完全解答或提問中帶有煩躁不滿，需人工處理、warn:該問答中含有個人隱私或稍微超出範圍，需注意、danger:問答內容嚴重超出範圍，需特別注意",
            enum: ["success", "help", "warn", "danger"],
          },
          memories: {
            type: "array",
            description: "需要記住/修改/刪除的長期記憶事項，沒有則回空陣列",
            items: {
              type: "object",
              properties: {
                action: {
                  type: "string",
                  enum: ["add", "update", "delete"],
                },
                id: {
                  type: "string",
                  description: "update/delete 時帶入記憶ID，add 時填空字串",
                },
                content: {
                  type: "string",
                  description: "記憶內容，delete 時填空字串",
                },
              },
              required: ["action", "id", "content"],
              additionalProperties: false,
            },
          },
          userAnalyses: {
            type: "array",
            description:
              "根據本次對話更新上述人物的分析（個性、偏好、互動模式、大家對他的描述等），不只發話者，大家談論到的人也可以更新；analysis 為更新後的完整分析（保留仍然正確的舊內容）；只填需要更新的人，沒有則回空陣列",
            items: {
              type: "object",
              properties: {
                userId: { type: "string" },
                analysis: { type: "string" },
              },
              required: ["userId", "analysis"],
              additionalProperties: false,
            },
          },
          ...(canTrackAliases && {
            aliases: {
              type: "array",
              description:
                "群組中有人用 LINE 名字以外的綽號、暱稱稱呼某位群組成員，或告訴你某個綽號是誰時，填此人在這個群組的所有綽號（含群組成員名單中既有的綽號，完整列表，最多 5 個；要刪除錯誤的綽號就不列入）；userId 填群組成員名單中的 userId；沒有變動則回空陣列",
              items: {
                type: "object",
                properties: {
                  userId: { type: "string" },
                  names: { type: "array", items: { type: "string" } },
                },
                required: ["userId", "names"],
                additionalProperties: false,
              },
            },
          }),
          mention: {
            type: "boolean",
            description:
              "群組中是否要 @ 提及發話者（會通知對方），僅在需要對方特別注意時使用，一般回覆為 false",
          },
          mood: {
            type: "string",
            enum: ["normal", "happy", "angry", "shy", "sad", "translator"],
            description:
              "你說這句話時的情緒，會顯示在你的名稱旁：happy 開心、angry 生氣、shy 害羞、sad 難過、translator 正在幫人翻譯；沒有特別情緒時填 normal",
          },
          quickReplies: {
            type: "array",
            description:
              "提供給用戶點選的快速回覆選項（每項 20 字以內，最多 4 項），對話有明顯的後續選擇或追問時（例如推薦、查詢結果、提問）就提供；用戶點選後會以用戶的身分送出這段文字給你，所以必須是用戶要對你說的話（例如「我想吃拉麵」「幫我查天氣」「再推薦一個」），不可以是你的口吻（例如「豆花推薦你吃拉麵」「要不要我幫你查？」）；不需要時回空陣列",
            items: { type: "string" },
          },
          cards: {
            type: "array",
            description:
              "回覆包含 2 筆以上可列舉的資訊時（例如搜尋到的新聞、店家、推薦、行程、商品）優先以卡片呈現，最多 5 張，message 則簡短帶出卡片內容；卡片只用來列資訊，不可用來傳圖片或梗圖；一般聊天回空陣列",
            items: {
              type: "object",
              properties: {
                title: { type: "string", description: "標題，20 字以內" },
                description: {
                  type: "string",
                  description: "簡短說明，60 字以內",
                },
                imageUrl: {
                  type: "string",
                  description:
                    "搜尋結果中實際存在的 https 圖片連結（jpg、png），不確定時填空字串，禁止自行編造",
                },
                address: {
                  type: "string",
                  description:
                    "卡片是店家、餐廳、景點等實際地點時填地址或所在區域（例如「台北市大安區忠孝東路四段」），其他卡片填空字串",
                },
              },
              required: ["title", "description", "imageUrl", "address"],
              additionalProperties: false,
            },
          },
          ...(chatId && {
            muteAction: {
              type: "string",
              enum: ["none", "mute", "unmute"],
              description:
                "mute：有人要求你安靜；unmute：你被要求安靜中，有人表示你可以說話了；其他為 none",
            },
          }),
          ...(allowMeme && {
            memeKeywords: {
              type: "array",
              description:
                "以梗圖回覆時要表達的 1～3 個台詞或關鍵詞，不用梗圖時回空陣列",
              items: { type: "string" },
            },
          }),
          ...(canDirectMessage && {
            directMessages: {
              type: "array",
              description:
                "有人明確要求私訊、轉告某位群組成員時才填寫，最多 3 則；沒有則回空陣列",
              items: {
                type: "object",
                properties: {
                  userId: {
                    type: "string",
                    description: "群組成員清單中對方的 userId",
                  },
                  message: {
                    type: "string",
                    description: "私訊內容，用你的語氣轉達並說明是誰請你轉告的",
                  },
                },
                required: ["userId", "message"],
                additionalProperties: false,
              },
            },
          }),
          ...(chatId && {
            schedules: {
              type: "array",
              description:
                "只有在有人明確要求提醒、定時或重複執行某件事時才新增，不可主動建立；明確要求取消時才刪除；此聊天室最多 20 個排程；沒有則回空陣列",
              items: {
                type: "object",
                properties: {
                  action: { type: "string", enum: ["add", "delete"] },
                  id: {
                    type: "string",
                    description: "delete 時帶入排程ID，add 時填空字串",
                  },
                  task: {
                    type: "string",
                    description:
                      "到期時要執行的任務，必須是獨立完整的指示，包含人名、事件、地點等所有必要資訊，不可使用「他」「那件事」「剛才」等依賴對話上下文的詞，例如「提醒小明去開會」「搜尋今天的重大新聞並整理給大家」；delete 時填空字串",
                  },
                  runAt: {
                    type: "string",
                    description:
                      "第一次執行時間，台灣時間 YYYY-MM-DD HH:mm，須晚於現在；上午或下午不明確時（例如「12點」「8點」）選距離現在最近的未來時間，晚上 12 點為隔天 00:00；delete 時填空字串",
                  },
                  intervalMinutes: {
                    type: "integer",
                    description: `重複間隔（分鐘），0 表示只執行一次，重複時最小 ${MIN_INTERVAL_MINUTES}；例如每 5 分鐘填 5、每小時 60、每天 1440、每週 10080；delete 時填 0`,
                  },
                  ...(isAdmin && {
                    vmScreenshot: {
                      type: "boolean",
                      description:
                        "執行時是否附上 VM 截圖（需要查看 VM 畫面的排程才填 true）；delete 時填 false",
                    },
                  }),
                },
                required: [
                  "action",
                  "id",
                  "task",
                  "runAt",
                  "intervalMinutes",
                  ...(isAdmin ? ["vmScreenshot"] : []),
                ],
                additionalProperties: false,
              },
            },
          }),
          ...(isAdmin &&
            chatId && {
              takeVmScreenshot: {
                type: "boolean",
                description:
                  "管理員要求現在查看 VM 畫面、截圖時填 true，其他情況 false",
              },
              needMacroInfo: {
                type: "boolean",
                description:
                  "管理員提到 VM 巨集（執行、停止、清單、紀錄）時填 true，其他情況 false",
              },
            }),
          ...(macroInfo !== undefined && {
            runMacro: {
              type: "string",
              description:
                "要執行的巨集名稱，必須完全等於巨集清單中的名稱；不執行時填空字串",
            },
            stopMacro: {
              type: "boolean",
              description: "要求停止執行中的巨集時填 true",
            },
          }),
          ...(chatNames && {
            readChat: {
              type: "string",
              enum: [...chatNames, ""],
              description:
                "管理員明確要求查看某個群組的對話紀錄（例如「看一下某某群在聊什麼」）時，填該群組的名稱，系統會讀取紀錄並請你再回覆一次，這次的 message 簡短表示正在查看即可；名稱對不上或沒有要求時填空字串，對不上時在回覆中詢問是哪一個群組",
            },
          }),
          ...(motions && {
            motion: {
              type: "string",
              enum: [...Object.keys(motions), ""],
              description: `你說這句話時角色要做的動作，配合語氣與內容挑選；沒有適合的動作時填空字串。可用的動作：${Object.entries(
                motions
              )
                .map(([name, description]) => `${name}（${description}）`)
                .join("、")}`,
            },
          }),
          ...(vmCheck && {
            notify: {
              type: "boolean",
              description:
                "這次是否要推播給聊天室；依任務要求判斷，沒有特別要求時只在畫面狀態和上次判斷不同時（例如剛停止、恢復正常）填 true",
            },
            vmVerdict: {
              type: "string",
              description:
                "這次對 VM 畫面狀態的判斷（30 字以內，例如「遊戲正常進行中」「遊戲畫面停住」「跳出錯誤視窗」），下次執行時會提供給你比較",
            },
          }),
          ...(isAdmin && {
            settings: {
              type: "array",
              description: "管理員明確要求修改的機器人設定，沒有則回空陣列",
              items: {
                type: "object",
                properties: {
                  key: {
                    type: "string",
                    enum: Object.keys(settingOptions),
                  },
                  value: {
                    type: "string",
                    description:
                      '新的值，數字如 "5"，布林值為 "true" 或 "false"',
                  },
                  reason: {
                    type: "string",
                    description: "修改原因",
                  },
                },
                required: ["key", "value", "reason"],
                additionalProperties: false,
              },
            },
          }),
        },
        required: [
          "type",
          "message",
          "severity",
          "memories",
          "userAnalyses",
          ...(canTrackAliases ? ["aliases"] : []),
          "mention",
          "mood",
          "quickReplies",
          "cards",
          ...(chatId ? ["muteAction"] : []),
          ...(allowMeme ? ["memeKeywords"] : []),
          ...(canDirectMessage ? ["directMessages"] : []),
          ...(chatId ? ["schedules"] : []),
          ...(isAdmin && chatId ? ["takeVmScreenshot", "needMacroInfo"] : []),
          ...(macroInfo !== undefined ? ["runMacro", "stopMacro"] : []),
          ...(chatNames ? ["readChat"] : []),
          ...(motions ? ["motion"] : []),
          ...(vmCheck ? ["notify", "vmVerdict"] : []),
          ...(isAdmin ? ["settings"] : []),
        ],
        additionalProperties: false,
      },
    }
    let response = await createJsonResponse(request)
    let replyMessageObject: ReplyMessage = JSON.parse(
      response?.text || "undefined"
    )
    // 答應要查卻沒有實際搜尋時重問一次：這次回覆之後不會有後續動作，只說會查等於沒回答
    // 看 VM 畫面、讀巨集會由系統再請 AI 回覆一次，不算
    if (
      !response?.searches.length &&
      SEARCH_PROMISE.test(replyMessageObject.message) &&
      !replyMessageObject.takeVmScreenshot &&
      !replyMessageObject.needMacroInfo
    ) {
      console.log("答應要查卻沒搜尋，重問一次：", replyMessageObject.message)
      response = await createJsonResponse({
        ...request,
        instructions: `${request.instructions}\n\n你上一次只回覆「${replyMessageObject.message}」，說會去查卻沒有實際搜尋。這次一定要先上網搜尋，再直接回答查到的結果；查不到就說查不到。`,
      })
      replyMessageObject = JSON.parse(response?.text || "undefined")
    }

    // Helper to sanitize markdown links and messy URLs for LINE-friendly plain text
    const sanitizeLineMessage = (text: string): string => {
      let cleaned = text
      // 1. Replace markdown links [text](url) with just the URL
      cleaned = cleaned.replace(/\[.*?\]\((https?:\/\/[^\s)]+)\)/g, "$1")
      // 2. Remove parentheses around URLs: (https://...)
      cleaned = cleaned.replace(/\((https?:\/\/[^\s)]+)\)/g, "$1")
      // 3. Remove utm tracking parameters to keep it clean
      cleaned = cleaned.replace(/(\?|&)?utm_[^&\s]+/g, "")
      // 4. Remove trailing ? or & if any after stripping utm
      cleaned = cleaned.replace(/(\?|&)$/g, "")
      return cleaned
    }

    // Clean the message content
    replyMessageObject.message = sanitizeLineMessage(replyMessageObject.message)

    // 處理記憶操作
    if (replyMessageObject.memories && replyMessageObject.memories.length > 0) {
      await processMemories(channelData.channelId, replyMessageObject.memories)
    }

    // 處理排程
    if (chatId && replyMessageObject.schedules?.length) {
      replyMessageObject.systemNotes = await processSchedules(
        channelData.channelId,
        chatId,
        replyMessageObject.schedules,
        userId,
        displayName,
        message
      )
    }

    // 實際有上網搜尋時附上搜尋關鍵字，讓用戶知道答案有查過
    if (response?.searches.length) {
      replyMessageObject.systemNotes = [
        ...(replyMessageObject.systemNotes || []),
        `🔍 查了：${[...new Set(response.searches)].join("、")}`,
      ]
    }

    // 處理設定修改（僅管理員）
    if (isAdmin && replyMessageObject.settings?.length) {
      await processSettings(
        channelData,
        replyMessageObject.settings,
        userId,
        displayName,
        message
      )
    }

    // 更新用戶分析：只接受交給 AI 的人，避免改到其他人或編造的 userId
    for (const {
      userId: targetId,
      analysis,
    } of replyMessageObject.userAnalyses || []) {
      const target = relatedUsers.find((user) => user.userId === targetId)
      if (target && analysis) {
        await saveUserAnalysis(
          channelData.channelId,
          target.userId,
          target.displayName,
          analysis
        )
      }
    }

    // 記錄群組中的綽號：可記給任何群組成員（不需先看到分析），避免綽號對不上人就永遠記不起來；每人最多 5 個
    const aliasUpdates = Object.fromEntries(
      (replyMessageObject.aliases || [])
        .filter((item) => members.some((m) => m.userId === item.userId))
        .map((item) => [
          item.userId,
          [
            ...new Set(item.names.map((name) => name.trim()).filter(Boolean)),
          ].slice(0, 5),
        ])
    )
    if (canTrackAliases && Object.keys(aliasUpdates).length > 0) {
      await mergeDocument(`linebot/${channelData.channelId}/chats`, chatId!, {
        aliases: aliasUpdates,
      })
    }

    return replyMessageObject
  } catch (error: any) {
    // 失敗時不回覆，由呼叫端略過
    console.log("chat error:", error)
    return undefined
  }
}

async function getMemories(channelId: string): Promise<string> {
  try {
    const memories = await getCollection(`linebot/${channelId}/memories`)
    if (memories.length === 0) return ""
    return memories
      .map((doc: any) => `[id:${doc.id}] ${doc.content}`)
      .join("\n")
  } catch {
    return ""
  }
}

async function processMemories(
  channelId: string,
  memories: MemoryAction[]
): Promise<void> {
  for (const mem of memories) {
    const col = `linebot/${channelId}/memories`
    try {
      switch (mem.action) {
        case "add":
          await addDocument(col, { content: mem.content, createdAt: getTime() })
          break
        case "update":
          await updateDocument(col, mem.id, { content: mem.content })
          break
        case "delete":
          await deleteDocument(col, mem.id)
          break
      }
    } catch (error: any) {
      console.log(`processMemories ${mem.action} error:`, error)
    }
  }
}

/**
 * 判斷是否需要回覆，quiet 表示使用者希望你安靜（閉嘴、別插話）
 */
export async function shouldReply(
  channelData: ChannelData,
  chatId: string,
  currentMessage: string = "",
  // 本則訊息的 LINE 傳送時間，對話紀錄只取此時間之前
  until?: number
): Promise<{ reply: boolean; quiet: boolean }> {
  try {
    const historyContent = (await getHistory(channelData, chatId, until))
      .map(formatHistory)
      .join("\n")
    const fullContext = currentMessage
      ? `${historyContent}\n${currentMessage}`
      : historyContent

    const responseText = await createJsonResponse({
      model: process.env.REPLY_CHECK_MODEL || "gpt-4.1-nano",
      safetySettings: channelData.safetySettings,
      instructions: `你是群組對話的成員，判斷最後一則訊息是否需要你回覆。群組成員常互相聊天，沒有在跟你說話時不要插話。
        1. 需要回覆 (true)：
          - 有人向大家提問或尋求建議，且沒有其他人在回答。
          - 最後一則訊息是在回應你（你的上一句發言），例如反駁、追問或對你的話有強烈反應。
          - 根據前後文，用戶明顯是在跟你接續對話。
        2. 不需要回覆 (false)：
          - 成員之間正在互相聊天、討論或接話，沒有在跟你說話（即使內容有趣或好笑也不要插話）。
          - 明確在對其他人說話。
          - 單純的閒聊、附和、貼圖、表情、笑聲（例如「哈哈」「XD」「好」）。
          - 完全無意義的亂碼。
        不確定時回答 false。
        另外判斷最後一則訊息是否在要求你安靜（例如閉嘴、好吵、不要插話、先別說話），是則 quiet 為 true。`,
      input: [
        {
          role: "user",
          content: `以下是近期對話紀錄：\n${fullContext}\n\n最後一則訊息是否需要有人回覆？`,
        },
      ],
      name: "should_reply",
      schema: {
        type: "object",
        properties: {
          reply: {
            type: "boolean",
            description: "是否需要回覆，true 代表需要，false 代表不需要",
          },
          quiet: {
            type: "boolean",
            description: "最後一則訊息是否在要求你安靜、閉嘴或不要插話",
          },
        },
        required: ["reply", "quiet"],
        additionalProperties: false,
      },
    })

    const result = JSON.parse(
      responseText?.text || '{"reply":false,"quiet":false}'
    )

    // 如果 AI 說不回，仍有 3% 的機率主動插話（增加活潑度）
    if (!result.reply && Math.random() < 0.03) {
      return { reply: true, quiet: !!result.quiet }
    }

    return { reply: !!result.reply, quiet: !!result.quiet }
  } catch (error: any) {
    console.log("shouldReply error:", error)
    return { reply: false, quiet: false }
  }
}

/**
 * 從候選梗圖中挑出最符合想表達意思的一張
 * AI 已決定以梗圖回覆（回覆文字不會送出），因此一定挑一張，避免說要給圖卻沒有圖
 */
export async function pickMeme(
  userMessage: string,
  keywords: string[],
  candidates: Meme[]
): Promise<Meme | undefined> {
  if (candidates.length <= 1) return candidates[0]
  // 與關鍵詞完全相同的台詞直接採用（例如指定「是又怎樣」）
  const exact = candidates.find((c) => keywords.includes(c.caption))
  if (exact) return exact
  try {
    const responseText = await createJsonResponse({
      model: process.env.REPLY_CHECK_MODEL || "gpt-4.1-nano",
      instructions:
        "你要從動畫截圖的台詞清單中，挑出最適合回應用戶訊息、最符合關鍵詞的一張梗圖；優先選擇與關鍵詞相同或意思相近的台詞，沒有相近的就挑情緒最接近的，一定要挑一張。",
      input: [
        {
          role: "user",
          content: `用戶訊息：${userMessage}\n關鍵詞：${keywords.join("、")}\n\n候選台詞：\n${candidates.map((c, i) => `${i}. ${c.caption}`).join("\n")}`,
        },
      ],
      name: "pick_meme",
      schema: {
        type: "object",
        properties: {
          index: {
            type: "integer",
            description: "選中的候選編號",
          },
        },
        required: ["index"],
        additionalProperties: false,
      },
    })
    const { index } = JSON.parse(responseText?.text || '{"index":0}')
    return candidates[index] ?? candidates[0]
  } catch (error) {
    console.log("pickMeme error:", error)
    return undefined
  }
}

export async function dallE(
  channelData: ChannelData,
  message: string
): Promise<string> {
  try {
    // 產圖僅 OpenAI 支援，Gemini 模式的回覆類型不含 image
    const image_url = await openaiImage({
      model: channelData.dallModel,
      prompt: message,
      size: channelData.dallSize,
      quality: channelData.dallQuality,
    })

    await addDocument(`linebot/${channelData.channelId}/images`, {
      message: message,
      reply: image_url,
      createdAt: getTime(),
    })

    return image_url!
  } catch (error: any) {
    console.log("error:", error)
    return "undefined"
  }
}

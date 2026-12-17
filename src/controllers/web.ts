import { ChannelData, ReplyMessage, WebConfig } from "@/types.js"
import { chat } from "@/utils/useAi.js"
import {
  addDocument,
  deleteDocument,
  getLinebotMessageCollection,
  mergeDocument,
  queryCollection,
} from "@/utils/useFirebase.js"
import { getChatsInfo } from "@/utils/useChats.js"
import { addHistory, readHistory } from "@/utils/useHistory.js"
import { generateRandomString } from "@/utils/useRandom.js"
import { getAudio } from "@/utils/useSpeechCache.js"
import { speechUrl } from "@/utils/useSpeechUrl.js"
import { time as getTime } from "@/utils/useTime.js"

// 每個 bot 只有一個網頁聊天室，AI 上下文存在 chats/web/history
const WEB_CHAT_ID = "web"
// 管理員查看群組紀錄時讀取的筆數（找紀錄需要比平常回覆更長的範圍）
const READ_CHAT_SIZE = 50
// 聊天室安靜多久後 AI 主動開話題
const IDLE_AFTER = 15 * 1000
// AI 主動開話題連續幾次沒人回應就停，等有人發話或有人進來再開始（控制 AI 用量）
const MAX_IDLE_STREAK = 3
// 同一人多久內重複進入不再打招呼（重新整理、開多個分頁）
const GREET_COOLDOWN = 10 * 60 * 1000

/**
 * 新 bot 的網頁設定：自動產生網址代碼，liffId、模型等由管理員之後在 Firestore 填寫
 */
export const defaultWebConfig = (): WebConfig => ({
  code: generateRandomString(8),
  liffId: "",
  model: "",
  motions: {},
  expressions: {},
})

export interface LineProfile {
  userId: string
  name: string
  picture?: string
}

/**
 * 以網址參數的代碼找出開放網頁的 bot
 */
export async function findWebBot(
  code: string
): Promise<ChannelData | undefined> {
  const [bot]: ChannelData[] = await queryCollection(
    "linebot",
    "web.code",
    "==",
    code
  )
  return bot?.web ? bot : undefined
}

// 驗證過的 ID token 快取到過期為止：在線心跳每 30 秒一次，不必每次都問 LINE
const verifiedTokens = new Map<
  string,
  { profile: LineProfile; expiresAt: number }
>()

/**
 * 向 LINE 驗證 LIFF 的 ID token，無效或過期時回傳 undefined
 * client_id 為 LINE Login channel ID，即 liffId 的前段
 */
export async function verifyIdToken(
  idToken: string,
  liffId: string
): Promise<LineProfile | undefined> {
  const cached = verifiedTokens.get(idToken)
  if (cached && cached.expiresAt > Date.now()) return cached.profile
  verifiedTokens.delete(idToken)
  const res = await fetch("https://api.line.me/oauth2/v2.1/verify", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      id_token: idToken,
      client_id: liffId.split("-")[0]!,
    }),
  })
  if (!res.ok) return undefined
  const data = (await res.json()) as {
    sub: string
    exp: number
    name?: string
    picture?: string
  }
  const profile = {
    userId: data.sub,
    name: data.name || "",
    picture: data.picture,
  }
  // 順便清掉已過期的快取，避免無限增加
  for (const [token, entry] of verifiedTokens) {
    if (entry.expiresAt <= Date.now()) verifiedTokens.delete(token)
  }
  verifiedTokens.set(idToken, { profile, expiresAt: data.exp * 1000 })
  return profile
}

// 在線心跳的間隔由前端決定（30 秒），超過這個時間沒回報的紀錄定期清除
const PRESENCE_EXPIRE = 10 * 60 * 1000
const PRESENCE_CLEANUP_INTERVAL = 5 * 60 * 1000
const lastPresenceCleanup = new Map<string, number>()

/**
 * 更新網頁聊天室的在線狀態（linebot/{channelId}/webPresence，公開唯讀）
 * 登入者以 userId 為文件 ID（多個分頁算一人），訪客以分頁的 sessionId；leave 時刪除
 * 前端以 lastSeenAt 判斷是否還在線
 */
export async function updatePresence(
  channelData: ChannelData,
  profile: LineProfile | undefined,
  sessionId: string,
  leave: boolean
): Promise<void> {
  const col = `linebot/${channelData.channelId}/webPresence`
  const id = profile ? profile.userId : `guest-${sessionId}`
  if (leave) {
    await deleteDocument(col, id)
    return
  }
  await mergeDocument(col, id, {
    id,
    displayName: profile?.name || "訪客",
    pictureUrl: profile?.picture || "",
    guest: !profile,
    lastSeenAt: Date.now(),
  })

  // 關閉分頁沒送出離開通知的紀錄，定期清除
  const now = Date.now()
  if (now - (lastPresenceCleanup.get(col) || 0) < PRESENCE_CLEANUP_INTERVAL)
    return
  lastPresenceCleanup.set(col, now)
  const stale: Array<{ id: string }> = await queryCollection(
    col,
    "lastSeenAt",
    "<",
    now - PRESENCE_EXPIRE
  )
  await Promise.all(stale.map((doc) => deleteDocument(col, doc.id)))
}

/**
 * 處理網頁聊天室的發話：寫入公開紀錄與 AI 上下文，再寫入 AI 回覆
 * 前端以 Firestore 監聽 webMessages 收到雙方訊息
 */
export async function handleWebMessage(
  channelData: ChannelData,
  profile: LineProfile,
  text: string
): Promise<void> {
  const { channelId } = channelData
  const createdAt = getTime()

  await addDocument(`linebot/${channelId}/webMessages`, {
    role: "user",
    userId: profile.userId,
    displayName: profile.name,
    pictureUrl: profile.picture || "",
    message: text,
    createdAt,
  })
  await addHistory(channelId, WEB_CHAT_ID, {
    message: text,
    userId: profile.userId,
    displayName: profile.name,
    aiReplied: channelData.mod !== "[Debug]",
    createdAt,
  })

  if (channelData.mod === "[Debug]") return

  // 尚未填寫動作說明時不讓 AI 選動作
  const motions = channelData.web?.motions || {}
  const { knownUsers, groups } = await getChatsInfo(channelId)
  // 查看群組紀錄只開放管理員：回覆公開在網頁，所有觀看者都看得到
  const isAdmin = profile.userId === process.env.ADMIN_UID
  const chatNames =
    isAdmin && groups.length
      ? [...new Set(groups.map((group) => group.chatName))]
      : undefined
  // 不傳 chatId：排程、安靜模式、VM 功能都依賴 LINE 推播，網頁不開放
  const ask = (extra: { chatNames?: string[]; hint?: string }) =>
    chat(
      channelData,
      `我是「${profile.name}」，${text}`,
      profile.userId,
      profile.name,
      {
        historyChatId: WEB_CHAT_ID,
        until: createdAt,
        motions: Object.keys(motions).length ? motions : undefined,
        knownUsers,
        ...extra,
      }
    )
  let reply = await ask({ chatNames })
  // AI 呼叫失敗時不回覆
  if (!reply) return

  // 要查看群組紀錄：讀取後請 AI 依紀錄再回覆一次，第一次的回覆（正在查看）不顯示
  const target = reply.readChat
    ? groups.find((group) => group.chatName === reply!.readChat)
    : undefined
  if (target) {
    const docs = await readHistory(channelId, target.chatId, READ_CHAT_SIZE)
    const record = docs
      .reverse()
      .map((doc) =>
        doc.displayName ? `「${doc.displayName}」：${doc.message}` : doc.message
      )
      .join("\n")
    reply =
      (await ask({
        hint: `【群組「${target.chatName}」的近期對話紀錄（由舊到新，最多 ${READ_CHAT_SIZE} 筆；[你(名稱)的回覆] 是你在該群組說的話）】\n${record || "（無）"}\n\n依管理員的要求，根據上面的紀錄回答。`,
      })) || reply
  }

  await saveAiReply(channelData, reply)
}

/**
 * 先產生語音放進快取，再回傳語音網址：網頁收到回覆時語音已備妥，文字與語音可同時出現
 * 產生失敗（例如超過語音模型每分鐘上限）時回傳空字串，網頁只顯示文字
 */
async function prepareSpeech(voice: string, text: string): Promise<string> {
  const url = speechUrl(voice, text)
  if (!url) return ""
  try {
    await getAudio(voice, text, false, Date.now())
    return url
  } catch (error) {
    console.log("prepareSpeech error:", error)
    return ""
  }
}

/**
 * 寫入 AI 回覆到 AI 上下文與公開紀錄
 * proactive：AI 主動說的話（idle 冷場開話題、greet 打招呼），用來計算連續冷場次數
 */
async function saveAiReply(
  channelData: ChannelData,
  reply: ReplyMessage,
  proactive?: "idle" | "greet"
): Promise<void> {
  const { channelId } = channelData
  await addHistory(channelId, WEB_CHAT_ID, {
    message: `[你(${channelData.name})的回覆] ${reply.message}`,
    userId: "ai",
    createdAt: getTime(),
  })
  // 網頁以 Live2D 配合語音為主，每則回覆都唸出來；網址唸不出來，語音中去除
  const spoken = reply.message.replace(/https?:\/\/\S+/g, "").trim()
  const audioUrl = spoken ? await prepareSpeech(channelData.voice, spoken) : ""
  await addDocument(`linebot/${channelId}/webMessages`, {
    role: "ai",
    displayName: channelData.name,
    message: reply.message,
    mood: reply.mood || "normal",
    motion: reply.motion || "",
    audioUrl,
    ...(proactive && { proactive }),
    createdAt: getTime(),
  })
}

// 正在產生主動發言的 bot，避免多位觀看者同時觸發而重複說話
const proactiveLocks = new Set<string>()
// 最近打過招呼的人（channelId:userId → 時間）；未登入的訪客共用 channelId:guest
const greetedAt = new Map<string, number>()
// 未登入的訪客不需驗證就能觸發，所有訪客共用較短的冷卻，避免重新整理洗 AI 用量
const GUEST_GREET_COOLDOWN = 60 * 1000

/**
 * AI 主動說話：有人進入時打招呼（enter），或聊天室冷場時開話題（idle）
 * enter 時沒有 profile 代表未登入的訪客；idle 只由登入者觸發
 * 是否真的要說由這裡判斷；回傳是否有說話
 */
export async function handleProactive(
  channelData: ChannelData,
  profile: LineProfile | undefined,
  type: "enter" | "idle"
): Promise<boolean> {
  const { channelId } = channelData
  if (channelData.mod === "[Debug]" || proactiveLocks.has(channelId))
    return false

  const greetKey = `${channelId}:${profile?.userId || "guest"}`
  if (type === "enter") {
    const cooldown = profile ? GREET_COOLDOWN : GUEST_GREET_COOLDOWN
    if (Date.now() - (greetedAt.get(greetKey) || 0) < cooldown) return false
  } else {
    const recent: Array<{ createdAt: number; proactive?: string }> =
      await getLinebotMessageCollection(
        `linebot/${channelId}/webMessages`,
        MAX_IDLE_STREAK
      )
    const lastAt = recent[0]?.createdAt || 0
    const streak = recent.filter((doc) => doc.proactive === "idle").length
    // 最近還有人說話、或已連續冷場開話題太多次（全是 idle）就不說
    if (Date.now() - lastAt < IDLE_AFTER || streak >= MAX_IDLE_STREAK)
      return false
  }

  // 登入者打招呼帶入他本人，讓 AI 參考對他的認識；訪客與冷場不帶任何人
  const prompt =
    type === "idle"
      ? {
          message: "（系統通知：聊天室已經安靜一陣子了）",
          hint: "聊天室冷場了，主動說 1～2 句話：延續剛才的話題、關心大家，或開個輕鬆的新話題；不要重複自己剛說過的話。",
        }
      : profile
        ? {
            message: `（系統通知：「${profile.name}」剛進入網頁聊天室）`,
            hint: `「${profile.name}」剛進來，用名字跟他打招呼（1～2 句）；認識他的話可以自然提到對他的了解或之前聊過的事。`,
          }
        : {
            message: "（系統通知：有一位未登入的訪客剛進入網頁聊天室）",
            // 不給範例句：給了 AI 會照抄，每次都講一樣的話
            hint: "有一位沒有登入的訪客剛進來，你不知道他是誰：用你的個性和語氣自己想一句招呼，順便讓他知道用 LINE 登入你才認得他、也才能跟你說話（1～2 句）。可以配合剛才聊天室的氣氛；不要重複你之前對訪客說過的招呼，每次換個說法。",
          }

  proactiveLocks.add(channelId)
  try {
    if (type === "enter") greetedAt.set(greetKey, Date.now())
    const motions = channelData.web?.motions || {}
    const { knownUsers } = await getChatsInfo(channelId)
    const speaker = type === "enter" ? profile : undefined
    const reply = await chat(
      channelData,
      prompt.message,
      speaker?.userId || "",
      speaker?.name || "",
      {
        historyChatId: WEB_CHAT_ID,
        motions: Object.keys(motions).length ? motions : undefined,
        knownUsers,
        hint: prompt.hint,
      }
    )
    if (!reply) return false
    await saveAiReply(channelData, reply, type === "enter" ? "greet" : "idle")
    return true
  } finally {
    proactiveLocks.delete(channelId)
  }
}

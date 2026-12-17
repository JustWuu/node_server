import { ChannelData, WebConfig } from "@/types.js"
import { chat } from "@/utils/useAi.js"
import { addDocument, queryCollection } from "@/utils/useFirebase.js"
import { getChatsInfo } from "@/utils/useChats.js"
import { addHistory, readHistory } from "@/utils/useHistory.js"
import { generateRandomString } from "@/utils/useRandom.js"
import { speechUrl } from "@/utils/useSpeechUrl.js"
import { time as getTime } from "@/utils/useTime.js"

// 每個 bot 只有一個網頁聊天室，AI 上下文存在 chats/web/history
const WEB_CHAT_ID = "web"
// 管理員查看群組紀錄時讀取的筆數（找紀錄需要比平常回覆更長的範圍）
const READ_CHAT_SIZE = 50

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

/**
 * 向 LINE 驗證 LIFF 的 ID token，無效或過期時回傳 undefined
 * client_id 為 LINE Login channel ID，即 liffId 的前段
 */
export async function verifyIdToken(
  idToken: string,
  liffId: string
): Promise<LineProfile | undefined> {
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
    name?: string
    picture?: string
  }
  return { userId: data.sub, name: data.name || "", picture: data.picture }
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
  const publicCol = `linebot/${channelId}/webMessages`
  const createdAt = getTime()

  await addDocument(publicCol, {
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

  await addHistory(channelId, WEB_CHAT_ID, {
    message: `[你(${channelData.name})的回覆] ${reply.message}`,
    userId: "ai",
    createdAt: getTime(),
  })
  // 網頁以 Live2D 配合語音為主，每則回覆都唸出來；網址唸不出來，語音中去除
  const spoken = reply.message.replace(/https?:\/\/\S+/g, "").trim()
  await addDocument(publicCol, {
    role: "ai",
    displayName: channelData.name,
    message: reply.message,
    mood: reply.mood || "normal",
    motion: reply.motion || "",
    audioUrl: (spoken && speechUrl(channelData.voice, spoken)) || "",
    createdAt: getTime(),
  })
}

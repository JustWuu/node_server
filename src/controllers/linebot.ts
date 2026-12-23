import {
  ClientConfig,
  HTTPFetchError,
  MessageAPIResponseBase,
  messagingApi,
  webhook,
} from "@line/bot-sdk"
import { existsSync } from "fs"
import { deleteField } from "firebase/firestore"
import {
  Card,
  ChannelData,
  ChatMember,
  DirectMessage,
  Mood,
  MuteState,
} from "@/types.js"
import { buildCardsMessage } from "@/utils/useFlex.js"
import { searchMemes, sampleMemes } from "@/utils/useMemes.js"
import { speechUrl } from "@/utils/useSpeechUrl.js"
import {
  setDocument,
  getDocument,
  updateDocument,
  mergeDocument,
} from "@/utils/useFirebase.js"
import { addHistory } from "@/utils/useHistory.js"
import {
  chat,
  dallE,
  shouldReply,
  isQuickReplyAnswer,
  pickMeme,
  describeImage,
  describeNearbyPlaces,
  transcribeAudio,
} from "@/utils/useAi.js"
import { time as getTime } from "@/utils/useTime.js"
import {
  captureScreenshot,
  getMacroInfo,
  handleMachineCommand,
  runMacro,
  stopMacro,
} from "./machine.js"
import { defaultWebConfig } from "./web.js"

export const getClientConfig = (channelId: string): ClientConfig => ({
  channelAccessToken: process.env[`CHANNEL_${channelId}_ACCESS_TOKEN`] || "",
})

const getDisplayName = async (channelId: string, source?: webhook.Source) => {
  const client = new messagingApi.MessagingApiClient(getClientConfig(channelId))

  try {
    if (!source?.userId) return ""
    // 群組、多人聊天室的成員不一定是好友，getProfile 會查不到，需改用成員查詢
    const profile =
      source.type === "group"
        ? await client.getGroupMemberProfile(source.groupId, source.userId)
        : source.type === "room"
          ? await client.getRoomMemberProfile(source.roomId, source.userId)
          : await client.getProfile(source.userId)
    console.log("source.userId", source.userId)
    return profile.displayName
  } catch (error: any) {
    return ""
  }
}

/**
 * 下載用戶傳送的圖片、語音等內容
 */
const getMessageContent = async (
  channelId: string,
  messageId: string
): Promise<Buffer> => {
  const blobClient = new messagingApi.MessagingApiBlobClient(
    getClientConfig(channelId)
  )
  const stream = await blobClient.getMessageContent(messageId)
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

/**
 * 將各種訊息轉成文字，後續判斷回覆、記錄 history、對話都以文字處理
 * useAi 為 false 時（Debug 模式）不呼叫 AI 轉換圖片與語音
 * 不支援的訊息類型回傳 undefined
 */
const messageToText = async (
  channelId: string,
  message: webhook.MessageContent,
  useAi: boolean
): Promise<string | undefined> => {
  switch (message.type) {
    case "text":
      return message.text
    case "sticker":
      // keywords 為 LINE 提供的貼圖關鍵字；訊息貼圖則有 text
      return `[貼圖] ${message.keywords?.join("、") || message.text || ""}`.trim()
    case "location": {
      // 地址與經緯度一併給 AI，供搜尋附近的地點
      const place = `${message.title || ""} ${message.address || ""}`.trim()
      const text = `[位置] ${place}（緯度 ${message.latitude}，經度 ${message.longitude}）`
      if (!useAi) return text
      try {
        // Gemini 先以 Google 地圖查出附近的真實地點，回覆時從中挑選；OpenAI 沒有則回覆時上網搜尋
        const nearby = await describeNearbyPlaces(
          message.latitude,
          message.longitude,
          place
        )
        return nearby ? `${text}\n附近地點（Google 地圖）：\n${nearby}` : text
      } catch (error) {
        console.log("describeNearbyPlaces error:", error)
        return text
      }
    }
    case "image": {
      if (!useAi || message.contentProvider.type !== "line") return "[圖片]"
      try {
        const data = await getMessageContent(channelId, message.id)
        return `[圖片] ${(await describeImage(data, "image/jpeg")) || ""}`.trim()
      } catch (error) {
        console.log("describeImage error:", error)
        return "[圖片]"
      }
    }
    case "audio": {
      if (!useAi || message.contentProvider.type !== "line") return "[語音]"
      try {
        const data = await getMessageContent(channelId, message.id)
        return `[語音] ${(await transcribeAudio(data, "audio/mp4")) || ""}`.trim()
      } catch (error) {
        console.log("transcribeAudio error:", error)
        return "[語音]"
      }
    }
    default:
      return undefined
  }
}

// 群組成員記錄於 linebot/{channelId}/chats/{chatId} 的 members（userId → 名字）
// 記憶體快取已記錄的成員，避免每則訊息都查詢名字、寫入 Firestore
const knownMembers = new Set<string>()

const trackMember = async (channelId: string, source: webhook.Source) => {
  const chatId = getChatId(source)
  if (!chatId || !source.userId) return
  const key = `${channelId}:${chatId}:${source.userId}`
  if (knownMembers.has(key)) return
  try {
    const displayName = await getDisplayName(channelId, source)
    if (!displayName) return
    await mergeDocument(`linebot/${channelId}/chats`, chatId, {
      members: { [source.userId]: displayName },
    })
    knownMembers.add(key)
  } catch (error) {
    console.log("trackMember error:", error)
  }
}

const removeMember = async (
  channelId: string,
  chatId: string,
  userId: string
) => {
  knownMembers.delete(`${channelId}:${chatId}:${userId}`)
  try {
    await updateDocument(`linebot/${channelId}/chats`, chatId, {
      [`members.${userId}`]: deleteField(),
    })
  } catch (error) {
    console.log("removeMember error:", error)
  }
}

// 群組名稱記錄於 chats/{chatId} 的 chatName，供網頁 AI 以名稱查詢群組紀錄
// 改名不會有事件通知，超過 1 天才重新取得，避免每則訊息都呼叫 LINE API
const CHAT_NAME_TTL = 24 * 60 * 60 * 1000

const trackGroupName = async (
  channelId: string,
  groupId: string,
  chatDoc?: { chatName?: string; chatNameAt?: number }
) => {
  if (
    chatDoc?.chatName &&
    Date.now() - (chatDoc.chatNameAt || 0) < CHAT_NAME_TTL
  )
    return
  try {
    const { groupName } = await new messagingApi.MessagingApiClient(
      getClientConfig(channelId)
    ).getGroupSummary(groupId)
    await mergeDocument(`linebot/${channelId}/chats`, groupId, {
      chatId: groupId,
      chatName: groupName,
      chatNameAt: Date.now(),
    })
  } catch (error) {
    console.log("trackGroupName error:", error)
  }
}

const getMembers = (chatDoc?: {
  members?: Record<string, string>
}): ChatMember[] =>
  Object.entries(chatDoc?.members || {}).map(([userId, displayName]) => ({
    userId,
    displayName: String(displayName),
  }))

// 明確要梗圖：訊息含關鍵字時由程式直接搜尋台詞回覆，不經 AI 判斷（AI 容易被前面的話題帶偏）
const MEME_REQUEST = /梗圖|mygo|mujica/i
// 去掉名字、關鍵字與請求用語，剩下的當作要找的台詞，例如「mygo的是又怎樣」→「是又怎樣」
const memeQuery = (text: string, botName: string) =>
  text
    .replace(botName, " ")
    .replace(
      /梗圖|ave\s*mujica|mujica|mygo|給我|我要|我想要|幫我|傳|來一張|一張|圖片|的/gi,
      " "
    )
    .replace(/[\s，。！？!?、,.]+/g, " ")
    .trim()

/**
 * 依明確要求挑出梗圖：有指定台詞就模糊搜尋，沒有就從隨機梗圖中挑
 */
const findRequestedMeme = async (text: string, botName: string) => {
  // 剩不到 2 個字（例如「傳個梗圖」剩「個」）視為沒有指定台詞
  const rest = memeQuery(text, botName)
  const query = rest.length >= 2 ? rest : ""
  const found = query ? await searchMemes([query]) : []
  const candidates = found.length > 0 ? found : await sampleMemes()
  // 挑選失敗（例如 AI 過載）時直接用第一張，明確要求一定要有圖
  return (
    (await pickMeme(text, query ? [query] : [], candidates)) ?? candidates[0]
  )
}

// 明確要求安靜的關鍵字（排除「不要閉嘴」「不用安靜」等否定說法）
const QUIET_REQUEST =
  /閉嘴|安靜|不要(再)?(講|說)話|別(再)?(講|說)話|好吵|吵死|靜音|shut\s*up/i
const QUIET_NEGATION = /(不要|不用|別|不必)(閉嘴|安靜|靜音)/

// 明確要求用語音回覆的關鍵字（排除「不要用語音」等否定說法）
const VOICE_REQUEST = /語音|[唸念講說唱]給我聽|用[講說唱]的|聽(聽)?你的聲音/
const VOICE_NEGATION = /(不要|不用|別)(用)?(語音|[唸念講說唱])/
// 要求唱歌（只比對「唱歌」「唱首」等說法，避免「演唱會」誤觸發）
const SING_REQUEST = /唱(歌|首|一首|個|一下|段|一段|給我聽)|用唱的/

// 被要求安靜的分鐘數，依 24 小時內第幾次被要求遞增（次數兩種來源共用）
// 關鍵字由程式判斷，容易被隨口一句觸發，因此時間較短；AI 判斷的較長
const MUTE_MINUTES = {
  keyword: [5, 10, 20, 40],
  ai: [10, 30, 60, 120],
}
const MUTE_RESET_MS = 24 * 60 * 60 * 1000

/**
 * 進入安靜：24 小時內再次被要求時比上次更久
 */
const applyMute = async (
  channelId: string,
  chatId: string,
  source: keyof typeof MUTE_MINUTES,
  prev?: MuteState
) => {
  const now = Date.now()
  const level =
    prev && now - prev.lastMutedAt < MUTE_RESET_MS ? prev.level + 1 : 1
  const table = MUTE_MINUTES[source]
  const minutes = table[Math.min(level, table.length) - 1]!
  const mute: MuteState = {
    until: now + minutes * 60 * 1000,
    level,
    lastMutedAt: now,
    timid: true,
  }
  await mergeDocument(`linebot/${channelId}/chats`, chatId, { mute })
}

/**
 * 更新安靜狀態的部分欄位（解除安靜、結束小心詢問）
 */
const updateMute = (
  channelId: string,
  chatId: string,
  fields: Partial<MuteState>
) => mergeDocument(`linebot/${channelId}/chats`, chatId, { mute: fields })

/**
 * 私訊群組成員，回傳每則私訊的實際結果，附在群組回覆後
 */
const sendDirectMessages = async (
  channelId: string,
  source: webhook.Source,
  members: ChatMember[],
  directMessages: DirectMessage[]
): Promise<string[]> => {
  const client = new messagingApi.MessagingApiClient(getClientConfig(channelId))
  const notes: string[] = []
  for (const dm of directMessages.slice(0, 3)) {
    // 只能私訊清單中的成員，避免 AI 編造 userId
    const member = members.find((m) => m.userId === dm.userId)
    if (!member) {
      notes.push("✉️ 找不到這位群組成員，未私訊")
      continue
    }
    const name = member.displayName
    try {
      // 成員清單可能過時，確認對方仍在群組
      if (source.type === "group") {
        await client.getGroupMemberProfile(source.groupId, dm.userId)
      } else if (source.type === "room") {
        await client.getRoomMemberProfile(source.roomId, dm.userId)
      }
    } catch {
      notes.push(`✉️ ${name}不在這個群組，無法私訊`)
      await removeMember(channelId, getChatId(source)!, dm.userId)
      continue
    }
    try {
      // getProfile 只查得到已加好友且未封鎖的用戶
      await client.getProfile(dm.userId)
    } catch {
      notes.push(`✉️ ${name}還沒加好友，無法私訊`)
      continue
    }
    try {
      await client.pushMessage({
        to: dm.userId,
        messages: [{ type: "text", text: dm.message }],
      })
      notes.push(`✉️ 已私訊給${name}`)
    } catch (error) {
      console.log("pushMessage error:", error)
      // 推播額度用完時 LINE 回 429：You have reached your monthly limit.
      const monthlyLimit =
        error instanceof HTTPFetchError &&
        error.status === 429 &&
        error.body.includes("monthly limit")
      notes.push(
        monthlyLimit
          ? `✉️ 本月推播額度已用完，無法私訊${name}`
          : `✉️ 私訊${name}失敗`
      )
    }
  }
  return notes
}

// 中文語速約每秒 4 字，用來估算語音長度
const estimateSpeechDuration = (text: string) =>
  Math.max(1000, text.length * 250)

export interface ReplyOptions {
  // 引用用戶的訊息
  quoteToken?: string
  // @ 提及的用戶
  mentionUserId?: string
  // 快速回覆按鈕
  quickReplies?: string[]
  // 多筆資訊卡片，接在主訊息後以 Flex 輪播送出
  cards?: Card[]
  // 系統附註（例如私訊結果），文字訊息附在內文後，其他類型另送一則文字
  notes?: string
  // 語音以唱歌的語氣產生
  sing?: boolean
  // 依情緒在名稱旁標示，例如「豆花（開心）」；normal 或未提供時用原本的名稱
  mood?: Mood
  // 接在主訊息與附註後的圖片網址（例如 VM 截圖）
  imageUrl?: string
  // 回覆 token 失效時改推播給此聊天室（僅 reply 使用）
  pushTo?: string
}

const MOOD_LABELS: Record<Exclude<Mood, "normal">, string> = {
  happy: "開心",
  angry: "生氣",
  shy: "害羞",
  sad: "難過",
  translator: "翻譯員",
}

/**
 * 組出要送出的訊息，回覆（reply）與排程推播（push）共用
 */
export const buildMessages = async (
  channelData: ChannelData,
  message: string,
  // meme 時 message 為梗圖網址
  type: "text" | "audio" | "image" | "meme" = "text",
  options: ReplyOptions = {}
) => {
  const messages: any[] = []
  switch (type) {
    case "text":
      if (options.mentionUserId) {
        // textV2 會把 {key} 當成替換字，內文的大括號改成全形避免誤判
        messages.push({
          type: "textV2",
          text: `{user} ${message.replace(/\{/g, "｛").replace(/\}/g, "｝")}`,
          substitution: {
            user: {
              type: "mention",
              mentionee: { type: "user", userId: options.mentionUserId },
            },
          },
          quoteToken: options.quoteToken,
        })
      } else {
        messages.push({
          type: "text",
          text: message,
          quoteToken: options.quoteToken,
        })
      }
      break
    case "audio": {
      const audioUrl = speechUrl(
        channelData.channelId,
        channelData.voice,
        message,
        options.sing
      )
      // 未設定 SPEECH_SECRET 或 SPEECH_URL 時無法產生可播放的語音，改送文字
      messages.push(
        audioUrl
          ? {
              type: "audio",
              originalContentUrl: audioUrl,
              duration: estimateSpeechDuration(message),
            }
          : { type: "text", text: message, quoteToken: options.quoteToken }
      )
      break
    }
    case "image":
      const url = await dallE(channelData, message)
      messages.push({
        type: "image",
        originalContentUrl: url,
        previewImageUrl: url,
      })
      break
    case "meme":
      messages.push({
        type: "image",
        originalContentUrl: message,
        previewImageUrl: message,
      })
      break
  }
  if (options.notes) {
    if (messages[0].type === "text" || messages[0].type === "textV2") {
      messages[0].text += `\n${options.notes}`
    } else {
      messages.push({ type: "text", text: options.notes })
    }
  }
  if (options.imageUrl) {
    messages.push({
      type: "image",
      originalContentUrl: options.imageUrl,
      previewImageUrl: options.imageUrl,
    })
  }
  if (options.cards?.length) {
    const cardsMessage = await buildCardsMessage(options.cards, message)
    if (cardsMessage) messages.push(cardsMessage)
  }
  if (options.quickReplies?.length) {
    // LINE 只顯示最後一則訊息的快速回覆；限制最多 13 個按鈕、標籤 20 字
    messages[messages.length - 1].quickReply = {
      items: options.quickReplies.slice(0, 13).map((text) => ({
        type: "action",
        action: { type: "message", label: text.slice(0, 20), text },
      })),
    }
  }
  if (options.mood && options.mood !== "normal") {
    // LINE 的 sender 可逐則訊息覆寫顯示名稱（最多 20 字）與頭像
    const name = `${channelData.name}（${MOOD_LABELS[options.mood]}）`.slice(
      0,
      20
    )
    // 頭像依 bot 分開放在 public/avatars/{channelId}/{mood}.png，避免其他 bot 用到別人的臉
    // 沒有該情緒的圖片或未設定 AVATAR_URL 時維持原本的頭像（只換顯示名稱）
    const avatar = `${channelData.channelId}/${options.mood}.png`
    const iconUrl =
      process.env.AVATAR_URL && existsSync(`public/avatars/${avatar}`)
        ? `${process.env.AVATAR_URL}/${avatar}`
        : undefined
    messages.forEach((m) => (m.sender = { name, iconUrl }))
  }
  return messages
}

const reply = async (
  channelData: ChannelData,
  replyToken: string,
  message: string,
  // meme 時 message 為梗圖網址
  type: "text" | "audio" | "image" | "meme" = "text",
  options: ReplyOptions = {}
) => {
  const client = new messagingApi.MessagingApiClient(
    getClientConfig(channelData.channelId)
  )
  const messages = await buildMessages(channelData, message, type, options)
  try {
    return await client.replyMessage({ replyToken, messages })
  } catch (error) {
    // 處理太久（例如等待 VM 截圖）使回覆 token 失效時，改用推播送出
    if (
      options.pushTo &&
      error instanceof HTTPFetchError &&
      error.body.includes("Invalid reply token")
    ) {
      return client.pushMessage({ to: options.pushTo, messages })
    }
    throw error
  }
}

/**
 * onRecorded：用戶訊息寫入 history 後呼叫，讓等待中的文字訊息繼續處理
 */
const handleEvent = async (
  channelId: string,
  event: webhook.Event,
  onRecorded: () => void
): Promise<
  messagingApi.ReplyMessageResponse | MessageAPIResponseBase | undefined
> => {
  // Process all variables here.
  const channelData: ChannelData = await getDocument("linebot", channelId)

  // if not channelData
  if (!channelData) {
    const config: ChannelData = {
      name: "Vivy",
      memory: 3,
      channelId: channelId,
      mod: "[Product]",
      voice: "Zephyr",
      systemContent:
        "你是剛初始化的機器人，名為Vivy的機器人，你尚未設定任何任務目標",
      image: true,
      chatModel: "gpt-4o-mini",
      dallModel: "dall-e-2",
      dallSize: "512x512",
      dallQuality: "standard",
      web: defaultWebConfig(),
    }
    await setDocument("linebot", channelId, config)
    return
  }

  // 成員加入、離開時更新群組成員清單
  if (event.type === "memberJoined") {
    for (const member of event.joined.members) {
      await trackMember(channelId, { ...event.source!, userId: member.userId })
    }
    return
  }
  if (event.type === "memberLeft") {
    const chatId = getChatId(event.source)
    for (const member of event.left.members) {
      if (chatId && member.userId) {
        await removeMember(channelId, chatId, member.userId)
      }
    }
    return
  }

  if (event.type !== "message") {
    return
  }

  // Check if message is repliable
  if (!event.replyToken) return

  // 記錄群組成員，供私訊時確認對象
  if (event.source?.type === "group" || event.source?.type === "room") {
    await trackMember(channelId, event.source)
  }

  // Process all message related variables here.
  if (
    event.message.type === "text" &&
    event.source!.userId == process.env.ADMIN_UID
  ) {
    // 查詢綁定電腦的 VM 狀態、截圖，由程式判斷指令，不經 AI
    const machineReply = await handleMachineCommand(
      channelId,
      event.message.text,
      getChatId(event.source) || ""
    )
    if (machineReply?.imageUrl) {
      // 截圖：以圖片訊息送出（meme 類型即送出網址的圖片），說明文字另送一則
      return reply(
        channelData,
        event.replyToken,
        machineReply.imageUrl,
        "meme",
        {
          notes: machineReply.text,
        }
      )
    }
    if (machineReply) {
      return reply(channelData, event.replyToken, machineReply.text)
    }
    switch (event.message.text) {
      case "Debug Start": {
        await updateDocument("linebot", channelId, { mod: "[Debug]" })
        return reply(channelData, event.replyToken, "UID Correct! Now [Debug]")
      }
      case "Debug End": {
        await updateDocument("linebot", channelId, { mod: "[Product]" })
        return reply(
          channelData,
          event.replyToken,
          "UID Correct! Now [Product]"
        )
      }
      case "Console Config": {
        return reply(
          channelData,
          event.replyToken,
          JSON.stringify({
            channelId: channelData.channelId,
            關鍵字: channelData.name,
            狀態: channelData.mod,
            語音: channelData.voice,
            人格: `${channelData.systemContent.replace(/<[^>]*>/g, "").slice(0, 20)}...`,
            記憶: channelData.memory,
            AI模式: process.env.CHAT_MODEL || channelData.chatModel,
            圖片生成: channelData.image,
            生成模式: channelData.dallModel,
            生成細緻: channelData.dallQuality,
            生成尺寸: channelData.dallSize,
          })
        )
      }
      default: {
        break
      }
    }
  }

  // 文字、貼圖、圖片、語音皆轉成文字處理
  const text = await messageToText(
    channelId,
    event.message,
    channelData.mod !== "[Debug]"
  )
  if (!text) return

  const source = event.source
  const isGroup = source?.type === "group" || source?.type === "room"
  const chatId = getChatId(source)
  // 對話紀錄依聊天室存放；訊息事件一定有群組或用戶 ID，取不到時不處理
  if (!chatId) return
  // 群組的成員清單與安靜狀態存在同一份文件
  const chatDoc =
    isGroup && chatId
      ? await getDocument(`linebot/${channelId}/chats`, chatId)
      : undefined
  if (source?.type === "group") {
    await trackGroupName(channelId, source.groupId, chatDoc)
  }
  const mute: MuteState | undefined = chatDoc?.mute
  const muted = !!mute && mute.until > Date.now()

  // 說話者名字：群組優先用成員清單，查不到才呼叫 LINE API
  const displayName =
    (source?.userId && chatDoc?.members?.[source.userId]) ||
    (await getDisplayName(channelId, source))

  // 判斷是否需要回復
  const callName = text.indexOf(channelData.name) >= 0
  let aiReplied = false
  let quietRequested = false
  const memeRequested =
    !!channelData.memeImages &&
    channelData.mod !== "[Debug]" &&
    MEME_REQUEST.test(text)
  // 明確要求安靜由程式判斷：AI 常因人格設定頂嘴而不回傳 mute
  const quietKeyword =
    isGroup && QUIET_REQUEST.test(text) && !QUIET_NEGATION.test(text)
  // 明確要求語音由程式判斷；去掉語音訊息轉寫的「[語音]」前綴，避免傳語音就被當成要求
  const spokenText = text.replace(/^\[語音\]/, "")
  const singRequested =
    SING_REQUEST.test(spokenText) && !VOICE_NEGATION.test(spokenText)
  const voiceRequested =
    singRequested ||
    (VOICE_REQUEST.test(spokenText) && !VOICE_NEGATION.test(spokenText))
  // 傳位置一定回覆，推薦附近的地點
  const locationShared = event.message.type === "location"
  // 一對一聊天一律回覆：不需叫名字，也不經 AI 判斷要不要回
  const directChat = source?.type === "user"

  if (channelData.mod !== "[Debug]") {
    if (
      directChat ||
      callName ||
      memeRequested ||
      quietKeyword ||
      locationShared
    ) {
      aiReplied = true
      quietRequested = quietKeyword
    } else if (
      await isQuickReplyAnswer(channelData, chatId, text, event.timestamp)
    ) {
      // 點選快速回覆一定回覆（安靜期間也是，按鈕是豆花自己給的）
      aiReplied = true
    } else if (!muted) {
      // 安靜期間不主動插話；被要求安靜時簡短回一句表示收到
      const result = await shouldReply(
        channelData,
        chatId,
        displayName ? `「${displayName}」：${text}` : text,
        event.timestamp
      )
      quietRequested = isGroup && result.quiet
      aiReplied = result.reply || quietRequested
    }
  }

  // 記錄用戶訊息到 history
  // 以 LINE 傳送時間排序：圖片、語音需先轉文字，處理完成的時間會晚於之後傳的文字
  await addHistory(channelData.channelId, chatId, {
    message: text,
    userId: event.source?.userId || "",
    // 記錄說話者，讓 AI 分清楚群組中誰說了什麼
    displayName,
    aiReplied,
    createdAt: event.timestamp,
  })
  onRecorded()

  if (!aiReplied) return

  // 明確要梗圖：直接以程式挑圖回覆，不呼叫對話 AI
  if (memeRequested) {
    const meme = await findRequestedMeme(text, channelData.name)
    if (meme) {
      await addHistory(channelData.channelId, chatId, {
        message: `[你(${channelData.name})的回覆] （傳了梗圖「${meme.caption}」）`,
        userId: "ai",
        createdAt: getTime(),
      })
      return reply(channelData, event.replyToken, meme.url, "meme")
    }
  }

  // 一對一聊天顯示讀取中動畫（LINE 不支援群組）
  if (source?.type === "user" && source.userId) {
    try {
      await new messagingApi.MessagingApiClient(
        getClientConfig(channelId)
      ).showLoadingAnimation({ chatId: source.userId, loadingSeconds: 20 })
    } catch (error) {
      console.log("showLoadingAnimation error:", error)
    }
  }

  // 只有群組、多人聊天室可以私訊成員
  const members = getMembers(chatDoc)

  // 被要求安靜時只簡短回應；安靜結束後第一次主動插話要小心詢問
  const hint = quietRequested
    ? "有人要求你安靜，muteAction 填 mute，只用你的語氣簡短回一句表示收到（10 字以內）。"
    : !callName && mute?.timid && !muted
      ? "你剛結束一段被要求安靜的時間，這次是你主動開口：請先小心、怯生生地詢問大家現在可以說話了嗎，不要直接長篇發言。"
      : singRequested
        ? "對方要你唱歌，type 填 audio，message 只寫要唱的歌詞（4～8 句，自己即興編寫；對方指定歌曲時改編成你自己的版本），不要寫旁白、說明或網址。"
        : voiceRequested
          ? "對方要你用語音回覆，type 填 audio，message 寫成適合直接唸出來的口語內容，不用刻意縮短（150 字以內），不要放網址。"
          : locationShared
            ? "對方傳了位置。先依近期對話判斷對方想找什麼（例如餐廳、咖啡廳、景點、停車場、加油站、藥局）；看不出來時推薦附近值得去的地方，美食、咖啡廳、景點各挑幾個。優先從位置訊息附上的附近地點清單挑選，清單沒有合適的類型或沒有附上清單時，上網搜尋該位置附近（步行約 10 分鐘內）的地點。挑 3～5 個以 cards 呈現：title 填名稱，description 填類型、特色與評價，address 填地址；message 簡短帶出推薦。"
            : undefined

  // start chat
  const chatCompletion = await chat(
    channelData,
    // 名字以「」包住，避免特殊符號的名字（例如 \（■豪■） /）與內容混淆
    `${displayName !== "" ? `我是「${displayName}」，` : ""}${text}`,
    source?.userId || "",
    displayName,
    {
      chatId,
      members,
      aliases: chatDoc?.aliases,
      mutedUntil: muted ? mute!.until : undefined,
      hint,
      // 被要求安靜的回應不用梗圖
      allowMeme: !!channelData.memeImages && !quietRequested,
      // 只看本則訊息之前的對話，避免同時處理的較晚訊息混進來
      until: event.timestamp,
    }
  )
  // AI 呼叫失敗（重試後仍過載、逾時等）時不回覆
  if (!chatCompletion) return

  // 更新安靜狀態
  if (isGroup && chatId) {
    try {
      if (quietRequested || chatCompletion.muteAction === "mute") {
        await applyMute(
          channelId,
          chatId,
          quietKeyword ? "keyword" : "ai",
          mute
        )
      } else if (muted && chatCompletion.muteAction === "unmute") {
        await updateMute(channelId, chatId, { until: 0, timid: false })
      } else if (mute?.timid && !muted) {
        // 安靜結束後已開口，之後恢復正常語氣
        await updateMute(channelId, chatId, { timid: false })
      }
    } catch (error) {
      console.log("mute error:", error)
    }
  }

  // 先私訊再回覆；排程、私訊的實際結果以系統標記附在回覆最後一行
  const dmNotes = chatCompletion.directMessages?.length
    ? await sendDirectMessages(
        channelId,
        source!,
        members,
        chatCompletion.directMessages
      )
    : []
  const isAdminUser = source?.userId === process.env.ADMIN_UID
  let vmImageUrl: string | undefined
  let vmNote = ""
  if (chatCompletion.needMacroInfo && isAdminUser) {
    // 管理員提到巨集：讀取巨集清單與紀錄後請 AI 再回覆一次，只有這次能執行或停止巨集（AI 已看到真實的清單）
    const followUp = await chat(
      channelData,
      `${displayName !== "" ? `我是「${displayName}」，` : ""}${text}`,
      "",
      "",
      {
        historyChatId: chatId,
        until: event.timestamp,
        macroInfo: await getMacroInfo(channelId),
      }
    )
    if (followUp) {
      chatCompletion.message = followUp.message
      chatCompletion.mood = followUp.mood
      if (followUp.stopMacro) {
        vmNote = await stopMacro(channelId)
      } else if (followUp.runMacro) {
        vmNote = await runMacro(channelId, followUp.runMacro, chatId)
      }
    }
  } else if (chatCompletion.takeVmScreenshot && isAdminUser) {
    // 管理員要求看 VM 畫面：截圖後請 AI 依畫面（或失敗原因）重新回覆，截圖接在回覆後
    const shot = await captureScreenshot(channelId)
    let vmHint: string
    if (shot.ok) {
      vmImageUrl = shot.url
      const description = await describeImage(shot.data, "image/jpeg")
      vmHint = `你剛擷取了 VM「${shot.name}」目前的畫面，畫面描述：\n${description || "無法取得"}\n請依對方的要求，用你的語氣說明畫面內容（截圖會附在你的回覆後）；memories 回空陣列。`
    } else {
      vmNote = `🖥️ ${shot.message}`
      vmHint = `你試著擷取 VM 畫面但失敗了，原因：${shot.message}\n請用你的語氣告訴對方沒辦法看到畫面與原因（系統會在你的回覆後附上原因）；memories 回空陣列。`
    }
    // 不帶 userId、chatId：只重寫這次的回覆，不重複處理排程、設定、用戶分析
    const followUp = await chat(
      channelData,
      `${displayName !== "" ? `我是「${displayName}」，` : ""}${text}`,
      "",
      "",
      { historyChatId: chatId, until: event.timestamp, hint: vmHint }
    )
    if (followUp) {
      chatCompletion.message = followUp.message
      chatCompletion.mood = followUp.mood
    }
  }
  const notes = [...(chatCompletion.systemNotes || []), ...dmNotes, vmNote]
    .filter(Boolean)
    .join("\n")

  // AI 想用梗圖時搜尋台詞並挑選；找不到合適的就改回文字（附 VM 截圖時不用梗圖）
  const memeKeywords = vmImageUrl ? [] : chatCompletion.memeKeywords || []
  let memeCandidates =
    memeKeywords.length > 0 ? await searchMemes(memeKeywords) : []
  // 關鍵詞搜尋不到台詞時，改從隨機抽出的梗圖中挑一張（AI 已決定要用梗圖）
  if (memeKeywords.length > 0 && memeCandidates.length === 0) {
    memeCandidates = await sampleMemes()
  }
  const meme =
    memeKeywords.length > 0
      ? await pickMeme(text, memeKeywords, memeCandidates)
      : undefined

  // 記錄自己的回覆到 history
  await addHistory(channelData.channelId, chatId, {
    // 卡片標題、梗圖、排程與私訊結果一併記錄，讓 AI 記得做過什麼
    message: `[你(${channelData.name})的回覆] ${meme ? `（傳了梗圖「${meme.caption}」）` : chatCompletion.message}${chatCompletion.cards?.length ? `（卡片：${chatCompletion.cards.map((card) => card.title).join("、")}）` : ""}${vmImageUrl ? "（附 VM 截圖）" : ""}${notes ? `\n${notes}` : ""}`,
    userId: "ai",
    // Firestore 不接受 undefined 欄位，有選項才寫入
    ...(chatCompletion.quickReplies?.length && {
      quickReplies: chatCompletion.quickReplies,
    }),
    createdAt: getTime(),
  })

  // 群組中引用對方訊息，並依 AI 判斷 @ 提及
  const options: ReplyOptions = {
    quoteToken:
      isGroup && "quoteToken" in event.message
        ? event.message.quoteToken
        : undefined,
    mentionUserId:
      isGroup && chatCompletion.mention ? source?.userId : undefined,
    quickReplies: chatCompletion.quickReplies,
    cards: chatCompletion.cards,
    notes,
    sing: singRequested,
    mood: chatCompletion.mood,
    imageUrl: vmImageUrl,
    pushTo: chatId,
  }

  // 明確要求時一定用語音；回覆含網址時改用文字，語音唸不出可點的連結
  const replyType =
    chatCompletion.type === "image"
      ? "image"
      : (voiceRequested || chatCompletion.type === "audio") &&
          !/https?:\/\//.test(chatCompletion.message)
        ? "audio"
        : "text"

  // start reply
  if (meme) {
    // 梗圖只送圖；系統標記另送一則文字
    return reply(channelData, event.replyToken, meme.url, "meme", {
      quickReplies: options.quickReplies,
      notes,
      mood: options.mood,
      pushTo: options.pushTo,
    })
  } else if (replyType == "text") {
    return reply(
      channelData,
      event.replyToken,
      chatCompletion.message,
      "text",
      options
    )
  } else if (replyType == "audio") {
    return reply(
      channelData,
      event.replyToken,
      chatCompletion.message,
      "audio",
      options
    )
  } else if (replyType == "image") {
    if (channelData.image) {
      return reply(
        channelData,
        event.replyToken,
        chatCompletion.message,
        "image",
        options
      )
    } else {
      return reply(
        channelData,
        event.replyToken,
        "圖片生成遭關閉了！",
        "text",
        options
      )
    }
  }
}

// 各聊天室處理中的圖片、語音、位置；文字等訊息需等它們寫入 history，AI 才看得到先傳的圖片
// 僅存在本機記憶體，Cloud Run 有多台執行個體時無法互相等待
const pendingMedia = new Map<string, Set<Promise<void>>>()
const PENDING_MEDIA_TIMEOUT_MS = 15_000

const getChatId = (source?: webhook.Source) =>
  source?.type === "group"
    ? source.groupId
    : source?.type === "room"
      ? source.roomId
      : source?.userId

const eventHandler = async (channelId: string, event: webhook.Event) => {
  const chatId = getChatId(event.source)
  // 需要先呼叫 AI 轉成文字、寫入較慢的訊息（位置要先查附近地點）
  const isMedia =
    event.type === "message" &&
    (event.message.type === "image" ||
      event.message.type === "audio" ||
      event.message.type === "location")
  if (!chatId) return handleEvent(channelId, event, () => {})

  if (!isMedia) {
    const pending = [...(pendingMedia.get(chatId) || [])]
    if (pending.length > 0) {
      await Promise.race([
        Promise.all(pending),
        new Promise((resolve) => setTimeout(resolve, PENDING_MEDIA_TIMEOUT_MS)),
      ])
    }
    return handleEvent(channelId, event, () => {})
  }

  // 登記在 handleEvent 之前，確保同批收到的文字訊息看得到
  let resolveRecorded!: () => void
  const recorded = new Promise<void>((resolve) => (resolveRecorded = resolve))
  const chatPending = pendingMedia.get(chatId) ?? new Set()
  chatPending.add(recorded)
  pendingMedia.set(chatId, chatPending)
  const finish = () => {
    resolveRecorded()
    chatPending.delete(recorded)
    if (chatPending.size === 0) pendingMedia.delete(chatId)
  }
  try {
    return await handleEvent(channelId, event, finish)
  } finally {
    // 提早結束或發生錯誤時也要放行
    finish()
  }
}

export { eventHandler }

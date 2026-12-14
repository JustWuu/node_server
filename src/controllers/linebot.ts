import {
  ClientConfig,
  MessageAPIResponseBase,
  messagingApi,
  webhook,
} from "@line/bot-sdk"
import { Card, ChannelData } from "@/types.js"
import { buildCardsMessage } from "@/utils/useFlex.js"
import {
  setDocument,
  getDocument,
  updateDocument,
  addDocument,
} from "@/utils/useFirebase.js"
import {
  chat,
  dallE,
  shouldReply,
  describeImage,
  transcribeAudio,
} from "@/utils/useAi.js"
import { time as getTime } from "@/utils/useTime.js"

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
}

/**
 * 組出要送出的訊息，回覆（reply）與排程推播（push）共用
 */
export const buildMessages = async (
  channelData: ChannelData,
  message: string,
  type: "text" | "audio" | "image" = "text",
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
    case "audio":
      messages.push({
        type: "audio",
        originalContentUrl: `${process.env.SPEECH_URL}/${encodeURI(channelData.voice)}/${encodeURI(message)}`,
        duration: estimateSpeechDuration(message),
      })
      break
    case "image":
      const url = await dallE(channelData, message)
      messages.push({
        type: "image",
        originalContentUrl: url,
        previewImageUrl: url,
      })
      break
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
  return messages
}

const reply = async (
  channelData: ChannelData,
  replyToken: string,
  message: string,
  type: "text" | "audio" | "image" = "text",
  options: ReplyOptions = {}
) => {
  const client = new messagingApi.MessagingApiClient(
    getClientConfig(channelData.channelId)
  )
  return client.replyMessage({
    replyToken: replyToken,
    messages: await buildMessages(channelData, message, type, options),
  })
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
      voice: "zh-CN-XiaoxiaoNeural",
      systemContent:
        "你是剛初始化的機器人，名為Vivy的機器人，你尚未設定任何任務目標",
      image: true,
      chatModel: "gpt-4o-mini",
      dallModel: "dall-e-2",
      dallSize: "512x512",
      dallQuality: "standard",
    }
    await setDocument("linebot", channelId, config)
    return
  }

  if (event.type !== "message") {
    return
  }

  // Check if message is repliable
  if (!event.replyToken) return

  // Process all message related variables here.
  if (
    event.message.type === "text" &&
    event.source!.userId == process.env.ADMIN_UID
  ) {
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

  // 判斷是否需要回復
  const callName = text.indexOf(channelData.name) >= 0
  let aiReplied = false

  if (channelData.mod !== "[Debug]") {
    if (callName) {
      aiReplied = true
    } else {
      aiReplied = await shouldReply(channelData, text)
    }
  }

  // 記錄用戶訊息到 history
  // 以 LINE 傳送時間排序：圖片、語音需先轉文字，處理完成的時間會晚於之後傳的文字
  await addDocument(`linebot/${channelData.channelId}/history`, {
    message: text,
    userId: event.source?.userId || "",
    aiReplied,
    createdAt: event.timestamp,
  })
  onRecorded()

  if (!aiReplied) return

  const source = event.source
  const isGroup = source?.type === "group" || source?.type === "room"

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

  // get displayName
  const displayName = await getDisplayName(channelId, source)

  // start chat
  const chatCompletion = await chat(
    channelData,
    `${displayName !== "" ? `我是${displayName}，` : ""}${text}`,
    source?.userId || "",
    displayName,
    { chatId: getChatId(source) }
  )
  // AI 呼叫失敗（重試後仍過載、逾時等）時不回覆
  if (!chatCompletion) return

  // 記錄自己的回覆到 history
  await addDocument(`linebot/${channelData.channelId}/history`, {
    // 卡片標題一併記錄，讓 AI 記得列過哪些項目
    message: `[你(${channelData.name})的回覆] ${chatCompletion.message}${chatCompletion.cards?.length ? `（卡片：${chatCompletion.cards.map((card) => card.title).join("、")}）` : ""}`,
    userId: "ai",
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
  }

  // start reply
  if (chatCompletion.type == "text") {
    return reply(
      channelData,
      event.replyToken,
      chatCompletion.message,
      "text",
      options
    )
  } else if (chatCompletion.type == "audio") {
    return reply(
      channelData,
      event.replyToken,
      chatCompletion.message,
      "audio",
      options
    )
  } else if (chatCompletion.type == "image") {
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

// 各聊天室處理中的圖片、語音；文字等訊息需等它們寫入 history，AI 才看得到先傳的圖片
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
  const isMedia =
    event.type === "message" &&
    (event.message.type === "image" || event.message.type === "audio")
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

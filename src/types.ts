export interface ChannelData {
  name: string
  memory: number
  channelId: string
  mod: string
  voice: string
  systemContent: string
  image: boolean
  chatModel: string
  dallModel: "dall-e-2" | "dall-e-3"
  // e-3，最小1024
  dallSize:
    | "256x256"
    | "512x512"
    | "1024x1024"
    | "1792x1024"
    | "1024x1792"
    | null
    | undefined
  dallQuality: "standard" | "hd"
  // 僅 Gemini 使用，未設定的類別採用 Gemini 預設
  safetySettings?: Partial<Record<SafetyCategory, SafetyThreshold>>
}

export type SafetyCategory =
  | "harassment"
  | "hate_speech"
  | "sexually_explicit"
  | "dangerous_content"

export type SafetyThreshold =
  | "block_low_and_above"
  | "block_medium_and_above"
  | "block_only_high"
  | "block_none"
  | "off"

export interface SettingChange {
  key: string
  value: string
  reason: string
}

export interface MemoryAction {
  action: "add" | "update" | "delete"
  id: string
  content: string
}

export interface ReplyMessage {
  type: "text" | "audio" | "image"
  message: string
  severity?: "success" | "help" | "warn" | "danger"
  memories?: MemoryAction[]
  userAnalysis?: string
  settings?: SettingChange[]
  // 僅群組、多人聊天室有效
  mention?: boolean
  quickReplies?: string[]
  cards?: Card[]
}

// 多筆資訊以 Flex 輪播呈現，沒有的欄位為空字串
export interface Card {
  title: string
  description: string
  url: string
  imageUrl: string
}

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
  schedules?: ScheduleAction[]
  directMessages?: DirectMessage[]
  // 程式產生的系統標記（例如排程結果），附在回覆最後，非 AI 輸出
  systemNotes?: string[]
}

// AI 要私訊的群組成員，userId 須為所在群組已知成員
export interface DirectMessage {
  userId: string
  message: string
}

// 群組成員
export interface ChatMember {
  userId: string
  displayName: string
}

// AI 回覆中的排程操作，runAt 為 TIME_ZONE 時區的 YYYY-MM-DD HH:mm
export interface ScheduleAction {
  action: "add" | "delete"
  id: string
  task: string
  runAt: string
  // 重複間隔（分鐘），0 為只執行一次
  intervalMinutes: number
}

// linebot/{channelId}/schedules/{id}
export interface Schedule {
  id: string
  // 推播對象：群組、多人聊天室或用戶 ID
  chatId: string
  task: string
  // 下次執行時間（毫秒）
  runAt: number
  // 重複間隔（分鐘），0 為只執行一次
  intervalMinutes?: number
  // 舊版欄位，intervalMinutes 推出前建立的排程才有
  repeat?: "none" | "daily" | "weekly"
  userId: string
  displayName: string
  createdAt: number
}

// 多筆資訊以 Flex 輪播呈現，沒有的欄位為空字串
export interface Card {
  title: string
  description: string
  url: string
  imageUrl: string
}

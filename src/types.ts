export interface ChannelData {
  name: string
  memory: number
  channelId: string
  mod: string
  voice: string
  // 語音回覆的語氣描述，未設定時用預設語氣
  voiceStyle?: string
  // 唱歌時的語氣描述，未設定時用預設語氣
  singStyle?: string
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
  // 是否允許 AI 以 MyGO、Ave Mujica 梗圖回覆，未設定視為關閉
  memeImages?: boolean
  // 網頁（Live2D）設定，沒有時不開放網頁
  web?: WebConfig
}

export interface WebConfig {
  // 網址參數 ?bot= 的值
  code: string
  // 此 bot 所在 Provider 的 LIFF ID，前段為 LINE Login channel ID
  liffId: string
  // 前端的 Live2D 模型路徑（.model3.json）
  model: string
  // AI 可選的動作：模型的動作名稱 → 給 AI 的說明
  motions: Record<string, string>
  // mood → 模型的表情名稱
  expressions: Record<string, string>
  // 收到使用者訊息、等待 AI 回覆時播放的動作（「組名:編號」），未設定時不播放
  thinkingMotion?: string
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
  // 更新近期相關成員（發話者、近期說話或被提到的人）的分析
  userAnalyses?: Array<{ userId: string; analysis: string }>
  // 群組中成員的綽號（完整列表），記錄在 chats/{chatId} 的 aliases
  aliases?: Array<{ userId: string; names: string[] }>
  settings?: SettingChange[]
  // 僅群組、多人聊天室有效
  mention?: boolean
  quickReplies?: string[]
  cards?: Card[]
  schedules?: ScheduleAction[]
  directMessages?: DirectMessage[]
  // 程式產生的系統標記（例如排程結果），附在回覆最後，非 AI 輸出
  systemNotes?: string[]
  // 使用者要求安靜（mute）或允許恢復說話（unmute）
  muteAction?: "none" | "mute" | "unmute"
  // 想以梗圖回覆時，要表達的台詞或關鍵詞；空陣列代表不用梗圖
  memeKeywords?: string[]
  // 這則回覆的情緒，顯示在機器人名稱旁（例如「豆花（開心）」）
  mood?: Mood
  // 僅管理員：要求現在查看 VM 畫面時為 true，系統截圖後請 AI 依畫面重新回覆
  takeVmScreenshot?: boolean
  // 僅管理員：提到巨集（執行、停止、清單、紀錄）時為 true，系統讀取巨集資料後請 AI 再回覆一次
  needMacroInfo?: boolean
  // 僅讀取巨集資料後的回覆：要執行的巨集名稱（空字串為不執行）、是否停止執行中的巨集
  runMacro?: string
  stopMacro?: boolean
  // 僅 VM 截圖排程：這次是否推播，以及對畫面狀態的判斷（存到排程供下次比較）
  notify?: boolean
  vmVerdict?: string
  // 僅網頁：Live2D 要播放的動作名稱（空字串為不播放）
  motion?: string
  // 僅網頁管理員：要查看紀錄的群組名稱（空字串為不查看），系統讀取後請 AI 再回覆一次
  readChat?: string
}

export type Mood = "normal" | "happy" | "angry" | "shy" | "sad" | "translator"

// linebot/{channelId}/chats/{chatId} 的 mute：被要求安靜的狀態
export interface MuteState {
  // 安靜到此時間（毫秒），之前不主動插話
  until: number
  // 24 小時內被要求安靜的次數，決定下次安靜多久
  level: number
  lastMutedAt: number
  // 安靜結束後第一次主動插話時，要小心詢問能不能說話
  timid: boolean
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
  // 僅管理員：執行時附上綁定 VM 的截圖
  vmScreenshot?: boolean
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
  // 附 VM 截圖的排程（僅管理員可建立、刪除）
  vmScreenshot?: boolean
  // 上次截圖的縮圖灰階值（base64）與時間，用來計算畫面差異
  vmSignature?: string
  vmCheckedAt?: number
  // AI 上次對畫面狀態的判斷，供這次比較狀態是否改變
  vmVerdict?: string
  // 上次截圖失敗，連續失敗只通知第一次，恢復時再通知
  vmFailing?: boolean
}

// 多筆資訊以 Flex 輪播呈現，沒有的欄位為空字串
// 不由 AI 提供連結：AI 會把搜尋來源網址配錯卡片，連結改由程式以標題產生 Google 搜尋網址
export interface Card {
  title: string
  description: string
  imageUrl: string
  // 店家、景點等地點的地址，有值時「查看」改連到 Google 地圖
  address: string
}

// machines/{machineId}：執行監看小程式（agent/）的 VM，machineId 為該 VM 的 Firebase 帳號 uid
export interface Machine {
  machineId: string
  // 電腦名稱（VM 的 hostname）
  name: string
  // 綁定的 LINE bot，每個 bot 只綁定一台電腦；未綁定時沒有此欄位
  channelId?: string
  // 尚未綁定時的配對碼與產生時間（毫秒）
  pairCode?: string
  pairCodeAt?: number
  // 小程式最後上線時間，每分鐘更新；正常關閉時設為 0
  lastSeenAt: number
  // VM 的 macros 資料夾中的巨集名稱，隨心跳更新
  macros?: string[]
}

export type MachineAction = "status" | "screenshot" | "runMacro" | "stopMacro"

// machines/{machineId}/commands/{id}
export interface MachineCommand {
  id: string
  action: MachineAction
  // runMacro：巨集名稱與要求執行的聊天室（完成時推播到此）
  macroName?: string
  chatId?: string
  // pending 等待電腦接收、running 執行中、done 完成、failed 失敗
  status: "pending" | "running" | "done" | "failed"
  // 執行結果或失敗原因；screenshot 為電腦名稱
  result?: string
  // screenshot：上傳到 Storage 的路徑，以及縮圖灰階值（base64，32x18）
  imagePath?: string
  signature?: string
  createdAt: number
  finishedAt?: number
}

// machines/{machineId}/macroRuns/{id}：巨集的執行紀錄，id 與 runMacro 指令相同
export interface MacroRun {
  id: string
  name: string
  // 要求執行的聊天室，完成時推播到此
  chatId: string
  // done 完成、stopped 被停止（LINE 或 VM 內按 F10）、failed 失敗、interrupted 小程式重新啟動時仍在執行
  status: "running" | "done" | "stopped" | "failed" | "interrupted"
  startedAt: number
  finishedAt?: number
  durationMs?: number
  // 失敗原因
  error?: string
  // 結束時的截圖路徑（Storage）
  imagePath?: string
  // bot 是否已推播完成通知
  notified: boolean
}

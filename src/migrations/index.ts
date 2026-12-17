import { deleteField } from "firebase/firestore"
import {
  getCollection,
  getDocument,
  setDocument,
  addDocument,
  updateDocument,
  deleteCollection,
} from "@/utils/useFirebase.js"
import { time as getTime } from "@/utils/useTime.js"
import { defaultWebConfig } from "@/controllers/web.js"

/**
 * 一次性資料遷移，依序執行，執行過的會記錄在 migrations/{id}，不會重複執行
 * 新增遷移時只能往後加，不可修改已執行過的項目
 */
const migrations: Array<{ id: string; run: () => Promise<void> }> = [
  {
    // 移除舊的隨機回覆欄位，並刪除已停用的 messages 子集合
    id: "001-remove-random-reply-and-messages",
    run: async () => {
      const oldFields = ["randomReply", "randomReplyMax", "randomReplyMin"]
      const channels = await getCollection("linebot")
      for (const channel of channels) {
        const channelId = channel.channelId
        const backup = Object.fromEntries(
          oldFields
            .filter((key) => key in channel)
            .map((key) => [key, channel[key]])
        )
        if (Object.keys(backup).length > 0) {
          // 刪除前先備份舊值
          await addDocument(`linebot/${channelId}/systemLogs`, {
            key: "migration:001",
            before: backup,
            after: null,
            reason: "移除已停用的隨機回覆欄位",
            userId: "system",
            displayName: "",
            message: "",
            createdAt: getTime(),
          })
          await updateDocument(
            "linebot",
            channelId,
            Object.fromEntries(
              Object.keys(backup).map((key) => [key, deleteField()])
            )
          )
        }
        const deleted = await deleteCollection(`linebot/${channelId}/messages`)
        console.log(
          `migration 001: linebot/${channelId} 移除欄位 ${Object.keys(backup).join(", ") || "無"}，刪除 messages ${deleted} 筆`
        )
      }
    },
  },
  {
    // 語音改用 Gemini TTS，舊的 Azure 聲音名稱（例如 zh-CN-XiaoxiaoNeural）改為 Zephyr
    id: "002-voice-azure-to-gemini",
    run: async () => {
      const channels = await getCollection("linebot")
      for (const channel of channels) {
        if (!String(channel.voice || "").endsWith("Neural")) continue
        await addDocument(`linebot/${channel.channelId}/systemLogs`, {
          key: "migration:002",
          before: { voice: channel.voice },
          after: { voice: "Zephyr" },
          reason: "語音改用 Gemini TTS",
          userId: "system",
          displayName: "",
          message: "",
          createdAt: getTime(),
        })
        await updateDocument("linebot", channel.channelId, { voice: "Zephyr" })
        console.log(
          `migration 002: linebot/${channel.channelId} voice ${channel.voice} → Zephyr`
        )
      }
    },
  },
  {
    // 網頁（Live2D）上線，替尚未有 web 設定的 bot 補上預設值
    id: "003-add-web-config",
    run: async () => {
      const channels = await getCollection("linebot")
      for (const channel of channels) {
        if (channel.web) continue
        const web = defaultWebConfig()
        await addDocument(`linebot/${channel.channelId}/systemLogs`, {
          key: "migration:003",
          before: null,
          after: { web },
          reason: "新增網頁設定",
          userId: "system",
          displayName: "",
          message: "",
          createdAt: getTime(),
        })
        await updateDocument("linebot", channel.channelId, { web })
        console.log(
          `migration 003: linebot/${channel.channelId} web.code ${web.code}`
        )
      }
    },
  },
]

/**
 * 僅在 production 執行，避免本機開發時改到正式資料
 */
export async function runMigrations(): Promise<void> {
  if (process.env.NODE_ENV !== "production") return

  for (const migration of migrations) {
    const done = await getDocument("migrations", migration.id)
    if (done) continue

    console.log(`migration ${migration.id} 開始`)
    await migration.run()
    await setDocument("migrations", migration.id, { createdAt: getTime() })
    console.log(`migration ${migration.id} 完成`)
  }
}

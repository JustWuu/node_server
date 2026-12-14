# Firestore 資料結構

所有時間欄位 `createdAt` 皆為毫秒數字（`useTime.time()`）；`updateDocument` 會自動寫入 `timestamp`（serverTimestamp）。
`addDocument` 建立的文件會帶有與文件 ID 相同的 `id` 欄位。

```
linebot/{channelId}          機器人設定
├── history/{id}             群組文字訊息與 AI 回覆（AI 的上下文來源）
├── memories/{id}            AI 長期記憶
├── users/{userId}           AI 對用戶的分析
├── images/{id}              DALL-E 產圖紀錄（只寫不讀）
└── systemLogs/{id}          設定修改紀錄（只寫不讀）
migrations/{migrationId}     已執行的一次性遷移
```

## linebot/{channelId}

| 欄位 | 型別 | 說明 |
| --- | --- | --- |
| channelId | string | 與文件 ID 相同，不可修改 |
| name | string | 機器人名稱，訊息中出現時一定回覆 |
| memory | number | 讀取 history 的筆數 |
| mod | `[Product]` \| `[Debug]` | 狀態，`[Debug]` 不呼叫 AI，只能用 `Debug End` 指令切回 |
| voice | string | Azure 語音名稱 |
| systemContent | string | AI 人格設定 |
| image | boolean | 是否允許產圖 |
| chatModel | string | OpenAI 對話模型，設定 `CHAT_MODEL` 環境變數時會被覆蓋 |
| dallModel | `dall-e-2` \| `dall-e-3` | |
| dallSize | string | |
| dallQuality | `standard` \| `hd` | |
| safetySettings | map | 僅 Gemini，`{ harassment, hate_speech, sexually_explicit, dangerous_content }`，未設定的類別用 Gemini 預設 |

第一次收到訊息時由 `eventHandler` 以預設值建立。管理員可透過 AI 修改（見 `settingOptions`），每次修改寫一筆 systemLogs。

## history/{id}

| 欄位 | 說明 |
| --- | --- |
| message | 用戶訊息，AI 回覆以 `[你(名稱)的回覆]` 開頭 |
| userId | 發話者，AI 回覆為 `ai`（較舊的資料沒有此欄位） |
| aiReplied | 該則用戶訊息 AI 是否回覆（較舊的資料沒有此欄位） |
| createdAt | |

## memories/{id}

| 欄位 | 說明 |
| --- | --- |
| content | 記憶內容 |
| createdAt | |

由 AI 回覆的 `memories` 欄位新增／修改／刪除（實際刪除文件）。

## users/{userId}

| 欄位 | 說明 |
| --- | --- |
| userId | 與文件 ID 相同 |
| displayName | LINE 顯示名稱 |
| analysis | AI 對用戶的分析 |
| createdAt | |

## images/{id}

| 欄位 | 說明 |
| --- | --- |
| message | 產圖提示 |
| reply | 圖片網址 |
| createdAt | |

## systemLogs/{id}

| 欄位 | 說明 |
| --- | --- |
| key | 修改的欄位路徑，遷移則為 `migration:{編號}` |
| before / after | 修改前後的值 |
| reason | 修改原因 |
| userId / displayName | 要求修改的管理員，遷移為 `system` |
| message | 管理員當次的訊息 |
| createdAt | |

## migrations/{migrationId}

`src/migrations/index.ts` 中的一次性遷移，僅在 `NODE_ENV=production` 啟動時執行，完成後寫入此文件避免重複執行。

| 編號 | 內容 |
| --- | --- |
| 001-remove-random-reply-and-messages | 移除 `randomReply`、`randomReplyMax`、`randomReplyMin`（舊值備份至 systemLogs），刪除 `messages` 子集合 |

## 已移除

- `messages` 子集合：原本存 AI 原始 JSON 輸出並作為上下文，與 history 重複，已停用並由遷移 001 刪除
- `randomReply`、`randomReplyMax`、`randomReplyMin`：舊的隨機回覆功能
- `mod: [Message]`：沒有任何處理邏輯，已移除
- `mod: [System]`（`System Set` 指令）：改由管理員請 AI 修改 systemContent，並記錄於 systemLogs

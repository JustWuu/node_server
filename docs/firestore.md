# Firestore 資料結構

所有時間欄位 `createdAt` 皆為毫秒數字（`useTime.time()`）；`updateDocument` 會自動寫入 `timestamp`（serverTimestamp）。
`addDocument` 建立的文件會帶有與文件 ID 相同的 `id` 欄位。

```
linebot/{channelId}          機器人設定
├── memories/{id}            AI 長期記憶
├── users/{userId}           AI 對用戶的分析
├── schedules/{id}           AI 建立的排程（提醒、定時任務）
├── chats/{chatId}           群組、多人聊天室的成員清單（私訊用）
│   └── history/{id}         該聊天室的訊息與 AI 回覆（AI 的上下文來源）
├── webMessages/{id}         網頁聊天室的公開訊息（前端監聽）
├── webPresence/{id}         網頁聊天室的在線狀態（前端監聽）
├── images/{id}              DALL-E 產圖紀錄（只寫不讀）
└── systemLogs/{id}          設定修改紀錄（只寫不讀）
migrations/{migrationId}     已執行的一次性遷移
machines/{machineId}         執行小程式（agent/）的電腦
└── commands/{id}            bot 下給該電腦的 VM 指令
```

## linebot/{channelId}

| 欄位 | 型別 | 說明 |
| --- | --- | --- |
| channelId | string | 與文件 ID 相同，不可修改 |
| name | string | 機器人名稱，訊息中出現時一定回覆 |
| memory | number | 讀取 history 的筆數 |
| mod | `[Product]` \| `[Debug]` | 狀態，`[Debug]` 不呼叫 AI，只能用 `Debug End` 指令切回 |
| voice | string | 語音回覆的聲音名稱（Gemini 例如 Zephyr；OpenAI 例如 coral），非該 provider 的聲音時改用預設 |
| voiceStyle | string? | 語音回覆的語氣描述，交給語音模型照著唸；未設定時用預設（自然、清楚的語氣） |
| singStyle | string? | 被要求唱歌時的語氣描述，需包含「用唱歌的方式、帶著旋律把歌詞唱出來，不要用念的」；未設定時用預設 |
| systemContent | string | AI 人格設定 |
| image | boolean | 是否允許產圖 |
| memeImages | boolean | 是否允許以 MyGO、Ave Mujica 截圖梗圖回覆（未設定視為關閉；只送圖） |
| chatModel | string | OpenAI 對話模型，設定 `CHAT_MODEL` 環境變數時會被覆蓋 |
| dallModel | `dall-e-2` \| `dall-e-3` | |
| dallSize | string | |
| dallQuality | `standard` \| `hd` | |
| safetySettings | map | 僅 Gemini，`{ harassment, hate_speech, sexually_explicit, dangerous_content }`，未設定的類別用 Gemini 預設 |
| web | map | 網頁（Live2D）設定，見 `WebConfig`：`{ code, liffId, model, motions, expressions, thinkingMotion }`（`thinkingMotion` 選填，收到使用者訊息時先播的動作）。建立 bot 時自動產生（code 為隨機 8 碼，其餘留空待填）；沒有時不開放網頁 |

第一次收到訊息時由 `eventHandler` 以預設值建立。管理員可透過 AI 修改（見 `settingOptions`），每次修改寫一筆 systemLogs。

## chats/{chatId}/history/{id}

依聊天室分開存放：chatId 為群組（C 開頭）、多人聊天室（R 開頭）、私訊用戶（U 開頭）ID，AI 回覆時只看得到同一個聊天室的對話。網頁聊天室（chatId `web`）不存在這裡，直接讀 `webMessages`（見下方）。伺服器記憶體快取最新 `memory + 10` 筆，每次只讀最新 1 筆比對是否一致。

| 欄位 | 說明 |
| --- | --- |
| message | 用戶訊息，AI 回覆以 `[你(名稱)的回覆]` 開頭 |
| userId | 發話者，AI 回覆為 `ai`（較舊的資料沒有此欄位） |
| aiReplied | 該則用戶訊息 AI 是否回覆（較舊的資料沒有此欄位） |
| createdAt | |

## webMessages/{id}

網頁聊天室的公開紀錄，前端以 Firestore 監聽顯示；規則應為所有人可讀、僅 bot 帳號可寫。同時也是網頁聊天室的 AI 上下文：`readHistory` 以 chatId `web` 讀取時改讀此集合，AI 的訊息轉成 `[你(名稱)的回覆]` 開頭，格式與 LINE 相同。

| 欄位 | 說明 |
| --- | --- |
| role | `user` \| `ai` |
| userId | user 才有，發話者 LINE userId（公開可讀） |
| displayName | 發話者 LINE 名稱，ai 為 bot 名稱 |
| pictureUrl | user 才有，LINE 頭像 |
| message | |
| mood | ai 才有 |
| motion | ai 才有，Live2D 要播放的動作組名稱，空字串為不播放 |
| audioUrl | ai 才有，語音網址（`/speech` 簽章網址，內容去除網址）；未設定語音時為空字串 |
| proactive | ai 主動說的話才有：`idle` 冷場開話題、`greet` 登入者進入時打招呼；最近 3 則都是 `idle` 時不再主動開話題 |
| createdAt | |

## webPresence/{id}

網頁聊天室目前在線的人，公開唯讀、僅 bot 帳號可寫。開著網頁的人每 30 秒回報（`POST /web/bots/:code/presence`），關閉分頁時刪除；前端以 `lastSeenAt` 70 秒內視為在線，超過 10 分鐘的紀錄由後端定期清除。

| 欄位 | 說明 |
| --- | --- |
| id | 與文件 ID 相同：登入者為 userId（多個分頁算一人），訪客為 `guest-{分頁 sessionId}` |
| displayName | LINE 名稱，訪客為「訪客」 |
| pictureUrl | LINE 頭像，訪客為空字串 |
| guest | 是否為未登入的訪客 |
| lastSeenAt | 最後回報時間（毫秒） |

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

所有聊天室共用。回覆時交給 AI 的是發話者，以及近期對話中說話或被提到名字、綽號的成員（由新到舊最多 10 人；名字去掉符號後的完整名字，以及中文每兩字一組、英文取 3 字母以上的單字比對），AI 可透過 `userAnalyses` 更新其中任何人的分析（排程執行時不讀取也不更新）。伺服器記憶體快取讀過的用戶，只在第一次用到時讀取。

## schedules/{id}

| 欄位 | 說明 |
| --- | --- |
| chatId | 推播對象：群組（C 開頭）、多人聊天室（R 開頭）或用戶（U 開頭）ID |
| task | 到期時交給 AI 執行的任務 |
| runAt | 下次執行時間（毫秒） |
| intervalMinutes | 重複間隔（分鐘），0 為只執行一次，重複時最小 5（Cloud Scheduler 檢查間隔） |
| repeat | 舊版欄位（`none`／`daily`／`weekly`），intervalMinutes 推出前建立的排程才有，執行時仍相容 |
| userId / displayName | 建立排程的用戶 |
| createdAt | |
| vmScreenshot | 附綁定 VM 截圖的排程，只有管理員可以建立、刪除 |
| vmSignature / vmCheckedAt | 上次截圖的 32x18 灰階值（base64）與時間，用來計算畫面差異 |
| vmVerdict | AI 上次對畫面狀態的判斷 |
| vmFailing | 上次截圖失敗 |

由 AI 回覆的 `schedules` 欄位新增／刪除（任何人皆可，僅限同一聊天室，每個聊天室最多 20 個），增刪皆寫入 systemLogs（key 為 `schedule:add`／`schedule:delete`）。任務、時間、間隔皆相同的排程不重複建立；實際結果以「⏰」開頭的系統標記附在回覆最後一行。Cloud Scheduler 每 5 分鐘呼叫 `POST /schedule/run`（`X-Scheduler-Secret` 驗證），到期的排程先刪除（一次）或排定下次時間（重複）再交給 AI 執行並推播；`[Debug]` 模式的機器人不執行。

附 VM 截圖的排程執行時，透過綁定的電腦擷取 VM 畫面（見 machines），把畫面描述（`describeImage`）、與上次截圖的差異比例、上次的判斷交給 AI；AI 回傳 `notify` 決定是否推播（沒有特別要求時只在狀態改變時通知），推播時附上截圖，沒推播的執行不寫入 history。截圖失敗時連續失敗只通知第一次，恢復時附註「VM 截圖已恢復」並一定推播。

## chats/{chatId}

| 欄位 | 說明 |
| --- | --- |
| members | `{ userId: 名字 }`，群組中說過話或加入的成員；離開群組時移除 |
| chatId | 與文件 ID 相同；記錄群組名稱時寫入 |
| chatName | 群組名稱（僅群組），收到訊息時以 getGroupSummary 取得，超過 1 天才更新；供網頁管理員以名稱查看群組紀錄 |
| chatNameAt | chatName 取得時間（毫秒） |
| aliases | `{ userId: [綽號] }`，成員在這個群組被叫的綽號（每人最多 5 個），由 AI 回覆的 `aliases` 欄位以完整列表覆蓋記錄，可記給任何群組成員（例如有人說「d豪V豪b 就是家豪」）；與 LINE 名字一起用來找出對話中被談論的人 |
| mute | 被要求安靜的狀態：`until` 安靜到何時（毫秒）、`level` 24 小時內第幾次、`lastMutedAt`、`timid` 安靜結束後第一次插話是否要小心詢問 |

安靜時間依 `level` 遞增：訊息含「閉嘴」「安靜」等關鍵字（程式判斷）為 5、10、20、40 分鐘，AI 判斷為 10、30、60、120 分鐘；`level` 兩種來源共用，距上次被要求超過 24 小時則從頭計算。安靜期間不主動插話（不呼叫 shouldReply），被叫名字時仍正常回答，對方允許後解除。

未認證帳號無法以 API 取得群組成員，因此由訊息與 memberJoined／memberLeft 事件累積（伺服器記憶體快取已記錄的成員，避免重複寫入）。AI 只能私訊此清單中的成員，送出前再以 getGroupMemberProfile 確認仍在群組、以 getProfile 確認為好友。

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
| 002-voice-azure-to-gemini | 語音改用 Gemini TTS，`voice` 為 Azure 名稱（結尾 Neural）的改為 `Zephyr`（舊值備份至 systemLogs） |

## machines/{machineId}

在要監看的 VM 裡執行的小程式（`agent/`）。`pnpm agent:build` 產生 `dist-agent/vm-agent.zip`（`vm-agent.exe` 與 `vm-helper.exe`），Firebase 專案設定在打包時從 `.env` 寫入；放進 VM 解壓縮後執行 `vm-agent.exe`，第一次執行時輸入該 VM 的 Firebase 帳號，登入成功後以 Windows DPAPI 加密存成 exe 旁的 `credentials.dat`（綁定該 Windows 使用者，複製到別處無法解密；登入失敗時刪除重新輸入）。DPAPI 擋得住掃描明文檔案的竊密程式，擋不住在 VM 內以同一使用者執行的惡意程式，帳號外洩時到 Authentication 停用或改密碼。

`vm-helper.exe` 由 `agent/vm-helper.cs` 以 Windows 內建的 csc.exe 編譯，負責截圖與 DPAPI 加解密：以 PowerShell 擷取螢幕會被 Defender（AMSI）判定為惡意腳本。截圖為整個螢幕，畫面鎖定、遠端桌面視窗最小化或斷線時無法截圖。

machineId 為該 VM 的 Firebase Auth 帳號 uid，每台 VM 使用不同帳號；bot 以 `FB_BOT_EMAIL` 帳號登入後才能讀寫，與 `linebot` 的公開規則分開。

| 欄位 | 說明 |
| --- | --- |
| machineId | 與文件 ID 相同 |
| name | 電腦名稱（VM 的 hostname） |
| channelId | 綁定的 LINE bot，每個 bot 只綁定一台電腦，綁定新電腦時解除舊的；未綁定時沒有此欄位 |
| pairCode / pairCodeAt | 尚未綁定時小程式產生的 6 位數配對碼與產生時間，10 分鐘內有效，綁定後刪除 |
| lastSeenAt | 小程式最後上線時間，每分鐘更新；關閉視窗或 Ctrl+C 時設為 0。bot 下指令前檢查：為 0 回報「小程式已關閉」，超過 3 分鐘回報沒有回應，都不下指令 |
| macros | VM 的 `macros` 資料夾中的巨集名稱（`.ahk` 檔名），啟動時與每次心跳更新 |

管理員（`ADMIN_UID`）在 LINE 傳「綁定電腦 配對碼」綁定；指令由程式判斷，不經 AI。

## machines/{machineId}/commands/{id}

| 欄位 | 說明 |
| --- | --- |
| id | 與文件 ID 相同 |
| action | `status` 回報在線、`screenshot` 擷取螢幕畫面、`runMacro` 執行巨集、`stopMacro` 停止執行中的巨集 |
| macroName / chatId | `runMacro`：巨集名稱與要求執行的聊天室（完成通知的推播對象） |
| status | `pending` → `running` → `done`／`failed` |
| result | 執行結果或失敗原因；`screenshot` 為電腦名稱 |
| imagePath / signature | `screenshot`：截圖在 Storage 的路徑（`screenshots/{machineId}/{id}.jpg`，JPEG，寬度最大 1280）與 32x18 灰階值（base64） |
| createdAt / finishedAt | |

管理員用一般對話要求看 VM 畫面（例如「現在截圖給我看」）時，AI 回傳 `takeVmScreenshot`，程式截圖後把畫面描述交給 AI 重新回覆（不帶 userId、chatId，不重複處理排程、設定），截圖附在回覆後。

管理員傳「VM 狀態」、「VM 截圖」、「VM 執行 巨集名稱」、「VM 停止」、以一般對話要求截圖或執行巨集，或附 VM 截圖的排程執行時寫入，bot 最多等 20 秒的結果（VM 卡死等情況回報沒有回應；回覆 token 失效時改用推播）。小程式只執行建立 15 秒內的指令（VM 關機時累積的指令不會補執行），依序執行，只做上述四個動作；巨集啟動後即回報，執行期間仍可接收停止、截圖等指令。

## machines/{machineId}/macroRuns/{id}

巨集的執行紀錄，id 與 `runMacro` 指令相同，由小程式寫入。

| 欄位 | 說明 |
| --- | --- |
| id / name / chatId | 與指令相同 |
| status | `running` → `done` 完成、`stopped` 被停止（LINE 或 VM 內按 F10）、`failed` 失敗、`interrupted` 小程式關閉時仍在執行（下次啟動時標記） |
| startedAt / finishedAt / durationMs | 開始、結束時間與耗時（毫秒） |
| error | 失敗原因（player.ahk 輸出的訊息或結束代碼） |
| imagePath | 結束時的截圖（Storage），截圖失敗時沒有此欄位 |
| notified | bot 是否已推播完成通知 |

巨集是 VM 的 `macros` 資料夾中由 `record.ahk`（AutoHotkey v2）錄製的腳本：以遊戲視窗客戶區座標記錄約每 10 毫秒的滑鼠軌跡、點擊、滾輪、按鍵（掃描碼）與間隔，寫成巨集檔中 `;@` 開頭的註解行，`player.ahk` 讀取後照原本的軌跡與節奏重現（不瞬移）；播放前切到錄製時的遊戲視窗，找不到或視窗大小不同時失敗，VM 內按 F10 緊急停止。小程式以 VM 安裝的 AutoHotkey v2（`Program Files` 或使用者的 `Programs` 下）執行，同時只執行一個；停止時先正常關閉讓 player.ahk 放開按住的按鍵，3 秒後仍未結束才強制結束；小程式關閉時一併結束巨集。

Cloud Scheduler 每 5 分鐘呼叫 `POST /schedule/run` 時，bot 一併推播已結束、`notified` 為 false 的紀錄（附截圖）到 chatId 並寫入 history，所以完成通知最多延遲 5 分鐘。紀錄由不受信任的 VM 寫入，bot 只推播有對應 `runMacro` 指令（名稱、聊天室相符）的紀錄，避免被偽造推播到其他聊天室。

管理員以一般對話提到巨集時，AI 回傳 `needMacroInfo`，程式讀取在線狀態、巨集清單與各巨集的統計（執行次數、完成次數、平均耗時、最近一次），交給 AI 重新回覆（不帶 userId、chatId）；只有這次的 AI 可回傳 `runMacro`、`stopMacro`。平常聊天不讀取巨集資料。「VM 巨集」指令不經 AI 直接回覆同樣的資料。

Firestore 規則（`BOT_UID` 換成 `FB_BOT_EMAIL` 帳號的 uid）：

```
match /machines/{machineId} {
  allow read, write: if request.auth.uid == 'BOT_UID';
  allow get: if request.auth.uid == machineId;
  allow create: if request.auth.uid == machineId
    && request.resource.data.machineId == machineId
    && request.resource.data.keys().hasOnly(['machineId', 'name', 'lastSeenAt', 'macros', 'pairCode', 'pairCodeAt']);
  allow update: if request.auth.uid == machineId
    && request.resource.data.diff(resource.data).affectedKeys().hasOnly(['name', 'lastSeenAt', 'macros', 'pairCode', 'pairCodeAt']);
  match /commands/{commandId} {
    allow read, write: if request.auth.uid == 'BOT_UID';
    allow read: if request.auth.uid == machineId;
    allow update: if request.auth.uid == machineId
      && request.resource.data.diff(resource.data).affectedKeys().hasOnly(['status', 'result', 'imagePath', 'signature', 'finishedAt']);
  }
  match /macroRuns/{runId} {
    allow read, write: if request.auth.uid == 'BOT_UID';
    allow read: if request.auth.uid == machineId;
    allow create: if request.auth.uid == machineId
      && request.resource.data.status == 'running'
      && request.resource.data.notified == false;
    allow update: if request.auth.uid == machineId
      && request.resource.data.diff(resource.data).affectedKeys().hasOnly(['status', 'finishedAt', 'durationMs', 'error', 'imagePath']);
  }
}
```

Storage 規則（`BOT_UID` 同上；Storage 已有其他規則時，只把 `match /screenshots/...` 加進 `match /b/{bucket}/o` 內）：

```
rules_version = '2';
service firebase.storage {
  match /b/{bucket}/o {
    match /screenshots/{machineId}/{file} {
      allow read: if request.auth.uid == 'BOT_UID';
      allow create: if request.auth.uid == machineId
        && request.resource.contentType == 'image/jpeg'
        && request.resource.size < 2 * 1024 * 1024;
    }
  }
}
```

LINE 以下載網址（帶 token）取圖，不受上述規則限制。截圖保留 7 天：在 Google Cloud 主控台 → Cloud Storage → bucket → 生命週期，新增規則「刪除物件」，條件為「存在時間 7 天」且「物件名稱前置字串 `screenshots/`」。刪除後 LINE 中的舊截圖也會無法開啟。
## 已移除

- `linebot/{channelId}/history` 子集合：所有聊天室共用一份，AI 會看到其他群組的對話，已改為 `chats/{chatId}/history`；舊資料保留未刪除、不再讀寫

- `messages` 子集合：原本存 AI 原始 JSON 輸出並作為上下文，與 history 重複，已停用並由遷移 001 刪除
- `randomReply`、`randomReplyMax`、`randomReplyMin`：舊的隨機回覆功能
- `mod: [Message]`：沒有任何處理邏輯，已移除
- `mod: [System]`（`System Set` 指令）：改由管理員請 AI 修改 systemContent，並記錄於 systemLogs

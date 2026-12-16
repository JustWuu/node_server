// 在 VM 裡執行的監看小程式：pnpm agent（需先 pnpm agent:build 產生 vm-helper.exe），或打包後的 vm-agent.exe
// 以電腦專用的 Firebase 帳號登入，接收 LINE bot 寫入 machines/{uid}/commands 的指令：回報在線狀態、擷取螢幕畫面、執行或停止巨集
import dotenv from "dotenv"
import { ChildProcess, execFile, spawn } from "child_process"
import { existsSync, mkdirSync, readdirSync } from "fs"
import { readFile, unlink, writeFile } from "fs/promises"
import { hostname, tmpdir } from "os"
import { dirname, join } from "path"
import { createInterface } from "readline"
import { initializeApp } from "firebase/app"
import { getAuth, signInWithEmailAndPassword } from "firebase/auth"
import { getStorage, ref, uploadBytes } from "firebase/storage"
import {
  getFirestore,
  collection,
  doc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  onSnapshot,
  query,
  where,
  DocumentReference,
} from "firebase/firestore"
import type { MachineAction, MachineCommand, MacroRun } from "../src/types.js"

// 打包時 agent/build.mjs 會把 AGENT_PACKAGED 與 Firebase 專案設定（公開資訊）寫入 exe
const packaged = process.env.AGENT_PACKAGED === "1"
// 打包後 vm-helper.exe、帳密檔放在 exe 旁；以 pnpm agent 執行時讀取專案的 .env，帳密檔放在 agent/
if (!packaged) dotenv.config()
const baseDir = packaged
  ? dirname(process.execPath)
  : join(process.cwd(), "agent")
const helperPath = packaged
  ? join(baseDir, "vm-helper.exe")
  : join(process.cwd(), "dist-agent", "vm-helper.exe")
// 以目前 Windows 使用者的 DPAPI 加密，複製到其他電腦或使用者無法解密
const credentialsPath = join(baseDir, "credentials.dat")
// record.ahk 錄製的巨集（AutoHotkey v2 腳本），檔名即巨集名稱
const macrosDir = join(baseDir, "macros")

// 超過時間才收到的指令不執行（電腦關機或小程式沒開時累積的指令），需小於 bot 等待結果的 20 秒
const STALE_MS = 15_000
// bot 超過 3 分鐘沒收到心跳就視為離線，不再下指令
const HEARTBEAT_MS = 60 * 1000
const HELPER_TIMEOUT_MS = 60_000

const app = initializeApp({
  apiKey: process.env.FB_API_KEY,
  authDomain: process.env.FB_AUTH_DOMAIN,
  projectId: process.env.FB_PROJECT_ID,
  storageBucket: process.env.FB_STORAGE_BUCKET,
  messagingSenderId: process.env.FB_MESSAGING_SENDER_ID,
  appId: process.env.FB_APP_ID,
})
const db = getFirestore(app)
const storage = getStorage(app)

/**
 * 執行 vm-helper.exe（截圖、DPAPI 加解密），input 由 stdin 傳入，避免帳密出現在命令列
 */
const helper = (args: string[], input = ""): Promise<string> =>
  new Promise((resolve, reject) => {
    const child = execFile(
      helperPath,
      args,
      { timeout: HELPER_TIMEOUT_MS, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) reject(new Error(stderr.trim() || error.message))
        else resolve(stdout.trim())
      }
    )
    child.stdin?.end(input)
  })

/**
 * 讀取加密保存的帳密；沒有時請使用者輸入（登入成功後才保存）
 */
const loadCredentials = async (): Promise<{
  email: string
  password: string
  saved: boolean
}> => {
  if (existsSync(credentialsPath)) {
    const json = await helper(
      ["unprotect"],
      await readFile(credentialsPath, "utf8")
    )
    return { ...JSON.parse(json), saved: true }
  }
  console.log(
    "第一次執行，請輸入這台電腦的 Firebase 帳號（加密後保存在 credentials.dat）"
  )
  // 以 async iterator 逐行讀取：會暫存提早送達的行（例如一次貼上兩行），不會遺失
  const rl = createInterface({ input: process.stdin })
  const lines = rl[Symbol.asyncIterator]()
  const ask = async (question: string) => {
    process.stdout.write(question)
    return String((await lines.next()).value ?? "").trim()
  }
  const email = await ask("Email：")
  const password = await ask("密碼：")
  rl.close()
  return { email, password, saved: false }
}

/**
 * 擷取螢幕畫面上傳到 Storage，回傳縮圖灰階值
 */
const captureToStorage = async (imagePath: string): Promise<string> => {
  const file = join(tmpdir(), `vm-agent-${Date.now()}.jpg`)
  try {
    const signature = await helper(["screenshot", file]).catch((error) => {
      throw new Error(
        `無法擷取畫面：${error.message}（畫面鎖定、遠端桌面視窗最小化或斷線時無法截圖）`
      )
    })
    await uploadBytes(ref(storage, imagePath), await readFile(file), {
      contentType: "image/jpeg",
    })
    return signature
  } finally {
    await unlink(file).catch(() => {})
  }
}

const listMacros = (): string[] =>
  existsSync(macrosDir)
    ? readdirSync(macrosDir)
        .filter((file) => file.toLowerCase().endsWith(".ahk"))
        .map((file) => file.slice(0, -4))
    : []

// AutoHotkey v2 官方安裝程式的預設位置（所有使用者、目前使用者）
const findAutoHotkey = () =>
  [
    join(
      process.env.ProgramFiles || "",
      "AutoHotkey",
      "v2",
      "AutoHotkey64.exe"
    ),
    join(
      process.env.LOCALAPPDATA || "",
      "Programs",
      "AutoHotkey",
      "v2",
      "AutoHotkey64.exe"
    ),
  ].find((path) => existsSync(path))

// 同時只執行一個巨集，避免兩個巨集同時操作滑鼠
let runningMacro:
  | { name: string; child: ChildProcess; stopped: boolean }
  | undefined

/**
 * 結束執行中的巨集：先正常關閉讓 player.ahk 放開按住的按鍵，3 秒後仍未結束才強制結束
 */
const killMacro = (child: ChildProcess) => {
  if (!child.pid) return
  const pid = String(child.pid)
  execFile("taskkill", ["/PID", pid, "/T"], () => {})
  setTimeout(() => {
    if (child.exitCode === null) {
      execFile("taskkill", ["/PID", pid, "/T", "/F"], () => {})
    }
  }, 3000)
}

interface HandlerResult {
  result: string
  imagePath?: string
  signature?: string
}

interface HandlerContext {
  // 指令 ID，也作為截圖檔名與巨集執行紀錄的 ID
  id: string
  machineRef: DocumentReference
}

// 固定的動作，不執行指令以外的任何內容
const handlers: Record<
  MachineAction,
  (command: MachineCommand, context: HandlerContext) => Promise<HandlerResult>
> = {
  status: async () => ({ result: `電腦「${hostname()}」在線` }),
  screenshot: async (_command, { id, machineRef }) => {
    const imagePath = `screenshots/${machineRef.id}/${id}.jpg`
    const signature = await captureToStorage(imagePath)
    // 截圖時 result 為電腦名稱，bot 用來標示畫面來源
    return { result: hostname(), imagePath, signature }
  },
  runMacro: async (command, { id, machineRef }) => {
    const name = command.macroName || ""
    if (runningMacro) {
      throw new Error(
        `目前正在執行「${runningMacro.name}」，請等它結束或先停止`
      )
    }
    const macros = listMacros()
    if (!macros.includes(name)) {
      throw new Error(
        `找不到巨集「${name}」，現有：${macros.join("、") || "無"}`
      )
    }
    const autoHotkey = findAutoHotkey()
    if (!autoHotkey) throw new Error("VM 未安裝 AutoHotkey v2")

    const runRef = doc(machineRef, "macroRuns", id)
    const startedAt = Date.now()
    const run: MacroRun = {
      id,
      name,
      chatId: command.chatId || "",
      status: "running",
      startedAt,
      notified: false,
    }
    await setDoc(runRef, run)

    // /ErrorStdOut：腳本語法錯誤輸出到 stderr 而不是跳出視窗
    const child = spawn(
      autoHotkey,
      ["/ErrorStdOut=UTF-8", join(macrosDir, `${name}.ahk`)],
      { windowsHide: true }
    )
    const current = { name, child, stopped: false }
    runningMacro = current
    let stderr = ""
    child.stderr?.on("data", (data) => (stderr += data))

    let finished = false
    const finish = async (code: number | null, error?: string) => {
      if (finished) return
      finished = true
      runningMacro = undefined
      // 結束代碼見 player.ahk：0 完成、3 在 VM 內按 F10 停止
      const status: MacroRun["status"] =
        current.stopped || code === 3
          ? "stopped"
          : code === 0
            ? "done"
            : "failed"
      const finishedAt = Date.now()
      // 結束時截圖，失敗（例如畫面鎖定）時不附圖
      const imagePath = `screenshots/${machineRef.id}/${id}.jpg`
      const captured = await captureToStorage(imagePath).then(
        () => true,
        () => false
      )
      await updateDoc(runRef, {
        status,
        finishedAt,
        durationMs: finishedAt - startedAt,
        ...(status === "failed" && {
          error: error || stderr.trim() || `結束代碼 ${code}`,
        }),
        ...(captured && { imagePath }),
      }).catch((err) => console.log("macro run update error:", err))
      console.log(`巨集「${name}」結束：${status}`)
    }
    child.on("close", (code) => finish(code))
    child.on("error", (error) => finish(null, error.message))
    return { result: `已開始執行「${name}」` }
  },
  stopMacro: async () => {
    if (!runningMacro) throw new Error("目前沒有在執行的巨集")
    runningMacro.stopped = true
    killMacro(runningMacro.child)
    return { result: `已停止「${runningMacro.name}」` }
  },
}

// 打包成 exe 時不能使用 top-level await，啟動流程放在 main
const main = async () => {
  const credentials = await loadCredentials()
  const { user } = await signInWithEmailAndPassword(
    getAuth(app),
    credentials.email,
    credentials.password
  ).catch(async (error) => {
    // 保存的帳密失效（改密碼、帳號停用）時刪除，下次執行重新輸入
    if (credentials.saved) await unlink(credentialsPath).catch(() => {})
    throw new Error(
      `登入失敗（${error.code || error.message}），請重新執行並輸入帳號密碼`
    )
  })
  if (!credentials.saved) {
    await writeFile(
      credentialsPath,
      await helper(
        ["protect"],
        JSON.stringify({
          email: credentials.email,
          password: credentials.password,
        })
      )
    )
    console.log("帳號已加密保存，下次執行不用再輸入")
  }
  const machineRef = doc(db, "machines", user.uid)
  const name = hostname()
  mkdirSync(macrosDir, { recursive: true })

  // 尚未綁定時產生配對碼，在 LINE 對 bot 傳「綁定電腦 配對碼」完成綁定
  const machine = (await getDoc(machineRef)).data()
  if (machine?.channelId) {
    await setDoc(
      machineRef,
      {
        machineId: user.uid,
        name,
        lastSeenAt: Date.now(),
        macros: listMacros(),
      },
      { merge: true }
    )
  } else {
    const pairCode = String(Math.floor(Math.random() * 1_000_000)).padStart(
      6,
      "0"
    )
    await setDoc(
      machineRef,
      {
        machineId: user.uid,
        name,
        lastSeenAt: Date.now(),
        macros: listMacros(),
        pairCode,
        pairCodeAt: Date.now(),
      },
      { merge: true }
    )
    console.log(
      `尚未綁定，請在 10 分鐘內以管理員身分對 LINE bot 傳「綁定電腦 ${pairCode}」`
    )
  }

  let boundChannelId = machine?.channelId
  onSnapshot(machineRef, (snap) => {
    const channelId = snap.data()?.channelId
    if (channelId !== boundChannelId) {
      console.log(channelId ? `已綁定 LINE bot ${channelId}` : "已解除綁定")
      boundChannelId = channelId
    }
  })

  // 上次小程式關閉時仍在執行的巨集已無法追蹤，標記為中斷，bot 會通知
  const interrupted = await getDocs(
    query(collection(machineRef, "macroRuns"), where("status", "==", "running"))
  )
  for (const snap of interrupted.docs) {
    const run = snap.data() as MacroRun
    const finishedAt = Date.now()
    await updateDoc(snap.ref, {
      status: "interrupted",
      finishedAt,
      durationMs: finishedAt - run.startedAt,
    })
    console.log(`巨集「${run.name}」在小程式關閉時中斷`)
  }

  // 心跳一併更新巨集清單，新增或刪除巨集檔後一分鐘內反映
  setInterval(() => {
    updateDoc(machineRef, {
      lastSeenAt: Date.now(),
      macros: listMacros(),
    }).catch((error) => console.log("heartbeat error:", error))
  }, HEARTBEAT_MS)

  // 關閉視窗（SIGHUP，Windows 約 10 秒後強制結束）或 Ctrl+C 時標記離線，bot 不必等待逾時
  // VM 當機、斷電或強制結束時收不到，由 bot 以心跳逾時判斷
  const markOffline = () => {
    console.log("關閉中…")
    // 執行中的巨集一併結束，避免沒人追蹤的巨集繼續操作；紀錄於下次啟動時標記為中斷
    if (runningMacro?.child.pid) {
      execFile("taskkill", ["/PID", String(runningMacro.child.pid), "/T", "/F"])
    }
    const done = () => process.exit(0)
    updateDoc(machineRef, { lastSeenAt: 0 }).then(done, done)
    setTimeout(done, 5000)
  }
  process.once("SIGHUP", markOffline)
  process.once("SIGINT", markOffline)

  /**
   * 執行一筆指令並回報結果
   */
  const execute = async (id: string, command: MachineCommand) => {
    const commandRef = doc(machineRef, "commands", id)
    if (Date.now() - command.createdAt > STALE_MS) {
      await updateDoc(commandRef, {
        status: "failed",
        result: "指令逾時，未執行",
        finishedAt: Date.now(),
      })
      return
    }
    const handler = handlers[command.action]
    if (!handler) {
      await updateDoc(commandRef, {
        status: "failed",
        result: `不支援的動作：${command.action}`,
        finishedAt: Date.now(),
      })
      return
    }

    console.log(`執行 ${command.action}`)
    await updateDoc(commandRef, { status: "running" })
    try {
      const result = await handler(command, { id, machineRef })
      await updateDoc(commandRef, {
        status: "done",
        ...result,
        finishedAt: Date.now(),
      })
      console.log(result.result)
    } catch (error) {
      const result = error instanceof Error ? error.message : String(error)
      await updateDoc(commandRef, {
        status: "failed",
        result,
        finishedAt: Date.now(),
      })
      console.log(`失敗：${result}`)
    }
  }

  // 指令依序執行，避免同時截圖；巨集啟動後即回報，執行期間仍可接收停止、截圖等指令
  let queue = Promise.resolve()
  // 重新連線時同一筆指令可能再次出現，只執行一次
  const received = new Set<string>()
  onSnapshot(
    query(collection(machineRef, "commands"), where("status", "==", "pending")),
    (snap) => {
      for (const change of snap.docChanges()) {
        if (change.type !== "added" || received.has(change.doc.id)) continue
        received.add(change.doc.id)
        const command = change.doc.data() as MachineCommand
        queue = queue
          .then(() => execute(change.doc.id, command))
          .catch((error) => console.log("execute error:", error))
      }
    },
    (error) => console.log("commands listener error:", error)
  )

  console.log(`電腦「${name}」已上線，等待指令中`)
}

main().catch((error) => {
  console.log("啟動失敗：", error instanceof Error ? error.message : error)
  // 雙擊 exe 執行時視窗會立刻關閉，等按 Enter 才結束，才看得到錯誤
  createInterface({ input: process.stdin }).once("line", () => process.exit(1))
  console.log("按 Enter 結束")
})

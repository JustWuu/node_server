// 將 VM 監看小程式打包成 exe（Node.js Single Executable Applications）：pnpm agent:build
// 產出 dist-agent/vm-agent.zip（vm-agent.exe、vm-helper.exe、巨集的 record.ahk、player.ahk），放進 VM 解壓縮後執行 vm-agent.exe
// Firebase 專案設定從專案的 .env 讀取並寫入 exe（與前端網頁相同，屬公開資訊）；帳號密碼不寫入，第一次執行時輸入
import { execFileSync } from "child_process"
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "fs"
import { resolve } from "path"
import dotenv from "dotenv"
import { build } from "esbuild"

const out = "dist-agent"
const run = (command, args) =>
  execFileSync(command, args, { stdio: "inherit", shell: true })

const env = dotenv.config().parsed || {}
const FIREBASE_KEYS = [
  "FB_API_KEY",
  "FB_AUTH_DOMAIN",
  "FB_PROJECT_ID",
  "FB_STORAGE_BUCKET",
  "FB_MESSAGING_SENDER_ID",
  "FB_APP_ID",
]
const missing = FIREBASE_KEYS.filter((key) => !env[key])
if (missing.length) throw new Error(`.env 缺少 ${missing.join("、")}`)

mkdirSync(out, { recursive: true })

// 1. 編譯截圖、DPAPI 加解密用的輔助程式（Windows 內建的 .NET Framework 編譯器）
execFileSync(
  `${process.env.WINDIR}\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe`,
  [
    "-nologo",
    "-target:exe",
    "-codepage:65001",
    `-out:${resolve(out, "vm-helper.exe")}`,
    "-reference:System.Security.dll",
    "-reference:System.Drawing.dll",
    "-reference:System.Windows.Forms.dll",
    resolve("agent", "vm-helper.cs"),
  ],
  { stdio: "inherit" }
)

// 2. 打包成單一 CommonJS 檔（SEA 只能 require 內建模組，第三方套件需一起打包）
await build({
  entryPoints: ["agent/index.ts"],
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  outfile: `${out}/agent.cjs`,
  define: Object.fromEntries([
    ["process.env.AGENT_PACKAGED", '"1"'],
    ...FIREBASE_KEYS.map((key) => [
      `process.env.${key}`,
      JSON.stringify(env[key]),
    ]),
  ]),
  // 打包後只剩內建模組的 require，SEA 仍會印出「只支援內建模組」的警告，移除預設的警告輸出
  banner: { js: 'process.removeAllListeners("warning");' },
})

// 3. 產生要注入 exe 的 blob
writeFileSync(
  `${out}/sea-config.json`,
  JSON.stringify({
    main: `${out}/agent.cjs`,
    output: `${out}/sea-prep.blob`,
    disableExperimentalSEAWarning: true,
  })
)
run("node", ["--experimental-sea-config", `${out}/sea-config.json`])

// 4. 複製目前的 node.exe 並注入 blob
copyFileSync(process.execPath, `${out}/vm-agent.exe`)
run("npx", [
  "postject",
  `${out}/vm-agent.exe`,
  "NODE_SEA_BLOB",
  `${out}/sea-prep.blob`,
  "--sentinel-fuse",
  "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2",
])

// 5. 壓縮成 zip，方便放進 VM；巨集的錄製工具與播放器放在 exe 旁，錄製的巨集存在旁邊的 macros 資料夾
copyFileSync("agent/record.ahk", `${out}/record.ahk`)
copyFileSync("agent/player.ahk", `${out}/player.ahk`)
const files = ["vm-agent.exe", "vm-helper.exe", "record.ahk", "player.ahk"]
rmSync(`${out}/vm-agent.zip`, { force: true })
run("tar", ["-a", "-c", "-f", `${out}/vm-agent.zip`, "-C", out, ...files])

console.log(`完成：${out}/vm-agent.zip（內含 ${files.join("、")}）`)

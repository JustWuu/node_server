; VM 巨集播放器（AutoHotkey v2）：record.ahk 產生的巨集以 #Include 載入後呼叫 Play()
; 讀取巨集檔中 ;@ 開頭的動作，切到錄製時的遊戲視窗後照原本的軌跡與節奏重現，不瞬移；按 F10 緊急停止
; 結束代碼：0 完成、1 失敗（原因輸出到 stderr，由小程式回報）、3 在 VM 內按 F10 停止
#Requires AutoHotkey v2.0

; 播放中按下的按鍵與滑鼠鍵，結束（含 F10、被小程式停止以外的結束）時放開，避免卡住
global heldKeys := Map()
OnExit(ReleaseHeld)

F10:: ExitApp(3)

Play() {
    CoordMode("Mouse", "Client")
    SendMode("Input")
    exe := "", width := 0, height := 0, steps := []
    Loop Read, A_ScriptFullPath {
        if RegExMatch(A_LoopReadLine, "^`;@window (.+) (\d+) (\d+)$", &m) {
            exe := m[1], width := Integer(m[2]), height := Integer(m[3])
        } else if SubStr(A_LoopReadLine, 1, 3) = "`;@ " {
            steps.Push(StrSplit(SubStr(A_LoopReadLine, 4), " "))
        }
    }
    if exe = ""
        Fail("巨集檔缺少 `;@window 設定")

    hwnd := WinExist("ahk_exe " exe)
    if !hwnd
        Fail("找不到遊戲視窗（" exe "），請先開啟遊戲")
    WinActivate(hwnd)
    if !WinWaitActive(hwnd, , 3)
        Fail("無法切換到遊戲視窗（" exe "）")
    WinGetClientPos(, , &clientWidth, &clientHeight, hwnd)
    if (clientWidth != width || clientHeight != height)
        Fail("遊戲視窗大小為 " clientWidth "x" clientHeight "，與錄製時的 " width "x" height " 不同")

    ; 依錄製時的累計時間對齊，避免每次 Sleep 的誤差累積
    start := A_TickCount, elapsed := 0
    for step in steps {
        elapsed += Integer(step[1])
        wait := start + elapsed - A_TickCount
        if wait > 0
            Sleep(wait)
        switch step[2] {
            case "m": MouseMove(Integer(step[3]), Integer(step[4]), 0)
            case "md", "kd": Press(step[3], "down")
            case "mu", "ku": Press(step[3], "up")
            case "w": Send("{" step[3] "}")
        }
    }
    ExitApp(0)
}

Press(key, direction) {
    Send("{" key " " direction "}")
    if direction = "down"
        heldKeys[key] := true
    else if heldKeys.Has(key)
        heldKeys.Delete(key)
}

ReleaseHeld(*) {
    for key in heldKeys
        Send("{" key " up}")
}

Fail(message) {
    FileAppend(message "`n", "**", "UTF-8")
    ExitApp(1)
}

; VM 巨集錄製工具（AutoHotkey v2）：先點選遊戲視窗，按 F9 開始錄製，再按 F9 停止並輸入名稱，存成 macros\名稱.ahk
; 以遊戲視窗的客戶區座標記錄滑鼠軌跡（約每 10 毫秒）、點擊、滾輪與按鍵，以及每一步的時間間隔，播放時照原樣重現（player.ahk）
; F9、F10（播放時的緊急停止）不錄；巨集檔為明文，錄製時不要輸入密碼
#Requires AutoHotkey v2.0
#SingleInstance Force
CoordMode("Mouse", "Client")

global recording := false
global events := []
global lastTick := 0, lastX := "", lastY := ""
global exeName := "", winWidth := 0, winHeight := 0
global keyHook := ""

TrayTip("先點選遊戲視窗，按 F9 開始錄製", "VM 巨集錄製")

F9:: ToggleRecord()

#HotIf recording
~*LButton:: Add("md", "LButton")
~*LButton Up:: Add("mu", "LButton")
~*RButton:: Add("md", "RButton")
~*RButton Up:: Add("mu", "RButton")
~*MButton:: Add("md", "MButton")
~*MButton Up:: Add("mu", "MButton")
~*WheelUp:: Add("w", "WheelUp")
~*WheelDown:: Add("w", "WheelDown")
#HotIf

ToggleRecord() {
    global
    if recording {
        StopRecord()
        return
    }
    hwnd := WinExist("A")
    if !hwnd {
        MsgBox("找不到目前的視窗，請先點選遊戲視窗")
        return
    }
    exeName := WinGetProcessName(hwnd)
    WinGetClientPos(, , &winWidth, &winHeight, hwnd)
    events := []
    lastTick := A_TickCount, lastX := "", lastY := ""
    recording := true
    ; L0：不收集文字也不會因長度結束；V：按鍵照常送給遊戲
    keyHook := InputHook("L0 V")
    keyHook.KeyOpt("{All}", "N")
    keyHook.KeyOpt("{F9}{F10}", "-N")
    keyHook.OnKeyDown := (hook, vk, sc) => Add("kd", KeyName(vk, sc))
    keyHook.OnKeyUp := (hook, vk, sc) => Add("ku", KeyName(vk, sc))
    keyHook.Start()
    SetTimer(RecordMouse, 10)
    TrayTip("錄製中：" exeName "（" winWidth "x" winHeight "），再按 F9 停止", "VM 巨集錄製")
}

; 以掃描碼記錄，不受輸入法、鍵盤配置影響；沒有掃描碼的按鍵改用虛擬鍵碼
KeyName(vk, sc) {
    return sc ? Format("sc{:03X}", sc) : Format("vk{:02X}", vk)
}

RecordMouse() {
    global
    MouseGetPos(&x, &y)
    if (x = lastX && y = lastY)
        return
    lastX := x, lastY := y
    Add("m", x " " y, false)
}

; 每個動作記錄與上一個動作的間隔；點擊、按鍵前先記錄當下的滑鼠位置
Add(type, args, sampleMouse := true) {
    global
    if sampleMouse
        RecordMouse()
    now := A_TickCount
    events.Push((now - lastTick) " " type " " args)
    lastTick := now
}

StopRecord() {
    global
    SetTimer(RecordMouse, 0)
    keyHook.Stop()
    recording := false
    if events.Length = 0 {
        TrayTip("沒有錄到任何操作", "VM 巨集錄製")
        return
    }
    loop {
        input := InputBox("巨集名稱（共 " events.Length " 個動作）", "儲存巨集")
        if input.Result != "OK" {
            if MsgBox("不儲存這次的錄製？", "VM 巨集錄製", "YesNo") = "Yes"
                return
            continue
        }
        name := Trim(input.Value)
        if name = "" || RegExMatch(name, '[\\/:*?"<>|]') {
            MsgBox('名稱不可空白，也不可包含 \ / : * ? " < > |')
            continue
        }
        path := A_ScriptDir "\macros\" name ".ahk"
        if FileExist(path) && MsgBox("「" name "」已存在，要覆蓋嗎？", "VM 巨集錄製", "YesNo") != "Yes"
            continue
        break
    }
    text := "`; 由 record.ahk 於 " FormatTime(, "yyyy-MM-dd HH:mm") " 錄製，可手動修改`n"
        . "`; `;@ 開頭的每一行為一個動作：與上一個動作的間隔毫秒 類型 參數`n"
        . "`; 類型：m 移動 x y、md/mu 滑鼠鍵按下/放開、w 滾輪、kd/ku 按鍵按下/放開（掃描碼）`n"
        . "#Requires AutoHotkey v2.0`n"
        . "#Include %A_ScriptDir%\..\player.ahk`n"
        . "Play()`n"
        . "`;@window " exeName " " winWidth " " winHeight "`n"
    for event in events
        text .= "`;@ " event "`n"
    DirCreate(A_ScriptDir "\macros")
    if FileExist(path)
        FileDelete(path)
    FileAppend(text, path, "UTF-8")
    TrayTip("已儲存：" name, "VM 巨集錄製")
}

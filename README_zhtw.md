[English](README.md) | [简体中文](README_zhcn.md) | *繁體中文*

# dsh-rewind

Claude Code 風格的 DSH Web 對話回退外掛，基於上游 [LJH-dot/dsh-rewind](https://github.com/LJH-dot/dsh-rewind) fork 並適配 DSH 0.3.0-rc.4。本分支停用了檔案還原與保險櫃找回，只保留對話回退。

## 功能

- 註冊宿主命令 `/rewind` 與 `/unrewind`。
- `/rewind` 不帶參數時列出最近 20 條可回退的使用者訊息，1 表示最新。`/rewind <n>` 回退到第 n 條訊息發出之前：該訊息及其後的內容從模型可見 surface 移除，原話填回輸入框。
- 回退透過追加空內容的 `user/message` 佔位事件（`replace` surface 操作）實現，模型上下文不會出現回退標記。
- 宿主投影 `rewindAnchors` 給出目前可見的回退點，以及被回退聊天節點的 key 列表，用戶端據此在聊天流裡遮蔽對應節點。
- 回合因回退後殘留的孤兒 `tool` 訊息報錯時，外掛會自動修復。
- 本分支停用了檔案快照、檔案還原和保險櫃找回：`/unrewind` 返回停用提示，`--code` 會被拒絕，只支援 `/rewind <n> --conversation`。

## 前置條件

- DSH 0.3.0-rc.4 或 0.3.x 更新版本。

## 用法

安裝並啟用本 bundle 後，在輸入框輸入 `/rewind`。彈層會列出最近的使用者訊息，選中一條即執行 `/rewind <n>`。也可以直接輸入 `/rewind <n>`，後面可選帶 `--conversation`。

## 配置

本外掛沒有配置項。

## 從原始碼安裝

把倉庫放到本機目錄，例如 `D:\00FOL\dsh-rewind`，然後在 DSH 的 desktop profile 用 plugin_manager 按 link 安裝：

```text
install_bundle target=link:D:/00FOL/dsh-rewind
```

也可以直接用安裝規格 `github:VZqwq/dsh-rewind` 從 GitHub 安裝。

## 開發

檢查宿主與用戶端模組語法並執行投影單元測試：

```console
node --check lib/index.js
node --check lib/client.js
node test/projection.test.mjs
```

## 授權條款

MIT，基於 [LJH-dot/dsh-rewind](https://github.com/LJH-dot/dsh-rewind)。

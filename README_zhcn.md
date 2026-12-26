[English](README.md) | *简体中文* | [繁体中文](README_zhtw.md)

# dsh-rewind

Claude Code 风格的 DSH Web 对话回退插件，基于上游 [LJH-dot/dsh-rewind](https://github.com/LJH-dot/dsh-rewind) fork 并适配 DSH 0.3.0-rc.4。本分支停用了文件恢复与保险柜找回，只保留对话回退。

## 功能

- 注册宿主命令 `/rewind` 与 `/unrewind`。
- `/rewind` 不带参数时列出最近 20 条可回退的用户消息，1 表示最新。`/rewind <n>` 回退到第 n 条消息发出之前：该消息及其后的内容从模型可见 surface 移除，原话填回输入框。
- 回退通过追加空内容的 `user/message` 占位事件（`replace` surface 操作）实现，模型上下文不会出现回退标记。
- 宿主投影 `rewindAnchors` 给出当前可见的回退点，以及被回退聊天节点的 key 列表，客户端据此在聊天流里遮蔽对应节点。
- 回合因回退后残留的孤儿 `tool` 消息报错时，插件会自动修复。
- 本分支停用了文件快照、文件恢复和保险柜找回：`/unrewind` 返回停用提示，`--code` 会被拒绝，只支持 `/rewind <n> --conversation`。

## 前置条件

- DSH 0.3.0-rc.4 或 0.3.x 更新版本。

## 用法

安装并启用本 bundle 后，在输入框输入 `/rewind`。弹层会列出最近的用户消息，选中一条即执行 `/rewind <n>`。也可以直接输入 `/rewind <n>`，后面可选带 `--conversation`。

## 配置

本插件没有配置项。

## 从源码安装

把仓库放到本地目录，例如 `D:\00FOL\dsh-rewind`，然后在 DSH 的 desktop profile 用 plugin_manager 按 link 安装：

```text
install_bundle target=link:D:/00FOL/dsh-rewind
```

也可以直接用安装规格 `github:VZqwq/dsh-rewind` 从 GitHub 安装。

## 开发

检查宿主与客户端模块语法并运行投影单元测试：

```console
node --check lib/index.js
node --check lib/client.js
node test/projection.test.mjs
```

## 许可证

MIT，基于 [LJH-dot/dsh-rewind](https://github.com/LJH-dot/dsh-rewind)。

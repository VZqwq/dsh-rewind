*English* | [简体中文](README_zhcn.md) | [繁體中文](README_zhtw.md)

# dsh-rewind

Claude Code-style `/rewind` conversation rewind for DSH Web, maintained as a fork of [LJH-dot/dsh-rewind](https://github.com/LJH-dot/dsh-rewind) and updated for DSH 0.3.0-rc.4. This fork disables file restore and vault recovery and keeps only conversation rewind.

## What it does

- Registers the host commands `/rewind` and `/unrewind`.
- `/rewind` without arguments lists up to 20 rewindable user messages, newest first. `/rewind <n>` rewinds to before the n-th message: that message and everything after it leave the model-visible surface, and the original text is filled back into the composer.
- A rewind appends an empty-content `user/message` placeholder with a `replace` surface operation, so the model context never sees rewind markers.
- The host projection `rewindAnchors` exposes the visible rewind anchors plus the node keys of shadowed chat rows; the client hides those rows in the chat flow.
- When a turn fails because of orphan `tool` messages left by a mid-turn rewind, the plugin repairs them automatically.
- File snapshots, file restore, and vault recovery are disabled in this fork: `/unrewind` returns a disabled notice, `--code` is rejected, and `/rewind <n> --conversation` is the only supported form.

## Requirements

- DSH 0.3.0-rc.4 or newer in the 0.3.x line.

## Usage

Install and enable the bundle, then type `/rewind` in the composer. A popup lists the latest user messages; picking one runs `/rewind <n>`. You can also type `/rewind <n>` directly, optionally followed by `--conversation`.

## Configuration

The plugin has no configuration items.

## Install from source

Place the repository in a local directory, for example `D:\00FOL\dsh-rewind`, then install it as a link in the DSH desktop profile with plugin_manager:

```text
install_bundle target=link:D:/00FOL/dsh-rewind
```

You can also install it from GitHub with the spec `github:VZqwq/dsh-rewind`.

## Development

Check the host module syntax and run the projection unit test:

```console
node --check lib/index.js
node --check lib/client.js
node test/projection.test.mjs
```

## License

MIT. Based on [LJH-dot/dsh-rewind](https://github.com/LJH-dot/dsh-rewind).

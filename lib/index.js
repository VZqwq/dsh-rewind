/**
 * dsh-rewind：DSH 会话回退插件，复刻 Claude Code /rewind 的对话回退语义。
 * 维护分支：基于上游 0.11.13 适配 DSH 0.3.0-rc.4 客户端与宿主接口。
 * 本 fork 按维护者要求停用了文件恢复与保险柜找回，只保留对话回退：
 *   /rewind            列出最近 20 条可回退的用户消息（1 = 最新）
 *   /rewind <n>        回到第 n 条用户消息发出之前（该消息本身也从对话移除，原话回显）
 *   /rewind <n> --conversation  与不加参数等价，保留参数写法兼容旧习惯
 *   /unrewind          返回停用提示
 * 数据流：输入框 → 命令分发器 → handler → 参数解析
 *       → surface 名单找目标 seq → append 空内容 user/message 占位（surfaceOp replace）→ 回执。
 */

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// 第一件：名字，DSH 用它登记本插件
const name = "dsh-rewind";

// 第二件：要哪些服务，commands = 命令注册服务
const inject = ["commands"];

// git 快照账本目录，文件恢复已停用，仅保留路径常量给兼容旧日志的代码引用
const gitLedgerDir = join(homedir(), ".dsh", "rewind-git");
// 保险柜目录，找回功能已停用，仅保留路径常量给兼容旧日志的代码引用
const vaultDir = join(homedir(), ".dsh", "rewind-vault");

// surface 占位节点：空内容 user/message 是 surface-eligible 且 token meter 不校验
// user/message 是否在 step 内（assistant/message 会被 token meter 强制要求匹配
// step/start，否则 /compact 直接 internal error）。占位文本为空，模型上下文不会
// 看到任何 rewind/unrewind 字样、保险柜路径或回退标记。
const PLACEHOLDER_PROVIDER = "dsh-rewind";
const REWIND_PLACEHOLDER_MODEL = "rewind-placeholder";
const UNREWIND_PLACEHOLDER_MODEL = "unrewind-placeholder";
const REPAIR_PLACEHOLDER_MODEL = "repair-placeholder";

function placeholderEventData(id, model) {
  return {
    id,
    role: "user",
    content: [{ type: "text", text: "" }],
    source: { kind: "plugin", plugin: PLACEHOLDER_PROVIDER, marker: model }
  };
}

function isDshPlaceholder(event, model) {
  const source = event?.data?.source ?? null;
  return event?.type === "user/message"
    && source?.kind === "plugin"
    && source.plugin === PLACEHOLDER_PROVIDER
    && source.marker === model;
}

// 第三件：通电后干什么，挂消息边界钩子并注册 rewind / unrewind 命令
function apply(ctx) {
  ctx.on(
    "session/event",
    (session, event) => {
      // 回合以 provider 的孤儿 tool 消息错误结束时，自动清掉孤儿 tool/result。
      // 用户不需要知道 repair 存在，也不用手动敲命令。
      const reasonMessage = event.data?.reason?.error?.message ?? "";
      if (event.type === "turn/end"
        && event.data?.reason?.kind === "error"
        && reasonMessage.includes("Messages with role 'tool'")) {
        setTimeout(() => {
          repairOrphanToolResults(session).catch((error) => {
            if (ctx.logger?.warn) ctx.logger.warn(`dsh-rewind: auto repair failed: ${String(error)}`);
          });
        }, 0);
        return;
      }
      if (event.type !== "user/message" || event.data?.source?.kind !== "user") return;
      // 恢复备份功能已停用：不再拍 git 快照。
    },
    { global: true }
  );

  // 把当前模型可见 surface 投影成 rewindAnchors，供浏览器端弹层和气泡遮蔽读取。
  // 客户端的人类聊天记录故意保留被 shadow 的气泡，所以弹层不能读客户端 nodes，
  // 必须读宿主按 surface replacement 折叠出来的当前可见回退点。
  ctx.inject(["sessionProjections"], async (projectionCtx) => {
    try {
      await projectionCtx.sessionProjections.register(rewindAnchorsProjection);
    } catch (error) {
      if (ctx.logger?.warn) ctx.logger.warn(`dsh-rewind: projection register failed: ${String(error)}`);
    }
  });

  ctx.effect(function* () {
    yield ctx.commands.register({
      name: "rewind",
      description: "Rewind the conversation to before an earlier user prompt",
      // 必须声明 input：不声明，Web 输入框只认裸命令名，带参数的整行（/rewind 2）
      // 不会进命令，而是漏进对话发给模型。
      input: { hint: "编号（来自 /rewind 列表，1=最新）；可加 --conversation" },
      handler: (invocation) => {
        const session = invocation.agent.session;
        const input = invocation.rawInput.trim();
        if (input === "") return listHistory(session);
        return rewindTo(session, input);
      }
    });
    yield ctx.commands.register({
      name: "unrewind",
      // 纯裸命令：不声明 input，Web 输入框敲 /unrewind 直接 Enter 就执行，
      // 不会再进入命令已选中、还在等参数的状态；也不接受任何编号或参数。
      description: "Undo the latest /rewind (disabled in this fork)",
      handler: () => ({ kind: "error", text: "恢复备份功能已停用，/unrewind 不可用。" })
    });
  });
}

/** S2：/rewind（无参数）→ 列出最近 20 条可回退点，1 = 最新。 */
function listHistory(session) {
  const anchors = listRewindAnchors(session).reverse().slice(0, 20);
  if (anchors.length === 0) {
    return { kind: "success", text: "还没有可回退的历史。" };
  }
  const list = anchors.map((a, i) => `${i + 1}. ${previewText(a.text)}`);
  const usage = [
    "",
    "回退 = 回到所选消息发送之前（该消息会从对话移除，原话回显给你重发）。",
    "/rewind <编号> --conversation  只回对话（文件恢复已停用）"
  ].join("\n");
  return { kind: "success", text: `${list.join("\n")}\n${usage}` };
}

/** 从消息投影或原始事件里取纯文本（兼容 deriveMessages 的 message 和事件对象）。 */
function messageText(messageOrEvent) {
  const content = messageOrEvent?.content ?? messageOrEvent?.data?.content ?? [];
  return content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join(" ")
    .trim();
}

function previewText(text) {
  return text.length > 60 ? `${text.slice(0, 60)}…` : text;
}

/** 读取一个 seq 的事件，兼容 0.3.0-rc.4 的 eventAt 与旧版 events 数组。 */
function eventAt(session, seq) {
  if (typeof session.eventAt === "function") return session.eventAt(seq);
  return session.events?.[seq];
}

/** 读取整段事件快照，兼容 0.3.0-rc.4 的 snapshotEvents 与旧版 events 数组。 */
function sessionEvents(session) {
  if (typeof session.snapshotEvents === "function") return session.snapshotEvents();
  return session.events ?? [];
}

/**
 * 等当前正在跑的模型回合收口，再执行 rewind。
 * 为什么必须等：rewind 的 surface replacement 会在回合中间把 assistant 消息 shadow 掉；
 * 随后落盘的 tool/result 会 append 到 surface 尾部，模型上下文里就出现
 * 没有前置 assistant tool_calls 的 tool 消息，provider 直接 400，
 * 下一个回合永远卡在 Deep diving。
 */
function waitForTurnSettle(session, timeoutMs = 60000) {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const tick = () => {
      const events = sessionEvents(session);
      const start = events.findLast((event) => event.type === "turn/start");
      if (start === undefined) return resolve(true);
      const ended = events.findLast(
        (event) => event.type === "turn/end" && event.data?.turn === start.data?.turn
      );
      if (ended !== undefined && ended.seq > start.seq) return resolve(true);
      if (Date.now() >= deadline) return resolve(false);
      setTimeout(tick, 100);
    };
    tick();
  });
}

/**
 * 清理回合中间被 rewind shadow 掉 assistant tool_calls 后残留在 surface 上的孤儿 tool/result。
 * 它们会让 provider 报 Messages with role 'tool' must be a response to a preceding message with 'tool_calls'，
 * 会话从此发消息无响应。逐条用空内容 user/message 占位替换，derive 跳过，模型看不见。
 */
async function repairOrphanToolResults(session) {
  const settled = await waitForTurnSettle(session);
  if (!settled) {
    return { kind: "error", text: "当前回合还没结束，稍等它跑完再执行 /rewind repair。" };
  }
  const nodes = session.surface.nodes;
  const toolCallIds = new Set();
  for (const seq of nodes) {
    const event = eventAt(session, seq);
    if (event?.type !== "assistant/message") continue;
    for (const block of event.data.message.content ?? []) {
      if (block?.type === "tool-call") {
        const id = block.id ?? block.callId;
        if (typeof id === "string") toolCallIds.add(id);
      }
    }
  }
  const orphanSeqs = [];
  for (const seq of nodes) {
    const event = eventAt(session, seq);
    if (event?.type !== "tool/result") continue;
    const callId = event.data.message.source?.callId;
    if (typeof callId === "string" && !toolCallIds.has(callId)) orphanSeqs.push(seq);
  }
  if (orphanSeqs.length === 0) {
    return { kind: "success", text: "没有发现需要修复的孤儿工具结果。" };
  }
  for (const seq of orphanSeqs) {
    session.append(
      "user/message",
      placeholderEventData(`repair-${randomUUID()}`, REPAIR_PLACEHOLDER_MODEL),
      {
        surfaceOp: { op: "replace", startSeq: seq, endSeq: seq },
        sourceEventSeqs: [seq]
      }
    );
  }
  return {
    kind: "success",
    text: `已清掉 ${orphanSeqs.length} 条孤儿工具结果，会话可以继续发消息了。`
  };
}

/**
 * 计算一条事件在浏览器端 Chat 节点里对应的节点 key（格式为 kind 长度加冒号加 kind 加 id），
 * 客户端据此把被 shadow 的节点从聊天流里遮蔽。只覆盖 surface 事件能对应的节点。
 */
function clientNodeKeysForEvent(event) {
  const keys = [];
  const data = event.data ?? {};
  if (event.type === "user/message") {
    const source = data.source ?? {};
    if (source.kind === "compact-checkpoint") {
      if (typeof source.sourceCommandId === "string" && source.sourceCommandId !== "") {
        keys.push(`7:command${source.sourceCommandId}`);
      } else if (typeof source.compactionId === "string" && source.compactionId !== "") {
        keys.push(`10:compaction${source.compactionId}`);
      }
      return keys;
    }
    if (data.id !== undefined) keys.push(`13:input-message${String(data.id)}`);
    return keys;
  }
  if (event.type === "assistant/message") {
    if (Number.isSafeInteger(data.turn) && Number.isSafeInteger(data.step)) {
      keys.push(`14:assistant-step${data.turn}:${data.step}`);
    }
    return keys;
  }
  if (event.type === "tool/result") {
    const callId = data.message?.source?.callId;
    if (typeof callId === "string" && callId !== "") keys.push(`9:tool-call${callId}`);
    return keys;
  }
  if (event.type === "developer/message") {
    const id = data.message?.id;
    if (id !== undefined) keys.push(`17:developer-message${String(id)}`);
    return keys;
  }
  return keys;
}

/** 由回合号派生的节点 key（turn-tail / turn-process / turn-error / turn-max-tokens）。 */
function turnDerivedKeys(turn) {
  return [
    `9:turn-tail${turn}`,
    `12:turn-process${turn}`,
    `10:turn-error${turn}`,
    `15:turn-max-tokens${turn}`
  ];
}

/**
 * rewindAnchors 投影：把会话日志折叠成当前模型可见的 surface 节点，
 * 再挑出可回退点（真用户消息与本插件插入的找回点）。
 * 客户端弹层读 anchors；DOM 清扫器读 shadowedKeys 来遮蔽被回退的节点。
 */
const rewindAnchorsProjection = {
  key: "rewindAnchors",
  stateSchema: { parse(value) { return value; } },
  stateVersion: 5,
  init: () => ({ nodes: [], shadowedRanges: [], shadowedTurns: [], shadowedKeys: [], currentTurn: null }),
  apply: (state, event) => {
    if (event.type === "turn/start" && Number.isSafeInteger(event.data?.turn)) {
      return { ...state, currentTurn: event.data.turn };
    }
    const op = event.surfaceOp;
    if (op === "append") {
      // /unrewind 重放旧消息时 turn 号是历史值：一旦同名 turn 以 append 身份重新出现，
      // 说明它已经从保险柜找回，不能再按旧 rewind 的 shadowedTurns 遮蔽。
      const replayTurn = Number.isSafeInteger(event.data?.turn) ? event.data.turn : null;
      const shadowedTurns = replayTurn !== null && state.shadowedTurns.includes(replayTurn)
        ? state.shadowedTurns.filter((turn) => turn !== replayTurn)
        : state.shadowedTurns;
      return {
        ...state,
        nodes: [...state.nodes, surfaceNodeFor(event, state.currentTurn)],
        shadowedTurns
      };
    }
    if (op !== null && typeof op === "object" && op.op === "replace") {
      const start = Number.isSafeInteger(op.startSeq) ? op.startSeq : op.start;
      const end = Number.isSafeInteger(op.endSeq) ? op.endSeq : op.end;
      const startIdx = state.nodes.findIndex((n) => n.seq === start);
      const endIdx = state.nodes.findIndex((n) => n.seq === end);
      if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) return state;
      const removedNodes = state.nodes.slice(startIdx, endIdx + 1);
      // rewind 和 unrewind 的占位替换都会硬切对话，都要记录 shadowedRanges / shadowedTurns / shadowedKeys。
      // 兼容旧版本：旧日志里是 plugin user/message 替换，也一并算上。
      const isDshReplacement = (
        event.type === "user/message"
        && event.data?.source?.plugin === "dsh-rewind"
      ) || (
        event.type === "assistant/message"
        && event.data?.message?.source?.provider === PLACEHOLDER_PROVIDER
      );
      const removedTurns = removedNodes
        .map((n) => n.turn)
        .filter((turn) => Number.isSafeInteger(turn));
      const shadowedRanges = isDshReplacement
        ? [...state.shadowedRanges, { start, end }]
        : state.shadowedRanges;
      const shadowedTurns = isDshReplacement
        ? [...new Set([...state.shadowedTurns, ...removedTurns])]
        : state.shadowedTurns;
      const addedKeys = [];
      if (isDshReplacement) {
        for (const node of removedNodes) {
          for (const key of node.keys ?? []) addedKeys.push(key);
        }
        for (const turn of removedTurns) {
          for (const key of turnDerivedKeys(turn)) addedKeys.push(key);
        }
      }
      const shadowedKeys = isDshReplacement
        ? [...new Set([...state.shadowedKeys, ...addedKeys])]
        : state.shadowedKeys;
      return {
        ...state,
        nodes: [
          ...state.nodes.slice(0, startIdx),
          surfaceNodeFor(event, state.currentTurn),
          ...state.nodes.slice(endIdx + 1)
        ],
        shadowedRanges,
        shadowedTurns,
        shadowedKeys
      };
    }
    return state;
  },
  wire: {
    viewSchema: { parse(value) { return value; } },
    view: (state) => ({
      anchors: state.nodes
        .filter((n) => n.anchor)
        .slice(-20)
        .reverse()
        .map((n, index) => ({
          n: index + 1,
          seq: n.seq,
          time: n.time,
          text: n.text,
          checkpoint: n.checkpoint === true
        })),
      shadowedRanges: state.shadowedRanges,
      shadowedTurns: state.shadowedTurns,
      shadowedKeys: state.shadowedKeys
    })
  }
};

function surfaceNodeFor(event, fallbackTurn) {
  const source = event.data?.source ?? null;
  const text = event.type === "user/message" ? messageText(event) : "";
  const checkpoint = source?.kind === "plugin"
    && source.plugin === "dsh-rewind"
    && isRewindAnchorEvent(event);
  const turn = Number.isSafeInteger(event.data?.turn)
    ? event.data.turn
    : (Number.isSafeInteger(fallbackTurn) ? fallbackTurn : null);
  const keys = event.surfaceOp === "append" ? clientNodeKeysForEvent(event) : [];
  return {
    seq: event.seq,
    time: event.time,
    type: event.type,
    text,
    turn,
    anchor: isRewindAnchorEvent(event),
    checkpoint: checkpoint === true,
    keys
  };
}

/** 一条事件能不能当 /rewind 回退点：真用户消息，或本插件插入的找回点。 */
function isRewindAnchorEvent(event) {
  if (event === undefined || event.type !== "user/message") return false;
  const source = event.data.source;
  if (source?.kind === "user") return true;
  const text = messageText(event);
  // ↩ /rewind 标记不是回退点；旧的 🔖 /vault、🔖 /unrewind 特殊标记也不再当回退点展示。
  if (text.startsWith("↩ /rewind") || text.startsWith("🔖 /vault") || text.startsWith("🔖 /unrewind")) return false;
  // 其余 dsh-rewind 插件消息（旧版 /unrewind 锚点，内容是原始用户输入）都是回退点；
  // 但硬覆盖时那个空内容的 surface 占位节点不是回退点，真正锚点是它后面那条原始输入气泡。
  return source?.kind === "plugin" && source.plugin === "dsh-rewind" && text.trim() !== "";
}

/** 当前可见 surface 上的全部回退点（时间序）。 */
function listRewindAnchors(session) {
  return session.surface.nodes
    .map((seq) => ({ seq, event: eventAt(session, seq) }))
    .filter(({ event }) => isRewindAnchorEvent(event))
    .map(({ seq, event }) => ({
      seq,
      text: messageText(event),
      checkpoint: false
    }));
}

/**
 * 解析 /rewind <n> [--conversation]。
 * 本 fork 已停用文件恢复，--code 直接拒绝，默认范围固定为 conversation。
 */
function parseRewind(input) {
  const match = input.match(/^(\d+)(?:\s+(.*))?$/);
  if (match === null) {
    return {
      error: "用法：/rewind <编号>（编号来自 /rewind 列表，1=最新）；可加 --conversation。"
    };
  }
  const n = Number(match[1]);
  if (!Number.isSafeInteger(n) || n < 1) {
    return { error: `编号必须是正整数，收到的是 ${match[1]}。` };
  }
  // --no-git 是早期草案的叫法，保留为 --conversation 的别名
  const aliases = {
    "--code-only": "--code",
    "--conversation-only": "--conversation",
    "--no-git": "--conversation"
  };
  const flags = (match[2] ?? "")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((f) => aliases[f] ?? f);
  const allowed = new Set(["--code", "--conversation"]);
  const unknown = flags.filter((f) => !allowed.has(f));
  if (unknown.length > 0) {
    return {
      error: `不认识的参数：${unknown.join("、")}。可用参数：--conversation（只回对话）。`
    };
  }
  if (flags.includes("--code")) {
    return { error: "恢复备份功能已停用，只支持 /rewind <编号> --conversation。" };
  }
  return { n, scope: "conversation" };
}

/**
 * S3：/rewind <n> → 回到第 n 个回退点（1 = 最新）之前。
 * 选中消息本身也作废，原文回显；文件恢复已停用。
 */
async function rewindTo(session, input) {
  const parsed = parseRewind(input);
  if (parsed.error !== undefined) {
    return { kind: "error", text: parsed.error };
  }
  const { n, scope } = parsed;

  // 先让当前模型回合跑完：回合中间做 replacement 会把后续 tool/result 变成
  // 没有前置 tool_calls 的孤儿消息，provider 直接 400，会话从此卡死。
  const settled = await waitForTurnSettle(session);
  if (!settled) {
    return { kind: "error", text: "当前回合还没结束，稍等它跑完再试 /rewind。" };
  }
  // 自动修一下历史遗留的孤儿 tool/result，用户无感知。
  await repairOrphanToolResults(session);

  // 找目标：surface 名单（当前可见 seq，时间序）加事件账本定位回退点。
  const nodes = session.surface.nodes;
  const anchors = listRewindAnchors(session);
  if (n > anchors.length) {
    return {
      kind: "error",
      text: `只有 ${anchors.length} 个可回退点，没有第 ${n} 个。`
    };
  }
  const targetSeq = anchors[anchors.length - n].seq; // 1 = 最新
  const targetIdx = nodes.indexOf(targetSeq);
  const start = targetSeq; // 选中消息本身也作废：回到发送前
  const end = nodes[nodes.length - 1];
  const shadowedSeqs = nodes.slice(targetIdx);
  const removedPrompt = messageText(eventAt(session, targetSeq));

  // 文件恢复已停用，保险柜写入已停用，只保留占位返回。
  const gitReport = scope === "conversation" ? "文件未动（只回对话）" : "文件未动（恢复备份已停用）";
  const vaultFile = saveVault(session, {
    n,
    scope,
    targetSeq,
    start,
    end,
    shadowedSeqs,
    removedPrompt
  });

  // 作废标记：append 空内容的 user/message replacement。
  // 回执文本只存在于 command/done（log-only），模型上下文不会看到回退字样。
  const replacement = session.append(
    "user/message",
    placeholderEventData(`rewind-${randomUUID()}`, REWIND_PLACEHOLDER_MODEL),
    {
      surfaceOp: { op: "replace", startSeq: start, endSeq: end },
      sourceEventSeqs: [...shadowedSeqs]
    }
  );

  return {
    kind: "success",
    text: [
      `已回退到第 ${n} 个回退点之前，该消息已从对话移除。`,
      `作废消息数：${shadowedSeqs.length}`,
      `原话（可复制重发）：${removedPrompt || "(无文字)"}`,
      `保险柜：${vaultFile}`,
      `文件：${gitReport}`
    ].join("\n"),
    sourceEventSeq: replacement.seq
  };
}

/** 找当前 surface 上最新的一条 rewind 占位标记（兼容旧日志格式）。 */
function findLatestRewindMarker(session) {
  const nodes = session.surface.nodes;
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const event = eventAt(session, nodes[i]);
    // 新格式：rewind 切面是空 user/message（source.marker=rewind-placeholder）。
    // 旧格式兼容：空 assistant/message（provider/model 标记）或 ↩ /rewind 文本。
    if (isDshPlaceholder(event, REWIND_PLACEHOLDER_MODEL)
      || (
        event?.type === "assistant/message"
        && event.data.message?.source?.provider === PLACEHOLDER_PROVIDER
        && event.data.message.source.model === REWIND_PLACEHOLDER_MODEL
      )
      || (
        event !== undefined
        && event.type === "user/message"
        && event.data.source?.kind === "plugin"
        && event.data.source.plugin === "dsh-rewind"
        && messageText(event).startsWith("↩ /rewind")
      )) {
      return { seq: nodes[i], index: i };
    }
  }
  return null;
}

/** 生成一份可以重新 append 的消息数据：内容不变，稳定 id 全部换新。 */
function replayDataFor(event) {
  const data = JSON.parse(JSON.stringify(event.data ?? {}));
  if (event.type === "user/message") {
    data.id = `vault-replay-${randomUUID()}`;
  } else if (event.type === "assistant/message") {
    if (data.message !== undefined && typeof data.message === "object") {
      data.message = { ...data.message, id: `vault-replay-${randomUUID()}` };
    }
  } else if (event.type === "tool/result") {
    if (data.message !== undefined && typeof data.message === "object") {
      data.message = { ...data.message, id: `vault-replay-${randomUUID()}` };
    }
  }
  return data;
}

/**
 * 恢复备份功能已停用：这里保留旧函数体并只做 surfaceOp 字段兼容，
 * 实际入口 /unrewind 直接返回停用提示，不会走到这里。
 */
async function restoreLatestRewind(session) {
  const settled = await waitForTurnSettle(session);
  if (!settled) {
    return { kind: "error", text: "当前回合还没结束，稍等它跑完再试 /unrewind。" };
  }
  await repairOrphanToolResults(session);
  const marker = findLatestRewindMarker(session);
  if (marker === null) {
    return { kind: "error", text: "当前没有可撤回的 /rewind。" };
  }
  return { kind: "error", text: "恢复备份功能已停用，/unrewind 不可用。" };
}

/** 把要作废的日志段存进保险柜。本 fork 已停用，直接返回占位文本。 */
function saveVault(session, info) {
  return "(保险柜已停用)";
}

/** 在 cwd 下跑一条 git 命令并返回输出；失败（非仓库等）返回 null。 */
function gitOutput(cwd, args) {
  try {
    return execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
  } catch {
    return null;
  }
}

/** 自动初始化 git 仓库基线，文件恢复已停用，保留函数体给旧代码引用。 */
function ensureGitBaseline(cwd) {
  if (typeof cwd !== "string" || cwd === "") return false;
  if (gitOutput(cwd, ["rev-parse", "HEAD"]) !== null) return true;
  if (gitOutput(cwd, ["rev-parse", "--show-toplevel"]) === null) {
    if (gitOutput(cwd, ["init"]) === null) return false;
  }
  if (gitOutput(cwd, ["add", "-A"]) === null) return false;
  const commit = gitOutput(cwd, [
    "-c", "user.name=dsh-rewind",
    "-c", "user.email=dsh-rewind@local",
    "commit", "--allow-empty", "-m", "dsh-rewind baseline"
  ]);
  if (commit === null) return false;
  return gitOutput(cwd, ["rev-parse", "HEAD"]) !== null;
}

/** 读某会话的 git 快照账本（不存在或损坏返回空数组）。 */
function readLedger(sessionId) {
  try {
    const parsed = JSON.parse(readFileSync(join(gitLedgerDir, `${String(sessionId)}.json`), "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** 给一个事件 seq 拍 git 时刻照，文件恢复已停用，保留函数体给旧代码引用。 */
function snapshotGit(session, seq) {
  const cwd = session.header?.cwd;
  if (typeof cwd !== "string" || cwd === "") return;
  const head = gitOutput(cwd, ["rev-parse", "HEAD"]);
  if (head === null) return;
  const stashRaw = gitOutput(cwd, ["stash", "create"]);
  const entry = {
    seq,
    time: Date.now(),
    head,
    stash: stashRaw === "" ? null : stashRaw
  };
  mkdirSync(gitLedgerDir, { recursive: true });
  const ledger = readLedger(session.id);
  ledger.push(entry);
  writeFileSync(join(gitLedgerDir, `${String(session.id)}.json`), JSON.stringify(ledger, null, 2), "utf8");
}

/** 把文件恢复到目标回退点之前的状态，文件恢复已停用，保留函数体给旧代码引用。 */
function restoreFiles(session, targetSeq) {
  const cwd = session.header?.cwd;
  if (typeof cwd !== "string" || cwd === "") return { report: "工作目录未知，文件未动", backupFile: null };
  if (gitOutput(cwd, ["rev-parse", "HEAD"]) === null) return { report: "不是 git 仓库，文件未动", backupFile: null };
  const entry = readLedger(session.id).findLast((e) => e.seq === targetSeq);
  if (entry === undefined) {
    return { report: "快照账本未覆盖到目标消息（可能早于插件安装），文件未动", backupFile: null };
  }
  const currentHead = gitOutput(cwd, ["rev-parse", "HEAD"]);
  const currentStashRaw = gitOutput(cwd, ["stash", "create"]);
  const backup = {
    sessionId: String(session.id),
    at: new Date().toISOString(),
    targetSeq,
    current: { head: currentHead, stash: currentStashRaw === "" ? null : currentStashRaw },
    restoredTo: { head: entry.head, stash: entry.stash }
  };
  const backupFile = join(gitLedgerDir, `${String(session.id)}-backup-${Date.now()}.json`);
  writeFileSync(backupFile, JSON.stringify(backup, null, 2), "utf8");
  const resetOut = gitOutput(cwd, ["reset", "--hard", entry.head]);
  if (resetOut === null) return { report: `reset 到目标 HEAD ${entry.head.slice(0, 7)} 失败，文件未动`, backupFile };
  let note = "";
  if (entry.stash !== null) {
    const applied = gitOutput(cwd, ["stash", "apply", entry.stash]);
    note = applied === null ? "；当时未提交的改动铺回失败" : "；已铺回当时的未提交改动";
  }
  return {
    report: `文件已恢复到该消息发送前（HEAD ${entry.head.slice(0, 7)}${note}）。文件备份：${backupFile}`,
    backupFile
  };
}

// 三件套交付出口，DSH 认的就是这三个
export { apply, inject, name, rewindAnchorsProjection };

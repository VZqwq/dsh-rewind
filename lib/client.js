window.__ModuleLoader__.load({
  id: "dsh-rewind",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    function preview(text) {
      return text.length > 60 ? text.slice(0, 60) + "…" : text;
    }

    function timeLabel(time) {
      const d = new Date(time || 0);
      const pad = (n) => String(n).padStart(2, "0");
      return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    }

    // 需要的客户端服务：命令装饰、会话访问、当前主会话选择。
    // 旧版依赖的 conversationEvents 服务在新版客户端已不存在，这里不再声明。
    const inject = ["commandUi", "sessions", "uiSession"];

    // ---- 聊天流遮蔽 ----
    // 宿主投影在每次 rewind 时给出被 shadow 的 Chat 节点 key 列表（shadowedKeys），
    // 这里按 data-chat-flow-key 把这些节点在 DOM 里遮蔽，不再包装官方渲染器。

    function normalizeFlowKey(raw) {
      if (typeof raw !== "string" || raw === "") return null;
      if (raw.startsWith("[")) {
        try {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed) && typeof parsed[0] === "string") return parsed[0];
        } catch {
          // 不是分组 key，按原值处理
        }
      }
      return raw;
    }

    function shouldHideOwnNode(el) {
      const kind = el.getAttribute("data-chat-flow-kind");
      const text = (el.textContent || "").trim();
      if (kind === "command") {
        return /^(rewind|unrewind|vault)/.test(text)
          || text.includes("已回退到")
          || text.includes("已找回备份")
          || (text.startsWith("Failed") && /rewind|unrewind|vault/.test(text))
          || (text.startsWith("Command") && (text.includes("已回退到") || text.includes("已找回备份")));
      }
      if (kind === "context") return text.includes("dsh-rewind");
      if (kind === "user") {
        return text.startsWith("↩ /rewind")
          || text.startsWith("🔖 /unrewind")
          || text.startsWith("🔖 /vault");
      }
      return false;
    }

    const hiddenKeys = new Set();
    const hiddenByRewind = new WeakSet();

    function sweep() {
      if (typeof document === "undefined") return;
      for (const el of document.querySelectorAll("[data-chat-flow-kind]")) {
        const key = normalizeFlowKey(el.getAttribute("data-chat-flow-key") ?? el.getAttribute("data-chat-anchor-key"));
        const keyHidden = key !== null && hiddenKeys.has(key);
        const ownHidden = shouldHideOwnNode(el);
        if (keyHidden || ownHidden) {
          if (el.style.display !== "none") el.style.display = "none";
          hiddenByRewind.add(el);
        } else if (hiddenByRewind.has(el)) {
          el.style.display = "";
          hiddenByRewind.delete(el);
        }
      }
      // 分组容器里的节点全被遮蔽时，把分组外壳也一起遮蔽
      for (const group of document.querySelectorAll("[data-chat-group-key]")) {
        const items = [...group.querySelectorAll("[data-chat-flow-kind]")];
        if (items.length === 0) continue;
        const anyVisible = items.some((el) => el.style.display !== "none" && !el.hidden);
        if (!anyVisible) {
          if (group.style.display !== "none") group.style.display = "none";
          hiddenByRewind.add(group);
        } else if (hiddenByRewind.has(group)) {
          group.style.display = "";
          hiddenByRewind.delete(group);
        }
      }
    }

    function readAnchors(sessionFace) {
      try {
        const face = sessionFace?.projections?.faceOf?.("rewindAnchors");
        return face?.getSnapshot?.();
      } catch {
        return undefined;
      }
    }

    function applyProjection(value) {
      hiddenKeys.clear();
      if (value && Array.isArray(value.shadowedKeys)) {
        for (const key of value.shadowedKeys) {
          if (typeof key === "string" && key !== "") hiddenKeys.add(key);
        }
      }
      sweep();
    }

    function apply(ctx) {
      const commandUi = ctx.get("commandUi");
      const sessions = ctx.sessions;
      const uiSession = ctx.get("uiSession");

      const prefillRewindPrompt = (sessionId, prompt) => {
        if (typeof prompt !== "string" || prompt.trim() === "") return;
        const text = prompt.trim();
        // 等命令提交事务清空输入框后再写入
        setTimeout(() => {
          try {
            const conversation = ctx.get("conversation") ?? ctx.conversation;
            const shell = conversation?.input?.shell?.(sessionId);
            if (shell?.setDraft !== undefined) {
              shell.setDraft(text);
              if (typeof shell.focus === "function") shell.focus();
            } else {
              console.warn("dsh-rewind: no input shell for prefill");
            }
          } catch (error) {
            console.warn("dsh-rewind: setDraft failed", error);
          }
        }, 100);
      };

      // 跟随当前主会话的 rewindAnchors 投影，更新遮蔽集合并清扫 DOM
      ctx.effect(() => {
        let unsubscribeProjection = null;
        let unsubscribeCurrent = null;
        const bindCurrent = () => {
          if (unsubscribeProjection !== null) {
            unsubscribeProjection();
            unsubscribeProjection = null;
          }
          const current = uiSession?.adapter?.current;
          const snap = current?.getSnapshot?.();
          const sessionId = snap?.props?.sessionId ?? snap?.key;
          const binding = sessionId !== undefined ? sessions.binding?.(sessionId) : undefined;
          const face = binding?.session?.projections?.faceOf?.("rewindAnchors");
          if (face === undefined) {
            applyProjection(undefined);
            return;
          }
          applyProjection(face.getSnapshot?.());
          unsubscribeProjection = typeof face.subscribe === "function"
            ? face.subscribe(() => applyProjection(face.getSnapshot?.()))
            : null;
        };
        const current = uiSession?.adapter?.current;
        unsubscribeCurrent = typeof current?.subscribe === "function"
          ? current.subscribe(() => bindCurrent())
          : null;
        bindCurrent();

        const observer = typeof MutationObserver === "function"
          ? new MutationObserver(() => sweep())
          : null;
        if (observer !== null && typeof document !== "undefined") {
          observer.observe(document.body, { childList: true, subtree: true });
        }
        const timer = setInterval(() => sweep(), 1000);

        return () => {
          if (observer !== null) observer.disconnect();
          clearInterval(timer);
          if (unsubscribeProjection !== null) unsubscribeProjection();
          if (unsubscribeCurrent !== null) unsubscribeCurrent();
          hiddenKeys.clear();
          sweep();
        };
      }, "dsh-rewind: shadowed node sweeper");

      // /rewind 成功后，把被回退的用户原话填回输入框
      ctx.on("command/executed", (sessionId, name, result) => {
        if (name === "rewind" && result.kind === "success") {
          const match = String(result.text ?? "").match(/原话（可复制重发）：([^\n]+)/);
          if (match !== null) prefillRewindPrompt(sessionId, match[1]);
        }
        setTimeout(() => sweep(), 0);
        setTimeout(() => sweep(), 300);
      });

      ctx.effect(() => commandUi.decorate({
        name: "rewind",
        available: (sessionCtx) => sessions.binding(sessionCtx.sessionId)?.session !== undefined,
        ui: {
          kind: "popupSelect",
          options: async (sessionCtx) => {
            const live = sessions.binding(sessionCtx.sessionId)?.session;
            if (live === undefined) return [];
            const value = readAnchors(live);
            const anchors = Array.isArray(value?.anchors) ? value.anchors : [];
            return anchors.map((a) => ({
              id: String(a.n),
              label: `${a.n}. ${preview(a.text || "")}`,
              detail: timeLabel(a.time),
              prompt: a.text || ""
            }));
          },
          onSelect: async (option, sessionCtx) => {
            const live = sessions.binding(sessionCtx.sessionId)?.session;
            if (live === undefined) throw new Error("当前会话还没有完全打开，稍后再试");
            // 必须在执行前记住选中项：rewind 成功后投影会变，按编号回查会拿到前一条。
            const before = readAnchors(live);
            const anchorBefore = Array.isArray(before?.anchors)
              ? before.anchors.find((a) => String(a.n) === String(option.id))
              : undefined;
            const selectedPrompt = option.prompt || anchorBefore?.text || "";

            const result = await live.command(`/rewind ${option.id}`);
            if (!result.ok) {
              throw new Error(`执行 /rewind 失败：${result.error.code}: ${result.error.message}`);
            }
            if (!result.value.matched) {
              throw new Error("宿主没有 /rewind 命令，弹层不能用");
            }
            // 弹层选择走的是 Session.command，不会发 command/executed，所以要在这里补一次自动填入。
            prefillRewindPrompt(sessionCtx.sessionId, selectedPrompt);
          }
        }
      }), "dsh-rewind: /rewind popup decoration");
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  }
});

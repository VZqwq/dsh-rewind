import assert from "node:assert/strict";
import { apply, inject, name, rewindAnchorsProjection } from "../lib/index.js";

assert.equal(name, "dsh-rewind");
assert.deepEqual(inject, ["commands"]);

function userEvent(seq, id, text) {
  return {
    type: "user/message",
    seq,
    time: 1000 + seq,
    data: { id, role: "user", content: [{ type: "text", text }], source: { kind: "user" } },
    surfaceOp: "append"
  };
}

function assistantEvent(seq, turn, step, text) {
  return {
    type: "assistant/message",
    seq,
    time: 1000 + seq,
    data: {
      turn,
      step,
      message: {
        id: `a${seq}`,
        role: "assistant",
        content: [{ type: "text", text }],
        source: { kind: "model", provider: "test", model: "test" }
      }
    },
    surfaceOp: "append"
  };
}

const events = [
  { type: "turn/start", seq: 0, time: 1000, data: { turn: 1 } },
  userEvent(1, "m1", "first"),
  assistantEvent(2, 1, 1, "hi"),
  { type: "turn/end", seq: 3, time: 1003, data: { turn: 1, reason: { kind: "completed" } } },
  { type: "turn/start", seq: 4, time: 1004, data: { turn: 2 } },
  userEvent(5, "m2", "second"),
  assistantEvent(6, 2, 1, "hello"),
  { type: "turn/end", seq: 7, time: 1007, data: { turn: 2, reason: { kind: "completed" } } }
];

const placeholder = {
  type: "user/message",
  seq: 8,
  time: 1008,
  data: {
    id: "rewind-test",
    role: "user",
    content: [{ type: "text", text: "" }],
    source: { kind: "plugin", plugin: "dsh-rewind", marker: "rewind-placeholder" }
  },
  surfaceOp: { op: "replace", startSeq: 5, endSeq: 6 },
  sourceEventSeqs: [5, 6]
};

let state = rewindAnchorsProjection.init({}, 0);
for (const event of [...events, placeholder]) {
  state = rewindAnchorsProjection.apply(state, event);
}

assert.equal(typeof rewindAnchorsProjection.stateSchema.parse, "function");
assert.equal(typeof rewindAnchorsProjection.wire.viewSchema.parse, "function");
assert.ok(Number.isSafeInteger(rewindAnchorsProjection.stateVersion));

const view = rewindAnchorsProjection.wire.view(state);
assert.deepEqual(view.anchors.map((a) => a.text), ["first"]);
assert.ok(view.shadowedKeys.includes("13:input-messagem2"));
assert.ok(view.shadowedKeys.includes("14:assistant-step2:1"));
assert.ok(view.shadowedKeys.includes("9:turn-tail2"));
assert.ok(view.shadowedKeys.includes("12:turn-process2"));
assert.ok(!view.shadowedKeys.includes("13:input-messagem1"));
assert.deepEqual(view.shadowedRanges, [{ start: 5, end: 6 }]);
assert.ok(view.shadowedTurns.includes(2));

const registered = new Map();
const projectionDefinitions = [];
const fakeCtx = {
  logger: { warn() {} },
  on() {},
  effect(factory) {
    const generator = factory();
    if (generator && typeof generator.next === "function") {
      let next = generator.next();
      while (!next.done) next = generator.next();
    }
    return () => {};
  },
  inject(deps, callback) {
    if (deps.includes("sessionProjections")) {
      callback({
        sessionProjections: {
          register(definition) {
            projectionDefinitions.push(definition);
            return Promise.resolve({ dispose: async () => {} });
          }
        }
      });
    }
  },
  commands: {
    register(definition) {
      registered.set(definition.name, definition);
      return () => {};
    }
  }
};

apply(fakeCtx);

assert.equal(projectionDefinitions.length, 1);
assert.equal(projectionDefinitions[0].key, "rewindAnchors");
assert.equal(registered.size, 2);

const fakeEvents = [...events];
const fakeSession = {
  id: "s1",
  header: { cwd: "C:/tmp" },
  events: fakeEvents,
  snapshotEvents: () => fakeEvents,
  eventAt: (seq) => fakeEvents[seq],
  surface: { nodes: [1, 2, 5, 6] },
  appended: [],
  append(type, data, opts) {
    const event = { type, data, ...opts, seq: fakeEvents.length, time: Date.now() };
    fakeEvents.push(event);
    this.appended.push(event);
    return event;
  }
};

const listResult = await registered.get("rewind").handler({
  agent: { session: fakeSession },
  rawInput: ""
});
assert.equal(listResult.kind, "success");
assert.ok(listResult.text.includes("1. second"));
assert.ok(listResult.text.includes("2. first"));

const codeResult = await registered.get("rewind").handler({
  agent: { session: fakeSession },
  rawInput: "1 --code"
});
assert.equal(codeResult.kind, "error");
assert.ok(codeResult.text.includes("停用"));

const rewindResult = await registered.get("rewind").handler({
  agent: { session: fakeSession },
  rawInput: "1"
});
assert.equal(rewindResult.kind, "success");
assert.ok(rewindResult.text.includes("已回退到第 1 个回退点之前"));
assert.ok(rewindResult.text.includes("原话（可复制重发）：second"));
assert.equal(fakeSession.appended.length, 1);
const appended = fakeSession.appended[0];
assert.equal(appended.type, "user/message");
assert.equal(appended.data.role, "user");
assert.deepEqual(appended.data.content, [{ type: "text", text: "" }]);
assert.equal(appended.data.source.plugin, "dsh-rewind");
assert.deepEqual(appended.surfaceOp, { op: "replace", startSeq: 5, endSeq: 6 });
assert.deepEqual(appended.sourceEventSeqs, [5, 6]);

const unrewindResult = await registered.get("unrewind").handler({
  agent: { session: fakeSession },
  rawInput: ""
});
assert.equal(unrewindResult.kind, "error");
assert.ok(unrewindResult.text.includes("停用"));

console.log("projection.test.mjs: all assertions passed");

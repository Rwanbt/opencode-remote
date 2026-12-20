import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createCompanionPlugin } from "../src/companion";
import {
  createLocalVoiceHandlers,
  createLocalVoiceService,
  LOCAL_VOICE_ROOT_ENV,
  resolveLocalVoiceRoot,
  type VoiceChild,
  type VoiceSpawn,
} from "../src/voice";
import {
  LOCAL_VOICE_RPC_ID,
  LocalVoiceRpc,
  VOICE_REFUSAL_CODES,
  VOICE_TTS_MAX_FRAMES,
} from "../src/voice-rpc";
import type { PortableDefinition } from "../src/rpc";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "voice-root-"));
  roots.push(root);
  mkdirSync(join(root, ".work", "audit", "kitten-model"), { recursive: true });
  mkdirSync(join(root, ".work", "audit", "kitten-source"), { recursive: true });
  mkdirSync(join(root, ".work", "tmp"), { recursive: true });
  mkdirSync(join(root, "lab"), { recursive: true });
  writeFileSync(join(root, ".work", "audit", "whistle.cact"), "model");
  writeFileSync(join(root, ".work", "audit", "libcactus.so"), "lib");
  writeFileSync(join(root, ".work", "audit", "lab-stt"), "#!/bin/sh\n", { mode: 0o755 });
  chmodSync(join(root, ".work", "audit", "lab-stt"), 0o755);
  writeFileSync(join(root, "lab", "stt_capture.py"), "# test\n");
  writeFileSync(join(root, "lab", "tts.py"), "# test\n");
  return root;
}

function wavBase64(): string {
  const data = Buffer.alloc(160);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(24000, 24);
  header.writeUInt32LE(48000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]).toString("base64");
}
const WAV = wavBase64();
const PCM = Buffer.alloc(6400, 1).toString("base64");
const SESSION = "a".repeat(32);

class FakeChild implements VoiceChild {
  readonly events = new EventEmitter();
  readonly out = new EventEmitter();
  readonly err = new EventEmitter();
  readonly writes: string[] = [];
  readonly input: Buffer[] = [];
  killed = false;
  ended = false;
  readonly stdin = {
    write: (chunk: string | Uint8Array) => {
      if (typeof chunk === "string") {
        this.writes.push(chunk);
        this.onText(chunk);
      } else {
        this.input.push(Buffer.from(chunk));
      }
      return true;
    },
    end: () => {
      this.ended = true;
      this.onEnd?.();
    },
  };
  readonly stdout = { on: (_event: "data", listener: (chunk: Uint8Array | string) => void) => this.out.on("data", listener) };
  readonly stderr = { on: (_event: "data", listener: (chunk: Uint8Array | string) => void) => this.err.on("data", listener) };
  onEnd?: () => void;
  onText: (text: string) => void = () => {};
  constructor() {
    this.stdin.write = this.stdin.write;
  }
  on(event: "error" | "exit" | "close", listener: (...args: unknown[]) => void) {
    this.events.on(event, listener);
    return this;
  }
  kill() {
    this.killed = true;
    this.events.emit("exit", 143);
    this.events.emit("close", 143);
    return true;
  }
  emitLine(value: unknown) {
    this.out.emit("data", JSON.stringify(value) + "\n");
  }
}

interface FakeCalls {
  readonly spawns: Array<{ program: string; args: string[]; child: FakeChild }>;
  readonly ttsRequests: Array<Record<string, unknown>>;
}

function fakeSpawn(options: { sttReply?: "normal" | "silent" | "malformed"; ttsFrames?: number; ttsMalformed?: boolean } = {}) {
  const calls: FakeCalls = { spawns: [], ttsRequests: [] };
  let chunkCount = 0;
  let ttsCalls = 0;
  let labText = "Final texte";
  const spawn: VoiceSpawn = (program, args) => {
    const child = new FakeChild();
    calls.spawns.push({ program, args, child });
    if (program.endsWith("lab-stt")) {
      child.onEnd = () => {
        if (options.sttReply === "malformed") {
          child.out.emit("data", "not json");
        } else {
          child.out.emit("data", JSON.stringify({ text: labText }));
        }
        child.events.emit("exit", 0);
        child.events.emit("close", 0);
      };
      return child;
    }
    if (args.some((arg) => arg.endsWith("tts.py"))) {
      child.onText = (text) => {
        for (const line of text.split("\n").filter(Boolean)) {
          const request = JSON.parse(line) as Record<string, unknown>;
          calls.ttsRequests.push(request);
          ttsCalls += 1;
          if (options.ttsMalformed) {
            child.emitLine({ type: "audio", wav: "not-base64!", seconds: 0.5 });
            return;
          }
          for (let i = 0; i < (options.ttsFrames ?? 1); i++) {
            child.emitLine({ type: "audio", wav: WAV, seconds: 0.5 });
          }
          child.emitLine({ type: "done", seconds: 0.5 * (options.ttsFrames ?? 1) });
        }
      };
      return child;
    }
    // STT JSON-lines helper.
    child.onText = (text) => {
      for (const line of text.split("\n").filter(Boolean)) {
        const request = JSON.parse(line) as { id: number; cmd: string };
        if (options.sttReply === "silent") continue;
        if (options.sttReply === "malformed") {
          child.emitLine({ id: request.id, event: "error", code: "inference_failed" });
          continue;
        }
        if (request.cmd === "cancel") continue;
        if (request.cmd === "chunk") {
          chunkCount += 1;
          child.emitLine({
            id: request.id,
            event: "partial",
            text: chunkCount === 1 ? "Bonjour" : "Bonjour le monde",
            unavailable: false,
          });
        } else if (request.cmd === "stop") {
          child.emitLine({ id: request.id, event: "result", text: "Bonjour le monde." });
        }
      }
    };
    return child;
  };
  return { spawn, calls, setLabText: (text: string) => { labText = text; } };
}

const baseDeps = {
  python: "python3",
};

function context() {
  return {
    error: (type: string, message: string, data: unknown) => ({ type, message, data }),
  };
}

describe("local voice RPC definition", () => {
  test("uses its own id and bounded method set with refusal schema", () => {
    expect(LOCAL_VOICE_RPC_ID).toBe("rune.local-voice");
    expect(LocalVoiceRpc.id).toBe("rune.local-voice");
    expect(Object.keys(LocalVoiceRpc.methods)).toEqual([
      "status",
      "sttStart",
      "sttChunk",
      "sttStop",
      "sttCancel",
      "transcribe",
      "tts",
    ]);
    for (const code of VOICE_REFUSAL_CODES) {
      const result = LocalVoiceRpc.methods.tts.errors!.refused["~standard"].validate({ code });
      expect(result).toEqual({ value: { code } });
    }
  });

  test("tts input validates language, voice, speed, threads and text bounds", async () => {
    const input = LocalVoiceRpc.methods.tts.input;
    const ok = { text: "Bonjour.", language: "fr", voice: "Camille", speed: 1, threads: 4 };
    expect(input["~standard"].validate(ok)).toEqual({ value: ok });
    for (const bad of [
      { ...ok, language: "en" },
      { ...ok, language: "de" },
      { ...ok, voice: "Inconnue" },
      { ...ok, voice: "Camille", language: "es" },
      { ...ok, speed: 2 },
      { ...ok, threads: 3 },
      { ...ok, text: "   " },
      { ...ok, text: "x".repeat(4001) },
      { ...ok, extra: true },
    ]) {
      expect(input["~standard"].validate(bad)).toHaveProperty("issues");
    }
  });

  test("pcm chunks and transcripts reject malformed or oversized values", () => {
    const chunk = LocalVoiceRpc.methods.sttChunk.input;
    const ok = { sessionId: SESSION, seq: 0, pcmBase64: PCM };
    expect(chunk["~standard"].validate(ok)).toEqual({ value: ok });
    for (const bad of [
      { ...ok, sessionId: "/etc/passwd" },
      { ...ok, seq: -1 },
      { ...ok, seq: 1.5 },
      { ...ok, pcmBase64: "not base64" },
      { ...ok, pcmBase64: "A".repeat(3_000_000) },
      { ...ok, extra: true },
    ]) {
      expect(chunk["~standard"].validate(bad)).toHaveProperty("issues");
    }
    const stop = LocalVoiceRpc.methods.sttStop.output;
    expect(stop["~standard"].validate({ text: "ok" })).toEqual({ value: { text: "ok" } });
    expect(stop["~standard"].validate({ text: "x".repeat(16001) })).toHaveProperty("issues");
  });

  test("tts output accepts bounded WAV frames and rejects malformed frames", () => {
    const output = LocalVoiceRpc.methods.tts.output;
    const ok = { frames: [{ wav: WAV, seconds: 0.5 }], seconds: 0.5 };
    expect(output["~standard"].validate(ok)).toEqual({ value: ok });
    expect(output["~standard"].validate({ frames: [], seconds: 0 })).toHaveProperty("issues");
    expect(output["~standard"].validate({ frames: [{ wav: "bad!", seconds: 0.5 }], seconds: 0.5 })).toHaveProperty("issues");
    expect(
      output["~standard"].validate({
        frames: Array.from({ length: VOICE_TTS_MAX_FRAMES + 1 }, () => ({ wav: WAV, seconds: 0.5 })),
        seconds: 1,
      }),
    ).toHaveProperty("issues");
  });
});

describe("local voice root resolution and status", () => {
  test("resolves an absolute owner root from options, env or config and rejects relative paths", () => {
    const home = mkdtempSync(join(tmpdir(), "voice-home-"));
    roots.push(home);
    expect(resolveLocalVoiceRoot({ root: "/abs/root" })).toBe("/abs/root");
    expect(resolveLocalVoiceRoot({ root: "relative" })).toBeNull();
    expect(resolveLocalVoiceRoot({ env: { [LOCAL_VOICE_ROOT_ENV]: "/env/root" } })).toBe("/env/root");
    expect(resolveLocalVoiceRoot({ env: { [LOCAL_VOICE_ROOT_ENV]: "relative" } })).toBeNull();
    expect(resolveLocalVoiceRoot({ env: { HOME: home }, homeDir: home })).toBeNull();
    mkdirSync(join(home, ".config", "opencode-remote"), { recursive: true });
    writeFileSync(join(home, ".config", "opencode-remote", "local-voice.json"), JSON.stringify({ root: "/from/file" }));
    expect(resolveLocalVoiceRoot({ env: { HOME: home }, homeDir: home })).toBe("/from/file");
    writeFileSync(join(home, ".config", "opencode-remote", "local-voice.json"), JSON.stringify({ root: "relative" }));
    expect(resolveLocalVoiceRoot({ env: { HOME: home }, homeDir: home })).toBeNull();
  });

  test("status reports availability from fixed root files without exposing paths", async () => {
    const root = makeRoot();
    const service = createLocalVoiceService({ ...baseDeps, root });
    const ok = await service.host.status();
    expect(ok).toEqual({
      available: true,
      stt: true,
      tts: true,
      languages: ["fr", "en", "es"],
      ttsLanguages: ["fr", "es"],
    });
    expect(JSON.stringify(ok)).not.toContain(root);
    service.dispose();
    const missing = createLocalVoiceService({ ...baseDeps, root: join(root, "absent") });
    const absent = await missing.host.status();
    expect(absent.available).toBe(false);
    expect(absent.stt).toBe(false);
    expect(absent.tts).toBe(false);
    expect(JSON.stringify(absent)).not.toContain(root);
    missing.dispose();
  });
});

describe("local voice handlers", () => {
  test("streams STT chunks and stops with the final transcript", async () => {
    const root = makeRoot();
    const fake = fakeSpawn();
    const handlers = createLocalVoiceHandlers({ ...baseDeps, root, spawn: fake.spawn, randomId: () => SESSION });
    const ctx = context();
    const started = (await handlers.sttStart({ language: "fr" }, ctx)) as { sessionId: string };
    expect(started).toEqual({ sessionId: SESSION });
    expect(fake.calls.spawns[0].args.slice(1)).toEqual([root, "fr"]);
    const first = await handlers.sttChunk({ sessionId: SESSION, seq: 0, pcmBase64: PCM }, ctx);
    expect(first).toEqual({ partial: "Bonjour", unavailable: false });
    const second = await handlers.sttChunk({ sessionId: SESSION, seq: 1, pcmBase64: PCM }, ctx);
    expect(second).toEqual({ partial: "Bonjour le monde", unavailable: false });
    // Out-of-order sequences are refused without consuming bytes.
    const wrong = await handlers.sttChunk({ sessionId: SESSION, seq: 1, pcmBase64: PCM }, ctx);
    expect(wrong).toEqual({
      type: "refused",
      message: "The voice request is not valid",
      data: { code: "invalid_input" },
    });
    const stopped = await handlers.sttStop({ sessionId: SESSION }, ctx);
    expect(stopped).toEqual({ text: "Bonjour le monde." });
    const gone = await handlers.sttStop({ sessionId: SESSION }, ctx);
    expect(gone).toMatchObject({ type: "refused", data: { code: "invalid_session" } });
    const serialized = JSON.stringify([first, second, wrong, stopped, gone]);
    expect(serialized).not.toContain(root);
  });

  test("bounds sessions, PCM payloads and cancels cleanly", async () => {
    const root = makeRoot();
    const fake = fakeSpawn();
    const ids = ["a".repeat(32), "b".repeat(32), "c".repeat(32)];
    let nextId = 0;
    const service = createLocalVoiceService({
      ...baseDeps,
      root,
      spawn: fake.spawn,
      randomId: () => ids[nextId++] ?? "c".repeat(32),
    });
    const ctx = context();
    const first = await service.handlers.sttStart({ language: "fr" }, ctx);
    const second = await service.handlers.sttStart({ language: "en" }, ctx);
    expect(first).toEqual({ sessionId: ids[0] });
    expect(second).toEqual({ sessionId: ids[1] });
    const busy = await service.handlers.sttStart({ language: "es" }, ctx);
    expect(busy).toMatchObject({ type: "refused", data: { code: "voice_busy" } });
    expect(fake.calls.spawns.length).toBe(2);
    const cancelled = await service.handlers.sttCancel({ sessionId: ids[0] }, ctx);
    expect(cancelled).toEqual({});
    await service.handlers.sttCancel({ sessionId: ids[0] }, ctx);
    expect(fake.calls.spawns[0].child.killed).toBe(true);

    await expect(
      service.host.sttChunk({ sessionId: ids[1], seq: 0, pcmBase64: PCM }),
    ).resolves.toEqual({ partial: "Bonjour", unavailable: false });
    const oversized = await service.handlers.sttChunk(
      { sessionId: ids[1], seq: 1, pcmBase64: Buffer.alloc(1_920_000, 1).toString("base64") },
      ctx,
    );
    expect(oversized).toMatchObject({ type: "refused", data: { code: "too_large" } });
    service.dispose();
  });

  test("transcribe runs the fixed native binary and refuses malformed output", async () => {
    const root = makeRoot();
    const fake = fakeSpawn();
    const handlers = createLocalVoiceHandlers({ ...baseDeps, root, spawn: fake.spawn });
    const ctx = context();
    const result = await handlers.transcribe({ language: "fr", pcmBase64: PCM }, ctx);
    expect(result).toEqual({ text: "Final texte" });
    const call = fake.calls.spawns[0];
    expect(call.program).toBe(join(root, ".work", "audit", "lab-stt"));
    expect(call.args).toEqual([join(root, ".work", "audit", "whistle.cact"), "fr"]);
    expect(Buffer.concat(call.child.input).toString("base64")).toBe(PCM);
    expect(call.child.ended).toBe(true);

    const malformedRoot = makeRoot();
    const malformed = fakeSpawn({ sttReply: "malformed" });
    const badHandlers = createLocalVoiceHandlers({ ...baseDeps, root: malformedRoot, spawn: malformed.spawn });
    const refused = await badHandlers.transcribe({ language: "en", pcmBase64: PCM }, ctx);
    expect(refused).toMatchObject({ type: "refused", data: { code: "inference_failed" } });
    const short = await badHandlers.transcribe({ language: "en", pcmBase64: Buffer.alloc(100, 1).toString("base64") }, ctx);
    expect(short).toMatchObject({ type: "refused", data: { code: "invalid_input" } });
    expect(JSON.stringify([result, refused, short])).not.toContain(root);
  });

  test("tts keeps one worker warm and returns bounded frames", async () => {
    const root = makeRoot();
    const fake = fakeSpawn({ ttsFrames: 2 });
    const service = createLocalVoiceService({ ...baseDeps, root, spawn: fake.spawn });
    const input = { text: "Bonjour.", language: "fr" as const, voice: "Camille", speed: 1, threads: 4 as const };
    const first = await service.host.tts(input);
    expect(first.frames).toHaveLength(2);
    expect(first.frames.every((frame) => frame.wav === WAV)).toBe(true);
    expect(first.seconds).toBe(1);
    const second = await service.host.tts({ ...input, text: "Salut." });
    expect(second.frames).toHaveLength(2);
    const ttsSpawns = fake.calls.spawns.filter((entry) => entry.args.some((arg) => arg.endsWith("tts.py")));
    expect(ttsSpawns).toHaveLength(1);
    expect(fake.calls.ttsRequests).toHaveLength(2);
    expect(fake.calls.ttsRequests[0]).toMatchObject({
      text: "Bonjour.",
      language: "fr",
      voice: "Camille",
      speed: 1,
      threads: 4,
      native_playback: false,
    });
    service.dispose();
    expect(ttsSpawns[0].child.killed).toBe(true);
  });

  test("tts rejects malformed frames and restarts its dead worker", async () => {
    const root = makeRoot();
    const malformed = fakeSpawn({ ttsMalformed: true });
    const bad = createLocalVoiceService({ ...baseDeps, root, spawn: malformed.spawn });
    const ctx = context();
    const input = { text: "Bonjour.", language: "fr" as const, voice: "Camille", speed: 1, threads: 4 as const };
    const refused = await bad.handlers.tts(input, ctx);
    expect(refused).toMatchObject({ type: "refused", data: { code: "inference_failed" } });
    bad.dispose();
    const worker = malformed.calls.spawns.find((entry) => entry.args.some((arg) => arg.endsWith("tts.py")));
    expect(worker?.child.killed).toBe(true);
  });

  test("helpers that never answer time out and are killed", async () => {
    const root = makeRoot();
    const silent = fakeSpawn({ sttReply: "silent" });
    const handlers = createLocalVoiceHandlers({
      ...baseDeps,
      root,
      spawn: silent.spawn,
      randomId: () => SESSION,
      helperTimeoutMs: 25,
    });
    const ctx = context();
    await handlers.sttStart({ language: "fr" }, ctx);
    const result = await handlers.sttChunk({ sessionId: SESSION, seq: 0, pcmBase64: PCM }, ctx);
    expect(result).toMatchObject({ type: "refused", data: { code: "timeout" } });
    expect(silent.calls.spawns[0].child.killed).toBe(true);
  });

  test("unavailable host refuses voice operations without spawning", async () => {
    const root = join(tmpdir(), "voice-missing-" + process.pid + "-" + Date.now());
    const fake = fakeSpawn();
    const handlers = createLocalVoiceHandlers({ ...baseDeps, root, spawn: fake.spawn });
    const ctx = context();
    expect(await handlers.sttStart({ language: "fr" }, ctx)).toMatchObject({
      type: "refused",
      data: { code: "voice_unavailable" },
    });
    expect(await handlers.transcribe({ language: "fr", pcmBase64: PCM }, ctx)).toMatchObject({
      type: "refused",
      data: { code: "voice_unavailable" },
    });
    expect(await handlers.tts({
      text: "Bonjour.",
      language: "fr",
      voice: "Camille",
      speed: 1,
      threads: 4,
    }, ctx)).toMatchObject({ type: "refused", data: { code: "voice_unavailable" } });
    expect(fake.calls.spawns).toHaveLength(0);
  });
});

describe("companion local voice registration", () => {
  test("registers rune.local-voice when configured and disposes both RPCs plus the host", async () => {
    const root = makeRoot();
    const plugin = createCompanionPlugin({
      allowlistPath: null,
      discover: () => ({
        plugins: [],
        skipped: [],
        warnings: [],
        paths: {
          appId: "rune-opencode",
          rooted: false,
          configDir: "/x",
          dataDir: "/x",
          overridePluginsDir: "/x",
          userPluginsDir: "/x",
          databasePath: "/x",
        },
        channel: "local",
        database: { path: "/x", readable: true },
      }),
      packageScripts: () => {
        throw new Error("unused");
      },
      voiceRoot: root,
    });
    const registered: Array<[PortableDefinition | unknown, Record<string, unknown>]> = [];
    const disposals: string[] = [];
    const cleanup = await plugin.setup({
      rpc: {
        register: async (definition: unknown, handlers: Record<string, (...args: any[]) => unknown>) => {
          registered.push([definition, handlers]);
          const id = (definition as { id: string }).id;
          return {
            dispose: async () => {
              disposals.push(id);
            },
          };
        },
      },
    });
    expect(registered.map(([definition]) => (definition as { id: string }).id)).toEqual([
      "rune.remote-ui",
      "rune.local-voice",
    ]);
    expect(Object.keys(registered[1][1])).toEqual([
      "status",
      "sttStart",
      "sttChunk",
      "sttStop",
      "sttCancel",
      "transcribe",
      "tts",
    ]);
    await cleanup();
    expect(disposals).toEqual(["rune.local-voice", "rune.remote-ui"]);
  });

  test("voice source keeps path-free fixed errors and no network listener", () => {
    const source = readFileSync(new URL("../src/voice.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/Bun\.serve|createServer|\.listen\(|node:(?:http|net|https)|fetch\(/);
    expect(source).not.toMatch(/shell\s*:\s*true/);
    expect(source).not.toMatch(/execSync|execFile/);
  });
});

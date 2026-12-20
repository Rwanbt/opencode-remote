/**
 * Host-side local-voice bridge for the authenticated `rune.local-voice` RPC.
 *
 * Audio is captured and played on the authenticated client device. This module runs only
 * owner-configured inference on the PC:
 * - STT streams bounded PCM16 mono 16 kHz chunks into one helper process per session
 *   (`companion/voice_stt.py`), using the opencode-local-voice checkout's native Whistle engine
 *   for provisional transcripts and final batch transcription;
 * - TTS keeps one warm `lab/tts.py --worker` process and returns progressive WAV frames.
 *
 * Fail-closed properties:
 * - The only host configuration is a root path read from the owner environment or config file;
 *   callers cannot pass paths, programs, arguments or environment variables.
 * - No shell is used; executables and scripts are fixed relative to the owner root.
 * - Inputs, sessions, frames and outputs are bounded; errors never contain host paths.
 */
import { spawn as nodeSpawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  VOICE_LANGUAGES,
  VOICE_MAX_PCM_BASE64,
  VOICE_MAX_PCM_BYTES,
  VOICE_MIN_PCM_BYTES,
  VOICE_TTS_LANGUAGES,
  VOICE_TTS_MAX_FRAMES,
  VOICE_TTS_MAX_FRAME_BASE64,
  VOICE_TTS_MAX_TOTAL_BYTES,
  type SttCancelInput,
  type SttCancelOutput,
  type SttChunkInput,
  type SttChunkOutput,
  type SttStartInput,
  type SttStartOutput,
  type SttStopInput,
  type SttStopOutput,
  type TranscribeInput,
  type TranscribeOutput,
  type TtsFrame,
  type TtsInput,
  type TtsOutput,
  type VoiceLanguage,
  type VoiceRefusalCode,
  type VoiceStatusOutput,
} from "./voice-rpc";

export const LOCAL_VOICE_ROOT_ENV = "OPENCODE_REMOTE_LOCAL_VOICE_ROOT";
export const LOCAL_VOICE_CONFIG_FILE = "local-voice.json";
export const MAX_SESSIONS = 2;
export const MAX_TTS_REQUEST_BYTES = 32 * 1024;
export const MAX_STDERR_BYTES = 64 * 1024;
export const MAX_STDOUT_BYTES = 512 * 1024;

export interface VoiceChild {
  readonly stdin: {
    write(chunk: string | Uint8Array): boolean;
    end?(): void;
  };
  readonly stdout: {
    on(event: "data", listener: (chunk: Uint8Array | string) => void): unknown;
  };
  readonly stderr: {
    on(event: "data", listener: (chunk: Uint8Array | string) => void): unknown;
  };
  on(event: "error" | "exit" | "close", listener: (...args: unknown[]) => void): unknown;
  kill(signal?: string): boolean;
}

export interface VoiceSpawnOptions {
  readonly cwd: string;
  readonly env: Record<string, string | undefined>;
  readonly stdio: ["pipe", "pipe", "pipe"];
}

export type VoiceSpawn = (program: string, args: string[], options: VoiceSpawnOptions) => VoiceChild;

export interface VoiceDeps {
  readonly root?: string | null;
  readonly env?: Record<string, string | undefined>;
  readonly homeDir?: string;
  readonly platform?: string;
  readonly spawn?: VoiceSpawn;
  readonly python?: string | null;
  readonly helperScript?: string;
  readonly randomId?: () => string;
  readonly now?: () => number;
  readonly sessionIdleMs?: number;
  readonly helperTimeoutMs?: number;
  readonly transcribeTimeoutMs?: number;
  readonly ttsTimeoutMs?: number;
}

export const VOICE_REFUSAL_MESSAGES: Readonly<Record<VoiceRefusalCode, string>> = {
  invalid_input: "The voice request is not valid",
  invalid_session: "The voice session is not valid",
  too_large: "The voice payload is too large",
  voice_unavailable: "Local voice is not configured or unavailable on the PC",
  voice_busy: "Local voice is already handling another session",
  inference_failed: "Local voice inference failed",
  timeout: "Local voice operation timed out",
};

export class VoiceError extends Error {
  constructor(readonly code: VoiceRefusalCode) {
    super(VOICE_REFUSAL_MESSAGES[code]);
  }
}

export interface VoiceRefusalContext {
  error(
    type: "refused",
    message: string,
    data: { readonly code: VoiceRefusalCode },
  ): unknown;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function configDir(options: Pick<VoiceDeps, "env" | "homeDir">): string | null {
  const env = options.env ?? process.env;
  if (env.XDG_CONFIG_HOME !== undefined && isAbsolute(env.XDG_CONFIG_HOME)) {
    return join(env.XDG_CONFIG_HOME, "opencode-remote");
  }
  const home = options.homeDir ?? env.HOME;
  return home !== undefined && home.length > 0 ? join(home, ".config", "opencode-remote") : null;
}

function readConfiguredRoot(options: Pick<VoiceDeps, "env" | "homeDir">): string | null {
  const dir = configDir(options);
  if (dir === null) return null;
  const path = join(dir, LOCAL_VOICE_CONFIG_FILE);
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > 4096) return null;
    const text = readFileSync(path, "utf8");
    const raw: unknown = JSON.parse(text);
    if (!isObject(raw) || Object.keys(raw).length !== 1 || typeof raw.root !== "string") return null;
    return isAbsolute(raw.root) ? raw.root : null;
  } catch {
    return null;
  }
}

/** Resolve the owner-configured opencode-local-voice checkout, failing closed on relative paths. */
export function resolveLocalVoiceRoot(options: Pick<VoiceDeps, "root" | "env" | "homeDir"> = {}): string | null {
  if (options.root !== undefined) {
    return options.root !== null && isAbsolute(options.root) ? options.root : null;
  }
  const env = options.env ?? process.env;
  const fromEnv = env[LOCAL_VOICE_ROOT_ENV];
  if (fromEnv !== undefined) {
    return fromEnv.length > 0 && isAbsolute(fromEnv) ? fromEnv : null;
  }
  return readConfiguredRoot(options);
}

function isExecutable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function findInPath(name: string, env: Record<string, string | undefined>, platform: string): string | null {
  const separators = platform === "win32" ? [";"] : [":"];
  const suffixes = platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
  for (const entry of (env.PATH ?? "").split(new RegExp("[" + separators.join("") + "]")).filter(Boolean)) {
    for (const suffix of suffixes) {
      const candidate = join(entry, name + suffix);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return null;
}

interface VoicePaths {
  readonly root: string;
  readonly python: string;
  readonly helperScript: string;
  readonly sttScript: string;
  readonly ttsScript: string;
  readonly labStt: string;
  readonly model: string;
  readonly kittenModel: string;
  readonly kittenSource: string;
  readonly tmp: string;
}

interface PendingReply {
  readonly resolve: (value: Record<string, unknown>) => void;
  readonly reject: (error: VoiceError) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

function codeOf(error: unknown): VoiceRefusalCode {
  return error instanceof VoiceError ? error.code : "inference_failed";
}

function parseJsonLine(line: string): Record<string, unknown> | null {
  if (!line.trim()) return null;
  try {
    const value: unknown = JSON.parse(line);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

function isBase64String(value: unknown, max: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= max &&
    value.length % 4 === 0 &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(value)
  );
}

class SttSession {
  private readonly pending = new Map<number, PendingReply>();
  private buffer = "";
  private readonly decoder = new TextDecoder();
  private nextId = 1;
  private chain: Promise<unknown> = Promise.resolve();
  private closed = false;
  nextSeq = 0;
  totalBytes = 0;
  lastUsed: number;

  constructor(
    readonly id: string,
    readonly language: VoiceLanguage,
    private readonly child: VoiceChild,
    private readonly now: () => number,
    private readonly onClosed: (session: SttSession) => void,
  ) {
    this.lastUsed = now();
    child.stdout.on("data", (chunk) => this.onData(chunk));
    child.stderr.on("data", () => {
      // Bounded/discarded: helper diagnostics never reach logs or RPC responses.
    });
    child.on("error", () => this.fail());
    child.on("close", () => this.fail());
  }

  request(payload: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    const run = (): Promise<Record<string, unknown>> => {
      if (this.closed) return Promise.reject(new VoiceError("invalid_session"));
      this.lastUsed = this.now();
      return new Promise((resolve, reject) => {
        const id = this.nextId++;
        const timer = setTimeout(() => {
          this.pending.delete(id);
          this.close();
          reject(new VoiceError("timeout"));
        }, timeoutMs);
        if (typeof (timer as { unref?: () => void }).unref === "function") {
          (timer as { unref?: () => void }).unref?.();
        }
        this.pending.set(id, { resolve, reject, timer });
        try {
          const line = JSON.stringify({ id, ...payload }) + "\n";
          if (!this.child.stdin.write(line)) {
            // Node streams buffer the line; continue reading the reply.
          }
        } catch {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(new VoiceError("inference_failed"));
        }
      });
    };
    const result = this.chain.then(run, run);
    this.chain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private onData(chunk: Uint8Array | string): void {
    this.buffer += typeof chunk === "string" ? chunk : this.decoder.decode(chunk, { stream: true });
    if (this.buffer.length > MAX_STDOUT_BYTES) {
      this.fail();
      return;
    }
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";
    for (const line of lines) {
      const message = parseJsonLine(line);
      if (!message) continue;
      const id = message.id;
      if (typeof id !== "number") continue;
      const pending = this.pending.get(id);
      if (!pending) continue;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      const event = message.event;
      if (event === "error") {
        const code = message.code === "too_large" ? "too_large" : "inference_failed";
        pending.reject(new VoiceError(code));
      } else if (event === "partial" || event === "result") {
        pending.resolve(message);
      } else {
        pending.reject(new VoiceError("inference_failed"));
      }
    }
  }

  private fail(): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectAll(new VoiceError("inference_failed"));
    this.onClosed(this);
  }

  private rejectAll(error: VoiceError): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  cancel(): void {
    if (this.closed) return;
    try {
      this.child.stdin.write(JSON.stringify({ id: 0, cmd: "cancel" }) + "\n");
    } catch {
      // The child is killed below regardless.
    }
    this.close();
  }

  close(): void {
    if (this.closed) {
      this.rejectAll(new VoiceError("invalid_session"));
      return;
    }
    this.closed = true;
    this.rejectAll(new VoiceError("invalid_session"));
    try {
      this.child.stdin.end?.();
    } catch {
      // Ignore.
    }
    try {
      this.child.kill("SIGTERM");
    } catch {
      // Ignore.
    }
    this.onClosed(this);
  }
}

interface TtsPending {
  readonly resolve: (value: TtsOutput) => void;
  readonly reject: (error: VoiceError) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly frames: TtsFrame[];
  totalBytes: number;
}

class TtsWorker {
  private child: VoiceChild | null = null;
  private buffer = "";
  private decoder = new TextDecoder();
  private pending: TtsPending | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private disposed = false;

  constructor(
    private readonly deps: {
      readonly spawn: VoiceSpawn;
      readonly python: string;
      readonly script: string;
      readonly root: string;
      readonly env: Record<string, string | undefined>;
      readonly now: () => number;
      readonly timeoutMs: number;
    },
  ) {}

  request(input: TtsInput): Promise<TtsOutput> {
    const run = (): Promise<TtsOutput> => {
      if (this.disposed) return Promise.reject(new VoiceError("voice_unavailable"));
      let child: VoiceChild;
      try {
        child = this.ensureChild();
      } catch {
        return Promise.reject(new VoiceError("voice_unavailable"));
      }
      const line = JSON.stringify({
        text: input.text,
        language: input.language,
        voice: input.voice,
        speed: input.speed,
        threads: input.threads,
        native_playback: false,
      }) + "\n";
      if (Buffer.byteLength(line, "utf8") > MAX_TTS_REQUEST_BYTES) {
        return Promise.reject(new VoiceError("invalid_input"));
      }
      return new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          this.pending = null;
          this.resetChild();
          reject(new VoiceError("timeout"));
        }, this.deps.timeoutMs);
        if (typeof (timer as { unref?: () => void }).unref === "function") {
          (timer as { unref?: () => void }).unref?.();
        }
        this.pending = {
          resolve: (value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(value);
          },
          reject: (error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(error);
          },
          timer,
          frames: [],
          totalBytes: 0,
        };
        try {
          child.stdin.write(line);
        } catch {
          this.failPending("inference_failed");
          this.resetChild();
        }
      });
    };
    const result = this.chain.then(run, run);
    this.chain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private ensureChild(): VoiceChild {
    if (this.child !== null) return this.child;
    this.buffer = "";
    this.decoder = new TextDecoder();
    const child = this.deps.spawn(this.deps.python, [this.deps.script, "--worker"], {
      cwd: this.deps.root,
      env: {
        ...this.deps.env,
        TMPDIR: this.deps.env.TMPDIR ?? tmpdir(),
        HF_HUB_OFFLINE: "1",
        TRANSFORMERS_OFFLINE: "1",
        PYTHONUNBUFFERED: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    child.stdout.on("data", (chunk) => this.onData(chunk));
    child.stderr.on("data", () => {
      // Bounded/discarded: model/library diagnostics never reach RPC responses.
    });
    child.on("error", () => this.resetChild());
    child.on("close", () => this.resetChild());
    return child;
  }

  private resetChild(): void {
    const child = this.child;
    this.child = null;
    this.buffer = "";
    this.decoder = new TextDecoder();
    if (child !== null) {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore.
      }
    }
    this.failPending("inference_failed");
  }

  private failPending(code: VoiceRefusalCode): void {
    const pending = this.pending;
    this.pending = null;
    if (pending) pending.reject(new VoiceError(code));
  }

  private onData(chunk: Uint8Array | string): void {
    if (this.pending === null) return;
    this.buffer += typeof chunk === "string" ? chunk : this.decoder.decode(chunk, { stream: true });
    if (this.buffer.length > VOICE_TTS_MAX_FRAME_BASE64 + 1024 * 1024) {
      this.resetChild();
      return;
    }
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";
    for (const line of lines) {
      const pending = this.pending;
      if (!pending) return;
      const message = parseJsonLine(line);
      if (!message) continue;
      const type = message.type;
      if (type === "playing") continue;
      if (type === "audio") {
        const wav = message.wav;
        const seconds = message.seconds;
        if (
          !isBase64String(wav, VOICE_TTS_MAX_FRAME_BASE64) ||
          typeof seconds !== "number" ||
          !Number.isFinite(seconds) ||
          seconds <= 0 ||
          seconds > 3600
        ) {
          this.resetChild();
          return;
        }
        const bytes = Buffer.from(wav, "base64");
        if (
          bytes.length < 44 ||
          bytes.subarray(0, 4).toString("ascii") !== "RIFF" ||
          bytes.subarray(8, 12).toString("ascii") !== "WAVE"
        ) {
          this.resetChild();
          return;
        }
        pending.totalBytes += bytes.length;
        if (
          pending.frames.length >= VOICE_TTS_MAX_FRAMES ||
          pending.totalBytes > VOICE_TTS_MAX_TOTAL_BYTES
        ) {
          this.resetChild();
          return;
        }
        pending.frames.push({ wav, seconds });
        continue;
      }
      if (type === "error") {
        this.pending = null;
        pending.reject(new VoiceError("inference_failed"));
        return;
      }
      if (type === "done") {
        this.pending = null;
        if (pending.frames.length === 0) {
          pending.reject(new VoiceError("inference_failed"));
          return;
        }
        const seconds =
          typeof message.seconds === "number" && Number.isFinite(message.seconds) && message.seconds >= 0
            ? message.seconds
            : pending.frames.reduce((sum, frame) => sum + frame.seconds, 0);
        pending.resolve({ frames: pending.frames, seconds });
        return;
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.resetChild();
  }
}

export class VoiceHost {
  private readonly spawn: VoiceSpawn;
  private readonly env: Record<string, string | undefined>;
  private readonly platform: string;
  private readonly now: () => number;
  private readonly makeId: () => string;
  private readonly sessionIdleMs: number;
  private readonly helperTimeoutMs: number;
  private readonly transcribeTimeoutMs: number;
  private readonly ttsTimeoutMs: number;
  private readonly sessions = new Map<string, SttSession>();
  private ttsWorker: TtsWorker | null = null;
  private disposed = false;

  constructor(private readonly deps: VoiceDeps = {}) {
    this.spawn =
      deps.spawn ??
      ((program, args, options) =>
        nodeSpawn(program, args, {
          cwd: options.cwd,
          env: options.env,
          stdio: options.stdio,
          shell: false,
        }) as unknown as VoiceChild);
    this.env = deps.env ?? process.env;
    this.platform = deps.platform ?? process.platform;
    this.now = deps.now ?? (() => Date.now());
    this.makeId = deps.randomId ?? (() => randomBytes(16).toString("hex"));
    this.sessionIdleMs = deps.sessionIdleMs ?? 30_000;
    this.helperTimeoutMs = deps.helperTimeoutMs ?? 10_000;
    this.transcribeTimeoutMs = deps.transcribeTimeoutMs ?? 185_000;
    this.ttsTimeoutMs = deps.ttsTimeoutMs ?? 300_000;
  }

  configured(): boolean {
    return resolveLocalVoiceRoot(this.deps) !== null;
  }

  private paths(): VoicePaths | null {
    const root = resolveLocalVoiceRoot(this.deps);
    if (root === null || !isDirectory(root)) return null;
    const python = this.resolvePython(root);
    if (python === null) return null;
    const helperScript = this.deps.helperScript ?? fileURLToPath(new URL("../voice_stt.py", import.meta.url));
    const tmp = isDirectory(join(root, ".work", "tmp")) ? join(root, ".work", "tmp") : tmpdir();
    return {
      root,
      python,
      helperScript,
      sttScript: join(root, "lab", "stt_capture.py"),
      ttsScript: join(root, "lab", "tts.py"),
      labStt: join(root, ".work", "audit", "lab-stt"),
      model: join(root, ".work", "audit", "whistle.cact"),
      kittenModel: join(root, ".work", "audit", "kitten-model"),
      kittenSource: join(root, ".work", "audit", "kitten-source"),
      tmp,
    };
  }

  private resolvePython(root: string): string | null {
    if (this.deps.python !== undefined) return this.deps.python;
    const candidates =
      this.platform === "win32"
        ? [join(root, ".work", "lab-venv", "Scripts", "python.exe"), join(root, ".work", "lab-venv", "bin", "python")]
        : [join(root, ".work", "lab-venv", "bin", "python")];
    for (const candidate of candidates) {
      if (isExecutable(candidate)) return candidate;
    }
    return findInPath("python3", this.env, this.platform) ?? findInPath("python", this.env, this.platform);
  }

  private hasLibCactus(root: string): boolean {
    return (
      isFile(join(root, ".work", "audit", "libcactus.so")) ||
      isFile(join(root, ".work", "audit", "libcactus.dylib")) ||
      isFile(join(root, ".work", "audit", "libcactus.dll"))
    );
  }

  private sttAvailable(paths: VoicePaths | null): boolean {
    if (paths === null) return false;
    if (!isFile(paths.helperScript) || !isFile(paths.sttScript) || !isFile(paths.model)) return false;
    if (!this.hasLibCactus(paths.root)) return false;
    if (isExecutable(paths.labStt)) return true;
    try {
      return readFileSync(paths.sttScript, "utf8").includes("--batch");
    } catch {
      return false;
    }
  }

  private ttsAvailable(paths: VoicePaths | null): boolean {
    if (paths === null) return false;
    return (
      isFile(paths.ttsScript) &&
      isDirectory(paths.kittenModel) &&
      isDirectory(paths.kittenSource)
    );
  }

  async status(): Promise<VoiceStatusOutput> {
    try {
      const paths = this.disposed ? null : this.paths();
      const stt = this.sttAvailable(paths);
      const tts = this.ttsAvailable(paths);
      return {
        available: stt || tts,
        stt,
        tts,
        languages: [...VOICE_LANGUAGES],
        ttsLanguages: [...VOICE_TTS_LANGUAGES],
      };
    } catch {
      return {
        available: false,
        stt: false,
        tts: false,
        languages: [...VOICE_LANGUAGES],
        ttsLanguages: [...VOICE_TTS_LANGUAGES],
      };
    }
  }

  private requireStt(): VoicePaths {
    if (this.disposed) throw new VoiceError("voice_unavailable");
    const paths = this.paths();
    if (!this.sttAvailable(paths) || paths === null) throw new VoiceError("voice_unavailable");
    return paths;
  }

  private requireTts(): VoicePaths {
    if (this.disposed) throw new VoiceError("voice_unavailable");
    const paths = this.paths();
    if (!this.ttsAvailable(paths) || paths === null) throw new VoiceError("voice_unavailable");
    return paths;
  }

  private childEnv(paths: VoicePaths, extra: Record<string, string> = {}): Record<string, string | undefined> {
    return { ...this.env, PYTHONUNBUFFERED: "1", TMPDIR: paths.tmp, ...extra };
  }

  private sweepIdle(): void {
    const cutoff = this.now() - this.sessionIdleMs;
    for (const [id, session] of this.sessions) {
      if (session.lastUsed < cutoff) {
        this.sessions.delete(id);
        session.cancel();
      }
    }
  }

  private scheduleSweep(id: string): void {
    const timer = setTimeout(() => {
      const session = this.sessions.get(id);
      if (session && this.now() - session.lastUsed >= this.sessionIdleMs) {
        this.sessions.delete(id);
        session.cancel();
      }
    }, this.sessionIdleMs + 50);
    if (typeof (timer as { unref?: () => void }).unref === "function") {
      (timer as { unref?: () => void }).unref?.();
    }
  }

  async sttStart(input: SttStartInput): Promise<SttStartOutput> {
    const paths = this.requireStt();
    this.sweepIdle();
    if (this.sessions.size >= MAX_SESSIONS) throw new VoiceError("voice_busy");
    let id = this.makeId();
    if (!/^[0-9a-f]{32}$/.test(id)) {
      throw new VoiceError("inference_failed");
    }
    while (this.sessions.has(id)) id = this.makeId();
    let child: VoiceChild;
    try {
      child = this.spawn(paths.python, [paths.helperScript, paths.root, input.language], {
        cwd: paths.root,
        env: this.childEnv(paths),
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch {
      throw new VoiceError("voice_unavailable");
    }
    const session = new SttSession(id, input.language, child, this.now, (closed) => {
      if (this.sessions.get(closed.id) === closed) this.sessions.delete(closed.id);
    });
    this.sessions.set(id, session);
    this.scheduleSweep(id);
    return { sessionId: id };
  }

  async sttChunk(input: SttChunkInput): Promise<SttChunkOutput> {
    this.sweepIdle();
    const session = this.sessions.get(input.sessionId);
    if (!session) throw new VoiceError("invalid_session");
    if (input.seq !== session.nextSeq) throw new VoiceError("invalid_input");
    if (!isBase64String(input.pcmBase64, VOICE_MAX_PCM_BASE64)) {
      throw new VoiceError(input.pcmBase64.length > VOICE_MAX_PCM_BASE64 ? "too_large" : "invalid_input");
    }
    const bytes = Buffer.from(input.pcmBase64, "base64");
    if (
      bytes.length === 0 ||
      bytes.length % 2 !== 0 ||
      session.totalBytes + bytes.length > VOICE_MAX_PCM_BYTES
    ) {
      throw new VoiceError(bytes.length + session.totalBytes > VOICE_MAX_PCM_BYTES ? "too_large" : "invalid_input");
    }
    let reply: Record<string, unknown>;
    try {
      reply = await session.request({ cmd: "chunk", pcm: input.pcmBase64 }, this.helperTimeoutMs);
    } catch (error) {
      if (codeOf(error) === "timeout" && this.sessions.get(session.id) === session) {
        this.sessions.delete(session.id);
      }
      throw error;
    }
    session.nextSeq += 1;
    session.totalBytes += bytes.length;
    const partial = typeof reply.text === "string" ? reply.text.slice(0, 16000) : "";
    return { partial, unavailable: reply.unavailable === true };
  }

  async sttStop(input: SttStopInput): Promise<SttStopOutput> {
    const session = this.sessions.get(input.sessionId);
    if (!session) throw new VoiceError("invalid_session");
    this.sessions.delete(input.sessionId);
    try {
      const reply = await session.request({ cmd: "stop" }, this.transcribeTimeoutMs);
      const text = typeof reply.text === "string" ? reply.text.slice(0, 16000) : "";
      session.close();
      return { text };
    } catch (error) {
      session.close();
      throw error;
    }
  }

  async sttCancel(input: SttCancelInput): Promise<SttCancelOutput> {
    const session = this.sessions.get(input.sessionId);
    if (session) {
      this.sessions.delete(input.sessionId);
      session.cancel();
    }
    return {};
  }

  private runProcess(
    paths: VoicePaths,
    program: string,
    args: readonly string[],
    input: Uint8Array,
    timeoutMs: number,
    extraEnv: Record<string, string> = {},
  ): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      let child: VoiceChild;
      try {
        child = this.spawn(program, [...args], {
          cwd: paths.root,
          env: this.childEnv(paths, extraEnv),
          stdio: ["pipe", "pipe", "pipe"],
        });
      } catch {
        reject(new VoiceError("voice_unavailable"));
        return;
      }
      const stdout: Buffer[] = [];
      let stdoutBytes = 0;
      let settled = false;
      const finish = (error: VoiceError | null, output?: Buffer) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(output ?? Buffer.alloc(0));
      };
      const timer = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore.
        }
        finish(new VoiceError("timeout"));
      }, timeoutMs);
      if (typeof (timer as { unref?: () => void }).unref === "function") {
        (timer as { unref?: () => void }).unref?.();
      }
      child.stdout.on("data", (chunk) => {
        const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk);
        stdoutBytes += bytes.length;
        if (stdoutBytes > MAX_STDOUT_BYTES) {
          try {
            child.kill("SIGTERM");
          } catch {
            // Ignore.
          }
          finish(new VoiceError("too_large"));
          return;
        }
        stdout.push(bytes);
      });
      child.stderr.on("data", () => {
        // Discarded; errors remain fixed and path-free.
      });
      child.on("error", () => finish(new VoiceError("voice_unavailable")));
      child.on("close", (code) => {
        if (settled) return;
        if (code === 0) finish(null, Buffer.concat(stdout));
        else finish(new VoiceError("inference_failed"));
      });
      try {
        child.stdin.write(input);
        child.stdin.end?.();
      } catch {
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore.
        }
        finish(new VoiceError("inference_failed"));
      }
    });
  }

  async transcribe(input: TranscribeInput): Promise<TranscribeOutput> {
    const paths = this.requireStt();
    if (input.pcmBase64.length > VOICE_MAX_PCM_BASE64) throw new VoiceError("too_large");
    if (!isBase64String(input.pcmBase64, VOICE_MAX_PCM_BASE64)) throw new VoiceError("invalid_input");
    const pcm = Buffer.from(input.pcmBase64, "base64");
    if (pcm.length < VOICE_MIN_PCM_BYTES || pcm.length > VOICE_MAX_PCM_BYTES || pcm.length % 2 !== 0) {
      throw new VoiceError(pcm.length > VOICE_MAX_PCM_BYTES ? "too_large" : "invalid_input");
    }
    let output: Buffer;
    if (isExecutable(paths.labStt)) {
      output = await this.runProcess(
        paths,
        paths.labStt,
        [paths.model, input.language],
        pcm,
        this.transcribeTimeoutMs,
      );
    } else {
      output = await this.runProcess(
        paths,
        paths.python,
        [paths.sttScript, input.language, "--batch"],
        pcm,
        this.transcribeTimeoutMs,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(output.toString("utf8"));
    } catch {
      throw new VoiceError("inference_failed");
    }
    if (!isObject(parsed) || parsed.event === "error" || typeof parsed.text !== "string") {
      throw new VoiceError("inference_failed");
    }
    return { text: parsed.text.slice(0, 16000) };
  }

  async tts(input: TtsInput): Promise<TtsOutput> {
    const paths = this.requireTts();
    if (this.ttsWorker === null) {
      this.ttsWorker = new TtsWorker({
        spawn: this.spawn,
        python: paths.python,
        script: paths.ttsScript,
        root: paths.root,
        env: this.childEnv(paths),
        now: this.now,
        timeoutMs: this.ttsTimeoutMs,
      });
    }
    return this.ttsWorker.request(input);
  }

  dispose(): void {
    this.disposed = true;
    for (const [id, session] of this.sessions) {
      this.sessions.delete(id);
      session.cancel();
    }
    this.ttsWorker?.dispose();
    this.ttsWorker = null;
  }
}

export type LocalVoiceHandlers = ReturnType<typeof createHandlersForHost>;

function createHandlersForHost(host: VoiceHost) {
  const refuse = (context: VoiceRefusalContext, error: unknown): unknown => {
    const code = codeOf(error);
    return context.error("refused", VOICE_REFUSAL_MESSAGES[code], { code });
  };
  const guarded =
    <Input, Output>(run: (input: Input) => Promise<Output>) =>
    async (input: Input, context: VoiceRefusalContext): Promise<Output | unknown> => {
      try {
        return await run(input);
      } catch (error) {
        return refuse(context, error);
      }
    };
  return {
    status: async (_input: Record<string, never>, _context: unknown): Promise<VoiceStatusOutput> =>
      host.status(),
    sttStart: guarded((input: SttStartInput) => host.sttStart(input)),
    sttChunk: guarded((input: SttChunkInput) => host.sttChunk(input)),
    sttStop: guarded((input: SttStopInput) => host.sttStop(input)),
    sttCancel: guarded((input: SttCancelInput) => host.sttCancel(input)),
    transcribe: guarded((input: TranscribeInput) => host.transcribe(input)),
    tts: guarded((input: TtsInput) => host.tts(input)),
  };
}

export interface LocalVoiceService {
  readonly host: VoiceHost;
  readonly handlers: LocalVoiceHandlers;
  dispose(): void;
}

export function createLocalVoiceService(deps: VoiceDeps = {}): LocalVoiceService {
  const host = new VoiceHost(deps);
  return {
    host,
    handlers: createHandlersForHost(host),
    dispose: () => host.dispose(),
  };
}

export function createLocalVoiceHandlers(deps: VoiceDeps = {}): LocalVoiceHandlers {
  return createLocalVoiceService(deps).handlers;
}

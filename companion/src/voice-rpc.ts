/**
 * Local-voice RPC between the PC companion and remote clients.
 *
 * Wire contract:
 * - id: `rune.local-voice`
 * - `status` input `{}` -> availability and supported languages (no host paths)
 * - `sttStart` input `{ language }` -> `{ sessionId }`
 * - `sttChunk` input `{ sessionId, seq, pcmBase64 }` -> `{ partial, unavailable }`
 * - `sttStop` input `{ sessionId }` -> `{ text }`
 * - `sttCancel` input `{ sessionId }` -> `{}`
 * - `transcribe` input `{ language, pcmBase64 }` -> `{ text }`
 * - `tts` input `{ text, language, voice, speed, threads }` -> `{ frames, seconds }`
 *
 * Audio always originates on the authenticated client device and is inferred on the PC;
 * outputs never contain host filesystem paths, and refusals are fixed path-free errors.
 * This file has no runtime imports, so loading it loads no Node module.
 */

export const LOCAL_VOICE_RPC_ID = "rune.local-voice";
export const LOCAL_VOICE_RPC_VENDOR = "opencode-remote-companion";

export const VOICE_REFUSAL_CODES = [
  "invalid_input",
  "invalid_session",
  "too_large",
  "voice_unavailable",
  "voice_busy",
  "inference_failed",
  "timeout",
] as const;

export type VoiceRefusalCode = (typeof VOICE_REFUSAL_CODES)[number];

export const VOICE_LANGUAGES = ["fr", "en", "es"] as const;
export type VoiceLanguage = (typeof VOICE_LANGUAGES)[number];

export const VOICE_TTS_LANGUAGES = ["fr", "es"] as const;
export type VoiceTtsLanguage = (typeof VOICE_TTS_LANGUAGES)[number];

export const VOICE_CATALOG: Readonly<Record<VoiceTtsLanguage, readonly string[]>> = {
  fr: ["Camille", "Chloe", "Manon", "Louis", "Antoine", "Julien", "Mathis", "Etienne"],
  es: [
    "Lucia",
    "Carmen",
    "Javier",
    "Diego",
    "Eleanor",
    "Martha",
    "Serena",
    "Iris",
    "Grace",
    "Edith",
    "Diana",
    "Otis",
    "Vincent",
  ],
};

/** Mono 16 kHz PCM16 captured on the client: 60 seconds maximum. */
export const VOICE_PCM_SAMPLE_RATE = 16000;
export const VOICE_MAX_SECONDS = 60;
export const VOICE_MAX_PCM_BYTES = VOICE_PCM_SAMPLE_RATE * 2 * VOICE_MAX_SECONDS;
export const VOICE_MIN_PCM_BYTES = 3200;
export const VOICE_MAX_PCM_BASE64 = Math.ceil(VOICE_MAX_PCM_BYTES / 3) * 4;

export const VOICE_TTS_MAX_TEXT = 4000;
export const VOICE_TTS_MAX_FRAMES = 256;
export const VOICE_TTS_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
export const VOICE_TTS_MAX_FRAME_BASE64 = 12 * 1024 * 1024;
export const VOICE_TTS_MIN_SPEED = 0.75;
export const VOICE_TTS_MAX_SPEED = 1.25;
export const VOICE_TTS_THREADS = [2, 4, 8] as const;

export type VoiceStatusInput = Record<string, never>;
export interface VoiceStatusOutput {
  available: boolean;
  stt: boolean;
  tts: boolean;
  languages: VoiceLanguage[];
  ttsLanguages: VoiceTtsLanguage[];
}

export interface SttStartInput {
  language: VoiceLanguage;
}
export interface SttStartOutput {
  sessionId: string;
}

export interface SttChunkInput {
  sessionId: string;
  seq: number;
  pcmBase64: string;
}
export interface SttChunkOutput {
  partial: string;
  unavailable: boolean;
}

export interface SttStopInput {
  sessionId: string;
}
export interface SttStopOutput {
  text: string;
}

export type SttCancelInput = SttStopInput;
export type SttCancelOutput = Record<string, never>;

export interface TranscribeInput {
  language: VoiceLanguage;
  pcmBase64: string;
}
export interface TranscribeOutput {
  text: string;
}

export interface TtsInput {
  text: string;
  language: VoiceTtsLanguage;
  voice: string;
  speed: number;
  threads: 2 | 4 | 8;
}
export interface TtsFrame {
  wav: string;
  seconds: number;
}
export interface TtsOutput {
  frames: TtsFrame[];
  seconds: number;
}

/** Minimal structural mirror of `Rpc.PortableDefinition` from `@opencode/plugin@2.0.16`. */
export interface VoicePortableValueSchema {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (
      value: unknown,
    ) => { readonly value: unknown } | { readonly issues: ReadonlyArray<{ message: string }> };
  };
}

export interface VoicePortableMethod {
  readonly input: VoicePortableValueSchema;
  readonly output: VoicePortableValueSchema;
  readonly errors?: Readonly<Record<string, VoicePortableValueSchema>>;
}

export interface VoicePortableDefinition {
  readonly id: string;
  readonly events: Readonly<Record<string, never>>;
  readonly methods: Readonly<Record<string, VoicePortableMethod>>;
}

type TypedSchema<T> = VoicePortableValueSchema & {
  readonly "~standard": { readonly types?: { readonly input: T; readonly output: T } };
};

function schema<T>(check: (value: unknown) => string | null): TypedSchema<T> {
  return {
    "~standard": {
      version: 1,
      vendor: LOCAL_VOICE_RPC_VENDOR,
      validate: (value) => {
        const issue = check(value);
        return issue ? { issues: [{ message: issue }] } : { value: value as T };
      },
    },
  };
}

const SESSION_ID_PATTERN = /^[0-9a-f]{32}$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const allowed = new Set(keys);
  return Object.keys(value).every((key) => allowed.has(key));
}

function isLanguage(value: unknown): value is VoiceLanguage {
  return typeof value === "string" && (VOICE_LANGUAGES as readonly string[]).includes(value);
}

function isTtsLanguage(value: unknown): value is VoiceTtsLanguage {
  return typeof value === "string" && (VOICE_TTS_LANGUAGES as readonly string[]).includes(value);
}

function isSessionId(value: unknown): value is string {
  return typeof value === "string" && SESSION_ID_PATTERN.test(value);
}

function isBase64(value: unknown, maxChars: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxChars &&
    value.length % 4 === 0 &&
    BASE64_PATTERN.test(value)
  );
}

function isJsonSafe(value: unknown, seen: Set<object>, depth: number): boolean {
  if (depth > 32) return false;
  if (value === null) return true;
  switch (typeof value) {
    case "string":
    case "boolean":
      return true;
    case "number":
      return Number.isFinite(value);
    case "object": {
      if (seen.has(value)) return false;
      seen.add(value);
      let ok = true;
      if (Array.isArray(value)) {
        for (const item of value) {
          if (!isJsonSafe(item, seen, depth + 1)) {
            ok = false;
            break;
          }
        }
      } else {
        const prototype = Object.getPrototypeOf(value);
        if (prototype !== Object.prototype && prototype !== null) {
          ok = false;
        } else {
          for (const item of Object.values(value as Record<string, unknown>)) {
            if (!isJsonSafe(item, seen, depth + 1)) {
              ok = false;
              break;
            }
          }
        }
      }
      seen.delete(value);
      return ok;
    }
    default:
      return false;
  }
}

function checkEmptyObject(value: unknown): string | null {
  return isObject(value) && Object.keys(value).length === 0 ? null : "input must be an empty object";
}

function checkStatusOutput(value: unknown): string | null {
  if (!isObject(value)) return "output must be an object";
  if (!hasOnlyKeys(value, ["available", "stt", "tts", "languages", "ttsLanguages"])) {
    return "output must contain only availability and language fields";
  }
  if (Object.keys(value).length !== 5) return "output must contain exactly five fields";
  if (typeof value.available !== "boolean" || typeof value.stt !== "boolean" || typeof value.tts !== "boolean") {
    return "availability fields must be booleans";
  }
  if (!Array.isArray(value.languages) || !value.languages.every(isLanguage)) {
    return "languages must be supported language codes";
  }
  if (!Array.isArray(value.ttsLanguages) || !value.ttsLanguages.every(isTtsLanguage)) {
    return "ttsLanguages must be supported synthesis language codes";
  }
  return isJsonSafe(value, new Set(), 0) ? null : "output must be a JSON value";
}

function checkLanguageInput(value: unknown): string | null {
  if (!isObject(value)) return "input must be an object";
  if (!hasOnlyKeys(value, ["language"])) return "input must contain only language";
  return isLanguage(value.language) ? null : "language must be fr, en or es";
}

function checkSessionInput(value: unknown): string | null {
  if (!isObject(value)) return "input must be an object";
  if (!hasOnlyKeys(value, ["sessionId"])) return "input must contain only sessionId";
  return isSessionId(value.sessionId) ? null : "sessionId is not valid";
}

function checkSttStartOutput(value: unknown): string | null {
  if (!isObject(value)) return "output must be an object";
  if (!hasOnlyKeys(value, ["sessionId"]) || Object.keys(value).length !== 1) {
    return "output must contain only sessionId";
  }
  return isSessionId(value.sessionId) ? null : "sessionId is not valid";
}

function checkSttChunkInput(value: unknown): string | null {
  if (!isObject(value)) return "input must be an object";
  if (!hasOnlyKeys(value, ["sessionId", "seq", "pcmBase64"])) {
    return "input must contain only sessionId, seq and pcmBase64";
  }
  if (!isSessionId(value.sessionId)) return "sessionId is not valid";
  if (typeof value.seq !== "number" || !Number.isInteger(value.seq) || value.seq < 0 || value.seq > 1000) {
    return "seq must be a non-negative integer";
  }
  if (!isBase64(value.pcmBase64, VOICE_MAX_PCM_BASE64)) {
    return "pcmBase64 must be bounded standard base64";
  }
  return null;
}

function checkSttChunkOutput(value: unknown): string | null {
  if (!isObject(value)) return "output must be an object";
  if (!hasOnlyKeys(value, ["partial", "unavailable"]) || Object.keys(value).length !== 2) {
    return "output must contain only partial and unavailable";
  }
  if (typeof value.partial !== "string" || value.partial.length > 16000) {
    return "partial must be a bounded string";
  }
  if (typeof value.unavailable !== "boolean") return "unavailable must be a boolean";
  return isJsonSafe(value, new Set(), 0) ? null : "output must be a JSON value";
}

function checkTextOutput(value: unknown): string | null {
  if (!isObject(value)) return "output must be an object";
  if (!hasOnlyKeys(value, ["text"]) || Object.keys(value).length !== 1) {
    return "output must contain only text";
  }
  if (typeof value.text !== "string" || value.text.length > 16000) {
    return "text must be a bounded string";
  }
  return isJsonSafe(value, new Set(), 0) ? null : "output must be a JSON value";
}

function checkTranscribeInput(value: unknown): string | null {
  if (!isObject(value)) return "input must be an object";
  if (!hasOnlyKeys(value, ["language", "pcmBase64"])) {
    return "input must contain only language and pcmBase64";
  }
  if (!isLanguage(value.language)) return "language must be fr, en or es";
  if (!isBase64(value.pcmBase64, VOICE_MAX_PCM_BASE64)) {
    return "pcmBase64 must be bounded standard base64";
  }
  return null;
}

function checkTtsInput(value: unknown): string | null {
  if (!isObject(value)) return "input must be an object";
  if (!hasOnlyKeys(value, ["text", "language", "voice", "speed", "threads"])) {
    return "input must contain only text, language, voice, speed and threads";
  }
  if (
    typeof value.text !== "string" ||
    value.text.trim().length === 0 ||
    value.text.length > VOICE_TTS_MAX_TEXT
  ) {
    return "text must be a non-empty string of at most 4000 characters";
  }
  if (!isTtsLanguage(value.language)) return "language must be fr or es";
  if (
    typeof value.voice !== "string" ||
    !VOICE_CATALOG[value.language].includes(value.voice)
  ) {
    return "voice is not available for this language";
  }
  if (
    typeof value.speed !== "number" ||
    !Number.isFinite(value.speed) ||
    value.speed < VOICE_TTS_MIN_SPEED ||
    value.speed > VOICE_TTS_MAX_SPEED
  ) {
    return "speed must be between 0.75 and 1.25";
  }
  if (
    typeof value.threads !== "number" ||
    !Number.isInteger(value.threads) ||
    !(VOICE_TTS_THREADS as readonly number[]).includes(value.threads)
  ) {
    return "threads must be 2, 4 or 8";
  }
  return null;
}

function checkTtsOutput(value: unknown): string | null {
  if (!isObject(value)) return "output must be an object";
  if (!hasOnlyKeys(value, ["frames", "seconds"]) || Object.keys(value).length !== 2) {
    return "output must contain only frames and seconds";
  }
  if (
    typeof value.seconds !== "number" ||
    !Number.isFinite(value.seconds) ||
    value.seconds < 0 ||
    value.seconds > 3600
  ) {
    return "seconds must be a finite non-negative number";
  }
  if (!Array.isArray(value.frames) || value.frames.length === 0 || value.frames.length > VOICE_TTS_MAX_FRAMES) {
    return "frames must be a non-empty bounded array";
  }
  for (const frame of value.frames) {
    if (!isObject(frame)) return "frame must be an object";
    if (!hasOnlyKeys(frame, ["wav", "seconds"]) || Object.keys(frame).length !== 2) {
      return "frame must contain only wav and seconds";
    }
    if (!isBase64(frame.wav, VOICE_TTS_MAX_FRAME_BASE64)) {
      return "frame wav must be bounded standard base64";
    }
    if (
      typeof frame.seconds !== "number" ||
      !Number.isFinite(frame.seconds) ||
      frame.seconds <= 0 ||
      frame.seconds > 3600
    ) {
      return "frame seconds must be a finite positive number";
    }
  }
  return isJsonSafe(value, new Set(), 0) ? null : "output must be a JSON value";
}

function checkRefusalData(value: unknown): string | null {
  if (!isObject(value)) return "error data must be an object";
  if (!hasOnlyKeys(value, ["code"]) || Object.keys(value).length !== 1) {
    return "error data must contain only code";
  }
  if (
    typeof value.code !== "string" ||
    !(VOICE_REFUSAL_CODES as readonly string[]).includes(value.code)
  ) {
    return "code must be a voice refusal code";
  }
  return null;
}

const refused = schema<{ code: VoiceRefusalCode }>(checkRefusalData);
const textOutput = schema<{ text: string }>(checkTextOutput);
const emptyOutput = schema<Record<string, never>>(checkEmptyObject);

export const LocalVoiceRpc = {
  id: LOCAL_VOICE_RPC_ID,
  events: {},
  methods: {
    status: {
      input: schema<VoiceStatusInput>(checkEmptyObject),
      output: schema<VoiceStatusOutput>(checkStatusOutput),
    },
    sttStart: {
      input: schema<SttStartInput>(checkLanguageInput),
      output: schema<SttStartOutput>(checkSttStartOutput),
      errors: { refused },
    },
    sttChunk: {
      input: schema<SttChunkInput>(checkSttChunkInput),
      output: schema<SttChunkOutput>(checkSttChunkOutput),
      errors: { refused },
    },
    sttStop: {
      input: schema<SttStopInput>(checkSessionInput),
      output: textOutput,
      errors: { refused },
    },
    sttCancel: {
      input: schema<SttCancelInput>(checkSessionInput),
      output: emptyOutput,
      errors: { refused },
    },
    transcribe: {
      input: schema<TranscribeInput>(checkTranscribeInput),
      output: textOutput,
      errors: { refused },
    },
    tts: {
      input: schema<TtsInput>(checkTtsInput),
      output: schema<TtsOutput>(checkTtsOutput),
      errors: { refused },
    },
  },
} satisfies VoicePortableDefinition;

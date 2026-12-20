#!/usr/bin/env python3
"""Streaming STT helper for the authenticated companion local-voice RPC.

The companion starts one helper per dictation session. PCM16 mono 16 kHz audio
arrives from the authenticated client device as bounded base64 chunks; the
helper returns provisional transcripts with the same native Cactus streaming
ABI used by the desktop local-voice lab, then an authoritative batch result on
stop. It never records a microphone, writes files, opens a socket or reads
caller-selected paths. Preview failures never break final transcription.
"""
import array
import base64
import json
import subprocess
import sys
from pathlib import Path

FRAME = 32000  # one second of mono s16 at 16 kHz
MAX_BYTES = 60 * FRAME
PREVIEW_CONTEXT = 4


def emit(obj):
    print(json.dumps(obj, ensure_ascii=False), flush=True)


def join_text(*parts):
    return " ".join(part.strip() for part in parts if part and part.strip())


class Preview:
    def __init__(self, root, language):
        sys.path.insert(0, str(root / "lab"))
        from stt_capture import PreviewEngine

        self.engine = PreviewEngine(root, language)
        self.frame_count = 0
        self.committed = ""
        self.pending = ""
        self.offset = 0

    def process(self, pcm):
        result = self.engine.process(pcm)
        self.frame_count += 1
        self.committed = join_text(self.committed, result.get("text"))
        self.pending = result.get("pending", "")
        if self.frame_count == PREVIEW_CONTEXT:
            tail = self.engine.finish_segment()
            self.committed = join_text(self.committed, tail.get("text"))
            self.pending = ""
            self.frame_count = 0
        return join_text(self.committed, self.pending)


def batch(root, language, pcm):
    lab = root / ".work/audit/lab-stt"
    model = root / ".work/audit/whistle.cact"
    if lab.is_file():
        completed = subprocess.run(
            [str(lab), str(model), language],
            input=pcm,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=180,
        )
        if completed.returncode:
            raise RuntimeError("batch_failed")
        result = json.loads(completed.stdout.decode("utf-8"))
        if result.get("event") == "error":
            raise RuntimeError("batch_failed")
        return str(result.get("text", ""))
    try:
        sys.path.insert(0, str(root / "lab"))
        from stt_capture import PreviewEngine

        engine = PreviewEngine(root, language)
        if not hasattr(engine, "batch"):
            raise RuntimeError("batch_unavailable")
        result = engine.batch(pcm)
        return str(result.get("text", ""))
    except Exception:
        raise RuntimeError("batch_failed")


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    if len(sys.argv) != 3:
        emit({"id": 0, "event": "error", "code": "inference_failed"})
        return 1
    root = Path(sys.argv[1])
    language = sys.argv[2]
    buffer = bytearray()
    preview = None
    preview_failed = False
    last_text = ""
    last_id = 0
    for raw in sys.stdin:
        last_id = 0
        try:
            request = json.loads(raw)
            if not isinstance(request, dict):
                raise ValueError("request")
            last_id = int(request.get("id", 0))
            command = request.get("cmd")
            if command == "chunk":
                data = base64.b64decode(request.get("pcm", ""), validate=True)
                if not isinstance(data, (bytes, bytearray)) or not data or len(data) % 2:
                    raise ValueError("pcm")
                if len(buffer) + len(data) > MAX_BYTES:
                    emit({"id": last_id, "event": "error", "code": "too_large"})
                    continue
                buffer.extend(data)
                if preview_failed:
                    emit({"id": last_id, "event": "partial", "text": last_text, "unavailable": True})
                    continue
                try:
                    if preview is None:
                        preview = Preview(root, language)
                    while len(buffer) - preview.offset >= FRAME:
                        frame = bytes(buffer[preview.offset:preview.offset + FRAME])
                        preview.offset += FRAME
                        if preview.frame_count == 0 and not any(frame):
                            continue
                        last_text = preview.process(frame)
                    emit({"id": last_id, "event": "partial", "text": last_text, "unavailable": False})
                except Exception:
                    preview_failed = True
                    emit({"id": last_id, "event": "partial", "text": last_text, "unavailable": True})
            elif command == "stop":
                pcm = bytes(buffer[: len(buffer) // 2 * 2])
                if len(pcm) < 3200:
                    emit({"id": last_id, "event": "result", "text": ""})
                    return 0
                samples = array.array("h")
                samples.frombytes(pcm)
                peak = max(map(abs, samples), default=0)
                text = "" if peak == 0 else batch(root, language, pcm)
                emit({"id": last_id, "event": "result", "text": text})
                return 0
            elif command == "cancel":
                return 0
            else:
                raise ValueError("command")
        except Exception:
            emit({"id": last_id, "event": "error", "code": "inference_failed"})
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:
        emit({"id": 0, "event": "error", "code": "inference_failed"})
        sys.exit(1)

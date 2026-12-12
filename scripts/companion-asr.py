"""Local, offline CPU transcription for one short, bridge-owned WAV file."""
import json
import sys

from faster_whisper import WhisperModel


def main(wav, directory, output):
    engine = WhisperModel(directory, local_files_only=True, device="cpu",
                          compute_type="int8", cpu_threads=4)
    segments, _ = engine.transcribe(wav, beam_size=3, vad_filter=True)
    rows = []
    for item in segments:
        if item.text.strip():
            rows.append({"from": item.start, "to": item.end, "text": item.text.strip()[:240]})
        if len(rows) >= 61:
            break
    with open(output, "x", encoding="utf-8") as handle:
        json.dump({"segments": rows}, handle, ensure_ascii=False)


if __name__ == "__main__":
    main(*sys.argv[1:])

import base64, json, sys, time, urllib.request, re, io, os
import array
P = "Transcribe the following speech segment in Gujarati into Gujarati text.\n\nFollow these specific instructions for formatting the answer:\n* Only output the transcription, with no newlines.\n* When transcribing numbers, write the digits, i.e. write 1.7 and not one point seven, and write 3 instead of three."
def collapse(t):
    # a phrase of 1-6 words repeated 3+ times in a row → once
    for n in range(6, 0, -1):
        t = re.sub(r"((?:\S+\s+){%d})(?:\1){2,}" % n, r"\1", t + " ").strip()
    return t
def dur(f):
    b = open(f, 'rb').read(); i = b.find(b'data'); n = int.from_bytes(b[i+4:i+8], 'little')
    rate = int.from_bytes(b[24:28], 'little'); bits = int.from_bytes(b[34:36], 'little'); ch = int.from_bytes(b[22:24], 'little')
    return n / (rate * bits // 8 * ch)
items = json.load(open(sys.argv[1])); out = {}; t0 = time.time(); au = 0
for it in items:
    f = it['wav']; d = dur(f); au += d
    b = base64.b64encode(open(f, "rb").read()).decode()
    body = {"messages": [{"role": "user", "content": [{"type": "input_audio", "input_audio": {"data": b, "format": "wav"}}, {"type": "text", "text": P}]}],
            "temperature": 0, "max_tokens": int(10 * d + 24), "repeat_penalty": 1.1, "repeat_last_n": 64}
    r = json.load(urllib.request.urlopen(urllib.request.Request(os.environ.get("LLAMA", "http://127.0.0.1:8095") + "/v1/chat/completions", json.dumps(body).encode(), {"content-type": "application/json"})))
    out[it['id']] = collapse(r["choices"][0]["message"]["content"].strip())
sec = time.time() - t0
json.dump({'engine': sys.argv[4] if len(sys.argv) > 4 else 'gemma_q4gpu_gu', 'set': sys.argv[2], 'sec': round(sec, 1), 'audio_sec': round(au, 1), 'out': out}, open(sys.argv[3], 'w'), ensure_ascii=False)
print(sys.argv[2], round(sec, 1), 's for', round(au), 's audio')

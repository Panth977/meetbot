"""python bench/run.py ENGINE SET  → out/ENGINE__SET.json  {sec, audio_sec, out: {id: text}}"""
import sys, json, time, os
import soundfile as sf
sys.path.insert(0, os.path.dirname(__file__)); import engines as E
eng, setname = sys.argv[1], sys.argv[2]
items = json.load(open(f'set/{setname}.json'))
def ic_fix(x):
    # VAD-free fix: ≤10 s pieces, RNNT first, CTC when RNNT returns nothing
    out = []
    for i in range(0, len(x), 10 * 16000):
        p = x[i:i + 10 * 16000]
        if len(p) < 4000: continue
        t = E.ic(p, chunk=10) or E.ic(p, mode='ctc', chunk=10)
        if t: out.append(t)
    return ' '.join(out)
def prod(x):  # what the devbox does today: whisper-small LID → en whisper-small, else IC rnnt 30 s
    lang, prob, _ = E.lid(x, 'small')
    if lang == 'en' and prob >= 0.5: return E.whisper(x, 'small', 'en')[0]
    return E.ic(x)
FUSE = ("Transcribe the following speech segment. The speaker talks Gujarati and often uses English words and phrases.\n"
        "A Gujarati speech recognizer produced this draft (it is usually right about Gujarati words but often drops or garbles English words, and it may be empty): \"{d}\"\n"
        "Listen to the audio and output the corrected transcription in Gujarati script, keeping words the speaker said in English as English words written in Gujarati script. "
        "Do not add anything that was not said. Only output the transcription, with no newlines.")
def fuse(x, size):
    d = E.ic(x[:30 * 16000]) or E.ic(x[:30 * 16000], mode='ctc')
    return E.gemma(x[:30 * 16000], size, prompt=FUSE.format(d=d))
ENG = {
    'prod': prod,
    'ic_rnnt': lambda x: E.ic(x),
    'ic_ctc': lambda x: E.ic(x, mode='ctc'),
    'ic_fix': ic_fix,
    'turbo_gu': lambda x: E.whisper(x, E.TURBO, 'gu')[0],
    'turbo_en': lambda x: E.whisper(x, E.TURBO, 'en')[0],
    'turbo_auto': lambda x: E.whisper(x, E.TURBO, None)[0],
    'gemma_e2b_gu': lambda x: E.gemma(x[:30 * 16000], 'E2B', 'Gujarati'),
    'gemma_e2b_en': lambda x: E.gemma(x[:30 * 16000], 'E2B', 'English'),
    'gemma_e4b_gu': lambda x: E.gemma(x[:30 * 16000], 'E4B', 'Gujarati'),
    'fuse_e2b': lambda x: fuse(x, 'E2B'),
    'fuse_e4b': lambda x: fuse(x, 'E4B'),
    'gemma_e4b_en': lambda x: E.gemma(x[:30 * 16000], 'E4B', 'English'),
}
f = ENG[eng]
x0, _ = sf.read(items[0]['wav'], dtype='float32'); f(x0)  # warm-up / load
out, t, au = {}, time.time(), 0
for it in items:
    x, sr = sf.read(it['wav'], dtype='float32')
    if x.ndim > 1: x = x.mean(1)
    au += len(x) / sr
    try: out[it['id']] = f(x)
    except Exception as e: out[it['id']] = ''; print('ERR', it['id'], e, file=sys.stderr)
sec = time.time() - t
os.makedirs('out', exist_ok=True)
json.dump({'engine': eng, 'set': setname, 'sec': round(sec, 1), 'audio_sec': round(au, 1), 'out': out}, open(f'out/{eng}__{setname}.json', 'w'), ensure_ascii=False)
print(eng, setname, f'{sec:.0f}s for {au:.0f}s audio (RTF {sec/au:.3f})')

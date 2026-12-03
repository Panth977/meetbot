import json, sys, os, soundfile as sf
sys.path.insert(0, 'bench'); from score import skel, norm
import jiwer
def load(e, s): return json.load(open(f'out/{e}__{s}.json'))['out']
for s in ['v1h54', 'fleurs_gu', 'real']:
    S = {x['id']: x for x in json.load(open(f'set/{s}.json'))}
    ic = load('ic_rnnt', s); icf = load('ic_fix', s); g = load(os.environ.get('G','gemma_e2b_gu'), s)
    dur = {k: sf.info(S[k]['wav']).duration for k in S}
    for d in [0, 2, 3, 4, 5, 6]:
        h = {k: (icf[k] if len(icf[k].replace(' ', '')) >= d * dur[k] and icf[k] else g[k]) for k in S}
        used = sum(1 for k in S if h[k] is g[k] and g[k] != icf[k])
        if s == 'v1h54':
            sc = round(jiwer.cer([skel(S[k]['ref_roman']) or ' ' for k in S], [skel(h[k]) or ' ' for k in S]) * 100, 1)
        elif s == 'fleurs_gu':
            sc = round(jiwer.wer([norm(S[k]['ref']) for k in S], [norm(h[k]) or ' ' for k in S]) * 100, 1)
        else: sc = '-'
        print(s, f'density>={d} chars/s', 'score', sc, 'gemma used', used, '/', len(S))

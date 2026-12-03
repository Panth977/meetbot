"""Score out/*.json → results table (markdown) + results.json"""
import json, glob, re, os, sys
import jiwer
from indic_transliteration import sanscript
from indic_transliteration.sanscript import transliterate
PUNCT = re.compile(r"[।॥.,!?;:\"'()\[\]{}\-–—“”‘’]")
norm = lambda t: re.sub(r"\s+", " ", PUNCT.sub(" ", t or "")).strip()
def roman(t):
    t = norm(t)
    t = re.sub(r"[઀-૿]+", lambda m: transliterate(m.group(0), sanscript.GUJARATI, sanscript.ITRANS), t)
    return t.lower()
def skel(t):
    t = roman(t)
    for a, b in [('chh', 'c'), ('ch', 'c'), ('ph', 'f'), ('bh', 'b'), ('kh', 'k'), ('gh', 'g'), ('jh', 'j'), ('z', 'j'), ('th', 't'), ('dh', 'd'), ('sh', 's'), ('w', 'v'), ('q', 'k'), ('x', 'ks'), ('~n', 'n'), ('.n', 'n'), ('.m', 'm')]:
        t = t.replace(a, b)
    t = re.sub(r"[aeiouAEIOU^~.]", "", t)
    t = re.sub(r"[^a-z0-9 ]", "", t)
    return re.sub(r"\s+", " ", t).strip()
def cer(ref, hyp):
    if not ref: return None
    return jiwer.cer(ref, hyp or ' ')
sets = {s: {x['id']: x for x in json.load(open(f'set/{s}.json'))} for s in ['fleurs_gu', 'fleurs_en', 'v1h54', 'real']}
res = {}
for f in sorted(glob.glob('out/*.json')):
    d = json.load(open(f)); e, s = d['engine'], d['set']; S = sets[s]; o = d['out']
    r = {'rtf': round(d['sec'] / max(d['audio_sec'], 1), 3), 'empty': round(sum(1 for k in S if not (o.get(k) or '').strip()) / len(S) * 100, 1)}
    if s in ('fleurs_gu',):
        refs = [norm(S[k]['ref']) for k in S]; hyps = [norm(o.get(k, '')) or ' ' for k in S]
        r['wer'] = round(jiwer.wer(refs, hyps) * 100, 1); r['cer'] = round(jiwer.cer(refs, hyps) * 100, 1)
    if s == 'fleurs_en':
        refs = [norm(S[k]['ref']).lower() for k in S]; hyps = [norm(o.get(k, '')).lower() or ' ' for k in S]
        r['wer'] = round(jiwer.wer(refs, hyps) * 100, 1)
    if s == 'v1h54':
        for grp in ('ic_empty', 'ic_ok'):
            ks = [k for k in S if S[k]['group'] == grp]
            refs = [skel(S[k]['ref_roman']) or ' ' for k in ks]; hyps = [skel(o.get(k, '')) or ' ' for k in ks]
            r[f'skel_cer_{grp}'] = round(jiwer.cer(refs, hyps) * 100, 1)
            r[f'empty_{grp}'] = round(sum(1 for k in ks if not (o.get(k) or '').strip()) / len(ks) * 100, 1)
        refs = [skel(S[k]['ref_roman']) or ' ' for k in S]; hyps = [skel(o.get(k, '')) or ' ' for k in S]
        r['skel_cer'] = round(jiwer.cer(refs, hyps) * 100, 1)
    res.setdefault(e, {})[s] = r
json.dump(res, open('results.json', 'w'), indent=1)
cols = [('fleurs_gu', 'wer'), ('fleurs_gu', 'cer'), ('fleurs_gu', 'rtf'), ('fleurs_en', 'wer'), ('v1h54', 'skel_cer'), ('v1h54', 'skel_cer_ic_empty'), ('v1h54', 'empty'), ('v1h54', 'rtf'), ('real', 'empty')]
print('| engine | ' + ' | '.join(f'{a}.{b}' for a, b in cols) + ' |')
for e, r in sorted(res.items()):
    print(f'| {e} | ' + ' | '.join(str(r.get(a, {}).get(b, '')) for a, b in cols) + ' |')

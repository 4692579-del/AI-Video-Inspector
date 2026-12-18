"""Offline preflight and capped, single-model PE-RM baseline. No production writes."""
import argparse
import hashlib
import json
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'backend'))
import providers
import spatial
from costs import breakdown
from spatial_guard import audit, CONDITIONS
from spatial_rules import LABELS, OTHER

CASES = json.loads(Path(__file__).with_name('spatial_baseline_cases.json').read_text(encoding='utf8'))
VIEWPOINT = json.loads(Path(__file__).with_name('spatial_baseline_viewpoint.json').read_text(encoding='utf8'))
OUT = ROOT / 'docs' / 'reports'
SOL = 'gpt-6.2-sol'


def require(ok, msg):
    if not ok:
        raise RuntimeError(msg)


def request(c, cfg, key):
    videos = []
    n = 0
    for side in 'AB':
        cards = []
        for line in c[side.lower()]:
            n += 1
            cards.append(dict(id=f'c{n}', videoId=side, description=line, timeRange='', frames=[]))
        videos.append(dict(id=side, source=side, role='generated', checked=True, cards=cards,
                           up=dict(source=side, videoId=side, original=c['up'])))
    m = cfg['models'][key]
    return dict(question='synthetic', requestId=uuid4().hex, authorized=True, videos=videos,
                ruleVersion=spatial.snapshot()[0]['version'],
                policy=dict(model=key, thinking=m['thinkingLevel'], timeout=cfg['timeout'],
                            endpoint=m['url'], maxRetries=0))


def fixture(c, req):
    """A legal mock answer used only to exercise production validation offline."""
    rows, basis = [], []
    for v, expected in zip(req['videos'], c['accept']):
        items = []
        for j, options in enumerate(expected):
            code = options.split('|')[0]
            idx = c['ids'][j] if 'ids' in c else v['cards'][j]['id']
            card = next(x for x in v['cards'] if x['id']==idx.split('.')[0])
            obs = card['description']
            if '.' in idx:
                obs = obs.split('；')[j]
            if code in LABELS:
                basis.append(idx)
            items.append(dict(id=idx, observation=obs, description=obs, analysis='离线条件',
                              contrast=None, ruleId=code,
                              refs=['ROOT' if code=='DUP' else code], confirm=None,
                              duplicateOf=c.get('dup') if code=='DUP' else None,
                              upQuote=None, upEffect=None, severity='局部' if code in LABELS else None,
                              impact='离线影响' if code in LABELS else None))
        rows.append(dict(id=v['id'], items=items))
    m = c['margin'][0]
    return dict(videos=rows,comparison=dict(gsb=c['gsb'][0],margin=m,scoreRef=f'M{m}',
                                            basis=basis,mainRelation=dict(A='未说明',B='未说明'),
                                            extent=dict(A='未说明',B='未说明'),reason='离线对照',dispute=None))


def summarize(raw):
    # Only bounded IDs, enum values and numbers leave memory. Never export provider text.
    import re
    def safe_id(x):
        return x if isinstance(x,str) and re.fullmatch(r'c[1-9]\d?(?:\.[1-9]\d?)?',x) else None
    pair = raw.get('comparison') or {}
    rows = raw['videos']
    conditions = {}
    for key, options in CONDITIONS.items():
        side_values = pair.get(key)
        if isinstance(side_values,dict):
            conditions[key] = {s:side_values[s] for s in 'AB' if side_values.get(s) in options}
    return dict(**conditions, labels=[[i['ruleId'] if i['ruleId'] in (*LABELS,*OTHER) else '?' for i in v['items']]
                        for v in rows],
                ids=[safe_id(i['id']) for v in rows for i in v['items']],
                dup=[safe_id(i.get('duplicateOf')) for v in rows for i in v['items'] if i['ruleId']=='DUP'],
                gsb=pair.get('gsb') if pair.get('gsb') in ('A好','B好','相当') else None,
                margin=pair.get('margin') if type(pair.get('margin')) is int else None)


def grade(c, row):
    labels = row.get('labels', [])
    classes = len(labels)==2 and all(len(a)==len(b) and all(x in y.split('|') for x,y in zip(a,b))
                                    for a,b in zip(labels,c['accept']))
    root = 'ids' not in c or (row.get('ids')==c['ids'] and row.get('dup')==[c['dup']])
    score = row.get('gsb') in c['gsb'] and row.get('margin') in c['margin']
    return dict(classOK=classes, rootOK=root, scoreOK=score,
                passed=bool(row.get('valid') and classes and root and score))


def once(c, cfg, key, rep, expected=None):
    live = expected is not None
    req = request(c,cfg,key)
    row = dict(id=c['id'], repeat=rep, valid=False, sent=False, warnings=[])
    m = cfg['models'][key]
    def transport(model, body, timeout, ctrl, meta):
        require('trace' not in row and meta['attempt']==1, 'duplicate attempt')
        trace = meta['fingerprints']
        require(trace['body']==hashlib.sha256(body).hexdigest() and
                all(len(trace[k])==64 for k in ('facts','protocol','body')), 'missing fingerprint')
        row['trace'] = trace
        if not live:
            return 200, json.dumps(dict(output_text=json.dumps(fixture(c,req)))).encode()
        payload = json.loads(body)
        require(trace==expected and model['id']==key==SOL and payload.get('model')==key and
                model['url']=='https://apinebula.cc/v1/responses' and len(body)<60000 and
                0<payload['max_output_tokens']<=10000 and model['yuanPerMillion']==[0.78,3.9],
                'model, cost or fingerprint drift')
        row['sent']=True
        start=time.monotonic()
        try:
            status, buf=providers.send_https(model,body,timeout,ctrl,meta)
        finally:
            row['seconds']=round(time.monotonic()-start,3)
        row['http']=status
        if status==200:
            obj=json.loads(buf)
            price=breakdown(obj.get('usage',{}),m)
            if price:
                row.update({k:price[k] for k in ('totalTokens','promptTokens','completionTokens','cachedTokens','yuan')})
            if obj.get('id'):
                row['responseHash']=hashlib.sha256(str(obj['id']).encode()).hexdigest()
            try:
                row.update(summarize(providers.extract_json_object(obj,strict=True)))
            except (ValueError,KeyError,TypeError,AttributeError):
                row['error']='parse'
        return status,buf

    with tempfile.TemporaryDirectory() as tmp:
        cache=Path(tmp)
        try:
            result=spatial.generate(cache,req,providers.Control(),transport)
            require(result['fingerprints']==row['trace'] and result['attempts']==1,'trace mismatch')
            spatial.verify(cache,dict(req,report=result))
            row.update(summarize(result['decisions']),warnings=result['warnings'],valid=True)
            if not live:
                invalid=fixture(c,req)
                invalid['comparison']['margin']=6
                try:
                    audit(req['videos'],invalid,True,spatial.snapshot()[0]['refs'])
                except ValueError:
                    pass
                else:
                    raise RuntimeError('invalid margin accepted')
        except ValueError as exc:
            if not live or not row['sent']:
                raise
            row.setdefault('error','guard' if row.get('http')==200 else 'transport')
            if str(exc).startswith('已拦截'):
                row['error']=next((k for k in ('D2','D3','ROOT','SCOPE','E04','DISPUTE')
                                   if k+' ' in str(exc)), 'guard')
    row.update(grade(c,row))
    return row


def preflight(cases,cfg,key,repeats):
    require([c['id'] for c in CASES]==[g+str(i+1) for g,n in [('A',8),('B',7)] for i in range(n)],
            'case inventory')
    traces={}
    with patch.object(providers,'_project_env',return_value={cfg['models'][key]['key']:'offline'}), \
            patch.object(providers,'send_https',side_effect=AssertionError('offline')):
        for c in cases:
            require(c['forbid'] and c['up'] and (c['a'] or c['b']), 'incomplete case')
            for rep in range(1,repeats+1):
                row=once(c,cfg,key,rep)
                require(row['passed'] and not row['sent'] and
                        traces.setdefault(c['id'],row['trace'])==row['trace'], 'preflight failed '+c['id'])
    print('DRY PASS',len(cases),repeats,key,flush=True)
    return traces


def main():
    parser=argparse.ArgumentParser()
    mode=parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--dry-run',action='store_true')
    mode.add_argument('--live',action='store_true')
    parser.add_argument('--repeats',type=int,default=3,choices=range(1,4))
    selection=parser.add_mutually_exclusive_group()
    selection.add_argument('--viewpoint',action='store_true',help='run only the standalone A10 regression')
    selection.add_argument('--speed',action='store_true',help='15 original cases plus A10, medium only')
    selection.add_argument('--limit',type=int,default=15,choices=range(1,16))
    parser.add_argument('--model',help='must match the active spatial model')
    args=parser.parse_args()
    cfg=providers.load_raw_config(spatial=True)
    key=args.model or cfg['activeModel']
    require(key==cfg['activeModel']==SOL,'only the current approved spatial model is allowed')
    cases=[VIEWPOINT] if args.viewpoint else CASES[:args.limit]
    if args.speed:
        require(cfg['models'][key]['thinkingLevel']=='medium','medium required')
        cases=[*CASES,VIEWPOINT]
    # No provider ledger serialization, including on errors.
    with patch.object(providers,'dump',return_value=None):
        traces=preflight(cases,cfg,key,args.repeats)
        if args.dry_run:
            return
        book,_,ph=spatial.snapshot()
        OUT.mkdir(parents=True,exist_ok=True)
        tag='A10-' if args.viewpoint else ''
        path=OUT/f'spatial-{ph[:12]}-{tag}{len(cases)}x{args.repeats}.jsonl'
        header=dict(model=key,thinking=cfg['models'][key]['thinkingLevel'],rule=book['version'],
                    promptHash=ph,casesHash=spatial.fingerprint(cases if args.viewpoint or args.speed else CASES),repeats=args.repeats,limit=len(cases))
        if args.viewpoint:
            header['suite']='A10'
        if args.speed:
            header['suite']='speed'
        with path.open('x',encoding='utf8') as f:
            print(json.dumps(header),file=f,flush=True)
            with ThreadPoolExecutor(max_workers=3) as pool:
                for rep in range(1,args.repeats+1):
                    for offset in range(0,len(cases),3):
                        jobs=[pool.submit(once,c,cfg,key,rep,traces[c['id']]) for c in cases[offset:offset+3]]
                        batch=[job.result() for job in jobs]
                        for row in batch:
                            print(json.dumps(row,ensure_ascii=False),file=f,flush=True)
                            print(rep,row['id'],row.get('http'),row.get('labels'),row.get('gsb'),row.get('margin'),row.get('error'),flush=True)
                        require(all(r['sent'] and r.get('http')==200 for r in batch),'transport failed, stopped without retries')


if __name__=='__main__':
    main()

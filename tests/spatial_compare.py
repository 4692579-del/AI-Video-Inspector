"""Recompute the matched v1/v2 comparison locally. No provider calls."""
import json
from pathlib import Path
from statistics import mean
import sys
from spatial_baseline_report import report, CLASS, same, require


def load(path):
    report(path)  # checks completeness, grades and within-run fingerprints
    head,*rows=[json.loads(line) for line in path.read_text(encoding='utf8').splitlines()]
    return head, {(r['id'],r['repeat']):r for r in rows}


def compare(v1,v2):
    h1,a=load(v1)
    h2,b=load(v2)
    require(all(h1[k]==h2[k] for k in ('model','thinking','rule','casesHash','limit','repeats'))
            and a.keys()==b.keys() and h1['promptHash']!=h2['promptHash'], 'not a matched comparison')
    for k,row in a.items():
        old,new=row['trace'],b[k]['trace']
        require(all(old[f]==new[f] for f in ('facts','images','endpoint','apiFormat','thinking'))
                and old['body']!=new['body'] and old['protocol']!=new['protocol'], 'request drift '+str(k))
    ids=sorted({key for key,_ in a})
    def group(d,key):
        return [d[key,n] for n in range(1,h1['repeats']+1)]
    def consistent(d,fields):
        return mean(same(group(d,key),fields) for key in ids)
    def avg(d,k):
        return mean(r[k] for r in d.values())
    lines=['## 同题对照','',
           f"[v1]({v1.name}) 与 [v2]({v2.name}) 的 {len(a)} 对记录逐一核对。模型、思考强度、接口、题集与观察事实相同。协议及请求体摘要均已变化。",'',
           '| 指标 | v1 | v2 | 变化 |','|---|---:|---:|---:|']
    for title,metric in [('符合预期',lambda d: avg(d,'passed')),
                         ('分类及拆合一致',lambda d:consistent(d,CLASS)),
                         ('GSB 一致',lambda d:consistent(d,('gsb',))),
                         ('Margin 一致',lambda d:consistent(d,('margin',)))]:
        x,y=metric(a),metric(b)
        lines.append(f'| {title} | {x:.1%} | {y:.1%} | {(y-x)*100:+.1f} 个百分点 |')
    for title,metric in [('平均输出 Token',lambda d:avg(d,'completionTokens')),
                         ('平均耗时（秒）',lambda d:avg(d,'seconds')),
                         ('总估算费用（元）',lambda d:sum(r['yuan'] for r in d.values())),
                         ('平均输入 Token',lambda d:avg(d,'promptTokens')),
                         ('缓存输入 Token',lambda d:sum(r['cachedTokens'] for r in d.values()))]:
        x,y=metric(a),metric(b)
        delta=f'{y/x-1:+.2%}' if x else '—'
        digits=5 if '费用' in title else 2
        lines.append(f'| {title} | {x:,.{digits}f} | {y:,.{digits}f} | {delta} |')
    if 'B3' in ids:
        lines+=['','### B3 同根归并与独立拆分','',
                '| 轮次 | v1 分差 | v2 分差 | v2 主要关系 A/B | v2 范围 A/B |',
                '|---|---|---|---|---|']
        for x,y in zip(group(a,'B3'),group(b,'B3')):
            def sides(field):
                return '/'.join(y.get(field,{}).get(k,'—') for k in 'AB')
            lines.append(f"| {x['repeat']} | {x.get('margin')} | {y.get('margin')} | {sides('mainRelation')} | {sides('extent')} |")
    lines+=['','### 跨版本输出差异','']
    changes=[]
    for key in ids:
        old,new=group(a,key),group(b,key)
        for title,fields in [('分类',CLASS),('胜方',('gsb',)),('分差',('margin',))]:
            def values(g):
                if fields==CLASS:
                    return ['/'.join('+'.join(side) or '无' for side in r.get('labels',[]))+
                            (' 回指'+','.join(r['dup']) if r.get('dup') else '') for r in g]
                return [str(r.get(fields[0],'—')) for r in g]
            if values(old)!=values(new):
                changes.append(f"- {key} {title}变化，{'、'.join(values(old))} → {'、'.join(values(new))}")
    lines+=changes or ['无分类、胜方或分差变化。']
    return '\n'.join(lines)+'\n'


if __name__=='__main__':
    old,new=map(Path,sys.argv[1:])
    print(compare(old,new))

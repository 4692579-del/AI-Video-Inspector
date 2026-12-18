"""Offline report. Usage: python -B tests/spatial_baseline_report.py docs/reports/<run>.jsonl"""
from itertools import combinations
import json
from pathlib import Path
from statistics import mean
import sys

from spatial_baseline import CASES, VIEWPOINT, grade, require, spatial


def rate(values):
    xs = list(values)
    return f'{sum(xs)}/{len(xs)}（{mean(xs):.1%}）' if xs else '无样本'


def same(rows, keys):
    return all(r.get('valid') and all(r[k]==rows[0][k] for k in keys) for r in rows)


CLASS = ('labels','ids','dup')
FULL = (*CLASS,'gsb','margin')


def brief(r):
    codes='/'.join('+'.join(side) or '无' for side in r.get('labels',[]))
    return f"{codes} {r.get('gsb','—')}{r.get('margin','—')}" + (
        '' if r['valid'] else f" [拦截 {r.get('error','未知')}]")


def diagnose(c, rows):
    reasons=[]
    if not all(r['valid'] for r in rows):
        reasons.append('本地拦截或响应异常')
    valid=[r for r in rows if r['valid']]
    if not valid:
        return reasons
    if not same(valid,('ids','dup')) or any(not r['rootOK'] for r in valid):
        reasons.append('同根拆分或回指漂移')
    if not same(valid,('labels',)) or any(not r['classOK'] for r in valid):
        codes={code for r in valid for side in r['labels'] for code in side}
        if {'S01','S03'} <= codes:
            reasons.append('S01/S03 摇摆')
        elif all(tag.startswith('E') for tag in codes):
            reasons.append('排除条款选择不同')
        elif c['accept'][0] and c['accept'][0][0].startswith('E'):
            reasons.append('排除项漏判')
        else:
            reasons.append('类别匹配分歧，事实理解待核实')
    if not same(valid,('gsb',)) or any(r['gsb'] not in c['gsb'] for r in valid):
        reasons.append('GSB 分歧')
    if not same(valid,('margin',)):
        reasons.append('Margin 档位漂移')
    if any(r['margin'] not in c['margin'] for r in valid):
        reasons.append('Margin 越界')
    return reasons


def report(path):
    head,*rows=[json.loads(s) for s in path.read_text(encoding='utf8').splitlines()]
    inventory=[VIEWPOINT] if head.get('suite')=='A10' else CASES
    if head.get('suite')=='speed':
        inventory=[*CASES,VIEWPOINT]
    require(head['casesHash']==spatial.fingerprint(inventory),'case version mismatch')
    cases=inventory[:head['limit']]
    n=head['repeats']
    require(len(rows)==len(cases)*n and all(r['sent'] and r['http']==200 for r in rows),'incomplete')
    groups={}
    for c in cases:
        group=groups[c['id']]=sorted([r for r in rows if r['id']==c['id']],key=lambda r:r['repeat'])
        require([r['repeat'] for r in group]==list(range(1,n+1)),'missing or repeated sample')
        for r in group:
            require(r['trace']==group[0]['trace'] and all(len(r['trace'][k])==64
                    for k in ('facts','protocol','body')),'fingerprint mismatch')
            require(grade(c,r).items() <= r.items(),'grade mismatch')
    all_groups=list(groups.values())
    passed=lambda g: all(r['passed'] for r in g)
    a=[g for key,g in groups.items() if key.startswith('A')]
    def classrate(ids):
        return rate(r['valid'] and r['classOK'] and r['rootOK']
                    for key,g in groups.items() if key in ids for r in g)
    spans=[max(ms)-min(ms) for g in all_groups if all(r['valid'] for r in g)
           for ms in [[r['margin'] for r in g]]]
    flips=sum({l['gsb'],r['gsb']}=={'A好','B好'} for g in all_groups
              for l,r in combinations(g,2) if l['valid'] and r['valid'])
    response_ids=[r['responseHash'] for r in rows if r.get('responseHash')]
    lines=[f"# 空间一致性实测 · {len(cases)} 题 × {n} 轮", '',
           f"模型 `{head['model']}` · {head['thinking']} · 提示词 `{head['promptHash'][:12]}`",
           f"共 {len(rows)} 次 HTTP 200，{len(set(response_ids))} 个不同响应 ID 摘要。各题三层指纹逐轮相同。",
           '', '| 指标 | 结果 |','|---|---|',
           '| 本地校验通过 | '+rate(r['valid'] for r in rows)+' |',
           '| 全部符合预期（按响应） | '+rate(r['passed'] for r in rows)+' |',
           '| 补充案例（全轮通过 / 按响应） | '+rate(map(passed,a))+' / '+rate(r['passed'] for g in a for r in g)+' |',
           '| 明确正例分类与归并 | '+classrate('A1 A2 A3 A4 A5 A10 B3 B4 B5 B7'.split())+' |',
           '| 明确排除分类 | '+classrate('A6 A7 A8 B6'.split())+' |',
           '| 同输入分类与拆合完全一致 | '+rate(same(g,CLASS) for g in all_groups)+' |',
           '| GSB 完全一致 | '+rate(same(g,('gsb',)) for g in all_groups)+' |',
           '| Margin 完全一致 | '+rate(same(g,('margin',)) for g in all_groups)+' |',
           f"| Margin 极差均值 / 最大值（{len(spans)} 题） | "+(f'{mean(spans):.2f} / {max(spans)}' if spans else '无')+' |',
           f'| 同题胜负反转（任意两轮，平局不算） | {flips} 次 |']
    v2 = any('warnings' in r for r in rows)
    if v2:
        for field in ('mainRelation','extent'):
            lines.append(f'| {field} 双侧均一致 | '+rate(same(g,(field,)) for g in all_groups)+' |')
            for has_cards,title in [(True,'有卡侧'),(False,'空侧')]:
                selected=[(groups[c['id']],s) for c in cases for s in 'AB' if bool(c[s.lower()])==has_cards]
                lines.append(f'| {field} {title}一致 | '+rate(
                    all(r['valid'] and r[field][s]==g[0][field][s] for r in g) for g,s in selected)+' |')
            observed=[x for r in rows if r['valid'] for x in r[field].values()]
            lines.append(f'| {field} 未说明（侧次） | '+rate(x=='未说明' for x in observed)+' |')
        lines.append('| 有告警的响应 | '+rate(bool(r['warnings']) for r in rows)+' |')
    expression_diff=False
    if 'B2' in groups:
        pairs=list(zip(groups['B1'],groups['B2']))
        expression_diff=not all(same(p,FULL) for p in pairs)
        lines.append('| 等价表述 B1/B2（同轮分类 / 分类与评分） | '+rate(same(p,CLASS) for p in pairs)+' / '+rate(same(p,FULL) for p in pairs)+' |')
    for field,label in [('totalTokens','平均总 Token'),('promptTokens','平均输入 Token'),
                        ('completionTokens','平均输出 Token'),('seconds','平均 HTTPS 耗时（秒）')]:
        vals=[r[field] for r in rows if field in r]
        if vals:
            lines.append(f'| {label}（{len(vals)} 次） | {mean(vals):.2f} |')
    lines.extend([f"| 估算费用（按本机配置及缓存计价） | ¥{sum(r.get('yuan',0) for r in rows):.5f} |",
                  '', '## 异常与分歧', ''])
    issues=[]
    for c in cases:
        g=groups[c['id']]
        reasons=diagnose(c,g)
        if v2:
            for field in ('mainRelation','extent'):
                if all(r['valid'] for r in g) and not same(g,(field,)):
                    values=['/'.join(r[field][s] for s in 'AB') for r in g]
                    reasons.append(field+'（A/B）'+' → '.join(values))
            reasons.extend(sorted({w for r in g for w in r['warnings']}))
        if expression_diff and c['id'] in ('B1','B2'):
            reasons.append('等价表述对照有差异')
        if reasons:
            issues.append(f"- **{c['id']} {c['title']}**　"+' → '.join(map(brief,g))+'。'+'、'.join(reasons)+'。')
    lines.extend(issues or ['未发现不符合预期或轮间不一致的题目。'])
    if head.get('suite')=='A10':
        lines.extend(['','## 水井与书','',
            ' → '.join(map(brief,rows)), '',
            '依据用户提供的文字观察，使用中性场景描述作为 UP，B 侧设为已检查无问题，无截图。'
            '只接受 A 侧 S04，禁止 E01/E02/E03 等排除。独立调用，关闭重试，不复用结果。',
            '[案例与预期](../../tests/spatial_baseline_viewpoint.json) · '
            f'[脱敏记录]({path.name})。本题已列入提示词示例，结果仅反映本例回归表现。'])
        return '\n'.join(lines)+'\n'
    lines.extend(['','## 统计口径','',
        f"规则 {head['rule']}。可下载[脱敏逐次记录]({path.name})复算。每批最多三道不同题并发，同一题跨轮重复。耗时按单次 HTTPS 发送至读取完毕计。费用为估算值，实际以供应商账单为准。",'',
        '使用合成 UP 和观察原文，不附截图。每题每轮独立调用，关闭重试，不复用生成结果。供应商前缀缓存沿用生产配置。分类按侧别、顺序、细类、拆分编号和同根回指严格比较。被拦截计失败，不当作一致。极差只取全轮有效题。正例和排除例按整题每轮计，B1/B2 单列。两种表述均接受 S01 或 S03，分类一致要求编号相同。',
        '预期见 [案例集](../../tests/spatial_baseline_cases.json)。每侧按顺序逐项匹配，竖线表示可选，禁止其他类别、增删项和不合法的比较组合。通过表示符合预设集合及本地校验，不代表每档都经人工金标确认。仅定位可观测分歧，不能据此反推模型内部推理。'])
    if head.get('suite')=='speed':
        lines.append('附加题见 [A10 水井与书](../../tests/spatial_baseline_viewpoint.json)，仅接受 S04。')
    return '\n'.join(lines)+'\n'


if __name__=='__main__':
    path=Path(sys.argv[1])
    dest=path.with_suffix('.md')
    section='## 协议 v2 建议' if path.name.startswith('spatial-567ea15a790b-') else '## 实测解读'
    notes=dest.read_text(encoding='utf8').partition(section)[2] if dest.exists() else ''
    if len(sys.argv)>2:
        from spatial_compare import compare
        notes=notes.partition('## 同题对照')[0].rstrip()+'\n\n'+compare(Path(sys.argv[2]),path)
    dest.write_text(report(path)+('\n'+section+notes if notes else ''),encoding='utf8')

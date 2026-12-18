"""Independent contract and final score checks. Reject contradictions. Never compute or overwrite a model score."""
import re
from spatial_policy import allowed_scores
from spatial_rules import LABELS, OTHER

ITEM = 'id observation description ruleId analysis contrast refs upQuote upEffect confirm duplicateOf severity impact'


def require(ok, detail):
    if not ok:
        raise ValueError(detail)


def exact(obj, fields):
    expected = set(fields.split())
    require(isinstance(obj, dict), '缺少结构化对象')
    missing, extra = expected - obj.keys(), obj.keys() - expected
    if extra & {'score', 'scoreA', 'scoreB', 'videoScore', 'mos', 'absoluteScore'}:
        raise ValueError(f'PAIR 禁止独立评分字段 {sorted(extra)}')
    if extra & {'reference', 'referenceScore', 'referenceConsistency', 'ipScore'}:
        raise ValueError(f'SCOPE 禁止代判参考一致性 {sorted(extra)}')
    require(not missing and not extra, f'字段异常，缺少 {sorted(missing)}，多出 {sorted(extra)}')


def nonempty(value):
    return isinstance(value, str) and bool(value.strip())


def text(value):
    return nonempty(value) and value.strip() not in ('不适用', '无', 'null', 'N/A', '-', '略')


def check_item(i, up, prior, refs, *, old_items):
    code = i['ruleId']
    require(nonempty(code) and (code in LABELS or code in OTHER), f'D3 第三节未定义此分类或处理代码 {code!r}')
    require(text(i['analysis']) and text(i['description']), '缺少专业表述或条件分析')
    if old_items:
        require(text(i['reason']) and nonempty(i['contrast']), '旧报告缺少理由或辨析')
        check_prose(i['reason'])
    else:
        require(i['contrast'] is None or nonempty(i['contrast']), '类别辨析必须为非空文本或 null')
    citations = i['refs']
    require(isinstance(citations, list) and citations and all(nonempty(x) and x in refs for x in citations)
            and len(set(citations)) == len(citations), '索引不存在、为空或重复')
    required = {'OUT': {'SCOPE', *LABELS}, 'DUP': {'ROOT'}, 'Q02': {'FAIL'},
                'Q01': {'TASK', 'SCOPE', 'ROOT', *LABELS, 'E01','E02','E03','E04','E05','P4','W2'}}
    require(required.get(code, {code}).intersection(citations),
            f'{code} 判定与条款不对应，实际引用 {citations}')
    q, why = i['upQuote'], i['upEffect']
    if up is None:
        require(code != 'E04' and q is None and (why is None or text(why)), 'E04 UP 缺失不能引用或确认有意设定')
    elif q is not None or why is not None or code == 'E04':
        require(nonempty(q) and q in up and text(why), 'UP 片段不在本视频原文内或缺少影响说明')
    if code.startswith('Q'):
        require(text(i['confirm']), '待确认项缺少具体条件')
    else:
        require(i['confirm'] is None, '确认事项与归属矛盾')
    if code == 'DUP':
        require(nonempty(i['duplicateOf']) and i['duplicateOf'] in prior
                and i['duplicateOf'].partition('.')[0] != i['id'].partition('.')[0], 'ROOT 同根引用必须指向本视频更早的其他卡片中的独立空间问题')
    else:
        require(i['duplicateOf'] is None, '非重复项不能指向其他问题')
    if code in LABELS:
        require(text(i['severity']) and text(i['impact']), 'WEIGH 缺少严重程度或影响依据')
    else:
        require(i['severity'] is None and i['impact'] is None, '非独立空间项不能提供评分条件')
    for k in ('description','analysis','contrast','impact','severity','confirm','upEffect'):
        check_prose(i[k])


def check_prose(prose, pair=None):
    # Only explicit declarations. Mentions, quoted observations and negations are not verdicts.
    if not prose:
        return
    for line in re.split(r'[。；\n]', prose):
        line = line.strip()
        require(not re.match(r'(?:参考(?:图|视频|素材|IP)?一致性|IP一致性)\s*(?:判断为|评分|得分|为)?\s*[:：=]?\s*(?:\d|保持一致|不?一致)(?:$|[，, ])', line),
                'SCOPE 禁止模型代判参考一致性')
        require(not re.match(r'(?:视频\s*)?[A-Z]\s*(?:独立评分|绝对分|评分|得分|分数|MOS)\s*[:：=为]?\s*[-+]?\d', line, re.I),
                'PAIR 禁止在理由或卡片中给单条视频打分')
        if pair and re.fullmatch(r'(?:评分依据|选优依据|比较依据)[:：]\s*(?:[AB]\s*)?(?:画质更好|更美观|更清晰|更符合提示词|更像参考图)', line):
            raise ValueError('E05 以排除维度作为比较依据')
        for key, value in re.findall(r'(?:^|[/，,])\s*(GSB|Margin)\s*[:：=]\s*([AB]\s*好|相当|-?\d+)(?=$|[\s/，,])', line, re.I):
            require(pair and ''.join(value.upper().split()) == str(pair[key.lower()]),
                    f'D2 {key}={value} 与相对比较字段不一致或出现在问题卡片中')


def check_sources(cards, items, *, old_items):
    # The suffix identifies an output, never a new input card or a new frame source.
    require(isinstance(items, list), 'D3 缺少问题列表')
    for item in items:
        exact(item, ITEM + ' reason' if old_items else ITEM)
        require(nonempty(item['id']) and nonempty(item['observation']), 'D3 缺少问题编号或原文')
    separators = r'[\s，,。；;、！？!?：:]*'
    pos = 0
    for card in cards:
        key, source = card['id'], card['description']
        start = pos
        while pos < len(items) and items[pos]['id'].partition('.')[0] == key:
            pos += 1
        group = items[start:pos]
        require(group, 'D3 缺少输入卡片的判定或卡片顺序错误')
        if len(group) == 1:
            require(group[0]['id'] == key and group[0]['observation'] == source, '编号、顺序或人工观察原文不符')
            continue
        cursor = 0
        for n, item in enumerate(group, 1):
            require(item['id'] == f'{key}.{n}', 'D3 同卡问题编号必须从 1 连续递增')
            quote = item['observation']
            offset = source.find(quote, cursor)
            require(offset >= 0 and re.fullmatch(separators, source[cursor:offset])
                    and re.search(r'\w', quote), 'D3 拆分原文不符、重复或遗漏')
            cursor = offset + len(quote)
        require(re.fullmatch(separators, source[cursor:]), 'D3 拆分遗漏原文')
    require(pos == len(items), 'D3 存在无来源或跨视频问题')


CONDITIONS = {'mainRelation': ('基本成立', '明显受损', '未说明'),
              'extent': ('局部', '多处', '未说明')}


def comparison_warnings(pair):
    # Called only after the hard contract passes. Unknown evidence is not a contradiction.
    if not pair or pair['margin'] < 4:
        return []
    better = pair['gsb'][0]
    worse = 'B' if better == 'A' else 'A'
    relation = pair['mainRelation']
    issues = []
    if relation[worse] == '基本成立':
        issues.append(f'{worse} 侧主要空间关系基本成立')
    if relation[better] == '明显受损':
        issues.append(f'{better} 侧主要空间关系明显受损')
    if pair['margin'] == 5 and pair['extent'][worse] == '局部':
        issues.append(f'{worse} 侧影响仅为局部')
    return [f"M{pair['margin']} 条件需复核 · {issue}" for issue in issues]


def audit(videos, raw, eligible, refs, *, legacy=False, old_items=False):
    exact(raw, 'videos comparison')
    rows = raw['videos']
    require(isinstance(rows, list) and len(rows) == len(videos), 'D3 视频数不符')
    counted, unresolved = set(), set()
    labels = {}
    for v, row in zip(videos, rows):
        exact(row, 'id items')
        vid = v['id']
        require(v['checked'] is True and row['id'] == vid,
                f'W1 视频 {vid} 未检查或顺序无效')
        check_sources(v['cards'], row['items'], old_items=old_items)
        prior = set()
        for num, item in enumerate(row['items'], 1):
            try:
                check_item(item, v['up']['original'], prior, refs, old_items=old_items)
            except ValueError as exc:
                raise ValueError(f'{vid} 第{num}条 · {exc}') from exc
            if item['ruleId'] in LABELS:
                prior.add(item['id'])
            if item['ruleId'].startswith('Q'):
                unresolved.add(item['ruleId'])
        counted.update(prior)
        labels[vid] = {item['ruleId'] for item in row['items'] if item['ruleId'] in LABELS}
    pair = raw['comparison']
    if not eligible or 'Q02' in unresolved:
        require(pair is None, 'FAIL 播放异常禁止比较' if 'Q02' in unresolved else 'TASK 非正式配对禁止比较')
        return
    if unresolved and pair is None:
        return
    fields = 'gsb margin scoreRef basis reason dispute'
    exact(pair, fields if legacy else fields + ' ' + ' '.join(CONDITIONS))
    if not legacy:
        for name, choices in CONDITIONS.items():
            exact(pair[name], 'A B')
            for side, value in pair[name].items():
                require(value in choices, f'WEIGH {name} 的 {side} 侧选项无效')
    g, m, basis = pair['gsb'], pair['margin'], pair['basis']
    scenario, allowed = allowed_scores(labels['A'], labels['B'])
    require(type(m) is int and isinstance(g, str) and m in allowed.get(g, ()),
            f'D2 {scenario}，仅允许 {allowed}，实际 GSB={g!r}、Margin={m!r}')
    require(pair['scoreRef'] == f'M{m}' and f'M{m}' in refs, f'M{m} 分差引用与实际档位不符')
    require(text(pair['reason']), 'D4 缺少比较依据')
    check_prose(pair['reason'], pair)
    require(isinstance(basis, list) and all(nonempty(x) for x in basis) and len(counted) == len(basis)
            and set(basis) == counted, 'ROOT 比较依据遗漏、重复、错侧或混入非空间项')
    if pair['dispute'] is not None:
        require(m == 0 and text(pair['dispute']), 'DISPUTE 争议平局需填写争议位置并标相当/0')
        check_prose(pair['dispute'], pair)

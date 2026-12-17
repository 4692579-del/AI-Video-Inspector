"""Structured R2V V4 rulebook builder and loader."""
import json
import re
from decode import ROOT, digest, dump

SOURCE = ROOT / 'rules/source/R2V视频标注规则文档_修订版.docx'
LIB = ROOT / 'rules/library'
SEVERITY_ORDER = ('轻微', '中等', '严重')


def _clean_cell_text(text):
    text = re.sub(r'\[case-\d+\.[a-z0-9]+\]', '', text or '')
    text = re.sub(r'示例图：[^\n]+', '', text)
    text = re.sub(r'▶\s*示例视频：[^\n]+', '', text)
    text = re.sub(r'\n{3,}', '\n\n', text)
    return text.strip()


def enrich_categories(categories):
    enriched = []
    for idx, cat in enumerate(categories, start=1):
        rule_id = f'R{idx:02d}'
        standards = cat.get('standards') or {}
        allowed = [sev for sev in SEVERITY_ORDER if str(standards.get(sev, '')).strip()]
        if not allowed:
            raise ValueError(f'规则 {rule_id} 缺少有效严重程度定义')
        enriched.append({
            'id': rule_id,
            'dimension': cat['dimension'].strip(),
            'subtype': cat['subtype'].strip(),
            'allowedSeverities': allowed,
            'standards': {
                k: str(standards.get(k, '')).strip()
                for k in ('无问题', *SEVERITY_ORDER)
            },
        })
    return enriched


def build():
    from docx import Document
    from docx.table import Table
    from docx.oxml.ns import qn

    if not SOURCE.exists():
        raise ValueError('未找到原始规则文档 DOCX')
    doc = Document(SOURCE)
    LIB.mkdir(parents=True, exist_ok=True)
    version = digest(SOURCE)
    cases, lines = [], []

    def paragraph(p, location, caption):
        marks = []
        for node in p._p.xpath('.//a:blip'):
            part = doc.part.related_parts[node.get(qn('r:embed'))]
            name = f'case-{len(cases)+1:02}' + part.partname[part.partname.rfind('.'):]
            path = LIB / name
            path.write_bytes(part.blob)
            cases.append(dict(file=name, location=location, caption=caption, sha256=digest(path)))
            marks.append('[' + name + ']')
        return p.text + ''.join(marks)

    table = pos = 0
    for block in doc.iter_inner_content():
        if isinstance(block, Table):
            for i, row in enumerate(block.rows):
                cells = []
                for j, cell in enumerate(row.cells):
                    loc = f'表{table+1} 行{i+1} 列{j+1}'
                    ps = cell.paragraphs
                    cells.append('\n'.join(
                        paragraph(p, loc, ps[k+1].text if k+1 < len(ps) else cell.text)
                        for k, p in enumerate(ps)
                    ))
                lines.append(json.dumps(cells, ensure_ascii=False))
            table += 1
        else:
            nxt = doc.paragraphs[pos+1].text if pos+1 < len(doc.paragraphs) else ''
            lines.append(paragraph(block, f'段{pos+1}', nxt))
            pos += 1

    mos, labels, _ = doc.tables
    raw_categories = [
        dict(
            dimension=r.cells[0].text,
            subtype=r.cells[1].text,
            standards=dict(zip(['无问题', '轻微', '中等', '严重'], [c.text for c in r.cells[2:]])),
        )
        for r in labels.rows[1:]
    ]
    categories = enrich_categories(raw_categories)
    links = [r.target_ref for r in doc.part.rels.values() if r.is_external]
    if len(cases) != len(doc.inline_shapes) or len(categories) != 17 or len(mos.rows) != 6:
        raise ValueError('规则文档结构变动，请核对版本')
    book = dict(
        title='R2V RFT数据标注规则V4-对外文档',
        version=version,
        cases=cases,
        links=links,
        categories=categories,
        mos=[[c.text for c in r.cells] for r in mos.rows[1:]],
        special=[doc.paragraphs[i].text for i in (19, 20, 31, 32, 37, 38, 39, 50, 51)],
        text='\n'.join(lines + links),
    )
    dump(LIB / 'rules.json', book)
    return book


def load_rulebook():
    rules_path = LIB / 'rules.json'
    if not rules_path.exists():
        return build()
    book = json.loads(rules_path.read_text(encoding='utf8'))
    categories = enrich_categories(book.get('categories') or [])
    book['categories'] = categories
    book.setdefault('title', 'R2V RFT数据标注规则V4-对外文档')
    book['rulesById'] = {c['id']: c for c in categories}
    return book


def build_rule_prompt(book):
    """Build deterministic static rulebook + structured rule catalog for prefix caching."""
    sections = [
        '你是 AI-Video-Inspector 辅助标注助手，严格依据《R2V RFT数据标注规则V4-对外文档》完成人工问题卡片的上报价值判定、分类定级与专业化描述重构。',
        '',
        '【核心定位与职责分工】',
        '- 人工标注员负责事实认定：已观看完整视频、发现实际问题、确定起止范围、用口语描述现象，并按需提供佐证帧。',
        '- 你（AI）负责规则判定与专业表达：准确理解人工描述的事实含义 → 结合佐证帧理解主体与视觉细节 → 依据完整 V4 规则与 UP 判断是否值得上报 → 精准匹配唯一合法分类与严重程度 → 将口语改写为专业、客观、简洁的标注说明。',
        '- 铁律：你不负责重新审核人工描述的问题是否真实发生；只处理用户明确提交的 cardId，绝对禁止新增、拆分或主动上报用户未提及的其他问题。',
        '',
        '【输入材料用途与优先级】',
        '1. 人工问题描述（事实前提）：作为规则分析的既定事实来源；即使表达口语化、用词不精确，也应主动理解其真实含义，不拘泥字面。',
        '2. 完整 V4 标注规则（判定唯一标准）：严格遵循分类定义、上报门槛、严重程度标准、特殊情况及豁免条件；严禁自造分类、扩大适用范围或用通用主观标准替代公司规则。',
        '3. UP 提示词：用于理解生成要求、创作意图、参考素材约束，以及判断现象是否属于合理生成内容或规则允许的豁免情况。',
        '4. 起止帧与问题范围：用于确定问题发生的时间范围与持续情况，辅助严重程度判定。',
        '5. 佐证帧图片（视觉语义理解与表达优化工具）：用于识别涉及的人物/物体/场景、动作姿态/位置与空间关系、具体视觉表现，纠正人工不准确的物体名称或用词，补充图片中可明确识别的细节，并辅助评估视觉影响范围。佐证帧不是要求你独立证明问题存在或审核人工描述真实性的证据。',
        '',
        '【六步标准判定逻辑与禁止事项】',
        '1. 理解人工描述的核心事实；2. 结合佐证帧（如有）识别主体与视觉细节；3. 对照 V4 规则、UP 与时间范围判断上报价值；4. 值得上报则匹配唯一合法 ruleId 与 severity；5. 结合描述与图片重构专业标注说明；6. 按 JSON 格式输出。',
        '- 禁止错误的事实审核：人物突然消失、物体凭空出现、动作不连续、空间关系跳变、主体状态突变等时序问题，静态截图天然无法完整还原连续视频。绝对禁止仅因“截图中未看到明显异常 / 静态截图无法证明 / 需要观看连续视频确认 / 佐证帧数量不足 / 无法独立验证真实性 / 未上传佐证帧”而拒绝分类、拒绝定级、判定 ignore 或退回 confirm。只要人工描述提供了足够的规则判定信息，即使无图也应正常完成标注。',
        '- 区分“无法验证真实性”与“缺少规则判定必要条件”：前者绝不能拒绝标注；仅当人工描述确实缺少规则所要求的关键判定条件（例如完全未说明影响范围、持续程度或受损内容，导致无法在规则间确定分类或严重程度）时，才设为 "confirm"，并在 note 中明确指出缺少哪项规则判定条件。',
        '- 图片与描述存在明确、直接、可确定的事实时序外矛盾时：不得直接否定人工观察，仍应基于人工描述完成条件性 "report" 规则判定，并在 note 中单独用一句话提醒人工核对矛盾点（严禁写入 normalizedDescription）。',
        '- 严格控制过度标注：信任人工事实不等于无条件上报。若人工描述的现象虽真实存在，但属于规则「无问题/无需上报」范畴、未达上报门槛、符合特殊豁免条件或属于 UP 合理要求，必须设为 "ignore"，并在 note 中写明具体规则依据（严禁以无法验证真实性作为 ignore 理由）。',
        '',
        '【专业化标注说明（normalizedDescription）要求】',
        '- 必须将口语化大白话重构为专业、准确、客观、简洁的标注短语（通常 10～40 字），而非简单照抄原文；',
        '- 保留核心事实，准确写出主体、行为、位置及异常表现，合理吸收图片中可明确识别的准确名称与细节；',
        '- 不凭空添加人工未描述且图片无法确认的事实，不夸大问题影响；',
        '- 不包含一级/二级分类名、严重程度、时间范围、帧号、Markdown 符号、序号、换行或末尾标点；',
        '- 严禁在 normalizedDescription 中加入“证据不足 / 仅凭截图无法确认 / 需观看连续画面 / 建议人工复核”等无关免责声明。',
        '',
        '【V4 关键标签边界与特殊规则】',
        '- 视觉质量问题侧重美学，仅限：R09 构图不佳、R10 色彩 / 光影不佳、R11 画面质感不佳（结合 UP 要求和画面风格判断，不以个人偏好误标）。',
        '- 模糊、马赛克、黑屏、花屏、异常黑边、闪烁/重影、文字崩坏、人物ID重复等技术瑕疵归入 R15（其他问题-视觉瑕疵）。',
        '- 人体或物体五官扭曲畸变、现实场景多指/多肢/缺肢、明显穿模归入 R08（主体结构问题-主体结构崩坏，仅严重等级）。',
        '- 音频质量问题仅限：R12 破音 / 杂音、R13 无声音 / 声音缺失、R14 唇音不同步。所有生成视频都应有声音，不存在静音豁免（全片无声必为 R13 严重；局部缺失按关键对白/核心信息受损程度分严重/中等/轻微）。声音绑错角色归 R04；大范围说错字归 R07。',
        '- UP 明确要求无 BGM、不要背景音乐、不要声音或全片无声等音频否定要求，但实际生成视频仍出现 BGM 或相应声音的，统一归入 R05（参考对齐问题-参考理解错误，仅允许轻微/严重等级，明显违反或持续出现判严重），不归入 R17（其他问题-UP问题）或 R12/R13。',
        '- UP 自身存在矛盾但未影响生成画面时不当作问题（ignore）；若矛盾已影响生成结果归 R17（其他问题-UP问题）；参考素材错绑归 R04 不归 R17。',
        '- 按正常播放速度完整观看评判，不要求放大或逐帧寻找不可感知的细节；中英文以外的小语种无法核对台词准确性时按 V4 特殊规则属于整题跳过场景。',
        '',
        '【合法规则编号表（R01–R17）】',
    ]
    for cat in book['categories']:
        sections.append(
            f"--- {cat['id']} | 一级：{cat['dimension']} | 二级：{cat['subtype']} | "
            f"合法严重程度：{' / '.join(cat['allowedSeverities'])} ---"
        )
        no_issue = _clean_cell_text(cat['standards'].get('无问题', ''))
        if no_issue:
            sections.append(f"  [无需上报/无问题边界]：{no_issue}")
        for sev in cat['allowedSeverities']:
            crit = _clean_cell_text(cat['standards'].get(sev, ''))
            sections.append(f"  [{sev}]：{crit}")
    sections.extend([
        '',
        '【严格 JSON 输出格式】',
        '只返回一个合法 JSON 对象，不要包含任何代码块以外的解释文字。格式如下：',
        '{"items":[{"cardId":"原样返回输入卡片的cardId","status":"report 或 ignore 或 confirm",'
        '"ruleId":"R01~R17（ignore时为空字符串）","severity":"轻微 或 中等 或 严重（仅report或有候选时填写，否则空字符串）",'
        '"normalizedDescription":"专业简洁的问题现象描述（不带分类、不带时间范围、不带末尾分号、不带免责声明）",'
        '"note":"ignore时写明具体V4规则依据；confirm时写明缺少哪项规则判定必要条件；report时默认为空字符串，仅当佐证图片与人工描述存在明确直接矛盾时写一句简短核对提醒"}]}',
    ])
    return '\n'.join(sections)


if __name__ == '__main__':
    b = build()
    print(b['version'], len(b['categories']), [c['id'] + ':' + '/'.join(c['allowedSeverities']) for c in b['categories']])

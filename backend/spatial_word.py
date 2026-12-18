"""Compile the reviewed transcription of the image-based PDF. Never trust a cache as authority."""
import hashlib
import io
import json
import os
import tempfile
import threading
from copy import deepcopy
from functools import lru_cache

from decode import ROOT

SOURCE = ROOT / 'rules/source/PE-RM空间一致性规则.docx'
LIBRARY = ROOT / 'rules/spatial.json'
PDF = SOURCE.with_name('外-PE RM-空间一致性规则.pdf')
WORD_HASH = '206413a5747705bd8d055a3939442722bfa262b261b0d660ae64fdadf6c4079e'
PDF_HASH = 'a5b148bc01bb96fb92495f78c20e812c7d0d1e4e45538510f2b2eb1496f41f4e'
NAMES = ('主体位置 / 相对关系跳变', '场景布局 / 道具连续性', '镜头内消失 / 出现 / 复制',
         '朝向 / 行动方向 / 交互对象', '空间穿透 / 承托 / 遮挡')
HEADINGS = ('一、任务与交付', '二、评价范围', '三、空间问题范围', '不计入本任务的情况',
            '四、GSB 与 Margin 判定', '五、操作流程与边界案例', '常见误判', '播放异常与争议',
            '六、备注示例', 'IP 一致性补充', 'IP 一致性补充（续）')
LOCK = threading.RLock()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def check(ok, detail):
    if not ok:
        raise ValueError('空间 Word 规则校验失败，请核对' + detail)


def parse(data):
    from docx import Document
    from docx.table import Table
    from docx.oxml.ns import qn

    doc = Document(io.BytesIO(data))
    sections, tables, cases = {}, {}, []
    current = ''
    for block in doc.iter_inner_content():
        if isinstance(block, Table):
            check(current in HEADINGS and current not in tables, '表格所属章节')
            rows = [[c.text.strip() for c in row.cells] for row in block.rows]
            check(all(all(row) for row in rows), current + '表格空白单元格')
            tables[current] = rows
            continue
        text = block.text.strip()
        if block.style.name.startswith('Heading'):
            check(text in HEADINGS and text not in sections, '章节标题 ' + text)
            current = text
            sections[current] = []
        elif text and current:
            sections[current].append(text)
        for image in block._p.xpath('.//a:blip'):
            check(current.startswith('IP '), '案例图片位置')
            blob = doc.part.related_parts[image.get(qn('r:embed'))].blob
            cases.append(dict(location=current, sha256=digest(blob)))
    check(tuple(sections) == HEADINGS and len(cases) >= 2, '章节顺序和 IP 案例')
    check(tuple(tables) == tuple(HEADINGS[i] for i in (0, 2, 4, 8)), '四张规则表')
    delivery, labels, margin, examples = tables.values()
    for rows, header, count in [(delivery, ['交付项','可填写值','含义'], 5),
                                (labels, ['标签','看什么','典型例子'], 6),
                                (margin, ['Margin','使用条件','示例'], 7),
                                (examples, ['GSB / Margin','可接受的备注'], 4)]:
        check(len(rows) >= count and rows[0] == header and all(len(r) == len(header) for r in rows), header[0])
    check([r[0] for r in delivery[1:]] == ['综合 GSB','综合 Margin','问题标签','备注'], '交付项')
    check(tuple(r[0] for r in labels[1:]) == NAMES, '五类标签及顺序')
    check([r[0] for r in margin[1:]] == list('012345'), 'Margin 0–5')
    task, scope, notes, exclusions, comparison, steps, errors, exceptions, remarks, manual, more = sections.values()
    check(all(len(rows) >= n for rows, n in zip(sections.values(), (2,1,2,5,2,4,5,2,0,2,0))), '正文段落')
    starts = ('正常镜头语言', '正常叙事变化', '画外与遮挡', '有意设定', '其他维度')
    check(len(exclusions) == 5 and all(t.startswith(k) for k,t in zip(starts, exclusions)), '五项排除规则')
    exclude = {f'E{i:02}': text for i,text in enumerate(exclusions,1)}
    # Reviewed against the actual page images. Word paraphrases must not become citations.
    task[0] = task[0].replace('，差距多大。', '，并标注差距大小。')
    for row in delivery[1:]:
        row[-1] = row[-1].rstrip('。')
    notes[1] = notes[1].replace('不按帧数量计数', '不按帧数重复计数')
    examples[2][1] = examples[2][1].replace('约 5 秒衔接', '约 5 秒紧接')
    scope[0] = scope[0].replace('若请求写一只猫，视频从头到尾稳定出现两只猫，这是个请求遵循问题，本任务不据此扣分；若画面里原本只有一只猫，在持续动作中突然多出第二只，才考虑空间问题。',
                                '若请求写“一只猫”，视频从头到尾稳定出现两只猫，这属于请求遵循问题，本任务不据此扣分；若画面里原本只有一只猫，未换场却突然复制出第二只，才考虑空间问题。')
    exclude['E01'] = exclude['E01'].split('不能仅因')[0] + '不能仅因“画面左边变右边”判错。（注意相对关系变化是否是因为剪辑切镜头等原因的造成的 要对比的是镜头内的物理环境）'
    exclude['E04'] = exclude['E04'].replace('仍可记录', '仍可记问题')
    steps[3] = steps[3].replace('证据写法：“', '证据写法：写“')
    exceptions[1] = exceptions[1].replace('可写', '可给')
    scope[0] = scope[0].replace('时间码，只用', '时间码；只用')
    refs = {}
    def add(key, page, where, text, example=None):
        refs[key] = dict(location=f'外发 PDF 第{page}页 · {where}', quote=text)
        if example:
            refs[key]['example'] = example
    add('TASK', 1, HEADINGS[0], '\n'.join(task))
    for i, row in enumerate(delivery[1:], 1):
        add('D'+str(i), 1, '交付表 · '+row[0], ' '.join(row))
    add('SCOPE', 2, '评价范围', scope[0])
    add('ONE', 2, '第三节 · 标签选择', notes[0])
    for i, (name, rule, example) in enumerate(labels[1:], 1):
        add(f'S{i:02}', 2, f'第三节表第{i}项 · {name}', rule.rstrip('。'), example.rstrip('。'))
    add('ROOT', 2, '第三节 · 可见性与同根计数', notes[1])
    for key, text in exclude.items():
        add(key, 2, '不计入本任务的情况 · '+text.split('：')[0], text)
    add('WEIGH', 3, HEADINGS[4], comparison[0])
    for n, rule, example in margin[1:]:
        add('M'+n, 3, '第四节表 · Margin '+n, rule.rstrip('。'), example.rstrip('。'))
    add('PAIR', 3, '第四节 · 分差', comparison[1])
    for i, line in enumerate(steps, 1):
        add(f'W{i}', 3, '第五节 · '+(str(i) if i < 4 else '证据写法'), line)
    for i, line in enumerate(errors, 1):
        add(f'P{i}', 3, f'常见误判第{i}项', line)
    add('FAIL', 4, '播放异常与争议 · 无法标注', exceptions[0])
    add('DISPUTE', 4, '播放异常与争议 · 可观看', exceptions[1])
    for i, (gsb, line) in enumerate(examples[1:], 1):
        add(f'X{i}', 4, '第六节 · '+gsb, line)
    for i, case in enumerate(cases, 6):
        case.update(page=i, purpose='仅人工核对 IP')
    return dict(title=doc.paragraphs[0].text, source=SOURCE.name, sourceSha256=digest(data), pdfSha256=PDF_HASH,
                version='PE-RM.4-' + PDF_HASH[:12], cases=cases, refs=refs, authority=PDF.name,
                task='\n'.join(task), delivery='\n'.join(' '.join(r) for r in delivery[1:]),
                scope='\n'.join(scope + notes), exclude=exclude,
                labels={f'S{i:02}': dict(name=name, standard=rule+' 例：'+example)
                        for i,(name,rule,example) in enumerate(labels[1:],1)},
                comparison='\n'.join(comparison), margin=[rule+' 例：'+ex for _,rule,ex in margin[1:]],
                workflow=steps[:-1], pitfalls=errors, exceptions='\n'.join(exceptions),
                examples=[steps[-1], *remarks, *(' '.join(r) for r in examples[1:])], manual=manual+more)


@lru_cache(maxsize=1)
def _compiled(data):
    # Only verified source bytes enter the cache. Keep the cached object private.
    return parse(data)


def load_rulebook(force=False):
    with LOCK:
        try:
            check(digest(PDF.read_bytes()) == PDF_HASH, '外发 PDF 版本及完整性')
            data = SOURCE.read_bytes()
            check(digest(data) == WORD_HASH, '整理版与外发 PDF 的对应关系，变更须重新核对原文')
        except OSError as exc:
            raise ValueError('空间规则源文件缺失或不可读，已停止判定') from exc
        if force:
            _compiled.cache_clear()
        book = deepcopy(_compiled(data))
        if not force and LIBRARY.exists():
            try:
                if json.loads(LIBRARY.read_text(encoding='utf8')) == book:
                    return book
            except ValueError:
                pass
        with tempfile.NamedTemporaryFile('w', dir=LIBRARY.parent, encoding='utf8', delete=False) as f:
            json.dump(book, f, ensure_ascii=False, indent=2)
            f.write('\n')
        try:
            os.replace(f.name, LIBRARY)
        finally:
            if os.path.exists(f.name):
                os.unlink(f.name)
        return book

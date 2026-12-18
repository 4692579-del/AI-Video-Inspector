"""Project supplements are separate from the verified PDF transcription."""
import hashlib
import json
from pathlib import Path

SOURCE = Path(__file__).resolve().parents[1] / 'rules/spatial_supplement.json'
SHA256 = '317ad4f738b3ec263ed3f78042ba553d133275fd3c2a7d6eab8bf9a0e1c3731b'


def load_policy():
    try:
        data = SOURCE.read_bytes().replace(b'\r\n', b'\n')
    except OSError as exc:
        raise ValueError('空间补充规则缺失或不可读') from exc
    if hashlib.sha256(data).hexdigest() != SHA256:
        raise ValueError('空间补充规则完整性校验失败')
    return json.loads(data)


def allowed_scores(a, b):
    policy = load_policy()
    a, b = set(a), set(b)
    for labels in (a, b):
        if '无' in labels:
            if len(labels) != 1:
                raise ValueError('D3 无不能与问题标签并存')
            labels.clear()
    if not a:
        key = 'onlyB' if b else 'empty'
    elif not b:
        key = 'onlyA'
    elif a == b:
        key = 'equal'
    else:
        key = 'singles' if len(a) == len(b) == 1 else 'distinct'
    row = policy['matrix'][key]
    return row['when'], {g: policy['margins'][g] for g in row['allow']}


def policy_prompt(policy):
    return '\n'.join([
        f"【项目补充案例 {policy['version']} · {SHA256}】与正式条款一并适用，refs 仍只填写正式索引。",
        *(f"{case.get('title', case['ref'])} {case['text']}" for case in policy['cases']),
        '【比较四项唯一白名单】输出 comparison 时，按视频分别取独立 S01–S05 标签集合，去重且忽略顺序。空集合表示无，无不得与其他标签并存，不输出无作为 ruleId。不得为选优或平局更改标签。争议也只能在白名单内比较。',
        *(f"{row['when']}：仅允许 " + ' 或 '.join(
            g + ' + ' + '/'.join(map(str, policy['margins'][g])) for g in row['allow'])
          for row in policy['matrix'].values())
    ])

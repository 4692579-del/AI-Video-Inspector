"""Real token usage and CNY cost accounting from provider responses."""
from datetime import datetime
from pathlib import Path
import json
import re

DATE_KEY_RE = re.compile(r'^\d{4}-\d{2}-\d{2}$')


def breakdown(usage, model):
    """Prices are CNY per million tokens. Details are subsets of prompt/completion tokens, never added twice."""
    if not isinstance(usage, dict) or not isinstance(model, dict):
        return None
    details = usage.get('prompt_tokens_details') or usage.get('input_tokens_details') or {}
    out_details = usage.get('completion_tokens_details') or usage.get('output_tokens_details') or {}
    a = usage.get('prompt_tokens')
    if a is None:
        a = usage.get('input_tokens')
    b = usage.get('completion_tokens')
    if b is None:
        b = usage.get('output_tokens')

    # Gemini native usageMetadata (promptTokenCount / candidatesTokenCount / thoughtsTokenCount)
    gemini_thoughts = None
    gemini_cached = None
    if (a is None or b is None) and 'promptTokenCount' in usage:
        a = usage.get('promptTokenCount')
        cand = usage.get('candidatesTokenCount') or 0
        gemini_thoughts = usage.get('thoughtsTokenCount') or 0
        b = cand + gemini_thoughts
        gemini_cached = usage.get('cachedContentTokenCount') or 0

    if a is None or b is None:
        return None
    rates = model.get('yuanPerMillion') or [0, 0]
    if len(rates) != 2:
        return None
    source, out = float(rates[0]), float(rates[1])
    audio = details.get('audio_tokens', 0) or 0
    is_anthropic_usage = (
        'prompt_tokens' not in usage
        and 'input_tokens' in usage
        and 'input_tokens_details' not in usage
        and (
            'cache_read_input_tokens' in usage
            or 'cache_creation_input_tokens' in usage
        )
    )
    if is_anthropic_usage:
        cached = int(usage.get('cache_read_input_tokens') or 0)
        created = int(usage.get('cache_creation_input_tokens') or 0)
        normal = int(a)
        a = normal + cached + created
        cached_audio = 0
    else:
        if gemini_cached is not None:
            cached = gemini_cached
        else:
            cached = details.get('cached_tokens', usage.get('prompt_cache_hit_tokens', 0)) or 0
        created = details.get('cache_write_tokens', details.get('cache_creation_input_tokens', 0)) or 0
        cached_audio = min(audio, cached, details.get('cached_audio_tokens', 0) or 0)
        normal = a - cached - created - audio + cached_audio
        if normal < 0:
            return None
    cache_read_rate = float(model.get('cacheRead', source))
    cache_write_rate = float(model.get('cacheWrite', source))
    audio_rate = float(model.get('audioYuan', source))
    cache_audio_rate = float(model.get('cacheAudio', source))

    uncached = (a - audio) * source + audio * audio_rate + b * out
    billed = (
        normal * source
        + (audio - cached_audio) * audio_rate
        + (cached - cached_audio) * cache_read_rate
        + cached_audio * cache_audio_rate
        + created * cache_write_rate
        + b * out
    )
    total = usage.get('total_tokens', usage.get('totalTokenCount', a + b))
    reasoning_tokens = gemini_thoughts if gemini_thoughts is not None else out_details.get('reasoning_tokens')
    return dict(
        yuan=round(billed / 1e6, 7),
        listYuan=round(uncached / 1e6, 7),
        savedYuan=round(max(0.0, (uncached - billed) / 1e6), 7),
        promptTokens=a,
        completionTokens=b,
        totalTokens=total,
        cachedTokens=cached,
        cacheWriteTokens=created,
        imageTokens=details.get('image_tokens'),
        textTokens=details.get('text_tokens'),
        reasoningTokens=reasoning_tokens,
    )


def _record_local_date(rec: dict, path: Path) -> str | None:
    ts = rec.get('started')
    if isinstance(ts, (int, float)) and ts > 0:
        try:
            return datetime.fromtimestamp(float(ts)).strftime('%Y-%m-%d')
        except (OSError, OverflowError, ValueError):
            pass
    m = re.match(r'^(\d{13})_', path.name)
    if m:
        try:
            return datetime.fromtimestamp(int(m.group(1)) / 1000.0).strftime('%Y-%m-%d')
        except (OSError, OverflowError, ValueError):
            pass
    try:
        return datetime.fromtimestamp(path.stat().st_mtime).strftime('%Y-%m-%d')
    except OSError:
        return None


def summarize_ledger(ledger_dir: Path, cfg: dict | None = None, date_filter: str | None = None, *, project='quality') -> dict:
    """Aggregate immutable usage records saved in .avi-cache/ledger/, with optional YYYY-MM-DD local date filtering."""
    if project not in ('quality', 'spatial'):
        raise ValueError('未知费用板块')
    selected_date = str(date_filter or '').strip() or None
    if selected_date and not DATE_KEY_RE.fullmatch(selected_date):
        raise ValueError('日期格式无效，应为 YYYY-MM-DD')
    today = datetime.now().strftime('%Y-%m-%d')

    if not ledger_dir.exists():
        return {
            'selectedDate': selected_date,
            'today': today,
            'availableDates': [],
            'byDate': [],
            'totalRequests': 0,
            'succeededRequests': 0,
            'unknownCostRequests': 0,
            'promptTokens': 0,
            'completionTokens': 0,
            'totalTokens': 0,
            'cachedTokens': 0,
            'cacheWriteTokens': 0,
            'knownYuan': 0.0,
            'savedYuan': 0.0,
            'byModel': {},
            'recent': [],
        }

    files = sorted(ledger_dir.glob('*.usage.json'), reverse=True)
    models_cfg = (cfg or {}).get('models') or {}
    by_id = {m.get('id'): m for m in models_cfg.values() if isinstance(m, dict)}

    totals = {
        'totalRequests': 0,
        'succeededRequests': 0,
        'unknownCostRequests': 0,
        'promptTokens': 0,
        'completionTokens': 0,
        'totalTokens': 0,
        'cachedTokens': 0,
        'cacheWriteTokens': 0,
        'knownYuan': 0.0,
        'savedYuan': 0.0,
    }
    by_model = {}
    by_date = {}
    recent = []
    recent_limit = 50 if selected_date else 25

    for path in files:
        legacy_id = path.name.partition('_')[2]
        try:
            rec = json.loads(path.read_text(encoding='utf8'))
        except (OSError, ValueError):
            if legacy_id.startswith('pe_') != (project == 'spatial'):
                continue
            day = _record_local_date({}, path)
            if day:
                d_bucket = by_date.setdefault(day, {
                    'date': day,
                    'totalRequests': 0,
                    'succeededRequests': 0,
                    'unknownCostRequests': 0,
                    'promptTokens': 0,
                    'completionTokens': 0,
                    'totalTokens': 0,
                    'cachedTokens': 0,
                    'cacheWriteTokens': 0,
                    'knownYuan': 0.0,
                    'savedYuan': 0.0,
                })
                d_bucket['totalRequests'] += 1
                d_bucket['unknownCostRequests'] += 1
            if not selected_date or day == selected_date:
                totals['totalRequests'] += 1
                totals['unknownCostRequests'] += 1
            continue

        # Pre-split PE-RM requests were always prefixed by spatial.generate.
        client_id = str(rec.get('clientRequestId') or legacy_id)
        owner = rec.get('project') or ('spatial' if client_id.startswith('pe_') else 'quality')
        if owner != project:
            continue
        day = _record_local_date(rec, path) or today
        model_id = rec.get('model') or 'unknown'
        succeeded = rec.get('stage') == 'complete' and rec.get('http') == 200
        cost = rec.get('cost')
        if not cost and rec.get('usage') and model_id in by_id:
            cost = breakdown(rec['usage'], by_id[model_id])
        has_cost = bool(cost and cost.get('yuan') is not None)

        d_bucket = by_date.setdefault(day, {
            'date': day,
            'totalRequests': 0,
            'succeededRequests': 0,
            'unknownCostRequests': 0,
            'promptTokens': 0,
            'completionTokens': 0,
            'totalTokens': 0,
            'cachedTokens': 0,
            'cacheWriteTokens': 0,
            'knownYuan': 0.0,
            'savedYuan': 0.0,
        })
        d_bucket['totalRequests'] += 1
        if succeeded:
            d_bucket['succeededRequests'] += 1
        if has_cost:
            d_bucket['promptTokens'] += cost.get('promptTokens', 0)
            d_bucket['completionTokens'] += cost.get('completionTokens', 0)
            d_bucket['totalTokens'] += cost.get('totalTokens', 0)
            d_bucket['cachedTokens'] += cost.get('cachedTokens', 0)
            d_bucket['cacheWriteTokens'] += cost.get('cacheWriteTokens', 0)
            d_bucket['knownYuan'] += cost['yuan']
            d_bucket['savedYuan'] += cost.get('savedYuan', 0.0)
        else:
            d_bucket['unknownCostRequests'] += 1

        if selected_date and day != selected_date:
            continue

        totals['totalRequests'] += 1
        if succeeded:
            totals['succeededRequests'] += 1

        m_bucket = by_model.setdefault(model_id, {
            'model': model_id,
            'requests': 0,
            'promptTokens': 0,
            'completionTokens': 0,
            'totalTokens': 0,
            'cachedTokens': 0,
            'knownYuan': 0.0,
            'unknown': 0,
        })
        m_bucket['requests'] += 1

        if has_cost:
            totals['promptTokens'] += cost.get('promptTokens', 0)
            totals['completionTokens'] += cost.get('completionTokens', 0)
            totals['totalTokens'] += cost.get('totalTokens', 0)
            totals['cachedTokens'] += cost.get('cachedTokens', 0)
            totals['cacheWriteTokens'] += cost.get('cacheWriteTokens', 0)
            totals['knownYuan'] += cost['yuan']
            totals['savedYuan'] += cost.get('savedYuan', 0.0)

            m_bucket['promptTokens'] += cost.get('promptTokens', 0)
            m_bucket['completionTokens'] += cost.get('completionTokens', 0)
            m_bucket['totalTokens'] += cost.get('totalTokens', 0)
            m_bucket['cachedTokens'] += cost.get('cachedTokens', 0)
            m_bucket['knownYuan'] = round(m_bucket['knownYuan'] + cost['yuan'], 7)
        else:
            totals['unknownCostRequests'] += 1
            m_bucket['unknown'] += 1

        if len(recent) < recent_limit:
            recent.append({
                'started': rec.get('started'),
                'date': day,
                'model': model_id,
                'stage': rec.get('stage'),
                'http': rec.get('http'),
                'seconds': rec.get('seconds'),
                'cards': rec.get('cardCount', 0),
                'images': rec.get('images', 0),
                'totalTokens': cost.get('totalTokens') if cost else None,
                'cachedTokens': cost.get('cachedTokens') if cost else None,
                'yuan': cost.get('yuan') if cost else None,
                'attempt': rec.get('attempt', 1),
                'cancelled': bool(rec.get('cancelled')),
            })

    daily_list = []
    for day_key in sorted(by_date.keys(), reverse=True):
        row = by_date[day_key]
        row['knownYuan'] = round(row['knownYuan'], 6)
        row['savedYuan'] = round(row['savedYuan'], 6)
        daily_list.append(row)

    totals['knownYuan'] = round(totals['knownYuan'], 6)
    totals['savedYuan'] = round(totals['savedYuan'], 6)
    return {
        'selectedDate': selected_date,
        'today': today,
        'availableDates': [row['date'] for row in daily_list],
        'byDate': daily_list,
        **totals,
        'byModel': by_model,
        'recent': recent,
    }

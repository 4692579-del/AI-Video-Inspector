"""Real FFmpeg + provider payload, with only the external HTTPS transport replaced."""
import base64
import io
import json
import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from pathlib import Path
from unittest.mock import patch

from PIL import Image

sys.path.insert(0, 'backend')
import server
import spatial
from decode import decode, run
from extract import extract_requested_frames
from providers import Control, load_raw_config

LABEL = '场景布局 / 道具连续性'


def video(vid):
    return dict(id=vid, checked=True, role='generated', cards=[])


def problem(v, description='杯子突然换位'):
    card = dict(id='private-' + v['id'], videoId=v['id'], description=description,
                timeRange='约1秒', frames=[])
    v['cards'].append(card)
    return card


def response(videos):
    rows = []
    for v in videos:
        items = [dict(id=c['id'], status='纳入评价', observation=c['description'], label=LABEL,
                      description='杯子位置突变', reason='连续动作中道具位置矛盾') for c in v['cards']]
        rows.append(dict(id=v['id'], items=items, labels=[LABEL] if items else ['无']))
    pair = {v['id'] for v in videos} == {'A', 'B'}
    return dict(videos=rows, gsb='相当' if pair else None, margin=0 if pair else None,
                reason='两侧程度接近' if pair else '暂无正式比较规则')


class Spatial(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.model = 'gpt-6.2-sol'
        self.cfg = load_raw_config()
        self.policy = dict(model=self.model, thinking='low', maxRetries=0, timeout=48,
                           endpoint=self.cfg['models'][self.model]['url'])
        self.vs = [video('A'), video('B')]
        self.req = dict(videos=self.vs, requestId='local-id', authorized=True, policy=self.policy,
                        upPrompt='secret-prompt', ipChoice='secret-choice', task='secret-task')
        self.calls = []
        env = patch('providers.env_map', return_value={self.cfg['models'][self.model]['key']: 'test-only'})
        env.start()
        self.addCleanup(env.stop)

    def transport(self, model, body, timeout, ctrl, meta):
        payload = json.loads(body)
        self.calls.append(payload)
        # Responses validates the user message itself, excluding instructions and image URLs.
        if payload.get('text', {}).get('format', {}).get('type') == 'json_object':
            self.assertTrue(any(
                'json' in part['text'].lower()
                for msg in payload['input'] if msg['role'] == 'user'
                for part in msg['content'] if part['type'] == 'input_text'
            ), 'Responses json_object requires JSON in input messages')
        self.assertEqual(timeout, 48)
        result = response(self.vs)
        i = 0
        for v in result['videos']:
            for item in v['items']:
                i += 1
                item['id'] = 'c' + str(i)
        return 200, json.dumps(dict(output_text=json.dumps(result), usage={
            'input_tokens': 1400, 'input_tokens_details': {'cached_tokens': 900}, 'output_tokens': 230
        })).encode()

    def generate(self):
        return spatial.generate(self.root, self.req, Control(), self.transport)

    def test_responses_json_input(self):
        problem(self.vs[1])
        self.generate()
        payload, = self.calls
        self.assertEqual(payload['text']['format']['type'], 'json_object')
        self.assertEqual(payload['instructions'], spatial.PREFIX)
        self.assertIn('json', payload['input'][0]['content'][0]['text'].lower())

    def test_bound_frames(self):
        for v, rate, color, offset in zip(self.vs, [24, 30], ['red', 'blue'], [0, 1]):
            key = v['id'].lower() * 64
            folder = self.root / 'generated' / key
            folder.mkdir(parents=True)
            movie = folder / 'video.mp4'
            run('ffmpeg', '-nostdin', '-v', 'error', '-f', 'lavfi', '-i',
                f'color=c={color}:s=128x72:r={rate}:d=1', '-c:v', 'libx264', str(movie))
            meta = decode(movie, folder / 'frames.json', movie.stat().st_size)
            (folder / 'result.json').write_text(json.dumps(meta))
            v.update(key=key, offset=offset)
            frame = extract_requested_frames(self.root, 'generated', key, [6], offset)['frames'][0]
            self.assertEqual(frame['seconds'], round((6-offset)/rate, 6))
            problem(v)['frames'] = [dict(frame, key=key, videoId=v['id'])]
        res = self.generate()
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(res['usage']['total_tokens'], 1630)
        self.assertEqual(res['usage']['cached_tokens'], 900)
        self.assertGreater(res['costYuan'], 0)
        self.assertEqual(res['result']['videos'][1]['items'][0]['id'], 'private-B')
        sent = self.calls[0]
        self.assertEqual(sent['reasoning']['effort'], 'low')
        self.assertTrue(sent['prompt_cache_key'])
        content = sent['input'][0]['content']
        pictures = [Image.open(io.BytesIO(base64.b64decode(p['image_url'].split(',')[1])))
                    for p in content if p['type'] == 'input_image']
        self.assertEqual(len(pictures), 2)
        self.assertGreater(pictures[0].getpixel((0, 0))[0], 240)
        self.assertGreater(pictures[1].getpixel((0, 0))[2], 240)
        for v in self.vs:
            files = list((self.root / 'generated' / v['key'] / 'extracted').glob('*.png'))
            self.assertEqual([f.name for f in files], [str(6-v['offset'])+'.png'])
        for token in ('secret-', 'private-', 'local-id', 'aaaaaa' * 10, 'R01', 'R17', '参考 IP', 'input_audio', 'input_video', 'http://'):
            self.assertNotIn(token, json.dumps(sent, ensure_ascii=False))
        self.assertEqual(load_raw_config(), self.cfg)
        frame = self.vs[0]['cards'][0]['frames'][0]
        for change in [{'pts': -1}, {'key': 'b'*64}, {'videoId': 'B'}, {'decodedFrame': 1}]:
            with patch.dict(frame, change), self.assertRaises(ValueError):
                self.generate()
        self.assertEqual(len(self.calls), 1)

    def test_local_and_unchecked(self):
        self.req.update(authorized=False, policy=None)
        self.vs[1]['checked'] = False
        with self.assertRaises(ValueError):
            self.generate()
        self.vs[1]['checked'] = True
        self.assertEqual(self.generate()['result']['gsb'], '相当')
        self.vs.append(video('C'))
        self.assertIsNone(self.generate()['result']['margin'])
        self.assertFalse(self.calls)
        self.assertFalse((self.root / 'ledger').exists())

    def test_multi_text_only(self):
        self.vs.extend([video('C'), video('D'), video('E')])
        for v in self.vs:
            problem(v)
        res = self.generate()
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(len(res['result']['videos']), 5)
        self.assertIsNone(res['result']['gsb'])
        self.assertNotIn('input_image', str(self.calls))
        with self.assertRaises(ValueError):
            spatial.validate(self.vs, dict(res['result'], gsb='相当', margin=0))

    def test_consent_and_reference(self):
        problem(self.vs[0])
        for obj, change in [(self.req, {'authorized': False}), (self.policy, {'endpoint': 'wrong'}),
                            (self.vs[0], {'role': 'reference'}), (self.vs[1], {'id': 'A'}),
                            (self.policy, {'maxRetries': 3})]:
            with patch.dict(obj, change), self.assertRaises(ValueError):
                self.generate()
        self.assertFalse(self.calls)

    def test_schema(self):
        for v in self.vs:
            problem(v)
        valid = response(self.vs)
        for gsb in ['相当', 'A好', 'B好', '一样', None]:
            for margin in [-1, 0, 1, 2, 3, 4, 5, 6, None, True, 1.0, '1']:
                obj = dict(valid, gsb=gsb, margin=margin)
                if type(margin) is int and ((gsb == '相当' and margin == 0)
                        or (gsb in ('A好', 'B好') and 1 <= margin <= 5)):
                    spatial.validate(self.vs, obj)
                else:
                    with self.assertRaises(ValueError):
                        spatial.validate(self.vs, obj)
        for change in [{'id': 'private-B'}, {'label': 'R08'}, {'observation': '多了个杯子'},
                       {'reference': True}, {'status': '待确认'}, {'reason': ''}]:
            bad = deepcopy(valid)
            bad['videos'][0]['items'][0].update(change)
            with self.assertRaises(ValueError):
                spatial.validate(self.vs, bad)
        for change in [{'labels': ['无', LABEL]}, {'labels': ['无']}, {'items': []},
                       {'items': valid['videos'][0]['items']*2}, {'id': 'B'}]:
            bad = deepcopy(valid)
            bad['videos'][0].update(change)
            with self.assertRaises(ValueError):
                spatial.validate(self.vs, bad)

    def test_uncertain(self):
        problem(self.vs[0])
        result = response(self.vs)
        a = result['videos'][0]
        a['items'][0].update(status='待确认', label=None)
        a['labels'] = []
        with self.assertRaises(ValueError):
            spatial.validate(self.vs, result)
        spatial.validate(self.vs, dict(result, gsb=None, margin=None))
        a['items'][0]['status'] = '不纳入评价'
        a['labels'] = ['无']
        spatial.validate(self.vs, result)

    def test_stop_isolation(self):
        running = threading.Event()
        rid = 'same-id'
        data = json.dumps({'requestId': rid}).encode()

        def blocked(cache, req, ctrl):
            running.set()
            ctrl.wait(4)
            raise AssertionError('stop did not interrupt')

        with ThreadPoolExecutor() as pool, patch.object(spatial, 'generate', blocked), patch.dict(server.active_ai, {rid: Control()}):
            task = pool.submit(server.dispatch, '/spatial/generate', {}, data)
            self.assertTrue(running.wait(2))
            server.dispatch('/ai/stop', {}, b'{}')
            self.assertFalse(spatial._active[rid].event.is_set())
            server.active_ai[rid] = Control()
            server.dispatch('/spatial/stop', {}, data)
            self.assertTrue(task.result(timeout=2)['cancelled'])
            self.assertFalse(server.active_ai[rid].event.is_set())
            self.assertTrue(server.dispatch('/spatial/generate', {}, data)['cancelled'])


if __name__ == '__main__':
    unittest.main(verbosity=2)

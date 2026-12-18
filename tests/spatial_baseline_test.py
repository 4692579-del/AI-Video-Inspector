"""No network. Regression checks for the evaluation itself."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import spatial_baseline as b
from spatial_baseline_report import report, same, CLASS, FULL, diagnose


class BaselineTests(unittest.TestCase):
    def setUp(self):
        self.cfg=b.providers.load_raw_config(spatial=True)
        self.key=self.cfg['activeModel']

    def mock(self, name):
        case=next(c for c in b.CASES if c['id']==name)
        row=b.summarize(b.fixture(case,b.request(case,self.cfg,self.key)))
        row.update(valid=True)
        row.update(b.grade(case,row))
        self.assertTrue(row['passed'])
        return case,row

    def test_limits_and_model(self):
        for argv in (['--live','--model','other'],['--live','--limit','16'],['--live','--repeats','4'],[]):
            with patch('sys.argv',['test',*argv]), patch.object(b.providers,'send_https') as send, \
                    patch('sys.stderr'), self.assertRaises((RuntimeError,SystemExit)):
                b.main()
            send.assert_not_called()

    def test_speed_inventory_and_effort(self):
        with patch('sys.argv',['test','--dry-run','--speed']), patch.object(b.providers,'load_raw_config',return_value=self.cfg), \
                patch.object(b,'preflight') as preflight, patch.object(b.providers,'send_https') as send:
            m=self.cfg['models'][b.SOL]
            with patch.dict(self.cfg,activeModel=b.SOL), patch.dict(m,thinkingLevel='medium'):
                b.main()
                preflight.assert_called_once_with([*b.CASES,b.VIEWPOINT],self.cfg,b.SOL,3)
                m['thinkingLevel']='low'
                with self.assertRaisesRegex(RuntimeError,'medium required'): b.main()
            send.assert_not_called()

    def test_forbidden(self):
        for name,change in [('A1',dict(labels=[['S02'],[]])),('A3',dict(labels=[['S05','S03'],[]])),
                            ('A4',dict(margin=2)),('A6',dict(labels=[['S02'],[]])),
                            ('B3',dict(dup=['c1.2'])),('B5',dict(gsb='相当',margin=0)),
                            ('B7',dict(gsb='B好')),('B7',dict(margin=5)),('B1',dict(valid=False))]:
            c,row=self.mock(name)
            self.assertFalse(b.grade(c,dict(row,**change))['passed'])

    def test_accepted_variation(self):
        c,row=self.mock('B1')
        other=dict(row,labels=[['S03'],[]])
        self.assertTrue(b.grade(c,other)['passed'])
        self.assertFalse(same([row,other],CLASS))
        self.assertIn('S01/S03 摇摆',diagnose(c,[row,other]))
        c,row=self.mock('B7')
        other=dict(row,margin=4)
        self.assertTrue(same([row,other],CLASS))
        self.assertFalse(same([row,other],FULL))

    def test_report_rejects_missing_and_drift(self):
        c,row=self.mock('A1')
        trace=dict(facts='a'*64,body='b'*64,protocol='c'*64)
        head=dict(casesHash=b.spatial.fingerprint(b.CASES),limit=1,repeats=2)
        sample=dict(row,trace=trace,id=c['id'],repeat=1,sent=True,http=200)
        with tempfile.TemporaryDirectory() as tmp:
            p=Path(tmp)/'test.jsonl'
            for tail in ([],[sample],[dict(sample,repeat=2,trace=dict(trace,body='d'*64))]):
                p.write_text('\n'.join(map(json.dumps,[head,sample,*tail])),encoding='utf8')
                with self.assertRaises(RuntimeError): report(p)

    def test_v2_summary_uses_enums_only(self):
        c=b.CASES[0]
        raw=b.fixture(c,b.request(c,self.cfg,self.key))
        raw['comparison']['extent']['A']='private'
        row=b.summarize(raw)
        self.assertEqual(row['extent'],dict(B='未说明'))
        self.assertEqual(row['mainRelation'],dict(A='未说明',B='未说明'))
        self.assertNotIn('private',json.dumps(row))

    def test_v1_matched_inputs(self):
        header,*rows=[json.loads(line) for line in
                      (b.OUT/'spatial-567ea15a790b-15x3.jsonl').read_text(encoding='utf8').splitlines()]
        self.assertEqual(header['casesHash'],b.spatial.fingerprint(b.CASES))
        self.assertEqual(len(rows),45)
        with patch.object(b.providers,'dump'):
            traces=b.preflight(b.CASES,self.cfg,self.key,1)
        for row in rows:
            v2=traces[row['id']]
            self.assertEqual(v2['facts'],row['trace']['facts'])
            for key in ('body','protocol'):
                self.assertNotEqual(v2[key],row['trace'][key])

    def test_no_free_text_in_summary(self):
        c=b.CASES[0]
        raw=b.fixture(c,b.request(c,self.cfg,self.key))
        raw['videos'][0]['items'][0].update(id='sensitive',description='private')
        raw['comparison']['reason']='secret'
        summary=json.dumps(b.summarize(raw))
        self.assertNotRegex(summary,'sensitive|private|secret')


if __name__=='__main__':
    unittest.main()

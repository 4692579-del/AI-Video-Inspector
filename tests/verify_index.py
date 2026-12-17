"""Cross-check each persisted presentation timestamp against FFprobe."""
import json
import sys
from pathlib import Path
from fractions import Fraction

sys.path.insert(0, 'backend')
from decode import digest, run

for root in (Path('.avi-cache'), Path('.tools/long-cache')):
    for file in root.glob('*/*/result.json'):
        folder = file.parent
        meta = json.loads(file.read_text())
        path = folder / 'video.mp4'
        idx = folder / 'frames.json'
        assert path.stat().st_size == meta['size']
        assert digest(path) == meta['sha256'] and digest(idx) == meta['indexHash']
        series = json.loads(idx.read_text())['index']
        probe = run('ffprobe', '-v', 'error', '-protocol_whitelist', 'file', '-f', 'mov',
                    '-select_streams', 'v:0', '-show_frames', '-show_entries',
                    'frame=best_effort_timestamp', '-of', 'json', str(path))
        frames = json.loads(probe.stdout)['frames']
        assert not probe.stderr and len(series) == len(frames) == meta['frames']
        for number, (item, frame) in enumerate(zip(series, frames)):
            assert number == item['frame']
            assert int(frame['best_effort_timestamp']) == item['pts']
            assert float(item['pts'] * Fraction(meta['timeBase'])) == item['seconds']
        print(root, folder.parent.name, meta['size'], len(series), 'frames',
              series[0]['pts'], series[-1]['pts'], meta['timeBase'], 'SHA-256 + PTS OK')

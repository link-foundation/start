"""Replay the assigned timeout against the three templates, offline."""
import gzip
import json
from pathlib import Path
import runpy
import subprocess
import sys

base = Path(sys.argv[1]).resolve()
logs = Path(__file__).resolve().parents[2] / 'dev/log/issues/305/pulls/306/runs'
with gzip.open(logs / 'jobs.json.gz') as stream:
    job = next(j for p in json.load(stream) for j in p['jobs'] if j['id'] == 161097099446)
job['annotations'] = json.loads((logs / '161097099446.annotations.json').read_text())
messages = [item['message'] for item in job['annotations']]
print('JavaScript', subprocess.check_output([
    'node', '--input-type=module', '-e',
    """import {classifyJobs} from './scripts/rerun-unacquired.mjs';
    console.log(JSON.stringify(classifyJobs([JSON.parse(process.argv[1])])));""",
    json.dumps(job)
], cwd=base / 'js', text=True).strip())
for language in ['rust', 'python']:
    sys.path.insert(0, str(base / language / 'scripts'))
    if language == 'rust':
        tools = runpy.run_path(sys.path[0] + '/unacquired-jobs.py')
        print('Rust', tools['unacquired']([job], {job['id']: messages}))
    else:
        tools = runpy.run_path(sys.path[0] + '/rerun_unacquired.py')
        classify = tools['allocation_failures']
        classify.__globals__['annotation_messages'] = lambda *_: messages
        print('Python', classify('test/repo', [job]))
    sys.path.pop(0)

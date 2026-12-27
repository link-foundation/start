"""Run with the directory containing start, js, rust and python tarball trees
and the matching GitHub recursive js.json, rust.json and python.json records.
Reuse issue 294's CI candidate and action inventory without archive exclusions.
"""
from pathlib import Path
import hashlib
import json
import runpy
import sys

tools = runpy.run_path(str(Path(__file__).parents[1] / 'issue-294/compare.py'))
base = Path(sys.argv[1])


def tree(name):
    directory = base / name
    files = {p.relative_to(directory).as_posix() for p in directory.rglob('*') if p.is_file()}
    if name != 'start':
        api = json.loads((base / (name + '.json')).read_text())
        assert not api['truncated']
        blobs = {o['path']: o['sha'] for o in api['tree'] if o['type'] == 'blob'}
        assert files == blobs.keys(), files ^ blobs.keys()
        for path in files:
            data = (directory / path).read_bytes()
            assert hashlib.sha1(f'blob {len(data)}\0'.encode() + data).hexdigest() == blobs[path], path
    return tools['inventory'](directory, files)


start = tree('start')
print('source\tfile\tsha256\tlines\tgroup\tactions\tcounterpart')
for language in ['js', 'rust', 'python']:
    template = tree(language)
    tools['compare'](language, template, start)
    tools['compare']('start-vs-' + language, start, template)

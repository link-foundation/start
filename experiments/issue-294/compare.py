"""Compare tracked Start files with three extracted GitHub template tarballs.

Run from the repository root with JS, Rust and Python template roots, in order.
Redirect stdout to a TSV. Every regular file gets a digest. CI rows include
the matching path or basename candidates, line delta and workflow action refs.
"""
import hashlib
from pathlib import Path
import re
import subprocess
import sys


def inventory(root, files):
    result = {}
    for name in sorted(files):
        path = root / name
        if not path.is_file() or path.is_symlink():
            continue
        data = path.read_bytes()
        ci = name.startswith(('.github/', 'scripts/', '.husky/')) or bool(
            re.search(r'(^|/)(ci|workflows?|scripts|actions)/', name))
        actions = sorted(set(re.findall(rb'(?m)^\s*-?\s*uses:\s*([^\s]+)', data))) if ci else []
        result[name] = (hashlib.sha256(data).hexdigest(), len(data.splitlines()),
                        ','.join(ref.decode() for ref in actions), ci)
    return result


def compare(label, source, target):
    for name, (digest, lines, actions, ci) in source.items():
        matches = [name] if name in target else [
            key for key in target if ci and target[key][3] and Path(key).name == Path(name).name]
        comparisons = [f'{key} ({lines - target[key][1]:+d} lines)' for key in matches]
        print(label, name, digest, lines, 'CI' if ci else '', actions,
              ', '.join(comparisons), sep='\t')


if __name__ == '__main__':
    tracked = subprocess.check_output(['git', 'ls-files', '-z']).decode().split('\0')
    start = inventory(Path('.'), (f for f in tracked if f and not f.startswith('dev/log/issues/294/')))
    print('source\tfile\tsha256\tlines\tgroup\tactions\tcounterpart')
    for lang, root in zip(('js', 'rust', 'python'), map(Path, sys.argv[1:]), strict=True):
        template = inventory(root, (str(f.relative_to(root)) for f in root.rglob('*')))
        compare(lang, template, start)
        compare('start-vs-' + lang, start, template)

"""Index workflow diagnostics without changing archived logs or counting test output as failures."""
import gzip
import io
import re
import sys
import zipfile
from pathlib import Path

ansi = re.compile(r'(?:\x1b|\^\[)\[[\d;]*[a-zA-Z]')
marker = re.compile(r'##\[(warning|error)\]|\b(?:warn(?:ing)?|error|fatal|severe)(?:\[\w+\])?[:\]]|\bdeprecated\b', re.I)


def scan(name, binary):
    for n, raw in enumerate(io.TextIOWrapper(binary, encoding='utf-8-sig', errors='replace'), 1):
        line = ansi.sub('', raw.rstrip())
        if marker.search(line) or re.search(r"\b(WARN|ERROR|FATAL|SEVERE) ", line):
            print(name, n, line, sep='\t')


logs = Path(sys.argv[1])
for path in sorted(logs.glob('*.log.gz')):
    run = path.name.split('.')[0]
    archive = logs / (run + '.zip')
    if archive.is_file():
        with zipfile.ZipFile(archive) as jobs:
            for name in sorted(jobs.namelist()):
                if '/' not in name and name.endswith('.txt'):
                    with jobs.open(name) as stream:
                        scan(run + '/' + name, stream)
    else:
        with gzip.open(path) as stream:
            scan(run, stream)

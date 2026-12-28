"""Fetches the scans of nature (rocks, logs, ferns, bark and so on) listed in scan-files.json from Poly Haven,
where they
are free for any use (CC0), and checks the fingerprint of every file.

  python3 Workshop/tools/fetch.py
"""

import json
import os
import subprocess
import hashlib
import concurrent.futures as futures
HERE = os.path.dirname(os.path.abspath(__file__))
FOLDER = os.path.realpath(os.path.join(HERE, '..', 'scans'))


def is_complete(path, fingerprint):
    """Is the file there, and is it exactly the one we want?"""
    return os.path.exists(path) and hashlib.md5(open(path, 'rb').read()).hexdigest() == fingerprint


def fetch(entry):
    """Downloads one file unless it is already there. Returns what went wrong, or None."""
    scan, inside_scan, url, size, fingerprint = entry
    path = os.path.realpath(os.path.join(FOLDER, scan, inside_scan))
    # Never write outside the folder of scans, and only ever fetch from Poly Haven
    if not path.startswith(FOLDER + os.sep) or not url.startswith('https://dl.polyhaven.org/'):
        return 'refused ' + inside_scan
    os.makedirs(os.path.dirname(path), exist_ok=True)
    # Try a few times
    for _ in range(4):
        if is_complete(path, fingerprint):
            return None
        subprocess.run(['curl', '-sS', '-f', '-m', '900', '-A', 'AssetBrowser/1.0', '-o', path, url])
    return None if is_complete(path, fingerprint) else 'failed ' + url


with futures.ThreadPoolExecutor(6) as pool:
    problems = [
        answer for answer in pool.map(fetch, json.load(open(os.path.join(HERE, 'scan-files.json')))) if answer
    ]
print('all files verified' if not problems else '\n'.join(problems))

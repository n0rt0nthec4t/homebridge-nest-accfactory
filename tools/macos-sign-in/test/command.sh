#!/bin/bash
# Nest Accfactory Sign-in - packaged command checks
# Exercise the native command and worker with fabricated data. No authentication
# session, Google challenge request or account credential is used.
set -euo pipefail
python3 - <<'PY'
import json
import os
import re
import subprocess
from pathlib import Path

root = Path(os.environ.get('SIGN_IN_DELIVERY', '/private/tmp/Nest Accfactory Sign-in CLI Build/Nest Accfactory Sign-in'))
command = str(root / 'nest-sign-in')
worker = str(root / 'Worker/SignIn.app/Contents/MacOS/SignIn')

def run(args, payload=b''):
    return subprocess.run(args, input=payload, capture_output=True, timeout=25)

# Verify each delivered architecture/platform before running on this host.
# Cross-compilation is not evidence of successful sign-in on Intel hardware.
for executable, platform in [(command, 'MACOS'), (worker, 'MACCATALYST')]:
    architectures = subprocess.check_output(['/usr/bin/lipo', '-archs', executable], text=True).split()
    assert set(architectures) == {'arm64', 'x86_64'}, 'universal executable slices'
    for architecture in architectures:
        info = subprocess.check_output(
            ['/usr/bin/xcrun', 'vtool', '-arch', architecture, '-show-build', executable], text=True)
        assert re.search(r'platform\s+' + platform + r'\b', info), 'per-slice platform'

result = run([command, '--check'])
assert result.returncode == 0 and b'PASS:' in result.stderr, 'offline command check'
assert result.stdout == b'', 'offline command stdout must be empty'
assert run([command, '--unknown']).returncode == 64, 'invalid command arguments'
result = run([command])
assert result.returncode == 64 and result.stdout == b'', 'non-TTY credential boundary'
result = run([worker, '--version'])
assert result.returncode == 0 and re.fullmatch(rb'[0-9.]{1,32}', result.stdout), 'native OS facts'
result = run([worker, '--run'], b'{"setup":"missing fields"}')
assert result.returncode != 0 and result.stdout == b'', 'invalid worker input'
result = run([worker, '--run'], json.dumps({
    'setup': '', 'challenge': '(function(env){return function(){return "offline-result";};})',
    'deviceId': 'fabricated-device', 'bundleId': 'fabricated-container',
}).encode())
assert result.returncode == 0 and result.stdout == b'offline-result', 'bounded worker execution'
print('PASS: 12 offline architecture/command/worker checks; no network requests.')
PY

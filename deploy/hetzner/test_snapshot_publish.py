"""Real Git publication regressions; local bare origins only, no wallet/network."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

HELPER = Path(__file__).resolve().parents[2] / 'scripts/publish-snapshot.mjs'


AT = '2026-09-30T12:00:00.000Z'
STATS = dict(schemaVersion=2, network='base', tollsCollected=3, revenueUsdc=0.03,
             uniquePayers=2, externalPayers=1, externalTolls=2, externalRevenueUsdc=0.02,
             firstTollAt=AT, lastTollAt=AT, at=AT)
SCOUT = dict(date='2026-09-30', at=AT, source='scout', params=dict(minLiquidity=15000, pools=4),
             summary=dict(found=1, checked=1, unchecked=0, highRisk=0, caution=0,
                          insufficientData=0, clear=1),
             pools=[dict(name='Sample', pool='0x' + 'a' * 64, token='0x' + 'b' * 40,
                         createdAt=AT, priceUsd=1, volume24hUsd=2, liquidityUsd=20000,
                         safety=dict(verdict='clear', failed=[], warnings=[], unchecked=[]))])


def snapshot(kind):
    return json.dumps(STATS if kind == 'stats' else SCOUT) + '\n'


class SnapshotPublishTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='agenttoll-publish-test-')
        self.root = Path(self.temporary.name)
        self.origin = self.root / 'origin.git'
        self.origin.mkdir()
        self.git(self.origin, 'init', '--bare', '--initial-branch=main')
        self.author = self.root / 'author'
        self.git(self.root, 'clone', str(self.origin), str(self.author))
        self.write(self.author, 'README.md', 'Initial\n')
        self.write(self.author, 'data/stats.json', '{"block":1}\n')
        self.write(self.author, 'data/scout/2026-09-29.json', '{"date":"2026-09-29"}\n')
        self.write(self.author, 'data/scout/index.json', '{"dates":["2026-09-29"]}\n')
        self.commit(self.author, 'initial')
        self.git(self.author, 'push', 'origin', 'main')
        self.job = self.root / 'job'
        self.git(self.root, 'clone', str(self.origin), str(self.job))
        self.artifact = self.root / 'capture'
        self.env = {**os.environ, 'GITHUB_ACTIONS': 'false'}

    def tearDown(self):
        self.temporary.cleanup()

    def git(self, cwd, *args):
        return subprocess.check_output(['git', '-C', str(cwd), '-c', 'user.name=Test',
                                        '-c', 'user.email=test@example.invalid', *args], stderr=subprocess.DEVNULL)

    def write(self, cwd, name, value):
        target = cwd / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(value, encoding='utf-8', newline='\n')

    def commit(self, cwd, message):
        self.git(cwd, 'add', '.')
        self.git(cwd, 'commit', '-m', message)

    def helper(self, *args, check=True):
        result = subprocess.run(['node', str(HELPER), *args], cwd=self.job, env=self.env,
                                capture_output=True, text=True, timeout=20)
        if check:
            self.assertEqual(result.returncode, 0, result.stderr)
        return result

    def capture(self, kind):
        self.helper('--capture', kind, '--artifact-dir', str(self.artifact))
        return json.loads((self.artifact / 'capture.json').read_text())

    def remote(self, name):
        return self.git(self.origin, 'show', 'main:' + name).decode()

    def rejection_hook(self, reject_count):
        count = self.root / 'push-count'
        hook = self.origin / 'hooks/pre-receive'
        hook.write_text('#!/bin/sh\n'
                        f'printf x >> "{count}"\n'
                        f'if [ "$(wc -c < "{count}")" -le {reject_count} ]; then exit 1; fi\n'
                        'exit 0\n', encoding='utf-8', newline='\n')
        hook.chmod(0o755)
        return count

    def test_scout_rebases_saved_capture_and_rebuilds_index_without_overwriting(self):
        filename = 'data/scout/2026-09-30.json'
        captured = snapshot('scout')
        self.write(self.job, filename, captured)
        self.write(self.job, '.env.production', 'SECRET=excluded\n')
        self.capture('scout')
        original_head = self.git(self.job, 'rev-parse', 'HEAD')
        # Other main changes and a separate dated snapshot arrive after checkout.
        self.write(self.author, 'README.md', 'Main advanced\n')
        self.write(self.author, 'data/scout/2026-09-28.json', '{"date":"2026-09-28"}\n')
        self.commit(self.author, 'main advanced')
        self.git(self.author, 'push', 'origin', 'main')
        count = self.rejection_hook(1)
        self.helper('--publish', str(self.artifact))
        self.assertEqual(count.read_text(), 'xx')
        self.assertEqual(self.remote(filename), captured)
        self.assertEqual(self.remote('README.md'), 'Main advanced\n')
        self.assertEqual(json.loads(self.remote('data/scout/index.json'))['dates'],
                         ['2026-09-28', '2026-09-29', '2026-09-30'])
        self.assertEqual((self.artifact / filename).read_text(), captured)
        self.assertEqual((self.job / filename).read_text(), captured)
        self.assertEqual(self.git(self.job, 'rev-parse', 'HEAD'), original_head)
        self.assertFalse((self.artifact / '.env.production').exists())
        self.assertNotIn('SECRET', (self.artifact / 'capture.json').read_text())

    def test_stats_publishes_on_current_main_and_preserves_capture(self):
        captured = snapshot('stats')
        self.write(self.job, 'data/stats.json', captured)
        self.capture('stats')
        self.write(self.author, 'README.md', 'Concurrent source change\n')
        self.commit(self.author, 'new source')
        self.git(self.author, 'push', 'origin', 'main')
        # A runner's inherited identity must never become the public bot identity.
        self.env.update(GIT_AUTHOR_NAME='Inherited Author',
                        GIT_AUTHOR_EMAIL='author@example.invalid',
                        GIT_COMMITTER_NAME='Inherited Committer',
                        GIT_COMMITTER_EMAIL='committer@example.invalid')
        self.helper('--publish', str(self.artifact))
        self.assertEqual(self.remote('data/stats.json'), captured)
        identity = self.git(self.origin, 'log', '-1', '--format=%an%n%ae%n%cn%n%ce', 'main').decode().splitlines()
        self.assertEqual(identity, ['github-actions[bot]',
                                   '41898282+github-actions[bot]@users.noreply.github.com',
                                   'github-actions[bot]',
                                   '41898282+github-actions[bot]@users.noreply.github.com'])
        self.assertEqual(self.remote('README.md'), 'Concurrent source change\n')
        self.assertEqual((self.artifact / 'data/stats.json').read_text(), captured)

    def test_conflicting_same_path_is_never_overwritten_for_both_kinds(self):
        for kind, filename in [('scout', 'data/scout/2026-09-30.json'), ('stats', 'data/stats.json')]:
            with self.subTest(kind=kind):
                self.artifact = self.root / ('capture-' + kind)
                self.write(self.job, filename, snapshot(kind))
                self.capture(kind)
                self.write(self.author, filename, '{"capture":"remote"}\n')
                self.commit(self.author, 'conflicting ' + kind)
                self.git(self.author, 'push', 'origin', 'main')
                result = self.helper('--publish', str(self.artifact), check=False)
                self.assertEqual(result.returncode, 1)
                self.assertIn('changed independently', result.stderr)
                self.assertEqual(self.remote(filename), '{"capture":"remote"}\n')
                self.assertEqual((self.artifact / filename).read_text(), snapshot(kind))

    def test_three_failed_pushes_leave_original_capture_for_recovery(self):
        filename = 'data/scout/2026-09-30.json'
        self.write(self.job, filename, snapshot('scout'))
        self.capture('scout')
        count = self.rejection_hook(3)
        result = self.helper('--publish', str(self.artifact), check=False)
        self.assertEqual(result.returncode, 1)
        self.assertIn('three attempts', result.stderr)
        self.assertEqual(count.read_text(), 'xxx')
        self.assertTrue((self.artifact / filename).exists())
        self.assertFalse(any((self.root / 'capture').glob('**/node_modules')))
        self.assertEqual(self.git(self.job, 'worktree', 'list').decode().count('\n'), 1)

    def test_identical_remote_capture_succeeds_without_replacement(self):
        filename = 'data/scout/2026-09-30.json'
        captured = snapshot('scout')
        self.write(self.job, filename, captured)
        self.capture('scout')
        self.write(self.author, filename, captured)
        self.commit(self.author, 'same capture already published')
        self.git(self.author, 'push', 'origin', 'main')
        self.helper('--publish', str(self.artifact))
        self.assertEqual(self.remote(filename), captured)
        self.assertEqual(json.loads(self.remote('data/scout/index.json'))['dates'],
                         ['2026-09-29', '2026-09-30'])
        self.assertIn('already published', self.helper('--publish', str(self.artifact)).stdout)

    def test_existing_capture_cannot_be_overwritten(self):
        filename = 'data/scout/2026-09-30.json'
        self.write(self.job, filename, snapshot('scout'))
        self.capture('scout')
        self.write(self.job, filename, '{}\n')
        result = self.helper('--capture', 'scout', '--artifact-dir', str(self.artifact), check=False)
        self.assertEqual(result.returncode, 1)
        self.assertIn('Refusing to overwrite', result.stderr)
        self.assertEqual((self.artifact / filename).read_text(), snapshot('scout'))

    def test_private_data_rejected_before_any_artifact_write(self):
        self.write(self.job, 'data/scout/2026-09-30.json', snapshot('scout'))
        pool = SCOUT['pools'][0]
        address = '0x' + 'd' * 40
        for kind, filename, cases in [
            ('scout', 'data/scout/2026-10-01.json', [
                (dict(SCOUT, settlement=None), 'scout has an unknown field'),
                (dict(SCOUT, payer=address), 'scout has an unknown field'),
                (dict(SCOUT, pools=[dict(pool, safety=dict(pool['safety'], requestId='private'))]),
                 'scout.pools[0].safety has an unknown field'),
                (dict(SCOUT, pools=[pool, dict(pool, name=address)]), 'scout.pools[1].name'),
                (dict(SCOUT, pools=[dict(pool, safety=dict(pool['safety'], warnings=['deployer', address]))]),
                 'scout.pools[0].safety.warnings[1]'),
            ]),
            ('stats', 'data/stats.json', [
                (dict(STATS, payTo=address), 'stats has an unknown field'),
                (dict(STATS, payers={address: {}}), 'stats has an unknown field'),
                (dict(STATS, **{address: 1}), 'stats has an unknown field'),
                (dict(STATS, block=1), 'stats has an unknown field'),
                (dict(STATS, schemaVersion=1), 'stats.schemaVersion'), (dict(STATS, at=address), 'stats.at'),
                (dict(STATS, externalRevenueUsdc={'payer': address}), 'stats.externalRevenueUsdc'),
                ({k: v for k, v in STATS.items() if k != 'externalPayers'}, 'stats.externalPayers'),
            ]),
        ]:
            # The message names the schema's own field, never the refused key or value.
            for number, (case, refused) in enumerate(cases):
                with self.subTest(kind=kind, case=number):
                    self.write(self.job, filename, json.dumps(case))
                    result = self.helper('--capture', kind, '--artifact-dir', str(self.artifact), check=False)
                    self.assertEqual(result.returncode, 1)
                    self.assertEqual(result.stderr.strip(), 'Unsafe snapshot schema: ' + refused)
                    self.assertFalse(self.artifact.exists())

    def test_invalid_and_duplicate_json_fail_without_echoing_input(self):
        for raw in ['{"private": broken', '{"\\u0061t":"private",' + snapshot('stats')[1:]]:
            self.write(self.job, 'data/stats.json', raw)
            result = self.helper('--capture', 'stats', '--artifact-dir', str(self.artifact), check=False)
            self.assertEqual(result.returncode, 1)
            self.assertEqual(result.stderr.strip(), 'Invalid snapshot JSON')
            self.assertFalse(self.artifact.exists())

    def test_publish_revalidates_even_with_matching_digest(self):
        for kind, filename, unsafe in [
            ('scout', 'data/scout/2026-09-30.json', dict(SCOUT, settlement='private')),
            ('stats', 'data/stats.json', dict(STATS, payers={})),
        ]:
            with self.subTest(kind=kind):
                self.artifact = self.root / ('capture-' + kind)
                self.write(self.job, filename, snapshot(kind))
                manifest = self.capture(kind)
                payload = json.dumps(unsafe).encode()
                (self.artifact / filename).write_bytes(payload)
                manifest['files'][0]['sha256'] = hashlib.sha256(payload).hexdigest()
                self.write(self.artifact, 'capture.json', json.dumps(manifest))
                result = self.helper('--publish', str(self.artifact), check=False)
                self.assertEqual(result.returncode, 1)
                self.assertEqual(result.stderr.strip(), f'Unsafe snapshot schema: {kind} has an unknown field')


if __name__ == '__main__':
    unittest.main()

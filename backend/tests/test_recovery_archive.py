"""Synthetic, offline archive tests. Run directly to avoid DB conftest fixtures.

    python -m unittest backend.tests.test_recovery_archive
"""
import contextlib
import copy
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
from urllib.parse import parse_qs

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from scripts import recovery_archive as archive

PASSPHRASE = 'synthetic-archive-passphrase-only-for-tests-' * 2
REQUEST_TOKEN = 'synthetic-actions-request-token'
OIDC_TOKEN = 'synthetic.oidc.signature-for-offline-tests'
ENDPOINT = 'https://runner.actions.githubusercontent.com/token?api-version=2.0&audience=old'
ENVIRONMENT = dict(zip(archive.ENVIRONMENT_KEYS, (PASSPHRASE, ENDPOINT, REQUEST_TOKEN)))


def projection():
    record = {'id': 'record-1', '_key': 'doi:10.1000/synthetic', 'title': 'Synthetic perturbation study',
              'content_text': 'Synthetic source text, kept intact for reconstruction.',
              'canonical_url': 'https://source.example/study', 'source_id': 'source-1',
              'registry_key': 'synthetic-feed', 'company_slug': 'synthetic-company'}
    return [
        ['record', 'record-1', record],
        ['alternate', 'alternate-1', {**record, 'id': 'alternate-1'}],
        ['poll', 'source-1', {'id': 'source-1', 'adapter': 'rss', 'config': {'cloud_runtime_enabled': True}, 'company_slug': 'synthetic-company'}],
        ['channel', 'channel-1', {'id': 'channel-1', 'adapter': 'youtube_websub', 'config': {'lease_until': '2026-12-27T00:00:00Z'}}],
        ['source', 'source-1', {'id': 'source-1', 'name': 'Synthetic source', 'registry_key': 'synthetic-feed', 'company_slug': 'synthetic-company'}],
        ['source', 'channel-1', {'id': 'channel-1', 'name': 'Synthetic channel', 'registry_key': 'synthetic-channel'}],
        ['overview', 'all', {'records': 1, 'all_records': 2}],
        ['company', 'synthetic-company', {'id': 'company-1', 'slug': 'synthetic-company', 'name_en': 'Synthetic company'}],
        ['event', 'event-1', {'id': 'event-1', 'title': 'Synthetic event'}],
        ['graph', 'all', {'nodes': [], 'edges': []}],
        ['digest', '2026-12-26', {'digest_date': '2026-12-26', 'record_ids': ['record-1', 'withdrawn-record'], 'total_records': 2}],
        ['review', '2026-12-26', {'day': '2026-12-26', 'mode': 'cron', 'status': 'ok'}],
    ]


def counts(items):
    result = dict.fromkeys(archive.KINDS, 0)
    for kind, _, _ in items:
        result[kind] += 1
    return result


def page(items, all_items=None, *, next_offset=None, revision='synthetic-revision', **extra):
    return {'revision': revision, 'counts': counts(all_items if all_items is not None else items),
            'snapshot_at': '2026-12-26T02:00:00Z', 'items': items, 'next': next_offset, **extra}


def client_for(pages, calls=None):
    calls = [] if calls is None else calls
    def handler(request):
        calls.append(request)
        if request.url.host.endswith('.actions.githubusercontent.com'):
            return httpx.Response(200, json={'value': OIDC_TOKEN})
        if request.url.host != 'bioai-rizhi.pages.dev' or request.url.path != '/internal/recovery/archive':
            raise AssertionError('A request escaped the fixed offline archive origin')
        offset = int(request.url.params['offset'])
        value = pages(offset) if callable(pages) else pages[offset]
        if isinstance(value, BaseException):
            raise value
        return value if isinstance(value, httpx.Response) else httpx.Response(200, json=value)
    return httpx.Client(transport=httpx.MockTransport(handler), follow_redirects=True, trust_env=False)


def synthetic_seal(plaintext, encrypted, temporary, passphrase, expected, secrets=()):
    # Real GPG gets its own end-to-end test below. Retry tests avoid a subprocess.
    Path(encrypted).write_bytes(b'synthetic encrypted bytes')
    return archive.file_sha256(plaintext)


class RecoveryArchiveTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='bioai-archive-unit-')
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)

    def download(self, items=None, pages=None):
        items = projection() if items is None else items
        client = client_for({0: page(items)} if pages is None else pages)
        self.addCleanup(client.close)
        destination = self.root / 'projection.json'
        evidence = archive.download_projection(client, OIDC_TOKEN, destination, (PASSPHRASE, REQUEST_TOKEN, OIDC_TOKEN))
        return evidence, json.loads(destination.read_text())

    def test_fixed_get_origin_oidc_audience_and_pagination_preserve_complete_projection(self):
        items, calls = projection(), []
        client = client_for({0: page(items[:5], items, next_offset=5), 5: page(items[5:], items)}, calls)
        self.addCleanup(client.close)
        token = archive.oidc_token(client, ENDPOINT, REQUEST_TOKEN)
        evidence = archive.download_projection(client, token, self.root / 'projection.json', (REQUEST_TOKEN, token, PASSPHRASE))
        self.assertEqual(json.loads((self.root / 'projection.json').read_text()), items)
        self.assertEqual(evidence['counts'], counts(items))
        self.assertEqual([request.method for request in calls], ['GET', 'GET', 'GET'])
        self.assertEqual(parse_qs(calls[0].url.query.decode())['audience'], [archive.AUDIENCE])
        self.assertEqual(calls[0].headers['authorization'], 'Bearer ' + REQUEST_TOKEN)
        self.assertTrue(all(request.headers['authorization'] == 'Bearer ' + OIDC_TOKEN for request in calls[1:]))
        self.assertEqual([str(request.url) for request in calls[1:]], [archive.ARCHIVE_URL + '?offset=0', archive.ARCHIVE_URL + '?offset=5'])
        self.assertEqual(evidence['snapshot_at'], '2026-12-26T02:00:00+00:00')
        self.assertEqual(len(evidence['revision_sha256']), 64)

    def test_oidc_endpoint_and_all_redirects_fail_closed(self):
        for endpoint in ('http://runner.actions.githubusercontent.com/token', 'https://actions.githubusercontent.com.evil.test/token',
                         'https://evil.test/token', 'https://user:password@runner.actions.githubusercontent.com/token',
                         'https://runner.actions.githubusercontent.com:8443/token', 'https://runner.actions.githubusercontent.com/token#fragment'):
            with self.subTest(endpoint=endpoint), self.assertRaises(archive.ArchiveError):
                archive.oidc_url(endpoint)
        calls = []
        def redirect(request):
            calls.append(request)
            return httpx.Response(302, headers={'location': 'https://evil.test/steal'})
        with httpx.Client(transport=httpx.MockTransport(redirect), follow_redirects=True) as client:
            with self.assertRaises(archive.ArchiveError):
                archive.oidc_token(client, ENDPOINT, REQUEST_TOKEN)
        self.assertEqual(len(calls), 1)
        calls.clear()
        with client_for({0: httpx.Response(307, headers={'location': 'https://evil.test/steal'})}, calls) as client:
            with self.assertRaises(archive.ArchiveError):
                archive.download_projection(client, OIDC_TOKEN, self.root / 'redirect.json')
        self.assertEqual(len(calls), 1)

    def test_identity_duplicates_count_mismatches_and_broken_source_company_links_are_rejected(self):
        cases = []
        items = projection(); items.append(copy.deepcopy(items[0])); cases.append(items)
        items = projection(); other = copy.deepcopy(items[0]); other[1] = other[2]['id'] = 'record-2'; items.append(other); cases.append(items)
        items = projection(); items[0][2]['source_id'] = 'missing-source'; cases.append(items)
        items = projection(); items[0][2]['registry_key'] = 'missing-registry'; cases.append(items)
        items = projection(); items[0][2]['company_slug'] = 'missing-company'; cases.append(items)
        items = projection(); items[2][1] = items[2][2]['id'] = 'missing-poll-source'; cases.append(items)
        items = projection(); items[0][2].pop('_key'); cases.append(items)
        items = projection(); items[0][2].pop('content_text'); cases.append(items)
        items = projection(); items[0][2]['id'] = 'different-id'; cases.append(items)
        for position, items in enumerate(cases):
            with self.subTest(case=position), client_for({0: page(items)}) as client, self.assertRaises(archive.ArchiveError):
                archive.download_projection(client, OIDC_TOKEN, self.root / ('invalid-' + str(position) + '.json'))
        items = projection(); value = page(items); value['counts']['record'] += 1
        with client_for({0: value}) as client, self.assertRaisesRegex(archive.ArchiveError, 'count_mismatch'):
            archive.download_projection(client, OIDC_TOKEN, self.root / 'counts.json')

    def test_non_automatic_sources_can_have_no_registry_key_but_record_references_remain_required(self):
        items = projection()
        for identifier, registry in [('candidate-1', None), ('candidate-2', '')]:
            items.append(['source', identifier, {'id': identifier, 'name': 'Unconfigured candidate', 'registry_key': registry}])
        evidence, restored = self.download(items)
        self.assertEqual(evidence['counts']['source'], 4)
        self.assertEqual(restored, items)

    def test_unknown_kinds_invalid_counts_dates_and_cursors_are_not_accepted(self):
        items = projection()
        variants = []
        value = page(items); value['items'].append(['usage_web_events', 'private', {}]); variants.append(value)
        for next_offset in (0, -1, True, 1.5, 'https://evil.test'):
            variants.append(page(projection(), next_offset=next_offset))
        value = page(projection()); value['counts']['record'] = True; variants.append(value)
        value = page(projection()); value['counts']['record'] = -1; variants.append(value)
        value = page(projection()); value['counts']['unexpected'] = 1; variants.append(value)
        value = page(projection()); value['snapshot_at'] = '2026-12-26'; variants.append(value)
        value = page(projection()); value.pop('next'); variants.append(value)
        for position, value in enumerate(variants):
            with self.subTest(case=position), client_for({0: value}) as client, self.assertRaises(archive.ArchiveError):
                archive.download_projection(client, OIDC_TOKEN, self.root / ('protocol-' + str(position) + '.json'))

    def test_secret_fields_credentials_and_connection_strings_never_reach_an_archive(self):
        mutations = [
            lambda row: row[2]['config'].update(websub_secret='synthetic key'),
            lambda row: row[2]['config'].update(clientSecret='synthetic key'),
            lambda row: row[2]['config'].update(database_url='postgresql://synthetic:password@db.example/app'),
            lambda row: row[2]['config'].update(last_error='host=db.example user=synthetic password=fake'),
            lambda row: row[2]['config'].update(note=OIDC_TOKEN),
            lambda row: row[2]['config'].update(note=PASSPHRASE),
            lambda row: row[2]['config'].update(note='-----BEGIN PRIVATE KEY-----'),
        ]
        for position, mutate in enumerate(mutations):
            items = projection(); mutate(items[2])
            with self.subTest(case=position), client_for({0: page(items)}) as client, self.assertRaises(archive.ArchiveError):
                archive.download_projection(client, OIDC_TOKEN, self.root / ('secret-' + str(position) + '.json'), (PASSPHRASE, REQUEST_TOKEN, OIDC_TOKEN))

    def test_revision_drift_and_temporary_timeouts_restart_from_zero_with_fresh_oidc(self):
        for scenario in ('revision', 'timeout'):
            calls, rounds = [], {'number': 0}
            items = projection()
            def serve(offset):
                if offset == 0:
                    rounds['number'] += 1
                    return page(items[:5], items, next_offset=5, revision='revision-' + str(rounds['number']))
                if rounds['number'] == 1:
                    if scenario == 'timeout':
                        return httpx.ReadTimeout('synthetic timeout containing ' + OIDC_TOKEN)
                    return page(items[5:], items, revision='different-revision')
                return page(items[5:], items, revision='revision-' + str(rounds['number']))
            with self.subTest(scenario=scenario), client_for(serve, calls) as client, mock.patch.object(archive, 'encrypt_and_verify', side_effect=synthetic_seal):
                result = archive.archive(self.root / scenario, environment=ENVIRONMENT, client=client)
            self.assertEqual(result['projection_restore_validation'], 'passed')
            self.assertEqual([int(request.url.params['offset']) for request in calls if request.url.host == 'bioai-rizhi.pages.dev'], [0, 5, 0, 5])
            self.assertEqual(sum(request.url.host.endswith('.actions.githubusercontent.com') for request in calls), 2)

    def test_three_unstable_exports_fail_without_partial_output_or_sensitive_logs(self):
        items, calls = projection(), []
        def unstable(offset):
            return page(items[:5], items, next_offset=5, revision='start') if offset == 0 else page(items[5:], items, revision='changed')
        output = self.root / 'unstable'
        with client_for(unstable, calls) as client, self.assertRaisesRegex(archive.ArchiveError, 'retry_exhausted'):
            archive.archive(output, environment=ENVIRONMENT, client=client)
        self.assertEqual(len([request for request in calls if request.url.host == 'bioai-rizhi.pages.dev']), 6)
        self.assertEqual(list(output.iterdir()), [])
        stdout, stderr = io.StringIO(), io.StringIO()
        with mock.patch.object(archive, 'archive', side_effect=RuntimeError('PRIVATE ' + OIDC_TOKEN + PASSPHRASE)), contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            self.assertEqual(archive.main(['--output', str(output)]), 1)
        self.assertEqual(stdout.getvalue(), '')
        self.assertNotIn(OIDC_TOKEN, stderr.getvalue()); self.assertNotIn(PASSPHRASE, stderr.getvalue())

    def test_failed_encryption_keeps_prior_artifacts_and_new_outputs_empty(self):
        output = self.root / 'failed'
        def fail_encrypt(*args, **kwargs):
            Path(args[1]).write_bytes(b'partial ciphertext')
            raise archive.ArchiveError('encryption_round_trip_failed')
        with client_for({0: page(projection())}) as client, mock.patch.object(archive, 'encrypt_and_verify', side_effect=fail_encrypt), self.assertRaises(archive.ArchiveError):
            archive.archive(output, environment=ENVIRONMENT, client=client)
        self.assertEqual(list(output.iterdir()), [])
        (output / 'bioai-projection.json.gpg').write_bytes(b'previous encrypted backup')
        calls = []
        with client_for({0: page(projection())}, calls) as client, self.assertRaisesRegex(archive.ArchiveError, 'already_exists'):
            archive.archive(output, environment=ENVIRONMENT, client=client)
        self.assertEqual((output / 'bioai-projection.json.gpg').read_bytes(), b'previous encrypted backup')
        self.assertEqual(calls, [])

    def test_only_three_environment_values_are_read_and_manifest_discloses_projection_limits(self):
        class Environment(dict):
            def get(self, key, default=None):
                accesses.append(key)
                return super().get(key, default)
        accesses, calls = [], []
        environment = Environment({**ENVIRONMENT, 'DATABASE_URL': 'must never read this'})
        with client_for({0: page(projection())}, calls) as client, mock.patch.object(archive, 'encrypt_and_verify', side_effect=synthetic_seal):
            result = archive.archive(self.root / 'safe', environment=environment, client=client)
        self.assertEqual(accesses, list(archive.ENVIRONMENT_KEYS))
        self.assertFalse(result['postgresql_full_backup'])
        self.assertIn('historical usage and MCP analytics', result['excludes'])
        self.assertEqual(set(path.name for path in (self.root / 'safe').iterdir()), {'bioai-projection.json.gpg', 'manifest.json'})
        manifest = (self.root / 'safe' / 'manifest.json').read_text()
        for secret in (PASSPHRASE, REQUEST_TOKEN, OIDC_TOKEN, ENDPOINT, 'must never read this', 'Synthetic source text'):
            self.assertNotIn(secret, manifest)

    def test_real_gpg_round_trip_keeps_only_ciphertext_and_safe_manifest(self):
        try:
            binary = archive.gpg_binary()
        except archive.ArchiveError:
            self.skipTest('GnuPG is not installed locally')
        output, environment = self.root / 'encrypted', dict(ENVIRONMENT)
        with client_for({0: page(projection())}) as client:
            result = archive.archive(output, environment=environment, client=client)
        self.assertEqual(result['projection_restore_validation'], 'passed')
        self.assertEqual(result['ciphertext_sha256'], archive.file_sha256(output / 'bioai-projection.json.gpg'))
        self.assertEqual(set(path.name for path in output.iterdir()), {'bioai-projection.json.gpg', 'manifest.json'})
        home = self.root / 'test-gnupg'; home.mkdir(mode=0o700)
        restored = subprocess.run([binary, '--no-options', '--batch', '--pinentry-mode', 'loopback', '--passphrase-fd', '0',
                                   '--decrypt', str(output / 'bioai-projection.json.gpg')], input=PASSPHRASE.encode(),
                                  env={'PATH': os.defpath, 'LANG': 'C', 'GNUPGHOME': str(home)}, stdout=subprocess.PIPE,
                                  stderr=subprocess.PIPE, timeout=180, check=True)
        self.assertEqual(json.loads(restored.stdout), projection())


if __name__ == '__main__':
    unittest.main()

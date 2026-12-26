#!/usr/bin/env python3
"""Archive the Cloudflare public recovery projection using GitHub's short-lived OIDC.

This is not a PostgreSQL backup. Plaintext exists only in a private temporary
directory; the output contains an encrypted projection and a sanitized manifest.
"""
import argparse
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import tempfile
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

import httpx

KINDS = ('record', 'alternate', 'poll', 'channel', 'source', 'overview', 'company',
         'event', 'graph', 'digest', 'review')
AUDIENCE = 'bioai-recovery-export'
ARCHIVE_URL = 'https://bioai-rizhi.pages.dev/internal/recovery/archive'
ENVIRONMENT_KEYS = ('BACKUP_PASSPHRASE', 'ACTIONS_ID_TOKEN_REQUEST_URL',
                    'ACTIONS_ID_TOKEN_REQUEST_TOKEN')
MAX_PAGE_BYTES = 64 * 1024 * 1024
MAX_ARCHIVE_BYTES = 512 * 1024 * 1024
MAX_ITEMS = 1_000_000
MAX_PAGES = 10_000
SECRET_KEY = re.compile(r'(?:^|_)(?:secret|password|passphrase|token|api_key|apikey|private_key|'
                        r'authorization|database_url|database_uri|connection_string|dsn)(?:_|$)', re.I)
DATABASE_URI = re.compile(r'\b(?:postgres(?:ql)?|mysql|mariadb|mssql|sqlserver|mongodb(?:\+srv)?|'
                          r'rediss?|sqlite)://|\b(?:host|dbname)\s*=.{0,500}\b(?:user|password|port)\s*=', re.I | re.S)
PRIVATE_KEY = re.compile(r'-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----')
BASIC_AUTH_URI = re.compile(r'\b[a-z][a-z0-9+.-]*://[^\s/@:]+:[^\s/@]+@', re.I)
TIMESTAMP = re.compile(r'^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$')


class ArchiveError(ValueError):
    """Only fixed, sanitized error codes may cross the CLI boundary."""


class RetryableArchiveError(ArchiveError):
    """A fresh OIDC token and a complete export restart may resolve this error."""


def _text(value, code='invalid_projection'):
    if not isinstance(value, str) or not value or value != value.strip() or any(ord(c) < 32 for c in value):
        raise ArchiveError(code)
    return value


def _timestamp(value):
    if not isinstance(value, str) or not TIMESTAMP.fullmatch(value):
        raise ArchiveError('invalid_snapshot_timestamp')
    try:
        return dt.datetime.fromisoformat(value.replace('Z', '+00:00')).astimezone(dt.timezone.utc).isoformat()
    except ValueError:
        raise ArchiveError('invalid_snapshot_timestamp') from None


def _public_value(value, secrets=(), depth=0):
    if depth > 64:
        raise ArchiveError('projection_depth_exceeded')
    if isinstance(value, dict):
        for key, child in value.items():
            normalized = re.sub(r'(?<=[a-z0-9])(?=[A-Z])', '_', key).replace('-', '_') if isinstance(key, str) else ''
            if not isinstance(key, str) or SECRET_KEY.search(normalized):
                raise ArchiveError('forbidden_secret_field')
            _public_value(child, secrets, depth + 1)
    elif isinstance(value, list):
        for child in value:
            _public_value(child, secrets, depth + 1)
    elif isinstance(value, str):
        if DATABASE_URI.search(value) or PRIVATE_KEY.search(value) or BASIC_AUTH_URI.search(value):
            raise ArchiveError('forbidden_connection_or_key')
        if any(secret and secret in value for secret in secrets):
            raise ArchiveError('credential_in_projection')
    elif value is not None and type(value) not in (bool, int, float):
        raise ArchiveError('invalid_projection_value')


def _pairs(pairs):
    value = {}
    for key, child in pairs:
        if key in value:
            raise ArchiveError('duplicate_json_field')
        value[key] = child
    return value


def _counts(value):
    if not isinstance(value, dict) or set(value) != set(KINDS):
        raise ArchiveError('invalid_projection_counts')
    if any(type(number) is not int or number < 0 for number in value.values()) or sum(value.values()) > MAX_ITEMS:
        raise ArchiveError('invalid_projection_counts')
    # These objects are essential to reconstruct the source/company/article desk.
    if any(value[kind] < 1 for kind in ('record', 'poll', 'source', 'company', 'overview')):
        raise ArchiveError('empty_core_projection')
    return {kind: value[kind] for kind in KINDS}


def oidc_url(value):
    try:
        url = urlsplit(_text(value, 'invalid_oidc_endpoint'))
        host = url.hostname or ''
        if (url.scheme != 'https' or not host.endswith('.actions.githubusercontent.com')
                or url.username or url.password or url.port not in (None, 443) or url.fragment):
            raise ArchiveError('invalid_oidc_endpoint')
        query = [(key, item) for key, item in parse_qsl(url.query, keep_blank_values=True) if key != 'audience']
        return urlunsplit((url.scheme, url.netloc, url.path, urlencode([*query, ('audience', AUDIENCE)]), ''))
    except (ValueError, TypeError):
        raise ArchiveError('invalid_oidc_endpoint') from None


def _json_get(client, url, bearer, limit):
    try:
        with client.stream('GET', url, headers={'Authorization': 'Bearer ' + bearer, 'Accept': 'application/json'},
                           follow_redirects=False) as response:
            if response.status_code in (408, 429, 500, 502, 503, 504):
                raise RetryableArchiveError('http_temporarily_unavailable')
            if response.status_code != 200:
                raise ArchiveError('http_request_rejected')
            length = response.headers.get('content-length')
            if length is not None and (not length.isdigit() or int(length) > limit):
                raise ArchiveError('response_limit_exceeded')
            chunks, size = [], 0
            for chunk in response.iter_bytes():
                size += len(chunk)
                if size > limit:
                    raise ArchiveError('response_limit_exceeded')
                chunks.append(chunk)
        value = json.loads(b''.join(chunks), object_pairs_hook=_pairs,
                           parse_constant=lambda _: (_ for _ in ()).throw(ArchiveError('invalid_json_number')))
        if not isinstance(value, dict):
            raise ArchiveError('invalid_json_document')
        return value, size
    except ArchiveError:
        raise
    except (httpx.TimeoutException, httpx.NetworkError):
        raise RetryableArchiveError('http_temporarily_unavailable') from None
    except Exception:
        # HTTP exceptions and response bodies can include request tokens or URLs.
        raise ArchiveError('http_or_json_failure') from None


def oidc_token(client, endpoint, request_token):
    _text(request_token, 'invalid_oidc_request_token')
    if any(character.isspace() for character in request_token):
        raise ArchiveError('invalid_oidc_request_token')
    value, _ = _json_get(client, oidc_url(endpoint), request_token, 1024 * 1024)
    token = _text(value.get('value'), 'invalid_oidc_response')
    if len(token) > 32768 or any(character.isspace() for character in token):
        raise ArchiveError('invalid_oidc_response')
    return token


class ProjectionIndex:
    """An isolated in-memory restore index; source text never enters SQLite files."""
    def __init__(self):
        self.db = sqlite3.connect(':memory:')
        self.db.execute('CREATE TABLE objects(kind TEXT,id TEXT,identity TEXT,registry_key TEXT,object_id TEXT,PRIMARY KEY(kind,id))')
        self.db.execute("CREATE UNIQUE INDEX record_identity ON objects(identity) WHERE kind='record'")
        self.db.execute("CREATE UNIQUE INDEX source_registry ON objects(registry_key) WHERE kind='source'")
        self.db.execute("CREATE UNIQUE INDEX company_identity ON objects(object_id) WHERE kind='company' AND object_id IS NOT NULL")
        self.db.execute('CREATE TABLE refs(target_kind TEXT,target TEXT)')

    def close(self):
        self.db.close()

    def _ref(self, kind, value):
        if value is not None:
            self.db.execute('INSERT INTO refs VALUES(?,?)', (kind, _text(value)))

    def add(self, item, secrets=()):
        if not isinstance(item, list) or len(item) != 3:
            raise ArchiveError('invalid_projection_item')
        kind, identifier, payload = item
        if kind not in KINDS or not isinstance(payload, dict):
            raise ArchiveError('invalid_projection_kind_or_object')
        _text(identifier)
        _public_value(item, secrets)
        identity, registry, object_id = None, None, None
        if kind in ('record', 'alternate', 'poll', 'channel', 'source') and payload.get('id') != identifier:
            raise ArchiveError('object_identity_mismatch')
        if kind == 'company':
            if payload.get('slug') != identifier:
                raise ArchiveError('company_identity_mismatch')
            object_id = payload.get('id')
            if object_id is not None:
                _text(object_id)
        if kind in ('record', 'alternate'):
            if not isinstance(payload.get('content_text'), str):
                raise ArchiveError('article_text_missing')
            _text(payload.get('title'))
            _text(payload.get('canonical_url'))
            if kind == 'record':
                identity = _text(payload.get('_key'), 'record_provenance_missing')
            registry = _text(payload.get('registry_key'), 'record_source_missing')
            self._ref('source_registry', registry)
            self._ref('source', payload.get('source_id', payload.get('_source_id')))
        if kind == 'source':
            registry = payload.get('registry_key')
            if registry in (None, ''):
                registry = None
            else:
                _text(registry, 'source_registry_invalid')
            _text(payload.get('name'))
        if kind in ('poll', 'channel'):
            self._ref('source', identifier)
            if not isinstance(payload.get('config'), dict):
                raise ArchiveError('source_config_missing')
        self._ref('company', payload.get('company_slug'))
        self._ref('company_id', payload.get('company_id'))
        try:
            self.db.execute('INSERT INTO objects VALUES(?,?,?,?,?)', (kind, identifier, identity, registry, object_id))
        except sqlite3.IntegrityError:
            raise ArchiveError('duplicate_object_or_record_identity') from None

    def verify(self, expected):
        actual = {kind: 0 for kind in KINDS}
        actual.update(dict(self.db.execute('SELECT kind,count(*) FROM objects GROUP BY kind')))
        if actual != expected:
            raise ArchiveError('projection_count_mismatch')
        missing = self.db.execute("""SELECT 1 FROM refs r WHERE NOT EXISTS (
          SELECT 1 FROM objects o WHERE
            (r.target_kind='source' AND o.kind='source' AND o.id=r.target) OR
            (r.target_kind='source_registry' AND o.kind='source' AND o.registry_key=r.target) OR
            (r.target_kind='company' AND o.kind='company' AND o.id=r.target) OR
            (r.target_kind='company_id' AND o.kind='company' AND o.object_id=r.target)) LIMIT 1""").fetchone()
        if missing:
            raise ArchiveError('projection_reference_missing')
        if not self.db.execute("SELECT 1 FROM objects WHERE kind='overview' AND id='all'").fetchone():
            raise ArchiveError('overview_missing')
        return actual


def download_projection(client, token, destination, secrets=()):
    index, offset, expected, revision, snapshot, total_bytes = ProjectionIndex(), 0, None, None, None, 0
    try:
        with Path(destination).open('x', encoding='utf-8') as stream:
            os.chmod(destination, 0o600)
            stream.write('[')
            written = 0
            for _ in range(MAX_PAGES):
                page, size = _json_get(client, ARCHIVE_URL + '?offset=' + str(offset), token, MAX_PAGE_BYTES)
                if not {'revision', 'counts', 'snapshot_at', 'items', 'next'}.issubset(page):
                    raise ArchiveError('invalid_projection_envelope')
                total_bytes += size
                if total_bytes > MAX_ARCHIVE_BYTES:
                    raise ArchiveError('archive_limit_exceeded')
                current_revision = _text(page.get('revision'), 'revision_missing')
                _public_value(current_revision, secrets)
                current_counts, current_snapshot = _counts(page.get('counts')), _timestamp(page.get('snapshot_at'))
                if expected is None:
                    expected, revision, snapshot = current_counts, current_revision, current_snapshot
                elif (current_counts, current_revision, current_snapshot) != (expected, revision, snapshot):
                    raise RetryableArchiveError('snapshot_changed_during_export')
                items = page.get('items')
                if not isinstance(items, list) or written + len(items) > MAX_ITEMS:
                    raise ArchiveError('invalid_projection_items')
                for item in items:
                    index.add(item, secrets)
                    stream.write((',' if written else '') + json.dumps(item, ensure_ascii=False, separators=(',', ':'), allow_nan=False))
                    written += 1
                next_offset = page.get('next')
                if next_offset is None:
                    stream.write(']\n')
                    index.verify(expected)
                    return {'counts': expected, 'revision_sha256': hashlib.sha256(revision.encode()).hexdigest(), 'snapshot_at': snapshot}
                if type(next_offset) is not int or next_offset <= offset or next_offset > MAX_ITEMS or not items:
                    raise ArchiveError('invalid_next_offset')
                offset = next_offset
            raise ArchiveError('page_limit_exceeded')
    finally:
        index.close()


def file_sha256(path):
    digest = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def gpg_binary():
    for path in ('/usr/bin/gpg', '/opt/homebrew/bin/gpg', '/usr/local/bin/gpg'):
        if Path(path).is_file() and os.access(path, os.X_OK):
            return path
    raise ArchiveError('gpg_not_installed')


def encrypt_and_verify(plaintext, encrypted, temporary, passphrase, expected, secrets=()):
    temporary = Path(temporary)
    home = temporary / 'gnupg'
    home.mkdir(mode=0o700)
    environment = {'PATH': os.defpath, 'LANG': 'C', 'LC_ALL': 'C', 'GNUPGHOME': str(home)}
    gpg = [gpg_binary(), '--no-options', '--batch', '--yes', '--pinentry-mode', 'loopback', '--passphrase-fd', '0']
    decrypted = temporary / 'verified-projection.json'
    try:
        subprocess.run(gpg + ['--symmetric', '--cipher-algo', 'AES256', '--s2k-mode', '3', '--s2k-digest-algo', 'SHA512',
                              '--s2k-count', '65011712', '--output', str(encrypted), str(plaintext)],
                       input=passphrase.encode(), env=environment, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=True, timeout=180)
        subprocess.run(gpg + ['--decrypt', '--output', str(decrypted), str(encrypted)],
                       input=passphrase.encode(), env=environment, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=True, timeout=180)
    except Exception:
        raise ArchiveError('encryption_round_trip_failed') from None
    if file_sha256(plaintext) != file_sha256(decrypted):
        raise ArchiveError('encryption_checksum_mismatch')
    restored = ProjectionIndex()
    try:
        value = json.loads(decrypted.read_text(encoding='utf-8'), object_pairs_hook=_pairs)
        if not isinstance(value, list):
            raise ArchiveError('decrypted_projection_invalid')
        for item in value:
            restored.add(item, secrets)
        restored.verify(expected)
    finally:
        restored.close()
    return file_sha256(plaintext)


def archive(output, *, environment=None, client=None):
    environment = os.environ if environment is None else environment
    credentials = {key: environment.get(key, '') for key in ENVIRONMENT_KEYS}
    passphrase = credentials['BACKUP_PASSPHRASE']
    if not isinstance(passphrase, str) or len(passphrase) < 40 or '\n' in passphrase or '\r' in passphrase or '\x00' in passphrase:
        raise ArchiveError('invalid_backup_passphrase')
    endpoint, request_token = credentials['ACTIONS_ID_TOKEN_REQUEST_URL'], credentials['ACTIONS_ID_TOKEN_REQUEST_TOKEN']
    # Validate before any HTTP client can open a connection.
    oidc_url(endpoint)
    _text(request_token, 'invalid_oidc_request_token')
    out = Path(output)
    if out.is_symlink():
        raise ArchiveError('unsafe_output_path')
    out.mkdir(parents=True, exist_ok=True, mode=0o700)
    cipher, manifest_path = out / 'bioai-projection.json.gpg', out / 'manifest.json'
    if cipher.exists() or manifest_path.exists() or cipher.is_symlink() or manifest_path.is_symlink():
        raise ArchiveError('output_already_exists')
    owned_client = client is None
    if owned_client:
        client = httpx.Client(timeout=60, follow_redirects=False, trust_env=False)
    created = []
    try:
        with tempfile.TemporaryDirectory(prefix='bioai-recovery-archive-') as directory:
            temporary = Path(directory)
            plaintext, encrypted = temporary / 'projection.json', temporary / 'bioai-projection.json.gpg'
            secrets = [passphrase, request_token]
            for attempt in range(3):
                try:
                    token = oidc_token(client, endpoint, request_token)
                    secrets.append(token)
                    evidence = download_projection(client, token, plaintext, secrets)
                    break
                except RetryableArchiveError:
                    plaintext.unlink(missing_ok=True)
                    if attempt == 2:
                        raise ArchiveError('archive_export_retry_exhausted') from None
            projection_hash = encrypt_and_verify(plaintext, encrypted, temporary, passphrase, evidence['counts'], secrets)
            manifest = {
                'created_at': dt.datetime.now(dt.timezone.utc).isoformat(),
                'archive_type': 'cloudflare_recovery_projection', 'format_version': 1,
                'encryption': 'GnuPG AES256 symmetric with integrity protection',
                'ciphertext_sha256': file_sha256(encrypted), 'projection_sha256': projection_hash,
                'bytes': encrypted.stat().st_size, **evidence,
                'validation': 'encrypted_round_trip_and_in_memory_sqlite_identity_counts_and_source_company_references',
                'projection_restore_validation': 'passed', 'postgresql_full_backup': False,
                'excludes': ['PostgreSQL database and schema', 'historical usage and MCP analytics',
                             'scheduler work, host leases and runtime ticks', 'authentication keys and database connection strings'],
                'limits': 'Structural validation of the public recovery projection, not a full PostgreSQL restore or historical analytics archive.',
            }
            # Exclusive creation preserves any earlier artifact and makes failure
            # cleanup apply only to files this invocation actually created.
            with cipher.open('xb') as target, encrypted.open('rb') as source:
                created.append(cipher)
                os.chmod(cipher, 0o600)
                for chunk in iter(lambda: source.read(1024 * 1024), b''):
                    target.write(chunk)
            with manifest_path.open('x', encoding='utf-8') as target:
                created.append(manifest_path)
                target.write(json.dumps(manifest, ensure_ascii=False, indent=2) + '\n')
            return manifest
    except Exception:
        for path in reversed(created):
            path.unlink(missing_ok=True)
        raise
    finally:
        if owned_client:
            client.close()


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', required=True)
    args = parser.parse_args(argv)
    try:
        result = archive(args.output)
        print(json.dumps({'status': 'passed', 'archive_type': result['archive_type'], 'ciphertext_sha256': result['ciphertext_sha256']}))
        return 0
    except Exception:
        print('Recovery projection archive failed; no credentials or response details were logged.', file=sys.stderr)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())

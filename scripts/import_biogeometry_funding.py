#!/usr/bin/env python3
"""Pinned BioGeometry funding supplement; offline CLI, caller-owned DB transaction.

Requires the already verified biogeometry-official-rss source and its two saved
funding records. No source enablement, credential loading, fetching or commits.
"""
import argparse
import hashlib
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import scripts.import_funding_relations as funding

DEFAULT_MANIFEST = ROOT / 'docs/bootstrap/bioai_biogeometry_funding_v1.json'
MANIFEST_SHA256 = '50fbefa9252178ecd266f94fb46f80e085485a4347dedc96e0c91baad387d404'
VERSION = 'biogeometry-funding-2026-12-v1'
ACTOR = 'operator:agent-assisted-biogeometry-funding-review-2026-12'


def load_manifest(path=DEFAULT_MANIFEST):
    payload = Path(path).read_bytes()
    checksum = hashlib.sha256(payload).hexdigest()
    funding.required(len(payload) <= 80000 and checksum == MANIFEST_SHA256,
                     'Pinned BioGeometry funding manifest differs from reviewed version')
    data = funding._validate_manifest(json.loads(payload), VERSION, 2)
    funding.required(len(data['sources']) == len(data['rounds']) == 2 and
                     data['metadata']['relation_count'] == 12, 'Invalid BioGeometry financing coverage')
    return data, checksum


def import_relations(conn, path=DEFAULT_MANIFEST, actor=ACTOR):
    """Append two independently reviewed rounds; reuse exact names and aliases.

    Never commits. A repeat is a no-op even after an operator correction or
    withdrawal. Existing source, candidate, company and evidence gates apply.
    """
    data, checksum = load_manifest(path)
    return funding._import_reviewed(conn, data, checksum, DEFAULT_MANIFEST.name, VERSION, actor)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--manifest', type=Path, default=DEFAULT_MANIFEST)
    parser.add_argument('--capture-index', type=Path, help='Optional private source-capture index to check offline')
    args = parser.parse_args()
    data, checksum = load_manifest(args.manifest)
    result = {**funding.plan(data, checksum), 'version': VERSION}
    if args.capture_index:
        result['private_captures_verified'] = funding.verify_captures(data, args.capture_index)
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()

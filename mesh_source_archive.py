"""Immutable byte-for-byte original Seg snapshots, independent of mesh exports."""
import hashlib
import os
import uuid
from pathlib import Path


def archive_seg(source, root):
    source, root = Path(source), Path(root)
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    temporary = root / ('.' + uuid.uuid4().hex + '.tmp')
    digest = hashlib.sha256()
    try:
        with source.open('rb') as incoming, temporary.open('xb') as outgoing:
            temporary.chmod(0o600)
            before = os.fstat(incoming.fileno())
            for chunk in iter(lambda: incoming.read(2 * 1024 * 1024), b''):
                digest.update(chunk); outgoing.write(chunk)
            after = os.fstat(incoming.fileno())
        current = source.stat()
        signature = lambda stat: (stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)
        if signature(before) != signature(after) or signature(after) != signature(current):
            raise OSError('Original Seg changed during backup. Please reopen the editor.')
        suffix = source.suffix.lower()
        if suffix not in {'.ply', '.obj', '.glb', '.gltf', '.stl', '.off'}:
            raise ValueError('Unsupported raw mesh format')
        key = digest.hexdigest() + suffix
        destination = root / key
        # Content addressing deduplicates all users and never replaces a snapshot.
        try: os.link(temporary, destination)
        except FileExistsError: pass
        return {'key': key, 'sha256': digest.hexdigest(), 'name': source.name, 'bytes': before.st_size}
    finally:
        temporary.unlink(missing_ok=True)

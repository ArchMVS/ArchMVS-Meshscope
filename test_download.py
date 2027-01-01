"""Verify exact source delivery, range support, and registry restrictions."""
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import app as meshscope
from test_account_support import initialize_account, login_client


class SourceDownloadTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix="meshscope-download-test-")
        self.addCleanup(self.directory.cleanup)
        root = Path(self.directory.name)
        self.payload = b"ply\nformat binary_little_endian 1.0\nend_header\n\x00\xffsource-data"
        self.source = root / "artifact café mesh.ply"
        self.source.write_bytes(self.payload)
        self.registry = {
            "raw": {"kind": "raw", "path": str(self.source)},
            "post": {"kind": "post", "path": str(self.source)},
            "gt": {"kind": "gt", "path": str(self.source)},
            "image": {"kind": "image", "path": str(self.source)},
            "missing": {"kind": "raw", "path": str(root / "gone.ply")},
        }
        self.addCleanup(patch.stopall)
        patch.object(meshscope, "_assets", self.registry).start()
        patch.object(meshscope, "scan_sources", return_value={}).start()
        self.build = patch.object(meshscope, "build_cache", side_effect=AssertionError("must not build preview")).start()
        patch.object(meshscope, "REVIEW_DB_PATH", root / "accounts.sqlite3").start()
        initialize_account(meshscope)
        self.client = login_client(meshscope)

    def test_source_bytes_for_all_mesh_kinds(self):
        for kind in ("raw", "post", "gt"):
            with self.subTest(kind=kind):
                response = self.client.get(f"/api/assets/{kind}/download")
                self.addCleanup(response.close)
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.data, self.payload)
                self.assertEqual(response.headers["Content-Length"], str(len(self.payload)))
                self.assertTrue(response.headers["Content-Disposition"].startswith("attachment;"))
                self.assertIn("filename*=UTF-8''", response.headers["Content-Disposition"])
                self.assertEqual(response.headers["X-Content-Type-Options"], "nosniff")
        self.build.assert_not_called()

    def test_range_and_head(self):
        response = self.client.get("/api/assets/raw/download", headers={"Range": "bytes=4-15"})
        self.addCleanup(response.close)
        self.assertEqual(response.status_code, 206)
        self.assertEqual(response.data, self.payload[4:16])
        self.assertEqual(response.headers["Content-Range"], f"bytes 4-15/{len(self.payload)}")
        head = self.client.head("/api/assets/raw/download")
        self.addCleanup(head.close)
        self.assertEqual(head.status_code, 200)
        self.assertEqual(head.data, b"")
        self.assertEqual(head.headers["Content-Length"], str(len(self.payload)))

    def test_unknown_image_and_missing_files(self):
        for asset_id in ("unknown", "image", "missing"):
            with self.subTest(asset_id=asset_id):
                response = self.client.get(f"/api/assets/{asset_id}/download")
                self.assertEqual(response.status_code, 404)
                self.assertIn("error", response.json)

    def test_arbitrary_paths_are_not_downloadable(self):
        response = self.client.get("/api/assets/..%2F..%2Fetc%2Fpasswd/download")
        self.assertEqual(response.status_code, 404)

    def test_read_permission_error(self):
        with patch.object(meshscope, "send_file", side_effect=PermissionError):
            response = self.client.get("/api/assets/raw/download")
        self.assertEqual(response.status_code, 403)


if __name__ == "__main__":
    unittest.main(verbosity=2)

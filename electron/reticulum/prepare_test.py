"""Only Reticulum as it was looked through gets Hub's changes.

    python3 -m unittest electron/reticulum/prepare_test.py
"""

import contextlib
import hashlib
import io
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import prepare  # noqa: E402

PATCH = """Why it is there.

--- a/RNS/one.py
+++ b/RNS/one.py
@@ -1,3 +1,4 @@
 first
-second
+changed
+added
 third
--- /dev/null
+++ b/RNS/two.py
@@ -0,0 +1 @@
+new
"""


class PrepareTest(unittest.TestCase):
    def setUp(self):
        self.folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.wheel = self.folder / "rns-1-py3-none-any.whl"
        with zipfile.ZipFile(self.wheel, "w") as package:
            package.writestr("RNS/__init__.py", "")
            package.writestr("RNS/one.py", "first\nsecond\nthird\nlast\n")
        self.requirements, self.patch = self.folder / "requirements.txt", self.folder / "1.patch"
        self.requirements.write_text(f"rns==1 --hash=sha256:{hashlib.sha256(self.wheel.read_bytes()).hexdigest()}\n")
        self.patch.write_text(PATCH)
        self.enterContext(mock.patch.multiple(prepare, REQUIREMENTS=self.requirements, PATCHES=[self.patch]))
        self.made = self.folder / "made"

    def prepare(self):
        with contextlib.redirect_stdout(io.StringIO()):
            prepare.prepare(self.made, self.wheel)

    def is_ready(self):
        return "RNS" not in prepare.missing(self.made)

    def test_the_changes_are_in_it(self):
        self.assertFalse(self.is_ready())
        self.prepare()
        self.assertTrue(self.is_ready())
        self.assertEqual((self.made / "RNS/one.py").read_text(), "first\nchanged\nadded\nthird\nlast\n")
        self.assertEqual((self.made / "RNS/two.py").read_text(), "new\n")

    def test_another_package_is_refused(self):
        self.requirements.write_text(f"rns==1 --hash=sha256:{'0' * 64}\n")
        with self.assertRaisesRegex(SystemExit, "is not the package"):
            self.prepare()
        self.assertFalse(self.made.exists())

    def test_a_change_that_does_not_fit_is_refused(self):
        self.prepare()
        self.patch.write_text(PATCH.replace("-second", "-other"))
        with self.assertRaisesRegex(SystemExit, "RNS/one.py:2 is not what the patch expects"):
            self.prepare()
        self.assertEqual((self.made / "RNS/two.py").read_text(), "new\n", "what was there is gone")

    def test_with_other_changes_it_is_made_again(self):
        self.prepare()
        self.patch.write_text(PATCH.replace("+added", "+other"))
        self.assertFalse(self.is_ready())
        self.prepare()
        self.assertTrue(self.is_ready())
        self.assertIn("other", (self.made / "RNS/one.py").read_text())


if __name__ == "__main__":
    unittest.main()

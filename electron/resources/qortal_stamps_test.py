"""Hub's stamps are made by its helper program, and it asks nobody for one.

    python3 -m unittest qortal_stamps_test      (with Reticulum on PYTHONPATH)

The helper here is a small Python program that speaks like the real one, which has
tests of its own (native/private-transport/internal/stamps).
"""

import os
import runpy
import stat
import sys
import tempfile
import threading
import time
import types
import unittest
from pathlib import Path
from unittest import mock

import RNS
from RNS import Stamps
from RNS.Utilities import rnsd

import qortal_stamps

HELPER = '''#!%s
import base64, json, os, sys
sys.path[:0] = %r
import RNS
from RNS import Stamps
assert sys.argv[1:] == ["stamps"]
open(%r, "a").write("started\\n")
for line in sys.stdin:
    asked = json.loads(line)
    if "cancel" in asked:
        print(json.dumps({"id": asked["cancel"], "error": "cancelled"}), flush=True)
        continue
    kind = %r
    if kind == "ends":
        sys.exit()
    material, target = (base64.b64decode(asked[name]) for name in ("material", "target"))
    if kind == "waits" and asked["long"]:
        continue
    target = int.from_bytes(target, "big")
    answer = {"id": asked["id"]}
    if asked["kind"] == "link":
        (key, stamp), _, _ = Stamps._loop_key(material, target, lambda: False)
        answer["key"] = base64.b64encode(key).decode()
    else:
        stamp, _, _ = Stamps._loop_hash(material, target, asked["size"], lambda: False)
    if kind == "lies":
        stamp = bytes(len(stamp))
    answer["stamp"] = base64.b64encode(stamp).decode()
    print(json.dumps(answer), flush=True)
'''


@unittest.skipIf(os.name == "nt", "the helper of these tests starts with #!")
class StampsTest(unittest.TestCase):
    def setUp(self):
        self.folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.log = []
        kept = [(RNS.Transport, name) for name in (
            "STAMPS_ENFORCED", "LR_STAMPS_ENFORCED", "DESTINATION_VALUE", "enqueue_stamped_announce")]
        kept += [(Stamps, name) for name in ("job_linux", "job_linux_managed", "job_simple")]
        kept += [(RNS.Destination, "get_link_cost"), (qortal_stamps, "_is_set_up")]
        for place, name in kept:
            self.addCleanup(setattr, place, name, place.__dict__[name])
        # Small searches of Python's own, which count.
        self.own = []
        for name in ("job_linux", "job_linux_managed", "job_simple"):
            simple = Stamps.job_simple
            setattr(Stamps, name, lambda *a, _own=simple: self.own.append(a) or _own(*a))

    def set_up(self, kind="right"):
        path = self.folder / "helper"
        path.write_text(HELPER % (sys.executable, sys.path, str(self.folder / "starts"), kind))
        path.chmod(path.stat().st_mode | stat.S_IXUSR)
        qortal_stamps.set_up(RNS, helper=str(path), log=self.log.append)

    def starts(self):
        file = self.folder / "starts"
        return len(file.read_text().splitlines()) if file.exists() else 0

    def test_the_helper_makes_them(self):
        self.set_up()
        self.assertEqual(self.starts(), 0, "before anybody needs one")
        for cost in (0, 3.5, 8):
            material = os.urandom(90)
            stamp, value = Stamps.generate_stamp(material, cost, expand_rounds=0, size=14)
            self.assertEqual(len(stamp), 14)
            self.assertGreaterEqual(value, cost)
            self.assertTrue(Stamps.stamp_valid(stamp, cost, material))
        (key, public), value = Stamps.generate_stamped_key(b"a link", 4)
        self.assertGreaterEqual(value, 4)
        self.assertEqual(RNS.Cryptography.X25519PrivateKey.from_private_bytes(key).public_key().public_bytes(), public)
        self.assertEqual((self.starts(), self.own), (1, []))

    def test_a_long_search_holds_up_nobody_and_can_be_given_up(self):
        self.set_up("waits")
        done = []
        search = threading.Thread(
            target=lambda: done.append(Stamps.generate_stamp(b"long", 21, expand_rounds=0, size=14)))
        search.start()
        stamp, _ = Stamps.generate_stamp(b"short", 4, expand_rounds=0, size=14)
        self.assertTrue(stamp)
        self.assertEqual(done, [])
        Stamps.cancel_work(b"long")
        search.join(10)
        self.assertEqual(done, [(None, None)])
        self.assertEqual(self.own, [])

    def test_python_searches_where_the_helper_fails(self):
        self.set_up("ends")
        for number in range(5):
            stamp, _ = Stamps.generate_stamp(bytes([number]), 4, expand_rounds=0, size=14)
            self.assertTrue(stamp)
            time.sleep(0.05)
        self.assertEqual(len(self.own), 5)
        self.assertEqual(self.starts(), qortal_stamps._MOST_ENDS, "tried over and over")

    def test_what_the_helper_says_is_checked(self):
        self.set_up("lies")
        stamp, value = Stamps.generate_stamp(b"material", 12, expand_rounds=0, size=14)
        self.assertGreaterEqual(value, 12)
        self.assertEqual(len(self.own), 1)

    def test_a_helper_that_cannot_be_started(self):
        path = self.folder / "helper"
        path.write_text("no program")
        qortal_stamps.set_up(RNS, helper=str(path), log=self.log.append)
        self.assertTrue(Stamps.generate_stamp(b"material", 4, expand_rounds=0, size=14)[0])
        self.assertEqual(len(self.own), 1)

    def test_without_a_helper_python_makes_what_hubs_ask_for(self):
        with mock.patch.dict(os.environ, {qortal_stamps.HELPER_VARIABLE: str(self.folder / "none")}):
            qortal_stamps.set_up(RNS, log=self.log.append)
        self.assertEqual(RNS.Transport.DESTINATION_VALUE, RNS.Transport.DESTINATION_COST)
        self.assertTrue(Stamps.generate_stamp(b"material", 4, expand_rounds=0, size=14)[0])

    def test_a_reticulum_without_the_changes_is_left_alone(self):
        older = types.SimpleNamespace(Destination=object)
        qortal_stamps.set_up(older, helper="a helper", log=self.log.append)
        self.assertEqual(vars(older), {"Destination": object})
        self.assertEqual(len(self.log), 1)

    def test_the_second_time_changes_nothing(self):
        self.set_up()
        job, waiting = Stamps.job_simple, RNS.Transport.enqueue_stamped_announce
        qortal_stamps.set_up(RNS, helper="another", log=self.log.append)
        self.assertIs(Stamps.job_simple, job)
        self.assertIs(RNS.Transport.enqueue_stamped_announce, waiting)


class NobodyIsAsked(unittest.TestCase):
    """rnsd as Hub starts it, in a process of its own: a real start of Reticulum."""

    def test_rnsd_takes_those_without_a_stamp(self):
        folder = self.enterContext(tempfile.TemporaryDirectory())
        Path(folder, "config").write_text(
            "[reticulum]\nenable_transport = Yes\nshare_instance = No\n[interfaces]\n")
        path = Path(qortal_stamps.__file__).with_name("qortal_rnsd.py")

        def started(configdir, **_):
            RNS.Reticulum(configdir, loglevel=-1)

        self.assertIs(RNS.Transport.STAMPS_ENFORCED, True)
        read, write = os.pipe()
        child = os.fork()
        if child == 0:
            try:
                with mock.patch.object(rnsd, "program_setup", started), mock.patch.object(
                    sys, "argv", ["rnsd", "--config", folder]
                ), mock.patch.object(qortal_stamps, "_log", lambda *_: None):
                    runpy.run_path(str(path), run_name="__main__")
                destination = RNS.Destination(
                    RNS.Identity(), RNS.Destination.IN, RNS.Destination.SINGLE, "sample", "news")
                with mock.patch.object(RNS.Transport, "STAMP_DESTINATIONS", False):
                    announce = destination.announce(app_data=b"from an older one", send=False)
                announce.pack()
                said = [RNS.Transport.STAMPS_ENFORCED, RNS.Transport.LR_STAMPS_ENFORCED,
                        destination.get_link_cost(), bool(RNS.Identity.validate_announce(announce))]
                os.write(write, repr(said).encode())
            finally:
                os._exit(0)
        os.close(write)
        with os.fdopen(read) as said:
            self.assertEqual(said.read(), repr([False, False, 0.0, True]))
        os.waitpid(child, 0)


if __name__ == "__main__":
    unittest.main()

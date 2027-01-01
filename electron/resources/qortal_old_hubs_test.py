"""Hubs from before Reticulum 1.6 know this app again after a break.

    python3 -m unittest qortal_old_hubs_test      (with Reticulum on PYTHONPATH)

The hub is a stand-in that takes what such a hub takes, everything else is
Reticulum's own. Nothing leaves this process.
"""

import runpy
import sys
import tempfile
import threading
import time
import types
import unittest
from pathlib import Path
from unittest import mock

import RNS
from RNS.Interfaces.Interface import Interface
from RNS.Utilities import rnsd

import qortal_old_hubs
import qortal_stamps

Transport = RNS.Transport
SHORT = 64 + 32 + 16 + 64
OWN_HASH = RNS.Destination.hash_from_name_and_identity("rnstransport.tunnel.synthesize", None)


class Hub(Interface):
    """Hub's side of a connection to a hub. ``got``: what the hub was sent."""

    def __init__(self, host="127.0.0.1", port=4242):
        super().__init__()
        self.name = "hub"
        self.IN = self.OUT = self.tunnels_allowed = True
        self.online = False
        self.HW_MTU = 1024
        self.target_ip, self.target_port = host, port
        self.ifac_identity = None
        self.got = []

    def __str__(self):
        return f"Hub[{self.target_ip}:{self.target_port}]"

    def connects(self):
        """The steps of Reticulum."""
        self.got = []
        self.wants_tunnel = True
        self.remote_transport = None
        self.synthesis_received = False
        Transport.synthesize_tunnel(self)
        self.online = True
        return self

    def early_synthesis(self, packet):
        packet.pack()
        self.process_outgoing(packet.raw)

    def process_outgoing(self, raw):
        packet = RNS.Packet(None, raw)
        assert packet.unpack()
        assert packet.destination_hash == OWN_HASH, "nothing else is sent here"
        self.got.append(packet.data)

    def answers(self):
        """As a hub with 1.6 does once it has got the long form."""
        there = Hub()
        there.online = True
        with mock.patch.object(Transport, "identity", RNS.Identity()):
            Transport.synthesize_tunnel(there, reverse=True)
        packet = types.SimpleNamespace(receiving_interface=self)
        Transport.tunnel_synthesize_handler(there.got[0], packet)
        assert self.remote_transport


def _known_again(data):
    """The check of RNS before 1.6: whom the hub knows now, None if it is no use."""
    if len(data) != SHORT:
        return None
    who = RNS.Identity(create_keys=False)
    who.load_public_key(data[:64])
    return data[:96] if who.validate(data[112:], data[:112]) else None


class Timer:
    """The wait for an answer ends when a test says so."""

    waiting = []

    def __init__(self, seconds, what, args):
        assert seconds == qortal_old_hubs.ANSWER_SECONDS
        self.ends = lambda: what(*args)

    def start(self):
        self.waiting.append(self)


class AtOnce:
    """A thread that is done when it was started."""

    def __init__(self, target, **_):
        self.start = target


FAKE_THREADS = types.SimpleNamespace(Lock=threading.Lock, Timer=Timer, Thread=AtOnce)


def _setup():
    """rnsd has just been started, with the notes it has."""
    Transport._qortal_old_hubs._notes = None
    Timer.waiting.clear()


def _notes():
    return Path(RNS.Reticulum.storagepath, qortal_old_hubs.NOTES_FILE)


def _forms(hub):
    return ["short" if len(data) == SHORT else "long" for data in hub.got]


def _after_the_wait(hub):
    while Timer.waiting:
        Timer.waiting.pop(0).ends()
    return _forms(hub)


class OldHubs(unittest.TestCase):
    def setUp(self):
        """Reticulum itself isn't started, other tests here do that."""
        folder = self.enterContext(tempfile.TemporaryDirectory())
        reticulum = mock.MagicMock(is_connected_to_shared_instance=False)
        for what, names in (
            (Transport, {
                "identity": RNS.Identity(),
                "interfaces": [],
                "synthesize_tunnel": staticmethod(Transport.synthesize_tunnel),
                "tunnel_synthesize_handler": staticmethod(Transport.tunnel_synthesize_handler),
            }),
            (RNS.Reticulum, {
                "storagepath": folder,
                "get_instance": staticmethod(lambda: reticulum),
                "transport_enabled": staticmethod(lambda: False),
            }),
            (qortal_old_hubs, {"threading": FAKE_THREADS}),
        ):
            self.enterContext(mock.patch.multiple(what, **names))
        for name, value in (
            ("owner", reticulum),
            ("_qortal_old_hubs", None),
        ):
            self.enterContext(mock.patch.object(Transport, name, value, create=True))
        qortal_old_hubs.install(RNS, log=lambda text: None)
        Timer.waiting.clear()

    def test_an_old_hub_knows_this_app_again(self):
        hub = Hub().connects()
        assert _forms(hub) == ["long"]
        assert _after_the_wait(hub) == ["long", "short"]
        me = Transport.identity.get_public_key() + hub.get_hash()
        assert [_known_again(data) for data in hub.got] == [None, me]
        assert hub.local_tunnel_id == RNS.Identity.full_hash(me)
        assert not Timer.waiting, "once for a connection"

    def test_the_next_time_it_does_so_before_an_announcement(self):
        _after_the_wait(Hub().connects())
        _setup()
        hub = Hub().connects()
        assert _forms(hub) == ["long", "short"], "at once"
        assert _known_again(hub.got[1])
        assert _after_the_wait(hub) == ["long", "short"]

    def test_a_hub_that_answers_gets_only_the_long_form(self):
        hub = Hub().connects()
        hub.answers()
        assert _after_the_wait(hub) == ["long"]
        assert not _notes().exists()

    def test_an_updated_hub_gets_both_only_once(self):
        _after_the_wait(Hub().connects())
        hub = Hub().connects()
        assert _forms(hub) == ["long", "short"]
        hub.answers()
        _setup()
        hub.connects().answers()
        assert _after_the_wait(hub) == ["long"]

    def test_a_slow_hub_is_not_taken_for_an_old_one_again(self):
        hub = Hub().connects()
        assert _after_the_wait(hub) == ["long", "short"]
        hub.answers()
        assert _forms(hub.connects()) == ["long"]

    def test_a_connection_that_has_ended_says_nothing_about_the_hub(self):
        hub = Hub().connects()
        hub.online = False
        assert _after_the_wait(hub) == ["long"]
        hub.connects()
        hub.connects().answers()  # both waits still go on
        assert len(Timer.waiting) == 2
        assert _after_the_wait(hub) == ["long"]
        assert not _notes().exists()

    def test_the_wait_is_for_the_connection_it_began_with(self):
        hub = Hub().connects()
        hub.connects()
        before, now = Timer.waiting
        before.ends()
        assert _forms(hub) == ["long"]
        assert not _notes().exists()
        now.ends()
        assert _forms(hub) == ["long", "short"]

    def test_each_hub_has_its_own_note(self):
        old, new = Hub(port=1), Hub(port=2)
        old.connects()
        new.connects().answers()
        _after_the_wait(old)
        twin = Hub(port=1).connects()
        twin.name = "the same one, once more"
        assert _forms(twin) == ["long", "short"]
        assert _forms(new.connects()) == ["long"]
        assert _forms(Hub("a.name", 1).connects()) == ["long"], "found out on its own"

    def test_a_note_ends_after_a_month(self):
        _after_the_wait(Hub().connects())
        now = time.time()
        for later in (31, -31):
            with mock.patch.object(qortal_old_hubs.time, "time", lambda: now + later * 86400):
                assert _forms(Hub().connects()) == ["long"]
        assert _forms(Hub().connects()) == ["long", "short"]

    def test_notes_that_cannot_be_read_or_saved(self):
        for broken in ("", '{"half', "[1, 2]", '{"hub": "yesterday"}', "null"):
            _notes().write_text(broken)
            _setup()
            hub = Hub().connects()
            assert _forms(hub) == ["long"], broken
            assert _after_the_wait(hub) == ["long", "short"], broken
            _setup()
            assert _forms(Hub().connects()) == ["long", "short"], broken
        _notes().unlink()
        _setup()
        with mock.patch.object(qortal_old_hubs.os, "replace", side_effect=OSError("full")):
            assert _after_the_wait(Hub().connects()) == ["long", "short"]
        assert _forms(Hub().connects()) == ["long", "short"], "known until rnsd ends"
        assert not _notes().exists()

    def test_only_the_newest_notes_stay(self):
        hubs = Transport._qortal_old_hubs
        for port in range(1, 80):
            hubs._note(Hub(port=port), True)
        _setup()
        assert _forms(Hub(port=1).connects()) == ["long"]
        assert _forms(Hub(port=79).connects()) == ["long", "short"]
        saved = _notes().read_text()
        assert saved.count(":") == qortal_old_hubs.NOTES_KEPT
        assert "127.0.0" not in saved

    def test_somebody_who_connects_here_gets_no_second_message(self):
        guest = Hub()
        guest.online = True
        Transport.synthesize_tunnel(guest, reverse=True)
        assert _after_the_wait(guest) == ["long"]

    def test_the_wait_is_a_real_one(self):
        with mock.patch.multiple(qortal_old_hubs, threading=threading, ANSWER_SECONDS=0.05):
            hub = Hub().connects()
            until = time.monotonic() + 10
            while len(hub.got) < 2 and time.monotonic() < until:
                time.sleep(0.01)
        assert _forms(hub) == ["long", "short"]

    def test_nothing_slow_comes_after_the_message(self):
        """What a hub nearby answers before the connection counts as online is lost."""
        order = []

        def noted(what, real):
            def call(*args, **kwargs):
                order.append(what)
                return real(*args, **kwargs)

            return call

        hubs = Transport._qortal_old_hubs
        for forms in (["read", "wait", "sent"], ["read", "sign", "sent", "sent"]):
            order.clear()
            hub = Hub()
            hub.early_synthesis = noted("sent", hub.early_synthesis)
            with mock.patch.object(hubs, "_is_noted", noted("read", hubs._is_noted)), mock.patch.object(
                hubs, "_in_short", noted("sign", hubs._in_short)
            ), mock.patch.object(
                Timer, "start", lambda timer: (order.append("wait"), Timer.waiting.append(timer))
            ):
                hub.connects()
            assert order == forms
            _after_the_wait(hub)

    def test_an_answer_that_comes_just_then(self):
        hub = Hub().connects()
        hubs, note = Transport._qortal_old_hubs, Transport._qortal_old_hubs._note

        def note_and_answer(interface, is_old):
            note(interface, is_old)
            if is_old:
                interface.answers()

        with mock.patch.object(hubs, "_note", note_and_answer):
            assert _after_the_wait(hub) == ["long"]
        assert _forms(hub.connects()) == ["long"]

    def test_a_message_that_was_not_sent_is_not_waited_for(self):
        hub = Hub()
        with mock.patch.object(Transport, "identity", None):
            hub.connects()
            assert hub.wants_tunnel and _after_the_wait(hub) == []
        assert not _notes().exists()
        Transport.synthesize_tunnel(hub)  # RNS's own next look
        assert _after_the_wait(hub) == ["long", "short"]

    def test_no_thread_to_be_had(self):
        with mock.patch.object(Timer, "start", side_effect=RuntimeError("can't start new thread")):
            assert _forms(Hub().connects()) == ["long"]

    def test_nobody_waits_while_the_notes_are_saved(self):
        goes_on, saving = threading.Event(), threading.Event()

        def fsync(_):
            saving.set()
            goes_on.wait(20)

        hub = Hub(port=1).connects()
        fake = types.SimpleNamespace(**{**vars(FAKE_THREADS), "Thread": threading.Thread})
        with mock.patch.object(qortal_old_hubs, "threading", fake), mock.patch.object(
            qortal_old_hubs.os, "fsync", fsync
        ):
            done = threading.Thread(
                target=lambda: (_after_the_wait(hub), hub.answers(), Hub(port=2).connects()), daemon=True
            )
            done.start()
            assert saving.wait(20)
            done.join(20)
            assert not done.is_alive() and not goes_on.is_set()
            goes_on.set()
            hubs = Transport._qortal_old_hubs
            for thread in threading.enumerate():
                if thread.name == "old-hubs-save":
                    thread.join(20)
        hubs._notes = None
        assert not hubs._read(), "the newest are saved last"

    def test_a_way_through_i2p_is_not_the_hub(self):
        hub = Hub(port=1).connects()
        _after_the_wait(hub)
        tunnel = Hub(port=1)
        tunnel.i2p_tunneled = True
        assert _forms(tunnel.connects()) == ["long"]

    def test_rnsd_does_it_before_reticulum_starts(self):
        installed = []
        with mock.patch.object(
            rnsd, "main", lambda: installed.append(Transport.synthesize_tunnel)
        ), mock.patch.object(sys, "argv", ["rnsd"]), mock.patch.object(
            qortal_stamps, "set_up"
        ), mock.patch.object(Transport, "_qortal_old_hubs", None):
            before = Transport.synthesize_tunnel
            path = Path(qortal_old_hubs.__file__).with_name("qortal_rnsd.py")
            runpy.run_path(str(path), run_name="__main__")
        self.assertEqual(len(installed), 1)
        self.assertIsNot(installed[0], before)


if __name__ == "__main__":
    unittest.main()

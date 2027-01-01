"""Each of Hub's changes to Reticulum does what it is there for.

    python3 electron/reticulum/prepare.py electron/.build/reticulum
    python3 -m unittest electron/reticulum/patches_test.py

QORTAL_RETICULUM_SOURCE_DIR names another folder with Reticulum in it: with the
published package each test here fails that needs the change.
"""

import os
import socket
import sys
import tempfile
import threading
import time
import types
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, os.environ.get("QORTAL_RETICULUM_SOURCE_DIR") or str(HERE.parent / ".build" / "reticulum"))
sys.path.insert(1, str(HERE.parent / "resources"))
sys.dont_write_bytecode = True

import RNS  # noqa: E402
from RNS.Interfaces import BackboneInterface as backbone  # noqa: E402
from RNS.Interfaces.LocalInterface import LocalServerInterface  # noqa: E402
from RNS.Interfaces.util.TransmitBuffer import TransmitBuffer  # noqa: E402
from RNS.Link import RequestReceipt  # noqa: E402

import qortal_stamps  # noqa: E402

RNS.loglevel = -1
Transport = RNS.Transport


def setUpModule():
    """One of its own, without a network."""
    folder = tempfile.mkdtemp(prefix="reticulum-")
    Path(folder, "config").write_text("[reticulum]\nenable_transport = No\nshare_instance = No\n[interfaces]\n")
    RNS.Reticulum(folder, loglevel=-1)


def wait_for(condition, seconds=5.0):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if condition():
            return True
        time.sleep(0.01)
    return False


class OpenLink(RNS.Link):
    """Without the other side."""

    def __init__(self):
        there = types.SimpleNamespace(
            hash=b"\x01" * 16, proof_strategy=RNS.Destination.PROVE_NONE, type=RNS.Destination.SINGLE,
            identity=RNS.Identity())
        super().__init__(owner=there, peer_pub_bytes=os.urandom(32), peer_sig_pub_bytes=os.urandom(32))
        self.destination, self.attached_interface = there, "a hub"
        self.status = RNS.Link.ACTIVE

    def decrypt(self, data):
        return data[::-1]

    def takes(self, data):
        self.receive(types.SimpleNamespace(
            context=RNS.Packet.NONE, packet_type=RNS.Packet.DATA, data=data, raw=data,
            receiving_interface="a hub", rssi=None, snr=None, q=None))


class LinkPackets(unittest.TestCase):
    def setUp(self):
        self.link, self.seen = OpenLink(), []
        self.link.set_packet_callback(lambda message, packet: self.seen.append(message))

    def test_they_go_through_the_dispatcher(self):
        waiting = []
        self.link.set_packet_callback_dispatcher(lambda *packet: waiting.append(packet))
        self.link.takes(b"abc")
        self.link.takes(b"def")
        self.assertIsNone(self.link.callback_thread)
        self.assertEqual(self.seen, [])
        for callback, message, packet in waiting:
            callback(message, packet)
        self.assertEqual(self.seen, [b"cba", b"fed"])

    def test_none_is_lost_when_it_fails(self):
        self.link.set_packet_callback_dispatcher(lambda *_: 1 / 0)
        self.link.takes(b"abc")
        self.assertTrue(wait_for(lambda: self.seen == [b"cba"]))


class Requests(unittest.TestCase):
    def setUp(self):
        self.told = []
        self.link = OpenLink()
        packet = types.SimpleNamespace(
            truncated_hash=b"request", status=RNS.PacketReceipt.SENT, set_timeout_callback=lambda _: None,
            callbacks=types.SimpleNamespace(delivery=None))
        self.receipt = RequestReceipt(
            self.link, packet_receipt=packet, timeout=5,
            response_callback=lambda _: self.told.append("answer"),
            failed_callback=lambda _: self.told.append("failed"))

    def test_an_answer_that_breaks_off_is_a_failure(self):
        part = types.SimpleNamespace(
            status=RNS.Resource.FAILED, request_id=b"request", get_progress=lambda: 0.5, cancel=lambda: None)
        self.receipt.response_resource_progress(part)
        self.link.response_resource_concluded(part)
        self.assertEqual(self.told, ["failed"])
        self.assertEqual(self.link.pending_requests, [])

    def test_it_ends_once(self):
        self.receipt.response_received(b"answer")
        self.receipt.response_received(b"again")
        self.receipt.request_timed_out(None)
        self.assertEqual(self.told, ["answer"])


class LocalClients(unittest.TestCase):
    """As on Windows and macOS: a TCP port, and no epoll."""

    def test_one_that_does_not_read_holds_up_nobody(self):
        with mock.patch.object(RNS.vendor.platformutils, "use_epoll", lambda: False), mock.patch.object(
            Transport, "local_client_interfaces", []
        ):
            with socket.socket() as free:
                free.bind(("127.0.0.1", 0))
                port = free.getsockname()[1]
            LocalServerInterface(Transport, bindport=port)
            clients = []
            for _ in range(2):
                client = socket.create_connection(("127.0.0.1", port))
                self.addCleanup(client.close)
                clients.append(client)
                self.assertTrue(wait_for(lambda: len(Transport.local_client_interfaces) == len(clients)))
            stuck, reads = Transport.local_client_interfaces
            sent = threading.Event()

            def send():
                for _ in range(200):
                    stuck.process_outgoing(bytes(100_000))
                reads.process_outgoing(b"for the other one, who waits")
                sent.set()

            threading.Thread(target=send, daemon=True).start()
            self.assertTrue(sent.wait(5), "whoever sends waits for the one that does not read")
            clients[1].settimeout(5)
            self.assertIn(b"for the other one", clients[1].recv(4096))


class FoundHubs(unittest.TestCase):
    def dialled(self, kind, system="linux"):
        """What is dialled for a found hub of this kind."""
        made = []

        class Dialled:
            HW_MTU = 500

            def __init__(self, owner, config):
                made.append((type(self).__name__, config["target_host"], config["target_port"]))
                raise ConnectionAbortedError  # far enough

        hub = dict(
            type=kind, name="a hub", reachable_on="192.0.2.1", port=4242, transport=True, impl_name="RNS",
            version="1.6.2", value=20, transport_id="ab" * 16, network_id="cd" * 16,
            config_entry="")
        discovery = RNS.Discovery.InterfaceDiscovery.__new__(RNS.Discovery.InterfaceDiscovery)
        discovery.interface_exists = lambda _: False
        discovery.autoconnect_count = lambda: 0
        discovery.autoconnect_interface_name = lambda name: name
        from RNS.Interfaces import TCPInterface

        platform = RNS.vendor.platformutils
        with mock.patch.multiple(
            platform, is_linux=lambda: system == "linux", is_darwin=lambda: system == "darwin",
            is_windows=lambda: system == "windows"
        ), mock.patch.multiple(
            RNS.Reticulum, should_autoconnect_discovered_interfaces=staticmethod(lambda: True),
            max_autoconnected_interfaces=staticmethod(lambda: 5)
        ), mock.patch.object(backbone, "BackboneClientInterface", type("Backbone", (Dialled,), {})), mock.patch.object(
            TCPInterface, "TCPClientInterface", type("TCP", (Dialled,), {})
        ):
            discovery.autoconnect(hub)
        return made

    def test_one_on_windows_or_macos_is_dialled(self):
        self.assertEqual(self.dialled("TCPServerInterface"), [("TCP", "192.0.2.1", 4242)])
        self.assertEqual(self.dialled("TCPServerInterface", "windows"), [("TCP", "192.0.2.1", 4242)])

    def test_one_on_linux_is_dialled_from_everywhere(self):
        self.assertEqual(self.dialled("BackboneInterface"), [("Backbone", "192.0.2.1", 4242)])
        for system in ("windows", "darwin"):
            self.assertEqual(self.dialled("BackboneInterface", system), [("TCP", "192.0.2.1", 4242)])


class Hub(backbone.BackboneClientInterface):
    """A connection to one. What goes out over it is written down."""

    def __init__(self):
        RNS.Interfaces.Interface.Interface.__init__(self)
        self.name, self.sent, self.IN, self.OUT, self.online = "a hub", [], True, True, True
        self.bitrate, self.mode, self.announce_cap = 10**9, self.MODE_FULL, 100.0
        self.socket, self.transmit_buffer = None, TransmitBuffer()

    def process_outgoing(self, raw):
        self.sent.append(bytes(raw))

    def __str__(self):
        return self.name


class Announcements(unittest.TestCase):
    def setUp(self):
        self.hubs = [Hub(), Hub()]
        waiting = qortal_stamps._Announcements(lambda _: None).add
        for patch in (
            mock.patch.object(Transport, "enqueue_stamped_announce", staticmethod(waiting)),
            mock.patch.object(Transport, "DESTINATION_VALUE", 8.0),
            mock.patch.object(Transport, "interfaces", self.hubs),
        ):
            patch.start()
            self.addCleanup(patch.stop)
        self.destination = RNS.Destination(
            RNS.Identity(), RNS.Destination.IN, RNS.Destination.SINGLE, "sample", "news")
        self.addCleanup(Transport.deregister_destination, self.destination)

    def sent(self):
        """The texts of the announcements that each hub got."""
        return [[raw[167:-18] for raw in hub.sent] for hub in self.hubs]

    def test_one_for_each_hub_and_then_the_newest_for_all(self):
        self.assertTrue(self.destination._await_stamp())
        now = time.time()
        with mock.patch.object(time, "time", lambda: now):
            for hub in self.hubs:
                self.destination.announce(app_data=b"open", attached_interface=hub)
            self.destination.announce(app_data=b"older")
            self.destination.announce(app_data=b"newest")
            self.assertEqual(self.sent(), [[b"open"], [b"open"]])
        self.assertTrue(wait_for(lambda: all(len(texts) == 2 for texts in self.sent())))
        time.sleep(0.1)
        self.assertEqual(self.sent(), [[b"open", b"newest"]] * 2)

    def test_none_overtakes_one_that_waits_for_its_stamp(self):
        module, stored = sys.modules["RNS.Destination"], threading.Event()
        store = module.store_destination_stamp

        def slowly(*args):
            stored.wait(5)
            return store(*args)

        with mock.patch.object(module, "store_destination_stamp", slowly):
            self.destination.announce(app_data=b"older")
            self.assertTrue(wait_for(lambda: self.destination.stamp is not None))
            self.destination.announce(app_data=b"newer")
            self.assertEqual(self.sent(), [[], []])
            stored.set()
            self.assertTrue(wait_for(lambda: all(self.sent()) and not self.destination.announces_waiting))
        self.assertEqual(self.sent(), [[b"newer"]] * 2)


class BusyHub(unittest.TestCase):
    def test_it_is_read_again_after_some_seconds(self):
        Backbone = backbone.BackboneInterface
        here, far = socket.socketpair()
        self.addCleanup(far.close)
        hub = Hub()
        hub.socket, hub.dp_ingress_packets, hub.dp_ingress_bytes = here, 50, 5000
        Backbone.add_client_socket(here, hub)
        self.addCleanup(here.close)
        self.addCleanup(Backbone.spawned_interface_filenos.pop, here.fileno(), None)
        Backbone._dp_ic_snapshot = time.time() - 600  # the computer slept
        Backbone._throttle_immediate(900)
        self.assertTrue(hub.dp_ingress_gated)
        self.assertLessEqual(hub.dp_ingress_hold - time.time(), 12.0)


if __name__ == "__main__":
    unittest.main()

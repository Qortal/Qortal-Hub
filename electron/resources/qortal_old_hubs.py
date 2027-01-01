"""Hubs from before Reticulum 1.6 know this app again after a break.

Once it is connected, Reticulum tells a hub who is there. By that the hub knows
the app again after a break and finds the way to it without a new announcement.
1.6 has made this message longer, and hubs from before drop the long one without
a word: after each break, also a change of network, nobody found the way to this
app until it had announced itself again. And hubs pass on only a few
announcements an hour.

So a hub from before 1.6 gets the message in the short form too. Only the answer
to the long one tells which hub it is:

- No answer in five seconds: it gets the short one, and a note says so.
- With such a note it gets both at once. It has to: what counts for the
  connection are announcements that come after the short one.
- An answer deletes the note: the hub has a new version, or was slow.

A hub with 1.6 counts the short one as one too many, and that is all it does. It
gets it once after its update, or when it answers late. No connection gets more
than one.

install() goes before RNS.Reticulum().
"""

import hashlib
import json
import os
import threading
import time

ANSWER_SECONDS = 5.0
NOTES_FILE = "old_hubs"  # in Reticulum's own folder, without anybody's address
NOTES_KEPT = 64
NOTE_SECONDS = 30 * 24 * 3600.0  # then it is found out again


class _OldHubs:
    def __init__(self, rns, log):
        self._rns = rns
        self._log = log
        self._lock = threading.Lock()
        self._saving = threading.Lock()
        self._notes = None  # hub -> when it was noted, oldest first
        self._tell = rns.Transport.synthesize_tunnel
        self._hear = rns.Transport.tunnel_synthesize_handler

    # ── in the place of Reticulum's own ──

    def tell(self, interface, reverse=False):
        if reverse or not interface.wants_tunnel:
            self._tell(interface, reverse)
            return
        # Everything that takes time comes before the message. Reticulum throws
        # away what comes in until the connection counts as online, right after
        # this, and a hub nearby answers at once.
        interface._qortal_told = told = object()
        short = self._in_short(interface) if self._is_noted(interface) else None
        if short is None:
            self._wait_for_an_answer(interface, told)
        self._tell(interface)
        if short is not None and not interface.wants_tunnel:
            self._send(interface, short)

    def hear(self, data, packet):
        self._hear(data, packet)
        interface = packet.receiving_interface
        if getattr(interface, "_qortal_told", None) and interface.remote_transport:
            self._note(interface, False)

    # ── the short form ──

    def _wait_for_an_answer(self, interface, told):
        try:
            timer = threading.Timer(ANSWER_SECONDS, self._no_answer, (interface, told))
            timer.name = "old-hubs"
            timer.daemon = True
            timer.start()
        except Exception as exc:  # noqa: BLE001 - as without this
            self._log(f"nobody waits for a hub's answer: {exc!r}")

    def _no_answer(self, interface, told):
        if interface.wants_tunnel or interface._qortal_told is not told:
            return  # it wasn't sent, or this is another connection by now
        if interface.remote_transport or interface.detached or not interface.online:
            return
        self._note(interface, True)
        if interface.remote_transport:  # just now
            self._note(interface, False)
        elif interface._qortal_told is told:
            short = self._in_short(interface)
            if short is not None:
                self._send(interface, short)

    def _in_short(self, interface):
        try:
            rns = self._rns
            me = rns.Transport.identity
            who = me.get_public_key() + interface.get_hash() + rns.Identity.get_random_hash()
            packet = rns.Packet(
                rns.Destination(
                    None,
                    rns.Destination.OUT,
                    rns.Destination.PLAIN,
                    rns.Transport.APP_NAME,
                    "tunnel",
                    "synthesize",
                ),
                who + me.sign(who),
                attached_interface=interface,
            )
            packet.pack()
            return packet
        except Exception as exc:  # noqa: BLE001 - as without this
            self._log(f"there is no short form for a hub: {exc!r}")
            return None

    def _send(self, interface, packet):
        try:
            if interface.online:
                packet.send()
            else:
                interface.early_synthesis(packet)
        except Exception as exc:  # noqa: BLE001 - as without this
            self._log(f"the short form could not be sent: {exc!r}")

    # ── the notes ──

    def _is_noted(self, interface):
        with self._lock:
            noted = self._read().get(_name_of(interface))
        return noted is not None and _is_fresh(noted)

    def _note(self, interface, is_old):
        hub = _name_of(interface)
        with self._lock:
            notes = self._read()
            if notes.pop(hub, None) is None and not is_old:
                return
            if is_old:
                notes[hub] = int(time.time())
            for name in list(notes):
                if len(notes) > NOTES_KEPT or not _is_fresh(notes[name]):
                    del notes[name]
        self._log(
            f"{interface} is from before Reticulum 1.6"
            if is_old
            else f"{interface} has Reticulum 1.6 or later"
        )
        try:  # this may be the thread that reads all packets
            threading.Thread(target=self._save, name="old-hubs-save", daemon=True).start()
        except Exception as exc:  # noqa: BLE001 - known until the app ends
            self._log(f"the notes about old hubs aren't saved: {exc!r}")

    def _read(self):
        if self._notes is None:
            self._notes = {}
            try:
                with open(self._path(), encoding="utf-8") as fh:
                    saved = json.load(fh)
                self._notes = {str(hub): float(noted) for hub, noted in saved.items()}
            except FileNotFoundError:
                pass
            except Exception as exc:  # noqa: BLE001 - it is found out again
                self._log(f"the notes about old hubs can't be read: {exc!r}")
        return self._notes

    def _save(self):
        path = self._path()
        with self._saving:
            with self._lock:
                notes = dict(self._notes)
            try:
                with open(path + ".new", "w", encoding="utf-8") as fh:
                    json.dump(notes, fh)
                    fh.flush()
                    os.fsync(fh.fileno())
                os.replace(path + ".new", path)
            except Exception as exc:  # noqa: BLE001 - known until the app ends
                self._log(f"the notes about old hubs can't be saved: {exc!r}")

    def _path(self):
        return os.path.join(self._rns.Reticulum.storagepath, NOTES_FILE)


def _name_of(interface):
    host, port = (getattr(interface, name, None) for name in ("target_ip", "target_port"))
    if getattr(interface, "i2p_tunneled", False):
        host = None  # that is this computer's own way to it, another one each time
    hub = f"{host}:{port}".lower() if host and port else str(interface)
    return hashlib.sha256(hub.encode()).hexdigest()[:16]


def _is_fresh(noted):
    """Also a clock that was wrong when it was noted ends it."""
    return abs(time.time() - noted) < NOTE_SECONDS


def install(rns, log):
    """The second time in a process changes nothing."""
    if getattr(rns.Transport, "_qortal_old_hubs", None):
        return
    rns.Transport._qortal_old_hubs = hubs = _OldHubs(rns, log)
    rns.Transport.synthesize_tunnel = staticmethod(hubs.tell)
    rns.Transport.tunnel_synthesize_handler = staticmethod(hubs.hear)

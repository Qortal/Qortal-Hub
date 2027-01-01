"""Reticulum's stamps: made by Hub's own helper program, and asked of nobody.

Since 1.6 Reticulum proves some work with each announcement, each path request
and each link. RNS/Stamps.py searches for these stamps in Python: about 34
million tries for an announcement, on Windows and macOS on one core, more than a
minute. Hub's private transport program does it in seconds, out of the way of
everything else, and Python's lock is free meanwhile.

set_up() goes before RNS.Reticulum(), in the bridge and in rnsd (qortal_rnsd.py).
What is searched, checked and kept stays Reticulum's.
"""

import base64
import itertools
import json
import os
import queue
import subprocess
import sys
import threading
import time

HELPER_VARIABLE = "QORTAL_STAMPS_HELPER"

# From this value on (in Reticulum's 1/256 steps) a search takes long enough to
# get out of the way of everything else on the computer.
_LONG_SEARCH = 20 * 256
# A helper that ended so often is of no use here.
_MOST_ENDS = 3
# A search waits in steps of this. Steps are counted, and not the time: a computer
# that slept has made none.
_STEP_SECONDS = 0.2
# After so many without an answer the helper is asked for a sign of life, which takes
# it no work, and after as many again it is ended. One that never answered anything
# is of no use: a program from before it made stamps starts too, and waits.
_SILENT_STEPS = 75


def _log(text):
    print(f"[stamps] {text}", file=sys.stderr, flush=True)


class _Search:
    def __init__(self):
        self.done = threading.Event()
        self.answer = None


class _Helper:
    """The helper program, started with the first search. It ends with this process."""

    def __init__(self, path, log):
        self._path = path
        self._log = log
        self._lock = threading.Lock()
        self._numbers = itertools.count(1)
        self._searches = {}
        self._process = None
        self._ends = 0
        self._has_answered = False

    def _start(self):
        self._process = subprocess.Popen(
            [self._path, "stamps"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        threading.Thread(target=self._read, args=(self._process,), name="stamps-helper", daemon=True).start()

    def _read(self, process):
        for line in process.stdout:
            try:
                answer = json.loads(line)
            except ValueError:
                continue
            with self._lock:
                search = self._searches.pop(answer.get("id"), None)
                self._has_answered = self._has_answered or search is not None
            if search:
                search.answer = answer
                search.done.set()
        process.wait()
        with self._lock:
            if self._process is process:
                self._process = None
                self._ends += 1
            lost, self._searches = self._searches, {}
        self._log(f"the helper for stamps ended, {len(lost)} searches lost")
        for search in lost.values():
            search.done.set()

    def _write(self, message):
        self._process.stdin.write(json.dumps(message).encode() + b"\n")
        self._process.stdin.flush()

    def _sign_of_life(self):
        """Asks for one. A question without a target is answered at once, with an error."""
        sign = _Search()
        with self._lock:
            if self._process is None:
                sign.done.set()
                return sign
            number = next(self._numbers)
            self._searches[number] = sign
            try:
                self._write({"id": number})
            except OSError:
                pass  # _read() ends all searches
        return sign

    def _end(self, process):
        self._log("the helper for stamps doesn't answer")
        if not self._has_answered:
            self._ends = _MOST_ENDS
        process.kill()  # _read() ends all searches

    def search(self, go_on, material, target, **request):
        """The answer, with "stamp" in it if there is one. None when the helper is of no use."""
        search = _Search()
        with self._lock:
            if self._ends >= _MOST_ENDS:
                return None
            number = next(self._numbers)
            try:
                if self._process is None:
                    self._start()
                process = self._process
                self._searches[number] = search
                self._write(dict(
                    request, id=number, material=base64.b64encode(material).decode(),
                    target=base64.b64encode(target).decode()))
            except OSError as exc:
                self._searches.pop(number, None)
                if self._process is None:
                    self._ends += 1
                self._log(f"no helper for stamps: {exc}")
                return None
        cancelled = False
        silent, sign = 0, None
        while not search.done.wait(_STEP_SECONDS):
            silent += 1
            if sign is not None and sign.done.is_set():
                silent, sign = 0, None
            elif silent == _SILENT_STEPS:
                sign = self._sign_of_life()
            elif silent == 2 * _SILENT_STEPS:
                self._end(process)
            if not cancelled and not go_on():
                cancelled = True
                with self._lock:
                    try:
                        if self._process:
                            self._write({"cancel": number})
                    except OSError:
                        pass  # _read() ends all searches
        return search.answer


def _install_search(stamps, path, log):
    """Let RNS.Stamps search with the helper, and by itself where that fails."""
    helper = _Helper(path, log)

    def with_helper(own):
        def job(stamp_cost, workblock, message_id, size, mode=stamps.MODE_STAMP):
            # Of no work at all, which any number does, it is one bit too long.
            target = min(stamps.target_from_fp(stamp_cost), (1 << 256) - 1).to_bytes(32, "big")
            material = bytes(workblock or b"")
            stamps.active_jobs[message_id] = False
            try:
                answer = helper.search(
                    lambda: stamps.active_jobs.get(message_id) is False, material, target,
                    kind="stamp" if mode == stamps.MODE_STAMP else "link",
                    size=size, long=stamp_cost >= _LONG_SEARCH)
                cancelled = stamps.active_jobs.get(message_id) is not False
            finally:
                stamps.active_jobs.pop(message_id, None)
            if answer and answer.get("stamp"):
                stamp = base64.b64decode(answer["stamp"])
                if stamps.stamp_valid(stamp, stamps.cost_from_fp(stamp_cost), material):
                    return (stamp if mode == stamps.MODE_STAMP else (base64.b64decode(answer["key"]), stamp)), 0
            if cancelled:
                return None, 0
            return own(stamp_cost, workblock, message_id, size, mode)

        return job

    for name in ("job_linux", "job_linux_managed", "job_simple"):
        setattr(stamps, name, with_helper(getattr(stamps, name)))


class _Announcements:
    """Those whose destination has no stamp yet, sent one after the other once
    they have it. One that comes again before its turn takes the first one's place,
    and none of the same destination is sent past them (announces_waiting)."""

    def __init__(self, log):
        self._log = log
        self._lock = threading.Lock()
        self._waiting = {}
        self._turns = queue.SimpleQueue()
        self._thread = None

    def add(self, destination, app_data=None, path_response=False, attached_interface=None, tag=None):
        key = (destination.hash, attached_interface, tag if path_response else None)
        with self._lock:
            if self._thread is None:
                thread = threading.Thread(target=self._run, name="stamp-announce", daemon=True)
                thread.start()  # or the next announcement tries again
                self._thread = thread
            if key not in self._waiting:
                self._turns.put(key)
            self._waiting[key] = (destination, dict(
                app_data=app_data, path_response=path_response, attached_interface=attached_interface, tag=tag))
            destination.announces_waiting = True

    def _run(self):
        while True:
            key = self._turns.get()
            # The stamp first: what is announced meanwhile is newer.
            with self._lock:
                destination = self._waiting[key][0]
            began = time.monotonic()
            try:
                stamped = destination._await_stamp()
            except Exception as exc:  # noqa: BLE001 - the next one has its turn
                stamped = False
                self._log(f"no stamp for an announcement: {exc!r}")
            took = time.monotonic() - began
            if took >= 0.1:
                self._log(f"stamp for an announcement after {took:.1f} s")
            with self._lock:
                destination, announcement = self._waiting.pop(key)
            try:
                if stamped:
                    destination._announce(send=True, **announcement)
            except Exception as exc:  # noqa: BLE001
                self._log(f"an announcement could not be sent: {exc!r}")
            with self._lock:
                destination.announces_waiting = any(waiting == destination.hash for waiting, *_ in self._waiting)


_is_set_up = False


def _ask_nobody_for_a_stamp(rns):
    """Everybody with an older Hub or GO makes none, and would be shut out: their
    announcements dropped, their links turned down. Once everybody has one these
    two go back to True.

    Announcements say so too, or others would search before each link to this Hub
    for a stamp that nobody looks at.
    """
    rns.Transport.STAMPS_ENFORCED = False
    rns.Transport.LR_STAMPS_ENFORCED = False
    asked = rns.Destination.get_link_cost
    rns.Destination.get_link_cost = lambda self: asked(self) if rns.Transport.LR_STAMPS_ENFORCED else 0.0


def set_up(rns, helper=None, log=_log):
    """Before Reticulum starts. The second time in a process changes nothing."""
    global _is_set_up

    if _is_set_up:
        return
    _is_set_up = True
    if hasattr(rns, "Stamps"):
        _ask_nobody_for_a_stamp(rns)
    if not hasattr(rns.Destination, "stamped"):
        log("this is Reticulum without Hub's changes: what it does about stamps stays as it is")
        return
    rns.Transport.enqueue_stamped_announce = staticmethod(_Announcements(log).add)
    helper = helper or os.environ.get(HELPER_VARIABLE) or ""
    if os.path.isfile(helper):
        _install_search(rns.Stamps, helper, log)
        return
    # What hubs ask for, and not three times the work for those that will ask for
    # more one day.
    rns.Transport.DESTINATION_VALUE = rns.Transport.DESTINATION_COST
    log("no helper for stamps, searching in Python")

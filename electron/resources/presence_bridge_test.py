import base64
import ctypes
import importlib.util
import io
import json
import os
import queue
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock
from pathlib import Path

import RNS


BRIDGE_PATH = Path(__file__).with_name("presence_bridge.py")
BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"


def base58_encode(data):
    leading_zeroes = len(data) - len(data.lstrip(b"\x00"))
    value = int.from_bytes(data, "big")
    encoded = ""
    while value > 0:
        value, remainder = divmod(value, 58)
        encoded = BASE58_ALPHABET[remainder] + encoded
    return ("1" * leading_zeroes) + (encoded or ("1" if not data else ""))


def load_bridge():
    spec = importlib.util.spec_from_file_location("presence_bridge_under_test", BRIDGE_PATH)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


class StdoutWriterWakeTest(unittest.TestCase):
    def setUp(self):
        self.bridge = load_bridge()

    def test_writer_preserves_response_and_event_priority_order(self):
        output = io.StringIO()
        self.bridge._queue_json_event_line(
            {"type": "event", "event": "ordinary", "payload": {"value": 1}}
        )
        self.bridge._queue_json_event_line(
            {"type": "event", "event": "ready", "payload": {"value": 2}}
        )
        self.bridge._queue_json_resp_line(
            {"type": "resp", "id": "request-1", "ok": True}
        )
        self.bridge._json_resp_queue.put_nowait(None)
        self.bridge._json_event_queue.put_nowait(None)
        self.bridge._json_priority_event_queue.put_nowait(None)
        self.bridge._json_output_ready.set()

        writer = threading.Thread(
            target=self.bridge._stdout_writer_loop,
            args=(output,),
        )
        writer.start()
        writer.join(timeout=1.0)

        self.assertFalse(writer.is_alive())
        frames = [json.loads(line) for line in output.getvalue().splitlines()]
        self.assertEqual(frames[0]["type"], "resp")
        self.assertEqual(frames[1]["event"], "ready")
        self.assertEqual(frames[2]["event"], "ordinary")

    def test_wait_rechecks_queue_after_clearing_signal(self):
        bridge = self.bridge

        class EnqueueOnClearEvent:
            def __init__(self):
                self.wait_called = False

            def clear(self):
                bridge._json_resp_queue.put_nowait(
                    {"type": "resp", "id": "raced", "ok": True}
                )

            def wait(self):
                self.wait_called = True

        race_event = EnqueueOnClearEvent()
        bridge._json_output_ready = race_event

        bridge._wait_for_json_output(False, False)

        self.assertFalse(race_event.wait_called)

    def test_each_output_source_wakes_writer(self):
        bridge = self.bridge

        bridge._json_output_ready.clear()
        bridge._queue_json_resp_line({"type": "resp", "id": "1", "ok": True})
        self.assertTrue(bridge._json_output_ready.is_set())

        bridge._json_output_ready.clear()
        bridge._queue_json_event_line({"type": "event", "event": "ordinary"})
        self.assertTrue(bridge._json_output_ready.is_set())

        bridge._json_output_ready.clear()
        bridge._queue_coalesced_json_event_line(
            {"type": "event", "event": "transport_state"},
            "transport_state",
        )
        self.assertTrue(bridge._json_output_ready.is_set())

    def test_blocked_writer_wakes_for_output_and_shutdown(self):
        bridge = self.bridge
        output = io.StringIO()
        waiting = threading.Event()

        class ObservedEvent:
            def __init__(self):
                self.event = threading.Event()

            def clear(self):
                self.event.clear()

            def set(self):
                self.event.set()

            def wait(self):
                waiting.set()
                return self.event.wait()

        bridge._json_output_ready = ObservedEvent()
        writer = threading.Thread(
            target=bridge._stdout_writer_loop,
            args=(output,),
        )
        writer.start()
        self.assertTrue(waiting.wait(timeout=1.0))

        bridge._queue_json_resp_line(
            {"type": "resp", "id": "after-wait", "ok": True}
        )
        bridge._json_resp_queue.put_nowait(None)
        bridge._json_event_queue.put_nowait(None)
        bridge._json_priority_event_queue.put_nowait(None)
        bridge._json_output_ready.set()
        writer.join(timeout=1.0)

        self.assertFalse(writer.is_alive())
        frames = [json.loads(line) for line in output.getvalue().splitlines()]
        self.assertEqual(frames[0]["id"], "after-wait")


class QAppReticulumV1CompatibilityTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.bridge = load_bridge()
        vector_path = Path(__file__).parents[2] / "protocol-v1-vectors.json"
        cls.vectors = json.loads(vector_path.read_text(encoding="utf-8"))

    def test_frozen_frame_vectors(self):
        for key in ("data_frame", "ack_frame", "control_frame"):
            vector = self.vectors[key]
            encoded = self.bridge._qapp_rns_frame(
                int(vector["type"]),
                int(vector["message_id_hex"], 16),
                bytes.fromhex(vector["payload_hex"]),
            )
            self.assertEqual(encoded.hex(), vector["frame_hex"])

    def test_ping_control_returns_pong_with_same_message_id(self):
        writes = []

        class Writer:
            def write(self, data):
                writes.append(bytes(data))
                return len(data)

            def flush(self):
                return None

        entry = {
            "writer": Writer(),
            "established": True,
            "write_lock": threading.Lock(),
            "last_used": 0,
        }
        vector = self.vectors["control_frame"]
        self.bridge._qapp_rns_handle_frame(
            entry,
            self.bridge._QAPP_RNS_CONTROL,
            int(vector["message_id_hex"], 16),
            bytes.fromhex(vector["payload_hex"]),
        )
        _version, frame_type, message_id, length = self.bridge._QAPP_RNS_HEADER.unpack_from(writes[0])
        self.assertEqual(frame_type, self.bridge._QAPP_RNS_CONTROL)
        self.assertEqual(message_id, int(vector["message_id_hex"], 16))
        self.assertEqual(writes[0][self.bridge._QAPP_RNS_HEADER.size:], b'{"type":"PONG"}')
        self.assertEqual(length, len(b'{"type":"PONG"}'))

    def test_buffer_write_retries_partial_writes_and_flushes(self):
        output = bytearray()

        class PartialWriter:
            flushed = False

            def write(self, data):
                amount = min(2, len(data))
                output.extend(data[:amount])
                return amount

            def flush(self):
                self.flushed = True

        writer = PartialWriter()
        entry = {
            "writer": writer,
            "established": True,
            "write_lock": threading.Lock(),
            "last_used": 0,
        }
        self.assertTrue(self.bridge._qapp_rns_write(entry, b"0123456789"))
        self.assertEqual(bytes(output), b"0123456789")
        self.assertTrue(writer.flushed)
        self.assertEqual(self.bridge._QAPP_RNS_STREAM_ID, 7)

    def test_full_channel_window_expires_without_blocking_later_writes(self):
        entry = {
            "writer": mock.Mock(write=mock.Mock(return_value=0)),
            "established": True, "write_lock": threading.Lock(),
        }
        with mock.patch.object(self.bridge, "_QAPP_RNS_WRITE_TIMEOUT_SECONDS", 0.05):
            started = time.monotonic()
            self.assertFalse(self.bridge._qapp_rns_write(entry, b"auth"))
            self.assertLess(time.monotonic() - started, 0.5)
        entry["writer"] = mock.Mock(write=mock.Mock(side_effect=lambda data: len(data)))
        self.assertTrue(self.bridge._qapp_rns_write(entry, b"next"))

    def test_blocked_stream_is_detached_and_replacement_uses_its_own_lock(self):
        started = threading.Event()
        release = threading.Event()
        completed = threading.Event()
        def blocked(_data):
            started.set()
            release.wait(2)
            completed.set()
            return 1
        old_link = mock.Mock()
        entry = self.bridge._qapp_rns_entry("blocked-stream-test", "00" * 16)
        entry.update(writer=mock.Mock(write=blocked), established=True,
                     link=old_link, generation=1, connections={"logical"})
        try:
            with mock.patch.object(self.bridge, "_QAPP_RNS_WRITE_TIMEOUT_SECONDS", 0.05), mock.patch.object(
                self.bridge, "_qapp_rns_schedule_reconnect"
            ) as reconnect, mock.patch.object(self.bridge, "emit_event"):
                before = time.monotonic()
                self.assertFalse(self.bridge._qapp_rns_write(entry, b"old"))
                self.assertTrue(started.is_set())
                self.assertLess(time.monotonic() - before, 0.5)
                self.assertIsNone(entry["link"])
                self.assertFalse(entry["established"])
                reconnect.assert_called_once_with(entry)
            new_link = mock.Mock()
            new_writer = mock.Mock(write=mock.Mock(side_effect=lambda data: len(data)))
            entry.update(writer=new_writer, write_lock=threading.Lock(),
                         link=new_link, generation=2, established=True)
            self.assertTrue(self.bridge._qapp_rns_write(entry, b"new"))
            release.set()
            self.assertTrue(completed.wait(0.5))
            new_writer.write.assert_called_once_with(b"new")
            new_link.teardown.assert_not_called()
            old_link.teardown.assert_called_once()
        finally:
            release.set()
            self.bridge._qapp_rns_entries.pop("blocked-stream-test", None)

    def test_waiting_for_stream_lock_has_a_deadline(self):
        lock = threading.Lock()
        lock.acquire()
        entry = {"writer": mock.Mock(), "established": True, "write_lock": lock}
        try:
            with mock.patch.object(self.bridge, "_QAPP_RNS_WRITE_TIMEOUT_SECONDS", 0.05):
                before = time.monotonic()
                self.assertFalse(self.bridge._qapp_rns_write(entry, b"auth"))
                self.assertLess(time.monotonic() - before, 0.5)
            entry["writer"].write.assert_not_called()
        finally:
            lock.release()

    def test_active_realtime_connection_sends_internal_keepalive(self):
        timers = []
        writes = []

        class Timer:
            def __init__(self, delay, callback):
                self.delay = delay
                self.callback = callback
                self.cancelled = False
                self.daemon = False
                timers.append(self)

            def start(self):
                return None

            def cancel(self):
                self.cancelled = True

        entry = {
            "managerKey": "keepalive-test",
            "destination": "00" * 16,
            "connections": {"rns-test"},
            "established": True,
            "generation": 1,
            "next_message_id": 7,
            "keepalive_generation": 0,
            "keepalive_timer": None,
        }
        self.bridge._qapp_rns_entries[entry["managerKey"]] = entry
        try:
            with mock.patch.object(self.bridge.threading, "Timer", Timer), mock.patch.object(
                self.bridge,
                "_qapp_rns_write",
                side_effect=lambda _entry, frame: writes.append(frame) or True,
            ):
                self.bridge._qapp_rns_schedule_keepalive(entry)
                self.assertEqual(timers[0].delay, self.bridge._QAPP_RNS_KEEPALIVE_SECONDS)
                timers[0].callback()

            self.assertEqual(len(writes), 1)
            _version, frame_type, message_id, length = self.bridge._QAPP_RNS_HEADER.unpack_from(writes[0])
            self.assertEqual(frame_type, self.bridge._QAPP_RNS_CONTROL)
            self.assertEqual(message_id, 7)
            self.assertEqual(writes[0][self.bridge._QAPP_RNS_HEADER.size:], b'{"type":"PING"}')
            self.assertEqual(length, len(b'{"type":"PING"}'))
            self.assertEqual(entry["next_message_id"], 8)
            self.assertEqual(len(timers), 2)
        finally:
            timer = entry.get("keepalive_timer")
            if timer is not None:
                timer.cancel()
            self.bridge._qapp_rns_entries.pop(entry["managerKey"], None)

    def test_keepalive_stops_without_logical_connections(self):
        timer = mock.Mock()
        entry = {
            "keepalive_generation": 2,
            "keepalive_timer": timer,
        }

        self.bridge._qapp_rns_cancel_keepalive(entry)

        timer.cancel.assert_called_once_with()
        self.assertIsNone(entry["keepalive_timer"])
        self.assertEqual(entry["keepalive_generation"], 3)

    def test_close_sends_logical_control_without_closing_other_connections(self):
        writes = []
        flushed = threading.Event()

        class Writer:
            def write(self, data):
                writes.append(bytes(data))
                return len(data)

            def flush(self):
                flushed.set()
                return None

        entry = {
            "managerKey": "logical-close-test",
            "destination": "00" * 16,
            "connections": {"rns-one", "rns-two"},
            "established": True,
            "writer": Writer(),
            "write_lock": threading.Lock(),
            "last_used": 0,
            "next_message_id": 41,
            "keepalive_generation": 0,
            "keepalive_timer": None,
            "idle_generation": 0,
            "idle_timer": None,
            "link": mock.Mock(),
        }
        self.bridge._qapp_rns_entries[entry["managerKey"]] = entry
        try:
            with mock.patch.object(self.bridge, "emit_resp") as emit_resp, mock.patch.object(
                self.bridge, "_qapp_rns_schedule_idle"
            ):
                self.bridge.handle_qapp_rns_close("request-1", {
                    "managerKey": entry["managerKey"],
                    "connectionId": "rns-one",
                })

            self.assertTrue(flushed.wait(0.5))
            self.assertEqual(entry["connections"], {"rns-two"})
            self.assertEqual(entry["next_message_id"], 42)
            self.assertEqual(len(writes), 1)
            _version, frame_type, message_id, _length = (
                self.bridge._QAPP_RNS_HEADER.unpack_from(writes[0])
            )
            self.assertEqual(frame_type, self.bridge._QAPP_RNS_CONTROL)
            self.assertEqual(message_id, 41)
            self.assertEqual(
                json.loads(writes[0][self.bridge._QAPP_RNS_HEADER.size:]),
                {"type": "CLOSE", "connectionId": "rns-one"},
            )
            entry["link"].teardown.assert_not_called()
            emit_resp.assert_called_once_with(
                "request-1", True, payload={"state": "CLOSED"}
            )
        finally:
            timer = entry.get("idle_timer")
            if timer is not None:
                timer.cancel()
            self.bridge._qapp_rns_entries.pop(entry["managerKey"], None)

    def test_close_tears_down_failed_link_when_control_cannot_be_written(self):
        class FailingWriter:
            def write(self, _data):
                raise RuntimeError("link failed")

            def flush(self):
                return None

        entry = {
            "managerKey": "logical-close-failure-test",
            "destination": "00" * 16,
            "connections": {"rns-one"},
            "established": True,
            "writer": FailingWriter(),
            "write_lock": threading.Lock(),
            "last_used": 0,
            "next_message_id": 51,
            "keepalive_generation": 0,
            "keepalive_timer": None,
            "idle_generation": 0,
            "idle_timer": None,
            "link": mock.Mock(),
        }
        self.bridge._qapp_rns_entries[entry["managerKey"]] = entry
        original_link = entry["link"]
        try:
            teardown_called = threading.Event()
            with mock.patch.object(self.bridge, "emit_resp"), mock.patch.object(
                self.bridge, "_qapp_rns_schedule_idle"
            ), mock.patch.object(
                self.bridge,
                "_qapp_rns_teardown_failed_close",
                side_effect=lambda *_args: teardown_called.set(),
            ) as teardown:
                self.bridge.handle_qapp_rns_close("request-2", {
                    "managerKey": entry["managerKey"],
                    "connectionId": "rns-one",
                })

                self.assertEqual(entry["connections"], set())
                self.assertTrue(teardown_called.wait(0.5))
                teardown.assert_called_once_with(entry, original_link, "completed")
                original_link.teardown.assert_called_once()
                self.assertFalse(entry["established"])
        finally:
            self.bridge._qapp_rns_entries.pop(entry["managerKey"], None)

    def test_close_releases_lifecycle_lane_when_control_write_stalls(self):
        write_started = threading.Event()
        release_write = threading.Event()

        def stalled_write(_entry, _frame, **_kwargs):
            write_started.set()
            release_write.wait(1.0)
            return True

        entry = {
            "managerKey": "logical-close-stalled-test",
            "destination": "00" * 16,
            "connections": {"rns-one"},
            "established": True,
            "writer": mock.Mock(),
            "write_lock": threading.Lock(),
            "last_used": 0,
            "next_message_id": 61,
            "keepalive_generation": 0,
            "keepalive_timer": None,
            "idle_generation": 0,
            "idle_timer": None,
            "link": mock.Mock(),
        }
        self.bridge._qapp_rns_entries[entry["managerKey"]] = entry
        try:
            teardown_called = threading.Event()
            started_at = time.monotonic()
            with mock.patch.object(
                self.bridge, "_qapp_rns_write", side_effect=stalled_write
            ), mock.patch.object(
                self.bridge, "_QAPP_RNS_CLOSE_WRITE_TIMEOUT_SECONDS", 0.05
            ), mock.patch.object(
                self.bridge, "emit_resp"
            ) as emit_resp, mock.patch.object(
                self.bridge, "_qapp_rns_schedule_idle"
            ), mock.patch.object(
                self.bridge,
                "_qapp_rns_teardown_failed_close",
                side_effect=lambda *_args: teardown_called.set(),
            ) as teardown:
                self.bridge.handle_qapp_rns_close("request-stalled", {
                    "managerKey": entry["managerKey"],
                    "connectionId": "rns-one",
                })
                elapsed = time.monotonic() - started_at

                self.assertLess(elapsed, 0.1)
                self.assertEqual(entry["connections"], set())
                emit_resp.assert_called_once_with(
                    "request-stalled", True, payload={"state": "CLOSED"}
                )
                self.assertTrue(write_started.wait(0.5))
                self.assertTrue(teardown_called.wait(0.5))
                teardown.assert_called_once_with(
                    entry,
                    entry["link"],
                    "send_timeout",
                )
        finally:
            release_write.set()
            self.bridge._qapp_rns_entries.pop(entry["managerKey"], None)

    def test_failed_close_does_not_teardown_a_replacement_link(self):
        stale_link = mock.Mock()
        current_link = mock.Mock()
        entry = {"link": current_link}

        with mock.patch.object(
            self.bridge, "_teardown_reticulum_link_bounded"
        ) as teardown:
            self.bridge._qapp_rns_teardown_failed_close(
                entry,
                stale_link,
                "send_timeout",
            )

        teardown.assert_not_called()

    def test_delayed_close_cannot_write_to_replacement_stream(self):
        old_link = mock.Mock()
        new_link = mock.Mock()
        writer = mock.Mock()
        entry = {"writer": writer, "link": new_link, "established": True,
                 "generation": 2, "write_lock": threading.Lock()}
        self.assertFalse(self.bridge._qapp_rns_write(entry, b"old-close", expected_link=old_link))
        writer.write.assert_not_called()
        new_link.teardown.assert_not_called()

    def test_rpc_response_callback_extracts_request_receipt_response(self):
        emitted = []

        class Receipt:
            def get_response(self):
                return {
                    "protocol": "qortal-example",
                    "version": 1,
                    "items": [],
                }

        class Link:
            def request(self, _path, **options):
                options["response_callback"](Receipt())
                return object()

        entry = {"link": Link(), "active_requests": 0, "last_used": 0}
        payload = {
            "managerKey": "rpc-receipt-test",
            "destination": "00" * 16,
            "path": "/example/status",
            "requestId": "status-test",
            "encoding": "json",
            "payloadBase64": base64.b64encode(b"{}").decode("ascii"),
        }

        with mock.patch.object(self.bridge, "_qapp_rns_entry", return_value=entry), mock.patch.object(
            self.bridge, "_qapp_rns_open_link", return_value=True
        ), mock.patch.object(self.bridge, "_qapp_rns_schedule_idle"), mock.patch.object(
            self.bridge,
            "emit_resp",
            side_effect=lambda request_id, ok, payload=None: emitted.append((request_id, ok, payload)),
        ):
            self.bridge.handle_qapp_rns_request("bridge-request", payload)

        self.assertEqual(len(emitted), 1)
        request_id, ok, response = emitted[0]
        self.assertEqual(request_id, "bridge-request")
        self.assertTrue(ok)
        self.assertEqual(response["encoding"], "json")
        decoded = json.loads(base64.b64decode(response["payloadBase64"]))
        self.assertEqual(
            decoded,
            {"protocol": "qortal-example", "version": 1, "items": []},
        )

    def test_rpc_response_wait_does_not_block_scheduler_worker(self):
        emitted = []
        callbacks = {}

        class Receipt:
            def get_response(self):
                return {"ok": True}

        class Link:
            def request(self, _path, **options):
                callbacks.update(options)
                return object()

        entry = {"link": Link(), "active_requests": 0, "last_used": 0}
        payload = {
            "managerKey": "rpc-async-test",
            "destination": "00" * 16,
            "path": "/example/status",
            "requestId": "status-test",
            "encoding": "json",
            "payloadBase64": base64.b64encode(b"{}").decode("ascii"),
        }

        with mock.patch.object(
            self.bridge, "_qapp_rns_entry", return_value=entry
        ), mock.patch.object(
            self.bridge, "_qapp_rns_open_link", return_value=True
        ), mock.patch.object(
            self.bridge, "_qapp_rns_schedule_idle"
        ), mock.patch.object(
            self.bridge,
            "emit_resp",
            side_effect=lambda request_id, ok, payload=None: emitted.append(
                (request_id, ok, payload)
            ),
        ):
            started = time.monotonic()
            self.bridge.handle_qapp_rns_request("bridge-request", payload)
            elapsed = time.monotonic() - started

            self.assertLess(elapsed, 0.1)
            self.assertEqual(emitted, [])
            self.assertEqual(entry["active_requests"], 1)

            callbacks["response_callback"](Receipt())
            self.assertEqual(len(emitted), 1)
            self.assertEqual(entry["active_requests"], 0)

    def test_rpc_timeout_and_late_callback_complete_only_once(self):
        emitted = []
        callbacks = {}
        timers = []

        class Timer:
            def __init__(self, _delay, callback):
                self.callback = callback
                self.cancelled = False
                self.daemon = False
                timers.append(self)

            def start(self):
                return None

            def cancel(self):
                self.cancelled = True

        class Receipt:
            def get_response(self):
                return {"late": True}

        class Link:
            def request(self, _path, **options):
                callbacks.update(options)
                return object()

        entry = {"link": Link(), "active_requests": 0, "last_used": 0}
        payload = {
            "managerKey": "rpc-timeout-test",
            "destination": "00" * 16,
            "path": "/example/status",
            "requestId": "timeout-test",
        }

        with mock.patch.object(
            self.bridge, "_qapp_rns_entry", return_value=entry
        ), mock.patch.object(
            self.bridge, "_qapp_rns_open_link", return_value=True
        ), mock.patch.object(
            self.bridge, "_qapp_rns_schedule_idle"
        ), mock.patch.object(
            self.bridge.threading, "Timer", Timer
        ), mock.patch.object(
            self.bridge,
            "emit_resp",
            side_effect=lambda request_id, ok, payload=None, error=None: emitted.append(
                (request_id, ok, payload, error)
            ),
        ):
            self.bridge.handle_qapp_rns_request("bridge-request", payload)
            timers[0].callback()
            callbacks["response_callback"](Receipt())

        self.assertEqual(len(emitted), 1)
        self.assertFalse(emitted[0][1])
        self.assertEqual(entry["active_requests"], 0)

    def test_rpc_timer_start_failure_releases_active_request(self):
        emitted = []

        class Timer:
            daemon = False

            def __init__(self, _delay, _callback):
                pass

            def start(self):
                raise RuntimeError("thread unavailable")

            def cancel(self):
                pass

        entry = {"link": object(), "active_requests": 0, "last_used": 0}
        payload = {
            "managerKey": "rpc-timer-failure-test",
            "destination": "00" * 16,
            "path": "/example/status",
            "requestId": "timer-failure-test",
        }

        with mock.patch.object(
            self.bridge, "_qapp_rns_entry", return_value=entry
        ), mock.patch.object(
            self.bridge, "_qapp_rns_open_link", return_value=True
        ), mock.patch.object(
            self.bridge, "_qapp_rns_schedule_idle"
        ), mock.patch.object(
            self.bridge.threading, "Timer", Timer
        ), mock.patch.object(
            self.bridge,
            "emit_resp",
            side_effect=lambda request_id, ok, payload=None, error=None: emitted.append(
                (request_id, ok, payload, error)
            ),
        ):
            self.bridge.handle_qapp_rns_request("bridge-request", payload)

        self.assertEqual(len(emitted), 1)
        self.assertFalse(emitted[0][1])
        self.assertEqual(entry["active_requests"], 0)

    def test_idle_reschedule_replaces_previous_timer(self):
        timers = []

        class Timer:
            def __init__(self, _delay, callback):
                self.callback = callback
                self.cancelled = False
                self.daemon = False
                timers.append(self)

            def start(self):
                return None

            def cancel(self):
                self.cancelled = True

        entry = {
            "managerKey": "idle-timer-test",
            "destination": "00" * 16,
            "idle_generation": 0,
            "idle_timer": None,
        }

        with mock.patch.object(self.bridge.threading, "Timer", Timer):
            self.bridge._qapp_rns_schedule_idle(entry)
            self.bridge._qapp_rns_schedule_idle(entry)

        self.assertEqual(len(timers), 2)
        self.assertTrue(timers[0].cancelled)
        self.assertFalse(timers[1].cancelled)
        self.assertIs(entry["idle_timer"], timers[1])
        self.assertEqual(entry["idle_generation"], 2)

    def test_idle_timer_start_failure_is_best_effort(self):
        class Timer:
            daemon = False

            def __init__(self, _delay, _callback):
                pass

            def start(self):
                raise RuntimeError("thread unavailable")

            def cancel(self):
                pass

        entry = {
            "managerKey": "idle-timer-failure-test",
            "destination": "00" * 16,
            "idle_generation": 0,
            "idle_timer": None,
        }

        with mock.patch.object(self.bridge.threading, "Timer", Timer), mock.patch.object(
            self.bridge, "log"
        ) as log:
            self.bridge._qapp_rns_schedule_idle(entry)

        self.assertIsNone(entry["idle_timer"])
        log.assert_called_once()

    def test_close_while_reconnecting_does_not_resurrect_link(self):
        entry = {
            "managerKey": "close-race-test",
            "connections": {"rns-test"},
            "established": False,
            "reconnect_attempt": 0,
        }
        self.bridge._qapp_rns_entries[entry["managerKey"]] = entry
        opened = mock.Mock()
        try:
            with mock.patch.object(self.bridge, "_qapp_rns_open_link", opened), mock.patch.object(
                self.bridge.secrets, "randbelow", return_value=20
            ):
                self.bridge._qapp_rns_schedule_reconnect(entry)
                entry["connections"].clear()
                time.sleep(0.65)
            opened.assert_not_called()
        finally:
            timer = entry.get("reconnect_timer")
            if timer is not None:
                timer.cancel()
            self.bridge._qapp_rns_entries.pop(entry["managerKey"], None)


class PresenceBridgePacketSendDispatcherTest(unittest.TestCase):
    def setUp(self):
        self.bridge = load_bridge()
        self.dispatchers = []

    def tearDown(self):
        for dispatcher in self.dispatchers:
            dispatcher.stop(timeout_seconds=1.0)
        self.bridge._shutdown.clear()

    def dispatcher(self, workers=2, max_pending=16, max_queue_wait=0.05):
        dispatcher = self.bridge._BoundedKeyedSendDispatcher(
            "test",
            workers,
            max_pending,
            max_queue_wait,
        )
        self.dispatchers.append(dispatcher)
        return dispatcher

    def test_reuses_bounded_workers_across_many_sends(self):
        dispatcher = self.dispatcher(workers=2)
        worker_names = set()

        for _index in range(20):
            status, value, error = dispatcher.submit_and_wait(
                "same-link",
                1.0,
                lambda: worker_names.add(threading.current_thread().name) or True,
            )
            self.assertEqual((status, value, error), ("completed", True, None))

        self.assertLessEqual(len(worker_names), 2)
        self.assertEqual(len(dispatcher._threads), 2)

    def test_serializes_sends_for_the_same_link(self):
        dispatcher = self.dispatcher(workers=2)
        first_started = threading.Event()
        release_first = threading.Event()
        order = []

        def first_send():
            order.append("first-start")
            first_started.set()
            release_first.wait(1.0)
            order.append("first-end")
            return True

        def second_send():
            order.append("second")
            return True

        first_result = []
        second_result = []
        first_caller = threading.Thread(
            target=lambda: first_result.append(
                dispatcher.submit_and_wait("link-a", 1.0, first_send)
            )
        )
        first_caller.start()
        self.assertTrue(first_started.wait(0.5))
        second_caller = threading.Thread(
            target=lambda: second_result.append(
                dispatcher.submit_and_wait("link-a", 1.0, second_send)
            )
        )
        second_caller.start()
        time.sleep(0.03)
        self.assertEqual(order, ["first-start"])
        release_first.set()
        first_caller.join(1.0)
        second_caller.join(1.0)

        self.assertEqual(order, ["first-start", "first-end", "second"])
        self.assertEqual(first_result[0][0], "completed")
        self.assertEqual(second_result[0][0], "completed")

    def test_stuck_link_does_not_block_another_link(self):
        dispatcher = self.dispatcher(workers=2)
        stuck_started = threading.Event()
        release_stuck = threading.Event()

        def stuck_send():
            stuck_started.set()
            release_stuck.wait(1.0)
            return True

        stuck_result = []
        caller = threading.Thread(
            target=lambda: stuck_result.append(
                dispatcher.submit_and_wait("link-a", 0.5, stuck_send)
            )
        )
        caller.start()
        self.assertTrue(stuck_started.wait(0.5))

        other = dispatcher.submit_and_wait("link-b", 0.2, lambda: "sent")
        self.assertEqual(other, ("completed", "sent", None))
        release_stuck.set()
        caller.join(1.0)

    def test_queued_timeout_never_sends_late(self):
        dispatcher = self.dispatcher(workers=1)
        first_started = threading.Event()
        release_first = threading.Event()
        second_ran = threading.Event()

        def first_send():
            first_started.set()
            release_first.wait(1.0)
            return True

        caller = threading.Thread(
            target=lambda: dispatcher.submit_and_wait("link-a", 0.5, first_send)
        )
        caller.start()
        self.assertTrue(first_started.wait(0.5))
        status, _value, _error = dispatcher.submit_and_wait(
            "link-a",
            0.03,
            lambda: second_ran.set(),
        )
        self.assertEqual(status, "queue_timeout")
        release_first.set()
        caller.join(1.0)
        time.sleep(0.05)
        self.assertFalse(second_ran.is_set())

    def test_queue_wait_does_not_consume_send_execution_timeout(self):
        dispatcher = self.dispatcher(
            workers=1,
            max_queue_wait=0.2,
        )
        first_started = threading.Event()
        release_first = threading.Event()

        def first_send():
            first_started.set()
            release_first.wait(1.0)
            return True

        first_caller = threading.Thread(
            target=lambda: dispatcher.submit_and_wait("link-a", 0.5, first_send)
        )
        first_caller.start()
        self.assertTrue(first_started.wait(0.5))

        timer = threading.Timer(0.08, release_first.set)
        timer.start()

        def second_send():
            time.sleep(0.08)
            return "sent"

        result = dispatcher.submit_and_wait("link-a", 0.1, second_send)
        timer.cancel()
        first_caller.join(1.0)
        self.assertEqual(result, ("completed", "sent", None))

    def test_queue_capacity_is_bounded(self):
        dispatcher = self.dispatcher(workers=1, max_pending=1)
        started = threading.Event()
        release = threading.Event()

        def blocked_send():
            started.set()
            release.wait(1.0)
            return True

        caller = threading.Thread(
            target=lambda: dispatcher.submit_and_wait("link-a", 0.5, blocked_send)
        )
        caller.start()
        self.assertTrue(started.wait(0.5))
        self.assertEqual(
            dispatcher.submit_and_wait("link-b", 0.1, lambda: True)[0],
            "queue_full",
        )
        release.set()
        caller.join(1.0)

    def test_stop_immediately_releases_a_queued_caller(self):
        dispatcher = self.dispatcher(
            workers=1,
            max_queue_wait=1.0,
        )
        first_started = threading.Event()
        release_first = threading.Event()

        def blocked_send():
            first_started.set()
            release_first.wait(1.0)
            return True

        first_caller = threading.Thread(
            target=lambda: dispatcher.submit_and_wait("link-a", 1.0, blocked_send)
        )
        first_caller.start()
        self.assertTrue(first_started.wait(0.5))

        second_result = []
        second_caller = threading.Thread(
            target=lambda: second_result.append(
                dispatcher.submit_and_wait("link-a", 1.0, lambda: True)
            )
        )
        second_caller.start()
        time.sleep(0.02)
        dispatcher.stop(timeout_seconds=0.01)
        second_caller.join(0.2)

        self.assertFalse(second_caller.is_alive())
        self.assertEqual(second_result, [("stopped", None, None)])
        release_first.set()
        first_caller.join(1.0)

    def test_local_queue_pressure_does_not_degrade_a_healthy_overlay_link(self):
        link = mock.Mock()
        link_id = "healthy-overlay"
        peer_hash = "ab" * 16
        state = {
            "linkId": link_id,
            "link": link,
            "peerPresenceHash": peer_hash,
            "manager_kind": "overlay",
            "manager_state": self.bridge._LINK_STATE_ESTABLISHED,
        }
        self.bridge._overlay_links_by_id[link_id] = state
        self.bridge._overlay_link_ids_by_object[id(link)] = link_id

        with mock.patch.object(
            self.bridge._control_packet_send_dispatcher,
            "submit_and_wait",
            return_value=("queue_full", None, None),
        ), mock.patch.object(self.bridge.RNS, "Packet"), mock.patch.object(
            self.bridge,
            "log",
        ):
            self.assertFalse(
                self.bridge._send_packet_on_link(link, b"packet", "test")
            )

        self.assertEqual(
            state["manager_state"],
            self.bridge._LINK_STATE_ESTABLISHED,
        )
        self.assertNotIn(peer_hash, self.bridge._overlay_peer_failures)


class PresenceBridgeDeveloperLogFilterTest(unittest.TestCase):
    def setUp(self):
        self.bridge = load_bridge()

    def tearDown(self):
        self.bridge._shutdown.clear()

    def test_fast_resource_trace_respects_developer_log_filter(self):
        with mock.patch.object(self.bridge, "log") as log:
            self.bridge._developer_logs_filtered = True
            self.bridge._resource_session_trace_log("hidden")
            log.assert_not_called()

            self.bridge._developer_logs_filtered = False
            self.bridge._resource_session_trace_log("visible")
            log.assert_called_once_with("visible")

    def test_developer_log_filter_can_be_updated_at_runtime(self):
        with mock.patch.object(self.bridge, "emit_resp") as emit_resp:
            self.bridge.handle_configure_developer_log_filter(
                "request-1",
                {"filtered": False},
            )

        self.assertFalse(self.bridge._developer_logs_filtered)
        emit_resp.assert_called_once_with(
            "request-1",
            True,
            payload={"filtered": False},
        )


class PresenceBridgeOverlayPeerBlockTest(unittest.TestCase):
    def setUp(self):
        self.bridge = load_bridge()
        self.peer_hash = "32" * 16

    def tearDown(self):
        self.bridge._shutdown.clear()

    def test_test_overlay_peer_block_parser_accepts_only_destination_hashes(self):
        self.assertEqual(
            self.bridge._parse_test_blocked_overlay_peers(
                f" {self.peer_hash.upper()},invalid;{'ab' * 16} "
            ),
            {self.peer_hash, "ab" * 16},
        )

    def test_test_block_prevents_overlay_admission_and_outbound_open(self):
        with mock.patch.object(
            self.bridge,
            "_TEST_BLOCKED_OVERLAY_PEERS",
            {self.peer_hash},
        ), mock.patch.object(self.bridge, "log"):
            self.assertFalse(
                self.bridge._overlay_peer_available_for_new_outbound(self.peer_hash)
            )
            self.assertFalse(
                self.bridge._admit_overlay_peer_if_allowed(
                    self.peer_hash,
                    "test",
                    incoming=True,
                )
            )
            self.assertIsNone(
                self.bridge._ensure_overlay_link(
                    self.peer_hash,
                    await_path=False,
                    open_reason="test",
                )
            )

    def test_test_block_closes_an_overlay_link_once_peer_is_known(self):
        state = {"peerPresenceHash": "", "incoming": True}
        with mock.patch.object(
            self.bridge,
            "_TEST_BLOCKED_OVERLAY_PEERS",
            {self.peer_hash},
        ), mock.patch.object(self.bridge, "log"), mock.patch.object(
            self.bridge,
            "_overlay_enqueue_close",
        ) as close:
            self.assertFalse(
                self.bridge._admit_overlay_peer_from_transport(
                    self.peer_hash,
                    "blocked-link",
                    state,
                    "overlay_hello",
                )
            )

        close.assert_called_once_with("blocked-link", "test_peer_blocked")


class PresenceBridgeOwnerLifecycleTest(unittest.TestCase):
    def setUp(self):
        self.bridge = load_bridge()

    def tearDown(self):
        self.bridge._shutdown.clear()

    def test_owner_pid_environment_is_strictly_validated(self):
        with mock.patch.dict(os.environ, {"QORTAL_RETICULUM_OWNER_PID": "4321"}):
            self.assertEqual(self.bridge._owner_pid_from_environment(), 4321)
        for invalid in ("", "not-a-pid", "0", "1", "-5"):
            with self.subTest(invalid=invalid), mock.patch.dict(
                os.environ,
                {"QORTAL_RETICULUM_OWNER_PID": invalid},
            ):
                self.assertEqual(self.bridge._owner_pid_from_environment(), 0)

    @unittest.skipIf(os.name == "nt", "POSIX parent-reparenting behavior")
    def test_owner_watchdog_forces_exit_after_owner_is_lost(self):
        owner_pid = 4321
        self.bridge._shutdown.clear()
        close_monitor = mock.Mock()
        with mock.patch.object(
            self.bridge,
            "_open_posix_owner_monitor",
            return_value=(lambda: False, close_monitor, "test"),
        ), mock.patch.object(self.bridge.time, "sleep") as sleep_mock, mock.patch.object(
            self.bridge.os, "_exit", side_effect=SystemExit(0)
        ) as exit_mock:
            with self.assertRaises(SystemExit):
                self.bridge._owner_watchdog_loop(owner_pid)

        self.assertTrue(self.bridge._shutdown.is_set())
        close_monitor.assert_called_once_with()
        sleep_mock.assert_called_once_with(self.bridge._OWNER_EXIT_GRACE_SECONDS)
        exit_mock.assert_called_once_with(0)

    @unittest.skipIf(os.name == "nt", "POSIX parent-reparenting behavior")
    def test_owner_loss_still_forces_exit_when_stdin_already_started_shutdown(self):
        owner_pid = 4321
        self.bridge._shutdown.set()
        with mock.patch.object(
            self.bridge,
            "_open_posix_owner_monitor",
            return_value=(lambda: False, lambda: None, "test"),
        ), mock.patch.object(self.bridge.time, "sleep"), mock.patch.object(
            self.bridge.os, "_exit", side_effect=SystemExit(0)
        ) as exit_mock:
            with self.assertRaises(SystemExit):
                self.bridge._owner_watchdog_loop(owner_pid)

        exit_mock.assert_called_once_with(0)

    @unittest.skipIf(os.name == "nt", "POSIX parent-reparenting behavior")
    def test_owner_watchdog_leaves_a_live_owner_alone_during_shutdown(self):
        owner_pid = 4321
        self.bridge._shutdown.set()
        close_monitor = mock.Mock()
        with mock.patch.object(
            self.bridge,
            "_open_posix_owner_monitor",
            return_value=(lambda: True, close_monitor, "test"),
        ), mock.patch.object(self.bridge.os, "_exit") as exit_mock:
            self.bridge._owner_watchdog_loop(owner_pid)
        close_monitor.assert_called_once_with()
        exit_mock.assert_not_called()

    @unittest.skipIf(os.name == "nt", "POSIX process monitor")
    def test_owner_monitor_accepts_a_live_process_that_is_not_the_direct_parent(self):
        owner_alive, close_monitor, _kind = self.bridge._open_posix_owner_monitor(
            os.getpid()
        )
        try:
            self.assertTrue(owner_alive())
        finally:
            close_monitor()

    @unittest.skipIf(os.name == "nt", "POSIX process monitor")
    def test_owner_monitor_detects_the_exact_process_exiting(self):
        owner = subprocess.Popen(
            [sys.executable, "-c", "import time; time.sleep(0.1)"]
        )
        owner_alive, close_monitor, _kind = self.bridge._open_posix_owner_monitor(
            owner.pid
        )
        try:
            self.assertTrue(owner_alive())
            owner.wait(timeout=2.0)
            deadline = time.monotonic() + 1.0
            while owner_alive() and time.monotonic() < deadline:
                time.sleep(0.01)
            self.assertFalse(owner_alive())
        finally:
            if owner.poll() is None:
                owner.terminate()
                owner.wait(timeout=2.0)
            close_monitor()

    @unittest.skipUnless(sys.platform.startswith("linux"), "Linux fallback monitor")
    def test_linux_owner_monitor_fallback_rejects_a_reused_pid(self):
        with mock.patch.object(
            self.bridge.os, "pidfd_open", side_effect=OSError("unsupported")
        ), mock.patch.object(
            self.bridge,
            "_linux_process_start_token",
            side_effect=["original-start", "original-start", "replacement-start"],
        ):
            owner_alive, close_monitor, kind = self.bridge._open_posix_owner_monitor(
                4321
            )
            try:
                self.assertEqual(kind, "proc-start")
                self.assertTrue(owner_alive())
                self.assertFalse(owner_alive())
            finally:
                close_monitor()

    def test_macos_owner_monitor_uses_process_exit_events(self):
        class FakeKqueue:
            def __init__(self):
                self.exited = False
                self.closed = False
                self.changes = []

            def control(self, changes, _max_events, _timeout):
                if changes is not None:
                    self.changes.extend(changes)
                    return []
                return ["exit"] if self.exited else []

            def close(self):
                self.closed = True

        fake_kqueue = FakeKqueue()
        with mock.patch.object(self.bridge.sys, "platform", "darwin"), mock.patch.object(
            self.bridge.select, "kqueue", return_value=fake_kqueue, create=True
        ), mock.patch.object(
            self.bridge.select, "kevent", return_value="process-event", create=True
        ), mock.patch.object(
            self.bridge.select, "KQ_FILTER_PROC", 1, create=True
        ), mock.patch.object(
            self.bridge.select, "KQ_EV_ADD", 2, create=True
        ), mock.patch.object(
            self.bridge.select, "KQ_EV_ENABLE", 4, create=True
        ), mock.patch.object(
            self.bridge.select, "KQ_EV_CLEAR", 8, create=True
        ), mock.patch.object(
            self.bridge.select, "KQ_NOTE_EXIT", 16, create=True
        ):
            owner_alive, close_monitor, kind = self.bridge._open_posix_owner_monitor(
                4321
            )
            self.assertEqual(kind, "kqueue")
            self.assertTrue(owner_alive())
            fake_kqueue.exited = True
            self.assertFalse(owner_alive())
            close_monitor()

        self.assertEqual(fake_kqueue.changes, ["process-event"])
        self.assertTrue(fake_kqueue.closed)

    def test_windows_owner_watchdog_uses_the_exact_process_handle(self):
        kernel32 = mock.Mock()
        kernel32.OpenProcess.return_value = 99
        kernel32.WaitForSingleObject.return_value = 0
        fake_windll = mock.Mock(kernel32=kernel32)
        self.bridge._shutdown.clear()

        with mock.patch.object(self.bridge.os, "name", "nt"), mock.patch.object(
            ctypes, "windll", fake_windll, create=True
        ), mock.patch.object(
            self.bridge._shutdown, "wait", return_value=False
        ), mock.patch.object(self.bridge.time, "sleep"), mock.patch.object(
            self.bridge.os, "_exit", side_effect=SystemExit(0)
        ) as exit_mock:
            with self.assertRaises(SystemExit):
                self.bridge._owner_watchdog_loop(4321)

        kernel32.OpenProcess.assert_called_once_with(0x00100000, False, 4321)
        kernel32.WaitForSingleObject.assert_called_once()
        kernel32.CloseHandle.assert_called_once_with(99)
        exit_mock.assert_called_once_with(0)


class ReticulumPathVisibilityTest(unittest.TestCase):
    def setUp(self):
        self.bridge = load_bridge()
        self.destination_hash = bytes.fromhex("11" * 16)

    def test_wait_for_a_path_ends_although_the_clock_is_set_back(self):
        elapsed = 0.0

        def sleep(seconds):
            nonlocal elapsed
            elapsed += seconds
            self.assertLess(elapsed, 3.0, "still waiting")

        for wait in (
            lambda: self.bridge._await_destination_path(b"\xab" * 16, 2.0),
            lambda: self.bridge._await_fresh_destination_path(
                b"\xab" * 16, 2.0, {}, 1_000.0
            )[0],
        ):
            elapsed = 0.0
            with mock.patch.object(
                self.bridge, "_reticulum_local_has_path", return_value=False
            ), mock.patch.object(
                self.bridge, "_reticulum_path_snapshot", return_value={}
            ), mock.patch.object(
                self.bridge.time, "monotonic", lambda: 50.0 + elapsed
            ), mock.patch.object(
                self.bridge.time,
                "time",
                lambda: 1_000.0 + elapsed - (3_600.0 if elapsed > 1.0 else 0.0),
            ), mock.patch.object(self.bridge.time, "sleep", sleep):
                self.assertFalse(wait())
            self.assertAlmostEqual(elapsed, 2.0)

    def test_shared_daemon_path_is_authoritative_when_local_table_misses(self):
        daemon = mock.Mock()
        daemon.is_connected_to_shared_instance = True
        daemon.get_path_snapshot.return_value = {
            "hops": 2,
            "timestamp": time.time(),
        }
        self.bridge._reticulum = daemon

        with mock.patch.object(RNS.Transport, "has_path", return_value=False):
            self.assertTrue(self.bridge._reticulum_has_path(self.destination_hash))
            self.assertTrue(self.bridge._reticulum_has_path(self.destination_hash))

        daemon.get_path_snapshot.assert_called_once_with(self.destination_hash)

    def test_daemon_path_is_not_treated_as_locally_link_ready(self):
        daemon = mock.Mock()
        daemon.is_connected_to_shared_instance = True
        daemon.get_path_snapshot.return_value = {
            "hops": 2,
            "timestamp": time.time(),
        }
        self.bridge._reticulum = daemon

        with mock.patch.object(RNS.Transport, "has_path", return_value=False):
            self.assertTrue(self.bridge._reticulum_has_path(self.destination_hash))
            self.assertFalse(
                self.bridge._reticulum_local_has_path(self.destination_hash)
            )

    def test_resource_link_waits_for_local_path_when_daemon_has_route(self):
        peer_hash = self.destination_hash.hex()
        with mock.patch.object(
            self.bridge,
            "_reticulum_local_has_path",
            return_value=False,
        ), mock.patch.object(
            self.bridge,
            "_reticulum_has_path",
            return_value=True,
        ), mock.patch.object(
            self.bridge,
            "_nudge_cached_reticulum_path",
            return_value=True,
        ) as nudge:
            self.assertFalse(
                self.bridge._request_qchat_file_path(
                    self.destination_hash,
                    peer_hash,
                )
            )

        nudge.assert_called_once_with(
            self.destination_hash,
            peer_hash,
            target="qchat-file-reticulum",
            reason="qchat_file_link_install_local_path",
            cooldown_seconds=self.bridge._LOCAL_PATH_INSTALL_REQUEST_COOLDOWN_SECONDS,
        )

    def test_path_await_requires_local_path_after_daemon_route(self):
        peer_hash = self.destination_hash.hex()
        with mock.patch.object(
            self.bridge,
            "_reticulum_local_has_path",
            side_effect=[False, False, True],
        ), mock.patch.object(
            self.bridge,
            "_reticulum_has_path",
            return_value=True,
        ), mock.patch.object(
            self.bridge,
            "_nudge_cached_reticulum_path",
            return_value=True,
        ) as nudge, mock.patch.object(
            self.bridge.time,
            "sleep",
        ):
            resolved, requested = self.bridge._request_and_await_destination_path(
                self.destination_hash,
                1.0,
                log_context="test_local_path_install",
                peer_key=peer_hash,
                target="test",
            )

        self.assertTrue(resolved)
        self.assertTrue(requested)
        nudge.assert_called_once()

    def test_embedded_instance_uses_local_path_without_rpc(self):
        reticulum = mock.Mock()
        reticulum.is_connected_to_shared_instance = False
        self.bridge._reticulum = reticulum

        with mock.patch.object(RNS.Transport, "has_path", return_value=False):
            self.assertFalse(self.bridge._reticulum_has_path(self.destination_hash))

        reticulum.get_path_snapshot.assert_not_called()

    def test_dropping_path_invalidates_shared_availability_cache(self):
        daemon = mock.Mock()
        daemon.is_connected_to_shared_instance = True
        daemon.get_path_snapshot.side_effect = [
            {"hops": 2, "timestamp": time.time()},
            None,
        ]
        daemon.get_next_hop.return_value = None
        daemon.drop_path.return_value = True
        self.bridge._reticulum = daemon

        with mock.patch.object(RNS.Transport, "has_path", return_value=False), mock.patch.object(
            RNS.Transport, "expire_path", return_value=False
        ), mock.patch.object(RNS.Transport, "mark_path_unresponsive"):
            self.assertTrue(self.bridge._reticulum_has_path(self.destination_hash))
            self.assertTrue(self.bridge._drop_reticulum_path(self.destination_hash))
            self.assertFalse(self.bridge._reticulum_has_path(self.destination_hash))

        self.assertEqual(daemon.get_path_snapshot.call_count, 2)

    def test_game_discovery_miss_nudges_without_dropping_path(self):
        peer_hash = self.destination_hash.hex()
        with mock.patch.object(
            self.bridge,
            "_nudge_cached_reticulum_path",
            return_value=True,
        ) as nudge, mock.patch.object(
            self.bridge,
            "_force_overlay_peer_path_refresh",
        ) as force_refresh:
            self.assertTrue(
                self.bridge._refresh_qortalland_game_path(
                    peer_hash,
                    "game_link_no_path",
                )
            )

        nudge.assert_called_once()
        force_refresh.assert_not_called()

    def test_game_failed_link_can_still_replace_bad_path(self):
        peer_hash = self.destination_hash.hex()
        with mock.patch.object(
            self.bridge,
            "_nudge_cached_reticulum_path",
        ) as nudge, mock.patch.object(
            self.bridge,
            "_force_overlay_peer_path_refresh",
            return_value=True,
        ) as force_refresh:
            self.assertTrue(
                self.bridge._refresh_qortalland_game_path(
                    peer_hash,
                    "game_link_attempt_closed",
                )
            )

        force_refresh.assert_called_once_with(
            peer_hash,
            target="qortalland-game",
            reason="game_link_attempt_closed",
            await_seconds=0.0,
        )
        nudge.assert_not_called()

    def test_new_path_is_asked_for_only_once_rnsd_forgot_the_old_one(self):
        said = []
        table = [b"old way", b"old way", b"old way", None]
        daemon = mock.Mock(is_connected_to_shared_instance=True)
        daemon.drop_path.side_effect = lambda _hash: said.append("drop") or True
        daemon.get_next_hop.side_effect = (
            lambda _hash: said.append("look") or table.pop(0)
        )
        self.bridge._reticulum = daemon
        with mock.patch.object(
            self.bridge.RNS.Transport,
            "request_path",
            side_effect=lambda _hash: said.append("ask"),
        ), mock.patch.object(
            self.bridge.RNS.Transport, "has_path", return_value=True
        ), mock.patch.object(self.bridge.time, "sleep") as sleep:
            self.bridge._request_fresh_link_path(
                self.destination_hash,
                self.destination_hash.hex(),
                target="test",
                reason="test",
                await_seconds=0.0,
                force_refresh=True,
            )

        self.assertEqual(said, ["drop", "look", "look", "look", "look", "ask"])
        self.assertEqual(sleep.call_args_list, [mock.call(0.05)] * 3)

    def test_a_path_that_stays_is_waited_for_a_second_and_a_half_at_most(self):
        clock = [100.0]
        daemon = mock.Mock(is_connected_to_shared_instance=True)
        daemon.drop_path.return_value = True
        daemon.get_next_hop.return_value = b"old way"
        self.bridge._reticulum = daemon

        def sleep(seconds):
            clock[0] += seconds

        with mock.patch.object(
            self.bridge.time, "monotonic", side_effect=lambda: clock[0]
        ), mock.patch.object(self.bridge.time, "sleep", side_effect=sleep):
            self.assertTrue(self.bridge._drop_reticulum_path(self.destination_hash))
        self.assertAlmostEqual(clock[0], 101.5, delta=0.06)

    def test_nothing_waits_where_no_rnsd_holds_the_paths(self):
        own = mock.Mock(is_connected_to_shared_instance=False)
        own.drop_path.return_value = True
        self.bridge._reticulum = own
        with mock.patch.object(self.bridge.time, "sleep") as sleep:
            self.assertTrue(self.bridge._drop_reticulum_path(self.destination_hash))
        own.get_next_hop.assert_not_called()
        sleep.assert_not_called()

    def test_relayed_liveness_does_not_prove_a_direct_path(self):
        peer_hash = self.destination_hash.hex()
        now = time.time()
        self.bridge._peer_lifecycle[peer_hash] = {
            "last_seen_inbound": now,
            "last_send_ok": now,
            "last_request_path_at": None,
            "ts_seed_until": None,
        }

        self.assertFalse(
            self.bridge._peer_has_recent_direct_activity(peer_hash, now=now)
        )

    def test_authenticated_link_activity_proves_a_direct_path(self):
        peer_hash = self.destination_hash.hex()
        now = time.time()
        self.bridge._note_peer_direct_activity(
            peer_hash,
            "rx",
            "test_authenticated_link",
            now=now,
        )

        self.assertTrue(
            self.bridge._peer_has_recent_direct_activity(peer_hash, now=now)
        )
        self.assertEqual(
            self.bridge._peer_lifecycle[peer_hash]["last_direct_rx_at"],
            now,
        )

    def test_future_direct_activity_does_not_prove_a_path_after_clock_rollback(self):
        peer_hash = self.destination_hash.hex()
        now = time.time()
        self.bridge._peer_lifecycle[peer_hash] = {
            "last_direct_rx_at": now + 3600,
            "last_direct_link_send_at": now + 3600,
        }

        self.assertFalse(
            self.bridge._peer_has_recent_direct_activity(peer_hash, now=now)
        )
        self.assertFalse(
            self.bridge._overlay_peer_recently_rx_active(peer_hash, now=now)
        )

    def test_direct_activity_replaces_future_timestamp_after_clock_rollback(self):
        peer_hash = self.destination_hash.hex()
        now = time.time()
        self.bridge._peer_lifecycle[peer_hash] = {
            "last_direct_rx_at": now + 3600,
        }

        self.bridge._note_peer_direct_activity(
            peer_hash,
            "rx",
            "post_clock_rollback_packet",
            now=now,
        )

        self.assertEqual(
            self.bridge._peer_lifecycle[peer_hash]["last_direct_rx_at"],
            now,
        )
        self.assertTrue(
            self.bridge._peer_has_recent_direct_activity(peer_hash, now=now)
        )

    def test_future_cached_path_nudge_does_not_block_route_recovery(self):
        peer_hash = self.destination_hash.hex()
        now = time.time()
        self.bridge._peer_lifecycle[peer_hash] = {
            "last_cached_path_nudge_at": now + 3600,
        }

        with mock.patch.object(
            self.bridge.RNS.Transport,
            "request_path",
        ) as request_path:
            self.assertTrue(
                self.bridge._nudge_cached_reticulum_path(
                    self.destination_hash,
                    peer_hash,
                    target="presence-reticulum",
                    reason="post_clock_rollback",
                    cooldown_seconds=30.0,
                )
            )

        request_path.assert_called_once_with(self.destination_hash)
        self.assertEqual(
            self.bridge._peer_lifecycle[peer_hash]["last_cached_path_nudge_at"],
            mock.ANY,
        )
        self.assertLessEqual(
            self.bridge._peer_lifecycle[peer_hash]["last_cached_path_nudge_at"],
            time.time(),
        )

    def test_direct_link_activity_does_not_clear_overlay_admission_failure(self):
        peer_hash = self.destination_hash.hex()
        now = time.time()
        self.bridge._note_peer_direct_activity(
            peer_hash,
            "rx",
            "first_packet",
            now=now,
        )
        self.bridge._overlay_peer_failures[peer_hash] = {
            "count": 1,
            "last_reason": "stale_path",
        }

        self.bridge._note_peer_direct_activity(
            peer_hash,
            "rx",
            "second_packet",
            now=now + 0.1,
        )

        self.assertIn(peer_hash, self.bridge._overlay_peer_failures)
        self.assertEqual(
            self.bridge._peer_lifecycle[peer_hash]["last_direct_rx_at"],
            now + 0.1,
        )

    def test_authenticated_overlay_activity_clears_both_failure_domains(self):
        peer_hash = self.destination_hash.hex()
        self.bridge._overlay_peer_failures[peer_hash] = {
            "count": 2,
            "last_reason": "destination_closed",
        }
        self.bridge._peer_lifecycle[peer_hash] = {
            "unestablished_link_failures": 3,
            "last_unestablished_link_failure_reason": "timeout",
        }

        self.bridge._note_overlay_peer_alive(peer_hash, "authenticated_hello")

        self.assertNotIn(peer_hash, self.bridge._overlay_peer_failures)
        self.assertNotIn(
            "unestablished_link_failures",
            self.bridge._peer_lifecycle[peer_hash],
        )

    def test_expired_overlay_backoff_keeps_count_for_the_next_failure(self):
        peer_hash = self.destination_hash.hex()
        now = time.time()
        self.bridge._overlay_peer_failures[peer_hash] = {
            "count": 1,
            "last_reason": "destination_closed",
            "last_failure_at": now - 20.0,
            "suppress_until": now - 1.0,
        }

        self.assertFalse(self.bridge._overlay_peer_is_suppressed(peer_hash))
        self.assertIn(peer_hash, self.bridge._overlay_peer_failures)
        self.bridge._note_overlay_peer_failure(peer_hash, "destination_closed")

        state = self.bridge._overlay_peer_failures[peer_hash]
        self.assertEqual(state["count"], 2)
        self.assertGreater(state["suppress_until"], time.time() + 20.0)

    def test_long_idle_overlay_failure_record_is_reset(self):
        peer_hash = self.destination_hash.hex()
        now = time.time()
        self.bridge._overlay_peer_failures[peer_hash] = {
            "count": 8,
            "last_reason": "destination_closed",
            "last_failure_at": now
            - self.bridge._OVERLAY_LINK_FAILURE_RESET_SECONDS
            - 1.0,
            "suppress_until": now - 1.0,
        }

        self.assertFalse(self.bridge._overlay_peer_is_suppressed(peer_hash))
        self.assertNotIn(peer_hash, self.bridge._overlay_peer_failures)

    def test_successful_admitted_overlay_send_clears_failure_backoff(self):
        peer_hash = self.destination_hash.hex()
        link_id = "admitted-overlay"
        link = mock.Mock()
        state = {
            "link": link,
            "peerPresenceHash": peer_hash,
            "established": True,
            "overlay_transport_admitted": True,
        }
        self.bridge._overlay_links_by_id[link_id] = state
        self.bridge._overlay_link_ids_by_object[id(link)] = link_id
        self.bridge._active_overlay_link_id_by_peer_hash[peer_hash] = link_id
        self.bridge._overlay_peer_failures[peer_hash] = {
            "count": 3,
            "last_reason": "packet_send_timeout",
            "last_failure_at": time.time(),
            "suppress_until": time.time() + 60.0,
        }

        with mock.patch.object(
            self.bridge,
            "_overlay_link_is_fanout_usable",
            return_value=True,
        ), mock.patch.object(
            self.bridge,
            "_overlay_link_is_current",
            return_value=True,
        ), mock.patch.object(
            self.bridge,
            "_send_packet_on_link",
            return_value=True,
        ), mock.patch.object(self.bridge, "emit_overlay_link_state"):
            sent = self.bridge._send_wire_to_established_overlay_peer(
                peer_hash,
                b"authenticated-control",
                "test",
            )

        self.assertTrue(sent)
        self.assertNotIn(peer_hash, self.bridge._overlay_peer_failures)

    def test_unproven_cached_overlay_path_is_nudged_once(self):
        peer_hash = self.destination_hash.hex()
        now = time.time()
        self.bridge._peer_lifecycle[peer_hash] = {
            "last_seen_inbound": now,
            "last_send_ok": now,
            "last_request_path_at": None,
            "ts_seed_until": None,
        }
        with mock.patch.object(
            self.bridge,
            "_reticulum_local_has_path",
            return_value=True,
        ), mock.patch.object(
            self.bridge,
            "_nudge_cached_reticulum_path",
            return_value=True,
        ) as nudge:
            self.assertTrue(
                self.bridge._nudge_overlay_link_path(
                    peer_hash,
                    self.destination_hash,
                )
            )

        nudge.assert_called_once_with(
            self.destination_hash,
            peer_hash,
            target="presence-reticulum",
            reason="overlay_link_cached_path_unproven",
            cooldown_seconds=self.bridge._UNPROVEN_CACHED_PATH_NUDGE_COOLDOWN_SECONDS,
        )

    def test_proven_cached_overlay_path_avoids_redundant_nudge(self):
        peer_hash = self.destination_hash.hex()
        self.bridge._note_peer_direct_activity(
            peer_hash,
            "tx",
            "test_authenticated_link",
        )
        with mock.patch.object(
            self.bridge,
            "_reticulum_local_has_path",
            return_value=True,
        ), mock.patch.object(
            self.bridge,
            "_nudge_cached_reticulum_path",
        ) as nudge:
            self.assertTrue(
                self.bridge._nudge_overlay_link_path(
                    peer_hash,
                    self.destination_hash,
                )
            )

        nudge.assert_not_called()

    def test_unproven_cached_path_requests_are_cooled_down(self):
        peer_hash = self.destination_hash.hex()
        self.bridge._peer_lifecycle[peer_hash] = {
            "last_seen_inbound": time.time(),
            "last_request_path_at": None,
            "ts_seed_until": None,
        }
        with mock.patch.object(
            self.bridge,
            "_reticulum_local_has_path",
            return_value=True,
        ), mock.patch.object(RNS.Transport, "request_path") as request_path:
            self.assertTrue(
                self.bridge._nudge_overlay_link_path(
                    peer_hash,
                    self.destination_hash,
                )
            )
            self.assertTrue(
                self.bridge._nudge_overlay_link_path(
                    peer_hash,
                    self.destination_hash,
                )
            )

        request_path.assert_called_once_with(self.destination_hash)

    def test_recent_media_success_avoids_route_rpc(self):
        peer_hash = self.destination_hash.hex()
        state = self.bridge._get_call_media_state(peer_hash)
        state.update({
            "destination_hash_hex": peer_hash,
            "path_state": "fresh",
            "last_send_ok": time.time(),
            "last_send_fail": None,
            "last_inbound_at": None,
        })
        with mock.patch.object(
            self.bridge,
            "_reticulum_has_path",
            side_effect=AssertionError("route lookup should not run for recent traffic"),
        ):
            self.assertEqual(
                self.bridge._classify_call_media_path_state(
                    peer_hash,
                    self.destination_hash,
                ),
                "fresh",
            )


class FakeLink:
    def __init__(self):
        self.closed_callback = None
        self.packet_callback = None
        self.remote_identified_callback = None
        self.resource_strategy = None
        self.resource_callback = None
        self.resource_started_callback = None
        self.resource_concluded_callback = None
        self.teardown_called = False
        self.remote_identity = None

    def get_mdu(self):
        return 4096

    def set_link_closed_callback(self, callback):
        self.closed_callback = callback

    def set_packet_callback(self, callback):
        self.packet_callback = callback

    def set_remote_identified_callback(self, callback):
        self.remote_identified_callback = callback

    def get_remote_identity(self):
        return self.remote_identity

    def set_resource_strategy(self, strategy):
        self.resource_strategy = strategy

    def set_resource_callback(self, callback):
        self.resource_callback = callback

    def set_resource_started_callback(self, callback):
        self.resource_started_callback = callback

    def set_resource_concluded_callback(self, callback):
        self.resource_concluded_callback = callback

    def teardown(self):
        self.teardown_called = True


class FakeChannel:
    def __init__(self):
        self.mdu = 4096
        self.message_types = []
        self.handlers = []
        self.sent = []

    def register_message_type(self, message_type):
        self.message_types.append(message_type)

    def add_message_handler(self, handler):
        self.handlers.append(handler)

    def remove_message_handler(self, handler):
        if handler in self.handlers:
            self.handlers.remove(handler)

    def is_ready_to_send(self):
        return True

    def send(self, message):
        self.sent.append(message)
        return object()


class FakeChannelLink(FakeLink):
    def __init__(self):
        super().__init__()
        self.channel = FakeChannel()

    def get_channel(self):
        return self.channel


class FakeSessionReceipt:
    FAILED = 0
    SENT = 1

    def __init__(self):
        self.progress = 0.0
        self.metadata = None
        self.response = None
        self.cancelled = False
        self.status = self.SENT
        self.concluded_at = None
        self.resource = None
        self.link = None
        self.request_id = None

    def get_progress(self):
        return self.progress

    def get_response(self):
        return self.response

    def cancel(self):
        self.cancelled = True


class FakeSessionLink(FakeLink):
    def __init__(self, link_id=None):
        super().__init__()
        self.link_id = link_id or bytes.fromhex("77" * 16)
        self.requests = []
        self.identified_with = None
        self.remote_identity = None
        self.outgoing_resources = []

    def identify(self, identity):
        self.identified_with = identity

    def get_remote_identity(self):
        return self.remote_identity

    def request(self, path, data=None, **callbacks):
        receipt = FakeSessionReceipt()
        self.requests.append((path, data, callbacks, receipt))
        return receipt


class FakePacket:
    def __init__(self, link):
        self.link = link


class FakeRnsPacket:
    MDU = 500
    ENCRYPTED_MDU = 500
    sent_links = []
    sent_payloads = []

    def __init__(self, link, data, create_receipt=False):
        self.link = link
        self.data = data
        self.create_receipt = create_receipt

    def send(self):
        self.__class__.sent_links.append(self.link)
        self.__class__.sent_payloads.append(self.data)
        return True


class FakeDestination:
    def __init__(self):
        self.hash = bytes.fromhex("44" * 16)


class PresenceBridgeWireEncodingTest(unittest.TestCase):
    def setUp(self):
        self.bridge = load_bridge()
        self.bridge._destination = FakeDestination()

    def test_group_signal_stamps_transport_sender_without_overwriting_payload(self):
        read_state = {
            "y": "d",
            "q": "Q-peer",
            "u": 123,
            "n": 124,
            "p": "public-key",
            "z": "signature",
        }
        encoded = self.bridge._encode_group_signal_wire(
            {"t": "RCHAT", "k": "read_sync", "w": read_state}
        )

        self.assertTrue(encoded["ok"])
        wire = json.loads(encoded["wire_bytes"].decode("utf-8"))
        self.assertEqual(wire["r"], "44" * 16)
        self.assertEqual(wire["w"], read_state)

    def test_group_signal_relay_preserves_original_sender(self):
        encoded = self.bridge._encode_group_signal_wire(
            {"t": "GJ", "r": "11" * 16}
        )

        self.assertTrue(encoded["ok"])
        wire = json.loads(encoded["wire_bytes"].decode("utf-8"))
        self.assertEqual(wire["r"], "11" * 16)

    def test_call_signal_relay_preserves_original_sender(self):
        encoded = self.bridge._encode_call_signal_wire(
            {"t": "CR", "r": "22" * 16}
        )

        self.assertTrue(encoded["ok"])
        wire = json.loads(encoded["wire_bytes"].decode("utf-8"))
        self.assertEqual(wire["r"], "22" * 16)

    def test_route_bound_presence_fits_encrypted_mdu_direct_and_relayed(self):
        origin_raw = bytes.fromhex("55" * 16)
        origin_route = base64.urlsafe_b64encode(origin_raw).decode("ascii").rstrip("=")
        local_route = base64.urlsafe_b64encode(bytes.fromhex("44" * 16)).decode(
            "ascii"
        ).rstrip("=")
        envelope = {
            "type": "PRESENCE_ANNOUNCE",
            "id": "x" * 16,
            "timestamp": 9_999_999_999_999,
            "signature": "z" * 88,
            "payload": {
                "address": "Q" + ("a" * 33),
                "publicKey": "k" * 44,
                "sessionId": "P" + local_route + ("e" * 13),
                "status": "online",
                "clientVersion": "1.0.0",
            },
        }

        direct = self.bridge.make_presence_wire(envelope, 4)
        relayed_envelope = {
            **envelope,
            "payload": {
                **envelope["payload"],
                "sessionId": "P" + origin_route + ("e" * 13),
            },
        }
        relayed = self.bridge.make_presence_wire(
            relayed_envelope,
            3,
            origin_sender_hash="55" * 16,
        )

        self.assertLessEqual(len(direct), self.bridge._MAX_ENCRYPTED_WIRE_BYTES)
        self.assertLessEqual(len(relayed), self.bridge._MAX_ENCRYPTED_WIRE_BYTES)
        self.assertNotIn("o", json.loads(relayed.decode("utf-8")))

    def test_oversized_legacy_presence_is_rejected_before_packet_send(self):
        envelope = {
            "type": "PRESENCE_ANNOUNCE",
            "id": "x" * 36,
            "timestamp": 9_999_999_999_999,
            "signature": "z" * 88,
            "payload": {
                "address": "Q" + ("a" * 33),
                "publicKey": "k" * 44,
                "sessionId": "legacy-session-id".ljust(36, "x"),
                "status": "online",
                "clientVersion": "1.0.0",
            },
        }

        with self.assertRaisesRegex(RuntimeError, "exceeds encrypted MDU"):
            self.bridge.make_presence_wire(envelope, 4)

    def test_stale_route_bound_presence_is_not_republished_after_route_change(self):
        stale_route = base64.urlsafe_b64encode(bytes.fromhex("55" * 16)).decode(
            "ascii"
        ).rstrip("=")
        envelope = {
            "type": "PRESENCE_HEARTBEAT",
            "id": "x" * 16,
            "timestamp": 9_999_999_999_999,
            "signature": "z" * 88,
            "payload": {
                "address": "Q" + ("a" * 33),
                "publicKey": "k" * 44,
                "sessionId": "P" + stale_route + ("e" * 13),
                "status": "online",
            },
        }

        with self.assertRaisesRegex(RuntimeError, "local destination"):
            self.bridge.make_presence_wire(envelope, 4)

    def test_presence_route_binding_decoder_rejects_noncanonical_ids(self):
        route = base64.urlsafe_b64encode(bytes.fromhex("55" * 16)).decode("ascii").rstrip("=")
        session_id = "P" + route + ("e" * 13)
        self.assertEqual(
            self.bridge._presence_route_bound_destination_hash(session_id),
            "55" * 16,
        )
        self.assertIsNone(
            self.bridge._presence_route_bound_destination_hash("P" + ("!" * 35))
        )

    def test_route_bound_presence_recovers_signed_origin_from_relay(self):
        origin_raw = bytes.fromhex("55" * 16)
        self.bridge._known_peers[origin_raw.hex()] = object()
        self.bridge._overlay_peer_failures[origin_raw.hex()] = {
            "count": 2,
            "last_reason": "test",
        }
        route = base64.urlsafe_b64encode(origin_raw).decode("ascii").rstrip("=")
        emitted = []
        message = {
            "t": "PRESENCE_HEARTBEAT",
            "i": "x" * 16,
            "a": "Q" + ("a" * 33),
            "k": "k" * 44,
            "n": "P" + route + ("e" * 13),
            "m": 9_999_999_999_999,
            "g": "z" * 88,
            "r": "44" * 16,
            "s": "online",
            "q": 3,
        }

        with mock.patch.object(
            self.bridge,
            "emit_event",
            side_effect=lambda event, payload: emitted.append((event, payload)),
        ):
            accepted = self.bridge._emit_presence_message(message, "relay-link")

        self.assertTrue(accepted)
        self.assertEqual(emitted[0][0], "presence_message")
        self.assertEqual(
            emitted[0][1]["route"],
            {
                "kind": "reticulum",
                "destinationHash": "55" * 16,
                "viaDestinationHash": "44" * 16,
                "overlayHopsRemaining": 3,
                "linkId": "relay-link",
            },
        )
        origin = "55" * 16
        relay = "44" * 16
        self.assertIn(origin, self.bridge._peer_lifecycle)
        self.assertNotIn(
            "last_direct_rx_at",
            self.bridge._peer_lifecycle[origin],
        )
        self.assertFalse(self.bridge._peer_has_recent_direct_activity(origin))
        self.assertIn(origin, self.bridge._overlay_peer_failures)
        self.assertNotEqual(origin, relay)

    def test_relayed_call_sender_is_recalled_without_direct_route_claim(self):
        origin = "55" * 16
        relay = "44" * 16
        with mock.patch.object(
            self.bridge,
            "ensure_known_peer_from_recall",
            return_value=True,
        ) as recall, mock.patch.object(self.bridge, "emit_event"):
            self.assertTrue(
                self.bridge._emit_call_bridge_message(
                    {"t": "CR", "r": origin},
                    relay,
                    "relay-link",
                )
            )

        recall.assert_called_once_with(origin, "recall")
        self.assertFalse(self.bridge._peer_has_recent_direct_activity(origin))


class PresenceBridgeReticulumChatInboundDedupTest(unittest.TestCase):
    def setUp(self):
        self.bridge = load_bridge()

    def test_obsolete_control_is_discarded_before_ipc(self):
        with mock.patch.object(
            self.bridge,
            "ensure_known_peer_from_recall",
        ) as recall, mock.patch.object(self.bridge, "emit_event") as emit:
            accepted = self.bridge._emit_call_bridge_message(
                {
                    "t": "RCHAT",
                    "k": "author_tree_req_v3",
                    "r": "aa" * 16,
                },
                "bb" * 16,
                "overlay-link",
            )

        self.assertTrue(accepted)
        recall.assert_not_called()
        emit.assert_not_called()

    def test_invalid_chat_kind_is_discarded_before_identity_or_ipc_work(self):
        with mock.patch.object(
            self.bridge,
            "ensure_known_peer_from_recall",
        ) as recall, mock.patch.object(self.bridge, "emit_event") as emit:
            accepted = self.bridge._emit_call_bridge_message(
                {
                    "t": "RCHAT",
                    "k": "x" * 65,
                    "r": "aa" * 16,
                },
                "bb" * 16,
                "overlay-link",
            )

        self.assertTrue(accepted)
        recall.assert_not_called()
        emit.assert_not_called()

    def test_chat_ingress_diagnostics_are_aggregated_and_filterable(self):
        message = {
            "t": "RCHAT",
            "k": "typing",
            "g": 73,
            "c": "general",
            "a": "Qsender",
            "ts": 123_456,
            "active": True,
        }
        with mock.patch.object(self.bridge, "emit_event"), mock.patch.object(
            self.bridge, "log"
        ) as log, mock.patch.object(
            self.bridge.time,
            "monotonic",
            side_effect=[10.0, 10.0, 10.0, 21.0, 21.0, 21.0],
        ):
            self.bridge._developer_logs_filtered = False
            self.assertTrue(self.bridge._emit_call_bridge_message(message))
            self.assertTrue(
                self.bridge._emit_call_bridge_message({**message, "ts": 123_457})
            )

        log.assert_called_once()
        summary = log.call_args.args[0]
        self.assertIn("target=reticulum-chat-inbound-summary", summary)
        self.assertIn("messages=2", summary)
        self.assertIn("typing:2", summary)

    def test_overlay_callback_dispatch_coalesces_queued_exact_duplicates(self):
        queued = []

        def capture(*args, **kwargs):
            queued.append((args, kwargs))
            return True

        callback = mock.Mock()
        packet = mock.Mock()
        packet.link = mock.Mock(link_id=b"same-link")
        with mock.patch.object(
            self.bridge,
            "_enqueue_scheduler_task",
            side_effect=capture,
        ):
            self.bridge._dispatch_bounded_rns_packet_callback(
                "overlay", "same-link", callback, b"same-wire", packet
            )
            self.bridge._dispatch_bounded_rns_packet_callback(
                "overlay", "same-link", callback, b"same-wire", packet
            )

        self.assertEqual(len(queued), 1)
        task_args = queued[0][0]
        task_args[2](*task_args[3:])
        callback.assert_called_once_with(b"same-wire", packet)
        self.assertEqual(self.bridge._rns_overlay_callback_pending_keys, set())

    def test_land_call_control_dispatch_never_uses_media_eviction(self):
        with mock.patch.object(
            self.bridge,
            "_enqueue_scheduler_task",
            return_value=True,
        ) as enqueue:
            self.bridge._dispatch_bounded_rns_packet_callback(
                "land-call",
                "land-link",
                mock.Mock(),
                b"call-control",
                mock.Mock(),
            )

        self.assertTrue(enqueue.call_args.args[0].startswith("rns-overlay-callback-"))
        self.assertFalse(enqueue.call_args.kwargs["drop_oldest"])

    def test_queued_classifier_packet_uses_the_new_permanent_handler(self):
        queued = []

        def capture(*args, **kwargs):
            queued.append((args, kwargs))
            return True

        permanent_callback = mock.Mock()
        link = mock.Mock()
        packet = mock.Mock(link=link)

        def classify_first(message, received_packet):
            self.assertEqual(message, b"hello")
            self.assertIs(received_packet, packet)
            link.callbacks.packet = permanent_callback

        link.callbacks.packet = classify_first
        with mock.patch.object(
            self.bridge,
            "_enqueue_scheduler_task",
            side_effect=capture,
        ):
            self.bridge._dispatch_bounded_rns_packet_callback(
                "classify", "new-link", classify_first, b"hello", packet
            )
            self.bridge._dispatch_bounded_rns_packet_callback(
                "classify", "new-link", classify_first, b"next", packet
            )

        self.assertEqual(len(queued), 2)
        for task_args, _task_kwargs in queued:
            task_args[2](*task_args[3:])
        permanent_callback.assert_called_once_with(b"next", packet)

    def test_identity_request_dedup_ignores_route_fields(self):
        request = {
            "t": "RCHAT",
            "k": "identity_req",
            "d": "dd" * 16,
            "rid": "11" * 12,
            "h": 0,
            "m": 5,
            "x": int((time.time() + 30) * 1000),
        }

        self.assertFalse(
            self.bridge._should_drop_duplicate_reticulum_chat_inbound(request)
        )
        self.assertTrue(
            self.bridge._should_drop_duplicate_reticulum_chat_inbound(
                {**request, "h": 3, "r": "aa" * 16}
            )
        )

    def test_dm_discovery_dedup_uses_stable_request_id(self):
        notify = {
            "t": "RCHAT",
            "k": "dm_notify",
            "d": {
                "q": "11" * 4,
                "p": "author-public-key",
                "h": 0,
                "b": "Qrecipient",
            },
            "r": "aa" * 16,
        }

        self.assertFalse(
            self.bridge._should_drop_duplicate_reticulum_chat_inbound(notify)
        )
        self.assertTrue(
            self.bridge._should_drop_duplicate_reticulum_chat_inbound(
                {
                    **notify,
                    "r": "bb" * 16,
                    "d": {**notify["d"], "h": 4},
                }
            )
        )
        self.assertFalse(
            self.bridge._should_drop_duplicate_reticulum_chat_inbound(
                {**notify, "d": {**notify["d"], "q": "22" * 4}}
            )
        )

    def test_event_resource_offer_dedup_keeps_distinct_transfers(self):
        offer = {
            "t": "RCHAT",
            "k": "event_offer",
            "g": 73,
            "o": {
                "x": "transfer-one",
                "id": "event-one",
                "rr": "request-one",
                "sp": "aa" * 16,
            },
        }

        self.assertFalse(
            self.bridge._should_drop_duplicate_reticulum_chat_inbound(offer)
        )
        self.assertTrue(
            self.bridge._should_drop_duplicate_reticulum_chat_inbound(
                {**offer, "r": "bb" * 16}
            )
        )
        self.assertFalse(
            self.bridge._should_drop_duplicate_reticulum_chat_inbound(
                {
                    **offer,
                    "o": {**offer["o"], "x": "transfer-two"},
                }
            )
        )

    def test_event_page_offer_dedup_keeps_distinct_requests(self):
        offer = {
            "t": "RCHAT",
            "k": "event_page_offer",
            "g": 73,
            "p": {
                "x": "page-transfer",
                "ph": "ab" * 32,
                "rr": "request-one",
                "sp": "aa" * 16,
            },
        }

        self.assertFalse(
            self.bridge._should_drop_duplicate_reticulum_chat_inbound(offer)
        )
        self.assertTrue(
            self.bridge._should_drop_duplicate_reticulum_chat_inbound(offer)
        )
        self.assertFalse(
            self.bridge._should_drop_duplicate_reticulum_chat_inbound(
                {
                    **offer,
                    "p": {**offer["p"], "rr": "request-two"},
                }
            )
        )

    def test_group_subscription_dedup_preserves_a_better_hop_count(self):
        subscription = {
            "t": "RCHAT",
            "k": "group_sub",
            "groups": [73, 74],
            "mode": "summary",
            "q": "11" * 8,
            "o": "aa" * 16,
            "h": 3,
        }

        self.assertFalse(
            self.bridge._should_drop_duplicate_reticulum_chat_inbound(subscription)
        )
        self.assertTrue(
            self.bridge._should_drop_duplicate_reticulum_chat_inbound(
                {**subscription, "r": "bb" * 16}
            )
        )
        self.assertFalse(
            self.bridge._should_drop_duplicate_reticulum_chat_inbound(
                {**subscription, "h": 1, "r": "cc" * 16}
            )
        )

    def test_group_state_digest_dedup_ignores_refresh_time_but_keeps_providers(self):
        digest = {
            "t": "RCHAT",
            "v": 3,
            "k": "group_state_digest_v3",
            "g": 73,
            "o": "aa" * 16,
            "d": {
                "latest": {"id": "event-one", "ts": 123_456},
                "eventHash": "11" * 32,
                "generatedAt": 200_000,
            },
        }

        self.assertFalse(
            self.bridge._should_drop_duplicate_reticulum_chat_inbound(digest)
        )
        self.assertTrue(
            self.bridge._should_drop_duplicate_reticulum_chat_inbound(
                {
                    **digest,
                    "r": "cc" * 16,
                    "d": {**digest["d"], "generatedAt": 201_000},
                }
            )
        )
        self.assertFalse(
            self.bridge._should_drop_duplicate_reticulum_chat_inbound(
                {**digest, "o": "bb" * 16}
            )
        )

        self.assertFalse(
            self.bridge._should_drop_duplicate_reticulum_chat_inbound(
                {**digest, "d": {**digest["d"], "eventHash": "22" * 32}}
            )
        )

        direct_digest = {**digest, "g": 74}
        direct_digest.pop("o", None)
        self.assertFalse(
            self.bridge._should_drop_duplicate_reticulum_chat_inbound(
                direct_digest, "cc" * 16
            )
        )
        self.assertTrue(
            self.bridge._should_drop_duplicate_reticulum_chat_inbound(
                {
                    **direct_digest,
                    "d": {**direct_digest["d"], "generatedAt": 202_000},
                },
                "cc" * 16,
            )
        )
        self.assertFalse(
            self.bridge._should_drop_duplicate_reticulum_chat_inbound(
                direct_digest, "dd" * 16
            )
        )

    def test_event_notice_burst_dedup_ignores_overlay_route_fields(self):
        notice = {
            "id": "event-one",
            "sp": "aa" * 16,
            "a": "Qauthor",
            "pk": "public-key",
            "ts": 123_456,
            "z": 321,
            "sig": "signed-notice",
        }
        wire = {
            "t": "RCHAT",
            "v": 3,
            "k": "event_notice_v3",
            "g": 73,
            "n": notice,
            "r": "bb" * 16,
        }

        self.assertFalse(
            self.bridge._should_drop_duplicate_reticulum_chat_inbound(wire)
        )
        self.assertTrue(
            self.bridge._should_drop_duplicate_reticulum_chat_inbound(
                {**wire, "r": "cc" * 16, "o": "dd" * 16, "h": 4}
            )
        )
        self.assertFalse(
            self.bridge._should_drop_duplicate_reticulum_chat_inbound(
                {**wire, "n": {**notice, "id": "event-two"}}
            )
        )
        self.assertFalse(
            self.bridge._should_drop_duplicate_reticulum_chat_inbound(
                {**wire, "g": 74}
            )
        )

    def test_typing_dedup_ignores_origin_hops_and_ingress_sender(self):
        typing = {
            "t": "RCHAT",
            "k": "typing",
            "g": 73,
            "c": "general",
            "a": "Qsender",
            "ts": 123_456,
            "active": True,
            "o": "aa" * 16,
            "h": 1,
            "r": "bb" * 16,
        }

        self.assertFalse(
            self.bridge._should_drop_duplicate_reticulum_chat_inbound(typing)
        )
        self.assertTrue(
            self.bridge._should_drop_duplicate_reticulum_chat_inbound(
                {**typing, "o": "cc" * 16, "h": 4, "r": "dd" * 16}
            )
        )
        self.assertFalse(
            self.bridge._should_drop_duplicate_reticulum_chat_inbound(
                {**typing, "ts": 123_457}
            )
        )

    def test_qortalland_control_dedup_ignores_mesh_route_fields(self):
        self.bridge._reticulum_chat_inbound_dedup["identity-sentinel"] = (
            time.monotonic() + 60.0
        )
        control = {
            "t": "RCHAT",
            "k": "lc",
            "g": 73,
            "y": "g",
            "c": "game-match-id",
            "a": "QplayerOne",
            "b": "QplayerTwo",
            "u": "park",
            "s": 123_456,
            "o": "aa" * 16,
            "h": 0,
            "r": "bb" * 16,
        }

        self.assertFalse(
            self.bridge._should_drop_duplicate_reticulum_chat_inbound(control)
        )
        self.assertTrue(
            self.bridge._should_drop_duplicate_reticulum_chat_inbound(
                {**control, "o": "cc" * 16, "h": 5, "r": "dd" * 16}
            )
        )
        self.assertFalse(
            self.bridge._should_drop_duplicate_reticulum_chat_inbound(
                {**control, "s": 123_457}
            )
        )
        self.assertEqual(
            list(self.bridge._reticulum_chat_inbound_dedup),
            ["identity-sentinel"],
        )
        self.assertEqual(
            len(self.bridge._reticulum_chat_routed_control_dedup),
            2,
        )

    def test_qortalland_control_dedup_pressure_is_bounded_and_isolated(self):
        self.bridge._RETICULUM_CHAT_ROUTED_CONTROL_DEDUP_MAX = 3
        self.bridge._reticulum_chat_inbound_dedup["identity-sentinel"] = (
            time.monotonic() + 60.0
        )
        base = {
            "t": "RCHAT",
            "k": "lc",
            "g": 73,
            "y": "g",
            "c": "game-match-id",
            "a": "QplayerOne",
            "b": "QplayerTwo",
            "s": 123_456,
        }

        for offset in range(4):
            self.assertFalse(
                self.bridge._should_drop_duplicate_reticulum_chat_inbound(
                    {**base, "s": base["s"] + offset}
                )
            )

        self.assertEqual(
            len(self.bridge._reticulum_chat_routed_control_dedup),
            3,
        )
        self.assertEqual(
            list(self.bridge._reticulum_chat_inbound_dedup),
            ["identity-sentinel"],
        )


class PresenceBridgeLandStateFastPathTest(unittest.TestCase):
    def setUp(self):
        self.bridge = load_bridge()
        self.bridge._destination = FakeDestination()
        self.group_id = 73
        self.author = "Q-land-author"
        self.session_id = "land-session"
        self.source_hash = "11" * 16
        self.target_hash = "22" * 16
        self.origin = "AQIDBAUGBwgJCgsMDQ4PEA"
        self.private_key = RNS.Cryptography.Ed25519PrivateKey.generate()
        public_key = self.private_key.public_key().public_bytes()
        expires_at = int((time.time() + 60) * 1000)
        self.bridge._configure_land_state_forwarding(
            [
                {
                    "groupId": self.group_id,
                    "targets": [
                        {
                            "peerPresenceHash": self.target_hash,
                            "expiresAt": expires_at,
                        }
                    ],
                }
            ],
            [
                {
                    "groupId": self.group_id,
                    "authorAddress": self.author,
                    "sessionId": self.session_id,
                    "ephemeralPublicKey": base58_encode(public_key),
                    "expiresAt": expires_at,
                }
            ],
            7,
        )

    def state(self, sequence=1, signature=None):
        timestamp = int(time.time() * 1000)
        fields = {
            "afk": True,
            "authorAddress": self.author,
            "direction": "r",
            "dnd": True,
            "groupId": self.group_id,
            "movement": "walk",
            "roomId": "room",
            "sequence": sequence,
            "sessionId": self.session_id,
            "skinId": 4,
            "timestamp": timestamp,
            "type": "QORTAL_LAND_STATE",
            "x": 50,
            "y": 60,
        }
        signed_bytes = json.dumps(
            fields,
            ensure_ascii=False,
            separators=(",", ":"),
            sort_keys=True,
        ).encode("utf-8")
        encoded_signature = signature
        if encoded_signature is None:
            encoded_signature = base58_encode(
                self.private_key.sign(signed_bytes)
            )
        return {
            "t": "RCHAT",
            "k": "land_state",
            "g": self.group_id,
            "a": self.author,
            "s": self.session_id,
            "q": sequence,
            "x": 50,
            "y": 60,
            "u": "room",
            "d": "r",
            "m": "walk",
            "v": 3,
            "i": 4,
            "ts": timestamp,
            "z": encoded_signature,
            "o": self.origin,
            "h": 1,
        }

    def queue_without_scheduler(self, message):
        with mock.patch.object(
            self.bridge,
            "_enqueue_scheduler_task",
            return_value=True,
        ):
            queued = self.bridge._queue_land_state_fast_path(
                message,
                self.source_hash,
                "source-link",
            )
        self.assertTrue(queued)
        return next(reversed(self.bridge._land_state_forward_pending))

    def test_preserves_full_origin_and_reports_the_forwarding_revision(self):
        message = self.state()
        pending_key = self.queue_without_scheduler(message)
        emitted = []
        sent = []
        with mock.patch.object(
            self.bridge,
            "_send_wire_to_established_overlay_peer",
            side_effect=lambda peer, wire, _traffic: sent.append((peer, wire)) or True,
        ), mock.patch.object(
            self.bridge,
            "_emit_call_bridge_message",
            side_effect=lambda *args, **kwargs: emitted.append((args, kwargs)) or True,
        ):
            self.bridge._process_land_state_fast_path(pending_key)

        self.assertEqual(len(sent), 1)
        forwarded = json.loads(sent[0][1].decode("utf-8"))
        self.assertEqual(forwarded["o"], self.origin)
        self.assertEqual(forwarded["v"], 3)
        self.assertEqual(forwarded["i"], 4)
        self.assertTrue(emitted[0][1]["land_state_fast_forwarded"])
        self.assertEqual(emitted[0][1]["land_state_forwarding_revision"], 7)

    def test_destination_hash_matching_requires_exact_hash_equivalence(self):
        full_hash = "0102030405060708090a0b0c0d0e0f10"
        same_prefix = "01020304" + ("ff" * 12)

        self.assertTrue(
            self.bridge._land_state_hash_matches(self.origin, full_hash)
        )
        self.assertFalse(
            self.bridge._land_state_hash_matches(full_hash, same_prefix)
        )

    def test_invalid_origin_is_replaced_with_the_verified_ingress_peer(self):
        message = self.state()
        message["o"] = "invalid"
        pending_key = self.queue_without_scheduler(message)
        sent = []
        with mock.patch.object(
            self.bridge,
            "_send_wire_to_established_overlay_peer",
            side_effect=lambda peer, wire, _traffic: sent.append((peer, wire)) or True,
        ), mock.patch.object(
            self.bridge,
            "_emit_call_bridge_message",
            return_value=True,
        ):
            self.bridge._process_land_state_fast_path(pending_key)

        self.assertEqual(len(sent), 1)
        forwarded = json.loads(sent[0][1].decode("utf-8"))
        self.assertEqual(forwarded["o"], self.source_hash)

    def test_route_revision_change_forces_electron_fallback(self):
        pending_key = self.queue_without_scheduler(self.state())
        emitted = []

        def send_and_change_revision(_peer, _wire, _traffic):
            self.bridge._land_state_forwarding_revision = 8
            return True

        with mock.patch.object(
            self.bridge,
            "_send_wire_to_established_overlay_peer",
            side_effect=send_and_change_revision,
        ), mock.patch.object(
            self.bridge,
            "_emit_call_bridge_message",
            side_effect=lambda *args, **kwargs: emitted.append((args, kwargs)) or True,
        ):
            self.bridge._process_land_state_fast_path(pending_key)

        self.assertFalse(emitted[0][1]["land_state_fast_forwarded"])
        self.assertIsNone(emitted[0][1]["land_state_forwarding_revision"])

    def test_unverified_higher_sequence_does_not_replace_pending_valid_state(self):
        valid_key = self.queue_without_scheduler(self.state(sequence=1))
        invalid_key = self.queue_without_scheduler(
            self.state(sequence=999, signature="invalid")
        )
        self.assertEqual(len(self.bridge._land_state_forward_pending), 2)
        emitted = []
        with mock.patch.object(
            self.bridge,
            "_send_wire_to_established_overlay_peer",
            return_value=True,
        ) as send, mock.patch.object(
            self.bridge,
            "_emit_call_bridge_message",
            side_effect=lambda *args, **kwargs: emitted.append((args, kwargs)) or True,
        ):
            self.bridge._process_land_state_fast_path(valid_key)
            self.bridge._process_land_state_fast_path(invalid_key)

        self.assertEqual(send.call_count, 1)
        self.assertEqual(len(emitted), 1)

    def test_oversized_target_plan_falls_back_instead_of_installing_part_of_it(self):
        expires_at = int((time.time() + 60) * 1000)
        targets = [
            {
                "peerPresenceHash": f"{index:032x}",
                "expiresAt": expires_at,
            }
            for index in range(
                1,
                self.bridge._LAND_STATE_FORWARDING_MAX_TARGETS_PER_GROUP + 2,
            )
        ]
        self.bridge._configure_land_state_forwarding(
            [{"groupId": self.group_id, "targets": targets}],
            [],
            8,
        )
        self.assertNotIn(
            self.group_id,
            self.bridge._land_state_forwarding_plans,
        )

    def test_sequence_zero_is_forwarded_only_once(self):
        message = self.state(sequence=0)
        emitted = []
        with mock.patch.object(
            self.bridge,
            "_send_wire_to_established_overlay_peer",
            return_value=True,
        ) as send, mock.patch.object(
            self.bridge,
            "_emit_call_bridge_message",
            side_effect=lambda *args, **kwargs: emitted.append((args, kwargs)) or True,
        ):
            self.bridge._process_land_state_fast_path(
                self.queue_without_scheduler(message)
            )
            self.bridge._process_land_state_fast_path(
                self.queue_without_scheduler(message)
            )

        self.assertEqual(send.call_count, 1)
        self.assertEqual(len(emitted), 1)


class PresenceBridgeAudioForwardFastPathTest(unittest.TestCase):
    def setUp(self):
        self.bridge = load_bridge()
        self.room_id = "gcall-qortal-716"
        self.source_hash = "11" * 16
        self.target_hash = "22" * 16

    def plan(self, ingress_link="source-link", target_link="target-link"):
        return {
            "roomId": self.room_id,
            "topologyEpoch": 7,
            "rules": [
                {
                    "sourceAddress": "Q-source",
                    "ingress": {
                        "address": "Q-source",
                        "transport": "link",
                        "linkId": ingress_link,
                        "peerPresenceHash": self.source_hash,
                        "peerDestinationHash": self.source_hash,
                    },
                    "targets": [
                        {
                            "address": "Q-target",
                            "transport": "link",
                            "linkId": target_link,
                            "peerPresenceHash": self.target_hash,
                            "peerDestinationHash": self.target_hash,
                        }
                    ],
                }
            ],
        }

    def test_exact_verified_ingress_forwards_unchanged_media(self):
        rooms, rules = self.bridge._configure_audio_forwarding_plans([self.plan()])
        self.assertEqual((rooms, rules), (1, 1))
        captured = []
        with mock.patch.object(
            self.bridge,
            "_audio_data_plane_broadcast_inbound_audio",
            return_value=True,
        ), mock.patch.object(
            self.bridge,
            "_put_audio_decoded_batch_keep_newest",
            side_effect=lambda frames: captured.extend(frames) or True,
        ):
            handled = self.bridge._try_group_audio_forward_fast_path(
                self.room_id,
                "source-link",
                self.source_hash,
                self.source_hash,
                1234,
                b"encrypted-media",
                b"inbound-batch",
            )
        self.assertTrue(handled)
        self.assertEqual(len(captured), 1)
        self.assertEqual(captured[0][0], "target-link")
        self.assertEqual(captured[0][1], self.room_id)
        self.assertEqual(captured[0][5], b"encrypted-media")

    def test_link_media_does_not_fall_back_to_hash_matching(self):
        self.bridge._configure_audio_forwarding_plans([self.plan()])
        with mock.patch.object(
            self.bridge,
            "_audio_data_plane_broadcast_inbound_audio",
        ) as broadcast:
            handled = self.bridge._try_group_audio_forward_fast_path(
                self.room_id,
                "unverified-link",
                self.source_hash,
                self.source_hash,
                1234,
                b"encrypted-media",
                b"inbound-batch",
            )
        self.assertFalse(handled)
        broadcast.assert_not_called()

    def test_packet_media_matches_only_the_configured_peer_hash(self):
        plan = self.plan()
        ingress = plan["rules"][0]["ingress"]
        ingress["transport"] = "packet"
        ingress["linkId"] = ""
        self.bridge._configure_audio_forwarding_plans([plan])
        captured = []
        with mock.patch.object(
            self.bridge,
            "_audio_data_plane_broadcast_inbound_audio",
            return_value=True,
        ), mock.patch.object(
            self.bridge,
            "_put_audio_decoded_batch_keep_newest",
            side_effect=lambda frames: captured.extend(frames) or True,
        ):
            handled = self.bridge._try_group_audio_forward_fast_path(
                self.room_id,
                "",
                self.source_hash,
                "",
                1234,
                b"encrypted-media",
                b"inbound-batch",
            )
            rejected = self.bridge._try_group_audio_forward_fast_path(
                self.room_id,
                "",
                "33" * 16,
                "",
                1235,
                b"other-media",
                b"other-batch",
            )
        self.assertTrue(handled)
        self.assertFalse(rejected)
        self.assertEqual(len(captured), 1)

    def test_forward_queue_rejection_does_not_duplicate_local_delivery(self):
        self.bridge._configure_audio_forwarding_plans([self.plan()])
        with mock.patch.object(
            self.bridge,
            "_audio_data_plane_broadcast_inbound_audio",
            return_value=True,
        ), mock.patch.object(
            self.bridge,
            "_put_audio_decoded_batch_keep_newest",
            return_value=False,
        ):
            handled = self.bridge._try_group_audio_forward_fast_path(
                self.room_id,
                "source-link",
                self.source_hash,
                self.source_hash,
                1234,
                b"encrypted-media",
                b"inbound-batch",
            )
        self.assertTrue(handled)

    def test_plan_replacement_removes_stale_room_and_loop_target(self):
        loop_plan = self.plan(target_link="source-link")
        rooms, rules = self.bridge._configure_audio_forwarding_plans([loop_plan])
        self.assertEqual((rooms, rules), (1, 1))
        stored_rule = self.bridge._audio_forwarding_plans_by_room[self.room_id][
            "rules"
        ][0]
        self.assertEqual(stored_rule["targets"], [])

        rooms, rules = self.bridge._configure_audio_forwarding_plans([])
        self.assertEqual((rooms, rules), (0, 0))
        self.assertNotIn(self.room_id, self.bridge._audio_forwarding_plans_by_room)


class PresenceBridgeOverlayAudioPromotionTest(unittest.TestCase):
    def setUp(self):
        self.bridge = load_bridge()
        self.sender_peer_hash = "22" * 16
        self.original_rns_packet = RNS.Packet

    def tearDown(self):
        RNS.Packet = self.original_rns_packet

    def drain_audio_queue(self):
        while True:
            try:
                self.bridge._audio_binary_out_queue.get_nowait()
            except queue.Empty:
                return

    def group_audio_wire(self):
        room = b"gcall-qortal-1"
        sender_hash = bytes.fromhex(self.sender_peer_hash)
        payload = b"opus"
        return (
            self.bridge._GROUP_AUDIO_BINARY_MAGIC
            + bytes(
                (
                    self.bridge._GROUP_AUDIO_BINARY_VERSION,
                    len(room),
                    len(sender_hash),
                )
            )
            + len(payload).to_bytes(2, "big")
            + room
            + sender_hash
            + payload
        )

    def group_audio_heartbeat_wire(self):
        return self.bridge.json.dumps(
            {
                "t": self.bridge._GROUP_AUDIO_HEARTBEAT_WIRE_TYPE,
                "R": "gcall-qortal-1",
                "c": "PING",
                "m": int(time.time() * 1000),
                "r": self.sender_peer_hash,
            }
        ).encode("utf-8")

    def group_audio_heartbeat_wire_without_sender(self):
        return self.bridge.json.dumps(
            {
                "t": self.bridge._GROUP_AUDIO_HEARTBEAT_WIRE_TYPE,
                "R": "gcall-qortal-1",
                "c": "PING",
                "m": int(time.time() * 1000),
            }
        ).encode("utf-8")

    def qchat_file_auth_wire(self, transfer_id="transfer-1", peer_hash=None):
        return self.bridge.json.dumps(
            {
                "type": "QCHAT_FILE_LINK_AUTH",
                "transferId": transfer_id,
                "senderAddress": "Q-sender",
                "downloaderAddress": "Q-downloader",
                "downloaderPublicKey": "pub-downloader",
                "downloaderReticulumDestinationHash": peer_hash
                or self.sender_peer_hash,
                "downloaderReticulumIdentityPublicKeyBase64": "identity",
                "timestamp": int(time.time() * 1000),
                "signature": "sig",
            }
        ).encode("utf-8")

    def install_overlay_state(self, incoming=True):
        link = FakeLink()
        link_id = "overlay-test-link"
        peer_hash = "11" * 16
        now = time.time()
        self.bridge._overlay_links_by_id[link_id] = {
            "link": link,
            "peerPresenceHash": peer_hash,
            "incoming": incoming,
            "established": True,
            "established_at": now,
            "created_at": now,
            "pending_packets": self.bridge.deque(maxlen=4),
            "last_activity_at": now,
            "last_rx_at": None,
        }
        self.bridge._overlay_link_ids_by_object[id(link)] = link_id
        self.bridge._active_overlay_link_id_by_peer_hash[peer_hash] = link_id
        if incoming:
            self.bridge._inbound_overlay_neighbors[peer_hash] = now
        else:
            self.bridge._active_overlay_neighbors[peer_hash] = now
        return link, link_id, peer_hash

    def install_audio_state(
        self,
        link_id,
        peer_hash=None,
        established=True,
        link=None,
        last_activity_at=None,
    ):
        peer_hash = peer_hash or self.sender_peer_hash
        link = link or FakeLink()
        now = time.time()
        self.bridge._audio_links_by_id[link_id] = {
            "link": link,
            "peerPresenceHash": peer_hash,
            "peerDestinationHash": peer_hash,
            "incoming": False,
            "established": established,
            "established_at": now if established else None,
            "created_at": now - 10,
            "last_activity_at": last_activity_at if last_activity_at is not None else now,
            "last_rx_at": None,
            "last_send_ok_at": None,
            "send_lock": self.bridge.threading.RLock(),
            "generation": 0,
            "closing": False,
        }
        self.bridge._audio_link_ids_by_object[id(link)] = link_id
        return link

    def drain_json_events(self):
        events = []
        for event_queue in (
            self.bridge._json_priority_event_queue,
            self.bridge._json_event_queue,
        ):
            while True:
                try:
                    frame = event_queue.get_nowait()
                    if frame is not None:
                        events.append(frame)
                except queue.Empty:
                    break
        while True:
            frame = self.bridge._pop_coalesced_json_event_line()
            if frame is None:
                return events
            events.append(frame)

    def drain_json_responses(self):
        responses = []
        while True:
            try:
                responses.append(self.bridge._json_resp_queue.get_nowait())
            except queue.Empty:
                return responses

    def install_fake_rns_packet(self):
        FakeRnsPacket.sent_links = []
        FakeRnsPacket.sent_payloads = []
        RNS.Packet = FakeRnsPacket
        self.bridge.RNS.Packet = FakeRnsPacket
        self.bridge._destination = FakeDestination()

    def test_incoming_overlay_group_audio_promotes_link_without_teardown(self):
        self.drain_audio_queue()
        link, overlay_link_id, overlay_peer_hash = self.install_overlay_state(
            incoming=True
        )
        packet = FakePacket(link)
        self.bridge._known_peers[self.sender_peer_hash] = object()
        self.bridge._audio_link_desired_by_peer_hash[self.sender_peer_hash] = {
            "desired": True,
        }

        self.bridge.on_overlay_link_packet(self.group_audio_wire(), packet)

        self.assertNotIn(overlay_link_id, self.bridge._overlay_links_by_id)
        self.assertNotIn(id(link), self.bridge._overlay_link_ids_by_object)
        self.assertNotIn(
            overlay_peer_hash,
            self.bridge._active_overlay_link_id_by_peer_hash,
        )
        self.assertNotIn(overlay_peer_hash, self.bridge._inbound_overlay_neighbors)
        self.assertFalse(link.teardown_called)

        audio_link_id = self.bridge.get_audio_link_id(link)
        self.assertIsInstance(audio_link_id, str)
        audio_state = self.bridge.get_audio_link_state(audio_link_id)
        self.assertIsNotNone(audio_state)
        self.assertTrue(audio_state["incoming"])
        self.assertEqual(audio_state["peerPresenceHash"], self.sender_peer_hash)
        self.assertEqual(audio_state["peerDestinationHash"], self.sender_peer_hash)
        self.assertEqual(audio_state["promoted_from_overlay_link_id"], overlay_link_id)
        self.assertIs(link.packet_callback, self.bridge.on_audio_link_packet)
        self.assertGreater(self.bridge._audio_binary_out_queue.qsize(), 0)

    def test_incoming_overlay_group_audio_without_desired_audio_is_not_promoted(self):
        self.drain_audio_queue()
        link, overlay_link_id, _peer_hash = self.install_overlay_state(incoming=True)
        packet = FakePacket(link)
        self.bridge._known_peers[self.sender_peer_hash] = object()

        self.bridge.on_overlay_link_packet(self.group_audio_wire(), packet)

        self.assertIn(overlay_link_id, self.bridge._overlay_links_by_id)
        self.assertIsNone(self.bridge.get_audio_link_id(link))
        self.assertFalse(link.teardown_called)
        self.assertEqual(self.bridge._audio_binary_out_queue.qsize(), 0)

    def test_incoming_overlay_gac_promotes_link_when_audio_is_desired(self):
        self.drain_audio_queue()
        link, overlay_link_id, _overlay_peer_hash = self.install_overlay_state(
            incoming=True
        )
        packet = FakePacket(link)
        self.bridge._known_peers[self.sender_peer_hash] = object()
        self.bridge._audio_link_desired_by_peer_hash[self.sender_peer_hash] = {
            "desired": True,
        }

        self.bridge.on_overlay_link_packet(self.group_audio_heartbeat_wire(), packet)

        self.assertNotIn(overlay_link_id, self.bridge._overlay_links_by_id)
        audio_link_id = self.bridge.get_audio_link_id(link)
        self.assertIsInstance(audio_link_id, str)
        audio_state = self.bridge.get_audio_link_state(audio_link_id)
        self.assertIsNotNone(audio_state)
        self.assertTrue(audio_state["incoming"])
        self.assertEqual(audio_state["peerPresenceHash"], self.sender_peer_hash)
        self.assertEqual(audio_state["peerDestinationHash"], self.sender_peer_hash)
        self.assertIs(link.packet_callback, self.bridge.on_audio_link_packet)

    def test_incoming_overlay_gac_without_desired_audio_is_not_promoted(self):
        self.drain_audio_queue()
        link, overlay_link_id, _peer_hash = self.install_overlay_state(incoming=True)
        packet = FakePacket(link)
        self.bridge._known_peers[self.sender_peer_hash] = object()

        self.bridge.on_overlay_link_packet(self.group_audio_heartbeat_wire(), packet)

        self.assertIn(overlay_link_id, self.bridge._overlay_links_by_id)
        self.assertIsNone(self.bridge.get_audio_link_id(link))
        self.assertFalse(link.teardown_called)

    def test_incoming_overlay_gac_without_sender_is_not_promoted(self):
        self.drain_audio_queue()
        link, overlay_link_id, _peer_hash = self.install_overlay_state(incoming=True)
        packet = FakePacket(link)
        self.bridge._known_peers[self.sender_peer_hash] = object()
        self.bridge._audio_link_desired_by_peer_hash[self.sender_peer_hash] = {
            "desired": True,
        }

        self.bridge.on_overlay_link_packet(
            self.group_audio_heartbeat_wire_without_sender(),
            packet,
        )

        self.assertIn(overlay_link_id, self.bridge._overlay_links_by_id)
        self.assertIsNone(self.bridge.get_audio_link_id(link))
        self.assertFalse(link.teardown_called)

    def test_stale_audio_mapping_does_not_allow_overlay_promotion(self):
        self.drain_audio_queue()
        link, overlay_link_id, _peer_hash = self.install_overlay_state(incoming=True)
        packet = FakePacket(link)
        self.bridge._known_peers[self.sender_peer_hash] = object()
        self.bridge._active_audio_link_id_by_peer_hash[self.sender_peer_hash] = "stale-link"

        self.bridge.on_overlay_link_packet(self.group_audio_wire(), packet)

        self.assertIn(overlay_link_id, self.bridge._overlay_links_by_id)
        self.assertIsNone(self.bridge.get_audio_link_id(link))
        self.assertFalse(link.teardown_called)
        self.assertEqual(self.bridge._audio_binary_out_queue.qsize(), 0)

    def test_audio_send_with_stale_link_id_uses_established_peer_link(self):
        self.install_fake_rns_packet()
        current_link = self.install_audio_state("current-audio-link")
        self.bridge._active_audio_link_id_by_peer_hash[self.sender_peer_hash] = "stale-audio-link"
        self.bridge._outgoing_audio_link_id_by_peer_hash[self.sender_peer_hash] = "stale-audio-link"

        self.bridge._process_audio_batch(
            [
                (
                    "stale-audio-link",
                    "gcall-qortal-1",
                    self.sender_peer_hash,
                    "",
                    int(time.time() * 1000),
                    b"opus",
                )
            ]
        )

        self.assertEqual(FakeRnsPacket.sent_links, [current_link])
        self.assertEqual(
            self.bridge._active_audio_link_id_by_peer_hash[self.sender_peer_hash],
            "current-audio-link",
        )
        failures = [
            frame
            for frame in self.drain_json_events()
            if frame.get("event") == "group_audio_send_failed"
        ]
        self.assertEqual(failures, [])

    def test_audio_heartbeat_with_stale_link_id_uses_established_peer_link(self):
        self.install_fake_rns_packet()
        current_link = self.install_audio_state("current-audio-link")
        self.bridge._active_audio_link_id_by_peer_hash[self.sender_peer_hash] = "stale-audio-link"
        self.bridge._outgoing_audio_link_id_by_peer_hash[self.sender_peer_hash] = "stale-audio-link"

        self.bridge.handle_send_group_audio_link_heartbeat(
            "req-1",
            {
                "linkId": "stale-audio-link",
                "peerPresenceHash": self.sender_peer_hash,
                "roomId": "gcall-qortal-1",
                "command": "PING",
            },
        )

        self.assertEqual(FakeRnsPacket.sent_links, [current_link])
        responses = self.drain_json_responses()
        self.assertEqual(len(responses), 1)
        self.assertTrue(responses[0].get("ok"))
        self.assertEqual(
            responses[0].get("payload", {}).get("linkId"),
            "current-audio-link",
        )

    def test_reliable_control_requires_peer_channel_handshake(self):
        self.install_audio_state("current-audio-link", link=FakeChannelLink())

        self.bridge.handle_send_group_audio_link_control(
            "req-control",
            {
                "linkId": "current-audio-link",
                "roomId": "gcall-qortal-1",
                "payload": base64.b64encode(b"control").decode("ascii"),
                "signalType": "offer",
                "callSessionId": "call-session-1",
                "signalId": "signal-1",
            },
        )

        responses = self.drain_json_responses()
        self.assertEqual(len(responses), 1)
        self.assertFalse(responses[0].get("ok"))
        self.assertEqual(
            responses[0].get("payload", {}).get("code"),
            "control_channel_not_ready",
        )

    def test_control_capability_enables_channel_and_queues_ack(self):
        link = self.install_audio_state("current-audio-link")
        capability = json.dumps(
            {
                "t": self.bridge._GROUP_AUDIO_CONTROL_CAPABILITY_WIRE_TYPE,
                "c": self.bridge._GROUP_AUDIO_CONTROL_CAPABILITY_HELLO,
                "r": self.sender_peer_hash,
            }
        ).encode("utf-8")
        queued = []

        def capture(lane, task_name, callback, *args, **kwargs):
            queued.append((lane, task_name, callback, args, kwargs))
            return True

        with mock.patch.object(
            self.bridge, "_enqueue_scheduler_task", side_effect=capture
        ):
            self.bridge.on_audio_link_packet(capability, FakePacket(link))

        state = self.bridge.get_audio_link_state("current-audio-link")
        self.assertTrue(state.get("control_channel_supported"))
        self.assertEqual(len(queued), 1)
        self.assertIs(queued[0][2], self.bridge._send_group_audio_control_capability)
        self.assertEqual(
            queued[0][3][1],
            self.bridge._GROUP_AUDIO_CONTROL_CAPABILITY_ACK,
        )

    def test_reliable_control_uses_dedicated_scheduler_after_handshake(self):
        link = FakeChannelLink()
        self.install_audio_state("current-audio-link", link=link)
        state = self.bridge.get_audio_link_state("current-audio-link")
        self.bridge._ensure_audio_link_lifecycle_fields(state)
        state["control_channel"] = link.channel
        state["control_channel_configured"] = True
        state["control_channel_supported"] = True
        queued = []

        def capture(lane, task_name, callback, *args, **kwargs):
            queued.append((lane, task_name, callback, args, kwargs))
            return True

        with mock.patch.object(
            self.bridge, "_enqueue_scheduler_task", side_effect=capture
        ):
            self.bridge.handle_send_group_audio_link_control(
                "req-control",
                {
                    "linkId": "current-audio-link",
                    "roomId": "gcall-qortal-1",
                    "payload": base64.b64encode(b"control").decode("ascii"),
                    "signalType": "offer",
                    "callSessionId": "call-session-1",
                    "signalId": "signal-1",
                },
            )

        responses = self.drain_json_responses()
        self.assertEqual(len(responses), 1)
        self.assertTrue(responses[0].get("ok"))
        self.assertEqual(len(queued), 1)
        self.assertTrue(queued[0][0].startswith("gcall-control-"))
        self.assertIs(
            queued[0][2], self.bridge._send_group_audio_control_bundle_task
        )
        self.assertEqual(queued[0][3][2], b"control")
        self.assertEqual(queued[0][3][3:], ("offer", "signal-1", ""))

    def test_reliable_control_accepts_dm_call_terminal_control(self):
        link = FakeChannelLink()
        self.install_audio_state("current-audio-link", link=link)
        state = self.bridge.get_audio_link_state("current-audio-link")
        self.bridge._ensure_audio_link_lifecycle_fields(state)
        state["control_channel"] = link.channel
        state["control_channel_configured"] = True
        state["control_channel_supported"] = True

        with mock.patch.object(
            self.bridge, "_enqueue_scheduler_task", return_value=True
        ) as enqueue:
            self.bridge.handle_send_group_audio_link_control(
                "req-call-control",
                {
                    "linkId": "current-audio-link",
                    "roomId": "dmv:room-1",
                    "payload": base64.b64encode(b"hangup").decode("ascii"),
                    "signalType": "call-control",
                    "callSessionId": "call-session-1",
                    "signalId": "control-1",
                },
            )

        responses = self.drain_json_responses()
        self.assertEqual(len(responses), 1)
        self.assertTrue(responses[0].get("ok"))
        self.assertEqual(enqueue.call_count, 1)
        self.assertEqual(
            enqueue.call_args.args[6:8],
            ("call-control", "control-1"),
        )

    def test_reliable_control_accepts_dm_webrtc_capability_ack(self):
        link = FakeChannelLink()
        self.install_audio_state("current-audio-link", link=link)
        state = self.bridge.get_audio_link_state("current-audio-link")
        self.bridge._ensure_audio_link_lifecycle_fields(state)
        state["control_channel"] = link.channel
        state["control_channel_configured"] = True
        state["control_channel_supported"] = True

        with mock.patch.object(
            self.bridge, "_enqueue_scheduler_task", return_value=True
        ) as enqueue:
            self.bridge.handle_send_group_audio_link_control(
                "req-capability-ack",
                {
                    "linkId": "current-audio-link",
                    "roomId": "dmv:room-1",
                    "payload": base64.b64encode(b"capability-ack").decode("ascii"),
                    "signalType": "ack",
                    "callSessionId": "call-session-1",
                    "signalId": "capability-ack-1",
                },
            )

        responses = self.drain_json_responses()
        self.assertEqual(len(responses), 1)
        self.assertTrue(responses[0].get("ok"))
        self.assertEqual(enqueue.call_count, 1)
        self.assertEqual(
            enqueue.call_args.args[6:8],
            ("ack", "capability-ack-1"),
        )

    def test_reliable_control_coalesces_pending_capability(self):
        link = FakeChannelLink()
        self.install_audio_state("current-audio-link", link=link)
        state = self.bridge.get_audio_link_state("current-audio-link")
        self.bridge._ensure_audio_link_lifecycle_fields(state)
        state["control_channel"] = link.channel
        state["control_channel_configured"] = True
        state["control_channel_supported"] = True

        with mock.patch.object(
            self.bridge, "_enqueue_scheduler_task", return_value=True
        ) as enqueue:
            for signal_id in ("signal-1", "signal-2"):
                self.bridge.handle_send_group_audio_link_control(
                    signal_id,
                    {
                        "linkId": "current-audio-link",
                        "roomId": "gcall-qortal-1",
                        "payload": base64.b64encode(b"capability").decode("ascii"),
                        "signalType": "capability",
                        "callSessionId": "call-session-1",
                        "signalId": signal_id,
                    },
                )

        responses = self.drain_json_responses()
        self.assertEqual(len(responses), 2)
        self.assertTrue(all(response.get("ok") for response in responses))
        self.assertIsNone(responses[0].get("payload", {}).get("coalesced"))
        self.assertTrue(responses[1].get("payload", {}).get("coalesced"))
        self.assertEqual(enqueue.call_count, 1)

    def test_reliable_control_accepts_full_payload_budget(self):
        link = FakeChannelLink()
        self.install_audio_state("current-audio-link", link=link)
        state = self.bridge.get_audio_link_state("current-audio-link")
        self.bridge._ensure_audio_link_lifecycle_fields(state)
        state["control_channel"] = link.channel
        state["control_channel_configured"] = True
        state["control_channel_supported"] = True
        raw_payload = b"x" * self.bridge._GROUP_AUDIO_CONTROL_CHANNEL_MAX_BYTES

        with mock.patch.object(
            self.bridge, "_enqueue_scheduler_task", return_value=True
        ):
            self.bridge.handle_send_group_audio_link_control(
                "req-control",
                {
                    "linkId": "current-audio-link",
                    "roomId": "gcall-qortal-1",
                    "payload": base64.b64encode(raw_payload).decode("ascii"),
                    "signalType": "answer",
                    "callSessionId": "call-session-1",
                    "signalId": "signal-max",
                },
            )

        responses = self.drain_json_responses()
        self.assertEqual(len(responses), 1)
        self.assertTrue(responses[0].get("ok"))
        self.assertEqual(
            responses[0].get("payload", {}).get("payloadBytes"),
            len(raw_payload),
        )

    def test_reliable_control_queue_full_returns_structured_failure(self):
        link = FakeChannelLink()
        self.install_audio_state("current-audio-link", link=link)
        state = self.bridge.get_audio_link_state("current-audio-link")
        self.bridge._ensure_audio_link_lifecycle_fields(state)
        state["control_channel"] = link.channel
        state["control_channel_configured"] = True
        state["control_channel_supported"] = True

        with mock.patch.object(
            self.bridge, "_enqueue_scheduler_task", return_value=False
        ):
            self.bridge.handle_send_group_audio_link_control(
                "req-control",
                {
                    "linkId": "current-audio-link",
                    "roomId": "gcall-qortal-1",
                    "payload": base64.b64encode(b"control").decode("ascii"),
                    "signalType": "offer",
                    "callSessionId": "call-session-1",
                    "signalId": "signal-1",
                },
            )

        responses = self.drain_json_responses()
        self.assertEqual(len(responses), 1)
        self.assertFalse(responses[0].get("ok"))
        self.assertEqual(
            responses[0].get("payload", {}).get("code"),
            "scheduler_queue_full",
        )

    def test_reliable_control_replaces_stale_link_for_same_peer(self):
        self.install_audio_state("stale-audio-link", established=False)
        link = FakeChannelLink()
        self.install_audio_state("current-audio-link", link=link)
        state = self.bridge.get_audio_link_state("current-audio-link")
        self.bridge._ensure_audio_link_lifecycle_fields(state)
        state["control_channel"] = link.channel
        state["control_channel_configured"] = True
        state["control_channel_supported"] = True

        with mock.patch.object(
            self.bridge, "_enqueue_scheduler_task", return_value=True
        ) as enqueue:
            self.bridge.handle_send_group_audio_link_control(
                "req-control",
                {
                    "linkId": "stale-audio-link",
                    "peerPresenceHash": self.sender_peer_hash,
                    "roomId": "gcall-qortal-1",
                    "payload": base64.b64encode(b"control").decode("ascii"),
                    "signalType": "offer",
                    "callSessionId": "call-session-1",
                    "signalId": "signal-1",
                },
            )

        responses = self.drain_json_responses()
        self.assertEqual(len(responses), 1)
        self.assertTrue(responses[0].get("ok"))
        self.assertEqual(
            responses[0].get("payload", {}).get("linkId"),
            "current-audio-link",
        )
        self.assertEqual(enqueue.call_args.args[3], "current-audio-link")

    def test_reliable_control_fragments_against_live_channel_mdu(self):
        self.bridge._destination = FakeDestination()
        link = FakeChannelLink()
        link.channel.mdu = 441
        self.install_audio_state("current-audio-link", link=link)
        state = self.bridge.get_audio_link_state("current-audio-link")
        self.bridge._ensure_audio_link_lifecycle_fields(state)
        state["control_channel"] = link.channel
        state["control_channel_configured"] = True
        state["control_channel_supported"] = True
        raw_payload = bytes(range(256)) * 4

        self.bridge._send_group_audio_control_bundle(
            "current-audio-link",
            "gcall-qortal-1",
            raw_payload,
            "answer",
            "signal-compact",
        )

        self.assertGreater(len(link.channel.sent), 1)
        self.assertLessEqual(len(link.channel.sent), 7)
        frames = []
        for message in link.channel.sent:
            self.assertLessEqual(len(message.pack()), link.channel.mdu)
            decoded = self.bridge._decode_group_audio_wire(message.data)
            self.assertIsNotNone(decoded)
            frame_payload = decoded[2]
            self.assertTrue(frame_payload.startswith(self.bridge._GC_LINK_CONTROL_MAGIC))
            frames.append(
                json.loads(
                    frame_payload[len(self.bridge._GC_LINK_CONTROL_MAGIC) :].decode(
                        "utf-8"
                    )
                )
            )
        start = frames[0]
        self.assertEqual(start.get("t"), "GO0")
        parts = sorted(
            (frame for frame in frames[1:] if frame.get("t") == "GO1"),
            key=lambda frame: frame["x"],
        )
        encoded = "".join(frame["p"] for frame in parts)
        padding = "=" * ((4 - len(encoded) % 4) % 4)
        self.assertEqual(base64.urlsafe_b64decode(encoded + padding), raw_payload)

    def test_reliable_channel_data_reuses_authenticated_audio_receive_path(self):
        link = FakeChannelLink()
        self.install_audio_state("current-audio-link", link=link)
        message = self.bridge.GroupAudioControlChannelMessage(
            self.bridge._GROUP_AUDIO_CONTROL_CHANNEL_DATA,
            b"reliable-wire",
        )

        with mock.patch.object(self.bridge, "_handle_audio_link_packet") as receive:
            handled = self.bridge._handle_group_audio_control_channel_message(
                link, message
            )

        self.assertTrue(handled)
        receive.assert_called_once()
        self.assertEqual(receive.call_args.args[0], b"reliable-wire")
        self.assertIs(receive.call_args.args[1].link, link)

    def test_audio_rtt_probe_uses_established_audio_link(self):
        self.install_fake_rns_packet()
        current_link = self.install_audio_state("current-audio-link")
        state = self.bridge.get_audio_link_state("current-audio-link")
        self.bridge._ensure_audio_link_lifecycle_fields(state)

        self.bridge._process_audio_rtt_probe("current-audio-link", 0)

        self.assertEqual(FakeRnsPacket.sent_links, [current_link])
        wire = json.loads(FakeRnsPacket.sent_payloads[0].decode("utf-8"))
        self.assertEqual(wire.get("t"), self.bridge._GROUP_AUDIO_RTT_WIRE_TYPE)
        self.assertEqual(wire.get("c"), self.bridge._GROUP_AUDIO_RTT_PROBE_COMMAND)
        self.assertRegex(str(wire.get("q") or ""), r"^[0-9a-f]{16}$")
        self.assertIn(wire["q"], state["rtt_pending"])

    def test_audio_rtt_ack_resolves_probe_with_monotonic_clock(self):
        self.install_audio_state("current-audio-link")
        state = self.bridge.get_audio_link_state("current-audio-link")
        self.bridge._ensure_audio_link_lifecycle_fields(state)
        probe_id = "a1" * 8
        state["rtt_pending"][probe_id] = {"sent_ns": 1_000_000_000}

        with mock.patch.object(
            self.bridge.time,
            "monotonic_ns",
            return_value=1_025_000_000,
        ):
            rtt_ms = self.bridge._resolve_audio_rtt_probe(
                "current-audio-link",
                state,
                probe_id,
            )

        self.assertEqual(rtt_ms, 25.0)
        self.assertEqual(state.get("rtt_latest_ms"), 25.0)
        self.assertEqual(state.get("rtt_median_ms"), 25.0)
        self.assertNotIn(probe_id, state["rtt_pending"])

    def test_audio_rtt_probe_is_acknowledged_inside_bridge(self):
        self.install_fake_rns_packet()
        current_link = self.install_audio_state("current-audio-link")
        probe_id = "b2" * 8
        wire = json.dumps(
            {
                "t": self.bridge._GROUP_AUDIO_RTT_WIRE_TYPE,
                "c": self.bridge._GROUP_AUDIO_RTT_PROBE_COMMAND,
                "q": probe_id,
                "r": self.sender_peer_hash,
            }
        ).encode("utf-8")

        def run_immediately(_lane, _name, func, *args, **kwargs):
            func(*args, **kwargs)
            return True

        with mock.patch.object(
            self.bridge,
            "_enqueue_scheduler_task",
            side_effect=run_immediately,
        ):
            self.bridge.on_audio_link_packet(wire, FakePacket(current_link))

        self.assertEqual(FakeRnsPacket.sent_links, [current_link])
        ack = json.loads(FakeRnsPacket.sent_payloads[0].decode("utf-8"))
        self.assertEqual(ack.get("t"), self.bridge._GROUP_AUDIO_RTT_WIRE_TYPE)
        self.assertEqual(ack.get("c"), self.bridge._GROUP_AUDIO_RTT_ACK_COMMAND)
        self.assertEqual(ack.get("q"), probe_id)

    def test_audio_rtt_commands_do_not_intercept_call_heartbeat(self):
        current_link = self.install_audio_state("current-audio-link")
        heartbeat = json.dumps(
            {
                "t": self.bridge._GROUP_AUDIO_HEARTBEAT_WIRE_TYPE,
                "R": "gcall-qortal-1",
                "c": "PING",
                "m": int(time.time() * 1000),
                "r": self.sender_peer_hash,
            }
        ).encode("utf-8")

        with mock.patch.object(
            self.bridge,
            "_emit_call_bridge_message",
            return_value=True,
        ) as emit_call_message:
            self.bridge.on_audio_link_packet(heartbeat, FakePacket(current_link))

        emit_call_message.assert_called_once()

    def test_removing_audio_link_discards_pending_rtt_probe(self):
        self.install_audio_state("current-audio-link")
        state = self.bridge.get_audio_link_state("current-audio-link")
        self.bridge._ensure_audio_link_lifecycle_fields(state)
        state["rtt_probe_queued"] = True
        state["rtt_pending"]["c3" * 8] = {"sent_ns": time.monotonic_ns()}

        removed = self.bridge.remove_audio_link("current-audio-link")

        self.assertIsNotNone(removed)
        self.assertFalse(removed.get("rtt_probe_queued"))
        self.assertEqual(removed.get("rtt_pending"), {})

    def test_audio_open_stops_after_max_establish_attempts(self):
        self.bridge._destination = FakeDestination()
        self.bridge._audio_link_desired_by_peer_hash[self.sender_peer_hash] = {
            "desired": True,
            "attempts": self.bridge._AUDIO_LINK_MAX_ESTABLISH_ATTEMPTS,
            "retry_delay": self.bridge._AUDIO_LINK_RETRY_MIN_SECONDS,
            "retry_timer": None,
            "last_failure_reason": "establish_timeout",
        }

        ok, payload, error = self.bridge._open_group_audio_link_for_peer(
            self.sender_peer_hash,
            retry_reason="establish_timeout",
        )

        self.assertFalse(ok)
        self.assertEqual(payload.get("code"), "max_establish_attempts")
        self.assertEqual(error, "Max group audio link establish attempts reached")
        events = [
            frame
            for frame in self.drain_json_events()
            if frame.get("event") == "group_audio_send_failed"
        ]
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0].get("payload", {}).get("reason"), "max_establish_attempts")
        self.assertEqual(events[0].get("payload", {}).get("code"), "max_establish_attempts")

    def test_audio_retry_not_scheduled_after_max_establish_attempts(self):
        self.bridge._audio_link_desired_by_peer_hash[self.sender_peer_hash] = {
            "desired": True,
            "attempts": self.bridge._AUDIO_LINK_MAX_ESTABLISH_ATTEMPTS,
            "retry_delay": self.bridge._AUDIO_LINK_RETRY_MIN_SECONDS,
            "retry_timer": None,
            "last_failure_reason": "establish_timeout",
        }

        self.bridge._schedule_audio_link_retry(self.sender_peer_hash, "establish_timeout")
        self.bridge._schedule_audio_link_retry(self.sender_peer_hash, "establish_timeout")

        desired = self.bridge._audio_link_desired_by_peer_hash[self.sender_peer_hash]
        self.assertIsNone(desired.get("retry_timer"))
        self.assertEqual(desired.get("last_failure_reason"), "max_establish_attempts")
        events = [
            frame
            for frame in self.drain_json_events()
            if frame.get("event") == "group_audio_send_failed"
        ]
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0].get("payload", {}).get("reason"), "max_establish_attempts")
        self.assertEqual(events[0].get("payload", {}).get("code"), "max_establish_attempts")

    def test_audio_retry_timer_callback_does_not_enqueue_after_max_attempts(self):
        enqueued = []
        original_enqueue = self.bridge._enqueue_scheduler_task
        original_timer = self.bridge.threading.Timer

        class FakeTimer:
            def __init__(self, delay, function):
                self.delay = delay
                self.function = function
                self.daemon = False
                self.started = False

            def start(self):
                self.started = True

            def cancel(self):
                self.started = False

        try:
            self.bridge._enqueue_scheduler_task = lambda *args, **kwargs: enqueued.append(
                (args, kwargs)
            )
            self.bridge.threading.Timer = FakeTimer
            self.bridge._audio_link_desired_by_peer_hash[self.sender_peer_hash] = {
                "desired": True,
                "attempts": self.bridge._AUDIO_LINK_MAX_ESTABLISH_ATTEMPTS - 1,
                "retry_delay": self.bridge._AUDIO_LINK_RETRY_MIN_SECONDS,
                "retry_timer": None,
                "last_failure_reason": "establish_timeout",
            }

            self.bridge._schedule_audio_link_retry(
                self.sender_peer_hash,
                "establish_timeout",
                immediate=True,
            )
            desired = self.bridge._audio_link_desired_by_peer_hash[self.sender_peer_hash]
            timer = desired.get("retry_timer")
            self.assertIsNotNone(timer)
            desired["attempts"] = self.bridge._AUDIO_LINK_MAX_ESTABLISH_ATTEMPTS

            timer.function()

            self.assertEqual(enqueued, [])
            events = [
                frame
                for frame in self.drain_json_events()
                if frame.get("event") == "group_audio_send_failed"
            ]
            self.assertEqual(len(events), 1)
            self.assertEqual(
                events[0].get("payload", {}).get("code"),
                "max_establish_attempts",
            )
        finally:
            self.bridge._enqueue_scheduler_task = original_enqueue
            self.bridge.threading.Timer = original_timer

    def test_audio_established_resets_establish_attempts(self):
        link = self.install_audio_state("current-audio-link", established=False)
        self.bridge._audio_link_desired_by_peer_hash[self.sender_peer_hash] = {
            "desired": True,
            "attempts": self.bridge._AUDIO_LINK_MAX_ESTABLISH_ATTEMPTS,
            "retry_delay": self.bridge._AUDIO_LINK_RETRY_MAX_SECONDS,
            "retry_timer": None,
            "last_failure_reason": "establish_timeout",
            "max_attempts_emitted": True,
        }

        self.bridge.on_outgoing_audio_link_established(link)

        desired = self.bridge._audio_link_desired_by_peer_hash[self.sender_peer_hash]
        self.assertEqual(desired.get("attempts"), 0)
        self.assertEqual(desired.get("retry_delay"), self.bridge._AUDIO_LINK_RETRY_MIN_SECONDS)
        self.assertEqual(desired.get("last_failure_reason"), "")
        self.assertFalse(desired.get("max_attempts_emitted"))

    def test_outbound_overlay_group_audio_is_not_promoted(self):
        self.drain_audio_queue()
        link, overlay_link_id, _peer_hash = self.install_overlay_state(incoming=False)
        packet = FakePacket(link)
        self.bridge._known_peers[self.sender_peer_hash] = object()
        self.bridge._audio_link_desired_by_peer_hash[self.sender_peer_hash] = {
            "desired": True,
        }

        self.bridge.on_overlay_link_packet(self.group_audio_wire(), packet)

        self.assertIn(overlay_link_id, self.bridge._overlay_links_by_id)
        self.assertIsNone(self.bridge.get_audio_link_id(link))
        self.assertFalse(link.teardown_called)
        self.assertEqual(self.bridge._audio_binary_out_queue.qsize(), 0)

    def test_incoming_overlay_qchat_auth_promotes_when_transfer_is_pending(self):
        link, overlay_link_id, overlay_peer_hash = self.install_overlay_state(
            incoming=True
        )
        packet = FakePacket(link)
        self.bridge._qchat_file_pending_sends_by_transfer["transfer-1"] = {
            "expires_at": time.time() + 60,
        }

        self.bridge.on_overlay_link_packet(self.qchat_file_auth_wire(), packet)

        self.assertNotIn(overlay_link_id, self.bridge._overlay_links_by_id)
        self.assertNotIn(id(link), self.bridge._overlay_link_ids_by_object)
        self.assertNotIn(
            overlay_peer_hash,
            self.bridge._active_overlay_link_id_by_peer_hash,
        )
        self.assertNotIn(overlay_peer_hash, self.bridge._inbound_overlay_neighbors)
        self.assertFalse(link.teardown_called)

        file_link_id = self.bridge.get_qchat_file_link_id(link)
        self.assertIsInstance(file_link_id, str)
        file_state = self.bridge.get_qchat_file_link_state(file_link_id)
        self.assertIsNotNone(file_state)
        self.assertTrue(file_state["incoming"])
        self.assertEqual(file_state["peerPresenceHash"], self.sender_peer_hash)
        self.assertEqual(file_state["transferId"], "transfer-1")
        self.assertIs(link.packet_callback, self.bridge.on_qchat_file_link_packet)

    def test_incoming_overlay_qchat_auth_without_pending_transfer_is_not_promoted(self):
        link, overlay_link_id, _peer_hash = self.install_overlay_state(incoming=True)
        packet = FakePacket(link)

        self.bridge.on_overlay_link_packet(self.qchat_file_auth_wire(), packet)

        self.assertIn(overlay_link_id, self.bridge._overlay_links_by_id)
        self.assertIsNone(self.bridge.get_qchat_file_link_id(link))
        self.assertFalse(link.teardown_called)

    def test_incoming_overlay_qchat_auth_with_expired_transfer_is_not_promoted(self):
        link, overlay_link_id, _peer_hash = self.install_overlay_state(incoming=True)
        packet = FakePacket(link)
        self.bridge._qchat_file_pending_sends_by_transfer["transfer-1"] = {
            "expires_at": time.time() - 1,
        }

        self.bridge.on_overlay_link_packet(self.qchat_file_auth_wire(), packet)

        self.assertIn(overlay_link_id, self.bridge._overlay_links_by_id)
        self.assertIsNone(self.bridge.get_qchat_file_link_id(link))
        self.assertFalse(link.teardown_called)

    def test_incoming_overlay_qchat_auth_with_invalid_peer_hash_is_not_promoted(self):
        link, overlay_link_id, _peer_hash = self.install_overlay_state(incoming=True)
        packet = FakePacket(link)
        self.bridge._qchat_file_pending_sends_by_transfer["transfer-1"] = {
            "expires_at": time.time() + 60,
        }

        self.bridge.on_overlay_link_packet(
            self.qchat_file_auth_wire(peer_hash="not-a-hash"),
            packet,
        )

        self.assertIn(overlay_link_id, self.bridge._overlay_links_by_id)
        self.assertIsNone(self.bridge.get_qchat_file_link_id(link))
        self.assertFalse(link.teardown_called)

    def test_outbound_overlay_qchat_auth_is_not_promoted(self):
        link, overlay_link_id, _peer_hash = self.install_overlay_state(incoming=False)
        packet = FakePacket(link)
        self.bridge._qchat_file_pending_sends_by_transfer["transfer-1"] = {
            "expires_at": time.time() + 60,
        }

        self.bridge.on_overlay_link_packet(self.qchat_file_auth_wire(), packet)

        self.assertIn(overlay_link_id, self.bridge._overlay_links_by_id)
        self.assertIsNone(self.bridge.get_qchat_file_link_id(link))
        self.assertFalse(link.teardown_called)


class PresenceBridgeInboundOverlayAdmissionTest(unittest.TestCase):
    def setUp(self):
        self.bridge = load_bridge()
        self.bridge._destination = FakeDestination()
        self.peer_hash = "ab" * 16

    def hello_wire(self):
        return json.dumps(
            {
                "t": self.bridge._OVERLAY_HELLO_WIRE_TYPE,
                "r": self.peer_hash,
                "v": self.bridge.PRESENCE_VERSION,
                "c": [],
            }
        ).encode("utf-8")

    def test_incoming_overlay_hello_waits_for_matching_remote_identity(self):
        link = FakeLink()
        packet = FakePacket(link)
        self.bridge._pending_inbound_classify_link_ids.add(id(link))

        with mock.patch.object(
            self.bridge,
            "_send_overlay_transport_control",
            return_value=True,
        ) as send_control:
            self.bridge._handle_inbound_link_first_packet(self.hello_wire(), packet)

            link_id = self.bridge.get_overlay_link_id(link)
            state = self.bridge.get_overlay_link_state(link_id)
            self.assertIsNotNone(state)
            self.assertFalse(state.get("overlay_transport_admitted") is True)
            self.assertTrue(state.get("overlay_quarantined"))
            self.assertEqual(state.get("pending_overlay_peer_hash"), self.peer_hash)
            self.assertIsInstance(state.get("pending_overlay_hello"), dict)
            self.assertNotIn(self.peer_hash, self.bridge._inbound_overlay_neighbors)
            self.assertNotIn(
                self.peer_hash,
                self.bridge._active_overlay_link_id_by_peer_hash,
            )
            send_control.assert_not_called()

            identity = object()
            link.remote_identity = identity
            with mock.patch.object(
                self.bridge,
                "derive_presence_destination_hash_for_identity",
                return_value=self.peer_hash,
            ), mock.patch.object(
                self.bridge,
                "find_peer_hash_for_identity",
                return_value=self.peer_hash,
            ):
                self.bridge.on_overlay_link_remote_identified(link, identity)

        self.assertTrue(state.get("overlay_transport_admitted"))
        self.assertTrue(state.get("overlay_identity_verified"))
        self.assertFalse(state.get("overlay_quarantined"))
        self.assertNotIn("pending_overlay_hello", state)
        self.assertEqual(
            self.bridge._active_overlay_link_id_by_peer_hash.get(self.peer_hash),
            link_id,
        )
        self.assertIn(self.peer_hash, self.bridge._inbound_overlay_neighbors)
        send_control.assert_called_once()

    def test_remote_identity_before_hello_admits_without_a_callback_race(self):
        link = FakeLink()
        identity = object()
        link.remote_identity = identity
        packet = FakePacket(link)
        self.bridge._incoming_unified_peer_hash_by_object[id(link)] = self.peer_hash
        self.bridge._pending_inbound_classify_link_ids.add(id(link))

        with mock.patch.object(
            self.bridge,
            "derive_presence_destination_hash_for_identity",
            return_value=self.peer_hash,
        ), mock.patch.object(
            self.bridge,
            "_send_overlay_transport_control",
            return_value=True,
        ):
            self.bridge._handle_inbound_link_first_packet(self.hello_wire(), packet)

        state = self.bridge.get_overlay_link_state(
            self.bridge.get_overlay_link_id(link)
        )
        self.assertIsNotNone(state)
        self.assertTrue(state.get("overlay_transport_admitted"))
        self.assertTrue(state.get("overlay_identity_verified"))

    def test_mismatched_overlay_identity_never_enters_neighbor_sets(self):
        link = FakeLink()
        link.remote_identity = object()
        packet = FakePacket(link)
        self.bridge._pending_inbound_classify_link_ids.add(id(link))

        with mock.patch.object(
            self.bridge,
            "derive_presence_destination_hash_for_identity",
            return_value="cd" * 16,
        ), mock.patch.object(
            self.bridge,
            "_overlay_enqueue_close",
            return_value=True,
        ) as close:
            self.bridge._handle_inbound_link_first_packet(self.hello_wire(), packet)

        state = self.bridge.get_overlay_link_state(
            self.bridge.get_overlay_link_id(link)
        )
        self.assertIsNotNone(state)
        self.assertFalse(state.get("overlay_transport_admitted") is True)
        self.assertNotIn(self.peer_hash, self.bridge._inbound_overlay_neighbors)
        self.assertNotIn(
            self.peer_hash,
            self.bridge._active_overlay_link_id_by_peer_hash,
        )
        close.assert_called_once_with(
            mock.ANY,
            "overlay_transport_identity_mismatch",
        )

    def test_capacity_race_keeps_rejected_incoming_link_quarantined(self):
        link = FakeLink()
        link.remote_identity = object()
        packet = FakePacket(link)
        self.bridge._pending_inbound_classify_link_ids.add(id(link))

        with mock.patch.object(
            self.bridge,
            "derive_presence_destination_hash_for_identity",
            return_value=self.peer_hash,
        ), mock.patch.object(
            self.bridge,
            "_register_active_overlay_for_peer",
            return_value=None,
        ):
            self.bridge._handle_inbound_link_first_packet(self.hello_wire(), packet)

        state = self.bridge.get_overlay_link_state(
            self.bridge.get_overlay_link_id(link)
        )
        self.assertIsNotNone(state)
        self.assertFalse(state.get("overlay_transport_admitted") is True)
        self.assertTrue(state.get("overlay_quarantined"))

    def test_quarantined_link_cannot_deliver_overlay_payloads(self):
        link = FakeLink()
        link_id = self.bridge._register_incoming_overlay_link(
            link,
            reason="classify_timeout",
        )
        packet = FakePacket(link)
        wire = json.dumps(
            {"t": self.bridge._RETICULUM_CHAT_WIRE_TYPE, "k": "dm_notify"}
        ).encode("utf-8")

        with mock.patch.object(
            self.bridge,
            "_emit_call_bridge_message",
        ) as emit:
            self.bridge.on_overlay_link_packet(wire, packet)

        state = self.bridge.get_overlay_link_state(link_id)
        self.assertTrue(state.get("overlay_quarantined"))
        self.assertFalse(self.bridge._overlay_link_is_fanout_usable(state))
        emit.assert_not_called()

    def test_classifier_capacity_rejects_without_allocating_state_or_timer(self):
        self.bridge._pending_inbound_classify_link_ids.update(
            range(self.bridge._INBOUND_LINK_CLASSIFY_MAX_PENDING)
        )
        link = FakeLink()

        self.bridge.on_incoming_unified_link_established(link)

        self.assertTrue(link.teardown_called)
        self.assertNotIn(id(link), self.bridge._pending_inbound_classify_link_ids)
        self.assertNotIn(id(link), self.bridge._inbound_classify_timers)
        self.assertIsNone(self.bridge.get_overlay_link_id(link))
        self.assertIsNone(self.bridge.get_audio_link_id(link))
        self.assertIsNone(self.bridge.get_qchat_file_link_id(link))

    def test_classifier_timer_is_not_installed_after_classification_wins(self):
        link = FakeLink()

        with mock.patch.object(self.bridge.threading, "Timer") as timer:
            self.bridge._schedule_inbound_classify_fallback(link)

        timer.assert_not_called()
        self.assertNotIn(id(link), self.bridge._inbound_classify_timers)

    def test_audio_capability_first_packet_bypasses_overlay_quarantine(self):
        link = FakeLink()
        packet = FakePacket(link)
        self.bridge._pending_inbound_classify_link_ids.add(id(link))
        wire = json.dumps(
            {
                "t": self.bridge._GROUP_AUDIO_CONTROL_CAPABILITY_WIRE_TYPE,
                "c": self.bridge._GROUP_AUDIO_CONTROL_CAPABILITY_HELLO,
            }
        ).encode("utf-8")

        with mock.patch.object(
            self.bridge,
            "on_audio_link_packet",
        ) as audio_packet:
            self.bridge._handle_inbound_link_first_packet(wire, packet)

        self.assertIsNotNone(self.bridge.get_audio_link_id(link))
        self.assertIsNone(self.bridge.get_overlay_link_id(link))
        audio_packet.assert_called_once_with(wire, packet)


class PresenceBridgeOverlayRouteMigrationTest(unittest.TestCase):
    def setUp(self):
        self.bridge = load_bridge()
        self.bridge._destination = FakeDestination()
        self.peer_hash = "ab" * 16
        self.active_link = FakeLink()
        self.active_link_id = "active-overlay"
        self.active_state = {
            "linkId": self.active_link_id,
            "link": self.active_link,
            "peerPresenceHash": self.peer_hash,
            "incoming": False,
            "established": True,
            "established_at": time.time() - 120,
            "created_at": time.time() - 120,
            "overlay_transport_admitted": True,
            "manager_kind": "overlay",
            "manager_state": self.bridge._LINK_STATE_ESTABLISHED,
            "generation": 0,
            "peer_capabilities": {
                self.bridge._OVERLAY_ROUTE_MIGRATION_CAPABILITY,
            },
        }
        self.bridge._overlay_links_by_id[self.active_link_id] = self.active_state
        self.bridge._overlay_link_ids_by_object[id(self.active_link)] = self.active_link_id
        self.bridge._active_overlay_link_id_by_peer_hash[self.peer_hash] = self.active_link_id

    def test_periodic_overlay_ping_uses_fifteen_second_cadence(self):
        self.active_state["last_ping_sent_at"] = 100.0

        with mock.patch.object(
            self.bridge.time,
            "time",
            return_value=114.999,
        ), mock.patch.object(
            self.bridge,
            "_send_overlay_rtt_probe",
            return_value={},
        ) as probe:
            self.assertEqual(
                self.bridge._ping_established_overlay_links("periodic"),
                0,
            )
        probe.assert_not_called()

        with mock.patch.object(
            self.bridge.time,
            "time",
            return_value=115.0,
        ), mock.patch.object(
            self.bridge,
            "_send_overlay_rtt_probe",
            return_value={},
        ) as probe:
            self.assertEqual(
                self.bridge._ping_established_overlay_links("periodic"),
                1,
            )
        probe.assert_called_once_with(self.active_link_id, "periodic")

    def test_overlay_receive_idle_window_is_sixty_seconds(self):
        now = 1_000.0
        lifecycle = self.bridge._lifecycle_state_for_peer(self.peer_hash)
        lifecycle["last_direct_rx_at"] = now - 59.999
        self.assertTrue(
            self.bridge._overlay_peer_recently_rx_active(
                self.peer_hash,
                now=now,
            )
        )

        lifecycle["last_direct_rx_at"] = now - 60.001
        self.assertFalse(
            self.bridge._overlay_peer_recently_rx_active(
                self.peer_hash,
                now=now,
            )
        )

    def test_migration_uses_real_bounded_scheduler_lanes(self):
        for shard in range(self.bridge._SCHEDULER_OVERLAY_MIGRATION_SHARDS):
            lane = f"overlay-migration-{shard}"
            self.assertIn(lane, self.bridge._SCHEDULER_QUEUE_MAX_BY_LANE)
            self.assertGreater(self.bridge._SCHEDULER_QUEUE_MAX_BY_LANE[lane], 0)

    def test_hello_advertises_route_migration_and_marks_only_candidates(self):
        regular = json.loads(
            self.bridge._make_overlay_transport_wire(
                self.bridge._OVERLAY_HELLO_WIRE_TYPE,
            ).decode("utf-8")
        )
        candidate = json.loads(
            self.bridge._make_overlay_transport_wire(
                self.bridge._OVERLAY_HELLO_WIRE_TYPE,
                migration_candidate=True,
            ).decode("utf-8")
        )

        self.assertIn(
            self.bridge._OVERLAY_ROUTE_MIGRATION_CAPABILITY,
            regular["c"],
        )
        self.assertNotIn("m", regular)
        self.assertEqual(
            candidate["m"],
            self.bridge._OVERLAY_ROUTE_MIGRATION_MARKER,
        )

    def test_rtt_probe_resolution_requires_the_exact_nonce(self):
        event = threading.Event()
        state = {
            "rtt_pending": {
                "11" * 8: {
                    "sent_ns": 1_000_000_000,
                    "event": event,
                    "rtt_ms": None,
                }
            }
        }

        with mock.patch.object(
            self.bridge.time,
            "monotonic_ns",
            return_value=1_025_000_000,
        ):
            self.assertIsNone(
                self.bridge._resolve_overlay_rtt_probe(state, "22" * 8)
            )
            self.assertEqual(
                self.bridge._resolve_overlay_rtt_probe(state, "11" * 8),
                25.0,
            )

        self.assertTrue(event.is_set())
        self.assertEqual(list(state["rtt_samples_ms"]), [25.0])

    def test_ping_echoes_the_same_rtt_nonce(self):
        nonce = "33" * 8
        wire = {
            "t": self.bridge._OVERLAY_PING_WIRE_TYPE,
            "r": self.peer_hash,
            "q": nonce,
        }
        with mock.patch.object(
            self.bridge,
            "_admit_overlay_peer_from_transport",
            return_value=True,
        ), mock.patch.object(
            self.bridge,
            "_send_overlay_transport_control",
            return_value=True,
        ) as send, mock.patch.object(
            self.bridge,
            "_overlay_enqueue_dedup",
        ):
            handled = self.bridge._handle_overlay_transport_control(
                wire,
                self.active_link,
                self.active_link_id,
                self.active_state,
            )

        self.assertTrue(handled)
        self.assertEqual(
            send.call_args.kwargs["correlation_id"],
            nonce,
        )

    def test_quality_gate_requires_lower_hops_and_clear_rtt_gain(self):
        accepted, result = self.bridge._overlay_migration_quality_acceptable(
            [120, 125, 130, 135, 140],
            [55, 60, 65, 70, 75],
            8,
            3,
        )
        self.assertTrue(accepted)
        self.assertEqual(result["active_median_ms"], 130.0)
        self.assertEqual(result["candidate_median_ms"], 65.0)

        cases = (
            ([120] * 5, [60] * 5, 4, 4),
            ([100] * 5, [85] * 5, 4, 2),
            ([120] * 5, [60] * 3, 4, 2),
        )
        for active, candidate, active_hops, candidate_hops in cases:
            with self.subTest(
                active_hops=active_hops,
                candidate_hops=candidate_hops,
                candidate_samples=len(candidate),
            ):
                accepted, _result = self.bridge._overlay_migration_quality_acceptable(
                    active,
                    candidate,
                    active_hops,
                    candidate_hops,
                )
                self.assertFalse(accepted)

    def test_rtt_rounds_alternate_probe_order(self):
        calls = []

        def probe(link_id, purpose):
            calls.append((link_id, purpose))
            event = threading.Event()
            event.set()
            return {
                "event": event,
                "rtt_ms": 100.0 if link_id == self.active_link_id else 40.0,
            }

        with mock.patch.object(
            self.bridge,
            "_send_overlay_rtt_probe",
            side_effect=probe,
        ):
            active, candidate = self.bridge._collect_overlay_migration_rtt_samples(
                self.active_link_id,
                "candidate-overlay",
            )

        self.assertEqual(
            [link_id for link_id, _purpose in calls[:4]],
            [
                self.active_link_id,
                "candidate-overlay",
                "candidate-overlay",
                self.active_link_id,
            ],
        )
        self.assertEqual(
            len(active),
            self.bridge._OVERLAY_ROUTE_MIGRATION_PROBE_SAMPLES,
        )
        self.assertEqual(
            len(candidate),
            self.bridge._OVERLAY_ROUTE_MIGRATION_PROBE_SAMPLES,
        )

    def test_only_active_link_initiator_schedules_a_better_route_probe(self):
        with mock.patch.object(
            self.bridge,
            "_reticulum_path_snapshot",
            return_value={"has_path": True, "hops": 2},
        ) as path_snapshot, mock.patch.object(
            self.bridge,
            "_reticulum_link_route_snapshot",
            return_value={"remote_hops": 7},
        ) as route_snapshot, mock.patch.object(
            self.bridge,
            "_enqueue_scheduler_task",
            return_value=True,
        ) as enqueue:
            self.assertTrue(
                self.bridge._maybe_schedule_overlay_route_migration(
                    self.peer_hash,
                    "test_announce",
                )
            )

        self.assertEqual(enqueue.call_count, 1)
        self.assertIs(
            enqueue.call_args.args[2],
            self.bridge._overlay_route_migration_inspection_job,
        )
        path_snapshot.assert_not_called()
        route_snapshot.assert_not_called()
        self.assertIn(
            self.peer_hash,
            self.bridge._overlay_route_migration_pending_by_peer_hash,
        )

        self.bridge._overlay_route_migration_pending_by_peer_hash.clear()
        self.bridge._overlay_route_migration_last_attempt_at_by_peer_hash.clear()
        self.active_state["incoming"] = True
        with mock.patch.object(
            self.bridge,
            "_enqueue_scheduler_task",
            return_value=True,
        ) as enqueue:
            self.assertFalse(
                self.bridge._maybe_schedule_overlay_route_migration(
                    self.peer_hash,
                    "test_announce",
                )
            )
        enqueue.assert_not_called()

    def test_route_inspection_starts_migration_only_for_a_better_path(self):
        self.bridge._overlay_route_migration_pending_by_peer_hash.add(self.peer_hash)
        target_path = {"has_path": True, "hops": 2}
        active_route = {"remote_hops": 7}
        with mock.patch.object(
            self.bridge,
            "_reticulum_path_snapshot",
            return_value=target_path,
        ), mock.patch.object(
            self.bridge,
            "_reticulum_link_route_snapshot",
            return_value=active_route,
        ), mock.patch.object(
            self.bridge,
            "_overlay_route_migration_job",
        ) as migrate:
            self.bridge._overlay_route_migration_inspection_job(
                self.peer_hash,
                self.active_link_id,
                "test_announce",
            )

        migrate.assert_called_once_with(
            self.peer_hash,
            self.active_link_id,
            target_path,
            active_route,
        )
        self.assertIn(
            self.peer_hash,
            self.bridge._overlay_route_migration_last_attempt_at_by_peer_hash,
        )
        self.assertNotIn(
            self.peer_hash,
            self.bridge._overlay_route_migration_pending_by_peer_hash,
        )

    def test_dedup_does_not_select_or_close_a_migration_candidate(self):
        candidate_link_id = "candidate-overlay"
        candidate_state = dict(self.active_state)
        candidate_state.update(
            {
                "linkId": candidate_link_id,
                "link": FakeLink(),
                "migration_candidate": True,
            }
        )
        self.bridge._overlay_links_by_id[candidate_link_id] = candidate_state

        with mock.patch.object(
            self.bridge,
            "_schedule_overlay_duplicate_close",
        ) as close:
            kept = self.bridge._dedup_overlay_links_for_peer(self.peer_hash)

        self.assertIs(kept, self.active_state)
        self.assertEqual(
            self.bridge._active_overlay_link_id_by_peer_hash[self.peer_hash],
            self.active_link_id,
        )
        close.assert_not_called()

    def test_promoted_candidate_keeps_old_link_as_non_reclaiming_backup(self):
        candidate_link_id = "candidate-overlay"
        transaction_id = "44" * 8
        candidate_state = dict(self.active_state)
        candidate_state.update(
            {
                "linkId": candidate_link_id,
                "link": FakeLink(),
                "migration_candidate": True,
                "migration_source_link_id": self.active_link_id,
                "overlay_transport_admitted": True,
                "migration_transaction_id": transaction_id,
            }
        )
        self.bridge._overlay_links_by_id[candidate_link_id] = candidate_state

        with mock.patch.object(
            self.bridge,
            "emit_overlay_link_state",
        ), mock.patch.object(
            self.bridge,
            "_schedule_delayed_presence_announce_replay",
        ), mock.patch.object(
            self.bridge,
            "_flush_overlay_link_pending",
        ), mock.patch.object(
            self.bridge,
            "_schedule_overlay_duplicate_close",
        ) as delayed_close:
            self.assertTrue(
                self.bridge._promote_overlay_migration_candidate(
                    self.peer_hash,
                    candidate_link_id,
                    "test_commit",
                )
            )

            self.assertEqual(
                self.bridge._active_overlay_link_id_by_peer_hash[self.peer_hash],
                candidate_link_id,
            )
            self.assertTrue(self.active_state["migration_draining"])
            delayed_close.assert_not_called()
            self.assertIs(
                self.bridge._dedup_overlay_links_for_peer(self.peer_hash),
                candidate_state,
            )
            delayed_close.assert_not_called()

            self.assertTrue(
                self.bridge._finalize_overlay_migration(
                    self.peer_hash,
                    candidate_link_id,
                    transaction_id,
                    "test_finalize",
                )
            )
            delayed_close.assert_called_once_with(
                self.peer_hash,
                candidate_link_id,
                self.active_link_id,
                "route_migrated",
            )

        kept = self.bridge._register_active_overlay_for_peer(
            self.peer_hash,
            self.active_link_id,
        )
        self.assertIs(kept, candidate_state)
        self.assertEqual(
            self.bridge._active_overlay_link_id_by_peer_hash[self.peer_hash],
            candidate_link_id,
        )

        removed = self.bridge.remove_overlay_link(candidate_link_id)
        self.assertIs(removed, candidate_state)
        self.assertEqual(
            self.bridge._active_overlay_link_id_by_peer_hash[self.peer_hash],
            self.active_link_id,
        )
        self.assertNotIn("migration_draining", self.active_state)

    def test_candidate_send_failure_does_not_refresh_active_peer_path(self):
        state = {
            "linkId": "candidate-overlay",
            "link": FakeLink(),
            "peerPresenceHash": self.peer_hash,
            "migration_candidate": True,
        }
        with mock.patch.object(
            self.bridge,
            "_send_packet_on_link",
            return_value=False,
        ), mock.patch.object(
            self.bridge,
            "_overlay_enqueue_close",
            return_value=True,
        ) as close, mock.patch.object(
            self.bridge,
            "_force_overlay_peer_path_refresh",
        ) as refresh:
            self.assertFalse(
                self.bridge._send_overlay_transport_control(
                    state["link"],
                    state,
                    self.bridge._OVERLAY_PING_WIRE_TYPE,
                    "candidate_test",
                )
            )

        close.assert_called_once_with(
            "candidate-overlay",
            "overlay_transport_packet_send_false",
        )
        refresh.assert_not_called()

    def test_candidate_teardown_leaves_active_link_and_peer_state_untouched(self):
        candidate_link = FakeLink()
        candidate_link_id = "candidate-overlay"
        self.bridge._overlay_links_by_id[candidate_link_id] = {
            "linkId": candidate_link_id,
            "link": candidate_link,
            "peerPresenceHash": self.peer_hash,
            "migration_candidate": True,
            "manager_kind": "overlay",
            "manager_state": self.bridge._LINK_STATE_CONNECTING,
            "generation": 0,
        }
        self.bridge._overlay_link_ids_by_object[id(candidate_link)] = candidate_link_id

        with mock.patch.object(
            self.bridge,
            "_run_with_timeout",
            return_value=(True, None, None),
        ), mock.patch.object(
            self.bridge,
            "emit_overlay_link_state",
        ), mock.patch.object(
            self.bridge,
            "_demote_overlay_fanout_peer",
        ) as demote, mock.patch.object(
            self.bridge,
            "_overlay_enqueue_peer_recovery",
        ) as recovery:
            self.bridge._teardown_overlay_link_id(
                candidate_link_id,
                "overlay_transport_packet_send_false",
            )

        self.assertEqual(
            self.bridge._active_overlay_link_id_by_peer_hash[self.peer_hash],
            self.active_link_id,
        )
        self.assertIn(self.active_link_id, self.bridge._overlay_links_by_id)
        demote.assert_not_called()
        recovery.assert_not_called()

    def test_unsolicited_incoming_candidate_is_rejected(self):
        self.bridge._overlay_links_by_id.clear()
        self.bridge._active_overlay_link_id_by_peer_hash.clear()
        incoming = FakeLink()
        with mock.patch.object(
            self.bridge,
            "_enqueue_scheduler_task",
            return_value=True,
        ) as enqueue:
            link_id = self.bridge._register_incoming_overlay_link(
                incoming,
                self.peer_hash,
                "test_candidate",
                migration_candidate=True,
            )

        self.assertEqual(link_id, "")
        self.assertEqual(self.bridge._overlay_links_by_id, {})
        self.assertEqual(enqueue.call_count, 1)

    def test_capable_active_peer_can_register_protected_incoming_candidate(self):
        self.active_state["incoming"] = True
        self.bridge._inbound_overlay_neighbors[self.peer_hash] = time.time()
        incoming = FakeLink()
        incoming.remote_identity = object()
        with mock.patch.object(
            self.bridge,
            "_send_overlay_hello_for_link",
        ) as send_hello, mock.patch.object(
            self.bridge,
            "derive_presence_destination_hash_for_identity",
            return_value=self.peer_hash,
        ):
            link_id = self.bridge._register_incoming_overlay_link(
                incoming,
                self.peer_hash,
                "test_candidate",
                migration_candidate=True,
            )

        self.assertTrue(link_id)
        self.assertTrue(
            self.bridge._overlay_links_by_id[link_id]["migration_candidate"]
        )
        self.assertTrue(
            self.bridge._overlay_links_by_id[link_id]["migration_peer_authenticated"]
        )
        send_hello.assert_called_once_with(link_id, "incoming:test_candidate")
        self.assertEqual(
            self.bridge._active_overlay_link_id_by_peer_hash[self.peer_hash],
            self.active_link_id,
        )

    def test_unidentified_incoming_candidate_cannot_replace_active_link(self):
        self.active_state["incoming"] = True
        self.bridge._inbound_overlay_neighbors[self.peer_hash] = time.time()
        incoming = FakeLink()
        with mock.patch.object(
            self.bridge,
            "_send_overlay_hello_for_link",
        ) as send_hello, mock.patch.object(
            self.bridge,
            "_send_overlay_transport_control",
            return_value=True,
        ) as send_control:
            link_id = self.bridge._register_incoming_overlay_link(
                incoming,
                self.peer_hash,
                "test_candidate",
                migration_candidate=True,
            )

        self.assertTrue(link_id)
        candidate = self.bridge._overlay_links_by_id[link_id]
        self.assertFalse(candidate["migration_peer_authenticated"])
        self.assertFalse(candidate.get("overlay_transport_admitted") is True)
        send_hello.assert_not_called()
        self.assertTrue(
            self.bridge._handle_overlay_transport_control(
                {
                    "t": self.bridge._OVERLAY_HELLO_WIRE_TYPE,
                    "r": self.peer_hash,
                    "c": [self.bridge._OVERLAY_ROUTE_MIGRATION_CAPABILITY],
                    "m": self.bridge._OVERLAY_ROUTE_MIGRATION_MARKER,
                },
                incoming,
                link_id,
                candidate,
            )
        )
        send_control.assert_not_called()
        self.assertFalse(candidate["migration_ready_event"].is_set())
        self.assertFalse(
            self.bridge._promote_overlay_migration_candidate(
                self.peer_hash,
                link_id,
                "unauthenticated_commit",
            )
        )
        self.assertEqual(
            self.bridge._active_overlay_link_id_by_peer_hash[self.peer_hash],
            self.active_link_id,
        )

    def test_mismatched_incoming_candidate_identity_is_rejected(self):
        self.active_state["incoming"] = True
        self.bridge._inbound_overlay_neighbors[self.peer_hash] = time.time()
        incoming = FakeLink()
        incoming.remote_identity = object()
        with mock.patch.object(
            self.bridge,
            "derive_presence_destination_hash_for_identity",
            return_value="cd" * 16,
        ), mock.patch.object(
            self.bridge,
            "_enqueue_scheduler_task",
            return_value=True,
        ) as enqueue:
            link_id = self.bridge._register_incoming_overlay_link(
                incoming,
                self.peer_hash,
                "test_candidate",
                migration_candidate=True,
            )

        self.assertEqual(link_id, "")
        self.assertNotIn(id(incoming), self.bridge._overlay_link_ids_by_object)
        enqueue.assert_called_once()

    def test_remote_commit_retains_old_link_until_finalize(self):
        self.active_state["incoming"] = True
        self.bridge._inbound_overlay_neighbors[self.peer_hash] = time.time()
        candidate_link_id = "candidate-overlay"
        transaction_id = "55" * 8
        candidate = dict(self.active_state)
        candidate.update(
            {
                "linkId": candidate_link_id,
                "link": FakeLink(),
                "incoming": True,
                "migration_candidate": True,
                "migration_source_link_id": self.active_link_id,
                "migration_peer_authenticated": True,
                "overlay_transport_admitted": True,
            }
        )
        self.bridge._overlay_links_by_id[candidate_link_id] = candidate

        with mock.patch.object(
            self.bridge,
            "emit_overlay_link_state",
        ), mock.patch.object(
            self.bridge,
            "_schedule_delayed_presence_announce_replay",
        ), mock.patch.object(
            self.bridge,
            "_flush_overlay_link_pending",
        ), mock.patch.object(
            self.bridge,
            "_send_overlay_transport_control",
            return_value=True,
        ) as send, mock.patch.object(
            self.bridge,
            "_schedule_overlay_duplicate_close",
        ) as delayed_close, mock.patch.object(
            self.bridge,
            "_overlay_enqueue_dedup",
        ):
            commit = {
                "t": self.bridge._OVERLAY_MIGRATION_COMMIT_WIRE_TYPE,
                "r": self.peer_hash,
                "q": transaction_id,
            }
            self.assertTrue(
                self.bridge._handle_overlay_transport_control(
                    commit,
                    candidate["link"],
                    candidate_link_id,
                    candidate,
                )
            )
            self.assertEqual(
                self.bridge._active_overlay_link_id_by_peer_hash[self.peer_hash],
                candidate_link_id,
            )
            delayed_close.assert_not_called()
            self.assertEqual(
                send.call_args.args[2],
                self.bridge._OVERLAY_MIGRATION_ACK_WIRE_TYPE,
            )
            self.assertTrue(
                self.bridge._handle_overlay_transport_control(
                    commit,
                    candidate["link"],
                    candidate_link_id,
                    candidate,
                )
            )
            self.assertEqual(send.call_count, 2)
            delayed_close.assert_not_called()

            finalize = {
                "t": self.bridge._OVERLAY_MIGRATION_FINALIZE_WIRE_TYPE,
                "r": self.peer_hash,
                "q": transaction_id,
            }
            self.assertTrue(
                self.bridge._handle_overlay_transport_control(
                    finalize,
                    candidate["link"],
                    candidate_link_id,
                    candidate,
                )
            )
            delayed_close.assert_called_once_with(
                self.peer_hash,
                candidate_link_id,
                self.active_link_id,
                "route_migrated",
            )

    def test_delayed_remote_identity_unlocks_incoming_candidate(self):
        self.active_state["incoming"] = True
        self.bridge._inbound_overlay_neighbors[self.peer_hash] = time.time()
        incoming = FakeLink()
        with mock.patch.object(
            self.bridge,
            "_send_overlay_hello_for_link",
        ) as send_hello:
            link_id = self.bridge._register_incoming_overlay_link(
                incoming,
                self.peer_hash,
                "test_candidate",
                migration_candidate=True,
            )
            send_hello.assert_not_called()

            identity = object()
            incoming.remote_identity = identity
            with mock.patch.object(
                self.bridge,
                "derive_presence_destination_hash_for_identity",
                return_value=self.peer_hash,
            ), mock.patch.object(
                self.bridge,
                "find_peer_hash_for_identity",
                return_value=self.peer_hash,
            ), mock.patch.object(
                self.bridge,
                "emit_overlay_link_state",
            ), mock.patch.object(
                self.bridge,
                "_note_overlay_peer_alive",
            ), mock.patch.object(
                self.bridge,
                "_register_active_overlay_for_peer",
            ), mock.patch.object(
                self.bridge,
                "_overlay_enqueue_dedup",
            ):
                self.bridge.on_overlay_link_remote_identified(incoming, identity)

        candidate = self.bridge._overlay_links_by_id[link_id]
        self.assertTrue(candidate["migration_peer_authenticated"])
        self.assertTrue(candidate["overlay_transport_admitted"])
        send_hello.assert_called_once_with(link_id, "migration_identity_verified")


class PresenceBridgeResourceSchedulingTest(unittest.TestCase):
    def setUp(self):
        self.bridge = load_bridge()
        self.peer_hash = "ab" * 16

    def test_resource_commands_use_fast_control_lane(self):
        actions = (
            "accept_reticulum_chat_resource",
            "send_reticulum_chat_resource",
            "authorize_reticulum_chat_resource",
            "reject_reticulum_chat_resource",
            "cancel_reticulum_resource",
        )
        for action in actions:
            with self.subTest(action=action):
                self.assertEqual(
                    self.bridge._scheduler_lane_for_command(action),
                    "resource-control",
                )

    def test_qapp_commands_are_isolated_by_work_class_and_owner(self):
        first = {"payload": {"managerKey": "owner-a"}}
        same_owner = {"payload": {"managerKey": "owner-a"}}
        second = {"payload": {"managerKey": "owner-b"}}

        rpc_lane = self.bridge._scheduler_lane_for_command(
            "qapp_rns_request", first
        )
        self.assertEqual(
            rpc_lane,
            self.bridge._scheduler_lane_for_command(
                "qapp_rns_request", same_owner
            ),
        )
        self.assertTrue(rpc_lane.startswith("qapp-rpc-"))
        self.assertTrue(
            self.bridge._scheduler_lane_for_command(
                "qapp_rns_send", first
            ).startswith("qapp-realtime-")
        )
        self.assertTrue(
            self.bridge._scheduler_lane_for_command(
                "qapp_rns_connect", second
            ).startswith("qapp-lifecycle-")
        )
        self.assertEqual(
            self.bridge._scheduler_lane_for_command("publish_presence"),
            "control-send",
        )
        self.assertIn(rpc_lane, self.bridge._SCHEDULER_QUEUE_MAX_BY_LANE)

    def test_full_qapp_rpc_lane_does_not_consume_control_capacity(self):
        message = {"payload": {"managerKey": "owner-a"}}
        rpc_lane = self.bridge._scheduler_lane_for_command(
            "qapp_rns_request", message
        )
        previous = dict(self.bridge._scheduler_queues)
        try:
            self.bridge._scheduler_queues[rpc_lane] = queue.Queue(maxsize=1)
            self.bridge._scheduler_queues["control-send"] = queue.Queue(maxsize=1)
            self.bridge._scheduler_queues[rpc_lane].put_nowait(object())

            self.assertFalse(
                self.bridge._enqueue_scheduler_task(
                    rpc_lane, "blocked-rpc", lambda: None
                )
            )
            self.assertTrue(
                self.bridge._enqueue_scheduler_task(
                    "control-send", "healthy-control", lambda: None
                )
            )
        finally:
            self.bridge._scheduler_queues.clear()
            self.bridge._scheduler_queues.update(previous)

    def test_resource_open_shard_is_stable_for_a_peer(self):
        lane = self.bridge._resource_open_scheduler_lane(self.peer_hash)
        self.assertEqual(
            lane,
            self.bridge._resource_open_scheduler_lane(self.peer_hash.upper()),
        )
        self.assertIn(lane, self.bridge._SCHEDULER_QUEUE_MAX_BY_LANE)
        self.assertTrue(lane.startswith("resource-open-"))

    def test_only_one_link_handshake_starts_per_peer(self):
        first = {"peerPresenceHash": self.peer_hash, "transferId": "first"}
        second = {"peerPresenceHash": self.peer_hash, "transferId": "second"}
        scheduled = []
        started = []
        with mock.patch.object(
            self.bridge,
            "_enqueue_scheduler_task",
            side_effect=lambda lane, name, fn, *args, **kwargs: scheduled.append(
                (lane, name, fn, args, kwargs)
            )
            or True,
        ), mock.patch.object(
            self.bridge,
            "_run_qchat_file_open_task",
            side_effect=lambda state: started.append(state),
        ):
            self.assertTrue(self.bridge._queue_qchat_file_open_state(first))
            self.assertTrue(self.bridge._queue_qchat_file_open_state(second))
            self.assertEqual(len(scheduled), 1)

            self.bridge._run_qchat_file_peer_open_queue(self.peer_hash)
            self.assertEqual(started, [first])

            self.bridge._run_qchat_file_peer_open_queue(self.peer_hash)
            self.assertEqual(started, [first])

            self.bridge._release_qchat_file_open_slot(first)
            self.bridge._run_qchat_file_peer_open_queue(self.peer_hash)
            self.assertEqual(started, [first, second])

    def test_chat_opens_are_queued_before_bulk_resources(self):
        bulk = {
            "peerPresenceHash": self.peer_hash,
            "transferId": "bulk",
            "resourceType": "reticulum_group_resource",
        }
        chat = {
            "peerPresenceHash": self.peer_hash,
            "transferId": "chat",
            "resourceType": self.bridge._RETICULUM_CHAT_RESOURCE_TYPE,
        }
        with mock.patch.object(
            self.bridge,
            "_schedule_qchat_file_peer_open_drain",
            return_value=True,
        ):
            self.assertTrue(self.bridge._queue_qchat_file_open_state(bulk))
            self.assertTrue(self.bridge._queue_qchat_file_open_state(chat))

        queued = list(self.bridge._qchat_file_open_queue_by_peer[self.peer_hash])
        self.assertEqual([item["transferId"] for item in queued], ["chat", "bulk"])

    def test_active_resource_links_are_bounded_per_peer(self):
        waiting = {
            "peerPresenceHash": self.peer_hash,
            "transferId": "waiting",
            "resourceType": self.bridge._RETICULUM_CHAT_RESOURCE_TYPE,
        }
        started = []
        with mock.patch.object(
            self.bridge,
            "_schedule_qchat_file_peer_open_drain",
            return_value=True,
        ):
            self.assertTrue(self.bridge._queue_qchat_file_open_state(waiting))
        for index in range(self.bridge._QCHAT_FILE_ACTIVE_OUTGOING_MAX_PER_PEER):
            self.bridge._qchat_file_links_by_id[f"active-{index}"] = {
                "peerPresenceHash": self.peer_hash,
                "incoming": False,
                "transferId": f"active-{index}",
            }
        with mock.patch.object(
            self.bridge,
            "_run_qchat_file_open_task",
            side_effect=lambda state: started.append(state),
        ):
            self.bridge._run_qchat_file_peer_open_queue(self.peer_hash)
            self.assertEqual(started, [])
            self.bridge._qchat_file_links_by_id.pop("active-0")
            self.bridge._run_qchat_file_peer_open_queue(self.peer_hash)
            self.assertEqual(started, [waiting])

    def test_chat_can_use_reserved_slot_while_bulk_is_at_its_limit(self):
        bulk_waiting = {
            "peerPresenceHash": self.peer_hash,
            "transferId": "bulk-waiting",
            "resourceType": "reticulum_group_resource",
        }
        chat_waiting = {
            "peerPresenceHash": self.peer_hash,
            "transferId": "chat-waiting",
            "resourceType": self.bridge._RETICULUM_CHAT_RESOURCE_TYPE,
        }
        with mock.patch.object(
            self.bridge,
            "_schedule_qchat_file_peer_open_drain",
            return_value=True,
        ):
            self.assertTrue(self.bridge._queue_qchat_file_open_state(bulk_waiting))
            self.assertTrue(self.bridge._queue_qchat_file_open_state(chat_waiting))
        for index in range(self.bridge._QCHAT_FILE_BULK_ACTIVE_MAX_PER_PEER):
            self.bridge._qchat_file_links_by_id[f"bulk-active-{index}"] = {
                "peerPresenceHash": self.peer_hash,
                "incoming": False,
                "transferId": f"bulk-active-{index}",
                "resourceType": "reticulum_group_resource",
            }
        started = []
        with mock.patch.object(
            self.bridge,
            "_run_qchat_file_open_task",
            side_effect=lambda state: started.append(state),
        ):
            self.bridge._run_qchat_file_peer_open_queue(self.peer_hash)

        self.assertEqual(started, [chat_waiting])
        self.assertIn(
            bulk_waiting,
            self.bridge._qchat_file_open_queue_by_peer[self.peer_hash],
        )

    def test_successful_link_removal_wakes_waiting_peer_queue(self):
        waiting = {"peerPresenceHash": self.peer_hash, "transferId": "waiting"}
        with mock.patch.object(
            self.bridge,
            "_schedule_qchat_file_peer_open_drain",
            return_value=True,
        ):
            self.assertTrue(self.bridge._queue_qchat_file_open_state(waiting))
        link = FakeLink()
        active = {
            "peerPresenceHash": self.peer_hash,
            "transferId": "completed",
            "incoming": False,
            "link": link,
        }
        self.bridge._qchat_file_links_by_id["completed-link"] = active
        self.bridge._qchat_file_link_ids_by_object[id(link)] = "completed-link"

        with mock.patch.object(
            self.bridge,
            "_schedule_qchat_file_peer_open_drain",
            return_value=True,
        ) as schedule, mock.patch.object(
            self.bridge,
            "_teardown_reticulum_link_bounded",
        ):
            self.bridge._qchat_file_receiver_transfer_done(
                self.peer_hash,
                "completed",
            )

        schedule.assert_any_call(self.peer_hash)
        self.assertIn(
            waiting,
            self.bridge._qchat_file_open_queue_by_peer[self.peer_hash],
        )

    def test_final_unestablished_link_failure_cleans_pending_transfer(self):
        transfer_id = "max-attempts"
        link = FakeLink()
        pending = {
            "peerPresenceHash": self.peer_hash,
            "transferId": transfer_id,
        }
        state = {
            "peerPresenceHash": self.peer_hash,
            "transferId": transfer_id,
            "incoming": False,
            "established": False,
            "open_attempts": self.bridge._QCHAT_FILE_LINK_MAX_OPEN_ATTEMPTS,
            "authMessage": {"type": "test"},
            "receive_root": pending,
            "link": link,
        }
        self.bridge._qchat_file_store_pending_receive(self.peer_hash, pending)
        self.bridge._qchat_file_links_by_id["max-link"] = state
        self.bridge._qchat_file_link_ids_by_object[id(link)] = "max-link"

        with mock.patch.object(
            self.bridge,
            "_schedule_qchat_file_peer_open_drain",
            return_value=True,
        ), mock.patch.object(self.bridge, "_qchat_file_emit") as emit:
            self.bridge.on_qchat_file_link_closed(link)

        failed = [
            call
            for call in emit.call_args_list
            if call.args and call.args[0] == "failed"
        ]
        self.assertEqual(len(failed), 1)
        self.assertEqual(
            failed[0].args[1]["reason"],
            "file_link_open_attempts_exhausted",
        )
        self.assertNotIn(
            transfer_id,
            self.bridge._qchat_file_accepts_by_transfer,
        )
        self.assertTrue(pending.get("cancelled"))

    def test_exhausted_parallel_link_keeps_viable_sibling_transfer(self):
        transfer_id = "parallel-transfer"
        failed_link = FakeLink()
        pending = {
            "peerPresenceHash": self.peer_hash,
            "transferId": transfer_id,
        }
        failed_state = {
            "peerPresenceHash": self.peer_hash,
            "transferId": transfer_id,
            "incoming": False,
            "established": False,
            "open_attempts": self.bridge._QCHAT_FILE_LINK_MAX_OPEN_ATTEMPTS,
            "authMessage": {"type": "test"},
            "receive_root": pending,
            "link": failed_link,
        }
        sibling = {
            "peerPresenceHash": self.peer_hash,
            "transferId": transfer_id,
            "incoming": False,
            "established": True,
            "receive_root": pending,
        }
        self.bridge._qchat_file_store_pending_receive(self.peer_hash, pending)
        self.bridge._qchat_file_links_by_id["failed-link"] = failed_state
        self.bridge._qchat_file_link_ids_by_object[id(failed_link)] = "failed-link"
        self.bridge._qchat_file_links_by_id["sibling-link"] = sibling

        with mock.patch.object(
            self.bridge,
            "_schedule_qchat_file_peer_open_drain",
            return_value=True,
        ), mock.patch.object(self.bridge, "_qchat_file_emit") as emit:
            self.bridge.on_qchat_file_link_closed(failed_link)

        self.assertFalse(
            any(call.args and call.args[0] == "failed" for call in emit.call_args_list)
        )
        self.assertIn(
            transfer_id,
            self.bridge._qchat_file_accepts_by_transfer,
        )
        self.assertFalse(pending.get("cancelled", False))

    def test_path_timeout_cleans_pending_transfer(self):
        transfer_id = "path-timeout"
        pending = {
            "peerPresenceHash": self.peer_hash,
            "transferId": transfer_id,
        }
        state = {
            "peerPresenceHash": self.peer_hash,
            "transferId": transfer_id,
            "incoming": False,
            "receive_root": pending,
        }
        self.bridge._qchat_file_store_pending_receive(self.peer_hash, pending)

        with mock.patch.object(
            self.bridge,
            "_open_qchat_file_link_for_state",
            side_effect=TimeoutError("no path"),
        ), mock.patch.object(
            self.bridge,
            "_schedule_qchat_file_peer_open_drain",
            return_value=True,
        ), mock.patch.object(self.bridge, "_qchat_file_emit") as emit:
            self.bridge._run_qchat_file_open_task(state)

        emit.assert_any_call(
            "failed",
            mock.ANY,
        )
        self.assertNotIn(
            transfer_id,
            self.bridge._qchat_file_accepts_by_transfer,
        )
        self.assertTrue(pending.get("cancelled"))

    def test_path_timeout_keeps_viable_parallel_sibling(self):
        transfer_id = "parallel-path-timeout"
        pending = {
            "peerPresenceHash": self.peer_hash,
            "transferId": transfer_id,
        }
        timed_out_state = {
            "peerPresenceHash": self.peer_hash,
            "transferId": transfer_id,
            "incoming": False,
            "receive_root": pending,
        }
        sibling = {
            "peerPresenceHash": self.peer_hash,
            "transferId": transfer_id,
            "incoming": False,
            "established": True,
            "receive_root": pending,
        }
        self.bridge._qchat_file_store_pending_receive(self.peer_hash, pending)
        self.bridge._qchat_file_links_by_id["path-sibling"] = sibling

        with mock.patch.object(
            self.bridge,
            "_open_qchat_file_link_for_state",
            side_effect=TimeoutError("no path"),
        ), mock.patch.object(
            self.bridge,
            "_schedule_qchat_file_peer_open_drain",
            return_value=True,
        ), mock.patch.object(self.bridge, "_qchat_file_emit") as emit:
            self.bridge._run_qchat_file_open_task(timed_out_state)

        self.assertFalse(
            any(call.args and call.args[0] == "failed" for call in emit.call_args_list)
        )
        self.assertIn(
            transfer_id,
            self.bridge._qchat_file_accepts_by_transfer,
        )
        self.assertFalse(pending.get("cancelled", False))

    def test_path_timeout_fails_once_when_only_queued_siblings_remain(self):
        transfer_id = "queued-path-timeout"
        pending = {
            "peerPresenceHash": self.peer_hash,
            "transferId": transfer_id,
        }
        timed_out_state = {
            "peerPresenceHash": self.peer_hash,
            "transferId": transfer_id,
            "incoming": False,
            "receive_root": pending,
        }
        queued_sibling = {
            "peerPresenceHash": self.peer_hash,
            "transferId": transfer_id,
            "incoming": False,
            "receive_root": pending,
        }
        self.bridge._qchat_file_store_pending_receive(self.peer_hash, pending)
        with mock.patch.object(
            self.bridge,
            "_schedule_qchat_file_peer_open_drain",
            return_value=True,
        ):
            self.assertTrue(
                self.bridge._queue_qchat_file_open_state(queued_sibling)
            )

        with mock.patch.object(
            self.bridge,
            "_open_qchat_file_link_for_state",
            side_effect=TimeoutError("no path"),
        ), mock.patch.object(
            self.bridge,
            "_schedule_qchat_file_peer_open_drain",
            return_value=True,
        ), mock.patch.object(self.bridge, "_qchat_file_emit") as emit:
            self.bridge._run_qchat_file_open_task(timed_out_state)

        failed = [
            call
            for call in emit.call_args_list
            if call.args and call.args[0] == "failed"
        ]
        self.assertEqual(len(failed), 1)
        self.assertNotIn(
            transfer_id,
            self.bridge._qchat_file_accepts_by_transfer,
        )
        self.assertTrue(pending.get("cancelled"))

    def test_terminal_cleanup_does_not_cancel_another_peer_transfer(self):
        current = {
            "peerPresenceHash": self.peer_hash,
            "transferId": "current-transfer",
        }
        stale_state = {
            "peerPresenceHash": self.peer_hash,
            "transferId": "stale-transfer",
            "incoming": False,
        }
        self.bridge._qchat_file_store_pending_receive(self.peer_hash, current)

        with mock.patch.object(
            self.bridge,
            "_schedule_qchat_file_peer_open_drain",
            return_value=True,
        ), mock.patch.object(self.bridge, "_qchat_file_emit"):
            self.bridge._qchat_file_fail_open_state(
                stale_state,
                "link_open_failed",
                force_transfer_failure=True,
            )

        self.assertIn(
            "current-transfer",
            self.bridge._qchat_file_accepts_by_transfer,
        )
        self.assertFalse(current.get("cancelled", False))

    def test_cancelled_transfer_is_removed_from_open_queue(self):
        receive_root = {"cancelled": False}
        waiting = {
            "peerPresenceHash": self.peer_hash,
            "transferId": "cancelled",
            "receive_root": receive_root,
        }
        with mock.patch.object(
            self.bridge,
            "_schedule_qchat_file_peer_open_drain",
            return_value=True,
        ):
            self.assertTrue(self.bridge._queue_qchat_file_open_state(waiting))
        receive_root["cancelled"] = True

        with mock.patch.object(
            self.bridge,
            "_run_qchat_file_open_task",
        ) as open_task:
            self.bridge._run_qchat_file_peer_open_queue(self.peer_hash)

        open_task.assert_not_called()
        self.assertNotIn(
            self.peer_hash,
            self.bridge._qchat_file_open_queue_by_peer,
        )
        self.assertNotIn(id(waiting), self.bridge._qchat_file_open_queue_state_ids)

    def test_waiting_for_path_does_not_consume_link_attempt(self):
        state = {
            "peerPresenceHash": self.peer_hash,
            "peerIdentity": object(),
            "transferId": "waiting-for-path",
        }
        outbound = FakeDestination()
        outbound.hash = bytes.fromhex(self.peer_hash)
        with mock.patch.object(
            self.bridge,
            "build_outbound_destination",
            return_value=outbound,
        ), mock.patch.object(
            self.bridge,
            "_request_qchat_file_path",
            return_value=False,
        ):
            with self.assertRaises(self.bridge._QChatFilePathPending):
                self.bridge._open_qchat_file_link_for_state(state)

        self.assertEqual(int(state.get("open_attempts") or 0), 0)
        self.assertGreater(float(state.get("path_wait_started_at") or 0), 0)

    def test_failed_cached_path_is_refreshed_only_once_while_polling(self):
        state = {
            "peerPresenceHash": self.peer_hash,
            "peerIdentity": object(),
            "transferId": "refresh-once",
        }
        outbound = FakeDestination()
        outbound.hash = bytes.fromhex(self.peer_hash)
        refresh_permissions = []

        def request_path(_destination_hash, _peer_hash, **kwargs):
            refresh_permissions.append(kwargs.get("allow_failed_path_refresh"))
            return False

        with mock.patch.object(
            self.bridge,
            "build_outbound_destination",
            return_value=outbound,
        ), mock.patch.object(
            self.bridge,
            "_peer_has_recent_unestablished_link_failure",
            return_value=True,
        ), mock.patch.object(
            self.bridge,
            "_request_qchat_file_path",
            side_effect=request_path,
        ):
            for _ in range(2):
                with self.assertRaises(self.bridge._QChatFilePathPending):
                    self.bridge._open_qchat_file_link_for_state(state)

        self.assertEqual(refresh_permissions, [True, False])
        self.assertTrue(state.get("failed_path_refresh_requested"))
        self.assertEqual(int(state.get("open_attempts") or 0), 0)


class PresenceBridgeReusableResourceSessionTest(unittest.TestCase):
    def setUp(self):
        self.bridge = load_bridge()
        self.peer_hash = "ab" * 16

    def pending(
        self,
        transfer_id,
        *,
        resource_type=None,
        logical_resource_type="",
        event_id="",
        sha256="",
        timestamp=None,
    ):
        resource_type = resource_type or self.bridge._RETICULUM_CHAT_RESOURCE_TYPE
        auth = {
            "type": "RCR",
            "transferId": transfer_id,
            "ts": timestamp if timestamp is not None else int(time.time() * 1000),
        }
        if event_id:
            auth["eventId"] = event_id
        return {
            "peerPresenceHash": self.peer_hash,
            "transferId": transfer_id,
            "savePath": f"/tmp/{transfer_id}.recv",
            "fileName": f"{transfer_id}.bin",
            "size": 128,
            "sha256": sha256,
            "resourceType": resource_type,
            "metadata": {
                "groupId": 716,
                **(
                    {"logicalResourceType": logical_resource_type}
                    if logical_resource_type
                    else {}
                ),
                **({"eventId": event_id} if event_id else {}),
            },
            "peerIdentity": object(),
            "authMessage": auth,
        }

    def session(self, lane="fast", established=True, slot=0, session_id=None):
        session_id = session_id or f"session-{lane}-{slot}"
        link = FakeSessionLink()
        state = {
            "linkId": session_id,
            "manager_kind": "resource_session",
            "sessionKey": self.bridge._resource_session_key(self.peer_hash, lane, slot),
            "sessionLane": lane,
            "sessionSlot": slot,
            "peerPresenceHash": self.peer_hash,
            "incoming": False,
            "established": established,
            "remote_ready": established,
            "provider_ready_sent": established,
            "created_at": time.time(),
            "link_created_monotonic": time.monotonic(),
            "last_used_at": time.time(),
            "pending_jobs": [],
            "active_requests": {},
            "provider_active": 0,
            "link": link,
            "generation": 1,
            "activity_generation": 1,
        }
        self.bridge._qchat_file_links_by_id[session_id] = state
        self.bridge._qchat_file_link_ids_by_object[id(link)] = session_id
        self.bridge._resource_sessions_by_key[state["sessionKey"]] = session_id
        return state, link

    def test_prepare_reuse_does_not_extend_an_idle_session(self):
        state, _link = self.session(lane="fast")
        idle_at = time.time() - 30
        state["last_used_at"] = idle_at
        state["activity_generation"] = 7

        reused, reason = self.bridge._resource_session_get_or_create(
            self.peer_hash,
            object(),
            "fast",
        )

        self.assertIs(reused, state)
        self.assertEqual(reason, "")
        self.assertEqual(state["last_used_at"], idle_at)
        self.assertEqual(state["activity_generation"], 7)

    def test_job_reservation_keeps_session_open_until_enqueue(self):
        state, _link = self.session(lane="fast")
        idle_at = time.time() - 30
        state["last_used_at"] = idle_at
        state["activity_generation"] = 7

        reused, reason = self.bridge._resource_session_get_or_create(
            self.peer_hash,
            object(),
            "fast",
            reserve_for_job=True,
        )

        self.assertIs(reused, state)
        self.assertEqual(reason, "")
        self.assertGreater(state["last_used_at"], idle_at)
        self.assertEqual(state["activity_generation"], 8)

    def test_live_dm_without_response_retires_only_the_stale_session(self):
        state, link = self.session(lane="fast")
        pending = self.pending(
            "stalled-live-dm",
            logical_resource_type="reticulum_chat_dm_page",
        )
        job = {
            "transferId": pending["transferId"],
            "pending": pending,
            "created_at": time.time(),
            "followers": [],
        }
        self.bridge._qchat_file_store_pending_receive(self.peer_hash, pending)
        state["pending_jobs"].append(job)
        timers = []

        class CapturedTimer:
            def __init__(self, delay, callback, args=(), kwargs=None):
                self.delay = delay
                self.callback = callback
                self.args = args
                self.kwargs = kwargs or {}
                self.cancelled = False

            def start(self):
                timers.append(self)

            def cancel(self):
                self.cancelled = True

        with mock.patch.object(
            self.bridge.threading,
            "Timer",
            CapturedTimer,
        ), mock.patch.object(
            self.bridge,
            "_resource_session_note_failed_link_path",
        ) as note_failed_path, mock.patch.object(
            self.bridge,
            "_teardown_reticulum_link_bounded",
        ), mock.patch.object(self.bridge, "_qchat_file_emit") as emit:
            self.bridge._resource_session_dispatch_pending(state)

            self.assertEqual(len(link.requests), 1)
            self.assertEqual(len(timers), 1)
            receipt = link.requests[0][3]
            self.assertFalse(receipt.cancelled)

            timers[0].callback(*timers[0].args, **timers[0].kwargs)

        self.assertEqual(receipt.status, receipt.FAILED)
        self.assertIsNotNone(receipt.concluded_at)
        self.assertTrue(job["completed"])
        self.assertTrue(state["closing"])
        self.assertNotIn(state["sessionKey"], self.bridge._resource_sessions_by_key)
        self.assertNotIn(state["linkId"], self.bridge._qchat_file_links_by_id)
        self.assertNotIn(state["sessionKey"], self.bridge._resource_session_failures_by_key)
        note_failed_path.assert_not_called()
        failures = [
            call
            for call in emit.call_args_list
            if call.args and call.args[0] == "failed"
        ]
        self.assertEqual(len(failures), 1)
        self.assertEqual(
            failures[0].args[1]["reason"],
            "resource_live_dm_no_response",
        )

    def test_live_dm_response_progress_cancels_the_stale_session_watchdog(self):
        state, link = self.session(lane="fast")
        pending = self.pending(
            "progressing-live-dm",
            logical_resource_type="reticulum_chat_dm_page",
        )
        job = {
            "transferId": pending["transferId"],
            "pending": pending,
            "created_at": time.time(),
            "followers": [],
        }
        self.bridge._qchat_file_store_pending_receive(self.peer_hash, pending)
        state["pending_jobs"].append(job)
        timers = []

        class CapturedTimer:
            def __init__(self, delay, callback, args=(), kwargs=None):
                self.delay = delay
                self.callback = callback
                self.args = args
                self.kwargs = kwargs or {}
                self.cancelled = False

            def start(self):
                timers.append(self)

            def cancel(self):
                self.cancelled = True

        with mock.patch.object(self.bridge.threading, "Timer", CapturedTimer):
            self.bridge._resource_session_dispatch_pending(state)
            receipt = link.requests[0][3]
            receipt.progress = 0.25
            link.requests[0][2]["progress_callback"](receipt)

        self.assertTrue(job["response_started"])
        self.assertTrue(timers[0].cancelled)
        self.assertNotIn("live_dm_response_timer", job)
        self.assertFalse(state.get("closing", False))

    def test_parallel_peer_lookup_requires_an_exact_transfer_id(self):
        first = self.pending("first-range", resource_type="reticulum_group_resource_range")
        second = self.pending("second-range", resource_type="reticulum_group_resource_range")
        self.bridge._qchat_file_store_pending_receive(self.peer_hash, first)
        self.bridge._qchat_file_store_pending_receive(self.peer_hash, second)

        self.assertIs(
            self.bridge._qchat_file_get_pending_receive(self.peer_hash, "first-range"),
            first,
        )
        self.assertIs(
            self.bridge._qchat_file_get_pending_receive(self.peer_hash, "second-range"),
            second,
        )
        self.assertIsNone(
            self.bridge._qchat_file_get_pending_receive(self.peer_hash, "unknown-range")
        )
        self.assertIsNone(self.bridge._qchat_file_get_pending_receive(self.peer_hash))

        self.bridge._qchat_file_remove_pending_receive(self.peer_hash, "second-range")
        self.assertIs(self.bridge._qchat_file_get_pending_receive(self.peer_hash), first)

    def test_parallel_ranges_with_same_event_have_distinct_semantic_keys(self):
        first = self.pending(
            "first-range",
            resource_type="reticulum_group_resource_range",
            event_id="shared-event",
        )
        second = self.pending(
            "second-range",
            resource_type="reticulum_group_resource_range",
            event_id="shared-event",
        )
        file_hash = "ab" * 32
        first["metadata"].update(
            {"fileHash": file_hash, "byteRanges": [[0, 1048576]]}
        )
        second["metadata"].update(
            {"fileHash": file_hash, "byteRanges": [[1048576, 2097152]]}
        )

        self.assertNotEqual(
            self.bridge._resource_session_semantic_key(first),
            self.bridge._resource_session_semantic_key(second),
        )

    def test_session_response_skips_legacy_peer_fallback_callbacks(self):
        _state, link = self.session(lane="bulk")
        first = self.pending("first-range", resource_type="reticulum_group_resource_range")
        second = self.pending("second-range", resource_type="reticulum_group_resource_range")
        self.bridge._qchat_file_store_pending_receive(self.peer_hash, first)
        self.bridge._qchat_file_store_pending_receive(self.peer_hash, second)

        class ResponseResource:
            request_id = bytes.fromhex("33" * 16)

            def __init__(self, response_link):
                self.link = response_link

        resource = ResponseResource(link)
        with mock.patch.object(
            self.bridge,
            "_qchat_file_get_pending_receive",
        ) as get_pending, mock.patch.object(self.bridge, "_qchat_file_emit") as emit:
            self.bridge.on_qchat_file_resource_started(resource)
            self.bridge.on_qchat_file_resource_concluded(resource)

        get_pending.assert_not_called()
        emit.assert_not_called()
        self.assertIn("first-range", self.bridge._qchat_file_accepts_by_transfer)
        self.assertIn("second-range", self.bridge._qchat_file_accepts_by_transfer)

    def test_range_response_is_bound_to_its_transfer_and_payload_hash(self):
        contents = b"verified range response"
        payload_hash = self.bridge.hashlib.sha256(contents).hexdigest()
        transfer_id = "verified-range"
        with tempfile.TemporaryDirectory() as directory:
            source_path = Path(directory) / "source.bin"
            save_path = Path(directory) / "received.bin"
            source_path.write_bytes(contents)
            response = open(source_path, "rb")
            receipt = FakeSessionReceipt()
            receipt.response = response
            receipt.metadata = {
                "transferId": transfer_id,
                "size": len(contents),
                "sha256": payload_hash,
            }
            pending = self.pending(
                transfer_id,
                resource_type="reticulum_group_resource_range",
            )
            pending.update(
                {
                    "savePath": str(save_path),
                    "size": len(contents),
                }
            )
            job = {
                "transferId": transfer_id,
                "pending": pending,
                "created_at": time.time(),
                "followers": [],
            }
            self.bridge._qchat_file_store_pending_receive(self.peer_hash, pending)

            with mock.patch.object(self.bridge, "_qchat_file_emit") as emit:
                self.bridge._resource_session_response_received(job, receipt)

            self.assertTrue(job["completed"])
            self.assertEqual(save_path.read_bytes(), contents)
            received = [
                call
                for call in emit.call_args_list
                if call.args and call.args[0] == "received"
            ]
            self.assertEqual(len(received), 1)
            self.assertEqual(received[0].args[1]["transferId"], transfer_id)
            self.assertEqual(received[0].args[1]["payloadHash"], payload_hash)

    def test_chat_event_response_recreates_a_private_destination(self):
        contents = b"private chat history page"
        payload_hash = self.bridge.hashlib.sha256(contents).hexdigest()
        transfer_id = "private-chat-page"
        with tempfile.TemporaryDirectory() as directory:
            source_path = Path(directory) / "source.bin"
            save_path = Path(directory) / "private" / "received.bin"
            source_path.write_bytes(contents)
            receipt = FakeSessionReceipt()
            receipt.response = open(source_path, "rb")
            receipt.metadata = {
                "transferId": transfer_id,
                "size": len(contents),
                "sha256": payload_hash,
            }
            pending = self.pending(transfer_id)
            pending.update(
                {
                    "savePath": str(save_path),
                    "size": len(contents),
                    "sha256": payload_hash,
                }
            )
            job = {
                "transferId": transfer_id,
                "pending": pending,
                "created_at": time.time(),
                "followers": [],
            }
            self.bridge._qchat_file_store_pending_receive(self.peer_hash, pending)

            with mock.patch.object(self.bridge, "_qchat_file_emit"):
                self.bridge._resource_session_response_received(job, receipt)

            self.assertTrue(job["completed"])
            self.assertEqual(save_path.read_bytes(), contents)
            if os.name != "nt":
                self.assertEqual(save_path.parent.stat().st_mode & 0o777, 0o700)
                self.assertEqual(save_path.stat().st_mode & 0o777, 0o600)

    def test_range_response_from_legacy_peer_uses_request_receipt_identity(self):
        contents = b"legacy range response"
        payload_hash = self.bridge.hashlib.sha256(contents).hexdigest()
        transfer_id = "expected-range"
        with tempfile.TemporaryDirectory() as directory:
            source_path = Path(directory) / "source.bin"
            save_path = Path(directory) / "received.bin"
            source_path.write_bytes(contents)
            receipt = FakeSessionReceipt()
            receipt.response = open(source_path, "rb")
            receipt.metadata = {"size": len(contents)}
            pending = self.pending(
                transfer_id,
                resource_type="reticulum_group_resource_range",
            )
            pending.update(
                {
                    "savePath": str(save_path),
                    "size": len(contents),
                }
            )
            job = {
                "transferId": transfer_id,
                "pending": pending,
                "created_at": time.time(),
                "followers": [],
            }
            self.bridge._qchat_file_store_pending_receive(self.peer_hash, pending)

            with mock.patch.object(self.bridge, "_qchat_file_emit") as emit:
                self.bridge._resource_session_response_received(job, receipt)

            self.assertTrue(job["completed"])
            self.assertEqual(save_path.read_bytes(), contents)
            received = [
                call
                for call in emit.call_args_list
                if call.args and call.args[0] == "received"
            ]
            self.assertEqual(len(received), 1)
            self.assertEqual(received[0].args[1]["transferId"], transfer_id)
            self.assertEqual(received[0].args[1]["payloadHash"], payload_hash)

    def test_range_response_rejects_mismatched_metadata_identity(self):
        contents = b"wrong transfer response"
        transfer_id = "expected-range"
        with tempfile.TemporaryDirectory() as directory:
            source_path = Path(directory) / "source.bin"
            save_path = Path(directory) / "received.bin"
            source_path.write_bytes(contents)
            receipt = FakeSessionReceipt()
            receipt.response = open(source_path, "rb")
            receipt.metadata = {"transferId": "different-range"}
            pending = self.pending(
                transfer_id,
                resource_type="reticulum_group_resource_range",
            )
            pending.update({"savePath": str(save_path), "size": len(contents)})
            job = {
                "transferId": transfer_id,
                "pending": pending,
                "created_at": time.time(),
                "followers": [],
            }
            self.bridge._qchat_file_store_pending_receive(self.peer_hash, pending)

            with mock.patch.object(self.bridge, "_qchat_file_emit") as emit:
                self.bridge._resource_session_response_received(job, receipt)

            self.assertFalse(save_path.exists())
            failures = [
                call
                for call in emit.call_args_list
                if call.args and call.args[0] == "failed"
            ]
            self.assertEqual(len(failures), 1)
            self.assertEqual(failures[0].args[1]["reason"], "resource_response_invalid")
            self.assertIn("transfer id mismatch", failures[0].args[1]["error"])

    def test_managed_accept_uses_reusable_session_instead_of_link_queue(self):
        payload = {
            "peerPresenceHash": self.peer_hash,
            "reticulumIdentityPublicKeyBase64": "identity",
            "authMessage": {"type": "RCR", "ts": int(time.time() * 1000)},
            "transferId": "managed",
            "savePath": "/tmp/managed.recv",
            "fileName": "managed.bin",
            "size": 128,
            "resourceType": self.bridge._RETICULUM_CHAT_RESOURCE_TYPE,
            "expires_at": time.time() + 60,
        }
        with mock.patch.object(
            self.bridge,
            "_parse_qchat_file_peer_identity",
            return_value=object(),
        ), mock.patch.object(
            self.bridge,
            "_resource_session_accept",
        ) as accept_session, mock.patch.object(
            self.bridge,
            "_open_qchat_file_link_async",
        ) as open_legacy:
            self.bridge.handle_accept_qchat_file_resource("req", payload)

        accept_session.assert_called_once()
        open_legacy.assert_not_called()

    def test_fast_and_bulk_resources_use_separate_peer_sessions(self):
        fast_job = {
            "pending": self.pending("fast"),
            "created_at": time.time(),
        }
        bulk_job = {
            "pending": self.pending(
                "bulk",
                resource_type="reticulum_group_resource_range",
            ),
            "created_at": time.time(),
        }
        with mock.patch.object(self.bridge, "_resource_session_poll_path"):
            self.assertTrue(self.bridge._resource_session_enqueue_job(fast_job)[0])
            self.assertTrue(self.bridge._resource_session_enqueue_job(bulk_job)[0])

        self.assertIn(
            self.bridge._resource_session_key(self.peer_hash, "fast"),
            self.bridge._resource_sessions_by_key,
        )
        self.assertIn(
            self.bridge._resource_session_key(self.peer_hash, "bulk"),
            self.bridge._resource_sessions_by_key,
        )
        self.assertEqual(len(self.bridge._resource_sessions_by_key), 2)

    def test_live_event_and_history_use_separate_priority_lanes(self):
        history_pending = self.pending("history")
        history_pending["metadata"].update(
            {
                "logicalResourceType": "reticulum_chat_history_page",
                "channelId": "general",
                "direction": "before",
            }
        )
        history_pending["authMessage"].update({"before": {"id": "cursor"}})
        live_pending = self.pending(
            "live",
            event_id="event-live",
            sha256="11" * 32,
        )
        history_job = {"pending": history_pending, "created_at": time.time()}
        live_job = {"pending": live_pending, "created_at": time.time() + 0.01}

        with mock.patch.object(self.bridge, "_resource_session_poll_path"):
            self.assertTrue(self.bridge._resource_session_enqueue_job(history_job)[0])
            self.assertTrue(self.bridge._resource_session_enqueue_job(live_job)[0])

        fast_id = self.bridge._resource_sessions_by_key[
            self.bridge._resource_session_key(self.peer_hash, "fast")
        ]
        bulk_id = self.bridge._resource_sessions_by_key[
            self.bridge._resource_session_key(self.peer_hash, "bulk")
        ]
        self.assertEqual(
            [
                job["pending"]["transferId"]
                for job in self.bridge._qchat_file_links_by_id[fast_id]["pending_jobs"]
            ],
            ["live"],
        )
        self.assertEqual(
            [
                job["pending"]["transferId"]
                for job in self.bridge._qchat_file_links_by_id[bulk_id]["pending_jobs"]
            ],
            ["history"],
        )

    def test_dm_page_uses_fast_lane_for_live_delivery(self):
        self.assertEqual(
            self.bridge._resource_session_lane(
                self.bridge._RETICULUM_CHAT_RESOURCE_TYPE,
                "reticulum_chat_dm_page",
            ),
            "fast",
        )

    def test_author_range_uses_bulk_lane_without_displacing_live_messages(self):
        self.assertEqual(
            self.bridge._resource_session_lane(
                self.bridge._RETICULUM_CHAT_RESOURCE_TYPE,
                "reticulum_chat_author_range",
            ),
            "bulk",
        )
        self.assertEqual(
            self.bridge._resource_session_lane(
                self.bridge._RETICULUM_CHAT_RESOURCE_TYPE,
                "reticulum_chat_live_event",
            ),
            "fast",
        )

    def test_author_range_uses_history_provider_capacity(self):
        self.assertEqual(
            self.bridge._resource_session_provider_class(
                self.bridge._RETICULUM_CHAT_RESOURCE_TYPE,
                "reticulum_chat_author_range",
            ),
            "history",
        )
        self.assertEqual(
            self.bridge._resource_session_provider_class(
                self.bridge._RETICULUM_CHAT_RESOURCE_TYPE,
                "reticulum_chat_live_event",
            ),
            "live",
        )

    def test_prepare_command_reports_fast_lane_for_dm_history(self):
        payload = {
            "peerPresenceHash": self.peer_hash,
            "reticulumIdentityPublicKeyBase64": "identity",
            "resourceType": self.bridge._RETICULUM_CHAT_RESOURCE_TYPE,
            "logicalResourceType": "reticulum_chat_dm_page",
        }
        with mock.patch.object(
            self.bridge,
            "_resource_session_poll_path",
        ), mock.patch.object(
            self.bridge,
            "_parse_qchat_file_peer_identity",
            return_value=object(),
        ), mock.patch.object(self.bridge, "emit_resp") as emit_resp:
            self.bridge.handle_prepare_reticulum_resource_session("dm", payload)

        emit_resp.assert_called_once()
        self.assertTrue(emit_resp.call_args.args[1])
        self.assertEqual(emit_resp.call_args.kwargs["payload"]["lane"], "fast")

    def test_prepare_command_reuses_pending_session_and_reports_state(self):
        peer_identity = object()
        payload = {
            "peerPresenceHash": self.peer_hash,
            "reticulumIdentityPublicKeyBase64": "identity",
            "resourceType": self.bridge._RETICULUM_CHAT_RESOURCE_TYPE,
            "logicalResourceType": "reticulum_chat_history_page",
        }
        with mock.patch.object(
            self.bridge,
            "_resource_session_poll_path",
        ) as poll_path, mock.patch.object(self.bridge, "emit_resp") as emit_resp:
            with mock.patch.object(
                self.bridge,
                "_parse_qchat_file_peer_identity",
                return_value=peer_identity,
            ) as parse_identity:
                self.bridge.handle_prepare_reticulum_resource_session("one", payload)
                self.bridge.handle_prepare_reticulum_resource_session("two", payload)

        poll_path.assert_called_once()
        parse_identity.assert_has_calls(
            [
                mock.call(self.peer_hash, "identity"),
                mock.call(self.peer_hash, "identity"),
            ]
        )
        self.assertEqual(len(self.bridge._resource_sessions_by_key), 1)
        session_id = next(iter(self.bridge._resource_sessions_by_key.values()))
        self.assertIs(
            self.bridge._qchat_file_links_by_id[session_id]["peerIdentity"],
            peer_identity,
        )
        self.assertEqual(emit_resp.call_count, 2)
        self.assertTrue(all(call.args[1] for call in emit_resp.call_args_list))
        self.assertTrue(
            all(
                call.kwargs["payload"]["status"] == "pending"
                and call.kwargs["payload"]["lane"] == "bulk"
                for call in emit_resp.call_args_list
            )
        )

    def test_prepare_command_recalls_identity_when_public_key_is_omitted(self):
        peer_identity = object()
        payload = {
            "peerPresenceHash": self.peer_hash,
            "reticulumIdentityPublicKeyBase64": "",
            "resourceType": self.bridge._RETICULUM_CHAT_RESOURCE_TYPE,
        }

        def recall(peer_hash, source):
            self.assertEqual(peer_hash, self.peer_hash)
            self.assertEqual(source, "ts_seed")
            self.bridge._known_peers[peer_hash] = peer_identity
            return True

        with mock.patch.object(
            self.bridge,
            "ensure_known_peer_from_recall",
            side_effect=recall,
        ), mock.patch.object(
            self.bridge,
            "_resource_session_poll_path",
        ) as poll_path, mock.patch.object(self.bridge, "emit_resp") as emit_resp:
            self.bridge.handle_prepare_reticulum_resource_session("req", payload)

        poll_path.assert_called_once()
        session_id = next(iter(self.bridge._resource_sessions_by_key.values()))
        self.assertIs(
            self.bridge._qchat_file_links_by_id[session_id]["peerIdentity"],
            peer_identity,
        )
        emit_resp.assert_called_once_with(
            "req",
            True,
            payload=mock.ANY,
        )

    def test_prepare_command_rejects_unverified_peer_identity(self):
        payload = {
            "peerPresenceHash": self.peer_hash,
            "reticulumIdentityPublicKeyBase64": "bad-identity",
            "resourceType": self.bridge._RETICULUM_CHAT_RESOURCE_TYPE,
        }
        with mock.patch.object(
            self.bridge,
            "_parse_qchat_file_peer_identity",
            side_effect=ValueError("identity mismatch"),
        ), mock.patch.object(
            self.bridge,
            "_resource_session_poll_path",
        ) as poll_path, mock.patch.object(self.bridge, "emit_resp") as emit_resp:
            self.bridge.handle_prepare_reticulum_resource_session("req", payload)

        poll_path.assert_not_called()
        emit_resp.assert_called_once_with(
            "req",
            False,
            payload={"code": "bad_reticulum_identity"},
            error="identity mismatch",
        )

    def test_prepare_command_parses_real_reticulum_identity(self):
        peer_identity = RNS.Identity()
        peer_hash = self.bridge.destination_hash_hex(
            self.bridge.build_outbound_destination(peer_identity).hash
        )
        public_key = base64.b64encode(peer_identity.get_public_key()).decode("ascii")
        payload = {
            "peerPresenceHash": peer_hash,
            "reticulumIdentityPublicKeyBase64": public_key,
            "resourceType": self.bridge._RETICULUM_CHAT_RESOURCE_TYPE,
        }

        with mock.patch.object(
            self.bridge,
            "_resource_session_poll_path",
        ) as poll_path, mock.patch.object(self.bridge, "emit_resp") as emit_resp:
            self.bridge.handle_prepare_reticulum_resource_session("req", payload)

        poll_path.assert_called_once()
        session_id = next(iter(self.bridge._resource_sessions_by_key.values()))
        parsed_identity = self.bridge._qchat_file_links_by_id[session_id]["peerIdentity"]
        self.assertEqual(parsed_identity.get_public_key(), peer_identity.get_public_key())
        emit_resp.assert_called_once_with("req", True, payload=mock.ANY)

    def test_sessions_are_bounded_per_peer_without_a_global_connection_cap(self):
        with mock.patch.object(self.bridge, "_resource_session_poll_path"):
            for index in range(24):
                peer_hash = f"{index + 1:032x}"
                state, reason = self.bridge._resource_session_get_or_create(
                    peer_hash,
                    object(),
                    "fast",
                )
                self.assertEqual(reason, "")
                self.assertIsInstance(state, dict)

        self.assertEqual(len(self.bridge._resource_sessions_by_key), 24)

    def test_bulk_pool_uses_one_resource_per_link_and_reserves_history(self):
        sessions = [
            self.session(lane="bulk", slot=index)
            for index in range(self.bridge._RESOURCE_SESSION_BULK_POOL_SIZE)
        ]
        for index, (state, _link) in enumerate(sessions[:5]):
            state["pending_jobs"] = [
                {
                    "pending": self.pending(
                        f"range-{index}",
                        resource_type="reticulum_group_resource_range",
                    ),
                    "created_at": time.time() + index / 1000,
                    "followers": [],
                }
            ]
        history = self.pending("visible-history")
        history["metadata"]["logicalResourceType"] = "reticulum_chat_history_page"
        sessions[5][0]["pending_jobs"] = [
            {
                "pending": history,
                "created_at": time.time() + 1,
                "followers": [],
            }
        ]

        for state, _link in sessions:
            self.bridge._resource_session_dispatch_pending(state)

        active = [
            job
            for state, _link in sessions
            for job in state["active_requests"].values()
        ]
        self.assertEqual(sum(len(link.requests) for _state, link in sessions), 6)
        self.assertTrue(all(len(link.requests) == 1 for _state, link in sessions))
        self.assertEqual(
            sum(
                self.bridge._resource_session_job_class(job) == "attachment"
                for job in active
            ),
            5,
        )
        self.assertTrue(
            any(
                job["pending"]["transferId"] == "visible-history"
                for job in active
            )
        )

    def test_session_waits_for_provider_ready_before_dispatch(self):
        state, link = self.session(established=False)
        self.bridge._destination = FakeDestination()
        with mock.patch.object(
            self.bridge,
            "_send_packet_on_link",
            return_value=True,
        ), mock.patch.object(
            self.bridge,
            "_resource_session_dispatch_pending",
        ), mock.patch.object(
            self.bridge,
            "_resource_session_schedule_idle_close",
        ), mock.patch.object(self.bridge, "emit_event") as emit_event:
            self.bridge.on_outgoing_resource_session_established(link)
            self.assertTrue(state["established"])
            self.assertFalse(state["remote_ready"])
            self.assertFalse(
                any(
                    call.args[0] == "reticulum_resource_session"
                    and call.args[1].get("status") == "ready"
                    for call in emit_event.call_args_list
                )
            )
            self.bridge._handle_qchat_file_link_packet(
                json.dumps(
                    {
                        "type": self.bridge._RESOURCE_SESSION_READY_TYPE,
                        "r": self.peer_hash,
                        "lane": "fast",
                        "providerIdleMs": 180000,
                    }
                ).encode("utf-8"),
                FakePacket(link),
            )

        self.assertTrue(state["remote_ready"])
        self.assertEqual(state["remote_provider_idle_seconds"], 180.0)
        emit_event.assert_any_call(
            "reticulum_resource_session",
            {
                "status": "ready",
                "peerPresenceHash": self.peer_hash,
                "lane": "fast",
                "linkId": state["linkId"],
            },
        )

    def test_first_packet_classifies_incoming_resource_session_without_overlay(self):
        link = FakeSessionLink()
        remote_identity = object()
        link.remote_identity = remote_identity
        self.bridge._destination = FakeDestination()
        hello = json.dumps(
            {
                "type": self.bridge._RESOURCE_SESSION_HELLO_TYPE,
                "r": self.peer_hash,
                "lane": "fast",
            }
        ).encode("utf-8")

        with mock.patch.object(
            self.bridge,
            "_schedule_inbound_classify_fallback",
        ), mock.patch.object(
            self.bridge,
            "_destination_hash_for_identity",
            return_value=self.peer_hash,
        ), mock.patch.object(
            self.bridge,
            "_send_packet_on_link",
            return_value=True,
        ) as send_packet, mock.patch.object(
            self.bridge,
            "_resource_session_schedule_idle_close",
        ), mock.patch.object(
            self.bridge,
            "_teardown_reticulum_link_bounded",
        ):
            self.bridge.on_incoming_unified_link_established(link)
            link.packet_callback(hello, FakePacket(link))

            link_id = self.bridge.get_qchat_file_link_id(link)
            self.assertIsInstance(link_id, str)
            self.assertIsNone(self.bridge.get_overlay_link_id(link))
            state = self.bridge.get_qchat_file_link_state(link_id)
            self.assertEqual(state["linkId"], link_id)
            self.assertEqual(state["manager_kind"], "resource_session")
            self.assertEqual(state["peerPresenceHash"], self.peer_hash)
            self.assertTrue(state["provider_ready_sent"])
            send_packet.assert_called_once()
            ready_wire = json.loads(send_packet.call_args.args[1].decode("utf-8"))
            self.assertEqual(
                ready_wire["providerIdleMs"],
                int(
                    self.bridge._RESOURCE_SESSION_INCOMING_IDLE_TIMEOUT_SECONDS
                    * 1000
                ),
            )

            link.closed_callback(link)

        self.assertIsNone(self.bridge.get_qchat_file_link_id(link))
        self.assertNotIn(link_id, self.bridge._qchat_file_links_by_id)

    def test_unidentified_incoming_resource_session_gets_idle_cleanup(self):
        link = FakeSessionLink()
        link.remote_identity = None

        with mock.patch.object(
            self.bridge,
            "_resource_session_schedule_idle_close",
        ) as schedule_idle, mock.patch.object(
            self.bridge,
            "_send_packet_on_link",
        ) as send_packet:
            link_id = self.bridge._register_incoming_resource_session(
                link,
                self.peer_hash,
                "bulk",
            )

        self.assertIsInstance(link_id, str)
        state = self.bridge.get_qchat_file_link_state(link_id)
        self.assertIsInstance(state, dict)
        self.assertFalse(state.get("provider_ready_sent", False))
        send_packet.assert_not_called()
        schedule_idle.assert_called_once_with(state)

    def test_parallel_dispatch_never_exceeds_lane_limit(self):
        for lane, limit in (
            ("fast", self.bridge._RESOURCE_SESSION_FAST_CONCURRENCY),
            ("bulk", self.bridge._RESOURCE_SESSION_BULK_CONCURRENCY),
        ):
            with self.subTest(lane=lane):
                state, link = self.session(lane=lane)
                job_count = limit + 6
                state["pending_jobs"] = [
                    {
                        "pending": self.pending(f"{lane}-parallel-{index}"),
                        "created_at": time.time(),
                        "followers": [],
                    }
                    for index in range(job_count)
                ]

                threads = [
                    threading.Thread(
                        target=self.bridge._resource_session_dispatch_pending,
                        args=(state,),
                    )
                    for _ in range(4)
                ]
                for thread in threads:
                    thread.start()
                for thread in threads:
                    thread.join(timeout=2)

                self.assertEqual(len(state["active_requests"]), limit)
                self.assertEqual(len(link.requests), limit)
                self.assertEqual(len(state["pending_jobs"]), job_count - limit)

    def test_bulk_jobs_are_balanced_across_independent_session_pool(self):
        selected_states = []
        with mock.patch.object(self.bridge, "_resource_session_poll_path"):
            for index in range(self.bridge._RESOURCE_SESSION_BULK_POOL_SIZE * 2):
                state, reason = self.bridge._resource_session_get_or_create(
                    self.peer_hash,
                    object(),
                    "bulk",
                )
                self.assertEqual(reason, "")
                self.assertIsInstance(state, dict)
                state["pending_jobs"].append({"index": index})
                selected_states.append(state)

        unique_states = {state["linkId"]: state for state in selected_states}
        self.assertEqual(
            len(unique_states),
            self.bridge._RESOURCE_SESSION_BULK_POOL_SIZE,
        )
        self.assertEqual(
            sorted(len(state["pending_jobs"]) for state in unique_states.values()),
            [2] * self.bridge._RESOURCE_SESSION_BULK_POOL_SIZE,
        )
        self.assertEqual(
            sorted(state["sessionSlot"] for state in unique_states.values()),
            list(range(self.bridge._RESOURCE_SESSION_BULK_POOL_SIZE)),
        )

    def test_identical_event_downloads_share_one_network_job(self):
        first = self.pending("first", event_id="event-1", sha256="22" * 32)
        second = self.pending("second", event_id="event-1", sha256="22" * 32)
        self.bridge._qchat_file_store_pending_receive(self.peer_hash, first)
        self.bridge._qchat_file_store_pending_receive(self.peer_hash, second)

        with mock.patch.object(
            self.bridge,
            "_resource_session_enqueue_job",
            return_value=(True, ""),
        ) as enqueue, mock.patch.object(self.bridge, "emit_resp"):
            self.bridge._resource_session_accept("req-1", first)
            self.bridge._resource_session_accept("req-2", second)

        self.assertEqual(enqueue.call_count, 1)
        canonical = self.bridge._resource_session_jobs_by_transfer["first"]
        self.assertEqual(len(canonical["followers"]), 1)
        self.assertIs(
            self.bridge._resource_session_jobs_by_transfer["second"],
            canonical["followers"][0],
        )

    def test_stale_authorization_is_not_dispatched(self):
        state, link = self.session()
        job = {
            "pending": self.pending(
                "stale",
                timestamp=int(
                    (time.time() - self.bridge._RESOURCE_SESSION_AUTH_MAX_QUEUE_SECONDS - 1)
                    * 1000
                ),
            ),
            "created_at": time.time() - 100,
            "followers": [],
        }
        with mock.patch.object(self.bridge, "_qchat_file_emit") as emit:
            dispatched = self.bridge._resource_session_dispatch_job(state, job)

        self.assertFalse(dispatched)
        self.assertEqual(link.requests, [])
        self.assertTrue(job["completed"])
        self.assertTrue(
            any(
                call.args[0] == "failed"
                and call.args[1]["reason"] == "resource_auth_refresh_required"
                for call in emit.call_args_list
            )
        )

    def test_request_exception_fails_job_instead_of_leaving_it_active(self):
        state, link = self.session()
        job = {
            "pending": self.pending("request-exception"),
            "created_at": time.time(),
            "followers": [],
            "session": state,
        }
        with mock.patch.object(
            link,
            "request",
            side_effect=RuntimeError("request failed"),
        ), mock.patch.object(self.bridge, "_qchat_file_emit") as emit:
            dispatched = self.bridge._resource_session_dispatch_job(state, job)

        self.assertFalse(dispatched)
        self.assertTrue(job["completed"])
        self.assertNotIn("request-exception", state["active_requests"])
        self.assertTrue(
            any(
                call.args[0] == "failed"
                and call.args[1]["reason"] == "resource_request_send_failed"
                for call in emit.call_args_list
            )
        )

    def test_late_response_after_cancellation_closes_response_file(self):
        job = {
            "completed": True,
            "pending": self.pending("late-response"),
        }
        receipt = FakeSessionReceipt()
        receipt.response = tempfile.TemporaryFile()

        self.bridge._resource_session_response_received(job, receipt)

        self.assertTrue(receipt.response.closed)

    def test_establishment_timeout_fails_jobs_once_and_marks_path_for_refresh(self):
        state, link = self.session(established=False)
        state["link_created_at"] = time.time() - 31
        jobs = [
            {
                "pending": self.pending(f"job-{index}"),
                "created_at": time.time(),
                "followers": [],
                "session": state,
            }
            for index in range(2)
        ]
        state["pending_jobs"] = jobs
        with mock.patch.object(
            self.bridge,
            "_resource_session_note_failed_link_path",
        ) as note_path_failure, mock.patch.object(
            self.bridge,
            "_teardown_reticulum_link_bounded",
        ) as teardown, mock.patch.object(self.bridge, "_qchat_file_emit") as emit:
            self.bridge._resource_session_open_timeout(state)

        note_path_failure.assert_called_once_with(
            state,
            "resource_session_establish_timeout",
        )
        teardown.assert_called_once_with(link, mock.ANY)
        self.assertTrue(all(job["completed"] for job in jobs))
        self.assertEqual(
            len([call for call in emit.call_args_list if call.args[0] == "failed"]),
            2,
        )
        self.assertNotIn(state["sessionKey"], self.bridge._resource_sessions_by_key)

    def test_bulk_establishment_timeout_cannot_poison_fast_dm_session(self):
        fast, _fast_link = self.session(lane="fast", established=True)
        bulk, _bulk_link = self.session(lane="bulk", established=False, slot=0)
        second_bulk, _second_bulk_link = self.session(
            lane="bulk",
            established=False,
            slot=1,
        )

        with mock.patch.object(
            self.bridge.RNS.Transport,
            "request_path",
        ) as request_path:
            self.bridge._resource_session_note_failed_link_path(
                bulk,
                "first_bulk_timeout",
            )
            self.bridge._resource_session_note_failed_link_path(
                second_bulk,
                "second_bulk_timeout",
            )

        lifecycle = self.bridge._lifecycle_state_for_peer(self.peer_hash)
        self.assertNotIn("resource_session_path_failure_generation", lifecycle)
        self.assertEqual(
            lifecycle["resource_session_bulk_path_suspect_reason"],
            "second_bulk_timeout",
        )
        request_path.assert_called_once_with(bytes.fromhex(self.peer_hash))
        self.assertIs(
            self.bridge._qchat_file_links_by_id.get(fast["linkId"]),
            fast,
        )
        self.assertIs(
            self.bridge._resource_sessions_by_key.get(fast["sessionKey"]),
            fast["linkId"],
        )
        self.assertNotIn(
            fast["sessionKey"],
            self.bridge._resource_session_failures_by_key,
        )
        self.assertNotIn("resource_session_path_failure_generation", lifecycle)

    def test_bulk_establishment_timeout_cannot_poison_active_audio_link(self):
        audio_link = FakeSessionLink()
        self.bridge._audio_links_by_id["active-audio"] = {
            "link": audio_link,
            "peerPresenceHash": self.peer_hash,
            "incoming": False,
            "established": True,
            "closing": False,
        }
        first, _first_link = self.session(
            lane="bulk",
            established=False,
            slot=0,
        )
        second, _second_link = self.session(
            lane="bulk",
            established=False,
            slot=1,
        )

        with mock.patch.object(
            self.bridge.RNS.Transport,
            "request_path",
        ) as request_path:
            self.bridge._resource_session_note_failed_link_path(
                first,
                "first_bulk_timeout",
            )
            self.bridge._resource_session_note_failed_link_path(
                second,
                "second_bulk_timeout",
            )

        lifecycle = self.bridge._lifecycle_state_for_peer(self.peer_hash)
        request_path.assert_called_once_with(bytes.fromhex(self.peer_hash))
        self.assertNotIn("resource_session_path_failure_generation", lifecycle)

    def test_fast_establishment_timeout_remains_authoritative_for_path_recovery(self):
        state, _link = self.session(lane="fast", established=False)
        state["link_created_at"] = time.time() - 31
        job = {
            "pending": self.pending("dm-page"),
            "created_at": time.time(),
            "followers": [],
            "session": state,
        }
        state["pending_jobs"] = [job]

        with mock.patch.object(
            self.bridge,
            "_teardown_reticulum_link_bounded",
        ), mock.patch.object(self.bridge, "_qchat_file_emit"):
            self.bridge._resource_session_open_timeout(state)

        lifecycle = self.bridge._lifecycle_state_for_peer(self.peer_hash)
        self.assertEqual(
            lifecycle["resource_session_path_failure_generation"],
            1,
        )

    def test_repeated_bulk_failures_never_escalate_shared_path_refresh(self):
        first, _first_link = self.session(lane="bulk", established=False, slot=0)
        second, _second_link = self.session(lane="bulk", established=False, slot=1)
        third, _third_link = self.session(lane="bulk", established=False, slot=2)

        with mock.patch.object(
            self.bridge.RNS.Transport,
            "request_path",
        ) as request_path, mock.patch.object(self.bridge, "log"):
            self.bridge._resource_session_note_failed_link_path(
                first,
                "first_bulk_timeout",
            )
            self.bridge._resource_session_note_failed_link_path(
                second,
                "second_bulk_timeout",
            )
            self.bridge._resource_session_note_failed_link_path(
                third,
                "third_bulk_timeout",
            )

        request_path.assert_called_once_with(bytes.fromhex(self.peer_hash))
        lifecycle = self.bridge._lifecycle_state_for_peer(self.peer_hash)
        self.assertNotIn("resource_session_path_failure_generation", lifecycle)
        self.assertNotIn(
            "resource_session_path_failure_route_generation",
            lifecycle,
        )
        self.assertEqual(
            lifecycle["resource_session_bulk_path_suspect_reason"],
            "third_bulk_timeout",
        )

    def test_stale_bulk_failure_does_not_request_or_poison_newer_path(self):
        state, _link = self.session(lane="bulk", established=False)
        state["destinationPathGeneration"] = 3
        lifecycle = self.bridge._lifecycle_state_for_peer(self.peer_hash)
        lifecycle["destination_path_generation"] = 4

        with mock.patch.object(
            self.bridge.RNS.Transport,
            "request_path",
        ) as request_path, mock.patch.object(self.bridge, "log"):
            self.bridge._resource_session_note_failed_link_path(
                state,
                "late_bulk_timeout",
            )

        request_path.assert_not_called()
        self.assertNotIn("resource_session_path_failure_generation", lifecycle)
        self.assertNotIn("resource_session_bulk_path_suspect_at", lifecycle)

    def test_bulk_failure_does_not_rediscover_recently_proven_path(self):
        state, _link = self.session(lane="bulk", established=False)
        state["destinationPathGeneration"] = 2
        lifecycle = self.bridge._lifecycle_state_for_peer(self.peer_hash)
        lifecycle["destination_path_generation"] = 2
        lifecycle["destination_path_proven_generation"] = 2
        lifecycle["destination_path_proven_at"] = time.time()

        with mock.patch.object(
            self.bridge.RNS.Transport,
            "request_path",
        ) as request_path, mock.patch.object(self.bridge, "log"):
            self.bridge._resource_session_note_failed_link_path(
                state,
                "parallel_bulk_timeout",
            )

        request_path.assert_not_called()
        self.assertNotIn("resource_session_path_failure_generation", lifecycle)
        self.assertNotIn("resource_session_bulk_path_suspect_at", lifecycle)

    def test_established_session_clears_bulk_path_suspicion(self):
        state, link = self.session(lane="fast", established=False)
        lifecycle = self.bridge._lifecycle_state_for_peer(self.peer_hash)
        lifecycle["resource_session_bulk_path_suspect_at"] = time.time()
        lifecycle["resource_session_bulk_path_suspect_reason"] = "bulk_timeout"
        lifecycle["resource_session_bulk_path_suspect_generation"] = 3
        lifecycle["resource_session_bulk_path_request_at"] = time.time()
        lifecycle["resource_session_fast_retained_path_generation"] = 3
        lifecycle["resource_session_fast_retained_path_at_monotonic"] = (
            time.monotonic()
        )

        with mock.patch.object(
            self.bridge,
            "configure_qchat_file_link",
        ), mock.patch.object(
            link,
            "set_remote_identified_callback",
        ), mock.patch.object(
            self.bridge,
            "_send_packet_on_link",
            return_value=True,
        ):
            self.bridge.on_outgoing_resource_session_established(link)

        self.assertNotIn("resource_session_bulk_path_suspect_at", lifecycle)
        self.assertNotIn("resource_session_bulk_path_suspect_reason", lifecycle)
        self.assertNotIn("resource_session_bulk_path_suspect_generation", lifecycle)
        self.assertNotIn("resource_session_bulk_path_request_at", lifecycle)
        self.assertNotIn(
            "resource_session_fast_retained_path_generation",
            lifecycle,
        )
        self.assertNotIn(
            "resource_session_fast_retained_path_at_monotonic",
            lifecycle,
        )

    def test_established_idle_peer_close_does_not_poison_path_or_backoff(self):
        state, link = self.session(established=True)
        link.teardown_reason = RNS.Link.DESTINATION_CLOSED

        with mock.patch.object(
            self.bridge,
            "_resource_session_note_failed_link_path",
        ) as note_path_failure, mock.patch.object(
            self.bridge,
            "_resource_session_note_failure",
        ) as note_session_failure, mock.patch.object(
            self.bridge,
            "_resource_session_emit_status",
        ) as emit_status:
            self.bridge.on_qchat_file_link_closed(link)

        note_path_failure.assert_not_called()
        note_session_failure.assert_not_called()
        emit_status.assert_not_called()
        self.assertNotIn(state["sessionKey"], self.bridge._resource_sessions_by_key)

    def test_established_timeout_retains_proven_path_for_one_retry(self):
        state, link = self.session(established=True)
        link.teardown_reason = RNS.Link.TIMEOUT

        with mock.patch.object(
            self.bridge,
            "_resource_session_note_failed_link_path",
        ) as note_path_failure, mock.patch.object(
            self.bridge,
            "_resource_session_note_failure",
        ) as note_session_failure:
            self.bridge.on_qchat_file_link_closed(link)

        lifecycle = self.bridge._lifecycle_state_for_peer(self.peer_hash)
        self.assertNotIn("resource_session_path_failure_generation", lifecycle)
        self.assertEqual(
            lifecycle["resource_session_fast_retained_path_generation"],
            0,
        )
        self.assertIsInstance(
            lifecycle["resource_session_fast_retained_path_at_monotonic"],
            float,
        )
        note_path_failure.assert_not_called()
        note_session_failure.assert_not_called()

    def test_failed_replacement_after_established_timeout_refreshes_path(self):
        established, established_link = self.session(established=True)
        established_link.teardown_reason = RNS.Link.TIMEOUT
        self.bridge.on_qchat_file_link_closed(established_link)

        lifecycle = self.bridge._lifecycle_state_for_peer(self.peer_hash)
        lifecycle["destination_path_proven_generation"] = 0
        lifecycle["destination_path_proven_at"] = time.time()

        replacement, replacement_link = self.session(established=False)
        replacement["destinationPathGeneration"] = 0
        replacement["link_created_at"] = time.time()
        replacement["link_created_monotonic"] = time.monotonic()
        replacement_link.teardown_reason = RNS.Link.TIMEOUT
        self.bridge.on_qchat_file_link_closed(replacement_link)

        self.assertEqual(
            lifecycle["resource_session_path_failure_generation"],
            1,
        )
        self.assertEqual(
            lifecycle["resource_session_path_failure_reason"],
            "resource_session_link_closed:timeout",
        )
        self.assertNotIn(
            "resource_session_fast_retained_path_generation",
            lifecycle,
        )
        self.assertNotIn(
            "resource_session_fast_retained_path_at_monotonic",
            lifecycle,
        )

    def test_parallel_fast_failure_cannot_confirm_established_timeout(self):
        parallel, parallel_link = self.session(
            established=False,
            session_id="parallel-fast-session",
        )
        parallel["destinationPathGeneration"] = 0
        parallel["link_created_at"] = time.time() - 10
        parallel["link_created_monotonic"] = time.monotonic() - 10

        established, established_link = self.session(
            established=True,
            session_id="established-fast-session",
        )
        established_link.teardown_reason = RNS.Link.TIMEOUT
        self.bridge.on_qchat_file_link_closed(established_link)
        lifecycle = self.bridge._lifecycle_state_for_peer(self.peer_hash)
        lifecycle["destination_path_proven_generation"] = 0
        lifecycle["destination_path_proven_at"] = time.time()

        parallel_link.teardown_reason = RNS.Link.TIMEOUT
        self.bridge.on_qchat_file_link_closed(parallel_link)

        self.assertNotIn("resource_session_path_failure_generation", lifecycle)
        self.assertEqual(
            lifecycle["resource_session_fast_retained_path_generation"],
            0,
        )

    def test_late_established_timeout_cannot_replace_newer_session_marker(self):
        old, old_link = self.session(
            established=True,
            session_id="old-fast-session",
        )
        old["destinationPathGeneration"] = 0
        old_job = {
            "pending": self.pending("old-fast-request"),
            "created_at": time.time(),
            "followers": [],
            "session": old,
        }
        old["active_requests"] = {"old-fast-request": old_job}

        newer, _newer_link = self.session(
            established=True,
            session_id="newer-fast-session",
        )
        newer["destinationPathGeneration"] = 0
        lifecycle = self.bridge._lifecycle_state_for_peer(self.peer_hash)

        old_link.teardown_reason = RNS.Link.TIMEOUT
        self.bridge.on_qchat_file_link_closed(old_link)

        self.assertNotIn("resource_session_path_failure_generation", lifecycle)
        self.assertNotIn(
            "resource_session_fast_retained_path_generation",
            lifecycle,
        )
        self.assertTrue(old_job["completed"])
        self.assertNotIn(
            old["sessionKey"],
            self.bridge._resource_session_failures_by_key,
        )
        self.assertIs(
            self.bridge._qchat_file_links_by_id.get(newer["linkId"]),
            newer,
        )

    def test_expired_retained_path_marker_cannot_confirm_late_failure(self):
        state, _link = self.session(established=False)
        state["destinationPathGeneration"] = 0
        lifecycle = self.bridge._lifecycle_state_for_peer(self.peer_hash)
        lifecycle["destination_path_proven_generation"] = 0
        lifecycle["destination_path_proven_at"] = time.time()
        lifecycle["resource_session_fast_retained_path_generation"] = 0
        lifecycle["resource_session_fast_retained_path_at_monotonic"] = (
            time.monotonic()
            - self.bridge._RESOURCE_SESSION_ESTABLISHED_TIMEOUT_RETRY_WINDOW_SECONDS
            - 1
        )

        with mock.patch.object(self.bridge, "log"):
            self.bridge._resource_session_note_failed_link_path(
                state,
                "late_replacement_timeout",
            )

        self.assertNotIn("resource_session_path_failure_generation", lifecycle)
        self.assertNotIn(
            "resource_session_fast_retained_path_generation",
            lifecycle,
        )
        self.assertNotIn(
            "resource_session_fast_retained_path_at_monotonic",
            lifecycle,
        )

    def test_unestablished_peer_close_requires_fresh_path_recovery(self):
        state, link = self.session(established=False)
        link.teardown_reason = RNS.Link.TIMEOUT

        self.bridge.on_qchat_file_link_closed(link)

        lifecycle = self.bridge._lifecycle_state_for_peer(self.peer_hash)
        self.assertEqual(
            lifecycle["resource_session_path_failure_generation"],
            1,
        )
        self.assertEqual(
            lifecycle["resource_session_path_failure_reason"],
            "resource_session_link_closed:timeout",
        )

    def test_failed_resource_path_is_not_used_until_refresh_is_fresh(self):
        destination_hash = bytes.fromhex(self.peer_hash)
        lifecycle = self.bridge._lifecycle_state_for_peer(self.peer_hash)
        lifecycle["resource_session_path_failure_generation"] = 1
        stale = {
            "has_path": True,
            "timestamp": 10.0,
            "packet": "stale-packet",
        }
        fresh = {
            "has_path": True,
            "timestamp": time.time() + 1,
            "packet": "fresh-packet",
        }

        with mock.patch.object(
            self.bridge,
            "_reticulum_path_snapshot",
            side_effect=[stale, stale, fresh],
        ), mock.patch.object(
            self.bridge,
            "_reticulum_local_has_path",
            return_value=True,
        ), mock.patch.object(
            self.bridge,
            "_drop_reticulum_path",
            return_value=True,
        ) as drop_path, mock.patch.object(
            self.bridge.RNS.Transport,
            "request_path",
        ) as request_path:
            self.assertFalse(
                self.bridge._resource_session_failed_path_ready(
                    destination_hash,
                    self.peer_hash,
                )
            )
            self.assertFalse(
                self.bridge._resource_session_failed_path_ready(
                    destination_hash,
                    self.peer_hash,
                )
            )
            self.assertTrue(
                self.bridge._resource_session_failed_path_ready(
                    destination_hash,
                    self.peer_hash,
                )
            )
            # Other pooled lanes can share the newly resolved path without
            # dropping it again while the first Link is still establishing.
            self.assertTrue(
                self.bridge._resource_session_failed_path_ready(
                    destination_hash,
                    self.peer_hash,
                )
            )

        drop_path.assert_called_once_with(
            destination_hash,
            reason="resource_session_failure:1",
        )
        request_path.assert_called_once_with(destination_hash)
        self.assertEqual(
            lifecycle["resource_session_path_recovered_generation"],
            1,
        )

    def test_recovered_resource_path_waits_if_local_route_disappears(self):
        destination_hash = bytes.fromhex(self.peer_hash)
        lifecycle = self.bridge._lifecycle_state_for_peer(self.peer_hash)
        lifecycle["resource_session_path_failure_generation"] = 1
        lifecycle["resource_session_path_recovered_generation"] = 1

        with mock.patch.object(
            self.bridge,
            "_reticulum_local_has_path",
            return_value=False,
        ), mock.patch.object(
            self.bridge,
            "_nudge_cached_reticulum_path",
            return_value=True,
        ) as nudge, mock.patch.object(
            self.bridge,
            "_drop_reticulum_path",
        ) as drop_path:
            self.assertFalse(
                self.bridge._resource_session_failed_path_ready(
                    destination_hash,
                    self.peer_hash,
                )
            )

        nudge.assert_called_once_with(
            destination_hash,
            self.peer_hash,
            target="qchat-file-reticulum",
            reason="resource_session_reinstall_local_path",
            cooldown_seconds=self.bridge._LOCAL_PATH_INSTALL_REQUEST_COOLDOWN_SECONDS,
        )
        drop_path.assert_not_called()

    def test_unresolved_fresh_path_discovery_retries_once_per_interval(self):
        destination_hash = bytes.fromhex(self.peer_hash)
        lifecycle = self.bridge._lifecycle_state_for_peer(self.peer_hash)
        lifecycle["resource_session_path_failure_generation"] = 1
        stale = {
            "has_path": True,
            "timestamp": 10.0,
            "packet": "stale-packet",
        }

        with mock.patch.object(
            self.bridge,
            "_reticulum_path_snapshot",
            return_value=stale,
        ), mock.patch.object(
            self.bridge,
            "_drop_reticulum_path",
            return_value=True,
        ), mock.patch.object(
            self.bridge.RNS.Transport,
            "request_path",
        ) as request_path:
            self.assertFalse(
                self.bridge._resource_session_failed_path_ready(
                    destination_hash,
                    self.peer_hash,
                )
            )
            self.assertFalse(
                self.bridge._resource_session_failed_path_ready(
                    destination_hash,
                    self.peer_hash,
                )
            )
            self.assertEqual(request_path.call_count, 1)

            lifecycle["resource_session_path_refresh_last_request_at"] = (
                time.time()
                - self.bridge._RESOURCE_SESSION_PATH_REFRESH_RETRY_SECONDS
                - 0.1
            )
            self.assertFalse(
                self.bridge._resource_session_failed_path_ready(
                    destination_hash,
                    self.peer_hash,
                )
            )

        self.assertEqual(request_path.call_count, 2)

    def test_failed_path_request_uses_short_bounded_retry_backoff(self):
        destination_hash = bytes.fromhex(self.peer_hash)
        lifecycle = self.bridge._lifecycle_state_for_peer(self.peer_hash)
        lifecycle["resource_session_path_failure_generation"] = 1
        stale = {
            "has_path": True,
            "timestamp": 10.0,
            "packet": "stale-packet",
        }

        with mock.patch.object(
            self.bridge,
            "_reticulum_path_snapshot",
            return_value=stale,
        ), mock.patch.object(
            self.bridge,
            "_drop_reticulum_path",
            return_value=True,
        ), mock.patch.object(
            self.bridge.RNS.Transport,
            "request_path",
            side_effect=RuntimeError("discovery unavailable"),
        ) as request_path:
            self.assertFalse(
                self.bridge._resource_session_failed_path_ready(
                    destination_hash,
                    self.peer_hash,
                )
            )
            self.assertGreater(
                lifecycle["resource_session_path_refresh_retry_at"],
                time.time(),
            )
            self.assertFalse(
                self.bridge._resource_session_failed_path_ready(
                    destination_hash,
                    self.peer_hash,
                )
            )

        self.assertEqual(request_path.call_count, 1)

    def test_old_resource_link_failure_cannot_poison_newer_route_generation(self):
        state, _link = self.session(established=False)
        state["destinationPathGeneration"] = 3
        lifecycle = self.bridge._lifecycle_state_for_peer(self.peer_hash)
        lifecycle["destination_path_generation"] = 4

        with mock.patch.object(self.bridge, "log"):
            self.bridge._resource_session_note_failed_link_path(
                state,
                "late_timeout",
            )

        self.assertNotIn(
            "resource_session_path_failure_generation",
            lifecycle,
        )

    def test_recently_proven_route_is_not_invalidated_by_parallel_link_failure(self):
        state, _link = self.session(established=False)
        state["destinationPathGeneration"] = 2
        lifecycle = self.bridge._lifecycle_state_for_peer(self.peer_hash)
        lifecycle["destination_path_generation"] = 2
        lifecycle["destination_path_proven_generation"] = 2
        lifecycle["destination_path_proven_at"] = time.time()

        with mock.patch.object(self.bridge, "log"):
            self.bridge._resource_session_note_failed_link_path(
                state,
                "parallel_timeout",
            )

        self.assertNotIn(
            "resource_session_path_failure_generation",
            lifecycle,
        )

    def test_destructive_refresh_waits_for_another_connecting_link(self):
        state, _link = self.session(established=False)
        destination_hash = bytes.fromhex(self.peer_hash)

        with mock.patch.object(
            self.bridge,
            "_invalidate_reticulum_path_availability",
        ) as invalidate, mock.patch.object(self.bridge, "log"):
            dropped = self.bridge._drop_reticulum_path(
                destination_hash,
                reason="test_refresh",
            )

        self.assertIsNone(dropped)
        invalidate.assert_not_called()
        lifecycle = self.bridge._lifecycle_state_for_peer(self.peer_hash)
        self.assertNotIn("destination_path_generation", lifecycle)

    def test_destructive_refresh_is_single_owner_and_advances_generation_once(self):
        destination_hash = bytes.fromhex(self.peer_hash)

        with mock.patch.object(
            self.bridge,
            "_invalidate_reticulum_path_availability",
        ), mock.patch.object(
            self.bridge.RNS.Transport,
            "expire_path",
            return_value=True,
        ) as expire_path, mock.patch.object(
            self.bridge.RNS.Transport,
            "mark_path_unresponsive",
        ), mock.patch.object(self.bridge, "log"):
            self.assertTrue(
                self.bridge._drop_reticulum_path(
                    destination_hash,
                    reason="first_owner",
                )
            )
            self.assertIsNone(
                self.bridge._drop_reticulum_path(
                    destination_hash,
                    reason="competing_owner",
                )
            )

        expire_path.assert_called_once_with(destination_hash)
        lifecycle = self.bridge._lifecycle_state_for_peer(self.peer_hash)
        self.assertEqual(lifecycle["destination_path_generation"], 1)
        self.assertEqual(
            lifecycle["destination_path_refresh_reason"],
            "first_owner",
        )

    def test_refresh_lease_is_not_extended_by_wall_clock_rollback(self):
        destination_hash = bytes.fromhex(self.peer_hash)

        with mock.patch.object(
            self.bridge,
            "_invalidate_reticulum_path_availability",
        ), mock.patch.object(
            self.bridge.RNS.Transport,
            "expire_path",
            return_value=True,
        ) as expire_path, mock.patch.object(
            self.bridge.RNS.Transport,
            "mark_path_unresponsive",
        ), mock.patch.object(
            self.bridge.time,
            "time",
            side_effect=(1_000.0, 1.0),
        ), mock.patch.object(
            self.bridge.time,
            "monotonic",
            side_effect=(100.0, 104.0),
        ), mock.patch.object(self.bridge, "log"):
            self.assertTrue(
                self.bridge._drop_reticulum_path(
                    destination_hash,
                    reason="before_clock_rollback",
                )
            )
            self.assertTrue(
                self.bridge._drop_reticulum_path(
                    destination_hash,
                    reason="after_clock_rollback",
                )
            )

        self.assertEqual(expire_path.call_count, 2)
        lifecycle = self.bridge._lifecycle_state_for_peer(self.peer_hash)
        self.assertEqual(lifecycle["destination_path_generation"], 2)
        self.assertEqual(
            lifecycle["destination_path_refresh_reason"],
            "after_clock_rollback",
        )

    def test_resource_failure_reuses_a_recently_proven_shared_route(self):
        destination_hash = bytes.fromhex(self.peer_hash)
        lifecycle = self.bridge._lifecycle_state_for_peer(self.peer_hash)
        lifecycle["resource_session_path_failure_generation"] = 2
        lifecycle["resource_session_path_failure_route_generation"] = 4
        lifecycle["destination_path_generation"] = 4
        lifecycle["destination_path_proven_generation"] = 4
        lifecycle["destination_path_proven_at"] = time.time()

        with mock.patch.object(
            self.bridge,
            "_reticulum_local_has_path",
            return_value=True,
        ), mock.patch.object(
            self.bridge,
            "_drop_reticulum_path",
        ) as drop_path:
            ready = self.bridge._resource_session_failed_path_ready(
                destination_hash,
                self.peer_hash,
            )

        self.assertTrue(ready)
        self.assertEqual(
            lifecycle["resource_session_path_recovered_generation"],
            2,
        )
        drop_path.assert_not_called()

    def test_old_overlay_timeout_does_not_refresh_a_newer_route(self):
        state = {
            "peerPresenceHash": self.peer_hash,
            "incoming": False,
            "established": False,
            "destinationPathGeneration": 1,
        }
        link = FakeSessionLink()
        link.teardown_reason = RNS.Link.TIMEOUT
        lifecycle = self.bridge._lifecycle_state_for_peer(self.peer_hash)
        lifecycle["destination_path_generation"] = 2

        with mock.patch.object(
            self.bridge.RNS.Transport,
            "request_path",
        ) as request_path, mock.patch.object(self.bridge, "log"):
            self.bridge._maybe_request_path_after_unestablished_link_close(
                state,
                link,
                target="presence-reticulum",
                reason="timeout",
            )

        request_path.assert_not_called()
        self.assertNotIn("unestablished_link_failures", lifecycle)

    def test_resource_poll_does_not_force_refresh_for_overlay_failure(self):
        destination_hash = bytes.fromhex(self.peer_hash)
        outbound = type("Outbound", (), {"hash": destination_hash})()
        state = {
            "peerPresenceHash": self.peer_hash,
            "peerIdentity": object(),
            "closing": False,
            "link": None,
            "path_wait_started_at": time.time(),
        }

        with mock.patch.object(
            self.bridge,
            "build_outbound_destination",
            return_value=outbound,
        ), mock.patch.object(
            self.bridge,
            "_resource_session_failed_path_ready",
            return_value=None,
        ), mock.patch.object(
            self.bridge,
            "_request_qchat_file_path",
            return_value=False,
        ) as request_path, mock.patch.object(
            self.bridge.threading,
            "Timer",
        ):
            self.bridge._resource_session_poll_path(state)

        request_path.assert_called_once_with(
            destination_hash,
            self.peer_hash,
            allow_failed_path_refresh=False,
        )

    def test_resource_poll_waits_for_local_route_from_shared_daemon(self):
        destination_hash = bytes.fromhex(self.peer_hash)
        outbound = type("Outbound", (), {"hash": destination_hash})()
        state = {
            "peerPresenceHash": self.peer_hash,
            "peerIdentity": object(),
            "closing": False,
            "link": None,
            "path_wait_started_at": time.time(),
        }

        with mock.patch.object(
            self.bridge,
            "build_outbound_destination",
            return_value=outbound,
        ), mock.patch.object(
            self.bridge,
            "_resource_session_failed_path_ready",
            return_value=None,
        ), mock.patch.object(
            self.bridge,
            "_reticulum_local_has_path",
            return_value=False,
        ), mock.patch.object(
            self.bridge,
            "_reticulum_has_path",
            return_value=True,
        ), mock.patch.object(
            self.bridge,
            "_nudge_cached_reticulum_path",
            return_value=True,
        ), mock.patch.object(
            self.bridge,
            "_resource_session_create_link",
        ) as create_link, mock.patch.object(
            self.bridge.threading,
            "Timer",
        ):
            self.bridge._resource_session_poll_path(state)

        create_link.assert_not_called()

    def test_session_failure_requeues_jobs_that_were_never_dispatched(self):
        failed, failed_link = self.session(lane="bulk", slot=0)
        surviving, _surviving_link = self.session(lane="bulk", slot=1)
        job = {
            "pending": self.pending(
                "queued-range",
                resource_type="reticulum_group_resource_range",
            ),
            "created_at": time.time(),
            "followers": [],
            "session": failed,
        }
        failed["pending_jobs"] = [job]

        with mock.patch.object(
            self.bridge,
            "_teardown_reticulum_link_bounded",
        ), mock.patch.object(self.bridge, "_qchat_file_emit") as emit:
            self.bridge._resource_session_fail_state(
                failed,
                "resource_session_link_closed",
            )

        self.assertFalse(job.get("completed", False))
        self.assertIs(job.get("session"), surviving)
        self.assertIs(surviving["active_requests"].get("queued-range"), job)
        self.assertFalse(
            any(call.args and call.args[0] == "failed" for call in emit.call_args_list)
        )
        self.assertNotIn(failed["sessionKey"], self.bridge._resource_sessions_by_key)
        self.assertFalse(failed_link.teardown_called)

    def test_provider_session_outlives_requester_idle_leases(self):
        primary, _ = self.session(lane="bulk", slot=0)
        overflow, _ = self.session(lane="bulk", slot=1)
        incoming = dict(primary)
        incoming["incoming"] = True
        primary["remote_provider_idle_seconds"] = (
            self.bridge._RESOURCE_SESSION_INCOMING_IDLE_TIMEOUT_SECONDS
        )
        overflow["remote_provider_idle_seconds"] = (
            self.bridge._RESOURCE_SESSION_INCOMING_IDLE_TIMEOUT_SECONDS
        )

        self.assertEqual(
            self.bridge._resource_session_idle_timeout_seconds(primary),
            self.bridge._RESOURCE_SESSION_PRIMARY_IDLE_TIMEOUT_SECONDS,
        )
        self.assertEqual(
            self.bridge._resource_session_idle_timeout_seconds(overflow),
            self.bridge._RESOURCE_SESSION_OVERFLOW_IDLE_TIMEOUT_SECONDS,
        )
        self.assertEqual(
            self.bridge._resource_session_idle_timeout_seconds(incoming),
            self.bridge._RESOURCE_SESSION_INCOMING_IDLE_TIMEOUT_SECONDS,
        )
        self.assertGreater(
            self.bridge._RESOURCE_SESSION_INCOMING_IDLE_TIMEOUT_SECONDS,
            self.bridge._RESOURCE_SESSION_PRIMARY_IDLE_TIMEOUT_SECONDS,
        )
        self.assertGreater(
            self.bridge._RESOURCE_SESSION_INCOMING_IDLE_TIMEOUT_SECONDS,
            self.bridge._RESOURCE_SESSION_OVERFLOW_IDLE_TIMEOUT_SECONDS,
        )

    def test_legacy_provider_session_closes_before_its_unadvertised_lease(self):
        primary, _ = self.session(lane="bulk", slot=0)
        overflow, _ = self.session(lane="bulk", slot=1)

        self.assertEqual(
            self.bridge._resource_session_idle_timeout_seconds(primary),
            self.bridge._RESOURCE_SESSION_LEGACY_PROVIDER_IDLE_TIMEOUT_SECONDS
            - self.bridge._RESOURCE_SESSION_PROVIDER_IDLE_GUARD_SECONDS,
        )
        self.assertEqual(
            self.bridge._resource_session_idle_timeout_seconds(overflow),
            self.bridge._RESOURCE_SESSION_OVERFLOW_IDLE_TIMEOUT_SECONDS,
        )

    def test_provider_request_waits_for_existing_electron_authorization(self):
        state, link = self.session()
        state["incoming"] = True
        transfer_id = "provider"
        with tempfile.NamedTemporaryFile(delete=False) as temp_file:
            temp_file.write(b"resource-response")
            file_path = temp_file.name
        pending = {
            "allowedRecipientAddress": "",
            "transferId": transfer_id,
            "filePath": file_path,
            "fileName": "provider.bin",
            "size": len(b"resource-response"),
            "sha256": "",
            "resourceType": self.bridge._RETICULUM_CHAT_RESOURCE_TYPE,
            "metadata": {"eventId": "event-provider"},
            "expires_at": time.time() + 60,
        }
        self.bridge._qchat_file_pending_sends_by_transfer[transfer_id] = pending

        def authorize_on_event(status, payload):
            if status != "auth":
                return
            key = self.bridge._resource_session_waiter_key(
                state["linkId"],
                transfer_id,
            )
            waiter = self.bridge._resource_session_provider_waiters[key]
            waiter["authorized"] = True
            waiter["event"].set()

        try:
            remote_identity = object()
            with mock.patch.object(
                self.bridge,
                "_qchat_file_emit",
                side_effect=authorize_on_event,
            ), mock.patch.object(self.bridge, "_resource_session_watch_provider_file"):
                with mock.patch.object(
                    self.bridge,
                    "_destination_hash_for_identity",
                    return_value=self.peer_hash,
                ):
                    response = self.bridge._resource_session_response_generator(
                        self.bridge._RESOURCE_SESSION_REQUEST_PATH,
                        {
                            "version": 1,
                            "transferId": transfer_id,
                            "resourceType": self.bridge._RETICULUM_CHAT_RESOURCE_TYPE,
                            "metadata": {"eventId": "event-provider"},
                            "authMessage": {"type": "RCR"},
                        },
                        b"request",
                        link.link_id,
                        remote_identity,
                        time.time(),
                    )
            self.assertIsInstance(response, tuple)
            self.assertEqual(response[1]["transferId"], transfer_id)
            self.assertEqual(state["provider_active"], 1)
            self.assertEqual(response[0].read(), b"resource-response")
            response[0].close()
        finally:
            Path(file_path).unlink(missing_ok=True)

    def test_provider_rejects_unidentified_resource_session(self):
        _state, link = self.session()
        with mock.patch.object(self.bridge, "_qchat_file_emit") as emit:
            response = self.bridge._resource_session_response_generator(
                self.bridge._RESOURCE_SESSION_REQUEST_PATH,
                {
                    "version": 1,
                    "transferId": "unidentified",
                    "resourceType": self.bridge._RETICULUM_CHAT_RESOURCE_TYPE,
                    "metadata": {"eventId": "event-unidentified"},
                    "authMessage": {"type": "RCR"},
                },
                b"request",
                link.link_id,
                None,
                time.time(),
            )

        self.assertEqual(response["reason"], "resource_peer_unidentified")
        emit.assert_not_called()

    def test_provider_rejects_request_after_idle_close_commits(self):
        state, link = self.session()
        state["incoming"] = True
        state["closing"] = True
        remote_identity = object()
        with mock.patch.object(
            self.bridge,
            "_destination_hash_for_identity",
            return_value=self.peer_hash,
        ), mock.patch.object(self.bridge, "_qchat_file_emit") as emit:
            response = self.bridge._resource_session_response_generator(
                self.bridge._RESOURCE_SESSION_REQUEST_PATH,
                {
                    "version": 1,
                    "transferId": "closing",
                    "resourceType": self.bridge._RETICULUM_CHAT_RESOURCE_TYPE,
                    "metadata": {"eventId": "event-closing"},
                    "authMessage": {"type": "RCR"},
                },
                b"request",
                link.link_id,
                remote_identity,
                time.time(),
            )

        self.assertEqual(response["reason"], "resource_session_unavailable")
        self.assertEqual(state["provider_active"], 0)
        emit.assert_not_called()

    def test_provider_waits_for_previous_resource_before_reusing_link(self):
        state, _link = self.session()
        state["incoming"] = True
        state["provider_active"] = 1
        result = {}

        def acquire():
            result["reason"] = (
                self.bridge._resource_session_provider_acquire_link_slot(
                    state,
                    "next-resource",
                    self.peer_hash,
                )
            )

        thread = threading.Thread(target=acquire)
        thread.start()
        deadline = time.time() + 1
        while (
            state.get("provider_link_waiter_transfer") != "next-resource"
            and time.time() < deadline
        ):
            time.sleep(0.01)
        self.assertEqual(
            state.get("provider_link_waiter_transfer"),
            "next-resource",
        )

        with self.bridge._resource_session_provider_capacity_condition:
            state["provider_active"] = 0
            self.bridge._resource_session_provider_capacity_condition.notify_all()
        thread.join(timeout=1)

        self.assertFalse(thread.is_alive())
        self.assertEqual(result["reason"], "")
        self.assertEqual(state["provider_active"], 1)
        self.assertEqual(state["provider_link_handoffs"], 1)
        self.assertNotIn("provider_link_waiter_transfer", state)

    def test_provider_response_waits_for_link_handoff_then_starts_resource(self):
        state, link = self.session()
        state["incoming"] = True
        state["provider_active"] = 1
        transfer_id = "handoff-response"
        with tempfile.NamedTemporaryFile(delete=False) as temp_file:
            temp_file.write(b"handoff-resource")
            file_path = temp_file.name
        self.bridge._qchat_file_pending_sends_by_transfer[transfer_id] = {
            "allowedRecipientAddress": self.peer_hash,
            "transferId": transfer_id,
            "filePath": file_path,
            "fileName": "handoff.bin",
            "size": len(b"handoff-resource"),
            "sha256": "",
            "resourceType": self.bridge._RETICULUM_CHAT_RESOURCE_TYPE,
            "metadata": {"eventId": "event-handoff"},
            "expires_at": time.time() + 60,
        }
        auth_emitted = threading.Event()
        result = {}

        def authorize_on_event(status, _payload):
            if status != "auth":
                return
            waiter_key = self.bridge._resource_session_waiter_key(
                state["linkId"],
                transfer_id,
            )
            waiter = self.bridge._resource_session_provider_waiters[waiter_key]
            waiter["authorized"] = True
            waiter["event"].set()
            auth_emitted.set()

        def request():
            result["response"] = self.bridge._resource_session_response_generator(
                self.bridge._RESOURCE_SESSION_REQUEST_PATH,
                {
                    "version": 1,
                    "transferId": transfer_id,
                    "resourceType": self.bridge._RETICULUM_CHAT_RESOURCE_TYPE,
                    "metadata": {"eventId": "event-handoff"},
                    "authMessage": {"type": "RCR"},
                },
                b"request",
                link.link_id,
                object(),
                time.time(),
            )

        try:
            with mock.patch.object(
                self.bridge,
                "_destination_hash_for_identity",
                return_value=self.peer_hash,
            ), mock.patch.object(
                self.bridge,
                "_qchat_file_emit",
                side_effect=authorize_on_event,
            ), mock.patch.object(
                self.bridge,
                "_resource_session_watch_provider_file",
            ):
                thread = threading.Thread(target=request)
                thread.start()
                deadline = time.time() + 1
                while (
                    state.get("provider_link_waiter_transfer") != transfer_id
                    and time.time() < deadline
                ):
                    time.sleep(0.01)
                self.assertEqual(
                    state.get("provider_link_waiter_transfer"),
                    transfer_id,
                )
                self.assertFalse(auth_emitted.is_set())

                with self.bridge._resource_session_provider_capacity_condition:
                    state["provider_active"] = 0
                    self.bridge._resource_session_provider_capacity_condition.notify_all()
                thread.join(timeout=1)

            self.assertFalse(thread.is_alive())
            self.assertTrue(auth_emitted.is_set())
            response = result["response"]
            self.assertIsInstance(response, tuple)
            self.assertEqual(response[1]["transferId"], transfer_id)
            self.assertEqual(response[0].read(), b"handoff-resource")
            response[0].close()
            self.assertEqual(state["provider_active"], 1)
            self.assertEqual(state["provider_link_handoffs"], 1)
        finally:
            Path(file_path).unlink(missing_ok=True)

    def test_provider_allows_only_one_waiting_link_handoff(self):
        state, _link = self.session()
        state["incoming"] = True
        state["provider_active"] = 1
        result = {}

        def acquire():
            result["reason"] = (
                self.bridge._resource_session_provider_acquire_link_slot(
                    state,
                    "first-waiter",
                    self.peer_hash,
                )
            )

        thread = threading.Thread(target=acquire)
        thread.start()
        deadline = time.time() + 1
        while (
            state.get("provider_link_waiter_transfer") != "first-waiter"
            and time.time() < deadline
        ):
            time.sleep(0.01)

        self.assertEqual(
            self.bridge._resource_session_provider_acquire_link_slot(
                state,
                "first-waiter",
                self.peer_hash,
            ),
            "duplicate_resource_request",
        )
        self.assertEqual(
            self.bridge._resource_session_provider_acquire_link_slot(
                state,
                "second-waiter",
                self.peer_hash,
            ),
            "resource_session_busy",
        )

        with self.bridge._resource_session_provider_capacity_condition:
            state["provider_active"] = 0
            self.bridge._resource_session_provider_capacity_condition.notify_all()
        thread.join(timeout=1)
        self.assertFalse(thread.is_alive())
        self.assertEqual(result["reason"], "")
        self.assertEqual(state["provider_active"], 1)

    def test_provider_cancel_wakes_waiting_link_handoff(self):
        state, _link = self.session()
        state["incoming"] = True
        state["provider_active"] = 1
        result = {}

        def acquire():
            result["reason"] = (
                self.bridge._resource_session_provider_acquire_link_slot(
                    state,
                    "cancelled-waiter",
                    self.peer_hash,
                )
            )

        thread = threading.Thread(target=acquire)
        thread.start()
        deadline = time.time() + 1
        while (
            state.get("provider_link_waiter_transfer") != "cancelled-waiter"
            and time.time() < deadline
        ):
            time.sleep(0.01)

        self.bridge._resource_session_cancel_provider_transfer(
            state,
            "cancelled-waiter",
        )
        thread.join(timeout=1)

        self.assertFalse(thread.is_alive())
        self.assertEqual(result["reason"], "resource_requester_cancelled")
        self.assertEqual(state["provider_active"], 1)
        self.assertNotIn("provider_link_waiter_transfer", state)

    def test_provider_times_out_when_previous_resource_never_releases(self):
        state, link = self.session()
        state["incoming"] = True
        state["provider_active"] = 1
        with mock.patch.object(
            self.bridge,
            "_destination_hash_for_identity",
            return_value=self.peer_hash,
        ), mock.patch.object(
            self.bridge,
            "_RESOURCE_SESSION_PROVIDER_LINK_HANDOFF_WAIT_SECONDS",
            0.02,
        ), mock.patch.object(self.bridge, "_qchat_file_emit") as emit:
            response = self.bridge._resource_session_response_generator(
                self.bridge._RESOURCE_SESSION_REQUEST_PATH,
                {
                    "version": 1,
                    "transferId": "same-link-second-resource",
                    "resourceType": self.bridge._RETICULUM_CHAT_RESOURCE_TYPE,
                    "metadata": {"eventId": "event-second-resource"},
                    "authMessage": {"type": "RCR"},
                },
                b"request",
                link.link_id,
                object(),
                time.time(),
            )

        self.assertEqual(response["reason"], "resource_session_busy")
        self.assertEqual(state["provider_active"], 1)
        self.assertNotIn("provider_link_waiter_transfer", state)
        emit.assert_not_called()

    def test_provider_pending_auth_limit_rejects_without_emitting_auth(self):
        state, link = self.session()
        state["incoming"] = True
        for index in range(self.bridge._RESOURCE_SESSION_PROVIDER_PENDING_AUTH_MAX):
            self.bridge._resource_session_provider_waiters[f"existing:{index}"] = {
                "peerPresenceHash": f"{index:032x}",
            }
        with mock.patch.object(
            self.bridge,
            "_destination_hash_for_identity",
            return_value=self.peer_hash,
        ), mock.patch.object(self.bridge, "_qchat_file_emit") as emit:
            response = self.bridge._resource_session_response_generator(
                self.bridge._RESOURCE_SESSION_REQUEST_PATH,
                {
                    "version": 1,
                    "transferId": "capacity",
                    "resourceType": self.bridge._RETICULUM_CHAT_RESOURCE_TYPE,
                    "metadata": {"eventId": "event-capacity"},
                    "authMessage": {"type": "RCR"},
                },
                b"request",
                link.link_id,
                object(),
                time.time(),
            )
        self.assertEqual(response["reason"], "resource_provider_busy")
        self.assertEqual(state["provider_active"], 0)
        emit.assert_not_called()

    def test_provider_handoff_shares_pending_authorization_limit(self):
        state, _link = self.session()
        state["incoming"] = True
        state["provider_active"] = 1
        for index in range(self.bridge._RESOURCE_SESSION_PROVIDER_PENDING_AUTH_MAX):
            self.bridge._resource_session_provider_waiters[f"existing:{index}"] = {
                "peerPresenceHash": f"{index:032x}",
            }

        self.assertEqual(
            self.bridge._resource_session_provider_acquire_link_slot(
                state,
                "bounded-handoff",
                self.peer_hash,
            ),
            "resource_provider_busy",
        )
        self.assertEqual(state["provider_active"], 1)
        self.assertNotIn("provider_link_waiter_transfer", state)

    def test_provider_waiting_for_auth_does_not_consume_transfer_capacity(self):
        state, link = self.session()
        state["incoming"] = True
        auth_emitted = threading.Event()
        result = {}

        def on_emit(status, _payload):
            if status == "auth":
                auth_emitted.set()

        def request():
            result["response"] = self.bridge._resource_session_response_generator(
                self.bridge._RESOURCE_SESSION_REQUEST_PATH,
                {
                    "version": 1,
                    "transferId": "waiting-auth",
                    "resourceType": self.bridge._RETICULUM_CHAT_RESOURCE_TYPE,
                    "metadata": {"eventId": "event-waiting-auth"},
                    "authMessage": {"type": "RCR"},
                },
                b"request",
                link.link_id,
                object(),
                time.time(),
            )

        with mock.patch.object(
            self.bridge,
            "_destination_hash_for_identity",
            return_value=self.peer_hash,
        ), mock.patch.object(
            self.bridge,
            "_qchat_file_emit",
            side_effect=on_emit,
        ):
            thread = threading.Thread(target=request)
            thread.start()
            self.assertTrue(auth_emitted.wait(1.0))
            self.assertEqual(
                sum(self.bridge._resource_session_provider_active_by_class.values()),
                0,
            )
            waiter = next(
                iter(self.bridge._resource_session_provider_waiters.values())
            )
            waiter["reason"] = "test_rejected"
            waiter["event"].set()
            thread.join(1.0)

        self.assertFalse(thread.is_alive())
        self.assertEqual(result["response"]["reason"], "test_rejected")
        self.assertEqual(state["provider_active"], 0)
        self.assertFalse(self.bridge._resource_session_provider_waiters)
        self.assertFalse(
            self.bridge._resource_session_provider_pending_auth_by_peer
        )

    def test_late_authorization_discards_abandoned_registered_send(self):
        state, _link = self.session()
        state["incoming"] = True
        transfer_id = "late-authorization"
        pending = {
            "allowedRecipientAddress": self.peer_hash,
            "transferId": transfer_id,
            "fileName": "late.bin",
            "size": 128,
            "resourceType": self.bridge._RETICULUM_CHAT_RESOURCE_TYPE,
            "expires_at": time.time() + 60,
        }
        self.bridge._qchat_file_pending_sends_by_transfer[transfer_id] = pending

        with mock.patch.object(self.bridge, "_qchat_file_emit") as emit, mock.patch.object(
            self.bridge,
            "emit_resp",
        ) as emit_resp:
            self.bridge.handle_authorize_qchat_file_resource(
                "req",
                {"linkId": state["linkId"], "transferId": transfer_id},
            )

        self.assertNotIn(
            transfer_id,
            self.bridge._qchat_file_pending_sends_by_transfer,
        )
        self.assertTrue(pending["cancelled"])
        emit.assert_called_once_with("failed", mock.ANY)
        self.assertEqual(
            emit.call_args.args[1]["reason"],
            "resource_authorization_no_longer_active",
        )
        emit_resp.assert_called_once_with(
            "req",
            False,
            payload={"code": "unknown_resource_request"},
            error="Unknown resource session request",
        )

    def test_late_authorization_cannot_discard_inflight_send(self):
        state, _link = self.session()
        state["incoming"] = True
        transfer_id = "inflight-authorization"
        pending = {
            "allowedRecipientAddress": self.peer_hash,
            "transferId": transfer_id,
            "fileName": "active.bin",
            "size": 128,
            "resourceType": self.bridge._RETICULUM_CHAT_RESOURCE_TYPE,
        }
        self.bridge._qchat_file_pending_sends_by_transfer[transfer_id] = pending
        self.bridge._resource_session_provider_inflight_transfers.add(transfer_id)

        with mock.patch.object(self.bridge, "_qchat_file_emit") as emit, mock.patch.object(
            self.bridge,
            "emit_resp",
        ):
            self.bridge.handle_authorize_qchat_file_resource(
                "req",
                {"linkId": state["linkId"], "transferId": transfer_id},
            )

        self.assertIs(
            self.bridge._qchat_file_pending_sends_by_transfer[transfer_id],
            pending,
        )
        self.assertNotIn("cancelled", pending)
        emit.assert_not_called()

    def test_provider_capacity_preserves_live_and_sync_slots(self):
        active = self.bridge._resource_session_provider_active_by_class
        active["attachment"] = (
            self.bridge._RESOURCE_SESSION_PROVIDER_ATTACHMENT_CONCURRENCY
        )
        self.assertFalse(
            self.bridge._resource_session_provider_can_start_locked("attachment")
        )
        self.assertTrue(
            self.bridge._resource_session_provider_can_start_locked("history")
        )
        active["history"] = 1
        self.assertFalse(
            self.bridge._resource_session_provider_can_start_locked("history")
        )
        self.assertTrue(
            self.bridge._resource_session_provider_can_start_locked("live")
        )
        active["attachment"] = 0
        active["history"] = 0
        active["metadata"] = (
            self.bridge._RESOURCE_SESSION_PROVIDER_METADATA_CONCURRENCY
        )
        self.assertFalse(
            self.bridge._resource_session_provider_can_start_locked("metadata")
        )
        self.assertEqual(
            self.bridge._resource_session_provider_class(
                "reticulum_chat_calendar",
                "reticulum_chat_calendar",
            ),
            "metadata",
        )

    def test_provider_capacity_waiters_are_prioritized(self):
        live_waiter = {
            "providerClass": "live",
            "peerPresenceHash": self.peer_hash,
        }
        metadata_waiter = {
            "providerClass": "metadata",
            "peerPresenceHash": "cd" * 16,
        }
        history_waiter = {
            "providerClass": "history",
            "peerPresenceHash": "ef" * 16,
        }
        queue = self.bridge._resource_session_provider_capacity_queue
        queue.extend([history_waiter, metadata_waiter, live_waiter])
        self.assertFalse(
            self.bridge._resource_session_provider_can_start_locked(
                "metadata",
                "cd" * 16,
                metadata_waiter,
            )
        )
        self.assertFalse(
            self.bridge._resource_session_provider_can_start_locked(
                "history",
                "ef" * 16,
                history_waiter,
            )
        )
        self.assertTrue(
            self.bridge._resource_session_provider_can_start_locked(
                "live",
                self.peer_hash,
                live_waiter,
            )
        )

    def test_ineligible_priority_waiter_does_not_block_other_peers(self):
        blocked_peer = self.peer_hash
        available_peer = "cd" * 16
        live_waiter = {
            "providerClass": "live",
            "peerPresenceHash": blocked_peer,
        }
        history_waiter = {
            "providerClass": "history",
            "peerPresenceHash": available_peer,
        }
        self.bridge._resource_session_provider_capacity_queue.extend(
            [live_waiter, history_waiter]
        )
        self.bridge._resource_session_provider_active_by_peer[blocked_peer] = (
            self.bridge._RESOURCE_SESSION_PROVIDER_ACTIVE_MAX_PER_PEER
        )

        self.assertTrue(
            self.bridge._resource_session_provider_can_start_locked(
                "history",
                available_peer,
                history_waiter,
            )
        )

    def test_provider_active_capacity_is_bounded_per_peer(self):
        self.bridge._resource_session_provider_active_by_peer[self.peer_hash] = (
            self.bridge._RESOURCE_SESSION_PROVIDER_ACTIVE_MAX_PER_PEER
        )
        self.assertFalse(
            self.bridge._resource_session_provider_can_start_locked(
                "live",
                self.peer_hash,
            )
        )
        self.assertTrue(
            self.bridge._resource_session_provider_can_start_locked(
                "live",
                "cd" * 16,
            )
        )

    def test_attachment_capacity_reserves_two_slots_for_same_peer_chat(self):
        self.bridge._resource_session_provider_active_by_class["attachment"] = (
            self.bridge._RESOURCE_SESSION_PROVIDER_ATTACHMENT_MAX_PER_PEER
        )
        self.bridge._resource_session_provider_active_by_peer[self.peer_hash] = (
            self.bridge._RESOURCE_SESSION_PROVIDER_ATTACHMENT_MAX_PER_PEER
        )
        self.bridge._resource_session_provider_active_attachments_by_peer[
            self.peer_hash
        ] = self.bridge._RESOURCE_SESSION_PROVIDER_ATTACHMENT_MAX_PER_PEER

        self.assertFalse(
            self.bridge._resource_session_provider_can_start_locked(
                "attachment",
                self.peer_hash,
            )
        )
        self.assertTrue(
            self.bridge._resource_session_provider_can_start_locked(
                "history",
                self.peer_hash,
            )
        )
        self.assertTrue(
            self.bridge._resource_session_provider_can_start_locked(
                "live",
                self.peer_hash,
            )
        )

    def test_provider_post_auth_wait_queue_is_bounded(self):
        state, _link = self.session()
        self.bridge._resource_session_provider_capacity_queue.extend(
            {
                "providerClass": "attachment",
                "peerPresenceHash": f"{index:032x}",
                "transferId": f"queued-{index}",
            }
            for index in range(
                self.bridge._RESOURCE_SESSION_PROVIDER_CAPACITY_QUEUE_MAX
            )
        )

        acquired = self.bridge._resource_session_provider_acquire_capacity(
            "live",
            "queue-full",
            {},
            state,
        )

        self.assertFalse(acquired)
        self.assertFalse(
            self.bridge._resource_session_provider_capacity_waiters_by_peer
        )

    def test_provider_classifies_attachment_ranges_separately(self):
        self.assertEqual(
            self.bridge._resource_session_provider_class(
                "reticulum_group_resource_range",
                "reticulum_group_resource_range",
            ),
            "attachment",
        )
        self.assertEqual(
            self.bridge._resource_session_provider_class(
                self.bridge._RETICULUM_CHAT_RESOURCE_TYPE,
                "reticulum_chat_history_page",
            ),
            "history",
        )
        self.assertEqual(
            self.bridge._resource_session_provider_class(
                self.bridge._RETICULUM_CHAT_RESOURCE_TYPE,
                "reticulum_chat_dm_page",
            ),
            "live",
        )
        self.assertEqual(
            self.bridge._resource_session_provider_class(
                self.bridge._RETICULUM_CHAT_RESOURCE_TYPE,
                "reticulum_chat_metadata_snapshot",
            ),
            "metadata",
        )
        self.assertEqual(
            self.bridge._resource_session_provider_class(
                self.bridge._RETICULUM_CHAT_RESOURCE_TYPE,
                "qortalland_chat",
            ),
            "live",
        )

    def test_provider_uses_registered_resource_for_capacity_class(self):
        state, link = self.session()
        state["incoming"] = True
        transfer_id = "authoritative-class"
        with tempfile.NamedTemporaryFile(delete=False) as temp_file:
            temp_file.write(b"range-response")
            file_path = temp_file.name
        self.bridge._qchat_file_pending_sends_by_transfer[transfer_id] = {
            "allowedRecipientAddress": self.peer_hash,
            "transferId": transfer_id,
            "filePath": file_path,
            "fileName": "range.bin",
            "size": len(b"range-response"),
            "sha256": "",
            "resourceType": "reticulum_group_resource_range",
            "metadata": {
                "logicalResourceType": "reticulum_group_resource_range",
            },
            "expires_at": time.time() + 60,
        }
        captured_classes = []

        def authorize(status, _payload):
            if status != "auth":
                return
            waiter = next(
                iter(self.bridge._resource_session_provider_waiters.values())
            )
            waiter["authorized"] = True
            waiter["event"].set()

        def watch(
            _file,
            _transfer_id,
            _pending,
            _state,
            _request_id,
            provider_class,
        ):
            captured_classes.append(provider_class)

        try:
            with mock.patch.object(
                self.bridge,
                "_destination_hash_for_identity",
                return_value=self.peer_hash,
            ), mock.patch.object(
                self.bridge,
                "_qchat_file_emit",
                side_effect=authorize,
            ), mock.patch.object(
                self.bridge,
                "_resource_session_watch_provider_file",
                side_effect=watch,
            ):
                response = self.bridge._resource_session_response_generator(
                    self.bridge._RESOURCE_SESSION_REQUEST_PATH,
                    {
                        "version": 1,
                        "transferId": transfer_id,
                        "resourceType": self.bridge._RETICULUM_CHAT_RESOURCE_TYPE,
                        "metadata": {"eventId": "mislabelled-range"},
                        "authMessage": {"type": "RCR"},
                    },
                    b"request",
                    link.link_id,
                    object(),
                    time.time(),
                )
            self.assertIsInstance(response, tuple)
            self.assertEqual(captured_classes, ["attachment"])
            response[0].close()
        finally:
            Path(file_path).unlink(missing_ok=True)

    def test_provider_slot_is_held_until_progressing_response_completes(self):
        state, link = self.session()
        state["incoming"] = True
        state["provider_active"] = 1
        transfer_id = "provider-progress"
        request_id = bytes.fromhex("88" * 16)

        class ProviderResource:
            def __init__(self):
                self.request_id = request_id
                self.status = RNS.Resource.TRANSFERRING
                self.progress = 0.0

            def get_progress(self):
                return self.progress

        resource = ProviderResource()
        link.outgoing_resources.append(resource)
        with tempfile.NamedTemporaryFile(delete=False) as temp_file:
            temp_file.write(b"progressing-resource")
            file_path = temp_file.name
        file_handle = open(file_path, "rb")
        pending = {
            "transferId": transfer_id,
            "fileName": "progress.bin",
            "size": len(b"progressing-resource"),
            "resourceType": self.bridge._RETICULUM_CHAT_RESOURCE_TYPE,
        }
        self.bridge._qchat_file_pending_sends_by_transfer[transfer_id] = pending
        self.bridge._resource_session_provider_active_by_class["live"] = 1

        try:
            with mock.patch.object(
                self.bridge,
                "_RESOURCE_SESSION_RESPONSE_STALL_TIMEOUT_SECONDS",
                0.25,
            ), mock.patch.object(
                self.bridge,
                "_RESOURCE_SESSION_RESPONSE_INITIAL_PROGRESS_TIMEOUT_SECONDS",
                0.25,
            ), mock.patch.object(
                self.bridge,
                "_resource_session_schedule_idle_close",
            ), mock.patch.object(self.bridge, "_qchat_file_emit") as emit:
                self.bridge._resource_session_watch_provider_file(
                    file_handle,
                    transfer_id,
                    pending,
                    state,
                    request_id,
                    "live",
                )
                for progress in (0.1, 0.2, 0.3, 0.4):
                    time.sleep(0.11)
                    resource.progress = progress
                resource.status = RNS.Resource.COMPLETE
                deadline = time.time() + 2
                while state["provider_active"] > 0 and time.time() < deadline:
                    time.sleep(0.02)

            self.assertEqual(state["provider_active"], 0)
            self.assertNotIn(
                transfer_id,
                self.bridge._qchat_file_pending_sends_by_transfer,
            )
            self.assertTrue(
                any(
                    call.args[0] == "sent"
                    and call.args[1]["transferId"] == transfer_id
                    for call in emit.call_args_list
                )
            )
            self.assertEqual(
                self.bridge._resource_session_provider_active_by_class["live"],
                0,
            )
        finally:
            if not file_handle.closed:
                file_handle.close()
            Path(file_path).unlink(missing_ok=True)

    def test_provider_zero_progress_uses_initial_progress_timeout(self):
        state, link = self.session()
        state["incoming"] = True
        state["provider_active"] = 1
        transfer_id = "provider-no-progress"
        request_id = bytes.fromhex("89" * 16)

        resource = mock.Mock()
        resource.request_id = request_id
        resource.status = RNS.Resource.TRANSFERRING
        resource.get_progress.return_value = 0.0
        link.outgoing_resources.append(resource)
        with tempfile.NamedTemporaryFile(delete=False) as temp_file:
            temp_file.write(b"no-progress-resource")
            file_path = temp_file.name
        file_handle = open(file_path, "rb")
        pending = {
            "transferId": transfer_id,
            "fileName": "no-progress.bin",
            "size": len(b"no-progress-resource"),
            "resourceType": self.bridge._RETICULUM_CHAT_RESOURCE_TYPE,
        }
        self.bridge._qchat_file_pending_sends_by_transfer[transfer_id] = pending
        self.bridge._resource_session_provider_active_by_class["live"] = 1

        try:
            with mock.patch.object(
                self.bridge,
                "_RESOURCE_SESSION_RESPONSE_INITIAL_PROGRESS_TIMEOUT_SECONDS",
                0.12,
            ), mock.patch.object(
                self.bridge,
                "_RESOURCE_SESSION_RESPONSE_STALL_TIMEOUT_SECONDS",
                1.0,
            ), mock.patch.object(
                self.bridge,
                "_resource_session_schedule_idle_close",
            ), mock.patch.object(self.bridge, "_qchat_file_emit") as emit:
                self.bridge._resource_session_watch_provider_file(
                    file_handle,
                    transfer_id,
                    pending,
                    state,
                    request_id,
                    "live",
                )
                deadline = time.time() + 1
                while state["provider_active"] > 0 and time.time() < deadline:
                    time.sleep(0.01)

            self.assertEqual(state["provider_active"], 0)
            resource.cancel.assert_called_once_with()
            self.assertTrue(
                any(
                    call.args[0] == "failed"
                    and call.args[1]["reason"] == "resource_response_not_started"
                    for call in emit.call_args_list
                )
            )
        finally:
            if not file_handle.closed:
                file_handle.close()
            Path(file_path).unlink(missing_ok=True)

    def test_provider_watcher_follows_all_resource_segments(self):
        state, link = self.session()
        state["incoming"] = True
        state["provider_active"] = 1
        transfer_id = "provider-segments"
        request_id = bytes.fromhex("99" * 16)

        class ProviderSegment:
            def __init__(self, index, status, progress):
                self.request_id = request_id
                self.segment_index = index
                self.total_segments = 2
                self.status = status
                self.progress = progress
                self.next_segment = None

            def get_progress(self):
                return self.progress

        second = ProviderSegment(2, RNS.Resource.TRANSFERRING, 0.5)
        first = ProviderSegment(1, RNS.Resource.COMPLETE, 0.5)
        first.next_segment = second
        link.outgoing_resources.append(first)
        with tempfile.NamedTemporaryFile(delete=False) as temp_file:
            temp_file.write(b"segmented-resource")
            file_path = temp_file.name
        file_handle = open(file_path, "rb")
        pending = {
            "transferId": transfer_id,
            "fileName": "segments.bin",
            "size": len(b"segmented-resource"),
            "resourceType": self.bridge._RETICULUM_CHAT_RESOURCE_TYPE,
        }
        self.bridge._qchat_file_pending_sends_by_transfer[transfer_id] = pending
        self.bridge._resource_session_provider_active_by_class["live"] = 1

        try:
            with mock.patch.object(
                self.bridge,
                "_RESOURCE_SESSION_RESPONSE_STALL_TIMEOUT_SECONDS",
                1.0,
            ), mock.patch.object(
                self.bridge,
                "_RESOURCE_SESSION_RESPONSE_INITIAL_PROGRESS_TIMEOUT_SECONDS",
                1.0,
            ), mock.patch.object(
                self.bridge,
                "_resource_session_schedule_idle_close",
            ), mock.patch.object(self.bridge, "_qchat_file_emit") as emit:
                self.bridge._resource_session_watch_provider_file(
                    file_handle,
                    transfer_id,
                    pending,
                    state,
                    request_id,
                    "live",
                )
                time.sleep(0.15)
                self.assertEqual(state["provider_active"], 1)
                self.assertFalse(
                    any(call.args[0] == "sent" for call in emit.call_args_list)
                )
                second.progress = 1.0
                second.status = RNS.Resource.COMPLETE
                deadline = time.time() + 2
                while time.time() < deadline:
                    sent = any(
                        call.args[0] == "sent"
                        for call in emit.call_args_list
                    )
                    if state["provider_active"] == 0 and sent:
                        break
                    time.sleep(0.02)

            self.assertEqual(state["provider_active"], 0)
            self.assertTrue(
                any(call.args[0] == "sent" for call in emit.call_args_list)
            )
        finally:
            if not file_handle.closed:
                file_handle.close()
            Path(file_path).unlink(missing_ok=True)

    def test_provider_watcher_releases_inflight_admission_after_pending_replacement(self):
        state, link = self.session()
        state["incoming"] = True
        state["provider_active"] = 1
        transfer_id = "provider-replaced-pending"
        request_id = bytes.fromhex("aa" * 16)
        resource = mock.Mock()
        resource.request_id = request_id
        resource.status = RNS.Resource.TRANSFERRING
        resource.get_progress.return_value = 0.5
        link.outgoing_resources.append(resource)
        with tempfile.NamedTemporaryFile(delete=False) as temp_file:
            temp_file.write(b"replacement-resource")
            file_path = temp_file.name
        file_handle = open(file_path, "rb")
        pending = {
            "transferId": transfer_id,
            "fileName": "original.bin",
            "size": len(b"replacement-resource"),
            "resourceType": self.bridge._RETICULUM_CHAT_RESOURCE_TYPE,
        }
        replacement = {**pending, "fileName": "retry.bin"}
        self.bridge._qchat_file_pending_sends_by_transfer[transfer_id] = pending
        self.bridge._resource_session_provider_inflight_transfers.add(transfer_id)
        self.bridge._resource_session_provider_active_by_class["live"] = 1

        try:
            with mock.patch.object(
                self.bridge,
                "_resource_session_schedule_idle_close",
            ):
                self.bridge._resource_session_watch_provider_file(
                    file_handle,
                    transfer_id,
                    pending,
                    state,
                    request_id,
                    "live",
                )
                self.bridge._qchat_file_pending_sends_by_transfer[transfer_id] = (
                    replacement
                )
                resource.status = RNS.Resource.COMPLETE
                deadline = time.time() + 1
                while state["provider_active"] > 0 and time.time() < deadline:
                    time.sleep(0.01)

            self.assertIs(
                self.bridge._qchat_file_pending_sends_by_transfer[transfer_id],
                replacement,
            )
            self.assertNotIn(
                transfer_id,
                self.bridge._resource_session_provider_inflight_transfers,
            )
        finally:
            if not file_handle.closed:
                file_handle.close()
            Path(file_path).unlink(missing_ok=True)

    def test_provider_watcher_preserves_file_during_response_handoff(self):
        state, _link = self.session()
        state["incoming"] = True
        state["provider_active"] = 1
        transfer_id = "provider-handoff-cancel"
        with tempfile.NamedTemporaryFile(delete=False) as temp_file:
            temp_file.write(b"handoff-resource")
            file_path = temp_file.name
        file_handle = open(file_path, "rb")
        pending = {
            "transferId": transfer_id,
            "fileName": "handoff.bin",
            "size": len(b"handoff-resource"),
            "resourceType": self.bridge._RETICULUM_CHAT_RESOURCE_TYPE,
            "cancelled": True,
        }
        self.bridge._qchat_file_pending_sends_by_transfer[transfer_id] = pending
        self.bridge._resource_session_provider_active_by_class["live"] = 1

        try:
            with mock.patch.object(
                self.bridge,
                "_RESOURCE_SESSION_PROVIDER_RESPONSE_START_GRACE_SECONDS",
                0.1,
            ), mock.patch.object(
                self.bridge,
                "_resource_session_schedule_idle_close",
            ):
                self.bridge._resource_session_watch_provider_file(
                    file_handle,
                    transfer_id,
                    pending,
                    state,
                    b"request",
                    "live",
                )
                time.sleep(0.03)
                self.assertFalse(file_handle.closed)
                deadline = time.time() + 1
                while state["provider_active"] > 0 and time.time() < deadline:
                    time.sleep(0.01)

            self.assertTrue(file_handle.closed)
            self.assertEqual(state["provider_active"], 0)
            self.assertEqual(
                self.bridge._resource_session_provider_active_by_class["live"],
                0,
            )
        finally:
            if not file_handle.closed:
                file_handle.close()
            Path(file_path).unlink(missing_ok=True)

    def test_provider_cancel_wakes_auth_and_marks_registered_send(self):
        state, _link = self.session()
        state["incoming"] = True
        transfer_id = "provider-cancel"
        waiter = {
            "event": threading.Event(),
            "authorized": False,
            "reason": "resource_authorization_timeout",
        }
        waiter_key = self.bridge._resource_session_waiter_key(
            state["linkId"],
            transfer_id,
        )
        pending = {
            "transferId": transfer_id,
            "allowedRecipientAddress": self.peer_hash,
        }
        self.bridge._resource_session_provider_waiters[waiter_key] = waiter
        self.bridge._qchat_file_pending_sends_by_transfer[transfer_id] = pending

        self.bridge._resource_session_cancel_provider_transfer(
            state,
            transfer_id,
        )

        self.assertTrue(waiter["event"].is_set())
        self.assertEqual(waiter["reason"], "resource_requester_cancelled")
        self.assertTrue(pending["cancelled"])

    def test_provider_remembers_cancel_that_arrives_before_request(self):
        state, link = self.session()
        state["incoming"] = True
        transfer_id = "cancel-before-request"
        self.bridge._resource_session_cancel_provider_transfer(
            state,
            transfer_id,
        )

        with mock.patch.object(
            self.bridge,
            "_destination_hash_for_identity",
            return_value=self.peer_hash,
        ), mock.patch.object(self.bridge, "_qchat_file_emit") as emit:
            response = self.bridge._resource_session_response_generator(
                self.bridge._RESOURCE_SESSION_REQUEST_PATH,
                {
                    "version": 1,
                    "transferId": transfer_id,
                    "resourceType": self.bridge._RETICULUM_CHAT_RESOURCE_TYPE,
                    "metadata": {"eventId": "cancelled-event"},
                    "authMessage": {"type": "RCR"},
                },
                b"request",
                link.link_id,
                object(),
                time.time(),
            )

        self.assertEqual(response["reason"], "resource_requester_cancelled")
        self.assertEqual(state["provider_active"], 0)
        emit.assert_not_called()

    def test_cancelled_request_does_not_close_reusable_session(self):
        state, link = self.session()
        pending = self.pending("cancel-me")
        receipt = FakeSessionReceipt()
        receipt.resource = mock.Mock()
        job = {
            "pending": pending,
            "created_at": time.time(),
            "followers": [],
            "session": state,
            "semanticKey": "cancel-key",
            "receipt": receipt,
        }
        state["active_requests"]["cancel-me"] = job
        self.bridge._resource_session_jobs_by_transfer["cancel-me"] = job
        self.bridge._resource_session_jobs_by_semantic_key["cancel-key"] = job
        self.bridge._qchat_file_store_pending_receive(self.peer_hash, pending)

        with mock.patch.object(
            self.bridge,
            "_qchat_file_emit",
        ), mock.patch.object(
            self.bridge,
            "_send_packet_on_link",
            return_value=True,
        ) as send_packet:
            closed = self.bridge._qchat_file_cancel_transfer(
                "cancel-me",
                self.peer_hash,
                "test-cancel",
            )

        self.assertEqual(closed, 0)
        self.assertFalse(link.teardown_called)
        receipt.resource.cancel.assert_called_once_with()
        self.assertEqual(receipt.status, FakeSessionReceipt.FAILED)
        cancel_wire = json.loads(send_packet.call_args.args[1].decode("utf-8"))
        self.assertEqual(
            cancel_wire,
            {
                "type": self.bridge._RESOURCE_SESSION_CANCEL_TYPE,
                "transferId": "cancel-me",
            },
        )
        self.assertIn(state["sessionKey"], self.bridge._resource_sessions_by_key)
        self.assertTrue(job["completed"])

    def test_authorization_timeout_retires_only_the_suspect_session(self):
        state, link = self.session(lane="bulk", slot=0)
        surviving, surviving_link = self.session(lane="bulk", slot=1)
        pending = self.pending(
            "authorization-timeout",
            resource_type="reticulum_group_resource_range",
        )
        receipt = FakeSessionReceipt()
        receipt.resource = mock.Mock()
        job = {
            "pending": pending,
            "created_at": time.time(),
            "followers": [],
            "session": state,
            "semanticKey": "authorization-timeout-key",
            "receipt": receipt,
        }
        queued = {
            "pending": self.pending(
                "queued-after-timeout",
                resource_type="reticulum_group_resource_range",
            ),
            "created_at": time.time(),
            "followers": [],
            "session": state,
            "semanticKey": "queued-after-timeout-key",
        }
        state["active_requests"]["authorization-timeout"] = job
        state["pending_jobs"].append(queued)
        self.bridge._resource_session_jobs_by_transfer["authorization-timeout"] = job
        self.bridge._resource_session_jobs_by_transfer["queued-after-timeout"] = queued
        self.bridge._resource_session_jobs_by_semantic_key[
            "authorization-timeout-key"
        ] = job
        self.bridge._resource_session_jobs_by_semantic_key[
            "queued-after-timeout-key"
        ] = queued
        self.bridge._qchat_file_store_pending_receive(self.peer_hash, pending)

        with mock.patch.object(
            self.bridge,
            "_qchat_file_emit",
        ), mock.patch.object(
            self.bridge,
            "_send_packet_on_link",
            return_value=True,
        ), mock.patch.object(
            self.bridge,
            "_teardown_reticulum_link_bounded",
        ) as teardown:
            closed = self.bridge._qchat_file_cancel_transfer(
                "authorization-timeout",
                self.peer_hash,
                "resource_authorization_timeout",
            )

        self.assertEqual(closed, 1)
        self.assertTrue(state["closing"])
        self.assertNotIn(state["sessionKey"], self.bridge._resource_sessions_by_key)
        teardown.assert_called_once()
        self.assertIs(teardown.call_args.args[0], link)
        receipt.resource.cancel.assert_called_once_with()
        self.assertEqual(receipt.status, FakeSessionReceipt.FAILED)
        self.assertFalse(surviving.get("closing", False))
        self.assertFalse(surviving_link.teardown_called)
        self.assertIs(queued.get("session"), surviving)
        self.assertIs(
            surviving["active_requests"].get("queued-after-timeout"),
            queued,
        )

    def test_cancel_during_request_handoff_cancels_late_receipt(self):
        state, link = self.session()
        pending = self.pending("handoff-cancel")
        job = {
            "pending": pending,
            "created_at": time.time(),
            "followers": [],
            "session": state,
            "semanticKey": "handoff-key",
        }
        self.bridge._resource_session_jobs_by_transfer["handoff-cancel"] = job
        self.bridge._resource_session_jobs_by_semantic_key["handoff-key"] = job
        self.bridge._qchat_file_store_pending_receive(self.peer_hash, pending)
        receipt = FakeSessionReceipt()
        receipt.resource = mock.Mock()

        def request_then_cancel(*_args, **_kwargs):
            self.bridge._qchat_file_cancel_transfer(
                "handoff-cancel",
                self.peer_hash,
                "test-handoff-cancel",
            )
            return receipt

        with mock.patch.object(
            link,
            "request",
            side_effect=request_then_cancel,
        ), mock.patch.object(
            self.bridge,
            "_send_packet_on_link",
            return_value=True,
        ), mock.patch.object(self.bridge, "_qchat_file_emit") as emit:
            dispatched = self.bridge._resource_session_dispatch_job(state, job)

        self.assertFalse(dispatched)
        self.assertTrue(job["completed"])
        self.assertTrue(job["cancelled"])
        self.assertEqual(receipt.status, FakeSessionReceipt.FAILED)
        receipt.resource.cancel.assert_called_once_with()
        self.assertNotIn("receipt", job)
        self.assertFalse(
            any(call.args[0] == "auth_sent" for call in emit.call_args_list)
        )


class PresenceBridgeOverlayGoodOutboundCacheTest(unittest.TestCase):
    def setUp(self):
        self.bridge = load_bridge()
        self.temp_dir = tempfile.TemporaryDirectory()
        self.bridge._reticulum_config_dir = self.temp_dir.name
        self.bridge._overlay_good_outbound_cache.clear()
        self.bridge._overlay_good_outbound_cache_loaded = False
        self.bridge._overlay_good_outbound_cache_dirty = False
        self.bridge._overlay_good_outbound_cache_last_write_at = 0.0

    def tearDown(self):
        self.temp_dir.cleanup()
        self.bridge._shutdown.clear()

    def _write_cache(self, payload):
        path = self.bridge._overlay_good_outbound_cache_path()
        with open(path, "w", encoding="utf-8") as cache_file:
            json.dump(payload, cache_file)
        return path

    def test_namespace_fingerprint_covers_all_destination_name_components(self):
        baseline = self.bridge._overlay_good_outbound_cache_namespace_fingerprint()
        for field_name in ("APP_NAMESPACE", "PRESENCE_ASPECT", "PRESENCE_VERSION"):
            with self.subTest(field=field_name), mock.patch.object(
                self.bridge,
                field_name,
                f"{getattr(self.bridge, field_name)}-changed",
            ):
                self.assertNotEqual(
                    self.bridge._overlay_good_outbound_cache_namespace_fingerprint(),
                    baseline,
                )

    def test_old_cache_is_replaced_without_seeding_old_namespace_peers(self):
        old_peer = "ab" * 16
        path = self._write_cache(
            {
                "version": 1,
                "updatedAt": time.time(),
                "peers": [{"peerHash": old_peer, "lastRxAt": time.time()}],
            }
        )

        self.bridge._load_overlay_good_outbound_cache()

        self.assertEqual(self.bridge._overlay_good_outbound_cache, {})
        with open(path, "r", encoding="utf-8") as cache_file:
            replacement = json.load(cache_file)
        self.assertEqual(
            replacement["version"],
            self.bridge._OVERLAY_GOOD_OUTBOUND_CACHE_VERSION,
        )
        self.assertEqual(
            replacement["namespaceFingerprint"],
            self.bridge._overlay_good_outbound_cache_namespace_fingerprint(),
        )
        self.assertEqual(replacement["peers"], [])

    def test_current_version_cache_from_another_namespace_is_replaced(self):
        path = self._write_cache(
            {
                "version": self.bridge._OVERLAY_GOOD_OUTBOUND_CACHE_VERSION,
                "namespaceFingerprint": "wrong-namespace",
                "updatedAt": time.time(),
                "peers": [{"peerHash": "cd" * 16, "lastRxAt": time.time()}],
            }
        )

        self.bridge._load_overlay_good_outbound_cache()

        self.assertEqual(self.bridge._overlay_good_outbound_cache, {})
        with open(path, "r", encoding="utf-8") as cache_file:
            replacement = json.load(cache_file)
        self.assertEqual(
            replacement["namespaceFingerprint"],
            self.bridge._overlay_good_outbound_cache_namespace_fingerprint(),
        )

    def test_failed_recall_removes_cached_peer_instead_of_marking_candidate(self):
        peer_hash = "ef" * 16
        self.bridge._overlay_good_outbound_cache_loaded = True
        self.bridge._overlay_good_outbound_cache[peer_hash] = {
            "first_rx_at": time.time(),
            "last_rx_at": time.time(),
            "rx_count": 1,
        }

        with mock.patch.object(
            self.bridge,
            "_overlay_peer_available_for_new_outbound",
            return_value=True,
        ), mock.patch.object(
            self.bridge,
            "ensure_known_peer_from_recall",
            return_value=False,
        ), mock.patch.object(
            self.bridge,
            "_mark_candidate_peer",
        ) as mark_candidate, mock.patch.object(
            self.bridge,
            "_flush_overlay_good_outbound_cache",
        ) as flush_cache:
            self.bridge._seed_overlay_good_outbound_cache_candidates()

        mark_candidate.assert_not_called()
        flush_cache.assert_called_once_with(force=True)
        self.assertNotIn(peer_hash, self.bridge._overlay_good_outbound_cache)
        self.assertNotIn(peer_hash, self.bridge._candidate_peers)


class PresenceBridgeAccountEndpointLeaseTest(unittest.TestCase):
    def setUp(self):
        self.bridge = load_bridge()
        self.bridge._destination = FakeDestination()

    def lease(self, address, destination, session, verification="direct-bound", offset=0):
        now_ms = int(time.time() * 1000)
        return {
            "address": address,
            "destinationHash": destination,
            "sessionId": session,
            "lastSeen": now_ms + offset,
            "expiresAt": now_ms + 45_000 + offset,
            "verification": verification,
        }

    def test_one_transport_can_serve_multiple_signed_account_leases(self):
        destination = "aa" * 16
        self.bridge._set_verified_overlay_peers(
            [{"destinationHash": destination, "lastSeen": int(time.time() * 1000)}],
            [destination],
            [
                self.lease("Q-account-a", destination, "session-a"),
                self.lease("Q-account-b", destination, "session-b"),
            ],
        )

        self.assertNotIn("address", self.bridge._verified_overlay_peers[destination])
        self.assertEqual(
            self.bridge._resolve_verified_game_peer("Q-account-a", destination),
            destination,
        )
        self.assertEqual(
            self.bridge._resolve_verified_game_peer("Q-account-b", destination),
            destination,
        )

    def test_account_switch_removes_only_the_ended_lease(self):
        destination = "aa" * 16
        self.bridge._set_verified_overlay_peers(
            [{"destinationHash": destination, "lastSeen": int(time.time() * 1000)}],
            [destination],
            [
                self.lease("Q-account-a", destination, "session-a"),
                self.lease("Q-account-b", destination, "session-b"),
            ],
        )
        self.bridge._set_verified_overlay_peers(
            [{"destinationHash": destination, "lastSeen": int(time.time() * 1000)}],
            [destination],
            [self.lease("Q-account-b", destination, "session-b", offset=1)],
        )

        self.assertIsNone(
            self.bridge._resolve_verified_game_peer("Q-account-a", destination)
        )
        self.assertEqual(
            self.bridge._resolve_verified_game_peer("Q-account-b", destination),
            destination,
        )
        self.assertIn(destination, self.bridge._verified_overlay_peers)

    def test_expired_account_lease_is_never_resolved(self):
        destination = "aa" * 16
        expired = self.lease("Q-account-a", destination, "session-a")
        expired["expiresAt"] = int(time.time() * 1000) - 1
        self.bridge._set_verified_overlay_peers(
            [{"destinationHash": destination, "lastSeen": int(time.time() * 1000)}],
            [destination],
            [expired],
        )

        self.assertIsNone(
            self.bridge._resolve_verified_game_peer("Q-account-a", destination)
        )
        self.assertIn(destination, self.bridge._verified_overlay_peers)

    def test_unpreferred_resolution_uses_strongest_fresh_lease(self):
        relayed = "aa" * 16
        direct = "bb" * 16
        self.bridge._set_verified_overlay_peers(
            [
                {"destinationHash": relayed, "lastSeen": int(time.time() * 1000)},
                {"destinationHash": direct, "lastSeen": int(time.time() * 1000)},
            ],
            [relayed, direct],
            [
                self.lease(
                    "Q-account", relayed, "session-relayed", "relayed-bound", 10
                ),
                self.lease(
                    "Q-account", direct, "session-direct", "direct-bound", 0
                ),
            ],
        )

        self.assertEqual(
            self.bridge._resolve_verified_game_peer("Q-account"), direct
        )


class PresenceBridgeKnownPathTest(unittest.TestCase):
    PEER = "ab" * 16

    def setUp(self):
        self.bridge = load_bridge()
        self.bridge._destination = FakeDestination()
        self.bridge._known_peers[self.PEER] = object()
        self.clock = 1_000.0
        self.path = "known"
        self.said = []
        self.later = {}  # what happens when: moment -> job
        self.answer_to_question = None
        self.generation = 0
        self.refused = False

        def sleep(seconds):
            self.clock += seconds
            for at in sorted(self.later):
                if at <= self.clock:
                    self.later.pop(at)()

        def open_link(peer, await_path, open_reason):
            self.say("open")
            link_id = "second" if "close" in dict(map(reversed, self.said)) else "first"
            state = {
                "linkId": link_id,
                "link": FakeLink(),
                "peerPresenceHash": peer,
                "established": False,
                "open_reason": open_reason,
                "destinationPathGeneration": self.generation,
            }
            self.bridge._overlay_links_by_id[link_id] = state
            self.bridge._active_overlay_link_id_by_peer_hash[peer] = link_id
            return state

        def refresh(_peer, requester_state=None, **_options):
            self.say("drop and ask")
            self.requester_state = requester_state
            if self.refused:
                return True
            self.generation += 1
            self.path = ""
            sleep(2.0 if self.answer_to_question is None else self.answer_to_question)
            return self.answer_to_question is not None

        def close(link_id, reason):
            self.say("close")
            self.assertFalse(self.bridge._overlay_teardown_should_demote(reason))
            self.bridge._overlay_links_by_id.pop(link_id)
            self.bridge._active_overlay_link_id_by_peer_hash.pop(self.PEER)

        def timer(seconds, _job):
            return mock.Mock(start=lambda: self.say(f"again in {seconds:.0f} s"))

        for owner, name, stand_in in (
            (self.bridge, "_ensure_overlay_link", open_link),
            (self.bridge, "_force_overlay_peer_path_refresh", refresh),
            (self.bridge, "_teardown_overlay_link_id", close),
            (
                self.bridge,
                "_overlay_enqueue_open_after_delay",
                lambda _peer, _reason, *, delay_seconds, await_path: self.say(
                    f"open in {delay_seconds} s"
                ),
            ),
            (
                self.bridge,
                "_reticulum_local_has_path",
                lambda _hash: bool(self.path),
            ),
            (
                self.bridge,
                "_reticulum_path_snapshot",
                lambda _hash: {"packet": self.path},
            ),
            (
                self.bridge,
                "_destination_path_generation",
                lambda _peer: self.generation,
            ),
            (self.bridge.time, "monotonic", lambda: self.clock),
            (self.bridge.time, "sleep", sleep),
            (self.bridge.threading, "Timer", timer),
        ):
            patcher = mock.patch.object(owner, name, stand_in)
            patcher.start()
            self.addCleanup(patcher.stop)

    def say(self, what):
        self.said.append((round(self.clock - 1_000.0, 2), what))

    def answers(self):
        state = self.bridge._overlay_links_by_id["first"]
        state.update(established=True, established_at=self.clock)

    def recover(self):
        self.bridge._overlay_recovery_job(self.PEER, "test", True)

    def test_path_that_is_still_right_is_neither_dropped_nor_asked_for(self):
        self.later = {1_000.1: self.answers}
        self.recover()
        self.assertEqual(self.said, [(0.0, "open")])
        self.assertAlmostEqual(self.clock, 1_000.1, delta=0.06)

    def test_dead_path_costs_no_more_than_the_wait_there_was_before(self):
        self.answer_to_question = 0.5
        self.recover()
        self.assertEqual(
            self.said,
            [
                (0.0, "open"),
                (0.25, "drop and ask"),
                (0.75, "close"),
                (0.75, "open"),
                (0.75, "open in 1.0 s"),
                (0.75, "open in 2.5 s"),
            ],
        )
        self.assertEqual(self.requester_state["linkId"], "first")

    def test_newer_path_that_comes_by_itself_is_taken_at_once(self):
        self.later = {1_000.1: lambda: setattr(self, "path", "newer")}
        self.recover()
        self.assertEqual(
            [what for _at, what in self.said],
            ["open", "close", "open", "open in 1.0 s", "open in 2.5 s"],
        )
        self.assertLess(self.clock, 1_000.2)

    def test_late_answer_over_the_known_path_still_counts(self):
        self.answer_to_question = 0.5
        self.later = {1_000.6: self.answers}
        self.recover()
        self.assertEqual(self.said, [(0.0, "open"), (0.25, "drop and ask")])

    def test_link_stays_while_another_one_keeps_the_known_path(self):
        self.refused = True  # a call or a file is just opening its own link
        self.recover()
        self.assertEqual(
            self.said,
            [
                (0.0, "open"),
                (0.25, "drop and ask"),
                (0.25, "open in 1.0 s"),
                (0.25, "open in 2.5 s"),
            ],
        )

    def test_link_without_any_answer_is_closed_before_the_next_try(self):
        self.recover()
        self.assertEqual(self.said[-1], (2.25, "again in 15 s"))
        self.said.clear()
        self.recover()
        self.assertEqual(
            [what for _at, what in self.said],
            ["close", "drop and ask", "again in 15 s"],
        )

    def test_announcement_with_the_missing_path_opens_the_link_at_once(self):
        queued = []
        with mock.patch.object(
            self.bridge,
            "_overlay_enqueue_peer_recovery",
            lambda peer, _reason, *, force_refresh: queued.append(
                (peer, force_refresh)
            ),
        ):
            announced = self.bridge._retry_pending_overlay_connect_on_announce
            announced(self.PEER)
            self.assertEqual(queued, [])  # nobody waits for it
            self.recover()
            self.clock += 14.0
            announced("cd" * 16)
            self.assertEqual(queued, [])
            announced(self.PEER)
            announced(self.PEER)
            self.assertEqual(queued, [(self.PEER, False)])
            self.recover()
            self.clock += 16.0  # it has been tried again by then
            announced(self.PEER)
            self.assertEqual(len(queued), 1)

    def test_try_after_the_announcement_asks_no_more_and_opens(self):
        self.recover()
        self.said.clear()
        self.path = "announced"
        self.bridge._overlay_recovery_job(self.PEER, "announced", False)
        self.assertEqual(
            [what for _at, what in self.said],
            ["close", "open in 0.25 s", "open in 1.0 s", "open in 2.5 s"],
        )

    def test_without_a_known_path_a_new_one_is_asked_for_first(self):
        self.path = ""
        self.answer_to_question = 0.1
        self.recover()
        self.assertEqual(
            self.said,
            [
                (0.0, "drop and ask"),
                (0.1, "open in 0.25 s"),
                (0.1, "open in 1.0 s"),
                (0.1, "open in 2.5 s"),
            ],
        )

    def test_link_already_on_its_way_over_a_new_path_is_left_alone(self):
        self.bridge._overlay_links_by_id["second"] = {
            "linkId": "second",
            "link": FakeLink(),
            "peerPresenceHash": self.PEER,
            "established": False,
            "open_reason": "test",
        }
        self.bridge._active_overlay_link_id_by_peer_hash[self.PEER] = "second"
        self.recover()
        self.assertEqual(
            self.said, [(0.0, "drop and ask"), (2.0, "again in 15 s")]
        )
        self.assertIsNone(self.requester_state)

    def test_link_that_something_else_is_opening_is_left_alone(self):
        other = {"linkId": "other", "established": False, "open_reason": "call"}
        self.answer_to_question = 0.1
        with mock.patch.object(
            self.bridge, "_ensure_overlay_link", return_value=other
        ):
            self.recover()
        self.assertEqual(self.said[0], (0.0, "drop and ask"))
        self.assertIsNone(self.requester_state)
        self.assertNotIn("close", [what for _at, what in self.said])


class PresenceBridgeNewerLinkStaysTest(unittest.TestCase):
    """A dead link closes after the neighbour has opened a new one."""

    PEER = "ab" * 16

    def setUp(self):
        self.bridge = load_bridge()
        self.bridge._destination = FakeDestination()

    def link(self, link_id, **more):
        link = FakeLink()
        link.teardown_reason = RNS.Link.TIMEOUT
        self.bridge._overlay_links_by_id[link_id] = {
            "link": link,
            "linkId": link_id,
            "peerPresenceHash": self.PEER,
            "incoming": True,
            "established": True,
            "established_at": time.time(),
            "overlay_transport_admitted": True,
            **more,
        }
        self.bridge._overlay_link_ids_by_object[id(link)] = link_id
        self.bridge._active_overlay_link_id_by_peer_hash[self.PEER] = link_id
        self.bridge._inbound_overlay_neighbors[self.PEER] = time.time()
        return link

    def assert_neighbour(self, expected):
        self.assertEqual(self.PEER in self.bridge._inbound_overlay_neighbors, expected)
        # Whoever failed isn't asked for a link for a while.
        self.assertEqual(self.PEER in self.bridge._overlay_peer_failures, not expected)

    def test_reticulum_closes_the_dead_link(self):
        dead = self.link("dead")
        self.link("new")
        self.bridge.on_overlay_link_closed(dead)
        self.assert_neighbour(True)
        self.assertEqual(
            self.bridge._active_overlay_link_id_by_peer_hash[self.PEER], "new"
        )

    def test_the_bridge_closes_the_dead_link(self):
        self.link("dead")
        self.link("new")
        self.bridge._teardown_overlay_link_id("dead", "rx_idle_timeout")
        self.assert_neighbour(True)

    def test_neighbour_goes_with_its_only_link(self):
        self.bridge.on_overlay_link_closed(self.link("dead"))
        self.assert_neighbour(False)

    def test_neighbour_goes_if_the_other_link_is_no_good_either(self):
        for number, other in enumerate(
            (
                {"established": False},
                {"overlay_transport_admitted": False},
                {"manager_state": self.bridge._LINK_STATE_CLOSING},
            )
        ):
            with self.subTest(other=other):
                self.bridge._overlay_peer_failures.clear()
                dead = self.link(f"dead-{number}")
                self.link(f"other-{number}", **other)
                self.bridge.on_overlay_link_closed(dead)
                self.assert_neighbour(False)
                self.bridge._overlay_links_by_id.clear()


class PresenceBridgeRenewedLinkTest(unittest.TestCase):
    """The links for messages and files end with the neighbour's old one."""

    PEER = "ab" * 16

    def setUp(self):
        self.bridge = load_bridge()
        self.bridge._destination = FakeDestination()
        self.closed = []
        patcher = mock.patch.object(
            self.bridge,
            "_resource_session_fail_state",
            lambda state, _reason, **_options: self.closed.append(state["linkId"]),
        )
        patcher.start()
        self.addCleanup(patcher.stop)

    def session(self, name, unused_for, peer=PEER, **more):
        self.bridge._qchat_file_links_by_id[name] = {
            "linkId": name,
            "link": FakeLink(),
            "peerPresenceHash": peer,
            "sessionKey": name,
            "remote_ready": True,
            "last_used_at": time.time() - unused_for,
            "active_requests": {},
            "provider_active": 0,
            **more,
        }

    def admit(self, link_id, **more):
        state = self.bridge._overlay_links_by_id.setdefault(
            link_id,
            {
                "link": FakeLink(),
                "linkId": link_id,
                "peerPresenceHash": self.PEER,
                "established": True,
                **more,
            },
        )
        self.assertTrue(
            self.bridge._admit_overlay_peer_from_transport(
                self.PEER, link_id, state, "overlay_pong"
            )
        )

    def test_idle_ones_from_before_are_closed(self):
        self.session("before", 20.0)
        self.session("fetching", 20.0, active_requests={"transfer": {}})
        self.session("serving", 20.0, provider_active=1)
        self.session("of-somebody-else", 20.0, peer="cd" * 16)
        self.admit("new")
        self.assertEqual(self.closed, ["before"])

    def test_one_just_used_stays_when_both_sides_opened_a_link(self):
        self.admit("mine")
        self.session("new", 0.5)
        self.admit("theirs")
        self.assertEqual(self.closed, [])

    def test_a_link_that_goes_on_closes_nothing(self):
        self.admit("new")
        self.session("idle", 20.0)
        self.admit("new")
        self.assertEqual(self.closed, [])

    def test_trying_a_better_route_closes_nothing(self):
        self.session("idle", 20.0)
        self.admit("candidate", migration_candidate=True)
        self.assertEqual(self.closed, [])


class PresenceBridgeHubReturnTest(unittest.TestCase):
    def setUp(self):
        self.bridge = load_bridge()
        self.bridge._destination = FakeDestination()
        self.clock = 1_000.0
        self.asked = []
        self.answers = {}
        self.closed = []
        self.reopened = []
        self.recovered = []
        self.later = {}  # what happens when: moment -> job
        self.sessions_closed = []

        def sleep(seconds):
            self.clock += seconds
            for at in sorted(self.later):
                if at <= self.clock:
                    self.later.pop(at)()
            for link_id, at in list(self.answers.items()):
                if at <= self.clock:
                    self.bridge._overlay_links_by_id[link_id]["last_rx_at"] = at

        def enqueue(_lane, _label, job, *args, **_options):
            if job is self.bridge._reopen_overlay_link_over_fresh_path:
                self.reopened.append(args[0])
            return True

        for name, stand_in in {
            "_ping_overlay_link": lambda link_id, _state, _reason: self.asked.append(
                (self.clock, link_id)
            )
            or True,
            "_overlay_enqueue_close": lambda link_id, _reason: self.closed.append(
                link_id
            )
            or True,
            "_enqueue_scheduler_task": enqueue,
            "_overlay_enqueue_peer_recovery": (
                lambda peer, _reason, **_options: self.recovered.append(peer)
            ),
            "_resource_session_fail_state": lambda state, _reason, **_options: (
                self.sessions_closed.append(state["linkId"])
            ),
            "announce_local_destination": mock.Mock(),
        }.items():
            patcher = mock.patch.object(self.bridge, name, stand_in)
            patcher.start()
            self.addCleanup(patcher.stop)
        for name, stand_in in {"time": lambda: self.clock, "sleep": sleep}.items():
            patcher = mock.patch.object(self.bridge.time, name, stand_in)
            patcher.start()
            self.addCleanup(patcher.stop)

    def link(self, number, **more):
        link_id = f"link-{number}"
        self.bridge._overlay_links_by_id[link_id] = {
            "link": FakeLink(),
            "peerPresenceHash": f"{number:032x}",
            "established": True,
            "established_at": 900.0,
            "last_rx_at": 990.0,
            **more,
        }
        return link_id

    def session(self, number, name, **more):
        self.bridge._qchat_file_links_by_id[name] = {
            "linkId": name,
            "link": FakeLink(),
            "peerPresenceHash": f"{number:032x}",
            "sessionKey": name,
            "remote_ready": True,
            "last_used_at": 990.0,
            "active_requests": {},
            "provider_active": 0,
            **more,
        }

    def test_link_that_leaves_two_questions_unanswered_is_closed_and_reopened(self):
        silent = self.link(1)
        slow = self.link(2)
        quick = self.link(3)
        self.answers = {quick: 1_000.2, slow: 1_007.5}

        self.bridge._close_overlay_links_lost_with_hub()

        self.assertEqual(
            self.asked,
            [
                (1_000.0, silent),
                (1_000.0, slow),
                (1_000.0, quick),
                (1_004.0, silent),
                (1_004.0, slow),
            ],
        )
        self.assertEqual(self.closed, [silent])
        self.assertEqual(self.reopened, [f"{1:032x}"])
        self.bridge.announce_local_destination.assert_called_once()

    def test_nothing_more_is_said_once_all_links_answered(self):
        self.answers = {self.link(1): 1_001.0, self.link(2): 1_004.0}

        self.bridge._close_overlay_links_lost_with_hub()

        self.assertEqual(len(self.asked), 2)
        self.assertEqual(self.closed, [])
        self.bridge.announce_local_destination.assert_not_called()

    def test_silence_while_the_computer_slept_closes_nothing(self):
        self.link(1)

        def sleep(_seconds):
            self.clock += 600.0

        with mock.patch.object(self.bridge.time, "sleep", sleep):
            self.bridge._close_overlay_links_lost_with_hub()

        self.assertEqual(self.closed, [])

    def test_answers_count_although_the_clock_was_set_back(self):
        answering = self.link(1)
        silent = self.link(2)
        set_back = [3_600.0]

        def sleep(seconds):
            self.clock += seconds - set_back.pop() if set_back else seconds
            self.bridge._overlay_links_by_id[answering]["last_rx_at"] = self.clock

        with mock.patch.object(self.bridge.time, "sleep", sleep):
            self.bridge._close_overlay_links_lost_with_hub()

        self.assertEqual(self.closed, [silent])

    def test_link_with_a_call_or_a_file_is_left_alone(self):
        self.link(1)
        self.bridge._active_audio_link_id_by_peer_hash[f"{1:032x}"] = "audio"
        self.link(2)
        self.bridge._overlay_links_by_id["link-2"]["link"].outgoing_resources = ["file"]
        self.link(3)
        self.bridge._overlay_links_by_id["link-3"]["link"].incoming_resources = ["file"]
        self.link(4)
        with mock.patch.object(
            self.bridge,
            "_overlay_peer_is_pinned_for_call",
            side_effect=lambda peer: peer == f"{4:032x}",
        ):
            self.bridge._close_overlay_links_lost_with_hub()

        self.assertEqual(self.closed, [])

    def test_link_the_neighbour_opened_is_left_for_it_to_open_again(self):
        incoming = self.link(1, incoming=True)
        self.bridge._inbound_overlay_neighbors[f"{1:032x}"] = 990.0

        self.bridge._close_overlay_links_lost_with_hub()

        self.assertEqual(self.closed, [incoming])
        self.assertEqual(self.reopened, [])
        self.assertEqual(self.bridge._inbound_overlay_neighbors, {})

    def test_neighbour_that_has_opened_it_again_already_stays(self):
        silent = self.link(1, incoming=True)
        new = self.link(2, incoming=True, overlay_transport_admitted=True)
        self.bridge._overlay_links_by_id[new]["peerPresenceHash"] = f"{1:032x}"
        self.bridge._inbound_overlay_neighbors[f"{1:032x}"] = 990.0
        self.answers = {new: 1_000.2}
        self.bridge._close_overlay_links_lost_with_hub()
        self.assertEqual(self.closed, [silent])
        self.assertIn(f"{1:032x}", self.bridge._inbound_overlay_neighbors)

    def give_up(self, link_id, at, why="TIMEOUT"):
        """Reticulum ends the link by itself at that moment."""

        def ended():
            link = self.bridge._overlay_links_by_id[link_id]["link"]
            link.teardown_reason = getattr(self.bridge.RNS.Link, why)
            peer = self.bridge._overlay_links_by_id.pop(link_id)["peerPresenceHash"]
            self.bridge._overlay_peer_failures[peer] = {
                "count": 1,
                "last_failure_at": at,
                "suppress_until": at + 16.0,
            }

        self.later[at] = ended

    def test_link_reticulum_gave_up_meanwhile_is_opened_again_too(self):
        for at in (1_001.0, 1_005.0):
            with self.subTest(at=at):
                self.clock = 1_000.0
                self.closed.clear()
                self.recovered.clear()
                self.sessions_closed.clear()
                self.bridge.announce_local_destination.reset_mock()
                self.give_up(self.link(1), at)
                self.session(1, "idle")

                self.bridge._close_overlay_links_lost_with_hub()

                self.assertEqual(self.closed, [])
                self.assertEqual(self.recovered, [f"{1:032x}"])
                self.assertEqual(self.sessions_closed, ["idle"])
                self.bridge.announce_local_destination.assert_called_once()
                self.assertFalse(self.bridge._overlay_peer_is_suppressed(f"{1:032x}"))

    def test_given_up_link_of_the_neighbour_only_lifts_the_bar(self):
        self.give_up(self.link(1, incoming=True), 1_001.0)

        self.bridge._close_overlay_links_lost_with_hub()

        self.assertEqual(self.recovered, [])
        self.assertFalse(self.bridge._overlay_peer_is_suppressed(f"{1:032x}"))
        self.bridge.announce_local_destination.assert_called_once()

    def test_link_the_neighbour_has_closed_itself_is_not_opened_again(self):
        self.give_up(self.link(1), 1_001.0, "DESTINATION_CLOSED")

        self.bridge._close_overlay_links_lost_with_hub()

        self.assertEqual(self.recovered, [])
        self.assertTrue(self.bridge._overlay_peer_is_suppressed(f"{1:032x}"))
        self.bridge.announce_local_destination.assert_not_called()

    def test_given_up_link_stays_away_if_others_have_taken_its_place(self):
        self.give_up(self.link(1), 1_001.0)
        for number in range(2, 2 + self.bridge._OVERLAY_MAX_OUTBOUND_NEIGHBORS):
            self.bridge._active_overlay_neighbors[f"{number:032x}"] = 990.0

        self.bridge._close_overlay_links_lost_with_hub()

        self.assertEqual(self.recovered, [])

    def test_idle_second_link_for_files_is_closed_with_the_first(self):
        self.link(1)
        self.answers = {self.link(2): 1_001.0}
        self.session(1, "idle")
        self.session(1, "fetching", active_requests={"transfer": {}})
        self.session(1, "serving", provider_active=1)
        self.session(1, "used-since", last_used_at=1_003.0)
        self.session(1, "opening", remote_ready=False)
        self.session(2, "of-a-living-link")

        self.bridge._close_overlay_links_lost_with_hub()

        self.assertEqual(self.sessions_closed, ["idle"])

    def test_links_are_asked_when_a_hub_is_back_and_only_then(self):
        def state(online):
            return {"onlineRemoteHubInterfaces": online}

        with mock.patch.object(
            self.bridge, "_close_overlay_links_lost_with_hub"
        ) as ask, mock.patch.object(
            self.bridge, "summarize_transport_state", return_value=""
        ), mock.patch.object(
            self.bridge, "emit_event"
        ), mock.patch.object(
            self.bridge.threading,
            "Thread",
            side_effect=lambda target, **_options: mock.Mock(start=target),
        ):
            seen = []
            for online in (2, 2, 1, 2, 0, 1):
                with mock.patch.object(
                    self.bridge, "collect_transport_state", return_value=state(online)
                ):
                    self.bridge.maybe_emit_transport_state()
                seen.append(ask.call_count)

        self.assertEqual(seen, [0, 0, 0, 1, 1, 2])


class PresenceBridgeOverlaySyncTest(unittest.TestCase):
    def setUp(self):
        self.bridge = load_bridge()

    def tearDown(self):
        self.bridge._shutdown.clear()

    def lease(self, session_id, offset=0):
        now_ms = int(time.time() * 1000)
        return {
            "address": "Q-account",
            "destinationHash": "aa" * 16,
            "sessionId": session_id,
            "lastSeen": now_ms + offset,
            "expiresAt": now_ms + 45_000 + offset,
            "verification": "direct-bound",
        }

    def test_lease_refresh_does_not_repeat_unchanged_topology_maintenance(self):
        responses = []
        with mock.patch.object(
            self.bridge,
            "_enqueue_scheduler_task",
            return_value=True,
        ) as enqueue, mock.patch.object(
            self.bridge,
            "emit_resp",
            side_effect=lambda *args, **kwargs: responses.append((args, kwargs)),
        ):
            self.bridge.handle_overlay_sync_state(
                "first",
                {"accountEndpointLeases": [self.lease("session-a")]},
            )
            self.bridge.handle_overlay_sync_state(
                "refresh",
                {"accountEndpointLeases": [self.lease("session-b", 1)]},
            )

        enqueue.assert_called_once()
        self.assertTrue(responses[0][1]["payload"]["topologyChanged"])
        self.assertFalse(responses[1][1]["payload"]["topologyChanged"])
        self.assertFalse(responses[1][1]["payload"]["maintenanceQueued"])
        self.assertIn(
            "session-b",
            {
                lease["session_id"]
                for lease in self.bridge._account_endpoint_leases["Q-account"].values()
            },
        )

    def test_a_real_topology_change_still_queues_immediate_maintenance(self):
        peer_hash = "bb" * 16
        with mock.patch.object(
            self.bridge,
            "_enqueue_scheduler_task",
            return_value=True,
        ) as enqueue, mock.patch.object(
            self.bridge,
            "emit_resp",
        ), mock.patch.object(
            self.bridge,
            "ensure_known_peer_from_recall",
            return_value=True,
        ):
            self.bridge.handle_overlay_sync_state("empty", {})
            self.bridge.handle_overlay_sync_state(
                "changed",
                {
                    "verifiedPeers": [
                        {
                            "destinationHash": peer_hash,
                            "lastSeen": int(time.time() * 1000),
                        }
                    ],
                    "activeNeighborHashes": [peer_hash],
                },
            )

        self.assertEqual(enqueue.call_count, 2)

    def test_repeated_maintenance_runs_are_coalesced(self):
        fake_timer = mock.Mock()
        fake_timer.daemon = False
        self.bridge._overlay_sync_last_started_at = 0.0
        self.bridge._overlay_sync_running = False
        self.bridge._overlay_sync_deferred_timer = None
        with mock.patch.object(
            self.bridge, "_sync_overlay_links"
        ) as sync_links, mock.patch.object(
            self.bridge, "_enqueue_scheduler_task", return_value=True
        ), mock.patch.object(
            self.bridge.threading, "Timer", return_value=fake_timer
        ) as timer_factory:
            self.bridge._run_overlay_sync_maintenance("first")
            self.bridge._run_overlay_sync_maintenance("second")

        sync_links.assert_called_once()
        timer_factory.assert_called_once()
        fake_timer.start.assert_called_once()
        self.bridge._overlay_sync_deferred_timer = None
        self.bridge._overlay_sync_deferred_deadline_at = 0.0
        self.bridge._overlay_sync_pending_reason = ""

    def test_budget_continuation_preempts_an_ordinary_deferred_sync(self):
        ordinary_timer = mock.Mock()
        urgent_timer = mock.Mock()
        self.bridge._overlay_sync_last_started_at = 0.0
        self.bridge._overlay_sync_running = False
        self.bridge._overlay_sync_deferred_timer = None
        self.bridge._overlay_sync_deferred_deadline_at = 0.0
        with mock.patch.object(
            self.bridge, "_sync_overlay_links"
        ) as sync_links, mock.patch.object(
            self.bridge, "_enqueue_scheduler_task", return_value=True
        ) as enqueue, mock.patch.object(
            self.bridge.threading,
            "Timer",
            side_effect=[ordinary_timer, urgent_timer],
        ) as timer_factory:
            self.bridge._run_overlay_sync_maintenance("first")
            self.bridge._run_overlay_sync_maintenance("ordinary-change")
            self.bridge._run_overlay_sync_maintenance("overlay_sync_continuation")
            # A later ordinary update must not replace or downgrade the urgent
            # continuation that now owns the earliest deadline.
            self.bridge._run_overlay_sync_maintenance("later-ordinary-change")

            self.assertEqual(timer_factory.call_count, 2)
            ordinary_timer.cancel.assert_called_once()
            urgent_timer.start.assert_called_once()
            self.assertIs(self.bridge._overlay_sync_deferred_timer, urgent_timer)
            self.assertEqual(
                self.bridge._overlay_sync_pending_reason,
                "overlay_sync_continuation",
            )

            urgent_callback = timer_factory.call_args_list[1].args[1]
            urgent_callback()

        sync_links.assert_called_once()
        coalesced_tasks = [
            call
            for call in enqueue.call_args_list
            if len(call.args) > 1
            and call.args[1] == "overlay-sync-maintenance-coalesced"
        ]
        self.assertEqual(len(coalesced_tasks), 1)
        self.assertEqual(coalesced_tasks[0].args[3], "overlay_sync_continuation")
        self.assertIsNone(self.bridge._overlay_sync_deferred_timer)
        self.assertEqual(self.bridge._overlay_sync_deferred_deadline_at, 0.0)

    def test_admitted_heartbeat_refreshes_liveness_without_readmission(self):
        peer_hash = "bb" * 16
        link_id = "established-link"
        state = {
            "incoming": False,
            "established": True,
            "overlay_transport_admitted": True,
            "overlay_transport_admitted_at": 123.0,
            "peerPresenceHash": peer_hash,
            "pending_packets": [],
        }
        self.bridge._overlay_links_by_id[link_id] = state
        self.bridge._active_overlay_link_id_by_peer_hash[peer_hash] = link_id

        with mock.patch.object(
            self.bridge, "_register_active_overlay_for_peer"
        ) as register, mock.patch.object(
            self.bridge, "_mark_overlay_peer_admitted_neighbor"
        ) as refresh_neighbor, mock.patch.object(
            self.bridge, "_note_peer_direct_activity"
        ) as direct_activity, mock.patch.object(
            self.bridge, "_note_overlay_peer_alive"
        ) as peer_alive, mock.patch.object(
            self.bridge, "_flush_overlay_link_pending"
        ) as flush_pending:
            admitted = self.bridge._admit_overlay_peer_from_transport(
                peer_hash,
                link_id,
                state,
                "overlay_ping",
            )

        self.assertTrue(admitted)
        register.assert_not_called()
        refresh_neighbor.assert_called_once()
        direct_activity.assert_called_once()
        peer_alive.assert_called_once()
        flush_pending.assert_not_called()
        self.assertEqual(state["overlay_transport_admitted_at"], 123.0)

    def test_refresh_during_maintenance_waits_without_timer_spin(self):
        self.bridge._overlay_sync_last_started_at = 0.0
        self.bridge._overlay_sync_running = False
        self.bridge._overlay_sync_deferred_timer = None

        def request_another_refresh():
            self.bridge._run_overlay_sync_maintenance("during-run")

        with mock.patch.object(
            self.bridge,
            "_sync_overlay_links",
            side_effect=request_another_refresh,
        ), mock.patch.object(
            self.bridge, "_enqueue_scheduler_task", return_value=True
        ) as enqueue, mock.patch.object(
            self.bridge.threading, "Timer"
        ) as timer_factory:
            self.bridge._run_overlay_sync_maintenance("first")

        timer_factory.assert_not_called()
        coalesced_tasks = [
            call
            for call in enqueue.call_args_list
            if len(call.args) > 1
            and call.args[1] == "overlay-sync-maintenance-coalesced"
        ]
        self.assertEqual(len(coalesced_tasks), 1)
        self.assertEqual(coalesced_tasks[0].args[3], "during-run")
        self.assertFalse(self.bridge._overlay_sync_running)
        self.assertEqual(self.bridge._overlay_sync_pending_reason, "")

    def test_stop_invalidates_topology_fingerprint_for_a_later_start(self):
        peer_hash = "bb" * 16
        payload = {
            "verifiedPeers": [
                {
                    "destinationHash": peer_hash,
                    "lastSeen": int(time.time() * 1000),
                }
            ],
            "activeNeighborHashes": [peer_hash],
        }
        with mock.patch.object(
            self.bridge,
            "_enqueue_scheduler_task",
            return_value=True,
        ) as enqueue, mock.patch.object(
            self.bridge,
            "emit_resp",
        ), mock.patch.object(
            self.bridge,
            "ensure_known_peer_from_recall",
            return_value=True,
        ), mock.patch.object(
            self.bridge,
            "_flush_overlay_good_outbound_cache",
        ), mock.patch.object(
            self.bridge,
            "_rns_announce_on_auth_session_end",
        ):
            self.bridge.handle_overlay_sync_state("before-stop", payload)
            self.bridge.handle_stop("stop")
            self.bridge.handle_overlay_sync_state("after-stop", payload)

        self.assertEqual(enqueue.call_count, 2)


class PresenceBridgePinnedChatPeersTest(unittest.TestCase):
    def setUp(self):
        self.bridge = load_bridge()

    def tearDown(self):
        self.bridge._shutdown.clear()

    def test_pins_only_current_account_endpoint_leases_and_clears_them(self):
        peer_hash = "aa" * 16
        expires_at = time.time() + 60
        self.bridge._account_endpoint_leases = {
            "Q-account": {
                peer_hash: {
                    "destination_hash": peer_hash,
                    "expires_at": expires_at,
                }
            }
        }
        responses = []
        with mock.patch.object(
            self.bridge,
            "emit_resp",
            side_effect=lambda *args, **kwargs: responses.append((args, kwargs)),
        ), mock.patch.object(
            self.bridge, "_enqueue_scheduler_task", return_value=True
        ), mock.patch.object(
            self.bridge, "ensure_known_peer_from_recall", return_value=True
        ):
            self.bridge.handle_configure_reticulum_chat_pinned_peers(
                "pin",
                {
                    "peers": [
                        {
                            "accountAddress": "Q-account",
                            "destinationHash": peer_hash,
                            "expiresAt": int((expires_at + 30) * 1000),
                        }
                    ]
                },
            )

            self.assertEqual(
                self.bridge._pinned_chat_overlay_peers,
                {peer_hash: expires_at},
            )
            self.assertTrue(responses[-1][1]["payload"]["maintenanceQueued"])

            self.bridge.handle_configure_reticulum_chat_pinned_peers(
                "clear", {"peers": []}
            )
            self.assertEqual(self.bridge._pinned_chat_overlay_peers, {})

    def test_rejects_a_pin_without_a_current_endpoint_lease(self):
        responses = []
        with mock.patch.object(
            self.bridge,
            "emit_resp",
            side_effect=lambda *args, **kwargs: responses.append((args, kwargs)),
        ):
            self.bridge.handle_configure_reticulum_chat_pinned_peers(
                "pin",
                {
                    "peers": [
                        {
                            "accountAddress": "Q-account",
                            "destinationHash": "bb" * 16,
                            "expiresAt": int((time.time() + 60) * 1000),
                        }
                    ]
                },
            )

        self.assertFalse(responses[-1][0][1])
        self.assertEqual(self.bridge._pinned_chat_overlay_peers, {})

    def test_expired_pin_keeps_an_otherwise_valid_overlay_neighbor(self):
        peer_hash = "cc" * 16
        self.bridge._pinned_chat_overlay_peers[peer_hash] = time.time() - 1
        self.bridge._active_overlay_neighbors[peer_hash] = time.time()
        self.bridge._candidate_peers[peer_hash] = {
            "last_seen": time.time(),
            "source": "test",
        }

        self.assertEqual(self.bridge._prune_pinned_chat_overlay_peers(), set())
        self.assertIn(peer_hash, self.bridge._active_overlay_neighbors)
        self.assertIn(peer_hash, self.bridge._candidate_peers)


class PresenceBridgePinnedCallPeersTest(unittest.TestCase):
    def setUp(self):
        self.bridge = load_bridge()

    def tearDown(self):
        self.bridge._shutdown.clear()

    def test_call_signal_lease_survives_immediate_redial_and_expires(self):
        peer_hash = "dd" * 16
        started_at = 1_000.0

        self.assertTrue(self.bridge._lease_call_overlay_peer(peer_hash, started_at))
        first_expiry = self.bridge._pinned_call_overlay_peers[peer_hash]
        self.assertEqual(
            first_expiry,
            started_at + self.bridge._CALL_SIGNAL_OVERLAY_LEASE_SECONDS,
        )

        redial_at = started_at + 15.0
        self.assertTrue(self.bridge._lease_call_overlay_peer(peer_hash, redial_at))
        self.assertGreater(
            self.bridge._pinned_call_overlay_peers[peer_hash],
            first_expiry,
        )
        self.assertIn(
            peer_hash,
            self.bridge._prune_pinned_overlay_peers(redial_at + 1.0),
        )
        self.assertNotIn(
            peer_hash,
            self.bridge._prune_pinned_overlay_peers(
                redial_at + self.bridge._CALL_SIGNAL_OVERLAY_LEASE_SECONDS + 1.0
            ),
        )

    def test_send_call_leases_peer_before_a_missing_link_response(self):
        peer_hash = "ee" * 16
        responses = []
        self.bridge._destination = object()

        with mock.patch.object(
            self.bridge,
            "emit_resp",
            side_effect=lambda *args, **kwargs: responses.append((args, kwargs)),
        ), mock.patch.object(
            self.bridge,
            "_encode_call_signal_wire",
            return_value={
                "ok": True,
                "wire_bytes": b'{"t":"RS","c":"call-id"}',
                "message_type": "RS",
            },
        ), mock.patch.object(
            self.bridge, "_prepare_call_signal_peer", return_value=None
        ), mock.patch.object(
            self.bridge,
            "_send_call_signal_wire_to_peer",
            return_value={
                "payload": {"code": "packet_send_false"},
                "error": "Packet send returned False",
            },
        ):
            self.bridge.handle_send_call(
                "call-send",
                {
                    "peerPresenceHash": peer_hash,
                    "message": {"t": "RS", "c": "call-id"},
                },
            )

        self.assertIn(peer_hash, self.bridge._pinned_call_overlay_peers)
        self.assertFalse(responses[-1][0][1])

    def test_land_call_control_uses_dedicated_link_without_overlay_admission(self):
        peer_hash = "ef" * 16
        responses = []
        self.bridge._destination = object()

        with mock.patch.object(
            self.bridge,
            "emit_resp",
            side_effect=lambda *args, **kwargs: responses.append((args, kwargs)),
        ), mock.patch.object(
            self.bridge,
            "_encode_group_signal_wire",
            return_value={
                "ok": True,
                "wire_bytes": b'{"t":"RCHAT","k":"lc2"}',
                "message_type": "RCHAT",
            },
        ), mock.patch.object(
            self.bridge, "_send_land_call_wire_to_peer", return_value=False
        ) as dedicated_send, mock.patch.object(
            self.bridge, "_prepare_group_signal_peer"
        ) as overlay_prepare, mock.patch.object(
            self.bridge, "_send_group_signal_wire_to_peer"
        ) as overlay_send:
            self.bridge.handle_send_reticulum_chat(
                "land-call-send",
                {
                    "peerPresenceHash": peer_hash,
                    "message": {"t": "RCHAT", "k": "lc2"},
                },
            )

        dedicated_send.assert_called_once_with(
            peer_hash,
            b'{"t":"RCHAT","k":"lc2"}',
        )
        overlay_prepare.assert_not_called()
        overlay_send.assert_not_called()
        self.assertNotIn(peer_hash, self.bridge._pinned_call_overlay_peers)
        self.assertFalse(responses[-1][0][1])

    def test_inbound_lc2_first_packet_bypasses_overlay_and_requires_link_identity(self):
        peer_hash = "ac" * 16
        link = FakeLink()
        packet = FakePacket(link)
        wire = {
            "t": "RCHAT",
            "k": "lc2",
            "r": peer_hash,
            "g": 1143,
        }

        with mock.patch.object(
            self.bridge, "_overlay_link_remote_identity", return_value=object()
        ), mock.patch.object(
            self.bridge, "_overlay_identity_matches_peer", return_value=True
        ), mock.patch.object(
            self.bridge, "_emit_call_bridge_message", return_value=True
        ) as emitted:
            self.bridge._pending_inbound_classify_link_ids.add(id(link))
            self.bridge._handle_inbound_link_first_packet(
                json.dumps(wire).encode("utf-8"),
                packet,
            )

        self.assertEqual(len(self.bridge._land_call_links_by_id), 1)
        self.assertEqual(len(self.bridge._overlay_links_by_id), 0)
        emitted.assert_called_once_with(wire, peer_hash, mock.ANY)
        state = next(iter(self.bridge._land_call_links_by_id.values()))
        self.assertTrue(state["incoming"])
        self.assertTrue(state["remote_identity_verified"])

    def test_inbound_lc2_rejects_a_claim_that_does_not_match_link_identity(self):
        peer_hash = "ad" * 16
        link = FakeLink()
        packet = FakePacket(link)
        wire = {"t": "RCHAT", "k": "lc2", "r": peer_hash, "g": 1143}

        with mock.patch.object(
            self.bridge, "_overlay_link_remote_identity", return_value=object()
        ), mock.patch.object(
            self.bridge, "_overlay_identity_matches_peer", return_value=False
        ), mock.patch.object(
            self.bridge, "_teardown_reticulum_link_bounded"
        ) as teardown, mock.patch.object(
            self.bridge, "_emit_call_bridge_message"
        ) as emitted:
            self.bridge._pending_inbound_classify_link_ids.add(id(link))
            self.bridge._handle_inbound_link_first_packet(
                json.dumps(wire).encode("utf-8"),
                packet,
            )

        self.assertEqual(len(self.bridge._land_call_links_by_id), 0)
        emitted.assert_not_called()
        teardown.assert_called_once()

    def test_established_land_call_link_sends_without_overlay(self):
        peer_hash = "ae" * 16
        link = FakeLink()
        link_id = "land-call-link"
        now = time.time()
        state = {
            "linkId": link_id,
            "link": link,
            "peerPresenceHash": peer_hash,
            "incoming": False,
            "established": True,
            "created_at": now,
            "established_at": now,
            "last_activity_at": now,
        }
        self.bridge._land_call_links_by_id[link_id] = state
        self.bridge._land_call_link_ids_by_object[id(link)] = link_id
        self.bridge._active_land_call_link_id_by_peer_hash[peer_hash] = link_id

        with mock.patch.object(
            self.bridge, "_send_packet_on_link", return_value=True
        ) as send_packet, mock.patch.object(
            self.bridge, "_send_wire_to_overlay_peer"
        ) as overlay_send:
            self.assertTrue(
                self.bridge._send_land_call_wire_to_peer(peer_hash, b"call-control")
            )

        send_packet.assert_called_once_with(
            link,
            b"call-control",
            f"target=qortalland-call-control send peer={peer_hash}",
        )
        overlay_send.assert_not_called()

    def test_closed_land_call_link_is_not_reused(self):
        peer_hash = "be" * 16
        link = FakeLink()
        link.status = RNS.Link.CLOSED
        link_id = "closed-land-call-link"
        state = {
            "linkId": link_id,
            "link": link,
            "peerPresenceHash": peer_hash,
            "incoming": False,
            "established": True,
            "created_at": time.time(),
            "established_at": time.time(),
            "last_activity_at": time.time(),
        }
        self.bridge._land_call_links_by_id[link_id] = state
        self.bridge._land_call_link_ids_by_object[id(link)] = link_id
        self.bridge._active_land_call_link_id_by_peer_hash[peer_hash] = link_id

        self.assertFalse(self.bridge._land_call_link_is_usable(state))
        self.bridge._prune_land_call_links()

        self.assertNotIn(link_id, self.bridge._land_call_links_by_id)
        self.assertNotIn(peer_hash, self.bridge._active_land_call_link_id_by_peer_hash)
        self.assertTrue(link.teardown_called)

    def test_land_call_link_rejects_a_later_sender_mismatch(self):
        peer_hash = "af" * 16
        link = FakeLink()
        link_id = "land-call-link"
        state = {
            "linkId": link_id,
            "link": link,
            "peerPresenceHash": peer_hash,
            "incoming": True,
            "established": True,
        }
        self.bridge._land_call_links_by_id[link_id] = state
        self.bridge._land_call_link_ids_by_object[id(link)] = link_id

        with mock.patch.object(
            self.bridge, "_close_land_call_link"
        ) as close_link, mock.patch.object(
            self.bridge, "_emit_call_bridge_message"
        ) as emitted:
            self.bridge._handle_land_call_link_packet(
                json.dumps(
                    {"t": "RCHAT", "k": "lc2", "r": "ba" * 16}
                ).encode("utf-8"),
                FakePacket(link),
            )

        close_link.assert_called_once_with(link_id, "sender_mismatch")
        emitted.assert_not_called()

    def test_full_call_lease_table_does_not_evict_existing_calls(self):
        now = 2_000.0
        existing = {
            f"{value:02x}" * 16: now + 60.0 + value
            for value in range(self.bridge._OVERLAY_MAX_PINNED_CALL_PEERS)
        }
        self.bridge._pinned_call_overlay_peers.update(existing)

        self.assertFalse(
            self.bridge._lease_call_overlay_peer("ff" * 16, now)
        )
        self.assertEqual(self.bridge._pinned_call_overlay_peers, existing)

    def test_call_lease_overrides_stale_remote_inbound_full_hint(self):
        peer_hash = "ab" * 16
        self.bridge._peer_lifecycle[peer_hash] = {
            "overlay_inbound_full_until": time.time() + 60.0,
        }

        self.assertFalse(
            self.bridge._overlay_peer_available_for_new_outbound(peer_hash)
        )
        self.assertTrue(self.bridge._lease_call_overlay_peer(peer_hash))
        self.assertTrue(
            self.bridge._overlay_peer_available_for_new_outbound(peer_hash)
        )

    def test_call_pinned_inbound_peer_uses_reserved_capacity(self):
        now = time.time()
        for value in range(self.bridge._OVERLAY_MAX_INBOUND_NEIGHBORS):
            self.bridge._inbound_overlay_neighbors[f"{value:02x}" * 16] = now
        call_peer = "cd" * 16

        self.assertFalse(
            self.bridge._admit_overlay_peer_if_allowed(
                "fe" * 16, "ordinary-over-capacity", incoming=True
            )
        )
        self.assertTrue(self.bridge._lease_call_overlay_peer(call_peer, now))
        self.assertTrue(
            self.bridge._admit_overlay_peer_if_allowed(
                call_peer, "call-reserved-capacity", incoming=True
            )
        )


class MasqueSignedDiscoveryTest(unittest.TestCase):
    def setUp(self):
        self.bridge = load_bridge()
        self.handler = self.bridge.CommunityMasqueRelayAnnounceHandler()

    def test_unsigned_json_cannot_claim_v2(self):
        value = {"v": 2, "h": "8.8.8.8", "p": 47322, "s": "relay.test", "c": "ab" * 32,
                 "x": int(time.time()) + 600, "relayIdentity": "cd" * 32,
                 "accessMode": "groups", "allowedGroupIds": [1144]}
        self.handler.received_payload(json.dumps(value).encode())
        self.assertEqual(self.bridge._community_masque_recent_endpoints, {})

    def test_v3_preserves_service_identity_and_key_and_rejects_downgrade(self):
        from masque_discovery_codec import encode
        identity = RNS.Identity()
        expiry = int(time.time()) + 600
        def packet(key=None):
            return encode(identity, "8.8.8.8", 47322, "relay.test", "ab"*32, expiry, "groups", [1144], key)
        with mock.patch.object(self.bridge, "emit_event"):
            self.handler.received_payload(packet("cd"*32))
            value=list(self.bridge._community_masque_recent_endpoints.values())[0]
            self.assertEqual(value["protocolVersion"],3)
            self.assertEqual(value["ticketIdentity"],identity.get_public_key().hex())
            self.assertEqual(value["ticketKeyId"],"cd"*32)
            self.handler.received_payload(packet())
            self.assertEqual(list(self.bridge._community_masque_recent_endpoints.values())[0]["protocolVersion"],3)
            # A new key commitment must not be lost to endpoint debouncing.
            expiry += 1
            self.handler.received_payload(packet("ef"*32))
            self.assertEqual(list(self.bridge._community_masque_recent_endpoints.values())[0]["ticketKeyId"],"ef"*32)

    def test_signed_direct_response_is_verified_and_not_downgraded(self):
        from masque_discovery_codec import encode
        identity = RNS.Identity()
        expiry = int(time.time()) + 600
        packet = encode(identity, "8.8.8.8", 47322, "relay.test", "ab" * 32, expiry, "groups", [1144])
        with mock.patch.object(self.bridge, "emit_event"):
            self.handler.received_packet(packet, None)
            values = list(self.bridge._community_masque_recent_endpoints.values())
            self.assertEqual(len(values), 1)
            self.assertEqual(values[0]["allowedGroupIds"], [1144])
            self.handler.received_payload(json.dumps({"v": 1, "h": "8.8.8.8", "p": 47322,
                "s": "relay.test", "c": "ab" * 32, "x": expiry + 1}).encode())
            self.assertEqual(list(self.bridge._community_masque_recent_endpoints.values())[0]["protocolVersion"], 2)


class StampedAnnouncementTest(unittest.TestCase):
    """Reticulum 1.6 signs 18 bytes onto the end of an announcement's data."""

    # Ends like text that strip() would shorten.
    STAMP = b"\xc1\x00" + bytes(range(200, 214)) + b" \n"

    def setUp(self):
        self.bridge = load_bridge()
        self.events = []
        patcher = mock.patch.object(
            self.bridge, "emit_event", lambda *event: self.events.append(event)
        )
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_only_a_stamp_is_cut_off(self):
        cut = self.bridge._without_announce_stamp
        self.assertEqual(cut(b"presence" + self.STAMP), b"presence")
        self.assertEqual(cut(self.STAMP), b"")
        for data in (
            None,
            b"",
            b"presence",
            b"\xc1\x00",
            self.STAMP[1:],
            b"presence" + self.STAMP + b"!",
            b"presence" + b"\xc1\x01" + self.STAMP[2:],
            "presence with a good deal of text",
        ):
            self.assertIs(cut(data), data)

    def test_presence_says_whether_there_is_room(self):
        read = self.bridge._parse_presence_announce_capacity
        self.assertIs(read(b"presence" + self.STAMP), False)
        self.assertIs(read(b"presence-full" + self.STAMP), True)
        self.assertIs(read(b'{"inboundFree":0}' + self.STAMP), True)
        self.assertIsNone(read(self.STAMP))

    def test_stun_endpoint_and_question_are_read(self):
        handler = self.bridge.CommunityStunAnnounceHandler()
        port = self.bridge.COMMUNITY_STUN_PORT
        expiry = int(time.time()) + 600
        endpoint = {"v": 1, "h": "8.8.8.8", "p": port, "x": expiry}
        handler.received_announce(
            b"a" * 16, None, json.dumps(endpoint).encode() + self.STAMP
        )
        self.assertEqual(
            self.events,
            [
                (
                    "community_stun_endpoint",
                    {"host": "8.8.8.8", "port": port, "expiresAt": expiry * 1000},
                )
            ],
        )
        self.bridge._community_stun_local_endpoint = {
            "host": "9.9.9.9",
            "port": port,
            "expiresAt": expiry * 1000,
        }
        with mock.patch.object(self.bridge.threading, "Timer") as timer:
            handler.received_announce(b"b" * 16, None, b'{"v":1,"q":true}' + self.STAMP)
        timer.return_value.start.assert_called_once_with()

    def test_the_stamp_does_not_count_towards_the_size_limit(self):
        handler = self.bridge.CommunityStunAnnounceHandler()
        value = {
            "v": 1,
            "h": "8.8.8.8",
            "p": self.bridge.COMMUNITY_STUN_PORT,
            "x": int(time.time()) + 600,
        }
        payload = json.dumps(value).encode().ljust(256)
        handler.received_announce(b"a" * 16, None, payload + b" ")
        self.assertEqual(self.events, [])
        handler.received_announce(b"a" * 16, None, payload + self.STAMP)
        self.assertEqual(len(self.events), 1)

    def test_relay_advertisements_are_read(self):
        from masque_discovery_codec import MAX_PAYLOAD, encode

        handler = self.bridge.CommunityMasqueRelayAnnounceHandler()
        expiry = int(time.time()) + 600
        relay = {"v": 1, "h": "8.8.8.8", "p": 47322, "s": "relay.test", "c": "ab" * 32}
        handler.received_announce(
            b"a" * 16, None, json.dumps({**relay, "x": expiry}).encode() + self.STAMP
        )
        name = "r" * (MAX_PAYLOAD - 205)
        longest = encode(
            RNS.Identity(), "8.8.4.4", 47322, name, "ab" * 32, expiry, "public", [], "cd" * 32
        )
        self.assertEqual(len(longest), MAX_PAYLOAD)
        handler.received_announce(b"b" * 16, None, longest + self.STAMP)
        self.assertEqual(
            [event[1]["host"] for event in self.events], ["8.8.8.8", "8.8.4.4"]
        )

    def test_a_signature_that_looks_like_a_stamp_stays_whole(self):
        import masque_discovery_codec

        packet = b"\x03" + b"x" * 120 + self.STAMP
        value = {
            "v": 3,
            "h": "8.8.8.8",
            "p": 47322,
            "s": "relay.test",
            "c": "ab" * 32,
            "x": int(time.time()) + 600,
        }
        read = []

        def decode(raw):
            read.append(raw)
            if raw != packet:
                raise ValueError("invalid relay advertisement")
            return value

        with mock.patch.object(masque_discovery_codec, "decode", decode):
            self.bridge.CommunityMasqueRelayAnnounceHandler().received_payload(packet)
        self.assertEqual(read[-1], packet)
        self.assertEqual(len(self.events), 1)


class MasqueRelayQueryTest(unittest.TestCase):
    """Relays are asked for every few seconds until some have answered."""

    def setUp(self):
        self.bridge = load_bridge()
        self.announced = []
        for patch in (
            mock.patch.object(RNS.Transport, "register_destination"),
            mock.patch.object(RNS.Transport, "deregister_destination"),
            mock.patch.object(RNS.Transport, "register_announce_handler"),
            mock.patch.object(
                RNS.Destination,
                "announce",
                lambda destination, app_data=None: self.announced.append(destination),
            ),
        ):
            patch.start()
            self.addCleanup(patch.stop)

    def ask(self):
        self.bridge.handle_get_community_masque_relays("1", {"announce": True})

    def test_each_question_has_its_own_address(self):
        self.ask()
        self.ask()
        first, second = self.announced
        self.assertNotEqual(first.hash, second.hash)

    def test_one_that_waits_for_its_stamp_keeps_its_address(self):
        self.ask()
        self.announced[0].announces_waiting = True
        self.ask()
        self.assertEqual(len(self.announced), 1)
        self.announced[0].announces_waiting = False
        self.ask()
        self.assertEqual(len(self.announced), 2)

    def test_its_stamp_is_worth_what_hubs_ask_for(self):
        self.ask()
        self.assertEqual(
            self.announced[0].target_value, RNS.Transport.DESTINATION_COST
        )
        self.assertLess(
            RNS.Transport.DESTINATION_COST, RNS.Transport.DESTINATION_VALUE
        )

    def test_its_stamp_leaves_no_file(self):
        """Each address is used once: thousands of files would stay for good."""
        self.ask()
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(
            RNS.Reticulum, "storagepath", folder
        ), mock.patch.object(RNS.Transport, "DESTINATION_COST", 4.0):
            query = self.announced[0]
            self.assertTrue(query._await_stamp())
            self.assertTrue(query.stamped())
            self.assertEqual(
                [name for _, _, names in os.walk(folder) for name in names], []
            )


if __name__ == "__main__":
    unittest.main()

"""A Roon Core connection that fails and recovers visibly.

roonapi waits forever for a Core that isn't there, doesn't say when it loses
one, and returns None for anything that goes wrong. This subclass adds timeouts,
callbacks for losing and regaining the Core, and exceptions.
"""

from __future__ import annotations

import logging
import threading
import time
from typing import Any, Callable, Optional

from roonapi import RoonApi
from roonapi.roonapisocket import RoonApiWebSocket

log = logging.getLogger(__name__)

REACH_TIMEOUT = 8       # seconds to open a connection to the Core
PAIRING_TIMEOUT = 60    # seconds for someone to click Enable in Roon
REQUEST_TIMEOUT = 10    # seconds for the Core to answer a request
RECONNECT_DELAY = 3


class CoreError(Exception):
    """Something went wrong talking to the Core. The message is shown to people."""

    status = 502


class CoreUnavailable(CoreError):
    status = 503

    def __init__(self) -> None:
        super().__init__("The Roon Core is disconnected.")


class CoreTimeout(CoreError):
    status = 504

    def __init__(self) -> None:
        super().__init__("Roon took too long to answer.")


class CoreRejected(CoreError):
    pass


class CoreSocket(RoonApiWebSocket):
    def __init__(self, host: str, on_lost: Callable[[], None]) -> None:
        super().__init__(host)
        self._on_lost = on_lost
        self._send_lock = threading.RLock()

    def run(self) -> None:
        # The ping timeout catches a Core that vanished without closing, such as
        # one that lost power.
        self._socket.run_forever(ping_interval=10, ping_timeout=5)
        self.connected = False
        self.failed_state = True
        if not self._exit:
            self._on_lost()

    def send_request(self, *args: Any, **kwargs: Any) -> Any:
        # Requests come from several threads and the library's ids aren't safe
        # to hand out concurrently.
        with self._send_lock:
            return super().send_request(*args, **kwargs)


class RoonCore(RoonApi):
    def __init__(
        self,
        appinfo: dict,
        token: Optional[str],
        host: str,
        port: int,
        on_lost: Callable[[], None],
        on_registered: Callable[[], None],
        cancelled: threading.Event,
    ) -> None:
        # The library keeps these on the class, which would mix two Cores up.
        self._zones = {}
        self._outputs = {}
        self._state_callbacks = []
        self._volume_controls = {}
        self._on_lost = on_lost
        self._on_registered = on_registered
        self._cancelled = cancelled
        threading.Thread(target=self._limit_wait, daemon=True).start()
        super().__init__(appinfo, token, host, port, blocking_init=True)

    @property
    def live(self) -> bool:
        s = self._roonsocket
        return bool(self.ready and s and s.connected and not s.failed_state)

    def _limit_wait(self) -> None:
        """End the library's endless wait for the first connection."""
        started = time.monotonic()
        while not self.ready and not self._exit:
            waited = time.monotonic() - started
            s = self._roonsocket
            limit = PAIRING_TIMEOUT if s and s.connected else REACH_TIMEOUT
            if self._cancelled.is_set() or waited > limit or (s and s.failed_state):
                self.stop()
                return
            time.sleep(0.05)

    # ---- library overrides ----------------------------------------------

    def _server_setup(self, host: str, port: int) -> None:
        self._host = host
        self._port = port
        self._roonsocket = CoreSocket(f"ws://{host}:{port}/api", self._socket_lost)
        self._roonsocket.register_connected_callback(self._socket_connected)
        self._roonsocket.register_registered_calback(self._server_registered)
        self._roonsocket.register_volume_controls_callback(self._on_volume_control_request)
        self._roonsocket.start()

    def _socket_connected(self) -> None:
        if self._exit:  # given up on while it was still connecting
            self._roonsocket.stop()
            return
        super()._socket_connected()

    def _socket_lost(self) -> None:
        was_ready, self.ready = self.ready, False
        if was_ready:
            self._on_lost()

    def _server_registered(self, reginfo: dict) -> None:
        # The Core sends a full list next, so drop anything that has since gone.
        self._zones = {}
        self._outputs = {}
        super()._server_registered(reginfo)
        self._on_registered()

    def _on_state_change(self, msg: Any) -> None:
        super()._on_state_change(msg)
        # The library updates its lists for these but tells nobody.
        if isinstance(msg, dict) and ("zones_removed" in msg or "outputs_removed" in msg):
            for callback, _, _ in self._state_callbacks:
                callback("removed", [])

    def _socket_watcher(self) -> None:
        while not self._exit:
            if self._roonsocket.failed_state:
                time.sleep(RECONNECT_DELAY)
                if not self._exit:
                    self._server_setup(self._host, self._port)
            time.sleep(0.5)

    def change_volume_raw(self, output_id: str, value: float, method: str = "absolute") -> Any:
        # The library's version hides errors.
        data = {"output_id": output_id, "how": method, "value": value}
        return self._request("com.roonlabs.transport:2/change_volume", data)

    def play_from_here(self, zone_or_output_id: str, queue_item_id: int) -> Any:
        # In Roon's API but not in the library.
        data = {"zone_or_output_id": zone_or_output_id, "queue_item_id": queue_item_id}
        return self._request("com.roonlabs.transport:2/play_from_here", data)

    def _request(self, command: str, data: Optional[dict] = None) -> Any:
        s = self._roonsocket
        if not s or not s.connected:
            raise CoreUnavailable()
        try:
            request_id = s.send_request(command, data)
        except Exception as e:
            raise CoreUnavailable() from e
        if not request_id:
            raise CoreUnavailable()
        deadline = time.monotonic() + REQUEST_TIMEOUT
        try:
            # An answer can be an empty string, so only None means "not yet".
            while (result := s.results.get(request_id)) is None:
                if not s.connected:
                    raise CoreUnavailable()
                if time.monotonic() > deadline:
                    raise CoreTimeout()
                time.sleep(0.01)
        finally:
            s.results.pop(request_id, None)
        # Answers without a body come back as their header line.
        if isinstance(result, str) and result.startswith("MOO/1 COMPLETE "):
            name = result.removeprefix("MOO/1 COMPLETE ").strip()
            if name != "Success":
                log.warning("Roon refused %s: %s", command, name)
                raise CoreRejected(f"Roon refused that request ({name}).")
        return result

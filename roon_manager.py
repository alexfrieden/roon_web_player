"""Roon connection manager.

Wraps the roonapi library and bridges its synchronous callbacks into the asyncio
world used by FastAPI/WebSockets. Owns the singleton connection to the Roon Core,
persists the auth token to disk, and exposes serializers so app.py and the WS push
path produce identical payloads.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
from pathlib import Path
from threading import Event, Lock
from typing import Any, Awaitable, Callable, Optional
from urllib.parse import quote

from roonapi import RoonDiscovery

from roon_core import CoreRejected, CoreUnavailable, RoonCore

log = logging.getLogger(__name__)

APPINFO = {
    "extension_id": "python_roon_web_interface",
    "display_name": "Roon Web Interface",
    "display_version": "1.0.0",
    "publisher": "self-hosted",
    "email": "noreply@example.com",
    "website": "https://localhost",
}

DATA_DIR = Path(os.environ.get("ROON_WEB_DATA", ".")).resolve()
TOKEN_FILE = DATA_DIR / "roon_token.txt"
CORE_FILE = DATA_DIR / "roon_core.json"
IMAGE_DIR = DATA_DIR / "image_cache"
DEFAULT_PORT = 9330

Listener = Callable[[dict], Awaitable[None]]


class RoonManager:
    def __init__(self) -> None:
        self.roon: Optional[RoonCore] = None
        self.event_loop: Optional[asyncio.AbstractEventLoop] = None
        self._listeners: list[Listener] = []
        self._lock = Lock()
        self._connecting = Lock()   # one connection attempt at a time
        self._cancel_attempt = Event()
        self._stopping = False
        # Per-zone queue caches (zone_or_output_id -> list[dict]).
        # Roon's queue subscription is per-zone, and roonapi has no built-in
        # caching, so we maintain it ourselves.
        self._queues: dict[str, list[dict]] = {}
        self._queue_subscribed: set[str] = set()

    # ---- lifecycle / loop bridging --------------------------------------

    def attach_loop(self, loop: asyncio.AbstractEventLoop) -> None:
        self.event_loop = loop

    def add_listener(self, fn: Listener) -> None:
        with self._lock:
            self._listeners.append(fn)

    def remove_listener(self, fn: Listener) -> None:
        with self._lock:
            if fn in self._listeners:
                self._listeners.remove(fn)

    # ---- token / core persistence ---------------------------------------

    def _read_token(self) -> Optional[str]:
        if TOKEN_FILE.exists():
            t = TOKEN_FILE.read_text().strip()
            return t or None
        return None

    def _save_token(self, token: str) -> None:
        TOKEN_FILE.write_text(token)

    def _read_core(self) -> Optional[tuple[str, int]]:
        if CORE_FILE.exists():
            try:
                d = json.loads(CORE_FILE.read_text())
                return d["host"], int(d["port"])
            except Exception:
                return None
        return None

    def _save_core(self, host: str, port: int) -> None:
        CORE_FILE.write_text(json.dumps({"host": host, "port": port}))

    # ---- discovery / connection -----------------------------------------

    def discover_cores(self) -> list[tuple[str, int]]:
        try:
            d = RoonDiscovery(None)
        except OSError as e:
            log.warning(
                "Roon discovery socket setup failed (%s). "
                "Set ROON_CORE_HOST to bypass discovery.", e,
            )
            return []
        try:
            servers = d.all()
            return list(servers or [])
        except OSError as e:
            # macOS commonly returns ENETUNREACH/EHOSTUNREACH (errno 65/51) when
            # the default route can't carry multicast — VPN active, multiple
            # interfaces, etc. Fall back to manual host configuration.
            log.warning(
                "Roon discovery multicast failed (%s). "
                "Set ROON_CORE_HOST=<core-ip> to bypass discovery, "
                "or enter the Core address in the setup modal.", e,
            )
            return []
        finally:
            try:
                d.stop()
            except Exception:
                pass

    def connect(self, host: str, port: int = DEFAULT_PORT) -> bool:
        """Connect to a Core someone picked, giving up on any automatic attempt."""
        self._cancel_attempt.set()
        with self._connecting:
            self._cancel_attempt.clear()
            return self._connect(host, port)

    def _connect(self, host: str, port: int) -> bool:
        core: Optional[RoonCore] = None
        try:
            core = RoonCore(
                APPINFO, self._read_token(), host, port,
                on_lost=self._on_lost,
                on_registered=self._on_registered,
                cancelled=self._cancel_attempt,
            )
        except Exception as e:
            log.warning("Connecting to %s:%s failed: %s", host, port, e)
        if core is None or not core.live:
            if core:
                core.stop()
            log.warning("No Roon Core connected at %s:%s", host, port)
            return False

        old, self.roon = self.roon, core
        if old:
            old.stop()
        self._save_token(core.token)
        self._save_core(host, port)

        self._reset_queues()
        core.register_state_callback(self._on_state)
        self._broadcast_connection()
        # Subscribes to the queues, and tells pages that were opened before the
        # Core was ready.
        self._on_state("connected", [])
        log.info("Connected to Roon Core at %s:%s", host, port)
        return True

    def auto_connect(self) -> bool:
        with self._connecting:
            if self.roon:
                return True
            return self._auto_connect()

    def _auto_connect(self) -> bool:
        def attempt(host: str, port: int) -> bool:
            return not self._cancel_attempt.is_set() and self._connect(host, port)

        # 1. Saved core from a previous successful connection.
        core = self._read_core()
        if core and attempt(*core):
            return True
        # 2. Explicit override via env var — handy on machines where multicast
        #    discovery doesn't work (VPN, multiple interfaces, etc.).
        env_host = os.environ.get("ROON_CORE_HOST")
        if env_host:
            env_port = int(os.environ.get("ROON_CORE_PORT", DEFAULT_PORT))
            if (env_host, env_port) != core and attempt(env_host, env_port):
                return True
        if self._cancel_attempt.is_set():
            return False
        # 3. Multicast discovery on the LAN.
        return any(attempt(host, int(port)) for host, port in self.discover_cores())

    def stop(self) -> None:
        self._stopping = True
        self._cancel_attempt.set()
        if self.roon:
            self.roon.stop()

    @property
    def connected(self) -> bool:
        return self.roon is not None and self.roon.live

    @property
    def core_state(self) -> str:
        """'connected', 'lost' (reconnecting on its own) or 'none' (needs setup)."""
        if self.roon is None:
            return "none"
        return "connected" if self.roon.live else "lost"

    def _core(self) -> RoonCore:
        if not self.connected:
            raise CoreUnavailable()
        return self.roon

    # ---- losing and regaining the Core ----------------------------------

    def _broadcast_connection(self) -> None:
        self._broadcast_threadsafe({"type": "connection", "core": self.core_state})

    def _reset_queues(self) -> None:
        self._queues = {}
        self._queue_subscribed = set()

    def _on_lost(self) -> None:
        if self._stopping:
            return
        log.warning("Lost the Roon Core. Reconnecting.")
        self._broadcast_connection()

    def _on_registered(self) -> None:
        # The first connection is handled in _connect. After that, the Core has
        # forgotten our queue subscriptions; the zone list that follows makes
        # _on_state subscribe again.
        if self.roon:
            log.info("Reconnected to the Roon Core.")
            self._reset_queues()
            self._broadcast_connection()

    # ---- callbacks (run on roonapi's worker thread) ---------------------

    def _broadcast_threadsafe(self, payload: dict) -> None:
        if not self.event_loop:
            return
        with self._lock:
            listeners = list(self._listeners)
        for fn in listeners:
            try:
                asyncio.run_coroutine_threadsafe(fn(payload), self.event_loop)
            except Exception:
                log.exception("listener dispatch failed")

    def _on_state(self, event: str, changed_ids: list[str]) -> None:
        # Push the full zones+outputs snapshot — small enough, clients dedupe by id
        try:
            # If new zones appeared, subscribe to their queues.
            self._ensure_queue_subscriptions()
            payload = {
                "type": "state",
                "event": event,
                "changed_ids": list(changed_ids or []),
                "zones": [serialize_zone(z) for z in self.get_zones().values()],
                "outputs": [serialize_output(o) for o in self.get_outputs().values()],
            }
            self._broadcast_threadsafe(payload)
        except Exception:
            log.exception("state callback error")

    def _ensure_queue_subscriptions(self) -> None:
        """Subscribe to queue updates for any zone we haven't subscribed to yet.

        Roon's queue API requires a specific zone_or_output_id; you cannot
        subscribe globally. roonapi tracks subscriptions internally and won't
        deduplicate, so we keep our own set of seen zone IDs.
        """
        if not self.roon:
            return
        zone_ids = set(self.get_zones())
        self._queue_subscribed &= zone_ids
        for zone_id in zone_ids:
            if zone_id in self._queue_subscribed:
                continue
            self._queue_subscribed.add(zone_id)
            try:
                # Bind zone_id into the closure so the callback knows which
                # zone the body refers to.
                self.roon.register_queue_callback(
                    lambda body, zid=zone_id: self._on_queue(zid, body),
                    zone_id,
                )
            except Exception:
                log.exception("queue subscribe failed for %s", zone_id)
                self._queue_subscribed.discard(zone_id)

    def _on_queue(self, zone_id: str, body: dict) -> None:
        """Handle a queue subscription message for one zone.

        The body is either an initial snapshot ``{"items": [...]}`` or an
        incremental update ``{"changes": [{"operation", "index", "items"}]}``.
        We maintain a flat list per zone and broadcast the full updated list.
        """
        try:
            if not isinstance(body, dict):
                return
            current = self._queues.get(zone_id, [])
            if "items" in body and "changes" not in body:
                # Initial snapshot — replace the cached list.
                current = list(body.get("items") or [])
            else:
                # Incremental changes.
                for ch in body.get("changes") or []:
                    op = ch.get("operation")
                    index = int(ch.get("index", 0))
                    items = ch.get("items") or []
                    if op == "insert":
                        current = current[:index] + list(items) + current[index:]
                    elif op == "remove":
                        # Roon sends "count" for removes, fall back to len(items)
                        count = int(ch.get("count", len(items) or 0))
                        current = current[:index] + current[index + count:]
                    # Unknown ops are ignored — the next state event will
                    # trigger a re-fetch from clients if needed.
            self._queues[zone_id] = current
            payload = {
                "type": "queue",
                "zone_id": zone_id,
                "items": [serialize_queue_item(i) for i in current],
            }
            self._broadcast_threadsafe(payload)
        except Exception:
            log.exception("queue callback error")

    # ---- accessors -------------------------------------------------------

    def get_zones(self) -> dict:
        return dict(self.roon.zones) if self.roon else {}

    def get_outputs(self) -> dict:
        return dict(self.roon.outputs) if self.roon else {}

    def find_zone(self, zone_id: str) -> Optional[dict]:
        return self.get_zones().get(zone_id)

    def get_queue(self, zone_id: str) -> list[dict]:
        return list(self._queues.get(zone_id, []))

    # ---- transport / control --------------------------------------------
    # These wait for Roon's answer and raise CoreError if it isn't a yes.

    def control(self, zone_id: str, action: str) -> None:
        self._core().playback_control(zone_id, action)

    def set_volume(self, output_id: str, value: int) -> None:
        # Frontend always sends 0–100. set_volume_percent translates to whatever
        # the output natively expects (dB, percent, or incremental).
        core = self._core()
        if output_id not in core.outputs:
            raise CoreRejected("That output is no longer available.")
        core.set_volume_percent(output_id, int(value))

    def play_from_queue(self, zone_id: str, queue_item_id: int) -> None:
        self._core().play_from_here(zone_id, queue_item_id)

    def mute(self, output_id: str, mute: bool) -> None:
        self._core().mute(output_id, bool(mute))

    def seek(self, zone_id: str, seconds: int) -> None:
        self._core().seek(zone_id, int(seconds))

    def shuffle(self, zone_id: str, on: bool) -> None:
        self._core().shuffle(zone_id, bool(on))

    def repeat(self, zone_id: str, mode: str) -> None:
        # Roon's repeat parameter is a string: 'loop', 'loop_one', or 'disabled'.
        if mode not in {"loop", "loop_one", "disabled"}:
            # Treat truthy/falsy as on/off for convenience
            mode = "loop" if mode in (True, "true", "on", "all", "1") else "disabled"
        self._core().repeat(zone_id, mode)

    def transfer_zone(self, from_zone: str, to_zone: str) -> None:
        self._core().transfer_zone(from_zone, to_zone)

    def group_outputs(self, output_ids: list[str]) -> None:
        self._core().group_outputs(output_ids)

    def ungroup_outputs(self, output_ids: list[str]) -> None:
        self._core().ungroup_outputs(output_ids)

    def pause_all(self) -> None:
        self._core().pause_all()

    def standby(self, output_id: str) -> None:
        self._core().standby(output_id)

    # ---- browse ----------------------------------------------------------

    def browse(
        self,
        hierarchy: str = "browse",
        session_key: str = "default",
        item_key: Optional[str] = None,
        zone_or_output_id: Optional[str] = None,
        input_str: Optional[str] = None,
        pop_all: bool = False,
        pop_levels: Optional[int] = None,
        refresh_list: bool = False,
    ) -> Any:
        core = self._core()
        opts: dict[str, Any] = {
            "hierarchy": hierarchy,
            "multi_session_key": session_key,
        }
        if item_key:
            opts["item_key"] = item_key
        if zone_or_output_id:
            opts["zone_or_output_id"] = zone_or_output_id
        if input_str is not None:
            opts["input"] = input_str
        if pop_all:
            opts["pop_all"] = True
        if pop_levels is not None:
            opts["pop_levels"] = pop_levels
        if refresh_list:
            opts["refresh_list"] = True
        return core.browse_browse(opts)

    def load(
        self,
        hierarchy: str = "browse",
        session_key: str = "default",
        offset: int = 0,
        count: int = 100,
        level: Optional[int] = None,
    ) -> Any:
        core = self._core()
        opts: dict[str, Any] = {
            "hierarchy": hierarchy,
            "multi_session_key": session_key,
            "offset": offset,
            "count": count,
        }
        if level is not None:
            opts["level"] = level
        return core.browse_load(opts)

    def image_url(self, image_key: str, width: int = 500, height: int = 500) -> Optional[str]:
        if not self.connected:
            return None
        return self.roon.get_image(quote(image_key, safe=""), scale="fit", width=width, height=height)


# ----------------------------- serializers --------------------------------

def plain(text: Optional[str]) -> Optional[str]:
    """Roon marks some names up as links, like [[191354|Dire Straits]]."""
    return re.sub(r"\[\[\d+\|(.*?)\]\]", r"\1", text) if text else text


def _plain_now_playing(np: Optional[dict]) -> Optional[dict]:
    if not np:
        return np
    lines = {
        k: {line: plain(text) for line, text in np[k].items()}
        for k in ("one_line", "two_line", "three_line") if np.get(k)
    }
    return {**np, **lines}


def serialize_zone(z: dict) -> dict:
    if not z:
        return {}
    return {
        "zone_id": z.get("zone_id"),
        "display_name": z.get("display_name"),
        "state": z.get("state"),  # 'playing','paused','loading','stopped'
        "outputs": [
            {
                "output_id": o.get("output_id"),
                "display_name": o.get("display_name"),
                "volume": o.get("volume"),
                "source_controls": o.get("source_controls"),
            }
            for o in z.get("outputs", []) or []
        ],
        "now_playing": _plain_now_playing(z.get("now_playing")),
        "queue_items_remaining": z.get("queue_items_remaining"),
        "queue_time_remaining": z.get("queue_time_remaining"),
        "is_play_allowed": z.get("is_play_allowed"),
        "is_pause_allowed": z.get("is_pause_allowed"),
        "is_seek_allowed": z.get("is_seek_allowed"),
        "is_next_allowed": z.get("is_next_allowed"),
        "is_previous_allowed": z.get("is_previous_allowed"),
        "settings": z.get("settings"),
        "seek_position": z.get("seek_position"),
    }


def serialize_output(o: dict) -> dict:
    return {
        "output_id": o.get("output_id"),
        "display_name": o.get("display_name"),
        "zone_id": o.get("zone_id"),
        "volume": o.get("volume"),
        "can_group_with_output_ids": o.get("can_group_with_output_ids"),
    }


def serialize_queue_item(item: dict) -> dict:
    three = item.get("three_line") or {}
    one = item.get("one_line") or {}
    two = item.get("two_line") or {}
    return {
        "queue_item_id": item.get("queue_item_id"),
        "title": plain(three.get("line1") or two.get("line1") or one.get("line1")),
        "line2": plain(three.get("line2") or two.get("line2")),
        "line3": plain(three.get("line3")),
        "image_key": item.get("image_key"),
        "length": item.get("length"),
    }


# Process-wide singleton
roon_manager = RoonManager()

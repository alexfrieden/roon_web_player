"""FastAPI application exposing Roon over HTTP + WebSocket.

Run:
    uvicorn app:app --host 0.0.0.0 --port 8000 --reload
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
from contextlib import asynccontextmanager
from functools import lru_cache
from pathlib import Path
from typing import Any, Optional

import httpx
from fastapi import FastAPI, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import HTMLResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from pydantic import BaseModel

from image_cache import ImageCache, ImageError, media_type
from roon_core import CoreError
from roon_manager import (
    DEFAULT_PORT,
    IMAGE_DIR,
    plain,
    roon_manager,
    serialize_output,
    serialize_queue_item,
    serialize_zone,
)

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
log = logging.getLogger("roon-web")


BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
AUTOCONNECT_RETRY = 15  # seconds

images = ImageCache(IMAGE_DIR)


@asynccontextmanager
async def lifespan(app: FastAPI):
    roon_manager.attach_loop(asyncio.get_running_loop())
    await images.start()
    # Auto-connect in the background — don't block startup if Core isn't reachable.
    task = asyncio.create_task(_background_autoconnect())
    yield
    task.cancel()
    roon_manager.stop()
    await images.stop()


async def _background_autoconnect():
    # Keep trying, so it doesn't matter whether the Core or this app starts first.
    while roon_manager.core_state == "none":
        try:
            ok = await asyncio.to_thread(roon_manager.auto_connect)
            log.info("Auto-connect result: %s", ok)
        except Exception:
            log.exception("auto-connect failed")
        await asyncio.sleep(AUTOCONNECT_RETRY)


class CachedStaticFiles(StaticFiles):
    """Versioned links (?v=…) are kept for good. Anything else is rechecked."""

    async def get_response(self, path, scope):
        r = await super().get_response(path, scope)
        versioned = b"v=" in scope.get("query_string", b"")
        if r.status_code in (200, 304):
            r.headers["Cache-Control"] = (
                "public, max-age=31536000, immutable" if versioned else "no-cache"
            )
        return r


@lru_cache(maxsize=32)
def _digest(path: Path, mtime_ns: int) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()[:10]


def asset(name: str) -> str:
    path = STATIC_DIR / name
    return f"/static/{name}?v={_digest(path, path.stat().st_mtime_ns)}"


app = FastAPI(lifespan=lifespan, title="Roon Web Interface")
app.mount("/static", CachedStaticFiles(directory=STATIC_DIR), name="static")
templates = Jinja2Templates(directory=BASE_DIR / "templates")
templates.env.globals["asset"] = asset


@app.exception_handler(CoreError)
async def core_error(request: Request, exc: CoreError):
    return JSONResponse({"detail": str(exc)}, status_code=exc.status)


# =============================== schemas =================================

class ConnectRequest(BaseModel):
    host: str
    port: int = DEFAULT_PORT


class ControlRequest(BaseModel):
    action: str  # play, pause, playpause, stop, previous, next


class VolumeRequest(BaseModel):
    value: int


class MuteRequest(BaseModel):
    mute: bool


class SeekRequest(BaseModel):
    seconds: int


class RepeatRequest(BaseModel):
    mode: str  # 'loop', 'loop_one', 'disabled'


class BoolRequest(BaseModel):
    on: bool


class GroupRequest(BaseModel):
    output_ids: list[str]


class TransferRequest(BaseModel):
    to_zone_id: str


class BrowseRequest(BaseModel):
    hierarchy: str = "browse"
    session_key: str = "default"
    item_key: Optional[str] = None
    zone_or_output_id: Optional[str] = None
    input: Optional[str] = None
    pop_all: bool = False
    pop_levels: Optional[int] = None
    refresh_list: bool = False


class LoadRequest(BaseModel):
    hierarchy: str = "browse"
    session_key: str = "default"
    offset: int = 0
    count: int = 100
    level: Optional[int] = None


# =============================== status / setup ===========================

@app.get("/api/status")
async def status():
    return {"connected": roon_manager.connected, "core": roon_manager.core_state}


@app.get("/api/discover")
async def discover():
    loop = asyncio.get_running_loop()
    servers = await loop.run_in_executor(None, roon_manager.discover_cores)
    return {"servers": [{"host": h, "port": p} for h, p in servers]}


@app.post("/api/connect")
async def connect(req: ConnectRequest):
    loop = asyncio.get_running_loop()
    ok = await loop.run_in_executor(None, roon_manager.connect, req.host, req.port)
    if not ok:
        raise HTTPException(
            502,
            "Could not connect. Check the address and port. If this is the first time, open Roon → Settings → Extensions, Enable 'Roon Web Interface', then retry.",
        )
    return {"connected": True}


# =============================== zones / outputs ==========================

@app.get("/api/zones")
async def zones():
    if not roon_manager.connected:
        raise HTTPException(503, "Not connected to Roon")
    return {
        "zones": [serialize_zone(z) for z in roon_manager.get_zones().values()],
        "outputs": [serialize_output(o) for o in roon_manager.get_outputs().values()],
    }


@app.get("/api/zones/{zone_id}/queue")
async def queue(zone_id: str):
    return {"items": [serialize_queue_item(i) for i in roon_manager.get_queue(zone_id)]}


# These wait for Roon's answer, so they are plain functions: FastAPI runs those
# in worker threads and the rest of the app stays responsive.

@app.post("/api/zones/{zone_id}/control")
def control(zone_id: str, req: ControlRequest):
    roon_manager.control(zone_id, req.action)
    return {"ok": True}


@app.post("/api/zones/{zone_id}/queue/{queue_item_id}/play")
def play_from_queue(zone_id: str, queue_item_id: int):
    roon_manager.play_from_queue(zone_id, queue_item_id)
    return {"ok": True}


@app.post("/api/zones/{zone_id}/seek")
def seek(zone_id: str, req: SeekRequest):
    roon_manager.seek(zone_id, req.seconds)
    return {"ok": True}


@app.post("/api/zones/{zone_id}/shuffle")
def shuffle(zone_id: str, req: BoolRequest):
    roon_manager.shuffle(zone_id, req.on)
    return {"ok": True}


@app.post("/api/zones/{zone_id}/repeat")
def repeat(zone_id: str, req: RepeatRequest):
    roon_manager.repeat(zone_id, req.mode)
    return {"ok": True}


@app.post("/api/zones/{zone_id}/transfer")
def transfer(zone_id: str, req: TransferRequest):
    roon_manager.transfer_zone(zone_id, req.to_zone_id)
    return {"ok": True}


@app.post("/api/outputs/{output_id}/volume")
def volume(output_id: str, req: VolumeRequest):
    roon_manager.set_volume(output_id, req.value)
    return {"ok": True}


@app.post("/api/outputs/{output_id}/mute")
def mute(output_id: str, req: MuteRequest):
    roon_manager.mute(output_id, req.mute)
    return {"ok": True}


@app.post("/api/group")
def group(req: GroupRequest):
    roon_manager.group_outputs(req.output_ids)
    return {"ok": True}


@app.post("/api/ungroup")
def ungroup(req: GroupRequest):
    roon_manager.ungroup_outputs(req.output_ids)
    return {"ok": True}


# =============================== browse ==================================

def _serialize_browse(b: Any) -> dict:
    if b is None:
        return {"is_error": True, "message": "Not connected"}
    if isinstance(b, dict):
        return b
    return {
        "action": getattr(b, "action", None),
        "list": _serialize_list(getattr(b, "list", None)),
        "item": getattr(b, "item", None),
        "message": getattr(b, "message", None),
        "is_error": getattr(b, "is_error", False),
    }


def _serialize_list(l: Any) -> Optional[dict]:
    if l is None:
        return None
    if isinstance(l, dict):
        return {**l, "title": plain(l.get("title")), "subtitle": plain(l.get("subtitle"))}
    return {
        "title": plain(getattr(l, "title", None)),
        "subtitle": plain(getattr(l, "subtitle", None)),
        "image_key": getattr(l, "image_key", None),
        "count": getattr(l, "count", None),
        "level": getattr(l, "level", None),
        "display_offset": getattr(l, "display_offset", None),
        "hint": getattr(l, "hint", None),
    }


def _serialize_load(l: Any) -> dict:
    if l is None:
        return {"items": [], "list": None, "offset": 0}
    items_raw = getattr(l, "items", None) if not isinstance(l, dict) else l.get("items")
    items_raw = items_raw or []
    items = []
    for it in items_raw:
        if isinstance(it, dict):
            items.append({
                "title": plain(it.get("title")),
                "subtitle": plain(it.get("subtitle")),
                "image_key": it.get("image_key"),
                "item_key": it.get("item_key"),
                "hint": it.get("hint"),
            })
        else:
            items.append({
                "title": plain(getattr(it, "title", None)),
                "subtitle": plain(getattr(it, "subtitle", None)),
                "image_key": getattr(it, "image_key", None),
                "item_key": getattr(it, "item_key", None),
                "hint": getattr(it, "hint", None),
            })
    return {
        "items": items,
        "list": _serialize_list(getattr(l, "list", None) if not isinstance(l, dict) else l.get("list")),
        "offset": getattr(l, "offset", 0) if not isinstance(l, dict) else l.get("offset", 0),
    }


@app.post("/api/browse")
async def browse(req: BrowseRequest):
    if not roon_manager.connected:
        raise HTTPException(503, "Not connected to Roon")
    loop = asyncio.get_running_loop()
    result = await loop.run_in_executor(
        None,
        lambda: roon_manager.browse(
            hierarchy=req.hierarchy,
            session_key=req.session_key,
            item_key=req.item_key,
            zone_or_output_id=req.zone_or_output_id,
            input_str=req.input,
            pop_all=req.pop_all,
            pop_levels=req.pop_levels,
            refresh_list=req.refresh_list,
        ),
    )
    return _serialize_browse(result)


@app.post("/api/browse/load")
async def browse_load(req: LoadRequest):
    if not roon_manager.connected:
        raise HTTPException(503, "Not connected to Roon")
    loop = asyncio.get_running_loop()
    result = await loop.run_in_executor(
        None,
        lambda: roon_manager.load(
            hierarchy=req.hierarchy,
            session_key=req.session_key,
            offset=req.offset,
            count=req.count,
            level=req.level,
        ),
    )
    return _serialize_load(result)


# =============================== image proxy =============================

@app.get("/api/image/{image_key}")
async def image(
    image_key: str,
    width: int = Query(400, ge=1, le=2000),
    height: int = Query(400, ge=1, le=2000),
):
    failed = {"Cache-Control": "no-store"}
    url = roon_manager.image_url(image_key, width=width, height=height)
    try:
        data = await images.get(image_key, width, height, url)
    except ImageError as e:
        raise HTTPException(404 if e.status == 404 else 502, "Image unavailable", failed)
    except httpx.HTTPError as e:
        raise HTTPException(502, f"Image fetch failed: {e}", failed)
    if not data:
        raise HTTPException(503, "Not connected to Roon", failed)
    # A key always means the same picture, so browsers can keep it.
    return Response(
        content=data,
        media_type=media_type(data),
        headers={"Cache-Control": "public, max-age=2592000, immutable"},
    )


# =============================== websocket ===============================

class WSManager:
    def __init__(self) -> None:
        self.clients: set[WebSocket] = set()

    async def add(self, ws: WebSocket) -> None:
        self.clients.add(ws)

    def remove(self, ws: WebSocket) -> None:
        self.clients.discard(ws)

    async def broadcast(self, message: dict) -> None:
        dead: list[WebSocket] = []
        for ws in list(self.clients):
            try:
                await ws.send_json(message)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.clients.discard(ws)


ws_manager = WSManager()


async def _push(payload: dict) -> None:
    await ws_manager.broadcast(payload)


roon_manager.add_listener(_push)


@app.websocket("/ws")
async def websocket_endpoint(ws: WebSocket):
    await ws.accept()
    await ws_manager.add(ws)
    try:
        # initial snapshot
        await ws.send_json({
            "type": "init",
            "core": roon_manager.core_state,
            "zones": [serialize_zone(z) for z in roon_manager.get_zones().values()],
            "outputs": [serialize_output(o) for o in roon_manager.get_outputs().values()],
        })
        while True:
            msg = await ws.receive_text()
            # We don't expect commands over WS — REST handles that. Ignore but stay alive.
            if msg == "ping":
                await ws.send_json({"type": "pong"})
    except WebSocketDisconnect:
        pass
    except Exception:
        log.exception("websocket error")
    finally:
        ws_manager.remove(ws)


# =============================== index ===================================

@app.get("/", response_class=HTMLResponse)
async def index(request: Request):
    return templates.TemplateResponse(request, "index.html", headers={"Cache-Control": "no-cache"})

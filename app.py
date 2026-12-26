"""FastAPI application exposing Roon over HTTP + WebSocket.

Run:
    uvicorn app:app --host 0.0.0.0 --port 8000 --reload
"""

from __future__ import annotations

import asyncio
import logging
from contextlib import asynccontextmanager
from typing import Any, Optional

import httpx
from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import HTMLResponse, Response
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from pydantic import BaseModel

from roon_manager import (
    roon_manager,
    serialize_output,
    serialize_queue_item,
    serialize_zone,
)

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
log = logging.getLogger("roon-web")


@asynccontextmanager
async def lifespan(app: FastAPI):
    loop = asyncio.get_running_loop()
    roon_manager.attach_loop(loop)
    # Try auto-connect in the background — don't block startup if Core isn't reachable.
    asyncio.create_task(_background_autoconnect())
    yield


async def _background_autoconnect():
    try:
        loop = asyncio.get_running_loop()
        ok = await loop.run_in_executor(None, roon_manager.auto_connect)
        log.info("Auto-connect result: %s", ok)
    except Exception:
        log.exception("auto-connect failed")


app = FastAPI(lifespan=lifespan, title="Roon Web Interface")
app.mount("/static", StaticFiles(directory="static"), name="static")
templates = Jinja2Templates(directory="templates")


# =============================== schemas =================================

class ConnectRequest(BaseModel):
    host: str
    port: int = 9100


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
    return {"connected": roon_manager.connected}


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
            "Could not connect. If this is the first time, open Roon → Settings → Extensions and Enable 'Roon Web Interface', then retry.",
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


@app.post("/api/zones/{zone_id}/control")
async def control(zone_id: str, req: ControlRequest):
    roon_manager.control(zone_id, req.action)
    return {"ok": True}


@app.post("/api/zones/{zone_id}/seek")
async def seek(zone_id: str, req: SeekRequest):
    roon_manager.seek(zone_id, req.seconds)
    return {"ok": True}


@app.post("/api/zones/{zone_id}/shuffle")
async def shuffle(zone_id: str, req: BoolRequest):
    roon_manager.shuffle(zone_id, req.on)
    return {"ok": True}


@app.post("/api/zones/{zone_id}/repeat")
async def repeat(zone_id: str, req: RepeatRequest):
    roon_manager.repeat(zone_id, req.mode)
    return {"ok": True}


@app.post("/api/zones/{zone_id}/transfer")
async def transfer(zone_id: str, req: TransferRequest):
    roon_manager.transfer_zone(zone_id, req.to_zone_id)
    return {"ok": True}


@app.post("/api/outputs/{output_id}/volume")
async def volume(output_id: str, req: VolumeRequest):
    roon_manager.set_volume(output_id, req.value)
    return {"ok": True}


@app.post("/api/outputs/{output_id}/mute")
async def mute(output_id: str, req: MuteRequest):
    roon_manager.mute(output_id, req.mute)
    return {"ok": True}


@app.post("/api/group")
async def group(req: GroupRequest):
    roon_manager.group_outputs(req.output_ids)
    return {"ok": True}


@app.post("/api/ungroup")
async def ungroup(req: GroupRequest):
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
        return l
    return {
        "title": getattr(l, "title", None),
        "subtitle": getattr(l, "subtitle", None),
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
                "title": it.get("title"),
                "subtitle": it.get("subtitle"),
                "image_key": it.get("image_key"),
                "item_key": it.get("item_key"),
                "hint": it.get("hint"),
            })
        else:
            items.append({
                "title": getattr(it, "title", None),
                "subtitle": getattr(it, "subtitle", None),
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
async def image(image_key: str, width: int = 400, height: int = 400):
    if not roon_manager.connected:
        raise HTTPException(503, "Not connected to Roon")
    url = roon_manager.image_url(image_key, width=width, height=height)
    if not url:
        raise HTTPException(404, "Image unavailable")
    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            r = await client.get(url)
            return Response(
                content=r.content,
                media_type=r.headers.get("content-type", "image/jpeg"),
                headers={"Cache-Control": "public, max-age=86400"},
            )
    except Exception as e:
        raise HTTPException(502, f"Image fetch failed: {e}")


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
            "connected": roon_manager.connected,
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
    return templates.TemplateResponse(request, "index.html")

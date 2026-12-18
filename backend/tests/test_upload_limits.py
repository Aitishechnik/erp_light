"""Лимит тела загрузки срабатывает до multipart-разбора."""

from fastapi.testclient import TestClient
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from app.upload_limits import UploadBodyLimitMiddleware


async def _ok(request: Request) -> JSONResponse:
    await request.body()
    return JSONResponse({"ok": True})


def _client(limit: int) -> TestClient:
    app = Starlette(routes=[Route("/api/v1/imports/test", _ok, methods=["POST"])])
    app.add_middleware(UploadBodyLimitMiddleware, limit=limit)
    return TestClient(app)


def test_upload_body_over_limit_returns_413() -> None:
    with _client(10) as client:
        response = client.post("/api/v1/imports/test", content=b"x" * 11)
    assert response.status_code == 413
    assert "10" in response.json()["detail"]


def test_upload_body_at_limit_passes() -> None:
    with _client(10) as client:
        response = client.post("/api/v1/imports/test", content=b"x" * 10)
    assert response.status_code == 200

"""Ограничение тела загрузок до multipart-разбора.

FastAPI читает файл через Starlette в spool-файл, но без лимита запрос может
занять диск/память ещё до проверки размера в сервисе. Middleware проверяет
Content-Length и считает поток, поэтому обрыв по лимиту происходит до
обработчика. Пути перечислены явно: обычные JSON-запросы не ограничиваем.
"""

from __future__ import annotations

import re

from starlette.types import ASGIApp, Message, Receive, Scope, Send

MAX_UPLOAD_BYTES = 10 * 1024 * 1024
MAX_REQUEST_BYTES = MAX_UPLOAD_BYTES + 1024 * 1024

UPLOAD_PATHS = re.compile(
    r"^/api/v1/(?:"
    r"imports/[^/]+|"
    r"batches/[^/]+/import-items|"
    r"tasks/[^/]+/reports/[^/]+/files"
    r")$"
)


class _BodyTooLarge(Exception):
    pass


class UploadBodyLimitMiddleware:
    """ASGI-посредник: 413, если тело загрузки больше допустимого."""

    def __init__(self, app: ASGIApp, *, limit: int = MAX_REQUEST_BYTES) -> None:
        self.app = app
        self.limit = limit

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or not UPLOAD_PATHS.match(scope.get("path", "")):
            await self.app(scope, receive, send)
            return
        headers = {key.lower(): value for key, value in scope.get("headers", [])}
        raw_length = headers.get(b"content-length")
        if raw_length:
            try:
                length = int(raw_length)
            except ValueError:
                length = 0
            if length > self.limit:
                await _send_413(send)
                return

        received = 0
        started = False

        async def limited_receive() -> Message:
            nonlocal received
            message = await receive()
            if message["type"] == "http.request":
                received += len(message.get("body", b""))
                if received > self.limit:
                    raise _BodyTooLarge
            return message

        async def tracking_send(message: Message) -> None:
            nonlocal started
            if message["type"] == "http.response.start":
                started = True
            await send(message)

        try:
            await self.app(scope, limited_receive, tracking_send)
        except _BodyTooLarge:
            if started:
                raise
            await _send_413(send)


async def _send_413(send: Send) -> None:
    body = '{"detail":"Файл больше 10 МБ"}'.encode()
    await send(
        {
            "type": "http.response.start",
            "status": 413,
            "headers": [
                (b"content-type", b"application/json"),
                (b"content-length", str(len(body)).encode()),
                (b"connection", b"close"),
            ],
        }
    )
    await send({"type": "http.response.body", "body": body})

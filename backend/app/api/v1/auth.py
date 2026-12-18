"""Вход, выход и текущий пользователь."""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, Request, Response, status
from sqlalchemy.orm import Session

from app.api.deps import CurrentUser, DbSession
from app.config import get_settings
from app.models.auth import User
from app.permissions import Rights
from app.schemas.auth import BlockRightsOut, LoginIn, UserOut, user_out
from app.services import access_service, login_guard
from app.services.auth import (
    SESSION_COOKIE,
    authenticate,
    create_session,
    delete_session,
)

router = APIRouter(tags=["auth"])


def _out(db: Session, user: User) -> UserOut:
    """Пользователь вместе с правами: по ним интерфейс строит меню и кнопки."""
    profile = access_service.profile(db, user)
    return user_out(
        user,
        permissions={
            block: BlockRightsOut(actions=sorted(rights.actions), scope=rights.scope)
            for block, rights in profile.items()
        },
    )


@router.post("/auth/login", response_model=UserOut)
def login(payload: LoginIn, request: Request, response: Response, db: DbSession) -> UserOut:
    """Вход по логину и паролю; ставит cookie сессии."""
    settings = get_settings()
    client_ip = _client_ip(request)
    # Попытка резервируется в БД до проверки пароля: иначе пачка параллельных
    # запросов успевает пройти чтение счётчика до записи первого отказа.
    retry_after = login_guard.reserve_attempt(db, client_ip, payload.login)
    if retry_after:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=f"Слишком много неудачных попыток. Повторите через {retry_after} с",
            headers={"Retry-After": str(retry_after)},
        )
    user = authenticate(db, payload.login, payload.password)
    if user is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED, detail="Неверный логин или пароль"
        )
    login_guard.reset(db, client_ip, payload.login)
    ttl_days = settings.session_ttl_days
    token = create_session(db, user, ttl_days=ttl_days)
    response.set_cookie(
        SESSION_COOKIE,
        token,
        max_age=ttl_days * 24 * 3600,
        httponly=True,
        secure=settings.session_cookie_secure,
        samesite="lax",
        path="/",
    )
    return _out(db, user)


@router.post("/auth/logout", status_code=status.HTTP_204_NO_CONTENT, response_class=Response)
def logout(request: Request, db: DbSession) -> Response:
    """Выход: удаляет сессию и cookie."""
    token = request.cookies.get(SESSION_COOKIE)
    if token:
        delete_session(db, token)
    response = Response(status_code=status.HTTP_204_NO_CONTENT)
    response.delete_cookie(
        SESSION_COOKIE,
        path="/",
        secure=get_settings().session_cookie_secure,
        httponly=True,
        samesite="lax",
    )
    return response


@router.get("/auth/me", response_model=UserOut)
def me(user: CurrentUser, db: DbSession) -> UserOut:
    """Кто сейчас вошёл, и что ему разрешено."""
    profile: dict[str, Rights] = getattr(user, "access_profile", {})
    return user_out(
        user,
        permissions={
            block: BlockRightsOut(actions=sorted(rights.actions), scope=rights.scope)
            for block, rights in profile.items()
        },
    )


def _client_ip(request: Request) -> str:
    """Адрес клиента за edge: сначала доверенный X-Forwarded-For, иначе peer."""
    forwarded = request.headers.get("x-forwarded-for", "").split(",", 1)[0].strip()
    if forwarded:
        return forwarded
    if request.client is not None:
        return request.client.host
    return "unknown"

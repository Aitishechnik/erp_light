"""Вход, роли и закрытость данных."""

from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.config import Settings
from app.models.auth import AuthSession, LoginThrottle, User
from app.services import login_guard
from app.services.auth import hash_password, token_hash, verify_password
from tests.conftest import DEMO_PASSWORD


def test_login_returns_role(client: TestClient, login, logout) -> None:
    logout()
    assert client.get("/api/v1/auth/me").status_code == 401

    login("commercial")
    me = client.get("/api/v1/auth/me")
    assert me.status_code == 200
    body = me.json()
    assert body["login"] == "commercial"
    assert body["role"] == "commercial_director"
    assert body["role_title"] == "Коммерческий директор"


def test_wrong_password_is_rejected(client: TestClient, logout) -> None:
    logout()
    response = client.post("/api/v1/auth/login", json={"login": "sales", "password": "не тот"})
    assert response.status_code == 401


def test_login_throttle_is_not_bypassed_by_query_string(client: TestClient, logout) -> None:
    logout()
    for _ in range(5):
        response = client.post(
            "/api/v1/auth/login?x=1", json={"login": "sales", "password": "не тот"}
        )
        assert response.status_code == 401
    blocked = client.post("/api/v1/auth/login?x=1", json={"login": "sales", "password": "не тот"})
    assert blocked.status_code == 429
    assert blocked.headers.get("retry-after")
    # Даже верный пароль не обходит активный backoff.
    blocked_correct = client.post(
        "/api/v1/auth/login?x=1", json={"login": "sales", "password": DEMO_PASSWORD}
    )
    assert blocked_correct.status_code == 429


def test_successful_login_after_few_failures_resets_guard(
    client: TestClient, logout, db_session: Session
) -> None:
    logout()
    for _ in range(login_guard.MAX_FAILURES - 1):
        failed = client.post(
            "/api/v1/auth/login?x=1", json={"login": "sales", "password": "не тот"}
        )
        assert failed.status_code == 401

    ok = client.post("/api/v1/auth/login?x=1", json={"login": "sales", "password": DEMO_PASSWORD})
    assert ok.status_code == 200, ok.text
    assert db_session.scalars(select(LoginThrottle)).all() == []

    # Новый неуспешный вход после успешного начинается с чистого счётчика.
    failed_again = client.post("/api/v1/auth/login", json={"login": "sales", "password": "не тот"})
    assert failed_again.status_code == 401
    rows = db_session.scalars(select(LoginThrottle)).all()
    assert [row.failures for row in rows] == [1]


def test_logout_removes_cookie_header(client: TestClient, logout) -> None:
    response = client.post("/api/v1/auth/logout")
    assert response.status_code == 204
    cookie = response.headers.get("set-cookie", "")
    assert "erp_lite_session=" in cookie
    assert "Max-Age=0" in cookie


def test_secure_cookie_flag_is_configurable(client: TestClient, login, monkeypatch) -> None:
    from app.api.v1 import auth as auth_api

    monkeypatch.setattr(auth_api, "get_settings", lambda: Settings(session_cookie_secure=True))
    login("sales")
    # Повторный вход тем же клиентом: заголовок Set-Cookie должен нести Secure.
    response = client.post("/api/v1/auth/login", json={"login": "sales", "password": DEMO_PASSWORD})
    assert response.status_code == 200
    assert "Secure" in response.headers.get("set-cookie", "")


def test_self_password_change_revokes_other_sessions_but_keeps_current(
    client: TestClient, login, db_session: Session
) -> None:
    login("admin")
    admin = db_session.execute(select(User).where(User.login == "admin")).scalars().one()
    other_token = "other-session-token"
    db_session.add(
        AuthSession(
            user_id=admin.id,
            token_hash=token_hash(other_token),
            expires_at=admin.created_at.replace(year=admin.created_at.year + 1),
        )
    )
    db_session.commit()

    changed = client.post(
        f"/api/v1/admin/users/{admin.id}/password",
        json={"password": "Новый-пароль-1"},
    )
    assert changed.status_code == 200, changed.text
    # Текущая сессия администратора жива, чужая — отозвана.
    assert client.get("/api/v1/auth/me").status_code == 200
    db_session.expire_all()
    assert (
        db_session.execute(
            select(AuthSession).where(AuthSession.token_hash == token_hash(other_token))
        ).scalar_one_or_none()
        is None
    )


def test_data_requires_login(client: TestClient, logout) -> None:
    logout()
    for path in ("/api/v1/stock", "/api/v1/batches", "/api/v1/products", "/api/v1/sales-plans"):
        assert client.get(path).status_code == 401, path


def test_logout_closes_access(client: TestClient, logout) -> None:
    assert client.get("/api/v1/stock").status_code == 200
    logout()
    assert client.get("/api/v1/stock").status_code == 401


def test_sales_plans_are_visible_to_purchase_roles(client: TestClient, login) -> None:
    login("purchase")
    assert client.get("/api/v1/sales-plans").status_code == 200
    login("import")
    assert client.get("/api/v1/sales-plans").status_code == 200


def test_password_hash_roundtrip() -> None:
    stored = hash_password("секрет")
    assert "секрет" not in stored
    assert verify_password("секрет", stored)
    assert not verify_password("другой", stored)
    assert not verify_password("любой", "мусор")

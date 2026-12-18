"""Пользователи и сессии входа.

Минимальный вход нужен цепочкам согласования: без автора перехода «утверждено»
ничего не значит. Пароли хранятся только в виде pbkdf2-хеша с солью.
"""

from __future__ import annotations

import uuid
from datetime import datetime

from sqlalchemy import (
    Boolean,
    CheckConstraint,
    DateTime,
    ForeignKey,
    Integer,
    String,
    Uuid,
    false,
    func,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.db import Base

# Шесть бизнес-ролей erp_lite и отдельная роль администратора.
ROLE_SALES_MANAGER = "sales_manager"
ROLE_SALES_ASSISTANT = "sales_assistant"
ROLE_COMMERCIAL_DIRECTOR = "commercial_director"
ROLE_PURCHASE_DIRECTOR = "purchase_director"
ROLE_IMPORT_MANAGER = "import_manager"
ROLE_EXECUTIVE_DIRECTOR = "executive_director"
ROLE_ADMIN = "admin"

# Уровни, которые админ раздаёт сотрудникам. Админа здесь нет: он один, заводится
# установочной командой и из интерфейса не редактируется.
ROLES = (
    ROLE_SALES_MANAGER,
    ROLE_SALES_ASSISTANT,
    ROLE_COMMERCIAL_DIRECTOR,
    ROLE_PURCHASE_DIRECTOR,
    ROLE_IMPORT_MANAGER,
    ROLE_EXECUTIVE_DIRECTOR,
)

ALL_ROLES = (*ROLES, ROLE_ADMIN)

ROLE_TITLES = {
    ROLE_SALES_MANAGER: "Менеджер по продажам",
    ROLE_SALES_ASSISTANT: "Ассистент отдела продаж",
    ROLE_COMMERCIAL_DIRECTOR: "Коммерческий директор",
    ROLE_PURCHASE_DIRECTOR: "Директор по закупкам",
    ROLE_IMPORT_MANAGER: "Менеджер по закупкам (импорт)",
    ROLE_EXECUTIVE_DIRECTOR: "Исполнительный директор",
    ROLE_ADMIN: "Администратор",
}

# Администратор — единственная учётная запись с полным доступом ко всем данным.
ADMIN_ROLES = (ROLE_ADMIN,)


class User(Base):
    """Сотрудник с одной ролью."""

    __tablename__ = "users"
    __table_args__ = (
        CheckConstraint(
            "role IN ('sales_manager', 'sales_assistant', 'commercial_director', "
            "'purchase_director', 'import_manager', 'executive_director', 'admin')",
            name="user_role",
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    login: Mapped[str] = mapped_column(String(64), unique=True, nullable=False, index=True)
    full_name: Mapped[str] = mapped_column(String(255), nullable=False)
    role: Mapped[str] = mapped_column(String(32), nullable=False, index=True)
    password_hash: Mapped[str] = mapped_column(String(255), nullable=False)
    is_active: Mapped[bool] = mapped_column(nullable=False, default=True)
    # «Активный менеджер»: ведёт своих клиентов и планы независимо от должности.
    # Должность задаёт права руководителя, этот признак — только личные продажи.
    is_manager: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=false()
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )

    sessions: Mapped[list[AuthSession]] = relationship(
        back_populates="user", cascade="all, delete-orphan"
    )


def is_admin(user: User) -> bool:
    """Функции администратора: полный доступ к загрузкам 1С и правке данных."""
    return user.role in ADMIN_ROLES


class AuthSession(Base):
    """Сессия входа: в cookie уходит токен, в базе лежит только его хеш."""

    __tablename__ = "auth_sessions"

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    user_id: Mapped[uuid.UUID] = mapped_column(
        Uuid, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    token_hash: Mapped[str] = mapped_column(String(64), unique=True, nullable=False, index=True)
    expires_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, index=True
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )

    user: Mapped[User] = relationship(back_populates="sessions", lazy="joined")


class LoginThrottle(Base):
    """Счётчик неудачных входов по паре «адрес + логин».

    Без таблицы ограничение жило бы только в памяти процесса и обходилось
    перезапуском/вторым worker'ом. Ключ — sha256 от IP и логина, сам IP не
    храним: для блокировки достаточно хеша.
    """

    __tablename__ = "auth_login_limits"
    __table_args__ = (
        CheckConstraint("failures >= 0", name="auth_login_limit_failures_nonnegative"),
    )

    key: Mapped[str] = mapped_column(String(64), primary_key=True)
    failures: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    first_failed_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    last_failed_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    locked_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)

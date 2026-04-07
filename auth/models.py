"""
auth/models.py
用户数据模型（SQLite + SQLAlchemy ORM）

表结构:
  users        — 用户账户
  api_keys     — API Key（用于程序接入，非必须）

套餐 plan 字段:
  "free"  — 免费，每月 500 分钟
  "pro"   — 专业，每月无限制，¥99/月
  "team"  — 团队，5 席位，¥499/月
"""

import os
import uuid
import hashlib
import secrets
from datetime import datetime, timezone
from typing import Optional

from sqlalchemy import (
    create_engine, Column, String, Integer,
    DateTime, Boolean, Text, ForeignKey, UniqueConstraint
)
from sqlalchemy.orm import declarative_base, sessionmaker, relationship

# ────────────────────────────────────────────────────────────────
# 数据库连接
# ────────────────────────────────────────────────────────────────
DB_PATH = os.environ.get("DB_PATH", "data/app.db")
os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)

engine = create_engine(
    f"sqlite:///{DB_PATH}",
    connect_args={"check_same_thread": False},  # SQLite 多线程需要
)
SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)
Base = declarative_base()


# ────────────────────────────────────────────────────────────────
# 套餐配置（minutes_per_month = None 表示无限制）
#
# 成本估算（基于 Gemini 2.5 Flash 付费 API）：
#   音频 token: ~32 tokens/s, 双向翻译 2 通道
#   API 成本: ~¥0.10/分钟, 综合成本(含服务器): ~¥0.15/分钟
# ────────────────────────────────────────────────────────────────
PLANS = {
    "free": {
        "name": "免费版",
        "minutes_per_month": 5,        # 每月 5 分钟试用，体验核心功能
        "max_seats": 1,
        "price_monthly": 0,
        "features": ["6 种语言对", "5 分钟/月 通话翻译（试用）", "基础词典"],
    },
    "pro": {
        "name": "专业版",
        "minutes_per_month": 300,      # 每月 300 分钟 (5 小时), 毛利率 55%
        "max_seats": 1,
        "price_monthly": 99,
        "features": ["全部语言对", "300 分钟/月 通话翻译", "外贸词典", "历史记录导出"],
    },
    "team": {
        "name": "团队版",
        "minutes_per_month": 1500,     # 每月 1500 分钟 (25 小时), 毛利率 55%
        "max_seats": 5,
        "price_monthly": 499,
        "features": ["5 个席位", "1500 分钟/月 通话翻译", "企业词库", "API 接入", "专属客服"],
    },
}


# ────────────────────────────────────────────────────────────────
# User 模型
# ────────────────────────────────────────────────────────────────
class User(Base):
    __tablename__ = "users"
    __table_args__ = (
        # 同一第三方平台 + 用户 ID 唯一
        UniqueConstraint("auth_provider", "provider_id", name="uq_provider_user"),
    )

    id            = Column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    # NOTE: email 和 password_hash 改为 nullable，支持手机号/第三方登录
    email         = Column(String(255), unique=True, nullable=True, index=True)
    password_hash = Column(String(128), nullable=True)
    name          = Column(String(100), nullable=True)
    avatar_url    = Column(String(500), nullable=True)
    plan          = Column(String(20), default="free", nullable=False)
    is_active     = Column(Boolean, default=True)
    is_verified   = Column(Boolean, default=False)

    # ── 第三方登录 ──
    # auth_provider: "email" | "google" | "wechat" | "phone"
    auth_provider = Column(String(20), default="email", nullable=False)
    # provider_id: Google sub / 微信 openid / 手机号
    provider_id   = Column(String(255), nullable=True, index=True)
    # 手机号（手机登录时也存到此字段，方便查询）
    phone         = Column(String(20), unique=True, nullable=True, index=True)

    # Stripe 相关
    stripe_customer_id    = Column(String(100), nullable=True)
    stripe_subscription_id = Column(String(100), nullable=True)

    # 套餐到期时间（None = 永久 / 免费版不使用）
    plan_expires_at = Column(DateTime, nullable=True)

    created_at = Column(DateTime, default=lambda: datetime.now(timezone.utc))
    updated_at = Column(DateTime,
                        default=lambda: datetime.now(timezone.utc),
                        onupdate=lambda: datetime.now(timezone.utc))

    api_keys = relationship("ApiKey", back_populates="user", cascade="all, delete-orphan")
    usage_records = relationship("UsageRecord", back_populates="user", cascade="all, delete-orphan")


# ────────────────────────────────────────────────────────────────
# ApiKey 模型（供 B2B 程序接入）
# ────────────────────────────────────────────────────────────────
class ApiKey(Base):
    __tablename__ = "api_keys"

    id         = Column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    user_id    = Column(String(36), ForeignKey("users.id"), nullable=False)
    key_prefix = Column(String(10), nullable=False)          # 前8位，用于展示
    key_hash   = Column(String(128), nullable=False)         # 完整 hash，用于验证
    name       = Column(String(100), default="Default Key")
    is_active  = Column(Boolean, default=True)
    created_at = Column(DateTime, default=lambda: datetime.now(timezone.utc))
    last_used  = Column(DateTime, nullable=True)

    user = relationship("User", back_populates="api_keys")


# ────────────────────────────────────────────────────────────────
# UsageRecord 模型（每次翻译会话记录）
# ────────────────────────────────────────────────────────────────
class UsageRecord(Base):
    __tablename__ = "usage_records"

    id           = Column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    user_id      = Column(String(36), ForeignKey("users.id"), nullable=False)
    direction    = Column(String(10))    # "outbound" | "inbound"
    chars        = Column(Integer, default=0)   # 原文字符数
    engine       = Column(String(20))   # "gemini" | "deepseek" | "google"
    latency_ms   = Column(Integer, default=0)
    created_at   = Column(DateTime, default=lambda: datetime.now(timezone.utc))

    user = relationship("User", back_populates="usage_records")


# ────────────────────────────────────────────────────────────────
# 辅助函数
# ────────────────────────────────────────────────────────────────
def hash_password(password: str) -> str:
    """PBKDF2 密码哈希（salt 自动嵌入哈希字符串）"""
    salt = secrets.token_hex(16)
    h = hashlib.pbkdf2_hmac("sha256", password.encode(), salt.encode(), 260_000)
    return f"{salt}:{h.hex()}"


def verify_password(password: str, password_hash: str) -> bool:
    """验证密码"""
    try:
        salt, h = password_hash.split(":", 1)
        new_h = hashlib.pbkdf2_hmac("sha256", password.encode(), salt.encode(), 260_000)
        return secrets.compare_digest(new_h.hex(), h)
    except Exception:
        return False


def generate_api_key() -> tuple[str, str, str]:
    """
    生成 API Key。
    Returns: (plain_key, prefix, key_hash)
      plain_key: sk-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx（只显示一次）
      prefix:    sk-xxxxxx（展示用）
      key_hash:  用于数据库存储和验证
    """
    raw = secrets.token_urlsafe(32)
    plain_key = f"sk-{raw}"
    prefix = plain_key[:10]
    key_hash = hashlib.sha256(plain_key.encode()).hexdigest()
    return plain_key, prefix, key_hash


def verify_api_key(plain_key: str, key_hash: str) -> bool:
    """验证 API Key"""
    return secrets.compare_digest(
        hashlib.sha256(plain_key.encode()).hexdigest(),
        key_hash
    )


def init_db():
    """创建所有表（首次运行调用）"""
    Base.metadata.create_all(bind=engine)


def get_db():
    """FastAPI Depends 依赖注入，生成 DB Session"""
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()

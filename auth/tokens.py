"""
auth/tokens.py
JWT Token 生成与验证

套餐等级:
  free  — 免费，每月 500 分钟
  pro   — 专业，每月无限制
  team  — 团队，5 席位

Token 结构:
  {
    "sub": "user_id",
    "plan": "free|pro|team",
    "seats": 1,
    "iat": ...,
    "exp": ...   # 访问 Token 30 天有效
  }
"""

import os
import time
import secrets
from datetime import datetime, timedelta, timezone
from typing import Optional

import jwt

# 从环境变量读取密钥，部署时通过 .env 文件设置
JWT_SECRET = os.environ.get("JWT_SECRET", "change-me-in-production-" + secrets.token_hex(16))
JWT_ALGORITHM = "HS256"
ACCESS_TOKEN_EXPIRE_DAYS = 30
WS_TOKEN_EXPIRE_SECONDS  = 3600  # WebSocket 短期 Token，1 小时


class TokenError(Exception):
    pass


def create_access_token(user_id: str, plan: str = "free", seats: int = 1) -> str:
    """
    创建 JWT 访问 Token（长期，30 天）
    用于 HTTP API 认证和换取 WS Token
    """
    now = datetime.now(timezone.utc)
    payload = {
        "sub":   user_id,
        "plan":  plan,
        "seats": seats,
        "iat":   now,
        "exp":   now + timedelta(days=ACCESS_TOKEN_EXPIRE_DAYS),
        "type":  "access",
    }
    return jwt.encode(payload, JWT_SECRET, algorithm=JWT_ALGORITHM)


def create_ws_token(user_id: str, plan: str = "free") -> str:
    """
    创建短期 WebSocket Token（1 小时）
    用于 WebSocket 连接鉴权（避免在 WS URL 里暴露长期 Token）

    流程:
      1. 客户端用 access_token 调用 POST /ws-token
      2. 服务端返回 ws_token（1 小时有效）
      3. 客户端用 ws://server/ws/{ws_token} 建立连接
    """
    now = datetime.now(timezone.utc)
    payload = {
        "sub":  user_id,
        "plan": plan,
        "iat":  now,
        "exp":  now + timedelta(seconds=WS_TOKEN_EXPIRE_SECONDS),
        "type": "ws",
    }
    return jwt.encode(payload, JWT_SECRET, algorithm=JWT_ALGORITHM)


def verify_token(token: str, expected_type: str = "access") -> dict:
    """
    验证 JWT Token，返回 payload。
    Raises: TokenError if invalid/expired/wrong type
    """
    try:
        payload = jwt.decode(token, JWT_SECRET, algorithms=[JWT_ALGORITHM])
    except jwt.ExpiredSignatureError:
        raise TokenError("Token 已过期，请重新登录")
    except jwt.InvalidTokenError as e:
        raise TokenError(f"Token 无效: {e}")

    if payload.get("type") != expected_type:
        raise TokenError(f"Token 类型错误（需要 {expected_type}，收到 {payload.get('type')}）")

    return payload


def extract_user_id(token: str, token_type: str = "access") -> str:
    """从 Token 中提取 user_id（sub 字段）"""
    return verify_token(token, token_type)["sub"]

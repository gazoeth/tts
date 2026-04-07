"""
auth/oauth.py
第三方登录：Google OAuth / 微信登录 / 手机验证码

三种登录方式均返回统一结构:
    { "user": User, "is_new": bool }

配置（config.yaml 或环境变量）:
    google:
        client_id: "xxx.apps.googleusercontent.com"
    wechat:
        app_id: "wxXXXXXX"
        app_secret: "xxxxx"
    sms:
        provider: "aliyun"       # aliyun | twilio
        aliyun_access_key: ""
        aliyun_access_secret: ""
        aliyun_sign_name: ""
        aliyun_template_code: ""
"""

import os
import time
import random
import hashlib
import secrets
import threading
from typing import Optional

import aiohttp

from auth.models import SessionLocal, User


# ────────────────────────────────────────────────────────────────
# 验证码缓存（内存，带 TTL）
# FIXME: 生产环境应该用 Redis 替代
# ────────────────────────────────────────────────────────────────
_sms_codes: dict[str, tuple[str, float]] = {}   # { phone: (code, expire_ts) }
_sms_lock = threading.Lock()
SMS_CODE_TTL = 300   # 5 分钟有效
SMS_CODE_LEN = 6


def _generate_sms_code() -> str:
    return "".join([str(random.randint(0, 9)) for _ in range(SMS_CODE_LEN)])


def _store_sms_code(phone: str, code: str):
    with _sms_lock:
        _sms_codes[phone] = (code, time.time() + SMS_CODE_TTL)


def _verify_sms_code(phone: str, code: str) -> bool:
    with _sms_lock:
        entry = _sms_codes.get(phone)
        if not entry:
            return False
        stored_code, expire_ts = entry
        if time.time() > expire_ts:
            del _sms_codes[phone]
            return False
        if stored_code == code:
            del _sms_codes[phone]
            return True
        return False


# ────────────────────────────────────────────────────────────────
# Google OAuth — 用 id_token 验证
# ────────────────────────────────────────────────────────────────

async def verify_google_token(access_token: str, client_id: str) -> dict:
    """
    用 Google tokeninfo 和 userinfo 端点验证 access_token

    Returns:
        { "sub": google_user_id, "email": ..., "name": ..., "picture": ... }
    Raises:
        ValueError if token is invalid
    """
    # NOTE: Chrome Extension 颁发的 access_token 其 tokeninfo aud 字段格式与
    # 普通 Web OAuth 不同，不强制比对 client_id，只验证 token 本身有效性
    tokeninfo_url = f"https://oauth2.googleapis.com/tokeninfo?access_token={access_token}"
    async with aiohttp.ClientSession() as session:
        async with session.get(tokeninfo_url) as resp:
            if resp.status != 200:
                raise ValueError("Google token 无效或已过期")
            data = await resp.json()

    # 检查 token 是否已过期
    if data.get("error"):
        raise ValueError(f"Google token 错误: {data.get('error_description', data['error'])}")

    # 宽松验证：确认 token 所属 client 是本应用的扩展
    # Chrome Extension token 的 issued_to 通常是数字 client_id 前缀，允许前缀匹配
    issued_to = data.get("aud") or data.get("issued_to", "")
    numeric_id = client_id.split("-")[0]  # "161917259516-xxx..." → "161917259516"
    if issued_to and numeric_id and not (
        issued_to == client_id or issued_to.startswith(numeric_id)
    ):
        raise ValueError("Google token client_id 不匹配，疑似伪造")

    # 获取用户公开档案 (姓名/头像)
    userinfo_url = "https://www.googleapis.com/oauth2/v3/userinfo"
    async with aiohttp.ClientSession() as session:
        headers = {"Authorization": f"Bearer {access_token}"}
        async with session.get(userinfo_url, headers=headers) as resp:
            if resp.status != 200:
                raise ValueError("获取 Google 用户基础信息失败")
            userinfo = await resp.json()

    return {
        "sub":     userinfo.get("sub", data.get("user_id", data.get("sub", ""))),
        "email":   userinfo.get("email", data.get("email", "")),
        "name":    userinfo.get("name", ""),
        "picture": userinfo.get("picture", ""),
    }



async def google_login(access_token: str, config: dict) -> dict:
    """
    Google 登录/注册

    Args:
        access_token: 前端 Chrome Identity / OAuth 流程返回的 access_token
        config: 包含 google.client_id

    Returns:
        { "user": User, "is_new": bool }
    """
    client_id = config.get("google", {}).get("client_id", "")
    if not client_id:
        raise ValueError("Google OAuth 未配置")

    info = await verify_google_token(access_token, client_id)

    db = SessionLocal()
    try:
        # 查找已有 Google 用户
        user = db.query(User).filter(
            User.auth_provider == "google",
            User.provider_id == info["sub"],
        ).first()

        if user:
            # 更新头像和名称（可能变化）
            user.avatar_url = info["picture"]
            if info["name"]:
                user.name = info["name"]
            db.commit()
            db.refresh(user)
            # NOTE: expunge 让对象脱离 session 但保留已加载字段，避免 DetachedInstanceError
            db.expunge(user)
            return {"user": user, "is_new": False}

        # 检查 email 是否已被邮箱注册用户使用
        if info["email"]:
            existing = db.query(User).filter(User.email == info["email"]).first()
            if existing:
                # 绑定 Google 到已有账号
                existing.auth_provider = "google"
                existing.provider_id = info["sub"]
                existing.avatar_url = info["picture"]
                if not existing.name and info["name"]:
                    existing.name = info["name"]
                db.commit()
                db.refresh(existing)
                db.expunge(existing)
                return {"user": existing, "is_new": False}

        # 新建用户
        user = User(
            email=info["email"] or None,
            name=info["name"],
            avatar_url=info["picture"],
            auth_provider="google",
            provider_id=info["sub"],
            plan="free",
            is_verified=True,   # Google 已验证邮箱
        )
        db.add(user)
        db.commit()
        db.refresh(user)
        db.expunge(user)
        return {"user": user, "is_new": True}
    finally:
        db.close()


# ────────────────────────────────────────────────────────────────
# 微信 OAuth — 用 code 换取 access_token + openid
# ────────────────────────────────────────────────────────────────

async def wechat_login(code: str, config: dict) -> dict:
    """
    微信登录/注册

    Args:
        code: 前端微信登录回调返回的 code
        config: 包含 wechat.app_id, wechat.app_secret

    Returns:
        { "user": User, "is_new": bool }
    """
    app_id = config.get("wechat", {}).get("app_id", "")
    app_secret = config.get("wechat", {}).get("app_secret", "")
    if not app_id or not app_secret:
        raise ValueError("微信登录未配置")

    # 1. 用 code 换 access_token
    token_url = (
        f"https://api.weixin.qq.com/sns/oauth2/access_token"
        f"?appid={app_id}&secret={app_secret}&code={code}&grant_type=authorization_code"
    )
    async with aiohttp.ClientSession() as session:
        async with session.get(token_url) as resp:
            token_data = await resp.json()

    if "errcode" in token_data:
        raise ValueError(f"微信授权失败: {token_data.get('errmsg', '')}")

    openid = token_data["openid"]
    wx_access_token = token_data["access_token"]

    # 2. 获取用户信息
    userinfo_url = (
        f"https://api.weixin.qq.com/sns/userinfo"
        f"?access_token={wx_access_token}&openid={openid}&lang=zh_CN"
    )
    async with aiohttp.ClientSession() as session:
        async with session.get(userinfo_url) as resp:
            userinfo = await resp.json()

    nickname = userinfo.get("nickname", "")
    avatar = userinfo.get("headimgurl", "")

    # 3. 查找或创建用户
    db = SessionLocal()
    try:
        user = db.query(User).filter(
            User.auth_provider == "wechat",
            User.provider_id == openid,
        ).first()

        if user:
            user.name = nickname or user.name
            user.avatar_url = avatar or user.avatar_url
            db.commit()
            db.refresh(user)
            db.expunge(user)
            return {"user": user, "is_new": False}

        user = User(
            name=nickname,
            avatar_url=avatar,
            auth_provider="wechat",
            provider_id=openid,
            plan="free",
        )
        db.add(user)
        db.commit()
        db.refresh(user)
        db.expunge(user)
        return {"user": user, "is_new": True}
    finally:
        db.close()


# ────────────────────────────────────────────────────────────────
# 手机号验证码登录
# ────────────────────────────────────────────────────────────────

async def send_sms_code(phone: str, config: dict) -> bool:
    """
    发送短信验证码

    Args:
        phone: 手机号（含国际区号，如 +86xxxxx）
        config: 短信服务配置

    Returns:
        True if sent successfully
    """
    # 简单的频率限制：5 分钟内只能发一次
    with _sms_lock:
        entry = _sms_codes.get(phone)
        if entry and time.time() < entry[1] - SMS_CODE_TTL + 60:
            raise ValueError("验证码发送过于频繁，请 1 分钟后重试")

    code = _generate_sms_code()
    _store_sms_code(phone, code)

    sms_config = config.get("sms", {})
    provider = sms_config.get("provider", "console")

    if provider == "aliyun":
        await _send_aliyun_sms(phone, code, sms_config)
    elif provider == "twilio":
        await _send_twilio_sms(phone, code, sms_config)
    else:
        # 开发模式：打印到控制台
        print(f"[SMS-DEV] 手机 {phone} 验证码: {code}")

    return True


async def _send_aliyun_sms(phone: str, code: str, config: dict):
    """阿里云短信发送"""
    # NOTE: 生产环境需要安装 alibabacloud-dysmsapi20170525
    try:
        from alibabacloud_dysmsapi20170525.client import Client
        from alibabacloud_dysmsapi20170525 import models as sms_models
        from alibabacloud_tea_openapi import models as open_models
        import json

        conf = open_models.Config(
            access_key_id=config.get("aliyun_access_key", ""),
            access_key_secret=config.get("aliyun_access_secret", ""),
            endpoint="dysmsapi.aliyuncs.com",
        )
        client = Client(conf)
        request = sms_models.SendSmsRequest(
            phone_numbers=phone.lstrip("+86"),
            sign_name=config.get("aliyun_sign_name", ""),
            template_code=config.get("aliyun_template_code", ""),
            template_param=json.dumps({"code": code}),
        )
        resp = client.send_sms(request)
        if resp.body.code != "OK":
            raise ValueError(f"短信发送失败: {resp.body.message}")
    except ImportError:
        print(f"[SMS] 阿里云 SDK 未安装，验证码: {code}")


async def _send_twilio_sms(phone: str, code: str, config: dict):
    """Twilio 短信发送"""
    try:
        from twilio.rest import Client
        client = Client(
            config.get("twilio_account_sid", ""),
            config.get("twilio_auth_token", ""),
        )
        client.messages.create(
            body=f"您的验证码是：{code}，5 分钟内有效。",
            from_=config.get("twilio_from_number", ""),
            to=phone,
        )
    except ImportError:
        print(f"[SMS] Twilio SDK 未安装，验证码: {code}")


async def phone_login(phone: str, code: str, config: dict) -> dict:
    """
    手机号验证码登录/注册

    Args:
        phone: 手机号
        code: 验证码

    Returns:
        { "user": User, "is_new": bool }
    """
    if not _verify_sms_code(phone, code):
        raise ValueError("验证码错误或已过期")

    db = SessionLocal()
    try:
        user = db.query(User).filter(User.phone == phone).first()

        if user:
            db.refresh(user)
            db.expunge(user)
            return {"user": user, "is_new": False}

        # 新建用户
        user = User(
            phone=phone,
            auth_provider="phone",
            provider_id=phone,
            plan="free",
            is_verified=True,
        )
        db.add(user)
        db.commit()
        db.refresh(user)
        db.expunge(user)
        return {"user": user, "is_new": True}
    finally:
        db.close()

"""
server.py (商业化版 v2 — Gemini Live)
实时翻译 SaaS 服务 — 完整商业化 API 服务器

HTTP 端点:
  POST /register          — 注册新用户
  POST /login             — 登录，返回 access_token
  POST /ws-token          — 用 access_token 换取短期 ws_token
  GET  /usage             — 查询当前用量
  GET  /plans             — 获取套餐列表
  GET  /languages         — 获取支持语言列表
  GET  /health            — 健康检查
  POST /translate         — 直接翻译文本（文字翻译兼容模式）
  POST /billing/checkout  — 创建 Stripe 付款链接
  POST /billing/webhook   — Stripe Webhook 处理

WebSocket:
  /ws/live/{token}?channel={outbound|inbound}&src={lang}&tgt={lang}
    — Gemini Live 音频翻译代理（核心商业化功能）

用法:
  python server.py                # 默认配置
  python server.py --config config.yaml --http-port 8766
"""

import argparse
import asyncio
import json
import os
import sys
import time

import yaml
from aiohttp import web

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from auth.models import (
    init_db, SessionLocal,
    User, PLANS,
    hash_password, verify_password,
)
from auth.tokens import create_access_token, create_ws_token, verify_token, TokenError
from auth.oauth import google_login, wechat_login, phone_login, send_sms_code
from usage.tracker import UsageTracker
from gemini_proxy import GeminiLiveProxy, GeminiKeyPool


# ────────────────────────────────────────────────────────────────
# 鉴权辅助
# ────────────────────────────────────────────────────────────────

def _get_bearer_token(request: web.Request) -> str:
    """从 Authorization: Bearer <token> 中提取 token"""
    auth = request.headers.get("Authorization", "")
    if auth.startswith("Bearer "):
        return auth[7:]
    return ""


async def _require_auth(request: web.Request) -> dict:
    """鉴权中间件：验证 access_token，返回 payload；失败抛出 HTTPUnauthorized"""
    token = _get_bearer_token(request)
    if not token:
        raise web.HTTPUnauthorized(reason="Missing Authorization header")
    try:
        return verify_token(token, "access")
    except TokenError as e:
        raise web.HTTPUnauthorized(reason=str(e))


def _cors(response: web.Response) -> web.Response:
    """添加 CORS 头"""
    response.headers["Access-Control-Allow-Origin"]  = "*"
    response.headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization"
    response.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
    return response


# ────────────────────────────────────────────────────────────────
# 主服务类
# ────────────────────────────────────────────────────────────────

class TranslationServer:
    def __init__(self, config: dict, http_port: int = 8766):
        self.config    = config
        self.http_port = http_port

        # 初始化数据库
        init_db()

        # 初始化用量追踪
        self.usage = UsageTracker(config)

        # 初始化 Gemini Key 池
        gemini_keys = config.get("gemini", {}).get("api_keys", [])
        if not gemini_keys:
            print("[警告] config.yaml 中未配置 gemini.api_keys，语音翻译不可用")
            self.key_pool = None
        else:
            self.key_pool = GeminiKeyPool(gemini_keys)
            print(f"[Gemini] API Key 池已初始化，共 {self.key_pool.key_count} 个 Key")

        self.gemini_model = config.get("gemini", {}).get("model", "gemini-2.5-flash-preview-native-audio-dialog")
        self.max_concurrent = config.get("gemini", {}).get("max_concurrent_sessions", 50)

        # 活跃会话计数
        self._active_sessions = 0

        # NOTE: 会话上下文缓存：存储每个用户最近一次对话的摘要
        # 下次开始会话时注入到 Gemini 系统指令，提升术语及语境理解
        self._session_contexts: dict[str, str] = {}

        # 管理后台 token（HMAC 派生，避免明文传输密码）
        import hashlib
        admin_pw = config.get("admin", {}).get("password", "admin")
        self._admin_token = hashlib.sha256(f"admin:{admin_pw}".encode()).hexdigest()[:32]

        # HTTP 应用
        self.app = web.Application(middlewares=[self._cors_middleware])
        self._setup_routes()

    def _setup_routes(self):
        r = self.app.router
        # 认证（第三方）
        r.add_post("/ws-token",          self._ws_token)
        r.add_post("/auth/google",       self._auth_google)
        r.add_post("/auth/wechat",       self._auth_wechat)
        r.add_post("/auth/sms/send",     self._auth_sms_send)
        r.add_post("/auth/sms/verify",   self._auth_sms_verify)
        # 用量 & 套餐
        r.add_get("/usage",              self._get_usage)
        r.add_get("/plans",              self._get_plans)
        r.add_get("/languages",          self._get_languages)
        r.add_get("/health",             self._health)
        # 文字翻译
        r.add_post("/translate",         self._http_translate)
        # 计费
        r.add_post("/billing/checkout",  self._billing_checkout)
        r.add_post("/billing/webhook",   self._billing_webhook)
        # 落地页 & 隐私政策
        r.add_get("/",               self._landing_page)
        r.add_get("/privacy",        self._privacy_page)
        r.add_get("/privacy.html",   self._privacy_page)
        # 用户端支付页面
        r.add_get("/pricing",            self._pricing_page)
        r.add_get("/api/me",             self._api_me)
        r.add_post("/api/pay/create",    self._pay_create)
        r.add_get("/api/pay/status/{order_id}", self._pay_status)
        r.add_post("/api/pay/callback",  self._pay_callback)
        r.add_get("/api/pay/callback",   self._pay_callback)  # 浏览器跳转用 GET
        # r.add_post("/api/pay/topup",     self._topup_create)  # 加时包购买 (TODO: 实现此方法)
        # r.add_get("/api/pay/topup/callback", self._topup_callback)  # 加时包回调 (TODO: 实现此方法)
        # Gemini Live 音频翻译代理
        r.add_get("/ws/live/{token}",    self._ws_live)
        # 管理后台
        r.add_get("/admin",              self._admin_page)
        r.add_post("/admin/auth",        self._admin_auth)
        r.add_get("/admin/api/dashboard", self._admin_dashboard)
        r.add_get("/admin/api/users",    self._admin_users)
        r.add_get("/admin/api/users/{uid}", self._admin_user_detail)
        r.add_post("/admin/api/users/{uid}/plan",  self._admin_set_plan)
        r.add_post("/admin/api/users/{uid}/quota", self._admin_add_quota)
        r.add_post("/admin/api/users/{uid}/toggle", self._admin_toggle_user)
        r.add_delete("/admin/api/users/{uid}", self._admin_delete_user)
        r.add_get("/admin/api/plans",    self._admin_get_plans)
        r.add_post("/admin/api/plans",   self._admin_set_plans)
        # 开发调试用（仅本地）
        r.add_get("/test",               self._test_page)
        r.add_get("/dev-token",          self._dev_token)
        # OPTIONS 预检
        r.add_route("OPTIONS", "/{path_info:.*}", self._options)

    @web.middleware
    async def _cors_middleware(self, request, handler):
        if request.method == "OPTIONS":
            return _cors(web.Response())
        try:
            resp = await handler(request)
        except web.HTTPException as e:
            resp = web.Response(status=e.status, text=e.reason)
        except Exception as e:
            # NOTE: 捕获所有非 HTTP 异常避免返回空 503
            import traceback
            traceback.print_exc()
            resp = web.json_response({"error": str(e)}, status=500)
        return _cors(resp)

    async def _options(self, _): return web.Response()

    # ─── 注册 / 登录 ──────────────────────────────────────────────

    async def _register(self, request: web.Request) -> web.Response:
        """POST /register  Body: {email, password, name?}"""
        body = await request.json()
        email    = (body.get("email") or "").strip().lower()
        password = body.get("password", "")
        name     = body.get("name", "")

        if not email or not password:
            return web.json_response({"error": "email 和 password 不能为空"}, status=400)
        if len(password) < 8:
            return web.json_response({"error": "密码至少 8 位"}, status=400)

        db = SessionLocal()
        try:
            if db.query(User).filter(User.email == email).first():
                return web.json_response({"error": "该邮箱已注册"}, status=409)

            user = User(
                email=email,
                password_hash=hash_password(password),
                name=name,
                plan="free",
            )
            db.add(user)
            db.commit()
            db.refresh(user)

            token = create_access_token(user.id, user.plan)
            return web.json_response({
                "user_id": user.id,
                "email":   user.email,
                "plan":    user.plan,
                "access_token": token,
            }, status=201)
        finally:
            db.close()

    async def _login(self, request: web.Request) -> web.Response:
        """POST /login  Body: {email, password}"""
        body = await request.json()
        email    = (body.get("email") or "").strip().lower()
        password = body.get("password", "")

        db = SessionLocal()
        try:
            user = db.query(User).filter(User.email == email).first()
            if not user or not verify_password(password, user.password_hash):
                return web.json_response({"error": "邮箱或密码错误"}, status=401)
            if not user.is_active:
                return web.json_response({"error": "账号已被停用"}, status=403)

            token = create_access_token(user.id, user.plan)
            return web.json_response({
                "user_id": user.id,
                "plan":    user.plan,
                "access_token": token,
            })
        finally:
            db.close()

    async def _ws_token(self, request: web.Request) -> web.Response:
        """POST /ws-token  用 access_token 换取短期 ws_token"""
        payload = await _require_auth(request)
        ws_tok  = create_ws_token(payload["sub"], payload.get("plan", "free"))
        return web.json_response({
            "ws_token":  ws_tok,
            "expires_in": 3600,
        })

    # ─── 第三方登录 ────────────────────────────────────────────────

    def _oauth_success_response(self, user, is_new: bool) -> web.Response:
        """OAuth 登录成功统一响应"""
        token = create_access_token(user.id, user.plan)
        return web.json_response({
            "user_id":      user.id,
            "email":        user.email or "",
            "phone":        user.phone or "",
            "name":         user.name or "",
            "avatar_url":   user.avatar_url or "",
            "plan":         user.plan,
            "is_new_user":  is_new,
            "access_token": token,
        }, status=201 if is_new else 200)

    async def _auth_google(self, request: web.Request) -> web.Response:
        """POST /auth/google  Body: {access_token}"""
        body = await request.json()
        access_token = body.get("access_token") or body.get("id_token", "")
        if not access_token:
            return web.json_response({"error": "缺少 access_token"}, status=400)
        try:
            result = await google_login(access_token, self.config)
            return self._oauth_success_response(result["user"], result["is_new"])
        except ValueError as e:
            return web.json_response({"error": str(e)}, status=401)

    async def _auth_wechat(self, request: web.Request) -> web.Response:
        """POST /auth/wechat  Body: {code}"""
        body = await request.json()
        code = body.get("code", "")
        if not code:
            return web.json_response({"error": "缺少 code"}, status=400)
        try:
            result = await wechat_login(code, self.config)
            return self._oauth_success_response(result["user"], result["is_new"])
        except ValueError as e:
            return web.json_response({"error": str(e)}, status=401)

    async def _auth_sms_send(self, request: web.Request) -> web.Response:
        """POST /auth/sms/send  Body: {phone}"""
        body = await request.json()
        phone = (body.get("phone") or "").strip()
        if not phone:
            return web.json_response({"error": "手机号不能为空"}, status=400)
        try:
            await send_sms_code(phone, self.config)
            return web.json_response({"ok": True, "message": "验证码已发送"})
        except ValueError as e:
            return web.json_response({"error": str(e)}, status=429)

    async def _auth_sms_verify(self, request: web.Request) -> web.Response:
        """POST /auth/sms/verify  Body: {phone, code}"""
        body = await request.json()
        phone = (body.get("phone") or "").strip()
        code  = (body.get("code") or "").strip()
        if not phone or not code:
            return web.json_response({"error": "手机号和验证码不能为空"}, status=400)
        try:
            result = await phone_login(phone, code, self.config)
            return self._oauth_success_response(result["user"], result["is_new"])
        except ValueError as e:
            return web.json_response({"error": str(e)}, status=401)

    # ─── 用量 & 套餐 ──────────────────────────────────────────────

    async def _get_usage(self, request: web.Request) -> web.Response:
        """GET /usage  查询当月用量"""
        payload = await _require_auth(request)
        user_id = payload["sub"]
        plan    = payload.get("plan", "free")
        quota   = self.usage.check_quota(user_id, plan)
        stats   = self.usage.get_stats(user_id, months=3)
        return web.json_response({"quota": quota, "history": stats})

    async def _get_plans(self, _) -> web.Response:
        return web.json_response({"plans": PLANS})

    async def _get_languages(self, _) -> web.Response:
        """支持的语言列表"""
        langs = [
            {"code": "zh", "name": "Chinese",    "label": "中文（普通话）"},
            {"code": "en", "name": "English",    "label": "English"},
            {"code": "ja", "name": "Japanese",   "label": "日本語"},
            {"code": "ko", "name": "Korean",     "label": "한국어"},
            {"code": "es", "name": "Spanish",    "label": "Español"},
            {"code": "fr", "name": "French",     "label": "Français"},
            {"code": "de", "name": "German",     "label": "Deutsch"},
            {"code": "ar", "name": "Arabic",     "label": "العربية"},
            {"code": "pt", "name": "Portuguese", "label": "Português"},
            {"code": "ru", "name": "Russian",    "label": "Русский"},
            {"code": "it", "name": "Italian",    "label": "Italiano"},
            {"code": "vi", "name": "Vietnamese", "label": "Tiếng Việt"},
            {"code": "th", "name": "Thai",       "label": "ภาษาไทย"},
            {"code": "id", "name": "Indonesian", "label": "Bahasa Indonesia"},
        ]
        return web.json_response({"languages": langs})

    async def _health(self, _) -> web.Response:
        return web.json_response({
            "status": "ok",
            "active_sessions": self._active_sessions,
            "gemini_keys": self.key_pool.key_count if self.key_pool else 0,
        })

    async def _test_page(self, _) -> web.Response:
        """GET /test  双向语音翻译测试页面（开发调试用）"""
        import os
        html_path = os.path.join(os.path.dirname(__file__), "test_gemini_live.html")
        try:
            with open(html_path, "r", encoding="utf-8") as f:
                html = f.read()
            return web.Response(text=html, content_type="text/html")
        except FileNotFoundError:
            return web.Response(text="<h1>测试页面未找到</h1><p>请确认 test_gemini_live.html 在项目根目录</p>",
                                content_type="text/html")

    async def _dev_token(self, _) -> web.Response:
        """
        GET /dev-token  开发模式快捷登录（仅本地调试用）

        自动创建或复用一个测试账户 dev@test.local，
        直接返回 ws_token，跳过 SMS 验证环节。
        NOTE: 生产环境部署前必须移除此端点。
        """
        from auth.models import SessionLocal, User
        from auth.tokens import create_access_token, create_ws_token

        db = SessionLocal()
        try:
            user = db.query(User).filter(User.email == "dev@test.local").first()
            if not user:
                user = User(
                    email="dev@test.local",
                    name="Dev Tester",
                    auth_provider="dev",
                    provider_id="dev-local",
                    plan="free",
                    is_verified=True,
                )
                db.add(user)
                db.commit()
                db.refresh(user)
            db.expunge(user)
        finally:
            db.close()

        access_token = create_access_token(user.id, user.plan)
        ws_token = create_ws_token(user.id, user.plan)

        return web.json_response({
            "user_id":      user.id,
            "email":        user.email,
            "plan":         user.plan,
            "access_token": access_token,
            "ws_token":     ws_token,
            "expires_in":   3600,
            "_note":        "DEV ONLY — remove before production",
        })

    # ─── 用户端支付 API ───────────────────────────────────────────

    async def _pricing_page(self, _) -> web.Response:
        """GET /pricing  用户端定价 & 充值页面"""
        import pathlib
        html_path = pathlib.Path(__file__).parent / "pricing.html"
        if html_path.exists():
            return web.Response(text=html_path.read_text(encoding="utf-8"),
                                content_type="text/html")
        return web.Response(text="<h1>pricing.html 未找到</h1>",
                            content_type="text/html", status=404)

    async def _api_me(self, request: web.Request) -> web.Response:
        """GET /api/me  获取当前登录用户信息 + 用量配额"""
        payload = await _require_auth(request)
        db = SessionLocal()
        try:
            user = db.query(User).filter(User.id == payload["sub"]).first()
            if not user:
                return web.json_response({"error": "用户不存在"}, status=404)
            quota = self.usage.check_quota(user.id, user.plan)
            plan_info = PLANS.get(user.plan, PLANS["free"])
            data = {
                "id": user.id,
                "email": user.email,
                "phone": user.phone,
                "name": user.name,
                "plan": user.plan,
                "plan_name": plan_info["name"],
                "quota": quota,
            }
        finally:
            db.close()
        return _cors(web.json_response(data))

    async def _pay_create(self, request: web.Request) -> web.Response:
        """
        POST /api/pay/create  创建支付订单
        Body: {"plan": "pro", "method": "alipay" | "wechat"}

        返回:
          - order_id: 订单号
          - pay_url:  支付跳转链接（真实接入时为支付宝/微信的收银台 URL）

        NOTE: 当前为模拟模式（dev_mode），直接生成模拟支付链接。
              生产环境需替换为真实的支付宝/微信支付 SDK 调用。
        """
        payload = await _require_auth(request)
        body = await request.json()
        plan = body.get("plan", "pro")
        method = body.get("method", "alipay")   # "alipay" | "wechat"

        if plan not in PLANS or plan == "free":
            return web.json_response({"error": "无效套餐"}, status=400)

        plan_info = PLANS[plan]
        import uuid, time
        order_id = f"ORD-{int(time.time())}-{uuid.uuid4().hex[:6]}"
        amount = plan_info["price_monthly"]

        # 存储订单到内存（生产环境应持久化到数据库）
        if not hasattr(self, '_orders'):
            self._orders = {}
        self._orders[order_id] = {
            "order_id": order_id,
            "user_id": payload["sub"],
            "plan": plan,
            "method": method,
            "amount": amount,
            "status": "pending",
            "created_at": time.time(),
        }

        # NOTE: 模拟模式 — 支付 URL 指向本服务的模拟回调
        # 生产环境替换为：
        #   支付宝: alipay.trade.page.pay() 的 form action URL
        #   微信支付: JSAPI/Native 支付的 code_url（二维码）或 mweb_url（H5）
        base = str(request.url.origin())
        pay_url = f"{base}/api/pay/callback?order_id={order_id}&method={method}"

        print(f"[支付] 创建订单 {order_id}: {plan} ({method}) ¥{amount}")
        return _cors(web.json_response({
            "order_id": order_id,
            "pay_url": pay_url,
            "amount": amount,
            "plan": plan,
            "method": method,
        }))

    async def _pay_status(self, request: web.Request) -> web.Response:
        """GET /api/pay/status/{order_id}  查询订单状态"""
        order_id = request.match_info["order_id"]
        orders = getattr(self, '_orders', {})
        order = orders.get(order_id)
        if not order:
            return web.json_response({"error": "订单不存在"}, status=404)
        return _cors(web.json_response(order))

    async def _pay_callback(self, request: web.Request) -> web.Response:
        """
        POST /api/pay/callback  支付成功回调
        模拟模式：直接调用此接口标记订单已支付并升级套餐
        生产环境：由支付宝/微信异步通知触发
        """
        # 支持 GET（浏览器跳转）和 POST（异步回调）
        if request.method == "GET":
            order_id = request.query.get("order_id", "")
            method = request.query.get("method", "alipay")
        else:
            body = await request.json()
            order_id = body.get("order_id", "")

        orders = getattr(self, '_orders', {})
        order = orders.get(order_id)
        if not order:
            return web.Response(text="<h1>订单不存在</h1>", content_type="text/html", status=404)

        if order["status"] == "paid":
            # 已支付，显示成功页
            return web.Response(text=self._pay_success_html(order),
                                content_type="text/html")

        # 标记支付成功
        order["status"] = "paid"
        user_id = order["user_id"]
        new_plan = order["plan"]

        # 升级用户套餐
        db = SessionLocal()
        try:
            user = db.query(User).filter(User.id == user_id).first()
            if user:
                old_plan = user.plan
                user.plan = new_plan
                db.commit()
                print(f"[支付] 订单 {order_id} 支付成功！用户 {user_id[:8]}… {old_plan} → {new_plan}")
        finally:
            db.close()

        return web.Response(text=self._pay_success_html(order),
                            content_type="text/html")

    def _pay_success_html(self, order):
        """支付成功跳转页 HTML"""
        plan_name = PLANS.get(order["plan"], {}).get("name", order["plan"])
        method_name = "支付宝" if order.get("method") == "alipay" else "微信支付"
        return f"""<!DOCTYPE html>
<html><head><meta charset="UTF-8"><title>支付成功</title>
<style>
body{{background:#0d1117;color:#c9d1d9;font-family:'Segoe UI',sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh}}
.box{{text-align:center;background:#161b22;border:1px solid #30363d;border-radius:12px;padding:50px 60px}}
.check{{font-size:4rem;margin-bottom:16px}}
h1{{font-size:1.5rem;color:#3fb950;margin-bottom:8px}}
p{{color:#6e7681;font-size:.9rem;margin:4px 0}}
.btn{{display:inline-block;margin-top:24px;padding:10px 28px;background:#7c6bff;color:#fff;border-radius:8px;text-decoration:none;font-weight:600}}
</style></head><body>
<div class="box">
<div class="check">✅</div>
<h1>支付成功！</h1>
<p>订单号: {order["order_id"]}</p>
<p>套餐已升级为: <strong>{plan_name}</strong></p>
<p>支付方式: {method_name} · ¥{order["amount"]}</p>
<a href="/pricing" class="btn">返回</a>
</div></body></html>"""

    # ─── 管理后台 API ─────────────────────────────────────────────

    def _check_admin(self, request):
        """验证管理员 token，失败抛出 HTTPForbidden"""
        token = request.headers.get("X-Admin-Token", "")
        if token != self._admin_token:
            raise web.HTTPForbidden(reason="管理员身份验证失败")

    async def _landing_page(self, _) -> web.Response:
        """GET /  插件产品落地页"""
        import pathlib
        html_path = pathlib.Path(__file__).parent / "landing" / "index.html"
        if html_path.exists():
            return web.Response(text=html_path.read_text(encoding="utf-8"),
                                content_type="text/html")
        return web.Response(text="<h1>index.html 未找到</h1>",
                            content_type="text/html", status=404)

    async def _privacy_page(self, _) -> web.Response:
        """GET /privacy  隐私政策页（Chrome Web Store 上架要求）"""
        import pathlib
        html_path = pathlib.Path(__file__).parent / "landing" / "privacy.html"
        if html_path.exists():
            return web.Response(text=html_path.read_text(encoding="utf-8"),
                                content_type="text/html")
        return web.Response(text="<h1>privacy.html 未找到</h1>",
                            content_type="text/html", status=404)

    async def _admin_page(self, _) -> web.Response:
        """GET /admin  管理后台页面"""
        import pathlib
        html_path = pathlib.Path(__file__).parent / "admin.html"
        if html_path.exists():
            return web.Response(text=html_path.read_text(encoding="utf-8"),
                                content_type="text/html")
        return web.Response(text="<h1>admin.html 未找到</h1>",
                            content_type="text/html", status=404)

    async def _admin_auth(self, request: web.Request) -> web.Response:
        """POST /admin/auth  管理员登录
        前端先做 sha256("admin:"+password)[:32] 后传 hashed_token，
        避免明文密码在 HTTP 传输中暴露（HTTPS 下同样有效，纵深防御）。
        """
        body = await request.json()

        # 优先接受前端已 hash 的 token（新方式）
        hashed_token = body.get("hashed_token", "")
        if hashed_token:
            if hashed_token != self._admin_token:
                return web.json_response({"error": "密码错误"}, status=401)
            return web.json_response({"token": self._admin_token})

        # 向后兼容：接受明文 password（旧客户端 / API 调用）
        import hashlib
        password = body.get("password", "")
        expected = hashlib.sha256(f"admin:{password}".encode()).hexdigest()[:32]
        if expected != self._admin_token:
            return web.json_response({"error": "密码错误"}, status=401)
        return web.json_response({"token": self._admin_token})

    async def _admin_dashboard(self, request: web.Request) -> web.Response:
        """GET /admin/api/dashboard  仪表盘统计"""
        self._check_admin(request)
        from sqlalchemy import func as sqfunc
        db = SessionLocal()
        try:
            total = db.query(User).count()
            active = db.query(User).filter(User.is_active == True).count()
            plan_counts = {}
            for row in db.query(User.plan, sqfunc.count(User.id)).group_by(User.plan).all():
                plan_counts[row[0]] = row[1]
            # 当月新注册
            from datetime import datetime, timezone, timedelta
            now = datetime.now(timezone.utc)
            month_start = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
            new_this_month = db.query(User).filter(User.created_at >= month_start).count()
        finally:
            db.close()

        return web.json_response({
            "total_users": total,
            "active_users": active,
            "plan_counts": plan_counts,
            "new_this_month": new_this_month,
            "active_sessions": self._active_sessions,
            "gemini_keys": self.key_pool.key_count if self.key_pool else 0,
        })

    async def _admin_users(self, request: web.Request) -> web.Response:
        """GET /admin/api/users?q=搜索&page=1&size=20&plan=free  用户分页列表"""
        self._check_admin(request)
        q = request.query.get("q", "").strip()
        plan_filter = request.query.get("plan", "").strip()
        page = int(request.query.get("page", "1"))
        size = min(int(request.query.get("size", "20")), 100)

        db = SessionLocal()
        try:
            query = db.query(User)
            if q:
                like = f"%{q}%"
                query = query.filter(
                    (User.email.like(like)) |
                    (User.phone.like(like)) |
                    (User.name.like(like)) |
                    (User.id.like(like))
                )
            if plan_filter:
                query = query.filter(User.plan == plan_filter)

            total = query.count()
            users = query.order_by(User.created_at.desc()).offset((page - 1) * size).limit(size).all()

            result = []
            for u in users:
                monthly_mins = self.usage.get_monthly_minutes(u.id)
                result.append({
                    "id": u.id,
                    "email": u.email,
                    "phone": u.phone,
                    "name": u.name,
                    "plan": u.plan,
                    "is_active": u.is_active,
                    "is_verified": u.is_verified,
                    "auth_provider": u.auth_provider,
                    "used_minutes": monthly_mins,
                    "created_at": u.created_at.isoformat() if u.created_at else None,
                })
        finally:
            db.close()

        return web.json_response({
            "users": result,
            "total": total,
            "page": page,
            "size": size,
            "pages": (total + size - 1) // size,
        })

    async def _admin_user_detail(self, request: web.Request) -> web.Response:
        """GET /admin/api/users/{uid}  用户详情（含用量历史）"""
        self._check_admin(request)
        uid = request.match_info["uid"]
        db = SessionLocal()
        try:
            user = db.query(User).filter(User.id == uid).first()
            if not user:
                return web.json_response({"error": "用户不存在"}, status=404)
            stats = self.usage.get_stats(user.id, months=6)
            quota = self.usage.check_quota(user.id, user.plan)
            data = {
                "id": user.id,
                "email": user.email,
                "phone": user.phone,
                "name": user.name,
                "plan": user.plan,
                "avatar_url": user.avatar_url,
                "is_active": user.is_active,
                "is_verified": user.is_verified,
                "auth_provider": user.auth_provider,
                "stripe_customer_id": user.stripe_customer_id,
                "stripe_subscription_id": user.stripe_subscription_id,
                "plan_expires_at": user.plan_expires_at.isoformat() if user.plan_expires_at else None,
                "created_at": user.created_at.isoformat() if user.created_at else None,
                "updated_at": user.updated_at.isoformat() if user.updated_at else None,
                "quota": quota,
                "usage_history": stats,
            }
        finally:
            db.close()
        return web.json_response(data)

    async def _admin_set_plan(self, request: web.Request) -> web.Response:
        """POST /admin/api/users/{uid}/plan  修改用户套餐"""
        self._check_admin(request)
        uid = request.match_info["uid"]
        body = await request.json()
        new_plan = body.get("plan", "free")
        if new_plan not in PLANS:
            return web.json_response({"error": f"无效套餐: {new_plan}"}, status=400)

        db = SessionLocal()
        try:
            user = db.query(User).filter(User.id == uid).first()
            if not user:
                return web.json_response({"error": "用户不存在"}, status=404)
            old_plan = user.plan
            user.plan = new_plan
            db.commit()
            print(f"[管理] 用户 {uid[:8]}… 套餐 {old_plan} → {new_plan}")
        finally:
            db.close()
        return web.json_response({"ok": True, "plan": new_plan})

    async def _admin_add_quota(self, request: web.Request) -> web.Response:
        """
        POST /admin/api/users/{uid}/quota  手动充值/扣减分钟数
        Body: {"minutes": 100, "reason": "管理员手动充值"}
        NOTE: 负数分钟相当于记录等效用量，正数分钟相当于减少已用量
        """
        self._check_admin(request)
        uid = request.match_info["uid"]
        body = await request.json()
        minutes = body.get("minutes", 0)
        reason = body.get("reason", "管理员操作")

        if not minutes:
            return web.json_response({"error": "minutes 不能为 0"}, status=400)

        # 充值实现：写入一条负数 chars 的 UsageRecord（相当于减少已用量）
        # 正 minutes → 充值（写负数 chars） / 负 minutes → 扣减（写正数 chars）
        equiv_chars = -int(minutes * 150)   # CHARS_PER_MINUTE=150
        db = SessionLocal()
        try:
            user = db.query(User).filter(User.id == uid).first()
            if not user:
                return web.json_response({"error": "用户不存在"}, status=404)

            from auth.models import UsageRecord
            record = UsageRecord(
                user_id=uid,
                direction="admin",
                chars=equiv_chars,
                engine=f"admin:{reason}",
                latency_ms=0,
            )
            db.add(record)
            db.commit()
            print(f"[管理] 用户 {uid[:8]}… {'+' if minutes > 0 else ''}{minutes} 分钟 ({reason})")
        finally:
            db.close()

        new_used = self.usage.get_monthly_minutes(uid)
        return web.json_response({"ok": True, "added_minutes": minutes, "current_used_minutes": new_used})

    async def _admin_toggle_user(self, request: web.Request) -> web.Response:
        """POST /admin/api/users/{uid}/toggle  启用/禁用用户"""
        self._check_admin(request)
        uid = request.match_info["uid"]
        db = SessionLocal()
        try:
            user = db.query(User).filter(User.id == uid).first()
            if not user:
                return web.json_response({"error": "用户不存在"}, status=404)
            user.is_active = not user.is_active
            db.commit()
            status = "启用" if user.is_active else "禁用"
            print(f"[管理] 用户 {uid[:8]}… 已{status}")
        finally:
            db.close()
        return web.json_response({"ok": True, "is_active": user.is_active})

    async def _admin_delete_user(self, request: web.Request) -> web.Response:
        """DELETE /admin/api/users/{uid}  删除用户"""
        self._check_admin(request)
        uid = request.match_info["uid"]
        db = SessionLocal()
        try:
            user = db.query(User).filter(User.id == uid).first()
            if not user:
                return web.json_response({"error": "用户不存在"}, status=404)
            db.delete(user)
            db.commit()
            print(f"[管理] 用户 {uid[:8]}… 已删除")
        finally:
            db.close()
        return web.json_response({"ok": True})

    async def _admin_get_plans(self, request: web.Request) -> web.Response:
        """GET /admin/api/plans  获取套餐配额配置"""
        self._check_admin(request)
        return web.json_response(PLANS)

    async def _admin_set_plans(self, request: web.Request) -> web.Response:
        """
        POST /admin/api/plans  修改套餐配额
        Body: {"free": {"minutes_per_month": 300}, "pro": {"minutes_per_month": null}}
        NOTE: 运行时修改 PLANS dict，重启后恢复默认值
        """
        self._check_admin(request)
        body = await request.json()
        for plan_key, changes in body.items():
            if plan_key not in PLANS:
                continue
            if "minutes_per_month" in changes:
                PLANS[plan_key]["minutes_per_month"] = changes["minutes_per_month"]
            if "price_monthly" in changes:
                PLANS[plan_key]["price_monthly"] = changes["price_monthly"]
            if "max_seats" in changes:
                PLANS[plan_key]["max_seats"] = changes["max_seats"]
        print(f"[管理] 套餐配置已更新: {PLANS}")
        return web.json_response({"ok": True, "plans": PLANS})

    # ─── 文字翻译（兼容） ───────────────────────────────────────────

    async def _http_translate(self, request: web.Request) -> web.Response:
        """POST /translate  文字翻译（兼容 content.js 文字消息翻译）"""
        payload   = await _require_auth(request)
        user_id   = payload["sub"]
        plan      = payload.get("plan", "free")

        # 用量检查
        quota = self.usage.check_quota(user_id, plan)
        if not quota["allowed"]:
            return web.json_response({
                "error": "本月翻译时长已用完，请升级套餐",
                "quota": quota,
            }, status=429)

        body = await request.json()
        text = body.get("text", "").strip()
        direction = body.get("direction", "outbound")
        source_lang = body.get("source_lang", "auto")
        target_lang = body.get("target_lang", "zh-CN")

        if not text:
            return web.json_response({"error": "text 不能为空"}, status=400)

        # 使用 Google Translate 免费接口做文字翻译（保持简单）
        try:
            translated = await self._google_translate(text, source_lang, target_lang)
            # 记录用量
            self.usage.record(user_id, len(text), direction, "google", 0)
            return web.json_response({
                "original": text,
                "translated": translated,
                "engine": "google",
                "direction": direction,
            })
        except Exception as e:
            return web.json_response({"error": str(e)}, status=500)

    async def _google_translate(self, text: str, sl: str, tl: str) -> str:
        """Google Translate 免费接口（用于文字翻译兼容）"""
        import aiohttp as aio
        url = "https://translate.googleapis.com/translate_a/single"
        params = {"client": "gtx", "sl": sl, "tl": tl, "dt": "t", "q": text}
        async with aio.ClientSession() as session:
            async with session.get(url, params=params) as resp:
                if resp.status != 200:
                    raise Exception(f"Google 翻译失败: {resp.status}")
                data = await resp.json()
                return "".join(item[0] for item in data[0] if item[0])

    # ─── Gemini Live 代理 ──────────────────────────────────────────

    async def _ws_live(self, request: web.Request) -> web.WebSocketResponse:
        """
        GET /ws/live/{token}?channel=outbound&src=Chinese&tgt=English

        Gemini Live 音频翻译 WebSocket 代理端点。
        验证 ws_token → 检查配额 → 创建 GeminiLiveProxy → 双向转发。
        """
        # 1. 验证 ws_token
        token = request.match_info["token"]
        try:
            payload = verify_token(token, "ws")
        except TokenError as e:
            return web.Response(status=401, text=str(e))

        user_id = payload["sub"]
        plan    = payload.get("plan", "free")

        # 2. 检查配额
        quota = self.usage.check_quota(user_id, plan)
        if not quota["allowed"]:
            return web.Response(status=429, text="配额已用完")

        # 3. 检查并发限制
        if self._active_sessions >= self.max_concurrent:
            return web.Response(status=503, text="服务繁忙，请稍后重试")

        # 4. 检查 Gemini Key 可用
        if not self.key_pool:
            return web.Response(status=503, text="翻译服务未配置")

        # 5. 建立下游 WebSocket（客户端 ↔ 本后端）
        ws = web.WebSocketResponse(heartbeat=20, max_msg_size=10 * 1024 * 1024)
        await ws.prepare(request)

        # 6. 获取语言参数
        channel  = request.query.get("channel", "outbound")
        src_lang = request.query.get("src", "Chinese")
        tgt_lang = request.query.get("tgt", "English")

        # 7. 读取该用户上一次会话的上下文（如有）
        context_summary = self._session_contexts.get(user_id, "")

        # 8. 创建代理并启动
        api_key = await self.key_pool.get_key()
        proxy = GeminiLiveProxy(
            api_key=api_key,
            model=self.gemini_model,
            src_lang=src_lang,
            tgt_lang=tgt_lang,
            channel=channel,
            user_id=user_id,
            on_usage=lambda uid, secs, ch: self.usage.record_audio(uid, secs, ch),
            context_summary=context_summary,
        )

        self._active_sessions += 1
        print(f"[Live] 新会话: user={user_id[:8]}… channel={channel} "
              f"({src_lang}→{tgt_lang}) [活跃: {self._active_sessions}]")

        try:
            # 连接上游 Gemini
            connected = await proxy.connect()
            if not connected:
                await ws.send_json({"error": "gemini_connect_failed", "message": "无法连接翻译服务"})
                await ws.close()
                return ws

            # 双向转发
            usage_stats = await proxy.relay(ws)

            # NOTE: 简单用对话时长和语言生成下一次会话的上下文摘要
            # HACK: 目前用简单时间戳+语言对作为摘要，后续可接入 LLM 提炼真实对话内容
            if usage_stats["audio_seconds"] > 5:
                ctx = (
                    f"Previous session: {src_lang}\u2194{tgt_lang}, "
                    f"{usage_stats['audio_seconds']}s of audio."
                )
                # 限制摘要长度，避免过长占用 token
                self._session_contexts[user_id] = ctx[:200]

            # 输出 RTT 和用量日志
            rtt_info = (
                f"RTT avg={usage_stats.get('rtt_avg_ms')}ms" if usage_stats.get('rtt_avg_ms') else "RTT N/A"
            )
            print(f"[Live] 会话结束: user={user_id[:8]}\u2026 "
                  f"音频={usage_stats['audio_seconds']}s "
                  f"时长={usage_stats['duration_seconds']}s {rtt_info}")

        except Exception as e:
            print(f"[Live] 会话异常: {e}")
        finally:
            self._active_sessions -= 1
            await proxy.close()

        return ws

    # ─── 计费 ────────────────────────────────────────────────────

    async def _billing_checkout(self, request: web.Request) -> web.Response:
        """POST /billing/checkout  创建 Stripe 付款链接"""
        payload = await _require_auth(request)
        body    = await request.json()
        plan    = body.get("plan", "pro")

        stripe_key = self.config.get("billing", {}).get("stripe_secret_key", "")
        if not stripe_key:
            return web.json_response({"error": "Stripe 未配置，请联系管理员"}, status=503)

        try:
            import stripe
            stripe.api_key = stripe_key

            price_ids = self.config.get("billing", {}).get("stripe_price_ids", {})
            price_id  = price_ids.get(plan)
            if not price_id:
                return web.json_response({"error": f"套餐 {plan} 未配置 Stripe Price ID"}, status=400)

            session = stripe.checkout.Session.create(
                payment_method_types=["card"],
                line_items=[{"price": price_id, "quantity": 1}],
                mode="subscription",
                success_url=(self.config.get("billing", {}).get("success_url", "https://yoursite.com/success")
                             + "?session_id={CHECKOUT_SESSION_ID}"),
                cancel_url=self.config.get("billing", {}).get("cancel_url", "https://yoursite.com/pricing"),
                client_reference_id=payload["sub"],
            )
            return web.json_response({"checkout_url": session.url})
        except Exception as e:
            return web.json_response({"error": str(e)}, status=500)

    async def _billing_webhook(self, request: web.Request) -> web.Response:
        """POST /billing/webhook  Stripe Webhook 回调"""
        stripe_key    = self.config.get("billing", {}).get("stripe_secret_key", "")
        webhook_secret = self.config.get("billing", {}).get("stripe_webhook_secret", "")
        if not stripe_key:
            return web.Response(status=400, text="Stripe not configured")

        import stripe
        stripe.api_key = stripe_key
        payload_bytes  = await request.read()
        sig_header     = request.headers.get("Stripe-Signature", "")

        try:
            event = stripe.Webhook.construct_event(payload_bytes, sig_header, webhook_secret)
        except Exception as e:
            return web.Response(status=400, text=str(e))

        if event["type"] == "checkout.session.completed":
            session = event["data"]["object"]
            user_id = session.get("client_reference_id")
            plan    = session.get("metadata", {}).get("plan", "pro")
            if user_id:
                db   = SessionLocal()
                user = db.query(User).filter(User.id == user_id).first()
                if user:
                    user.plan = plan
                    user.stripe_customer_id     = session.get("customer")
                    user.stripe_subscription_id = session.get("subscription")
                    db.commit()
                    print(f"[计费] 用户 {user_id[:8]}… 升级为 {plan}")
                db.close()

        elif event["type"] == "customer.subscription.deleted":
            sub     = event["data"]["object"]
            cust_id = sub.get("customer")
            db      = SessionLocal()
            user    = db.query(User).filter(User.stripe_customer_id == cust_id).first()
            if user:
                user.plan = "free"
                db.commit()
                print(f"[计费] 用户 {cust_id} 退订，降回 free")
            db.close()

        return web.Response(text="ok")

    # ─── 运行 ────────────────────────────────────────────────────

    def run(self):
        print("=" * 56)
        print("  WhatsApp 实时翻译 · Gemini Live SaaS 服务")
        print(f"  HTTP + WS : http://0.0.0.0:{self.http_port}")
        print(f"  Live 代理 : ws://0.0.0.0:{self.http_port}/ws/live/{{token}}")
        print(f"  Gemini Keys: {self.key_pool.key_count if self.key_pool else 0}")
        print("=" * 56)
        web.run_app(self.app, host="0.0.0.0", port=self.http_port, print=None)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--config",    default="config.yaml")
    parser.add_argument("--http-port", type=int, default=8766)
    args = parser.parse_args()

    with open(args.config, "r", encoding="utf-8") as f:
        config = yaml.safe_load(f)

    TranslationServer(config, http_port=args.http_port).run()


if __name__ == "__main__":
    main()

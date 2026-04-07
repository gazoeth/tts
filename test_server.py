import sys
import os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import argparse
import asyncio
import json
import time

import yaml
from aiohttp import web

from auth.models import init_db
from auth.tokens import verify_token, TokenError
from usage.tracker import UsageTracker
from gemini_proxy import GeminiLiveProxy, GeminiKeyPool

print("[启动] 正在加载配置...")

with open("config.yaml", "r", encoding="utf-8") as f:
    config = yaml.safe_load(f)

init_db()
print("[启动] 数据库已初始化")

app = web.Application()

# 简单路由
async def health(request):
    return web.json_response({"status": "ok"})

app.router.add_get('/health', health)

web.run_app(app, host="0.0.0.0", port=8766)

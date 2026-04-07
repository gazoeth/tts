"""
usage/tracker.py
用量统计模块

策略：
  优先用 Redis（高性能，毫秒级计数）。
  Redis 不可用时自动降级到 SQLite（auth/models.py 的 UsageRecord 表）。
  两者并行写入（Redis 用于实时限流，SQLite 用于持久归档和报表）。

计量单位：翻译字符数（chars），但对外展示转换为"分钟"（按 150 字/分钟估算）。
"""

import os
import time
import json
import threading
from datetime import datetime, timezone
from typing import Optional

CHARS_PER_MINUTE = 150    # 口语平均 150 字/分钟，用于将字符数转换为分钟
MONTH_KEY_FMT = "%Y-%m"   # Redis key 后缀：2026-03


def chars_to_minutes(chars: int) -> float:
    return chars / CHARS_PER_MINUTE


class UsageTracker:
    """
    用量跟踪器（Redis + SQLite 双写）
    线程安全。
    """

    def __init__(self, config: dict = None):
        self._redis = None
        self._db_session_factory = None
        self._lock = threading.Lock()

        # 尝试连接 Redis
        redis_cfg = (config or {}).get("redis", {})
        self._try_connect_redis(
            host=redis_cfg.get("host", "localhost"),
            port=redis_cfg.get("port", 6379),
            db=redis_cfg.get("db", 0),
            password=redis_cfg.get("password", None),
        )

        # 初始化 SQLite session 工厂
        try:
            from auth.models import SessionLocal, init_db
            init_db()
            self._db_session_factory = SessionLocal
        except Exception as e:
            print(f"[用量] SQLite 初始化失败: {e}")

        if self._redis:
            print("[用量] 统计后端: Redis + SQLite 双写")
        else:
            print("[用量] 统计后端: 仅 SQLite（Redis 不可用）")

    def _try_connect_redis(self, host: str, port: int, db: int, password: Optional[str]):
        try:
            import redis as redis_lib
            r = redis_lib.Redis(
                host=host, port=port, db=db, password=password,
                socket_connect_timeout=2, decode_responses=True
            )
            r.ping()
            self._redis = r
        except Exception as e:
            print(f"[用量] Redis 不可用，降级到 SQLite: {e}")

    # ─── 核心：记录一次翻译 ───────────────────────────────────────

    def record(
        self,
        user_id: str,
        chars: int,
        direction: str = "outbound",
        engine: str = "unknown",
        latency_ms: int = 0,
    ):
        """
        记录一次文字翻译调用。
        应在每次翻译完成后调用，不阻塞主流程（使用守护线程）。
        """
        threading.Thread(
            target=self._do_record,
            args=(user_id, chars, direction, engine, latency_ms),
            daemon=True,
        ).start()

    def record_audio(
        self,
        user_id: str,
        audio_seconds: float,
        channel: str = "outbound",
    ):
        """
        记录一次 Gemini Live 音频翻译。
        按音频秒数计量，转换为等效字符数以复用配额检查逻辑。
        NOTE: 1 秒音频 ≈ 150 / 60 = 2.5 字符（按 150 字/分钟折算）
        """
        # 转换为等效字符数，复用已有的 chars 计量体系
        equiv_chars = int(audio_seconds * CHARS_PER_MINUTE / 60)
        threading.Thread(
            target=self._do_record,
            args=(user_id, equiv_chars, channel, "gemini-live", 0),
            daemon=True,
        ).start()


    def _do_record(self, user_id: str, chars: int, direction: str, engine: str, latency_ms: int):
        """实际写入（在守护线程中运行）"""
        month_key = datetime.now(timezone.utc).strftime(MONTH_KEY_FMT)

        # 1. Redis：原子计数（用于实时限流查询）
        if self._redis:
            try:
                redis_key = f"usage:{user_id}:{month_key}:chars"
                pipe = self._redis.pipeline()
                pipe.incrby(redis_key, chars)
                pipe.expire(redis_key, 60 * 60 * 24 * 35)  # 35 天后过期（跨月安全）
                pipe.execute()
            except Exception as e:
                print(f"[用量] Redis 写入失败: {e}")

        # 2. SQLite：持久归档
        if self._db_session_factory:
            try:
                from auth.models import UsageRecord
                db = self._db_session_factory()
                record = UsageRecord(
                    user_id=user_id,
                    direction=direction,
                    chars=chars,
                    engine=engine,
                    latency_ms=latency_ms,
                )
                db.add(record)
                db.commit()
                db.close()
            except Exception as e:
                print(f"[用量] SQLite 写入失败: {e}")

    # ─── 查询 ────────────────────────────────────────────────────

    def get_monthly_chars(self, user_id: str, month: str = None) -> int:
        """
        获取用户当月翻译字符数。
        month 格式: "2026-03"（默认当前月）
        """
        if month is None:
            month = datetime.now(timezone.utc).strftime(MONTH_KEY_FMT)

        # 优先 Redis（最快）
        if self._redis:
            try:
                redis_key = f"usage:{user_id}:{month}:chars"
                val = self._redis.get(redis_key)
                return int(val) if val else 0
            except Exception:
                pass

        # 降级：从 SQLite 聚合
        if self._db_session_factory:
            try:
                from auth.models import UsageRecord
                from sqlalchemy import func
                db = self._db_session_factory()
                year, mon = month.split("-")
                total = db.query(func.sum(UsageRecord.chars)).filter(
                    UsageRecord.user_id == user_id,
                    func.strftime("%Y", UsageRecord.created_at) == year,
                    func.strftime("%m", UsageRecord.created_at) == mon.zfill(2),
                ).scalar()
                db.close()
                return int(total or 0)
            except Exception as e:
                print(f"[用量] SQLite 查询失败: {e}")

        return 0

    def get_monthly_minutes(self, user_id: str, month: str = None) -> float:
        """获取当月翻译分钟数（chars / 150）"""
        return round(chars_to_minutes(self.get_monthly_chars(user_id, month)), 1)

    def check_quota(self, user_id: str, plan: str) -> dict:
        """
        检查用户是否超出套餐配额。

        Returns:
            {
                "allowed": bool,
                "used_minutes": float,
                "limit_minutes": float | None,   # None = 无限制
                "remaining_minutes": float | None,
            }
        """
        from auth.models import PLANS
        plan_info = PLANS.get(plan, PLANS["free"])
        limit = plan_info["minutes_per_month"]   # None = 无限制

        used_chars = self.get_monthly_chars(user_id)
        used_minutes = chars_to_minutes(used_chars)

        if limit is None:
            return {
                "allowed": True,
                "used_minutes": round(used_minutes, 1),
                "limit_minutes": None,
                "remaining_minutes": None,
            }

        remaining = max(0.0, limit - used_minutes)
        return {
            "allowed": remaining > 0,
            "used_minutes": round(used_minutes, 1),
            "limit_minutes": limit,
            "remaining_minutes": round(remaining, 1),
        }

    def get_stats(self, user_id: str, months: int = 3) -> list:
        """获取最近 N 个月的用量统计（用于控制台展示）"""
        from datetime import date
        import calendar

        results = []
        now = datetime.now(timezone.utc)

        for i in range(months):
            # 计算第 i 个月（0 = 当月）
            if now.month - i <= 0:
                year = now.year - 1
                month = now.month - i + 12
            else:
                year = now.year
                month = now.month - i

            month_str = f"{year}-{month:02d}"
            chars = self.get_monthly_chars(user_id, month_str)
            results.append({
                "month": month_str,
                "chars": chars,
                "minutes": round(chars_to_minutes(chars), 1),
            })

        return results

"""
billing/plans.py
套餐定义（与 auth/models.py 的 PLANS 保持同步）

此模块提供 Stripe Price ID 查找等计费专用功能。
套餐核心定义在 auth/models.py 的 PLANS 字典中，避免循环引用。
"""

import os


# 套餐展示价格（人民币）
PLAN_PRICES_CNY = {
    "free": 0,
    "pro":  99,
    "team": 499,
}

# 套餐展示价格（美元，用于 Stripe 国际结算）
PLAN_PRICES_USD = {
    "free": 0,
    "pro":  14,
    "team": 69,
}


def get_stripe_price_id(plan: str, config: dict) -> str | None:
    """从 config.yaml billing.stripe_price_ids 获取 Price ID"""
    price_ids = config.get("billing", {}).get("stripe_price_ids", {})
    return price_ids.get(plan)


def get_plan_for_stripe_product(product_id: str, config: dict) -> str | None:
    """根据 Stripe Product ID 反查套餐名（Webhook 用）"""
    product_map = config.get("billing", {}).get("stripe_product_map", {})
    return product_map.get(product_id)

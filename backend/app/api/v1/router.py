"""Сборка v1 API."""

from fastapi import APIRouter

from app.api.v1 import (
    access,
    admin_users,
    annual_sales_plans,
    audit,
    auth,
    batches,
    counterparties,
    countries,
    future_counterparties,
    future_products,
    health,
    imports,
    month_results,
    monthly_sales_plans,
    plan_fact,
    products,
    purchase_plans,
    rates,
    sales_plan_corrections,
    sales_plans,
    stock,
    tasks,
    users,
)

api_router = APIRouter()
api_router.include_router(health.router)
api_router.include_router(auth.router)
api_router.include_router(audit.router)
api_router.include_router(users.router)
api_router.include_router(admin_users.router)
api_router.include_router(access.router)
api_router.include_router(products.router)
api_router.include_router(future_products.router)
api_router.include_router(counterparties.router)
api_router.include_router(future_counterparties.router)
api_router.include_router(countries.router)
api_router.include_router(imports.router)
api_router.include_router(rates.router)
api_router.include_router(batches.router)
api_router.include_router(stock.router)
api_router.include_router(sales_plans.router)
api_router.include_router(annual_sales_plans.router)
api_router.include_router(sales_plan_corrections.router)
api_router.include_router(purchase_plans.router)
api_router.include_router(month_results.router)
api_router.include_router(monthly_sales_plans.router)
api_router.include_router(plan_fact.router)
api_router.include_router(tasks.router)

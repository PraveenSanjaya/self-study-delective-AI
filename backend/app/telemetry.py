"""OpenTelemetry. Exports to Azure Application Insights when APPLICATIONINSIGHTS_CONNECTION_STRING is set.

Only request spans/metrics are collected. Request bodies, cookies and headers are not recorded.
"""
import logging

from fastapi import FastAPI

from app.config import get_settings

log = logging.getLogger("app.telemetry")


def setup_telemetry(app: FastAPI) -> None:
    s = get_settings()
    if s.applicationinsights_connection_string:
        try:
            from azure.monitor.opentelemetry import configure_azure_monitor
            from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor

            configure_azure_monitor(connection_string=s.applicationinsights_connection_string)
            FastAPIInstrumentor.instrument_app(app, excluded_urls="api/health,api/ready")
            log.info("Application Insights telemetry enabled")
        except Exception as exc:  # telemetry must never stop the API from starting
            log.warning("telemetry disabled: %s", type(exc).__name__)
    elif s.otlp_enabled:
        from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor

        FastAPIInstrumentor.instrument_app(app, excluded_urls="api/health,api/ready")

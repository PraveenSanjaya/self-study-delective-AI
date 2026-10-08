from functools import lru_cache
from typing import Literal

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    env: str = "development"  # development | test | production
    database_url: str = "postgresql+psycopg://study:study@localhost:5432/study"
    redis_url: str = "redis://localhost:6379/0"
    secret_key: str = "dev-only-change-me"
    # Fernet key (urlsafe base64, 32 bytes). Generate with: python -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"
    encryption_key: str = ""
    cors_origins: str = "http://localhost:5173"
    frontend_url: str = "http://localhost:5173"
    cookie_secure: bool = False
    cookie_samesite: Literal["lax", "strict", "none"] = "lax"
    session_ttl_hours: int = 24 * 14
    lease_ttl_seconds: int = 45
    auth_rate_limit_attempts: int = 8
    auth_rate_limit_window_seconds: int = 300
    demo_mode: bool = False

    google_client_id: str = ""
    google_client_secret: str = ""
    google_redirect_uri: str = "http://localhost:8000/api/integrations/google/callback"

    applicationinsights_connection_string: str = Field(default="")
    otlp_enabled: bool = False

    @property
    def cors_origin_list(self) -> list[str]:
        return [o.strip() for o in self.cors_origins.split(",") if o.strip()]

    @property
    def is_production(self) -> bool:
        return self.env == "production"

    @property
    def google_configured(self) -> bool:
        return bool(self.google_client_id and self.google_client_secret and self.encryption_key)


@lru_cache
def get_settings() -> Settings:
    return Settings()

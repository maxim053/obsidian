import os
from django.core.exceptions import ImproperlyConfigured
from .guard import validate, secret, ConfigurationError
if os.environ.get('BASEWORK_PROFILE') == 'basework-server':
    from .server_guard import validate
try:
    EFFECTIVE = validate(os.environ)
    SECRET_KEY = secret(os.environ["DJANGO_SECRET_KEY_FILE"])
    DB_PASSWORD = secret(os.environ["DB_PASSWORD_FILE"])
except (ConfigurationError, OSError) as exc:
    raise ImproperlyConfigured(str(exc)) from None
DEBUG = False
ENVIRONMENT = EFFECTIVE["environment"]
ALLOWED_HOSTS = ["127.0.0.1", "localhost", "web", "testserver"] if EFFECTIVE["mode"] == "test" else ["127.0.0.1", "localhost", "web"]
ROOT_URLCONF = "config.urls"
WSGI_APPLICATION = "config.wsgi.application"
INSTALLED_APPS = ["django.contrib.auth", "django.contrib.contenttypes", "django.contrib.sessions", "rest_framework", "ownership", "accounts"]
AUTH_USER_MODEL = "ownership.User"
MIDDLEWARE = ["django.middleware.security.SecurityMiddleware", "django.contrib.sessions.middleware.SessionMiddleware", "django.middleware.common.CommonMiddleware", "django.middleware.csrf.CsrfViewMiddleware", "django.contrib.auth.middleware.AuthenticationMiddleware"]
DATABASES = {"default": {"ENGINE": "django.db.backends.postgresql", "HOST": EFFECTIVE["DB_HOST"], "PORT": EFFECTIVE["DB_PORT"], "NAME": EFFECTIVE["DB_NAME"], "USER": EFFECTIVE["DB_USER"], "PASSWORD": DB_PASSWORD, "OPTIONS": {"connect_timeout": 5, "options": "-c statement_timeout=5000 -c lock_timeout=2000"}, "TEST": {"NAME": "test_" + EFFECTIVE["DB_NAME"]}}}
REST_FRAMEWORK = {"DEFAULT_AUTHENTICATION_CLASSES": [], "DEFAULT_PERMISSION_CLASSES": [], "UNAUTHENTICATED_USER": None, "DEFAULT_RENDERER_CLASSES": ["rest_framework.renderers.JSONRenderer"]}
EMAIL_BACKEND = "django.core.mail.backends.locmem.EmailBackend"
SESSION_COOKIE_NAME = "mw_" + ENVIRONMENT + "_session"
SESSION_COOKIE_DOMAIN = None
SESSION_COOKIE_SECURE = ENVIRONMENT != "local"
SESSION_COOKIE_HTTPONLY = True
CSRF_COOKIE_SECURE = ENVIRONMENT != "local"
SESSION_COOKIE_SAMESITE = "Lax"
CSRF_TRUSTED_ORIGINS = []
SECURE_CONTENT_TYPE_NOSNIFF = True
TIME_ZONE = "UTC"
USE_TZ = True
DEFAULT_AUTO_FIELD = "django.db.models.BigAutoField"
from accounts.policy import *  # noqa: F403 -- explicit shared synthetic E2-05 policy
from account_security.configuration import configure
configure(globals())
# Personal sessions require MFA for owners; explicit grants are enabled below.

INSTALLED_APPS += ["access_control"]
ACCESS_CONTROL_ENABLED = True

# E2-08 is mandatory for this revision; absence of the dedicated key is a
# deployment error, never a reason to fall back to the pre-isolation web.
INSTALLED_APPS += ['data_isolation']
INSTALLED_APPS += ['basework']
BASEWORK_ENABLED = True
BASEWORK_FAQ_URL = os.environ.get('BASEWORK_FAQ_URL', '')
BASEWORK_ROOMS_URL = os.environ.get('BASEWORK_ROOMS_URL', '')
BASEWORK_ROOMS_KEY_FILE = os.environ.get('BASEWORK_ROOMS_KEY_FILE', '')
BASEWORK_ROOMS_WRITES = os.environ.get('BASEWORK_ROOMS_WRITES') == '1'
from basework.oidc_configuration import configure as configure_oidc
configure_oidc(globals())
ISOLATION_ENABLED = True
ISOLATION_KEY_FILE = os.environ.get('ISOLATION_KEY_FILE')
MIDDLEWARE.insert(0, 'data_isolation.middleware.IsolationBoundary')
MIDDLEWARE.append('data_isolation.middleware.ActorContext')
if EFFECTIVE['mode'] == 'web':
    if ISOLATION_KEY_FILE != '/run/secrets/isolation_signing_key':
        raise ImproperlyConfigured('Isolation signing key mount required')
    from pathlib import Path
    try:
        if len(Path(ISOLATION_KEY_FILE).read_bytes()) != 32:
            raise ValueError()
    except (OSError, ValueError):
        raise ImproperlyConfigured('Isolation signing key unavailable') from None

from django.urls import include, path
from rest_framework.decorators import api_view
from rest_framework.response import Response
from django.db import connection
from django.conf import settings

@api_view(["GET"])
def live(request):
    return Response({"status": "ok"})

@api_view(["GET"])
def ready(request):
    try:
        with connection.cursor() as cursor:
            cursor.execute("SELECT 1")
            cursor.execute("SELECT app, name FROM django_migrations")
            migrated = {
                ("contenttypes", "0002_remove_content_type_name"),
                ("ownership", "0002_postgresql_ownership_guards"),
                ("accounts", "0002_immutable_invitation"),
                ("sessions", "0001_initial"),
            }.issubset(set(cursor.fetchall()))
        if getattr(settings, "ACCESS_CONTROL_ENABLED", False):
            with connection.cursor() as cursor:
                cursor.execute("SELECT count(*) FROM django_migrations WHERE app='access_control' AND name='0002_access_guards'")
                migrated = migrated and cursor.fetchone()[0] == 1
        if not migrated:
            return Response({"status": "not-ready"}, status=503)
        if getattr(settings, 'ISOLATION_ENABLED', False) and connection.vendor == 'postgresql':
            from data_isolation.sql import TABLES
            with connection.cursor() as cursor:
                cursor.execute('SELECT mw_isolation.claims() IS NOT NULL')
                if cursor.fetchone() != (True,):
                    return Response({'status': 'not-ready'}, status=503)
                cursor.execute("SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace "
                               "WHERE n.nspname='public' AND c.relname=ANY(%s) AND c.relrowsecurity AND c.relforcerowsecurity", [list(TABLES)])
                if cursor.fetchone()[0] != len(TABLES):
                    return Response({'status': 'not-ready'}, status=503)
                cursor.execute("SELECT count(*) FROM django_migrations WHERE app='data_isolation' AND name='0002_financial_operations'")
                if cursor.fetchone() != (1,):
                    return Response({'status': 'not-ready'}, status=503)
                from tools.financial_web_contract import verify as verify_finance
                verify_finance(cursor)
        if getattr(settings, "ACCOUNT_SECURITY_ENABLED", False):
            from account_security.crypto import cipher
            from account_security.models import Authenticator
            cipher()
            # Detect a valid-format but wrong key against existing encrypted data.
            Authenticator.objects.only("key").first()
            with connection.cursor() as cursor:
                cursor.execute("SELECT count(*) FROM django_migrations WHERE app='account_security' AND name='0002_revocation_guards'")
                if cursor.fetchone()[0] != 1:
                    return Response({"status": "not-ready"}, status=503)
        if getattr(settings, 'BASEWORK_ENABLED', False):
            from basework.models import IdentityBinding, FederatedSession, ApplicationAccess
            for model in (IdentityBinding, FederatedSession, ApplicationAccess):
                model.objects.exists()
            with connection.cursor() as cursor:
                cursor.execute("SELECT count(*) FROM django_migrations WHERE app='basework' AND name='0007_external_ads'")
                if cursor.fetchone() != (1,):
                    return Response({'status': 'not-ready'}, status=503)
                if connection.vendor == 'postgresql':
                    if getattr(settings, 'BASEWORK_OIDC_ENABLED', False):
                        from tools.basework_oidc_contract import verify as verify_oidc
                        verify_oidc(cursor)
                    cursor.execute("SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace "
                                   "WHERE n.nspname='public' AND c.relname IN "
                                   "('basework_identitybinding','basework_federatedsession','basework_applicationaccess') "
                                   "AND c.relrowsecurity AND c.relforcerowsecurity")
                    if cursor.fetchone() != (3,):
                        return Response({'status': 'not-ready'}, status=503)
        if getattr(settings, 'CENTRAL_ENABLED', False):
            from central.health import ready as central_ready
            with connection.cursor() as cursor:
                if not central_ready(cursor):
                    return Response({'status': 'not-ready'}, status=503)
    except Exception:
        return Response({"status": "not-ready"}, status=503)
    return Response({"status": "ready"})

urlpatterns = [path("api/v1/health/live", live), path("api/v1/health/ready", ready), path("auth/", include("accounts.urls"))]
if getattr(settings, 'CENTRAL_ENABLED', False):
    from central import views as central_views
    urlpatterns += [path('api/v1/central/', include('central.urls')),
        path('auth/basework/users/', central_views.panel),
        path('auth/basework/access', central_views.invitation),
        path('auth/central/', central_views.panel),
        path('auth/central/probe/<slug:application>/', central_views.probe)]
if getattr(settings, 'CENTRAL_EMBED_ENABLED', False):
    from central import embed
    urlpatterns += [path('api/v1/central/shell', embed.catalog), path('api/v1/central/activity', embed.activity), path('assets/<str:name>', embed.asset),
        path('', embed.page), path('basework/', embed.page), path('basework/<path:route>', embed.page),
        path('apps/<path:route>', embed.page), path('basework-icon.svg', embed.icon),
        path('rooms-light.svg', embed.room_svg, {'variant': 'light'}),
        path('rooms-dark.svg', embed.room_svg, {'variant': 'dark'}),
        path('fonts/golos-text.ttf', embed.theme_font)]
if getattr(settings, "ACCOUNT_SECURITY_ENABLED", False):
    urlpatterns.append(path("auth/", include("account_security.urls")))

# Предметные HTTP-маршруты Marketplace не входят в извлечённую платформу.

if getattr(settings, 'BASEWORK_ENABLED', False):
    urlpatterns.append(path('api/v1/basework/', include('basework.urls')))
    from basework import oidc_views
    from basework.password_views import BaseWorkLogin, personal_access
    from basework import user_admin_views
    urlpatterns += [
        path('auth/basework/login', BaseWorkLogin.as_view(), name='basework_login'),
        path('auth/basework/access', personal_access, name='basework_personal_access'),
        path('auth/basework/users/', user_admin_views.users),
        path('auth/basework/users/new/', user_admin_views.create_user),
        path('auth/basework/users/<uuid:user_id>/', user_admin_views.user_detail),
        path('auth/basework/oidc/login', oidc_views.login),
        path('auth/basework/oidc/callback', oidc_views.callback),
        path('auth/basework/oidc/mfa', oidc_views.mfa),
    ]

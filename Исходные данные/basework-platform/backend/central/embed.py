"""Документ host и безопасная часть реестра; предметный интерфейс остаётся у app."""
import re
from datetime import timedelta
from django.conf import settings
from django.db import DatabaseError, connection, transaction
from django.http import HttpResponse,HttpResponseRedirect,JsonResponse
from django.middleware.csrf import get_token
from django.views.decorators.http import require_GET,require_POST
from django.views.decorators.csrf import csrf_protect
from django.utils import timezone
from account_security.models import AccountSession
from . import services
from .models import Application,AppAdministrator,Profile
from .views import api,authenticated,parse_json


@api
@require_GET
def catalog(request):
    if not request.user.is_authenticated:
        return JsonResponse({'error':'anonymous'},status=401)
    authenticated(request)
    apps=[]
    for app in Application.objects.exclude(pk='basework').filter(enabled=True).order_by('pk'):
        if not services.explain(request.user.pk,app.pk,'open')['allowed']:continue
        manifest=app.manifest
        apps.append({'id':app.pk,'title':manifest['title'],'origin':manifest['ui_origin'],
            'embedPath':manifest['embed_path'],'contract':manifest['contract_major'],
            'version':manifest['ui_release'],'themeVersion':manifest['theme_version'],
            'capabilities':manifest['capabilities'],'routes':manifest.get('routes',[]),
            'generation':app.generation})
    profile=Profile.objects.get(pk=request.user.pk)
    return JsonResponse({'user':{'id':str(profile.pk),'name':profile.display_name},'applications':apps,
        'csrfToken':get_token(request),'canAdminister':services.main_admin(request.user)
            or AppAdministrator.objects.filter(user=request.user,active=True).exists()})


@api
@require_POST
@csrf_protect
def activity(request):
    authenticated(request)
    raw = parse_json(request)
    if set(raw) not in (set(), {'presence'}):
        raise ValueError()
    presence = services.validate_presence_payload(raw['presence'], require_activity=False) if 'presence' in raw else None
    now = timezone.now()
    updated = AccountSession.objects.filter(
        pk=request.security_session.pk,
        revoked_at__isnull=True,
        last_seen__gt=now - timedelta(seconds=settings.SECURITY_IDLE_SECONDS),
    ).update(last_seen=now)
    if not updated:
        return JsonResponse({'error': 'session_expired'}, status=403)
    if presence is not None and connection.vendor == 'postgresql':
        try:
            # Изолируем ошибку присутствия savepoint-ом, чтобы не прервать обновление сессии.
            with transaction.atomic():
                services.presence_ping({**presence, 'activity': True})
        except DatabaseError:
            pass
    return JsonResponse({'status': 'ok'})


@api
@require_GET
def page(request,route=''):
    # Прежние ссылки из оболочки и адрес старого FAQ сохраняют назначение.
    normalized = request.path.rstrip('/')
    if normalized in {'/basework/apps/faq', '/basework/apps/rooms'}:
        return HttpResponseRedirect('/apps/' + normalized.rsplit('/', 1)[1] + '/overview')
    if normalized == '/apps/bloggers' or normalized.startswith('/apps/bloggers/') or normalized == '/basework/apps/bloggers':
        return HttpResponseRedirect('/apps/external-ads/overview')
    path=settings.FRONTEND_DIST/'index.html'
    if not path.is_file():return HttpResponse('Оболочка ещё не собрана.',status=503,content_type='text/plain; charset=utf-8')
    origins=sorted({app.manifest['ui_origin'] for app in Application.objects.filter(enabled=True).exclude(pk__in=('basework', 'office'))})
    response=HttpResponse(path.read_bytes(),content_type='text/html; charset=utf-8')
    response['Content-Security-Policy']="default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' wss: ws:; frame-src "+(' '.join(origins) or "'none'")+"; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
    response['Permissions-Policy']='camera=(), microphone=(self), geolocation=()'
    return response


@api
@require_GET
def asset(request,name):
    if not re.fullmatch(r'[A-Za-z0-9_-]+\.(js|css)',name):return HttpResponse(status=404)
    path=settings.FRONTEND_DIST/'assets'/name
    if not path.is_file():return HttpResponse(status=404)
    return HttpResponse(path.read_bytes(),content_type='text/javascript' if name.endswith('.js') else 'text/css')


@api
@require_GET
def theme_font(request):
    path = settings.FRONTEND_DIST / 'fonts' / 'golos-text.ttf'
    if not path.is_file():
        return HttpResponse(status=404)
    return HttpResponse(path.read_bytes(), content_type='font/ttf')


@api
@require_GET
def icon(request):
    return HttpResponse((settings.FRONTEND_DIST/'basework-icon.svg').read_bytes(),content_type='image/svg+xml')


@api
@require_GET
def room_svg(request, variant):
    if variant not in {'light', 'dark'}:
        return HttpResponse(status=404)
    path = settings.FRONTEND_DIST / f'rooms-{variant}.svg'
    if not path.is_file():
        return HttpResponse(status=404)
    return HttpResponse(path.read_bytes(), content_type='image/svg+xml')

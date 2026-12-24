"""API П2: центральные формы с CSRF, отдельные серверные методы с ключом приложения."""
import json
import re
import secrets
import uuid
from datetime import date
from functools import wraps
from django import forms
from django.conf import settings
from django.contrib.auth.hashers import make_password
from django.core.exceptions import PermissionDenied, ValidationError
from django.db import DatabaseError
from django.http import JsonResponse
from django.middleware.csrf import get_token
from django.utils.crypto import salted_hmac
from urllib.parse import quote
from django.shortcuts import render, redirect
from django.views.decorators.csrf import csrf_protect, csrf_exempt
from django.views.decorators.debug import sensitive_post_parameters, sensitive_variables
from django.views.decorators.http import require_GET, require_POST
from accounts.limits import allow_attempt
from account_security import services as security
from basework.password_forms import PersonalSetPasswordForm
from ownership.models import User
from . import services
from .models import Application


class AdministratorAssignmentError(Exception):
    pass


def api(view):
    @wraps(view)
    def wrapped(request, *args, **kwargs):
        request_id = uuid.uuid4().hex
        try:
            if not request.is_secure():
                raise PermissionDenied()
            response = view(request, *args, **kwargs)
        except PermissionDenied:
            response = JsonResponse({'error': 'denied', 'request_id': request_id}, status=403)
        except AdministratorAssignmentError as exc:
            response = JsonResponse({'error': str(exc), 'request_id': request_id}, status=400)
        except (ValueError, TypeError, KeyError, ValidationError):
            response = JsonResponse({'error': 'invalid_request', 'request_id': request_id}, status=400)
        except DatabaseError as exc:
            cause = exc.__cause__
            code = getattr(cause, 'sqlstate', '')
            message = str(cause).splitlines()[0] if cause else ''
            safe = {'central_confirmation_required', 'central_last_administrator', 'central_stale_revision',
                    'central_stale_registration', 'central_mfa_enrollment_required', 'central_session_invalid',
                    'central_primary_protected', 'central_admin_transition_required',
                    'central_undo_unavailable', 'central_undo_conflict'}
            error = message if message in safe else 'denied' if code == '42501' else 'invalid_request' if code in {'22023','22P02','23505','23502'} else 'access_unavailable'
            status = 409 if code in {'40001', '23505'} or error in {'central_last_administrator', 'central_undo_unavailable', 'central_admin_transition_required'} else 403 if code == '42501' or error == 'central_confirmation_required' else 400 if code in {'22023','22P02','23502'} or error == 'invalid_request' else 503
            response = JsonResponse({'error': error, 'request_id': request_id}, status=status)
        response['Cache-Control'] = 'no-store, private'
        response['X-Request-ID'] = request_id
        response['Referrer-Policy'] = 'same-origin'
        return response
    return wrapped


def parse_json(request):
    if request.content_type != 'application/json' or len(request.body) > 32768:
        raise ValueError()
    def unique(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError()
            result[key] = value
        return result
    value = json.loads(request.body, object_pairs_hook=unique)
    if type(value) is not dict:
        raise ValueError()
    return value


def body(request, keys):
    value = parse_json(request)
    if set(value) != set(keys):
        raise ValueError()
    if 'contract' in keys and (type(value['contract']) is not int or value['contract'] != 1):
        raise ValueError('invalid_contract')
    return value


def authenticated(request):
    if not request.user.is_authenticated or request.security_session is None or request.security_session.level != 'full':
        raise PermissionDenied()
    if not security.record_valid(request.security_session, request.user, security.state_for(request.user)):
        raise PermissionDenied()


@api
@require_GET
def state(request):
    authenticated(request)
    return JsonResponse({**services.admin_state(request.user), 'csrfToken': get_token(request)})


@api
@require_GET
def history(request):
    authenticated(request)
    _, apps = services.administration(request.user)
    return JsonResponse(services.audit_page(apps, request.GET.get('cursor')))


@api
@require_POST
@csrf_protect
def undo(request):
    authenticated(request)
    value = body(request, {'event', 'revision'})
    return JsonResponse(services.undo(value['event'], value['revision']))


@api
@require_POST
@csrf_protect
@sensitive_post_parameters()
def change(request):
    authenticated(request)
    value = body(request, {'operation', 'payload', 'revision'})
    operation, payload = value['operation'], value['payload']
    try:
        return JsonResponse(services.change(operation, payload, value['revision']))
    except DatabaseError as exc:
        cause = exc.__cause__
        if (operation != 'administrator' or payload['active'] is not True
                or getattr(cause, 'sqlstate', None) != '22023'
                or str(cause).partition('\n')[0] != 'central_invalid_user'):
            raise
        # До этого отказа база уже проверила право главного администратора.
        target = User.objects.only('is_active', 'archived_at', 'password').filter(pk=payload['user']).first()
        if target is None:
            code = 'central_administrator_state_changed'
        elif target.archived_at is not None:
            code = 'central_administrator_archived'
        elif not target.is_active:
            code = 'central_administrator_inactive'
        elif not target.has_usable_password():
            code = 'central_administrator_password_required'
        else:
            code = 'central_administrator_state_changed'
        raise AdministratorAssignmentError(code) from exc


@api
@require_POST
@csrf_protect
def explain(request):
    authenticated(request)
    p = body(request, {'user', 'application', 'action', 'resource_type', 'resource_id'})
    return JsonResponse(services.explain(p['user'], p['application'], p['action'], p['resource_type'], p['resource_id']))


@api
@require_POST
@csrf_protect
def launch(request):
    authenticated(request)
    p = body(request, {'app', 'origin', 'attempt', 'challenge', 'channel', 'contract'})
    browser = None
    if getattr(settings, 'CENTRAL_EMBED_ENABLED', False):
        browser = request.COOKIES.get(getattr(settings, 'CENTRAL_BROWSER_COOKIE', 'basework_browser_v1'), '')
        if not re.fullmatch(r'[A-Za-z0-9_-]{43}', browser):
            browser = secrets.token_urlsafe(32)
        p['browser_scope'] = salted_hmac('basework.browser.v1', p['app'] + ':' + browser, algorithm='sha256').hexdigest()
    code = secrets.token_urlsafe(32)
    services.sql('central_launch', p, security.digest(code))
    response = JsonResponse({'code': code, 'expiresIn': 20, 'v': 1, 'aud': p['app'], 'iss': settings.CENTRAL_ISSUER})
    if browser is not None:
        response.set_cookie(getattr(settings, 'CENTRAL_BROWSER_COOKIE', 'basework_browser_v1'), browser, max_age=7*86400, secure=True, httponly=True, samesite='Strict', path='/')
    return response


@csrf_exempt
@api
@require_POST
@sensitive_post_parameters()
@sensitive_variables()
def redeem(request):
    p = body(request, {'code', 'attempt', 'verifier', 'channel', 'origin', 'contract', 'aud', 'iss'})
    if p['iss'] != settings.CENTRAL_ISSUER:
        raise PermissionDenied()
    with services.service_scope(request):
        sid = secrets.token_urlsafe(32)
        result = services.sql('central_redeem', p, security.digest(p['code']), security.digest(sid))
        return JsonResponse({**result, 'sid': sid, 'iss': settings.CENTRAL_ISSUER})


@csrf_exempt
@api
@require_POST
@sensitive_post_parameters()
def authorize(request):
    p = body(request, {'sid', 'sub', 'assignment_revision', 'session_generation', 'action',
                       'resource_type', 'resource_id', 'contract', 'aud', 'iss'})
    if p['iss'] != settings.CENTRAL_ISSUER:
        raise PermissionDenied()
    with services.service_scope(request):
        result = services.sql('central_authorize', p, security.digest(p['sid']))
        return JsonResponse({**result, 'iss': settings.CENTRAL_ISSUER}, status=200 if result['allowed'] else 403)


@csrf_exempt
@api
@require_POST
@sensitive_post_parameters()
def authorize_batch(request):
    p = body(request, {'sid', 'sub', 'assignment_revision', 'session_generation',
                       'checks', 'contract', 'aud', 'iss'})
    if p['iss'] != settings.CENTRAL_ISSUER:
        raise PermissionDenied()
    checks = p.pop('checks')
    if type(checks) is not list or not 1 <= len(checks) <= 64:
        raise ValueError()
    for check in checks:
        if (type(check) is not dict or set(check) != {'action', 'resource_type', 'resource_id'}
                or any(type(v) is not str or len(v) > 128 for v in check.values())):
            raise ValueError()
    with services.service_scope(request) as app:
        if p['aud'] != app:
            raise PermissionDenied()
        # Каждый элемент проходит прежнюю SQL-функцию и отдельную подпись точного SQL.
        # Набор не сохраняется между запросами и не заменяет заключительную проверку commit.
        results = [services.sql('central_authorize', {**p, **check}, security.digest(p['sid']))
                   for check in checks]
        fields = ('v', 'aud', 'subject_uuid', 'allowed', 'reason_code')
        return JsonResponse({'v': 1, 'aud': app, 'iss': settings.CENTRAL_ISSUER,
                             'checks': [{'check': check, 'decision': {key: result[key] for key in fields}}
                                        for check, result in zip(checks, results)]})


@csrf_exempt
@api
@require_POST
@sensitive_post_parameters()
def directory(request):
    p = body(request, {'aud', 'iss', 'contract'})
    if p['iss'] != settings.CENTRAL_ISSUER:
        raise PermissionDenied()
    with services.service_scope(request) as app:
        if p['aud'] != app:
            raise PermissionDenied()
        result = services.sql('central_directory')
        return JsonResponse({**result, 'iss': settings.CENTRAL_ISSUER})


@csrf_exempt
@api
@require_POST
@sensitive_post_parameters()
def job_issue(request):
    p = body(request, {'sid', 'sub', 'assignment_revision', 'session_generation',
                       'job_id', 'binding_sha256', 'action', 'aud', 'iss', 'contract'})
    validate_job_payload(p)
    if (type(p['sid']) is not str or not re.fullmatch(r'[A-Za-z0-9_-]{43}',p['sid'])
        or any(type(p[k]) is not int or p[k]<0 for k in ('assignment_revision','session_generation'))):
        raise ValueError()
    if p['iss'] != settings.CENTRAL_ISSUER:
        raise PermissionDenied()
    with services.service_scope(request):
        result = services.sql('central_job_issue', p, security.digest(p['sid']))
        return JsonResponse({**result, 'iss': settings.CENTRAL_ISSUER})


@csrf_exempt
@api
@require_POST
@sensitive_post_parameters()
def job_authorize(request):
    p = body(request, {'sub', 'job_id', 'binding_sha256', 'action', 'aud', 'iss', 'contract'})
    validate_job_payload(p)
    if p['iss'] != settings.CENTRAL_ISSUER:
        raise PermissionDenied()
    with services.service_scope(request):
        result = services.sql('central_job_authorize', p)
        return JsonResponse({**result, 'iss': settings.CENTRAL_ISSUER}, status=200 if result['allowed'] else 403)


def validate_job_payload(p):
    if (any(type(p[k]) is not str for k in ('sub','job_id','binding_sha256','action','aud','iss'))
        or str(uuid.UUID(p['sub'])) != p['sub'] or not re.fullmatch(r'[a-f0-9]{32}',p['job_id'])
        or not re.fullmatch(r'[a-f0-9]{64}',p['binding_sha256']) or p['action'] not in {'integrations.refresh','ambassadors.check','ambassadors.collect'}):
        raise ValueError()


def scheduled_job(request, operation):
    p = body(request, {'sub', 'job_id', 'binding_sha256', 'action', 'scheduled_for', 'aud', 'iss', 'contract'})
    validate_job_payload(p)
    if (p['action'] != 'integrations.refresh' or type(p['scheduled_for']) is not str
            or date.fromisoformat(p['scheduled_for']).isoformat() != p['scheduled_for']):
        raise ValueError()
    if p['iss'] != settings.CENTRAL_ISSUER:
        raise PermissionDenied()
    with services.service_scope(request):
        result = services.sql('central_scheduled_job_'+operation, p)
        return JsonResponse({**result, 'iss': settings.CENTRAL_ISSUER}, status=200 if result['allowed'] else 403)


@csrf_exempt
@api
@require_POST
@sensitive_post_parameters()
def scheduled_job_issue(request):
    return scheduled_job(request, 'issue')


@csrf_exempt
@api
@require_POST
@sensitive_post_parameters()
def scheduled_job_authorize(request):
    return scheduled_job(request, 'authorize')


def _clean_paste(value):
    return re.sub(r'[\s\u200b\u200c\u200d\ufeff]+', '', value or '')


class InvitationForm(forms.Form):
    username = forms.CharField(
        label='Логин',
        max_length=128,
        widget=forms.TextInput(attrs={
            'autocomplete': 'username',
            'autocapitalize': 'none',
            'autocorrect': 'off',
            'spellcheck': 'false',
        }),
    )
    code = forms.CharField(
        label='Одноразовый код',
        max_length=128,
        widget=forms.TextInput(attrs={
            'autocomplete': 'off',
            'autocapitalize': 'none',
            'autocorrect': 'off',
            'spellcheck': 'false',
        }),
    )
    new_password1 = forms.CharField(
        label='Новый пароль',
        max_length=512,
        strip=False,
        help_text='От 6 символов. Не используйте только цифры, логин или слишком простые пароли (например, qwerty).',
        widget=forms.PasswordInput(attrs={'autocomplete': 'new-password', 'minlength': '6'}),
    )
    new_password2 = forms.CharField(
        label='Повторите пароль',
        max_length=512,
        strip=False,
        widget=forms.PasswordInput(attrs={'autocomplete': 'new-password', 'minlength': '6'}),
    )

    def clean_username(self):
        value = _clean_paste(self.cleaned_data.get('username'))
        if not value or len(value) > 64:
            raise forms.ValidationError('Проверьте логин.')
        return value

    def clean_code(self):
        value = _clean_paste(self.cleaned_data.get('code'))
        if not value or len(value) > 64:
            raise forms.ValidationError('Проверьте одноразовый код.')
        return value


@api
@csrf_protect
@sensitive_post_parameters()
@sensitive_variables()
def invitation(request):
    if request.method not in {'GET', 'POST'}:
        return JsonResponse({'error': 'method_not_allowed'}, status=405)
    prefill = _clean_paste(request.GET.get('username', ''))[:64] if request.method == 'GET' else ''
    form = InvitationForm(request.POST if request.method == 'POST' else None,
                          initial={'username': prefill} if prefill else None)
    done, status, login_url = False, 200, '/auth/basework/login'
    if request.method == 'POST':
        if set(request.POST)-{'csrfmiddlewaretoken'} != set(form.fields) or any(len(request.POST.getlist(k))!=1 for k in form.fields):
            form.add_error(None, 'Проверьте поля формы.')
            status = 400
        elif form.is_valid():
            login = form.cleaned_data['username']
            user = (User.objects.filter(username=login, is_active=True, archived_at__isnull=True).first()
                    or User.objects.filter(username__iexact=login, is_active=True, archived_at__isnull=True).first())
            password_form = PersonalSetPasswordForm(
                user or User(username=login), form.cleaned_data, central_invitation=True,
            )
            if not password_form.is_valid():
                for key, errors in password_form.errors.items():
                    for error in errors:
                        form.add_error(key if key in form.fields else None, error)
                status = 400
            elif not allow_attempt('central_invitation', request.META.get('REMOTE_ADDR', ''), login.lower()[:64]):
                form.add_error(None, 'Слишком много попыток. Попробуйте позже.')
                status = 429
            elif user is None:
                form.add_error(None, 'Код недействителен, использован или истёк.')
                status = 400
            else:
                try:
                    services.sql('central_accept_invitation', user.username, security.digest(form.cleaned_data['code']),
                                 make_password(form.cleaned_data['new_password1']))
                    done = True
                    login_url = '/auth/basework/login?username=' + quote(user.username, safe='').replace('.', '%2E')
                    form = InvitationForm()
                except DatabaseError:
                    form.add_error(None, 'Код недействителен, использован или истёк.')
                    status = 400
        else:
            status = 400
    return render(request, 'central/invitation.html', {'form': form, 'done': done, 'login_url': login_url}, status=status)


@api
@require_GET
def presence(request):
    authenticated(request)
    if not services.can_view_presence(request.user):
        raise PermissionDenied()
    if set(request.GET.keys()) - {'date', 'days'} or any(len(request.GET.getlist(k)) > 1 for k in request.GET):
        raise ValueError()
    raw_date = request.GET.get('date', '').strip()
    target_date = None
    if raw_date:
        target_date = date.fromisoformat(raw_date)
        if target_date.isoformat() != raw_date:
            raise ValueError()
    raw_days = request.GET.get('days', '1').strip()
    if not re.fullmatch(r'[0-9]{1,2}', raw_days):
        raise ValueError()
    days = int(raw_days)
    if not 1 <= days <= 31:
        raise ValueError()
    return JsonResponse(services.presence_overview(target_date, days))


@api
@require_POST
@csrf_protect
def presence_ping(request):
    authenticated(request)
    p = services.validate_presence_payload(body(request, {'tab', 'section', 'app', 'path', 'visible', 'activity'}))
    return JsonResponse(services.presence_ping(p))


@api
@require_POST
@csrf_protect
def presence_leave(request):
    authenticated(request)
    if len(request.body) > 4096:
        raise ValueError()
    if request.content_type == 'application/json':
        p = body(request, {'tab'})
        tab = p['tab']
    else:
        if set(request.POST.keys()) - {'csrfmiddlewaretoken', 'tab'} or len(request.POST.getlist('tab')) > 1:
            raise ValueError()
        tab = request.POST.get('tab', '')
    if type(tab) is not str or (tab != '' and not re.fullmatch(r'[a-f0-9]{32}', tab)):
        raise ValueError()
    return JsonResponse(services.presence_leave(tab))


@api
@require_GET
def panel(request):
    authenticated(request)
    main, apps = services.administration(request.user)
    return render(request, 'central/panel.html', {
        'main': main,
        'apps': apps,
        'can_view_presence': services.can_view_presence(request.user),
    })


@api
@require_GET
def probe(request, application):
    authenticated(request)
    if not services.explain(request.user.pk, application, 'open')['allowed']:
        raise PermissionDenied()
    app = Application.objects.get(pk=application, enabled=True)
    return render(request, 'central/probe.html', {'application': {'id': app.pk, 'origin': app.manifest['ui_origin']}})

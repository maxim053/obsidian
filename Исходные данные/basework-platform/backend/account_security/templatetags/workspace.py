"""Подключение той же собранной оболочки к штатным серверным формам."""
import re
from html.parser import HTMLParser

from django import template
from django.conf import settings

register = template.Library()


class WorkspaceAssets(HTMLParser):
    def __init__(self):
        super().__init__()
        self.scripts = []
        self.styles = []

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == 'script' and attrs.get('type') == 'module':
            value = attrs.get('src', '')
            if re.fullmatch(r'/assets/[A-Za-z0-9_-]+\.js', value):
                self.scripts.append(value)
        if tag == 'link' and attrs.get('rel') == 'stylesheet':
            value = attrs.get('href', '')
            if re.fullmatch(r'/assets/[A-Za-z0-9_-]+\.css', value):
                self.styles.append(value)


@register.simple_tag(takes_context=True)
def workspace_assets(context):
    request = context.get('request')
    if not getattr(settings, 'CENTRAL_EMBED_ENABLED', False) or request is None:
        return {}
    if not request.user.is_authenticated or getattr(getattr(request, 'security_session', None), 'level', None) != 'full':
        return {}
    if not (request.path.startswith(('/auth/security/', '/auth/central/'))
            or request.path in {'/auth/mfa/setup/', '/auth/mfa/recovery/'}):
        return {}
    path = settings.FRONTEND_DIST / 'index.html'
    if not path.is_file():
        return {}
    assets = WorkspaceAssets()
    assets.feed(path.read_text(encoding='utf-8'))
    if not assets.scripts or not assets.styles:
        return {}
    return {'enabled': True, 'scripts': assets.scripts, 'styles': assets.styles,
            'user_id': str(request.user.pk),
            'kind': 'admin' if request.path.startswith('/auth/central/') else 'security'}

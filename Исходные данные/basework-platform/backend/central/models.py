"""Права v1; центральный UUID и учётные данные остаются в ownership/account_security."""
import uuid
from django.db import models
from django.db.models import Q
from django.utils import timezone


class Revision(models.Model):
    id = models.PositiveSmallIntegerField(primary_key=True, default=1)
    value = models.PositiveBigIntegerField(default=1)

    class Meta:
        constraints = [models.CheckConstraint(condition=Q(id=1), name='central_revision_singleton')]


class Profile(models.Model):
    user = models.OneToOneField('ownership.User', on_delete=models.PROTECT, primary_key=True)
    display_name = models.CharField(max_length=150)
    assignment_revision = models.PositiveBigIntegerField(default=1)


class Application(models.Model):
    id = models.CharField(primary_key=True, max_length=24)
    manifest = models.JSONField()
    enabled = models.BooleanField(default=False)
    registration_revision = models.PositiveBigIntegerField(default=1)
    generation = models.PositiveBigIntegerField(default=1)
    updated_at = models.DateTimeField(default=timezone.now)
    updated_by = models.ForeignKey('ownership.User', null=True, on_delete=models.PROTECT)


class PreparedManifest(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    application = models.ForeignKey(Application, on_delete=models.PROTECT)
    digest = models.CharField(max_length=64, unique=True)
    manifest = models.JSONField()
    created_at = models.DateTimeField(default=timezone.now)


class Role(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    application = models.ForeignKey(Application, on_delete=models.PROTECT)
    code = models.CharField(max_length=64)
    name = models.CharField(max_length=150)
    actions = models.JSONField(default=list)
    delegable = models.BooleanField(default=True)
    active = models.BooleanField(default=True)

    class Meta:
        constraints = [models.UniqueConstraint(fields=['application', 'code'], name='central_role_app_code')]


class DefaultRole(models.Model):
    role = models.OneToOneField(Role, on_delete=models.PROTECT, primary_key=True)
    active = models.BooleanField(default=True)
    created_at = models.DateTimeField(default=timezone.now)


class Group(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    name = models.CharField(max_length=150, unique=True)
    active = models.BooleanField(default=True)


class GroupMember(models.Model):
    group = models.ForeignKey(Group, on_delete=models.PROTECT)
    user = models.ForeignKey('ownership.User', on_delete=models.PROTECT)
    active = models.BooleanField(default=True)

    class Meta:
        constraints = [models.UniqueConstraint(fields=['group', 'user'], name='central_group_user')]


class Assignment(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    role = models.ForeignKey(Role, on_delete=models.PROTECT)
    user = models.ForeignKey('ownership.User', null=True, on_delete=models.PROTECT)
    group = models.ForeignKey(Group, null=True, on_delete=models.PROTECT)
    scope_type = models.CharField(max_length=64, blank=True, default='')
    scope_id = models.CharField(max_length=128, blank=True, default='')
    active = models.BooleanField(default=True)

    class Meta:
        constraints = [
            models.CheckConstraint(condition=(Q(user__isnull=False, group__isnull=True) | Q(user__isnull=True, group__isnull=False)), name='central_one_subject'),
            models.CheckConstraint(condition=(Q(scope_type='', scope_id='') | (~Q(scope_type='') & ~Q(scope_id=''))), name='central_assignment_scope'),
        ]


class PersonalRule(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    user = models.ForeignKey('ownership.User', on_delete=models.PROTECT)
    application = models.ForeignKey(Application, on_delete=models.PROTECT)
    action = models.CharField(max_length=64)
    effect = models.CharField(max_length=5, choices=[('allow', 'Разрешить'), ('deny', 'Запретить')])
    scope_type = models.CharField(max_length=64, blank=True, default='')
    scope_id = models.CharField(max_length=128, blank=True, default='')
    active = models.BooleanField(default=True)

    class Meta:
        constraints = [models.CheckConstraint(condition=Q(effect__in=['allow', 'deny']), name='central_rule_effect'),
                       models.CheckConstraint(condition=(Q(scope_type='', scope_id='') | (~Q(scope_type='') & ~Q(scope_id=''))), name='central_rule_scope')]


class AppAdministrator(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    user = models.ForeignKey('ownership.User', on_delete=models.PROTECT)
    application = models.ForeignKey(Application, on_delete=models.PROTECT)
    active = models.BooleanField(default=True)

    class Meta:
        constraints = [models.UniqueConstraint(fields=['user', 'application'], name='central_app_admin_unique')]


class Audit(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    revision = models.PositiveBigIntegerField()
    actor = models.ForeignKey('ownership.User', null=True, on_delete=models.PROTECT, related_name='+')
    operation = models.CharField(max_length=48)
    application = models.ForeignKey(Application, null=True, on_delete=models.PROTECT)
    details = models.JSONField(default=dict)
    occurred_at = models.DateTimeField(default=timezone.now)


class Invitation(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    user = models.ForeignKey('ownership.User', on_delete=models.PROTECT)
    code_hash = models.CharField(max_length=64, unique=True)
    created_at = models.DateTimeField(default=timezone.now)
    expires_at = models.DateTimeField()
    used_at = models.DateTimeField(null=True)
    revoked_at = models.DateTimeField(null=True)


class ServiceCredential(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    application = models.ForeignKey(Application, on_delete=models.PROTECT)
    secret_hash = models.CharField(max_length=64, unique=True)
    created_at = models.DateTimeField(default=timezone.now)
    expires_at = models.DateTimeField(null=True)
    revoked_at = models.DateTimeField(null=True)


class Handoff(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    code_hash = models.CharField(max_length=64, unique=True)
    application = models.ForeignKey(Application, on_delete=models.PROTECT)
    session = models.ForeignKey('account_security.AccountSession', on_delete=models.PROTECT)
    origin = models.CharField(max_length=255)
    attempt = models.CharField(max_length=64)
    challenge = models.CharField(max_length=64)
    channel = models.CharField(max_length=64)
    browser_scope = models.CharField(max_length=64, default='', blank=True)
    assignment_revision = models.PositiveBigIntegerField()
    application_generation = models.PositiveBigIntegerField()
    expires_at = models.DateTimeField()
    used_at = models.DateTimeField(null=True)


class ApplicationSession(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    token_hash = models.CharField(max_length=64, unique=True)
    application = models.ForeignKey(Application, on_delete=models.PROTECT)
    session = models.ForeignKey('account_security.AccountSession', on_delete=models.PROTECT)
    credential = models.ForeignKey(ServiceCredential, on_delete=models.PROTECT)
    assignment_revision = models.PositiveBigIntegerField()
    session_generation = models.PositiveBigIntegerField()
    application_generation = models.PositiveBigIntegerField()
    created_at = models.DateTimeField(default=timezone.now)
    expires_at = models.DateTimeField()
    revoked_at = models.DateTimeField(null=True)

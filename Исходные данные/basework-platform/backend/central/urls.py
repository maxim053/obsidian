from django.urls import path
from . import views

urlpatterns = [path('state', views.state), path('history', views.history), path('undo', views.undo),
               path('change', views.change), path('explain', views.explain),
               path('launch', views.launch), path('internal/redeem', views.redeem), path('internal/authorize', views.authorize),
               path('presence', views.presence), path('presence/ping', views.presence_ping),
               path('presence/leave', views.presence_leave),
               path('internal/authorize-batch', views.authorize_batch),
               path('internal/directory', views.directory),
               path('internal/job-issue', views.job_issue), path('internal/job-authorize', views.job_authorize),
               path('internal/scheduled-job-issue', views.scheduled_job_issue),
               path('internal/scheduled-job-authorize', views.scheduled_job_authorize)]

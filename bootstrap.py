# Run inside the app container: creates the local user, project, API key and Sarvam credentials.
# Prints "ATTENDEE_API_KEY=<key>" only when it creates a new key.
import os
from django.contrib.auth import get_user_model
from accounts.models import Organization
from bots.models import ApiKey, Credentials, Project

User = get_user_model()
email = "meetbot@localhost"
user = User.objects.filter(email=email).first()
if not user:
    user = User.objects.create_user(username="meetbot", email=email, password=os.environ.get("DJANGO_SECRET_KEY", "x")[:20])
user.refresh_from_db()
project = Project.objects.filter(organization=user.organization).order_by("id").first()
if not project:
    project = Project.objects.create(name="MeetBot", organization=user.organization)

sarvam = os.environ.get("SARVAM_API_KEY")
if sarvam:
    cred, _ = Credentials.objects.get_or_create(project=project, credential_type=Credentials.CredentialTypes.SARVAM)
    cred.set_credentials({"api_key": sarvam})
    print("sarvam credentials: set")

if not ApiKey.objects.filter(project=project, name="meetbot-cli", disabled_at__isnull=True).exists():
    _, key = ApiKey.create(project=project, name="meetbot-cli")
    print("ATTENDEE_API_KEY=" + key)
print("project:", project.object_id)

# Zoom: Meeting SDK credentials + OAuth app (for OBF tokens), from ZOOM_CLIENT_ID / ZOOM_CLIENT_SECRET.
from bots.models import ZoomOAuthApp
zid, zsecret = os.environ.get("ZOOM_CLIENT_ID"), os.environ.get("ZOOM_CLIENT_SECRET")
if zid and zsecret:
    cred, _ = Credentials.objects.get_or_create(project=project, credential_type=Credentials.CredentialTypes.ZOOM_OAUTH)
    cred.set_credentials({"client_id": zid, "client_secret": zsecret})
    app = ZoomOAuthApp.objects.filter(project=project).first() or ZoomOAuthApp(project=project)
    app.client_id = zid
    app.set_credentials({"client_secret": zsecret, "webhook_secret": os.environ.get("ZOOM_WEBHOOK_SECRET", "")})
    print("zoom credentials: set")

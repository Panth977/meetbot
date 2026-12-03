#!/bin/sh
# Local patches to the upstream Attendee checkout (re-run after every `git pull`).
# 1. Allow ws:// websocket URLs when ALLOW_INSECURE_WEBSOCKETS=true, so the bot streams audio straight to
#    the gateway on the private docker network instead of out through the public tunnel and back.
set -e
f="$(dirname "$0")/../attendee/bots/serializers.py"
grep -q ALLOW_INSECURE_WEBSOCKETS "$f" || python3 - "$f" <<'PY'
import sys
p = sys.argv[1]; s = open(p).read()
old = 'if not audio_url.lower().startswith("wss://"):'
new = 'if not (audio_url.lower().startswith("wss://") or (os.getenv("ALLOW_INSECURE_WEBSOCKETS") == "true" and audio_url.lower().startswith("ws://"))):'
assert s.count(old) >= 1, "patch target not found"
s = s.replace(old, new)
if "\nimport os\n" not in s:
    s = "import os\n" + s
open(p, "w").write(s)
print("patched", p)
PY

# 2. Google Meet sign-in with a saved browser session (cookies) instead of SAML SSO, when
#    GOOGLE_COOKIES_FILE exists (experimental, off by default). Google never lets Workspace super admins
#    sign in through third-party SSO; a cookie file exported from a signed-in browser is the fallback.
#    Google tends to sign copied sessions out, so prefer a normal bot user with SSO.
f2="$(dirname "$0")/../attendee/bots/google_meet_bot_adapter/google_meet_ui_methods.py"
grep -q login_to_google_meet_account_with_cookies "$f2" || python3 - "$f2" <<'PY'
import sys
p = sys.argv[1]; s = open(p).read()
anchor = "    def login_to_google_meet_account(self):\n"
assert anchor in s, "patch target not found"
method = '''    def login_to_google_meet_account_with_cookies(self, path):
        import json as _json
        with open(path) as fh:
            cookies = _json.load(fh)
        logger.info(f"Signing in to Google with {len(cookies)} saved cookies")
        self.driver.get("https://accounts.google.com/")
        for c in cookies:
            params = {k: c[k] for k in ("name", "value", "domain", "path", "secure", "httpOnly", "sameSite", "expires") if k in c and c[k] is not None}
            if params.get("expires", 0) in (-1, 0):
                params.pop("expires", None)
            try:
                self.driver.execute_cdp_cmd("Network.setCookie", params)
            except Exception as e:
                logger.warning(f"could not set cookie {c.get('name')}: {e}")
        self.driver.get("https://meet.google.com/")
        start_waiting_at = time.time()
        while not self.has_google_cookies_that_indicate_logged_in(self.driver):
            time.sleep(1)
            if time.time() - start_waiting_at > 20:
                raise UiLoginAttemptFailedException("Saved Google cookies did not sign the bot in", "login_to_google_meet_account_with_cookies")
        logger.info(f"Signed in with saved cookies. URL: {self.driver.current_url}")
        self.google_meet_bot_login_session = {"login_type": "cookies"}

'''
s = s.replace(anchor, method + anchor + '''        _cookies_path = os.getenv("GOOGLE_COOKIES_FILE")
        if _cookies_path and os.path.exists(_cookies_path):
            self.login_to_google_meet_account_with_cookies(_cookies_path)
            return
''', 1)
open(p, "w").write(s)
print("patched", p)
PY

# 3. Persistent signed-in Chrome profile for Google Meet bots (GOOGLE_PROFILE_DIR). Google signs out a
#    session whose cookies are copied into another browser, so instead the bot opens the same profile
#    (same "device") every time. One bot at a time holds it (file lock); a second concurrent bot joins as
#    a guest. Sign the profile in once by hand (experimental, off by default).
f3="$(dirname "$0")/../attendee/bots/web_bot_adapter/web_bot_adapter.py"
grep -q GOOGLE_PROFILE_DIR "$f3" || python3 - "$f3" <<'PY'
import sys
p = sys.argv[1]; s = open(p).read()
anchor = '        options.add_argument("--disable-blink-features=AutomationControlled")\n'
assert anchor in s, "patch target not found"
add = anchor + '''        self._persistent_google_profile = False
        _profile_dir = os.getenv("GOOGLE_PROFILE_DIR")
        if _profile_dir and "GoogleMeet" in type(self).__name__ and os.path.isdir(_profile_dir):
            import fcntl
            try:
                self._google_profile_lock = open(os.path.join(_profile_dir, ".bot-lock"), "w")
                fcntl.flock(self._google_profile_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                for _f in ("SingletonLock", "SingletonCookie", "SingletonSocket"):
                    try:
                        os.remove(os.path.join(_profile_dir, _f))
                    except FileNotFoundError:
                        pass
                options.add_argument(f"--user-data-dir={_profile_dir}")
                options.add_argument("--profile-directory=Default")
                options.add_argument("--password-store=basic")
                options.add_argument("--hide-crash-restore-bubble")
                options.add_argument("--disable-session-crashed-bubble")
                self._persistent_google_profile = True
                logger.info("Using the persistent signed-in Google profile")
            except BlockingIOError:
                logger.info("Persistent Google profile is in use by another bot; this bot joins without it")
'''
s = s.replace(anchor, add, 1)
if "\nimport os\n" not in s:
    s = "import os\n" + s
open(p, "w").write(s)
print("patched", p)
PY
f4="$(dirname "$0")/../attendee/bots/google_meet_bot_adapter/google_meet_ui_methods.py"
grep -q "Persistent Google profile busy" "$f4" || python3 - "$f4" <<'PY'
import sys
p = sys.argv[1]; s = open(p).read()
anchor = '''        _cookies_path = os.getenv("GOOGLE_COOKIES_FILE")'''
assert anchor in s, "run patch 2 first"
s = s.replace(anchor, '''        if getattr(self, "_persistent_google_profile", False):
            self.driver.get("https://meet.google.com/")
            if self.has_google_cookies_that_indicate_logged_in(self.driver):
                logger.info("Signed in through the persistent Google profile")
                self.google_meet_bot_login_session = {"login_type": "profile"}
                return
            raise UiLoginAttemptFailedException("Persistent Google profile is not signed in", "persistent_profile")
        if os.getenv("GOOGLE_PROFILE_DIR"):
            logger.info("Persistent Google profile busy; joining as a guest")
            return
''' + anchor, 1)
open(p, "w").write(s)
print("patched", p)
PY

# 4. Guest mode ignores the profile: don't pass --guest when the persistent profile is in use.
f5="$(dirname "$0")/../attendee/bots/google_meet_bot_adapter/google_meet_bot_adapter.py"
grep -q '_persistent_google_profile' "$f5" || python3 - "$f5" <<'PY'
import sys
p = sys.argv[1]; s = open(p).read()
old = '            options.add_argument("--guest")\n'
assert s.count(old) == 1, "patch target not found"
s = s.replace(old, '            if not getattr(self, "_persistent_google_profile", False):\n                options.add_argument("--guest")\n')
open(p, "w").write(s)
print("patched", p)
PY

# 5. Never wipe the persistent profile's cookies on a login retry.
grep -q "keep the persistent profile" "$f4" || python3 - "$f4" <<'PY'
import sys
p = sys.argv[1]; s = open(p).read()
old = '''                logger.warning(f"Error logging in to Google Meet account. Clearing cookies and retrying... Attempts remaining: {num_attempts - attempt_index - 1}")
                self.driver.delete_all_cookies()'''
assert old in s, "patch target not found"
s = s.replace(old, old.replace("                self.driver.delete_all_cookies()", "                if not getattr(self, '_persistent_google_profile', False):  # keep the persistent profile\n                    self.driver.delete_all_cookies()"))
open(p, "w").write(s)
print("patched", p)
PY

# 6. Development settings hard-code SITE_DOMAIN=localhost:8000; take it from the environment so the
#    Google Meet SSO cookie URL is https://<PUBLIC_HOST>/bot_sso/… (same host Google redirects to).
f6="$(dirname "$0")/../attendee/attendee/settings/development.py"
grep -q 'SITE_DOMAIN = os.getenv' "$f6" || { sed -i 's/^SITE_DOMAIN = "localhost:8000"/SITE_DOMAIN = os.getenv("SITE_DOMAIN", "localhost:8000")/' "$f6"; grep -q "^import os" "$f6" || sed -i '1i import os' "$f6"; echo "patched $f6"; }

# 7. Click through Google's one-time sign-in speedbumps (Workspace terms, "confirm account") while
#    waiting for the SSO sign-in to finish.
grep -q "speedbump auto-accept" "$f4" || python3 - "$f4" <<'PY'
import sys
p = sys.argv[1]; s = open(p).read()
old = '''            logger.info(f"Waiting for cookies indicating that we have logged in successfully. Current URL: {self.driver.current_url}")
'''
assert old in s, "patch target not found"
new = old + '''            if "speedbump" in self.driver.current_url:  # speedbump auto-accept
                try:
                    btn = self.driver.find_element(By.XPATH, "//button[contains(., 'I understand') or contains(., 'Accept') or contains(., 'I agree') or contains(., 'Continue') or contains(., 'Confirm')] | //input[@type='submit']")
                    btn.click()
                    logger.info(f"Clicked through speedbump {self.driver.current_url.split('?')[0]}")
                except Exception as e:
                    logger.info(f"No speedbump button yet: {e.__class__.__name__}")
'''
s = s.replace(old, new, 1)
open(p, "w").write(s)
print("patched", p)
PY

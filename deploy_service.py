#!/usr/bin/env python3
"""Deploy the mi-receiver Node service to DigitalOcean App Platform.

Mirrors site-copy-deploy/do_deploy.py but creates a *service* (node-js) rather
than a static site, and supports env vars (SECRET type where appropriate).

Usage:
  deploy_service.py create <owner/repo> <app_name>
  deploy_service.py status <app_id>
  deploy_service.py setenv <app_id> KEY=VALUE [KEY=VALUE ...]
  deploy_service.py list
Env: DIGITALOCEAN_TOKEN
Reads HOOK_SECRET from ./.hook_secret so it never passes through argv.
"""
import os, sys, json, pathlib, urllib.request, urllib.error

TOKEN = os.environ.get("DIGITALOCEAN_TOKEN")
if not TOKEN:
    sys.exit("ERROR: DIGITALOCEAN_TOKEN not set")
API = "https://api.digitalocean.com/v2"
HDRS = {"Authorization": f"Bearer {TOKEN}", "Content-Type": "application/json"}
HERE = pathlib.Path(__file__).parent


def call(method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(API + path, data=data, headers=HDRS, method=method)
    try:
        with urllib.request.urlopen(req, timeout=90) as r:
            return r.status, json.loads(r.read() or "{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or "{}")


def envs():
    secret = (HERE / ".hook_secret").read_text().strip()
    out = [
        {"key": "HOOK_SECRET", "value": secret, "scope": "RUN_TIME", "type": "SECRET"},
        {"key": "LEARN_MODE", "value": "1", "scope": "RUN_TIME", "type": "GENERAL"},
    ]
    for k in ("MASTERINBOX_API_KEY", "SLACK_WEBHOOK_URL"):
        v = os.environ.get(k, "")
        if v:
            out.append({"key": k, "value": v, "scope": "RUN_TIME", "type": "SECRET"})
    return out


def spec(owner_repo, app_name):
    return {
        "name": app_name,
        "region": "nyc",
        "services": [{
            "name": "web",
            "git": {"repo_clone_url": f"https://github.com/{owner_repo}.git", "branch": "main"},
            "source_dir": "/",
            "environment_slug": "node-js",
            "run_command": "node server.js",
            "instance_size_slug": "apps-s-1vcpu-0.5gb",
            "instance_count": 1,
            "http_port": 8080,
            "routes": [{"path": "/"}],
            "health_check": {"http_path": "/health"},
            "envs": envs(),
        }],
    }


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    cmd = sys.argv[1]

    if cmd == "list":
        st, r = call("GET", "/apps")
        for a in r.get("apps", []):
            print(a.get("id"), "|", a.get("spec", {}).get("name"), "|",
                  a.get("live_url") or a.get("default_ingress"))

    elif cmd == "create":
        owner_repo, app_name = sys.argv[2], sys.argv[3]
        st, r = call("POST", "/apps", {"spec": spec(owner_repo, app_name)})
        if st >= 300:
            print("FAILED", st, json.dumps(r)[:900]); sys.exit(1)
        app = r["app"]
        print("app_id:", app["id"])
        print("ingress:", app.get("default_ingress") or "(pending)")

    elif cmd == "status":
        st, r = call("GET", f"/apps/{sys.argv[2]}")
        a = r.get("app", {})
        print("name    :", a.get("spec", {}).get("name"))
        print("ingress :", a.get("default_ingress") or a.get("live_url"))
        d = a.get("in_progress_deployment") or a.get("last_deployment_active_at")
        act = a.get("active_deployment") or {}
        print("phase   :", (a.get("in_progress_deployment") or {}).get("phase") or act.get("phase"))
        for c in act.get("services", []) or []:
            print("  svc:", c.get("name"))

    elif cmd == "setenv":
        app_id = sys.argv[2]
        st, r = call("GET", f"/apps/{app_id}")
        s = r["app"]["spec"]
        cur = {e["key"]: e for e in s["services"][0].get("envs", [])}
        for kv in sys.argv[3:]:
            k, v = kv.split("=", 1)
            cur[k] = {"key": k, "value": v, "scope": "RUN_TIME",
                      "type": "SECRET" if k != "LEARN_MODE" else "GENERAL"}
        s["services"][0]["envs"] = list(cur.values())
        st2, r2 = call("PUT", f"/apps/{app_id}", {"spec": s})
        print("update:", st2, "keys now:", sorted(cur))
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main()

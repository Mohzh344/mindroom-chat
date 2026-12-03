#!/usr/bin/env python3
"""Watch simulator UI/performance audit. Requires Xcode, ruby's xcodeproj gem, and the cached Watch SDK.

Uses a disposable Docker Tuwunel unless --homeserver points to an existing local test server with open
registration. The latter is left running with the synthetic rooms/accounts. By default only a simulator named
"MindRoom Watch UI Test" is selected. Pass --simulator explicitly to use a different test device. The run
reinstalls the Watch app, including on runs with --app, but does not reset the Keychain.
"""
from __future__ import annotations

import argparse
import contextlib
import datetime
import http.client
import http.server
import json
import queue
import re
import secrets
import signal
import subprocess
import tempfile
import threading
import time
import urllib.parse
from collections import defaultdict
from pathlib import Path

from e2e import BUNDLE, Homeserver

ROOT = Path(__file__).resolve().parents[2]
TARGET = "MindRoomWatch"
TESTS = "MindRoomWatchUITests"
DEDICATED_SIMULATOR = "MindRoom Watch UI Test"
IMAGE = "ghcr.io/mindroom-ai/mindroom-tuwunel:v1.9.4-mindroom.47"
API = "/_matrix/client/v3"
TAGS = "com.mindroom.thread.tags"
APPROVAL = "io.mindroom.tool_approval"
STREAM = "io.mindroom.stream_status"


def run(*args: str, **kwargs) -> str:
    return subprocess.check_output(args, text=True, **kwargs).strip()


def logged(log: Path, *args: str) -> None:
    with log.open("w") as stream:
        status = subprocess.run(args, stdout=stream, stderr=subprocess.STDOUT).returncode
    if status:
        print("\n".join(log.read_text(errors="replace").splitlines()[-25:]), flush=True)
        raise RuntimeError(f"{args[0]} exited {status}; see {log}")


@contextlib.contextmanager
def homeserver(url: str | None):
    if url:
        yield url.rstrip("/")
        return
    name = f"mindroom-watch-ui-{secrets.token_hex(5)}"
    try:
        run("docker", "run", "--rm", "-d", "--name", name, "-p", "127.0.0.1::8008",
            "-e", "TUWUNEL_SERVER_NAME=watch-ui.localhost", "-e", "TUWUNEL_ADDRESS=0.0.0.0",
            "-e", "TUWUNEL_ALLOW_REGISTRATION=true", "-e", "TUWUNEL_ALLOW_FEDERATION=false",
            "-e", "TUWUNEL_YES_I_AM_VERY_VERY_SURE_I_WANT_AN_OPEN_REGISTRATION_SERVER_PRONE_TO_ABUSE=true",
            "-e", "TUWUNEL_PORT=8008", IMAGE)
        address = run("docker", "port", name, "8008/tcp")
        for _ in range(60):
            if subprocess.run(["curl", "-fsS", "--max-time", "1", f"http://{address}/_matrix/client/versions"], capture_output=True).returncode == 0:
                break
            time.sleep(1)
        else:
            raise RuntimeError("disposable Tuwunel did not become ready")
        yield f"http://{address}"
    finally:
        subprocess.run(["docker", "rm", "-fv", name], capture_output=True)


def quote(value: str) -> str:
    return urllib.parse.quote(value, safe="")


def tag(root: str) -> str:
    return json.dumps([root, "resolved"], separators=(",", ":"))


class Fixture(Homeserver):
    def __init__(self, url: str):
        self.url = url
        suffix = secrets.token_hex(5)
        # The owner needs a known password for the short-lived Watch pairing token.
        self.user = f"watch_owner_{suffix}"
        self.password = secrets.token_hex(16)
        payload = {"username": self.user, "password": self.password, "auth": {"type": "m.login.dummy"}}
        status, response = self.call("POST", f"{API}/register", payload)
        if status == 401:
            payload["auth"]["session"] = response["session"]
            status, response = self.call("POST", f"{API}/register", payload)
        if status != 200:
            raise RuntimeError(f"fixture owner registration returned HTTP {status}")
        self.me, self.token = response["user_id"], response["access_token"]
        agent, self.agent = self.register(f"mindroom_watch_ui_{suffix}")
        self.checked("PUT", f"{API}/profile/{quote(agent)}/displayname", {"displayname": "DevAgent"}, self.agent)
        self.general = self.create_room("General", [agent])
        self.ops = self.create_room("Ops", [agent])
        for room in (self.general, self.ops):
            self.checked("POST", f"{API}/join/{quote(room)}", {}, self.agent)
        self.put_state(self.general, "io.mindroom.router", "", {"user_id": self.me})
        self.put_state(self.general, "io.mindroom.accounts", self.me, {"accounts": [agent]})
        for i in range(1, 26):
            title = f"{'Resolved' if i <= 15 else 'Normal'} topic {i}"
            root = self.text(self.general, title)
            self.reply(self.general, root, "Sample reply.")
            if i <= 15:
                self.put_state(self.general, TAGS, tag(root), {"set_by": self.me, "set_at": "2025-01-01T00:00:00Z"})
        self.long = self.text(self.general, "Long architecture thread")
        for i in range(1, 100):
            self.reply(self.general, self.long, f"Sample history step {i:03d}.")
        answer = "Checking fixtures.\nRunning benchmarks.\nAll sample benchmarks passed.\n\n" + "\n".join(
            f"Sample benchmark {i} matched the expected results." for i in range(1, 7))
        self.reply(self.general, self.long, answer,
                   **{STREAM: "completed", "io.mindroom.tool_trace": {"version": 3, "events": [
                       {"tool_name": "read_file", "body_line": 0}, {"tool_name": "run_benchmarks", "body_line": 1}]}})
        self.send_event(self.general, "m.room.message", {"msgtype": "m.text", "body": "Thanks for the sample report.",
                        **self.relation(self.long)}, self.token)
        self.live = self.text(self.general, "Live sample check")
        self.reply(self.general, self.live, "Checking sample results…", **{STREAM: "streaming"})
        self.question = self.text(self.general, "Choose a sample")
        self.ask = self.ask_question(self.question)
        approval = self.approval_root = self.text(self.general, "Sample approval")
        self.waiting = self.reply(self.general, approval, "Waiting for approval.", **{STREAM: "streaming"})
        self.card = {"tool_name": "check_fixtures", "agent_name": "DevAgent", "arguments": {"scope": "sample"},
                     "thread_id": approval, "approver_user_id": self.me, "status": "pending",
                     "expires_at": (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(hours=1)).isoformat()}
        self.approval = self.send_event(self.general, APPROVAL, {**self.card, **self.relation(approval)}, self.agent)
        root = self.text(self.ops, "Ops sample topic")
        self.reply(self.ops, root, "Ops sample reply.")

    def checked(self, method: str, path: str, body: dict, token: str) -> dict:
        status, response = self.call(method, path, body, token)
        if status != 200:
            raise RuntimeError(f"fixture {method} returned HTTP {status}: {response.get('errcode', '')}")
        return response

    def put_state(self, room: str, event: str, key: str, body: dict) -> None:
        self.checked("PUT", f"{API}/rooms/{quote(room)}/state/{event}/{quote(key)}", body, self.token)

    def text(self, room: str, body: str) -> str:
        return super().send(room, {"msgtype": "m.text", "body": body}, self.token)

    @staticmethod
    def relation(root: str) -> dict:
        return {"m.relates_to": {"rel_type": "m.thread", "event_id": root, "is_falling_back": True,
                                 "m.in_reply_to": {"event_id": root}}}

    def reply(self, room: str, root: str, body: str, **content) -> str:
        return super().send(room, {"msgtype": "m.text", "body": body, **self.relation(root), **content}, self.agent)

    def ask_question(self, root: str) -> str:
        return self.reply(self.general, root, "Which fixture should I use?", **{
            "io.mindroom.interactive": {"question_text": "Which fixture should I use?", "source_event_id": root,
                                        "options": {"1": "green", "🟢": "green", "2": "blue", "🔵": "blue"},
                                        "option_labels": {"🟢": "Green fixture", "🔵": "Blue fixture"}}})

    def send_event(self, room: str, event: str, body: dict, token: str) -> str:
        return self.checked("PUT", f"{API}/rooms/{quote(room)}/send/{event}/{secrets.token_hex(8)}", body, token)["event_id"]

    def edit(self, event: str, target: str, content: dict) -> None:
        self.send_event(self.general, event, {**content, "m.new_content": content,
                  "m.relates_to": {"rel_type": "m.replace", "event_id": target}}, self.agent)

    def settle(self, kind: str) -> None:
        if kind == "approval":
            self.edit("m.room.message", self.waiting, {"msgtype": "m.text", "body": "Fixture check finished.",
                                                     STREAM: "completed"})
            self.edit(APPROVAL, self.approval, {**self.card, "status": "approved"})
        else:
            self.reply(self.general, self.question, "Green fixture selected.", **{STREAM: "completed"})


class Audit:
    def __init__(self, fixture: Fixture, rtt: int, simulator: str, screenshots: Path | None):
        self.fixture, self.rtt, self.simulator, self.screenshots = fixture, rtt, simulator, screenshots
        self.control = f"/__watch_ui/{secrets.token_hex(12)}/"
        self.phase = "setup"
        self.phases = {self.phase: time.monotonic()}
        self.offline = self.fail_done = self.fail_action = self.redirect_done = self.finished = False
        self.records, self.checks, self.settled, self.errors = [], [], [], []
        self.lock = threading.Lock()
        self.actions = queue.Queue()

    def respond(self) -> None:
        while kind := self.actions.get():
            try:
                self.fixture.settle(kind)
                self.settled.append(kind)
            except Exception as exc:
                self.errors.append(f"{kind} responder: {exc}")

    def control_call(self, command: str, data: dict) -> dict:
        if command == "config":
            credentials = self.fixture.credentials()
            credentials["homeserverUrl"] = self.url
            return {"credentials": json.dumps(credentials), "room": self.fixture.general}
        if command == "phase":
            with self.lock:
                self.phase = data["name"]
                self.phases[self.phase] = time.monotonic()
        elif command == "fault":
            with self.lock:
                self.offline, self.fail_done = data.get("offline", False), data.get("done", False)
                self.redirect_done = data.get("redirectDone", False)
                self.fail_action = data.get("action", False)
        elif command == "check":
            self.checks.append(data)
        elif command == "shot" and self.screenshots:
            name = data["name"]
            if re.fullmatch(r"[a-z0-9_-]+", name):
                run("xcrun", "simctl", "io", self.simulator, "screenshot", str(self.screenshots / f"{name}.png"),
                    stderr=subprocess.DEVNULL)
        elif command == "long_question":
            self.fixture.ask_question(self.fixture.long)
        elif command == "long_approval":
            f = self.fixture
            f.send_event(f.general, APPROVAL, {**f.card, **f.relation(f.long), "thread_id": f.long}, f.agent)
        elif command == "remote_resolve":
            f = self.fixture
            f.put_state(f.general, TAGS, tag(f.live), {"set_by": f.me, "set_at": datetime.datetime.now(datetime.timezone.utc).isoformat()})
        elif command == "finish":
            self.finished = True
        return {}

    def handler(self):
        audit = self
        upstream = urllib.parse.urlsplit(self.fixture.url)
        connection = http.client.HTTPSConnection if upstream.scheme == "https" else http.client.HTTPConnection
        hidden = {"connection", "transfer-encoding", "content-length", "host", "keep-alive", "upgrade"}

        class Proxy(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def send_bytes(self, status, headers, payload):
                self.send_response(status)
                for key, value in headers:
                    if key.lower() not in hidden:
                        self.send_header(key, value)
                self.send_header("Content-Length", str(len(payload)))
                # Exiting a view or terminating the app can cancel in-flight sync/relations requests.
                with contextlib.suppress(BrokenPipeError, ConnectionResetError):
                    self.end_headers()
                    self.wfile.write(payload)

            def proxy(self):
                body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
                if self.path.startswith(audit.control):
                    try:
                        result = audit.control_call(self.path.removeprefix(audit.control), json.loads(body or b"{}"))
                        self.send_bytes(200, [], json.dumps(result).encode())
                    except (Exception, SystemExit) as exc:
                        audit.errors.append(f"control API: {exc}")
                        self.send_bytes(500, [], b"{}")
                    return
                redirect = "/__watch_ui_state_redirect"
                target = self.path.removeprefix(redirect)
                path = urllib.parse.unquote(urllib.parse.urlsplit(target).path)
                room_match = re.search(r"/rooms/([^/]+)/([^/]+)(?:/([^/]+))?", path)
                room, endpoint, root = room_match.groups() if room_match else (None, "sync" if path.endswith("/sync") else "other", None)
                tag_write = self.command == "PUT" and f"/state/{TAGS}/" in path
                long_tag = tag_write and room == audit.fixture.general and path.endswith(f"/{tag(audit.fixture.long)}")
                thread = None
                if room == audit.fixture.general:
                    thread = "long" if root == audit.fixture.long else "approval" if root == audit.fixture.approval_root else None
                with audit.lock:
                    status = 503 if audit.offline else 500 if audit.fail_done and tag_write else 0
                    if not status and audit.fail_action and self.command == "PUT" and room == audit.fixture.general:
                        if endpoint == "send" and root in (f"{APPROVAL}_response", "m.reaction"):
                            status = 403
                    if not status and audit.redirect_done and long_tag and target == self.path:
                        status = 307
                    record = {"phase": audit.phase, "endpoint": endpoint, "status": None, "sent": len(body),
                              "received": 0, "long_tag": long_tag, "thread": thread,
                              "general_state": self.command == "GET" and room == audit.fixture.general and endpoint == "state"}
                    audit.records.append(record)
                time.sleep(audit.rtt / 1000)
                headers = [("Content-Type", "application/json")]
                payload = b'{"errcode":"M_UNKNOWN","error":"Simulated Watch UI test fault"}'
                if status == 403:
                    payload = b'{"errcode":"M_FORBIDDEN","error":"Simulated Watch action rejection"}'
                elif status == 307:
                    headers, payload = [("Location", redirect + target)], b""
                elif not status:
                    conn = connection(upstream.hostname, upstream.port, timeout=60)
                    try:
                        conn.request(self.command, upstream.path + target, body=body or None,
                                     headers={k: v for k, v in self.headers.items() if k.lower() not in hidden})
                        response = conn.getresponse()
                        status, headers, payload = response.status, response.getheaders(), response.read()
                    except (OSError, http.client.HTTPException):
                        status, payload = 502, b'{"errcode":"M_UNKNOWN","error":"Watch UI proxy upstream failed"}'
                    finally:
                        conn.close()
                with audit.lock:
                    record.update(status=status, received=len(payload))
                if status == 200 and self.command == "PUT" and room == audit.fixture.general and endpoint == "send":
                    content = json.loads(body)
                    relation = content.get("m.relates_to", {})
                    if (f"/send/{APPROVAL}_response/" in path and content.get("status") == "approved"
                            and relation.get("m.in_reply_to", {}).get("event_id") == audit.fixture.approval):
                        audit.actions.put("approval")
                    if ("/send/m.reaction/" in path and relation.get("event_id") == audit.fixture.ask
                            and relation.get("key") == "🟢"):
                        audit.actions.put("question")
                self.send_bytes(status, headers, payload)

            do_GET = do_POST = do_PUT = do_DELETE = proxy

        return Proxy

    @contextlib.contextmanager
    def serve(self):
        with http.server.ThreadingHTTPServer(("127.0.0.1", 0), self.handler()) as server:
            self.url = f"http://127.0.0.1:{server.server_port}"
            worker = threading.Thread(target=self.respond, daemon=True)
            worker.start()
            frontend = threading.Thread(target=server.serve_forever, daemon=True)
            frontend.start()
            try:
                yield self.url + self.control
            finally:
                server.shutdown()
                self.actions.put(None)
                worker.join(timeout=5)
                if worker.is_alive():
                    self.errors.append("fixture responder did not finish")

    def report(self, out: Path) -> bool:
        def check(name, passed, detail):
            status = "N/A" if passed is None else "PASS" if passed else "FAIL"
            self.checks.append({"name": name, "status": status, "detail": detail})

        with self.lock:
            records = [row.copy() for row in self.records]
        phases = {}
        marks = list(self.phases.items()) + [(None, time.monotonic())]
        for (name, start), (_, end) in zip(marks, marks[1:]):
            rows = [row for row in records if row["phase"] == name]
            endpoints = defaultdict(lambda: {"requests": 0, "sent_bytes": 0, "received_bytes": 0})
            for row in rows:
                endpoint = endpoints[row["endpoint"]]
                endpoint["requests"] += 1
                endpoint["sent_bytes"] += row["sent"]
                endpoint["received_bytes"] += row["received"]
            phases[name] = {"seconds": round(end - start, 2), "requests": len(rows), "by_endpoint": dict(endpoints),
                            "sent_bytes": sum(row["sent"] for row in rows),
                            "received_bytes": sum(row["received"] for row in rows),
                            "pending": sum(row["status"] is None for row in rows)}
        # The minute allows one full list pass (~40 KB) plus active-card reads and sliding sync,
        # not a second pass or a sweep of idle snapshots.
        for name, duration, requests, budget in (("home_idle_10s", 10, 4, 16_000), ("home_idle_60s", 60, 12, 52_000)):
            phase = phases.get(name, {})
            total = phase.get("sent_bytes", 0) + phase.get("received_bytes", 0)
            check(name, phase["seconds"] >= duration and phase["requests"] <= requests and total <= budget if phase else None,
                  f"{phase['requests']}/{requests} requests, {total}/{budget} body bytes" if phase else "phase not reached")
        for name, duration in (("thread_idle_12s", 12), ("thread_idle_27s", 27), ("approved_idle_12s", 12)):
            phase = phases.get(name, {})
            thread = "approval" if name.startswith("approved") else "long"
            reads = sum(row["phase"] == name and row["thread"] == thread and row["endpoint"] in ("relations", "event", "context")
                        for row in records)
            # A single deferred read can finish settling at the beginning of a window; 5s polling cannot.
            check(name, phase["seconds"] >= duration and reads <= 1 if phase else None,
                  f"{reads} thread reads (at most 1)" if phase else "phase not reached")
        done = [row for row in records if row["long_tag"]]
        check("done_http500", any(row["phase"] == "done_500" and row["status"] == 500 for row in done),
              "expected injected 500 on the long thread's resolved tag")
        check("done_redirect", any(row["phase"] == "done_retry" and row["status"] == 307 for row in done),
              "expected a same-origin redirect on retry before the authenticated write")
        check("done_persisted", any(row["phase"] == "done_retry" and row["status"] == 200 for row in done)
              and any(e.get("type") == TAGS and e.get("state_key") == tag(self.fixture.long) and e.get("content")
                      for e in self.fixture.state(self.fixture.general)), "expected successful retry and Matrix state")
        check("switch_general_state_read", any(row["phase"] == "switch_general" and row["general_state"] and row["status"] == 200
                                              for row in records), "switching back refreshes General state")
        check("matrix_responder", sorted(self.settled) == ["approval", "question"], f"settled: {', '.join(self.settled)}")
        check("offline_503", any(row["phase"] == "offline_relaunch" and row["status"] == 503 for row in records),
              "expected real offline traffic after relaunch")
        report = {"rtt_ms": self.rtt, "finished": self.finished, "checks": self.checks,
                  "phases": phases, "errors": self.errors}
        (out / "report.json").write_text(json.dumps(report, indent=2) + "\n")
        print(f"\n{'RESULT':<7} {'CHECK':<29} DETAIL")
        for result in self.checks:
            print(f"{result['status']:<7} {result['name']:<29} {result.get('detail', '')}")
        print(f"\n{'PHASE':<25} {'SECONDS':>7} {'REQ':>5} {'BODY BYTES':>11}")
        for name, counts in phases.items():
            print(f"{name:<25} {counts['seconds']:7.2f} {counts['requests']:5} "
                  f"{counts['sent_bytes'] + counts['received_bytes']:11}")
        print(f"\nReport and Xcode artifacts: {out}")
        for error in self.errors:
            print(f"ERROR {error}")
        return self.finished and not self.errors and all(row["status"] == "PASS" for row in self.checks)


def simulator(selector: str | None) -> tuple[str, str]:
    entries = json.loads(run("xcrun", "simctl", "list", "devices", "available", "--json"))["devices"]
    candidates = [(tuple(map(int, runtime.split("watchOS-")[1].split("-"))), dev)
                  for runtime, devices in entries.items() if "watchOS-" in runtime for dev in devices
                  if (selector or DEDICATED_SIMULATOR) in (dev["name"], dev["udid"])]
    if not candidates:
        if selector:
            raise RuntimeError(f"no available watchOS simulator: {selector}")
        raise RuntimeError(f"create a watchOS simulator named {DEDICATED_SIMULATOR!r} or explicitly pass --simulator")
    version, device = max(candidates, key=lambda candidate: (candidate[1]["state"] == "Booted", candidate[0]))
    sdk = tuple(map(int, run("xcrun", "--sdk", "watchsimulator", "--show-sdk-version").split(".")))
    return device["udid"], ".".join(map(str, min(version, sdk)))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--homeserver", help="existing local test server URL with open registration")
    parser.add_argument("--simulator", help=f"test simulator name or UUID (default: {DEDICATED_SIMULATOR})")
    parser.add_argument("--rtt-ms", type=int, default=150, help="added delay per HTTP request (default: 150 ms)")
    parser.add_argument("--app", type=Path, help="reuse a DEBUG MindRoomWatch.app (e.g. a historical build)")
    parser.add_argument("--out", type=Path, help="new directory for logs, JSON, and .xcresult (default: unique /tmp directory)")
    parser.add_argument("--screenshots-dir", type=Path, help="save milestone PNGs")
    parser.add_argument("--report-only", action="store_true", help="report UI/traffic failures without failing the run")
    args = parser.parse_args()
    if args.rtt_ms < 0:
        parser.error("--rtt-ms must be nonnegative")
    try:
        udid, version = simulator(args.simulator)
    except RuntimeError as exc:
        parser.error(str(exc))
    out = args.out.resolve() if args.out else Path(tempfile.mkdtemp(prefix="mindroom-watch-ui-"))
    if args.out:
        out.mkdir(parents=True, exist_ok=False)
    screenshots = args.screenshots_dir and args.screenshots_dir.resolve()
    if screenshots:
        screenshots.mkdir(parents=True, exist_ok=True)
    sign = ("CODE_SIGN_IDENTITY=-", "CODE_SIGNING_REQUIRED=NO")
    with tempfile.TemporaryDirectory(prefix="mindroom-watch-runner-") as scratch:
        runner = Path(scratch)
        app = args.app and args.app.resolve()
        if not app:
            project = ROOT / "ios/App/App.xcodeproj"
            if not (ROOT / "ios/Watch/MatrixRustSDK/MatrixSDKFFI.xcframework").is_dir():
                raise RuntimeError("missing Watch SDK; install the cached SDK or run `just watch-sdk --fetch`")
            print(f"Building {TARGET} for watchsimulator (deployment target {version})…", flush=True)
            logged(out / "build.log", "xcodebuild", "-project", str(project), "-target", TARGET,
                   "-sdk", "watchsimulator", "-configuration", "Debug", "-disableAutomaticPackageResolution", *sign, f"WATCHOS_DEPLOYMENT_TARGET={version}",
                   f"SYMROOT={runner / 'products'}", f"OBJROOT={runner / 'objects'}", "build")
            app = runner / f"products/Debug-watchsimulator/{TARGET}.app"
        if not app.is_dir():
            raise RuntimeError(f"Watch app does not exist: {app}")
        with homeserver(args.homeserver) as url:
            print("Seeding synthetic General and Ops rooms…", flush=True)
            audit = Audit(Fixture(url), args.rtt_ms, udid, screenshots)
            print(f"Running Watch XCUITest on {udid} (+{args.rtt_ms} ms/request)…", flush=True)
            try:
                with audit.serve() as control:
                    run("ruby", str(Path(__file__).with_name("ui-test-project.rb")), scratch, version, control)
                    subprocess.run(["xcrun", "simctl", "boot", udid], capture_output=True)
                    run("xcrun", "simctl", "bootstatus", udid, "-b")
                    subprocess.run(["xcrun", "simctl", "uninstall", udid, BUNDLE], capture_output=True)
                    run("xcrun", "simctl", "install", udid, str(app))
                    logged(out / "xcuitest.log", "xcodebuild", "test", "-project", str(runner / f"{TESTS}.xcodeproj"),
                           "-scheme", TESTS, "-destination", f"platform=watchOS Simulator,id={udid}",
                           "-parallel-testing-enabled", "NO", "-derivedDataPath", str(runner / "derived"),
                           "-resultBundlePath", str(out / "watch-ui.xcresult"), *sign)
            except (RuntimeError, subprocess.CalledProcessError) as exc:
                audit.errors.append(str(exc))
            passed = audit.report(out)
            return 0 if passed or (args.report_only and audit.finished and not audit.errors) else 1


def terminate(signum, _frame):
    raise SystemExit(128 + signum)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, terminate)
    raise SystemExit(main())

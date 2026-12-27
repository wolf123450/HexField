#!/usr/bin/env python3
"""Compare this month's usage with the free allowances and send alerts.

Runs hourly from hexfield-usage.timer. Checks the VM's outbound traffic, the
Cloudflare TURN traffic and the number of open client connections. Each alert
is sent once per month, connection alerts once per day. With ALERT_PERCENT=0
(a test) every run sends all alerts.
"""

import datetime
import json
import os
import pathlib
import sys
import urllib.request

GIB = 1024**3
GB = 1000**3
CF_GRAPHQL = "https://api.cloudflare.com/client/v4/graphql"
CF_QUERY = """
query ($account: string!, $from: Date!, $to: Date!) {
  viewer {
    accounts(filter: { accountTag: $account }) {
      callsTurnUsageAdaptiveGroups(filter: { date_geq: $from, date_leq: $to }, limit: 1) {
        sum { egressBytes }
      }
    }
  }
}
"""
TCP_ESTABLISHED = "01"


def tx_bytes(route="/proc/net/route", sys_net="/sys/class/net"):
    """Bytes sent since boot by the interface of the default route."""
    for line in pathlib.Path(route).read_text().splitlines()[1:]:
        fields = line.split()
        if fields[1] == "00000000":
            return int(pathlib.Path(sys_net, fields[0], "statistics/tx_bytes").read_text())
    raise RuntimeError("no default route")


def boot_id():
    return pathlib.Path("/proc/sys/kernel/random/boot_id").read_text().strip()


def connections(port, proc_files=("/proc/net/tcp", "/proc/net/tcp6")):
    """Open connections to the server's port (Caddy opens one per WebSocket)."""
    count = 0
    for name in proc_files:
        path = pathlib.Path(name)
        if not path.exists():
            continue
        for line in path.read_text().splitlines()[1:]:
            fields = line.split()
            if int(fields[1].rsplit(":", 1)[1], 16) == port and fields[3] == TCP_ESTABLISHED:
                count += 1
    return count


def add_egress(state, now, boot, counter):
    """Add the traffic since the last run to this month's and today's totals."""
    month, day = now.strftime("%Y-%m"), now.strftime("%Y-%m-%d")
    if "counter" not in state:
        delta = 0  # First run: older traffic is of unknown date.
    elif state.get("boot") == boot and counter >= state["counter"]:
        delta = counter - state["counter"]
    else:
        delta = counter  # The counter restarted at 0.
    for period, value in (("month", month), ("day", day)):
        if state.get(period) != value:
            state[period] = value
            state[f"{period}_egress"] = 0
        state[f"{period}_egress"] += delta
    state["boot"], state["counter"] = boot, counter


def turn_egress(account, token, now):
    """This month's TURN traffic to clients, in bytes, from Cloudflare."""
    today = now.date()
    variables = {"account": account, "from": today.replace(day=1).isoformat(), "to": today.isoformat()}
    request = urllib.request.Request(
        CF_GRAPHQL,
        data=json.dumps({"query": CF_QUERY, "variables": variables}).encode(),
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        return parse_turn(json.load(response))


def parse_turn(body):
    if body.get("errors"):
        raise RuntimeError(f"Cloudflare: {body['errors'][0].get('message')}")
    accounts = body["data"]["viewer"]["accounts"]
    if not accounts:
        raise RuntimeError("Cloudflare: account not found; check CF_ACCOUNT_ID and the token")
    return sum(group["sum"]["egressBytes"] for group in accounts[0]["callsTurnUsageAdaptiveGroups"])


def send(text, url, fmt):
    print(f"ALERT: {text}")
    if not url:
        return
    if fmt == "json":  # Discord reads "content", Slack reads "text".
        data, kind = json.dumps({"content": text, "text": text}).encode(), "application/json"
    else:
        data, kind = text.encode(), "text/plain; charset=utf-8"
    # Discord rejects urllib's default User-Agent.
    headers = {"Content-Type": kind, "User-Agent": "hexfield-usage/1"}
    urllib.request.urlopen(urllib.request.Request(url, data=data, headers=headers), timeout=30).close()


def alert_once(state, key, period, text, notify):
    """Send `text` unless this alert was already sent in this period."""
    sent = state.setdefault("sent", {})
    if sent.get(key) != period:
        notify(text)
        sent[key] = period


def check(state, now, env, notify, *, boot, counter, count, turn):
    """One run. `turn` is called without arguments and returns bytes.
    Returns False if a value could not be read."""
    percent = float(env.get("ALERT_PERCENT") or 80)
    month, day = now.strftime("%Y-%m"), now.strftime("%Y-%m-%d")
    ok = True

    def compare(key, name, used, limit, unit, period, advice=""):
        share = 100 * used / limit
        print(f"{name}: {used:.2f} of {limit:g} {unit} ({share:.0f}%)")
        for level in (100, percent):
            if share >= level:
                text = f"HexField: {name} is at {share:.0f}% of {limit:g} {unit}. {advice}".strip()
                if level <= 0:
                    notify(text)
                    break
                alert_once(state, f"{key}-{level:g}", period, text, notify)
                # Going straight past 100% must not send the lower alert later.
                state["sent"][f"{key}-{percent:g}"] = period
                break

    add_egress(state, now, boot, counter)
    print(f"outbound traffic today: {state['day_egress'] / GIB:.2f} GiB")
    compare("egress", "outbound traffic this month", state["month_egress"] / GIB,
            float(env.get("EGRESS_LIMIT_GIB") or 200), "GiB", month)
    compare("connections", "open connections", count,
            float(env.get("CONNECTION_LIMIT") or 5000), "connections", day)

    if env.get("CF_ACCOUNT_ID") and env.get("CF_ANALYTICS_TOKEN"):
        try:
            used = turn() / GB
        except Exception as error:  # Any failure: say so, never stay silent.
            print(f"TURN traffic could not be read: {error}", file=sys.stderr)
            alert_once(state, "turn-unreadable", day,
                       "HexField: the TURN traffic could not be read from Cloudflare, so it is not being watched. "
                       "See: journalctl -u hexfield-usage", notify)
            ok = False
        else:
            compare("turn", "TURN traffic this month", used, float(env.get("TURN_LIMIT_GB") or 1000), "GB", month,
                    "Above the limit Cloudflare charges per GB. To stop it, delete the TURN key in the Cloudflare "
                    "dashboard, then check that the traffic stops: open relays may continue for a while.")
    else:
        print("TURN traffic: not checked (CF_ACCOUNT_ID or CF_ANALYTICS_TOKEN is empty)")
    return ok


def save(path, state):
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(state))
    temp.replace(path)


def load(path):
    """The saved state, and an error text if it could not be read."""
    try:
        return (json.loads(path.read_text()) if path.exists() else {}), None
    except ValueError as error:
        return {}, f"{path} is damaged, counting starts again: {error}"


def main():
    env = os.environ
    path = pathlib.Path(env.get("STATE_DIRECTORY", "."), "usage.json")
    state, problem = load(path)
    now = datetime.datetime.now(datetime.timezone.utc)

    def notify(text):
        send(text, env.get("ALERT_URL"), env.get("ALERT_FORMAT"))

    ok = False
    try:
        ok = check(state, now, env, notify, boot=boot_id(), counter=tx_bytes(),
                   count=connections(int(env.get("HEXFIELD_PORT") or 7700)),
                   turn=lambda: turn_egress(env["CF_ACCOUNT_ID"], env["CF_ANALYTICS_TOKEN"], now))
    except Exception as error:
        problem = f"{type(error).__name__}: {error}"
    try:
        if problem:
            ok = False
            print(problem, file=sys.stderr)
            alert_once(state, "check-failed", now.strftime("%Y-%m-%d"),
                       "HexField: the usage check failed. See: journalctl -u hexfield-usage", notify)
    finally:
        # Also after a failed alert: the traffic is counted, and the alert is
        # tried again in the next run.
        save(path, state)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())

"""Run with: python3 -m unittest usage_test (in this directory)."""

import contextlib
import datetime
import io
import pathlib
import tempfile
import unittest

import usage

NOW = datetime.datetime(2027, 1, 15, 12, tzinfo=datetime.timezone.utc)
CF = {"CF_ACCOUNT_ID": "a", "CF_ANALYTICS_TOKEN": "t"}


class UsageTest(unittest.TestCase):
    def setUp(self):
        self.state = {}
        self.alerts = []

    def run_check(self, now=NOW, env=None, boot="b1", counter=0, count=0, turn=lambda: 0, notify=None):
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            return usage.check(self.state, now, env or {}, notify or self.alerts.append,
                               boot=boot, counter=counter, count=count, turn=turn)

    def test_egress_survives_reboot_and_resets_monthly(self):
        self.run_check(counter=500)
        self.assertEqual(self.state["month_egress"], 0)
        self.run_check(counter=800)
        self.run_check(boot="b2", counter=900)
        self.assertEqual(self.state["month_egress"], 1200)
        self.run_check(now=NOW + datetime.timedelta(days=1), boot="b2", counter=950)
        self.assertEqual((self.state["month_egress"], self.state["day_egress"]), (1250, 50))
        self.run_check(now=NOW + datetime.timedelta(days=30), boot="b2", counter=960)
        self.assertEqual(self.state["month_egress"], 10)

    def test_alerts_once_at_80_and_once_at_100_percent_each_month(self):
        for gb in (799, 800, 900, 1000, 1100):
            self.run_check(env=CF, turn=lambda: gb * usage.GB)
        self.assertEqual(len(self.alerts), 2)
        self.assertIn("80%", self.alerts[0])
        self.assertIn("100%", self.alerts[1])
        self.run_check(now=NOW + datetime.timedelta(days=30), env=CF, turn=lambda: 850 * usage.GB)
        self.assertEqual(len(self.alerts), 3)

    def test_unreadable_turn_usage_alerts_once_a_day_and_fails(self):
        def broken():
            raise OSError("no route")

        self.assertFalse(self.run_check(env=CF, turn=broken))
        self.assertFalse(self.run_check(env=CF, turn=broken))
        self.assertEqual(len(self.alerts), 1)

    def test_failed_alert_is_tried_again(self):
        def broken(_text):
            raise OSError("webhook down")

        with self.assertRaises(OSError):
            self.run_check(count=4500, notify=broken)
        self.run_check(count=4500)
        self.assertEqual(len(self.alerts), 1)

    def test_zero_percent_alerts_in_every_run_and_keeps_real_alerts(self):
        self.run_check(env={"ALERT_PERCENT": "0"})
        self.run_check(env={"ALERT_PERCENT": "0"})
        self.assertEqual(len(self.alerts), 4)
        self.run_check(count=4500)
        self.assertEqual(len(self.alerts), 5)

    def test_damaged_state_is_reported_and_replaced(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = pathlib.Path(tmp, "usage.json")
            self.assertEqual(usage.load(path), ({}, None))
            path.write_text("{broken")
            state, problem = usage.load(path)
            self.assertEqual(state, {})
            self.assertIn("damaged", problem)

    def test_connections_counts_established_on_the_server_port(self):
        with tempfile.TemporaryDirectory() as tmp:
            table = pathlib.Path(tmp, "tcp")
            table.write_text(
                "  sl  local_address rem_address   st\n"
                "   0: 0100007F:1E14 00000000:0000 0A\n"  # listening
                "   1: 0100007F:1E14 0100007F:C001 01\n"  # counted
                "   2: 0100007F:C001 0100007F:1E14 01\n"  # Caddy's end
                "   3: 0100007F:1E14 0100007F:C002 06\n"  # closing
            )
            self.assertEqual(usage.connections(7700, (str(table), tmp + "/missing")), 1)

    def test_parse_turn(self):
        body = {"data": {"viewer": {"accounts": [
            {"callsTurnUsageAdaptiveGroups": [{"sum": {"egressBytes": 7}}]}]}}, "errors": None}
        self.assertEqual(usage.parse_turn(body), 7)
        body["data"]["viewer"]["accounts"][0]["callsTurnUsageAdaptiveGroups"] = []
        self.assertEqual(usage.parse_turn(body), 0)
        for bad in ({"errors": [{"message": "denied"}]}, {"data": {"viewer": {"accounts": []}}}):
            with self.assertRaises(RuntimeError):
                usage.parse_turn(bad)


if __name__ == "__main__":
    unittest.main()

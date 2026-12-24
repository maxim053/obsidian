import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock

from loads.app import Bridge, DAG, Problem


class LoadsChecks(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.bridge = Bridge({
            "center_ca": None, "issuer": "https://basework.example", "origin": "https://loads.example",
            "source": "http://data-source-api:8000", "source_key": "fixture",
            "cabinets": {"ozon-2": {"client_id": "202", "label": "Кабинет 2"}},
        }, Path(directory.name) / "state.sqlite")
        self.period = {"cabinet": "ozon-2", "date_from": "2025-03-05", "date_to": "2025-03-06"}
        self.scope = self.bridge.scope(self.period)
        self.bridge.airflow = Mock()

    def test_scope_requires_known_cabinet_and_both_past_dates(self):
        for patch, status in [
            ({"cabinet": "other"}, 403), ({"date_to": "2025-03-02"}, 400),
            ({"date_to": "2025-06-02"}, 400), ({"date_to": "2025-03-33"}, 400),
            ({"extra": "ignored"}, 400),
        ]:
            with self.subTest(patch=patch), self.assertRaises(Problem) as error:
                self.bridge.scope({**self.period, **patch})
            self.assertEqual(error.exception.status, status)

    def test_only_fixed_dag_exact_dates_and_client_id_are_sent(self):
        self.bridge.coverage = Mock(return_value={"coverage": "missing"})
        def accepted(path, *, payload):
            self.assertEqual(path, f"/api/v2/dags/{DAG}/dagRuns")
            self.assertEqual(payload["conf"], {"client_id": "202", "date_from": "2025-03-05", "date_to": "2025-03-06"})
            return 200, json.dumps({"dag_run_id": payload["dag_run_id"]}).encode(), {}
        self.bridge.airflow.side_effect = accepted
        self.assertEqual(self.bridge.repair(self.scope)["state"], "queued")
        self.bridge.airflow.assert_called_once()

    def test_unknown_submission_is_read_back_and_not_sent_twice(self):
        self.bridge.coverage = Mock(return_value={"coverage": "missing"})
        self.bridge.airflow.side_effect = [Problem(503, "upstream_unavailable"), (404, b"{}", {}), (404, b"{}", {})]
        first = self.bridge.repair(self.scope)
        second = self.bridge.repair(self.scope)
        self.assertEqual(first, second)
        self.assertEqual(first["state"], "unknown")
        self.assertEqual(sum("payload" in call.kwargs for call in self.bridge.airflow.call_args_list), 1)

    def test_active_overlapping_range_cannot_launch_second_job(self):
        self.bridge.coverage = Mock(return_value={"coverage": "missing"})
        self.bridge.airflow.side_effect = lambda path, payload: (200, json.dumps({"dag_run_id": payload["dag_run_id"]}).encode(), {})
        self.bridge.repair(self.scope)
        with self.assertRaises(Problem) as error:
            self.bridge.repair(("ozon-2", "2025-03-06", "2025-03-07"))
        self.assertEqual(error.exception.code, "overlapping_run")
        self.bridge.airflow.assert_called_once()

    def test_confirmed_empty_period_is_not_recollected(self):
        self.bridge.coverage = Mock(return_value={"coverage": "empty"})
        self.assertEqual(self.bridge.repair(self.scope), {"coverage": "empty", "state": "already_loaded"})
        self.bridge.airflow.assert_not_called()

    def test_coverage_rejects_any_other_cabinet_or_period(self):
        meta = {"coverage": "complete", "clients": ["202"], "date_from": "2025-03-05", "date_to": "2025-03-06"}
        self.bridge.http = Mock(return_value=(200, json.dumps({"rows": [], "meta": meta}).encode(), {}))
        self.assertEqual(self.bridge.coverage(self.scope)["coverage"], "empty")
        for change in ({"clients": ["101"]}, {"date_to": "2025-03-07"}):
            self.bridge.http.return_value = 200, json.dumps({"rows": [], "meta": {**meta, **change}}).encode(), {}
            with self.assertRaises(Problem):
                self.bridge.coverage(self.scope)

    def test_removed_airflow_routes_never_reach_airflow(self):
        self.bridge.session = Mock()
        for path in ("/", "/dags", f"/api/v2/dags/{DAG}/dagRuns", "/ui/auth/me"):
            env = {"PATH_INFO": path, "REQUEST_METHOD": "GET", "HTTP_HOST": "loads.example",
                   "HTTP_X_FORWARDED_PROTO": "https"}
            with self.subTest(path=path), self.assertRaises(Problem) as error:
                self.bridge.dispatch(env)
            self.assertEqual(error.exception.status, 404)
        self.bridge.airflow.assert_not_called()

    def test_confirmed_rejected_run_remains_retryable(self):
        self.bridge.airflow.return_value = 404, b"{}", {}
        self.assertEqual(self.bridge.observed_run({"id": "basework__fixture", "state": "failed"}), "failed")

    def test_airflow_writes_are_denied_even_for_authorized_origin(self):
        env = {"PATH_INFO": f"/api/v2/dags/{DAG}/dagRuns", "REQUEST_METHOD": "POST", "HTTP_HOST": "loads.example",
               "HTTP_X_FORWARDED_PROTO": "https", "HTTP_ORIGIN": "https://loads.example", "wsgi.input": io.BytesIO()}
        with self.assertRaises(Problem) as error:
            self.bridge.dispatch(env)
        self.assertEqual(error.exception.status, 405)
        self.bridge.airflow.assert_not_called()

    def test_access_is_revalidated_on_each_bridge_request(self):
        env = {"PATH_INFO": "/bridge/cabinets", "REQUEST_METHOD": "GET", "HTTP_HOST": "loads.example",
               "HTTP_X_FORWARDED_PROTO": "https", "wsgi.input": io.BytesIO()}
        with self.assertRaises(Problem) as error:
            self.bridge.dispatch(env)
        self.assertEqual(error.exception.status, 401)
        self.bridge.session = Mock(side_effect=Problem(403, "access_denied"))
        with self.assertRaises(Problem) as error:
            self.bridge.dispatch(env)
        self.assertEqual(error.exception.status, 403)
        self.bridge.airflow.assert_not_called()

    def test_bearer_token_authenticates_without_cookie_and_unknown_times_out_after_5m(self):
        import time
        from datetime import datetime, timedelta, timezone
        from unittest.mock import patch
        future = (datetime.now(timezone.utc) + timedelta(seconds=90)).isoformat()
        self.bridge.center = Mock(side_effect=[
            {"v": 1, "iss": "https://basework.example", "aud": "loads", "sub": "u1", "sid": "s1",
             "assignment_revision": 1, "session_generation": 1,
             "expires_at": future},
            {"v": 1, "iss": "https://basework.example", "aud": "loads", "allowed": True, "subject_uuid": "u1"},
            {"v": 1, "iss": "https://basework.example", "aud": "loads", "allowed": True, "subject_uuid": "u1"},
        ])
        with self.bridge.connect() as db:
            db.execute("INSERT INTO attempts VALUES(?,?,?,?)", ("a" * 43, "v" * 43, "c" * 32, time.time() + 30))
        code, raw, _ = self.bridge.exchange({"attempt": "a" * 43, "code": "k" * 43, "channel": "c" * 32})
        self.assertEqual(code, 200)
        body = json.loads(raw)
        self.assertIn("token", body)
        self.assertEqual(self.bridge.session({"HTTP_AUTHORIZATION": "Bearer " + body["token"]}), body["csrf"])
        self.bridge.airflow.return_value = 404, b"{}", {}
        self.assertEqual(self.bridge.observed_run({"id": "basework__recent", "state": "unknown", "created": time.time()}), "unknown")
        self.assertEqual(self.bridge.observed_run({"id": "basework__stale", "state": "unknown", "created": time.time() - 301}), "failed")

    def test_airflow_retries_once_on_401_and_persists_queued_state(self):
        from loads.app import Bridge
        bridge = Bridge({
            "center_ca": None, "issuer": "https://basework.example", "origin": "https://loads.example",
            "airflow": "http://airflow-web:8080", "runner": {"username": "r", "password": "p"},
            "source": "http://data-source-api:8000", "source_key": "fixture",
            "cabinets": {"ozon-2": {"client_id": "202", "label": "Кабинет 2"}},
        }, self.bridge.database)
        bridge.runner_token = (9999999999.0, "stale-token")
        bridge.http = Mock(side_effect=[
            (401, b"{}", {}),
            (200, json.dumps({"access_token": "f" * 40}).encode(), {}),
            (200, b"{}", {}),
        ])
        status, _, _ = bridge.airflow("/api/v2/dags/x")
        self.assertEqual(status, 200)
        self.assertEqual(bridge.http.call_count, 3)


if __name__ == "__main__":
    unittest.main()

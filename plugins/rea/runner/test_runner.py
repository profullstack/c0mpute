#!/usr/bin/env python3
"""Contract tests for the rea runner — pure job logic (validation, env/argv
assembly, report shaping). No rea-agents/node needed; gates the image build."""
import json
import unittest
from pathlib import Path

import runner


def good_job(**over):
    job = {
        "workload": "rea.analyze",
        "artifact_kind": "binary",
        "artifact_name": "sample.bin",
        "task": "List syscalls and network endpoints",
        "time_limit_secs": 600,
        "authorization": {
            "assertion": "malware-triage",
            "scope": "incident INC-42, sample we own",
            "buyer_did": "did:key:zabc",
        },
    }
    job.update(over)
    return job


class Validation(unittest.TestCase):
    def test_good_job_passes(self):
        runner.validate_job(good_job())
        runner.validate_job(good_job(artifact_kind="url", artifact_name=None, url="https://example.com"))

    def test_authorization_required(self):
        j = good_job()
        del j["authorization"]
        with self.assertRaises(runner.JobError):
            runner.validate_job(j)

    def test_bad_assertion_refused(self):
        with self.assertRaises(runner.JobError):
            runner.validate_job(good_job(authorization={"assertion": "whatever", "scope": "x", "buyer_did": "d"}))

    def test_scope_and_did_required(self):
        with self.assertRaises(runner.JobError):
            runner.validate_job(good_job(authorization={"assertion": "ctf", "scope": "", "buyer_did": "d"}))

    def test_unknown_kind_refused(self):
        with self.assertRaises(runner.JobError):
            runner.validate_job(good_job(artifact_kind="firmware-blob"))

    def test_url_job_needs_http_url(self):
        with self.assertRaises(runner.JobError):
            runner.validate_job(good_job(artifact_kind="url", artifact_name=None, url="file:///etc/passwd"))

    def test_file_job_needs_name_and_task(self):
        with self.assertRaises(runner.JobError):
            runner.validate_job(good_job(artifact_name=""))
        with self.assertRaises(runner.JobError):
            runner.validate_job(good_job(task="   "))


class EnvAndArgv(unittest.TestCase):
    def test_env_points_rea_at_local_inference_only(self):
        env = runner.rea_env(good_job(), "http://127.0.0.1:11434/v1", "qwen2.5-coder:7b")
        self.assertEqual(env["REA_LLM_BASE_URL"], "http://127.0.0.1:11434/v1")
        self.assertEqual(env["OPENAI_BASE_URL"], "http://127.0.0.1:11434/v1")
        self.assertEqual(env["REA_MODEL"], "qwen2.5-coder:7b")
        # No third-party key is required or forwarded as real.
        self.assertEqual(env["OPENAI_API_KEY"], "c0mpute-local")

    def test_argv_is_argv_only_and_no_install(self):
        argv = runner.rea_argv(good_job(), "/job/artifact/sample.bin")
        self.assertEqual(argv[0], "npx")
        self.assertIn("--no-install", argv)   # never pulls a different version
        self.assertIn("rea-agents", argv)
        self.assertIn("--json", argv)
        self.assertIn("/job/artifact/sample.bin", argv)
        self.assertIn("--kind", argv)
        self.assertEqual(argv[argv.index("--kind") + 1], "binary")

    def test_target_for_file_and_url(self):
        self.assertTrue(runner.target_for(good_job(), Path("/job")).endswith("/job/artifact/sample.bin"))
        self.assertEqual(
            runner.target_for(good_job(artifact_kind="url", url="https://a.test"), Path("/job")),
            "https://a.test")


class Report(unittest.TestCase):
    def test_report_echoes_authorization(self):
        rep = runner.build_report(good_job(), exit_code=0, started=0.0, timed_out=False)
        self.assertEqual(rep["authorization"]["assertion"], "malware-triage")
        self.assertEqual(rep["artifact_kind"], "binary")
        json.dumps(rep)


if __name__ == "__main__":
    unittest.main(verbosity=2)

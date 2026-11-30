#!/usr/bin/env python3
"""Contract tests for the crack runner. These test the pure job logic
(validation, argv building, report shaping, potfile parsing) and do NOT
require hashcat or John to be installed, so they run anywhere python does
and gate the Dockerfile build (RUN python test_runner.py)."""
import json
import tempfile
import unittest
from pathlib import Path

import runner


def good_job(**over):
    job = {
        "workload": "crack.run",
        "hash_mode": 0,
        "attack": "wordlist",
        "wordlist": "rockyou",
        "rules": "best64",
        "backend": "gpu",
        "time_limit_secs": 60,
        "authorization": {
            "assertion": "authorized-engagement",
            "scope": "ACME pentest SOW-1234",
            "buyer_did": "did:key:zabc",
        },
    }
    job.update(over)
    return job


class Validation(unittest.TestCase):
    def test_a_good_job_passes(self):
        runner.validate_job(good_job())

    def test_authorization_is_required(self):
        j = good_job()
        del j["authorization"]
        with self.assertRaises(runner.JobError):
            runner.validate_job(j)

    def test_bad_assertion_refused(self):
        with self.assertRaises(runner.JobError):
            runner.validate_job(good_job(authorization={
                "assertion": "because-i-said-so", "scope": "x", "buyer_did": "did:key:z"}))

    def test_scope_and_did_required(self):
        with self.assertRaises(runner.JobError):
            runner.validate_job(good_job(authorization={
                "assertion": "ctf", "scope": "   ", "buyer_did": "did:key:z"}))
        with self.assertRaises(runner.JobError):
            runner.validate_job(good_job(authorization={
                "assertion": "ctf", "scope": "picoCTF", "buyer_did": ""}))

    def test_unknown_wordlist_and_rules_refused(self):
        with self.assertRaises(runner.JobError):
            runner.validate_job(good_job(wordlist="/etc/shadow"))
        with self.assertRaises(runner.JobError):
            runner.validate_job(good_job(rules="../../evil.rule"))

    def test_mask_requires_mask(self):
        with self.assertRaises(runner.JobError):
            runner.validate_job(good_job(attack="mask", wordlist=None, mask=""))
        runner.validate_job(good_job(attack="mask", wordlist=None, rules=None, mask="?a?a?a?a"))

    def test_bad_hash_mode_refused(self):
        with self.assertRaises(runner.JobError):
            runner.validate_job(good_job(hash_mode="not-a-number"))


class Argv(unittest.TestCase):
    def test_wordlist_argv_is_argv_only_and_names_cached_files(self):
        argv = runner.hashcat_argv(good_job(), Path("/job/hashes.txt"),
                                   Path("/job/cracked.pot"), cache=Path("/cache"))
        self.assertEqual(argv[0], "hashcat")
        self.assertIn("--force", argv)  # proceed under pocl CPU / VM self-check
        self.assertIn("-a", argv)
        self.assertEqual(argv[argv.index("-a") + 1], "0")
        self.assertIn("/cache/wordlists/rockyou.txt", argv)
        self.assertIn("/cache/rules/best64.rule", argv)
        # GPU backend -> device type 2.
        self.assertEqual(argv[argv.index("-D") + 1], "2")
        # No shell metacharacters smuggled in: every arg is a plain token.
        self.assertTrue(all(isinstance(a, str) for a in argv))

    def test_cpu_backend_pins_device_type_1(self):
        argv = runner.hashcat_argv(good_job(backend="cpu"), Path("/j/h"),
                                   Path("/j/p"), cache=Path("/cache"))
        self.assertEqual(argv[argv.index("-D") + 1], "1")

    def test_mask_argv_uses_attack_mode_3(self):
        argv = runner.hashcat_argv(good_job(attack="mask", wordlist=None, rules=None, mask="?d?d?d?d"),
                                   Path("/j/h"), Path("/j/p"))
        self.assertEqual(argv[argv.index("-a") + 1], "3")
        self.assertIn("?d?d?d?d", argv)

    def test_john_argv_cpu_only(self):
        argv = runner.john_argv(good_job(jtr_format="raw-sha1"), Path("/j/h"))
        self.assertEqual(argv[0], "john")
        self.assertIn("--format=raw-sha1", argv)


class Report(unittest.TestCase):
    def test_potfile_parsing(self):
        with tempfile.TemporaryDirectory() as d:
            pot = Path(d) / "cracked.pot"
            pot.write_text("5f4dcc3b5aa765d61d8327deb882cf99:password\nabc:123\n\nnope\n")
            self.assertEqual(runner.parse_potfile(pot),
                             ["5f4dcc3b5aa765d61d8327deb882cf99:password", "abc:123"])

    def test_report_echoes_authorization_and_counts(self):
        rep = runner.build_report(good_job(), "hashcat",
                                  ["a:b", "c:d"], total=10, started=0.0,
                                  exit_code=0, timed_out=False)
        self.assertEqual(rep["cracked"], 2)
        self.assertEqual(rep["total_hashes"], 10)
        self.assertEqual(rep["authorization"]["assertion"], "authorized-engagement")
        self.assertEqual(rep["authorization"]["scope"], "ACME pentest SOW-1234")
        # serializable
        json.dumps(rep)


if __name__ == "__main__":
    unittest.main(verbosity=2)

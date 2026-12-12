# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""MS2-F11 / MS1-F18: ingestion records a license; a download is https, allowed and verified."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import pytest
import yaml
from click.testing import CliRunner

from data.ingestion.ingest import (
    cli,
    require_license,
    sha256_file,
    validate_download_url,
    verify_download,
)


class TestLicense:
    @pytest.mark.parametrize("value", ["", "  ", "unknown", "UNKNOWN", "n/a", "tbd", None])
    def test_a_missing_or_unknown_license_is_refused(self, value: str | None) -> None:
        with pytest.raises(ValueError, match="license is required"):
            require_license(value)

    def test_a_license_id_is_accepted(self) -> None:
        assert require_license(" apache-2.0 ") == "apache-2.0"


class TestDownloadUrl:
    ALLOWED = ["data.example.org"]

    def test_https_from_an_allowed_host_passes(self) -> None:
        url = "https://data.example.org/corpus.jsonl"
        assert validate_download_url(url, self.ALLOWED) == url

    @pytest.mark.parametrize(
        "url",
        [
            "http://data.example.org/corpus.jsonl",
            "file:///etc/passwd",
            "ftp://data.example.org/corpus.jsonl",
        ],
    )
    def test_other_schemes_are_refused(self, url: str) -> None:
        with pytest.raises(ValueError, match="only https"):
            validate_download_url(url, self.ALLOWED)

    def test_a_host_outside_the_allowlist_is_refused(self) -> None:
        with pytest.raises(ValueError, match="not in the allowlist"):
            validate_download_url("https://evil.example.net/corpus.jsonl", self.ALLOWED)

    def test_a_download_without_an_allowlist_is_refused(self) -> None:
        with pytest.raises(ValueError, match="at least one"):
            validate_download_url("https://data.example.org/corpus.jsonl", [])


class TestChecksum:
    def test_a_matching_download_is_kept(self, tmp_path: Path) -> None:
        path = tmp_path / "corpus.jsonl"
        path.write_text('{"text": "hello"}\n')
        verify_download(path, hashlib.sha256(path.read_bytes()).hexdigest())
        assert path.exists()

    def test_a_mismatching_download_is_deleted_and_fails(self, tmp_path: Path) -> None:
        path = tmp_path / "corpus.jsonl"
        path.write_text('{"text": "tampered"}\n')
        with pytest.raises(ValueError, match="SHA-256 mismatch"):
            verify_download(path, "0" * 64)
        assert not path.exists()

    def test_sha256_is_over_the_bytes_of_the_file(self, tmp_path: Path) -> None:
        path = tmp_path / "x.jsonl"
        path.write_bytes(b"abc")
        assert sha256_file(path) == hashlib.sha256(b"abc").hexdigest()


class TestCli:
    def _source(self, tmp_path: Path) -> Path:
        source = tmp_path / "in.jsonl"
        source.write_text(
            "".join(json.dumps({"text": f"record number {i}"}) + "\n" for i in range(3))
        )
        return source

    def test_the_license_option_is_required(self, tmp_path: Path) -> None:
        result = CliRunner().invoke(
            cli,
            ["--source", str(self._source(tmp_path)), "--format", "jsonl",
             "--output", str(tmp_path / "out.jsonl")],
        )  # fmt: skip
        assert result.exit_code != 0
        assert "--license" in result.output

    def test_an_unknown_license_is_refused(self, tmp_path: Path) -> None:
        result = CliRunner().invoke(
            cli,
            ["--source", str(self._source(tmp_path)), "--format", "jsonl",
             "--output", str(tmp_path / "out.jsonl"), "--license", "unknown"],
        )  # fmt: skip
        assert result.exit_code != 0
        assert "license is required" in result.output

    def test_the_manifest_records_the_license_and_the_file_checksum(self, tmp_path: Path) -> None:
        out = tmp_path / "out.jsonl"
        result = CliRunner().invoke(
            cli,
            ["--source", str(self._source(tmp_path)), "--format", "jsonl",
             "--output", str(out), "--license", "apache-2.0"],
        )  # fmt: skip
        assert result.exit_code == 0, result.output
        manifest = yaml.safe_load(out.with_suffix(".manifest.yaml").read_text())
        assert manifest["license"] == "apache-2.0"
        assert manifest["sha256"] == hashlib.sha256(out.read_bytes()).hexdigest()
        assert manifest["splits"][0]["sha256"] == manifest["sha256"]
        assert manifest["collection_date"]

    def test_a_url_source_needs_its_checksum_and_an_allowed_host(self, tmp_path: Path) -> None:
        base = ["--source", "https://data.example.org/c.jsonl", "--format", "jsonl",
                "--output", str(tmp_path / "out.jsonl"), "--license", "apache-2.0"]  # fmt: skip
        no_sha = CliRunner().invoke(cli, [*base, "--allowed-host", "data.example.org"])
        assert no_sha.exit_code != 0 and "--source-sha256" in no_sha.output
        no_host = CliRunner().invoke(cli, [*base, "--source-sha256", "a" * 64])
        assert no_host.exit_code != 0 and "allowed-host" in no_host.output
        plain_http = CliRunner().invoke(
            cli,
            [*base[:1], "http://data.example.org/c.jsonl", *base[2:],
             "--allowed-host", "data.example.org", "--source-sha256", "a" * 64],
        )  # fmt: skip
        assert plain_http.exit_code != 0 and "only https" in plain_http.output

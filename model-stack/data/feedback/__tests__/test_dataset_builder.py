# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""R3-26 mechanism: the builder reads only the consent-filtered export and keeps provenance."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

import pytest
import yaml
from click.testing import CliRunner

from data.feedback.dataset_builder import (
    BuilderError,
    BuildPolicy,
    affected_by_erasure,
    build_datasets,
    main,
    read_trace_file,
)

TENANT_A = "a" * 32
TENANT_B = "b" * 32
PROMPT = [{"role": "user", "content": "What is 17 times 3? Answer with FINAL: <number>."}]

VERIFIER = {"value": "accepted", "source": "verifier", "objective": True, "weak": False}
EVALUATOR_FAIL = {
    "value": "rejected",
    "source": "task_specific_evaluator",
    "objective": True,
    "weak": False,
}
NO_LABEL = {"value": None, "source": "none", "objective": False, "weak": False}
JUDGE_OK = {"value": "accepted", "source": "llm_judge", "objective": False, "weak": False}
WEAK_OK = {"value": "accepted", "source": "verifier", "objective": False, "weak": True}


def _candidate(
    index: int, model: str, text: str, label: dict[str, Any], *, selected: bool = False
) -> dict[str, Any]:
    return {
        "index": index,
        "model_id": model,
        "provider_id": model.split("/")[0],
        "role": "voter",
        "success": True,
        "selected": selected,
        "response": text,
        "response_status": "ok",
        "label": label,
    }


def _trace(trace_hash: str, **overrides: Any) -> dict[str, Any]:
    row: dict[str, Any] = {
        "schema_version": 2,
        "trace_id_hash": trace_hash,
        "tenant_key": TENANT_A,
        "consent_version": "terms-2026-11",
        "strategy": "consensus",
        "task_type": "math",
        "complexity": "low",
        "prompt": {"status": "ok", "messages": PROMPT},
        "candidates": [
            _candidate(0, "openai/gpt-x", "17 * 3 = 51. FINAL: 51", VERIFIER, selected=True),
            _candidate(1, "anthropic/claude-y", "17 * 3 = 41. FINAL: 41", EVALUATOR_FAIL),
        ],
        "final": {"response": "17 * 3 = 51. FINAL: 51", "response_status": "ok", "label": VERIFIER},
        "content_included": True,
        "created_at": "2026-11-28T01:00:00.000Z",
    }
    row.update(overrides)
    return row


CLEARED = frozenset({"openai", "anthropic"})


def _policy(**overrides: Any) -> BuildPolicy:
    values: dict[str, Any] = {"cleared_providers": CLEARED}
    values.update(overrides)
    return BuildPolicy(**values)


class TestExamples:
    def test_an_objectively_accepted_answer_becomes_an_sft_example(self) -> None:
        result = build_datasets([_trace("t1")], _policy())
        assert len(result.sft) == 1
        record = result.sft[0]
        assert record["messages"] == [
            *PROMPT,
            {"role": "assistant", "content": "17 * 3 = 51. FINAL: 51"},
        ]
        assert record["metadata"] == {
            "trace_id_hash": "t1",
            "tenant_key": TENANT_A,
            "consent_version": "terms-2026-11",
            "strategy": "consensus",
            "task_type": "math",
            "label_source": "verifier",
            "label_method": None,
            "producers": ["openai/openai/gpt-x"],
            "license": "customer-consent-opt-in",
        }

    def test_an_accepted_and_a_rejected_answer_become_a_dpo_pair(self) -> None:
        result = build_datasets([_trace("t1")], _policy())
        assert len(result.dpo) == 1
        pair = result.dpo[0]
        assert pair["prompt"] == PROMPT
        assert pair["chosen"] == "17 * 3 = 51. FINAL: 51"
        assert pair["rejected"] == "17 * 3 = 41. FINAL: 41"
        assert pair["metadata"]["rejected_label_source"] == "task_specific_evaluator"

    @pytest.mark.parametrize("label", [NO_LABEL, JUDGE_OK, WEAK_OK])
    def test_a_label_that_is_not_ground_truth_yields_nothing(self, label: dict[str, Any]) -> None:
        trace = _trace(
            "t1",
            candidates=[_candidate(0, "openai/gpt-x", "FINAL: 51", label, selected=True)],
            final={"response": "FINAL: 51", "response_status": "ok", "label": label},
        )
        result = build_datasets([trace], _policy())
        assert result.sft == [] and result.dpo == []
        assert result.excluded["final_answer_without_objective_label"] == 1

    def test_a_rejected_answer_with_no_accepted_one_yields_no_pair(self) -> None:
        trace = _trace(
            "t1",
            candidates=[_candidate(0, "openai/gpt-x", "FINAL: 41", EVALUATOR_FAIL)],
            final={"response": "FINAL: 41", "response_status": "ok", "label": NO_LABEL},
        )
        assert build_datasets([trace], _policy()).dpo == []

    def test_at_most_two_pairs_per_trace(self) -> None:
        trace = _trace("t1")
        trace["candidates"] += [
            _candidate(2, "openai/gpt-x", "FINAL: 40", EVALUATOR_FAIL),
            _candidate(3, "openai/gpt-x", "FINAL: 42", EVALUATOR_FAIL),
        ]
        assert len(build_datasets([trace], _policy()).dpo) == 2

    def test_a_row_without_content_is_left_out_with_a_reason(self) -> None:
        cases: list[tuple[dict[str, Any], str]] = [
            ({"content_included": False}, "row_without_content"),
            ({"prompt": {"status": "withheld_pii_residual", "messages": None}}, "no_prompt"),
            ({"tenant_key": ""}, "row_without_tenant_key_or_consent_version"),
            ({"schema_version": 1}, "row_not_schema_v2"),
        ]
        for override, reason in cases:
            result = build_datasets([_trace("t1", **override)], _policy())
            assert result.sft == [] and result.excluded[reason] == 1, reason

    def test_the_same_request_in_two_extractions_counts_once(self) -> None:
        result = build_datasets([_trace("t1"), _trace("t1")], _policy())
        assert len(result.sft) == 1
        assert result.duplicates == 1

    def test_an_example_the_dataset_scan_still_flags_is_not_written(self) -> None:
        trace = _trace(
            "t1",
            final={
                "response": "Mail jane.doe@example.com. FINAL: 51",
                "response_status": "ok",
                "label": VERIFIER,
            },
        )
        result = build_datasets([trace], _policy())
        assert result.sft == []
        assert result.excluded["pii_found_by_dataset_scan"] >= 1


class TestProviderTerms:
    def test_an_uncleared_provider_is_excluded_by_default(self) -> None:
        result = build_datasets([_trace("t1")], BuildPolicy())
        assert result.sft == [] and result.dpo == []
        assert result.excluded["provider_not_cleared"] >= 1

    def test_a_synthesis_needs_every_provider_that_fed_it_to_be_cleared(self) -> None:
        trace = _trace("t1")
        trace["candidates"][0]["selected"] = False  # the final text is a synthesis of both
        result = build_datasets([trace], _policy(cleared_providers=frozenset({"openai"})))
        assert result.sft == []

    def test_a_cleared_model_id_is_enough(self) -> None:
        result = build_datasets(
            [_trace("t1")],
            _policy(cleared_providers=frozenset({"openai/openai/gpt-x", "anthropic"})),
        )
        assert len(result.sft) == 1

    def test_the_override_is_explicit_and_recorded(self, tmp_path: Path) -> None:
        paths = _write_export(tmp_path, [_trace("t1")])
        out = tmp_path / "out"
        result = CliRunner().invoke(
            main,
            ["--export-dir", str(tmp_path), "--output-dir", str(out),
             "--allow-unreviewed-provider-terms", "--name", "t"],
        )  # fmt: skip
        assert result.exit_code == 0, result.output
        build = json.loads((out / "build-manifest.json").read_text())
        assert build["counts"]["sft_examples"] == 1
        assert build["policy"]["provider_terms"] == "unreviewed-override"
        assert "provider-terms:unreviewed-override" in build["datasets"]["sft"]["processing_steps"]
        assert paths


class TestGuard:
    def test_an_example_that_shares_a_13_gram_with_a_benchmark_item_is_dropped(self) -> None:
        from flywheel.replay.build_replay_set import build_guard_index

        guard = frozenset(
            build_guard_index(["17 * 3 = 51. FINAL: 51 and some more words to reach thirteen"])
        )
        trace = _trace(
            "t1",
            final={
                "response": "17 * 3 = 51. FINAL: 51 and some more words to reach thirteen",
                "response_status": "ok",
                "label": VERIFIER,
            },
        )
        result = build_datasets([trace], _policy(guard=guard))
        assert result.sft == []
        assert result.excluded["shares_ngram_with_guard"] >= 1


def _write_export(
    directory: Path,
    rows: list[dict[str, Any]],
    *,
    name: str = "2026-11-28-1",
    consent: Any = "default",
    pii: Any = "default",
) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    trace_file = f"feedback-traces-v2-{name}.jsonl"
    body = "".join(json.dumps(r, sort_keys=True) + "\n" for r in rows)
    (directory / trace_file).write_text(body)
    manifest: dict[str, Any] = {
        "extraction_id": f"extract-{name}",
        "extracted_at": "2026-11-28T02:00:00.000Z",
        "traces_v2": {
            "file": trace_file,
            "row_count": len(rows),
            "sha256": hashlib.sha256(body.encode()).hexdigest(),
        },
        "consent": {"policy": "opt-in", "organizations_granted": 2, "tenants_exported": 1}
        if consent == "default"
        else consent,
        "pii": {
            "status": "redacted",
            "detector": "regex-v1",
            "recall_measured": False,
            "residual_limit": 0.01,
            "streams": {"traces_v2": {"rows_scanned": max(len(rows), 1), "residual_rate": 0.0}},
        }
        if pii == "default"
        else pii,
    }
    if manifest["consent"] is None:
        del manifest["consent"]
    path = directory / f"extraction-manifest-{name}.json"
    path.write_text(json.dumps(manifest))
    return path


class TestReadsOnlyAConsentedExport:
    def test_a_manifest_without_the_consent_block_is_refused(self, tmp_path: Path) -> None:
        path = _write_export(tmp_path, [_trace("t1")], consent=None)
        with pytest.raises(BuilderError, match="opt-in"):
            read_trace_file(path)

    def test_a_trace_file_that_changed_after_export_is_refused(self, tmp_path: Path) -> None:
        path = _write_export(tmp_path, [_trace("t1")])
        trace_file = next(tmp_path.glob("feedback-traces-v2-*.jsonl"))
        trace_file.write_text(trace_file.read_text() + json.dumps(_trace("t-injected")) + "\n")
        with pytest.raises(BuilderError, match="changed after it was exported"):
            read_trace_file(path)

    def test_an_export_above_the_pii_limit_is_refused(self, tmp_path: Path) -> None:
        bad = {
            "status": "residual_above_limit",
            "residual_limit": 0.01,
            "streams": {"traces_v2": {"rows_scanned": 10, "residual_rate": 0.3}},
        }
        path = _write_export(tmp_path, [_trace("t1")], pii=bad)
        with pytest.raises(BuilderError, match="PII status"):
            read_trace_file(path)

    def test_a_declared_clean_status_is_recomputed_from_the_numbers(self, tmp_path: Path) -> None:
        lying = {
            "status": "clean",
            "residual_limit": 0.01,
            "streams": {"traces_v2": {"rows_scanned": 10, "residual_rate": 0.3}},
        }
        path = _write_export(tmp_path, [_trace("t1")], pii=lying)
        with pytest.raises(BuilderError, match="PII status"):
            read_trace_file(path)

    def test_files_the_manifest_does_not_name_are_never_read(self, tmp_path: Path) -> None:
        _write_export(tmp_path, [_trace("t1")])
        stray = _trace("t-stray", tenant_key=TENANT_B)
        (tmp_path / "feedback-traces-v2-stray.jsonl").write_text(json.dumps(stray) + "\n")
        out = tmp_path / "out"
        result = CliRunner().invoke(
            main,
            ["--export-dir", str(tmp_path), "--output-dir", str(out),
             "--allow-unreviewed-provider-terms"],
        )  # fmt: skip
        assert result.exit_code == 0, result.output
        build = json.loads((out / "build-manifest.json").read_text())
        assert build["lineage"]["tenant_keys"] == [TENANT_A]
        assert build["counts"]["traces_read"] == 1


class TestOutputs:
    def _build(self, tmp_path: Path, rows: list[dict[str, Any]], *extra: str) -> Path:
        _write_export(tmp_path, rows)
        out = tmp_path / "out"
        result = CliRunner().invoke(
            main,
            ["--export-dir", str(tmp_path), "--output-dir", str(out), "--name", "fb",
             "--allow-unreviewed-provider-terms", *extra],
        )  # fmt: skip
        assert result.exit_code == 0, result.output
        return out

    def test_the_manifest_records_license_checksums_and_lineage(self, tmp_path: Path) -> None:
        rows = [_trace(f"t{i}") for i in range(30)]
        out = self._build(tmp_path, rows)
        build = json.loads((out / "build-manifest.json").read_text())

        assert build["inputs"][0]["traces_sha256"]
        assert build["inputs"][0]["consent"] == "opt-in"
        assert build["lineage"] == {
            "license": "customer-consent-opt-in",
            "tenant_keys": [TENANT_A],
            "consent_versions": ["terms-2026-11"],
        }
        for file_name, info in build["files"].items():
            data = (out / file_name).read_bytes()
            assert info["sha256"] == hashlib.sha256(data).hexdigest()
            assert info["rows"] == len(data.decode().splitlines())
        assert build["counts"]["sft_examples"] == 30
        assert (
            build["files"]["sft-train.jsonl"]["rows"]
            + build["files"]["sft-validation.jsonl"]["rows"]
            == 30
        )

    def test_the_dataset_manifests_are_valid_dataset_manifests(self, tmp_path: Path) -> None:
        from data.schemas.dataset_manifest import DatasetManifest

        out = self._build(tmp_path, [_trace("t1")])
        for kind in ("sft", "dpo"):
            raw = yaml.safe_load((out / f"fb-{kind}.manifest.yaml").read_text())
            manifest = DatasetManifest(**raw)
            assert manifest.license == "customer-consent-opt-in"
            assert manifest.pii_status.value == "redacted"
            assert all(split.sha256 for split in manifest.splits)

    def test_contamination_is_only_clean_when_a_guard_corpus_was_applied(
        self, tmp_path: Path
    ) -> None:
        out = self._build(tmp_path, [_trace("t1")])
        assert (
            yaml.safe_load((out / "fb-sft.manifest.yaml").read_text())["contamination_status"]
            == "not_checked"
        )
        guard = tmp_path / "guard.jsonl"
        guard.write_text(
            json.dumps({"text": " ".join(["an unrelated benchmark item about gardening"] * 3)})
            + "\n"
        )
        out2 = self._build(tmp_path, [_trace("t1")], "--guard-corpus", str(guard))
        assert (
            yaml.safe_load((out2 / "fb-sft.manifest.yaml").read_text())["contamination_status"]
            == "clean"
        )

    def test_a_guard_corpus_with_no_13_gram_is_refused(self, tmp_path: Path) -> None:
        _write_export(tmp_path, [_trace("t1")])
        guard = tmp_path / "guard.jsonl"
        guard.write_text(json.dumps({"text": "too short to guard anything"}) + "\n")
        result = CliRunner().invoke(
            main,
            ["--export-dir", str(tmp_path), "--output-dir", str(tmp_path / "out"),
             "--allow-unreviewed-provider-terms", "--guard-corpus", str(guard)],
        )  # fmt: skip
        assert result.exit_code != 0
        assert "no 13-gram" in result.output

    def test_the_build_is_deterministic(self, tmp_path: Path) -> None:
        rows = [_trace(f"t{i}") for i in range(12)]
        first = self._build(tmp_path / "a", rows)
        second = self._build(tmp_path / "b", list(reversed(rows)))
        a = json.loads((first / "build-manifest.json").read_text())["files"]
        b = json.loads((second / "build-manifest.json").read_text())["files"]
        assert a == b

    def test_an_erased_tenant_identifies_the_datasets_to_rebuild(self, tmp_path: Path) -> None:
        out = self._build(tmp_path, [_trace("t1")])
        build = json.loads((out / "build-manifest.json").read_text())
        assert affected_by_erasure(build, [TENANT_A]) is True
        assert affected_by_erasure(build, [TENANT_B]) is False

    def test_an_empty_result_is_explained_not_silent(self, tmp_path: Path) -> None:
        _write_export(tmp_path, [_trace("t1")])
        result = CliRunner().invoke(
            main, ["--export-dir", str(tmp_path), "--output-dir", str(tmp_path / "out")]
        )
        assert result.exit_code == 0
        assert "provider_not_cleared" in result.output
        assert "Nothing to train on" in result.output

    def test_it_refuses_a_directory_without_a_manifest(self, tmp_path: Path) -> None:
        result = CliRunner().invoke(
            main, ["--export-dir", str(tmp_path), "--output-dir", str(tmp_path / "out")]
        )
        assert result.exit_code != 0
        assert "no extraction manifest" in result.output

    def test_cleared_providers_are_read_from_a_file(self, tmp_path: Path) -> None:
        _write_export(tmp_path, [_trace("t1")])
        cleared = tmp_path / "cleared.yaml"
        cleared.write_text(yaml.safe_dump({"cleared": ["openai", "anthropic"]}))
        out = tmp_path / "out"
        result = CliRunner().invoke(
            main,
            ["--export-dir", str(tmp_path), "--output-dir", str(out),
             "--cleared-providers", str(cleared)],
        )  # fmt: skip
        assert result.exit_code == 0, result.output
        build = json.loads((out / "build-manifest.json").read_text())
        assert build["counts"]["sft_examples"] == 1
        assert build["policy"]["cleared_providers"] == ["anthropic", "openai"]

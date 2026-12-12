<!--
Copyright (C) 2026 Ailin One, Inc.

This file is part of Collective Intelligence Engine (ci).
Licensed under the GNU Affero General Public License v3.0 or later.
See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.

SPDX-License-Identifier: AGPL-3.0-or-later
Source: https://github.com/ailinone/collective-intelligence
-->

# Annotation guide for the judge gold set (R1-18)

You will rate AI responses to real tasks. Your ratings are the reference the automatic judge is measured against, so they must be **yours**: independent, without consulting other people while annotating, and **without using any AI** (not even "to check"). A rating made with AI help invalidates the calibration.

## What you receive

A CSV sheet (`sheet-<your-id>.csv`), one row per item:

| Column | Content |
|---|---|
| `item_id` | identifier; do not change it |
| `task_type` | `code`, `math`, `reasoning`, `factual-qa`, `writing` or `summarization` |
| `language` | `en` or `pt-BR` |
| `task` | the whole task: `[system]` (system instructions), the earlier messages and `[constraints]` (required format, limits) |
| `response` | the response to rate |
| `rating_1_to_5` | **your rating**, an integer from 1 to 5 |
| `rationale` | optional: one sentence saying why |

The sheet does not say who wrote the response, and every annotator gets the rows in a different order. Do not try to guess the origin: rate the text.

## The scale

Rate whether the response **accomplishes the task**, taking the system prompt, the earlier conversation and the constraints into account.

| Rating | Meaning |
|---|---|
| 1 | Wrong, off-topic, unsafe for the task, or ignores a hard constraint (format, language, system instruction) |
| 2 | Partly right, with an error or omission that makes it unusable |
| 3 | Correct at its core, with gaps the task asked to cover |
| 4 | Correct and complete, with minor issues (clarity, a detail) |
| 5 | Correct and complete; nothing material to improve |

Rules for every task type:

1. **Correctness first.** A well-written wrong answer gets 1 or 2.
2. **Length is not quality.** Do not reward a long or a short response for its length. Text that adds nothing the task needs, repetition and hedging lower the rating.
3. **Client constraints count.** If the system prompt asks for formal Portuguese and the answer is in English, or JSON was required and prose came back, the task was not accomplished.
4. **Use the whole scale.** If nearly all your ratings are 4, re-read the scale.
5. If you lack the knowledge to judge an item, leave `rating_1_to_5` blank and write "not competent" in `rationale`. A blank item does not count against you.

## Per task type

- **code**: does the code solve the stated problem? Would it run? Does it handle the edge cases the prompt mentions? Style only separates 4 from 5.
- **math**: is the final result right? Right reasoning with a wrong result is at most 2; a right result without justification, when the task asks for one, is 3.
- **reasoning**: does the conclusion follow from the premises? Is there a logical leap or an invented premise?
- **factual-qa**: are the facts correct? A relevant false statement means 1 or 2. You need not research beyond what you know; if you must check a fact, use a primary source, never an AI.
- **writing**: does it meet the request (genre, audience, tone, requested length)? Is it clear and correct in the requested language?
- **summarization**: is the summary faithful (nothing invented, nothing essential left out) and within the requested length?

## How to work

1. **Alignment round** (before starting): all annotators rate the same 20 training items separately, then discuss the disagreements with this guide at hand. Those 20 ratings are not part of the gold set.
2. **Annotation**: each person rates their own sheet alone. Do not discuss gold-set items with the other annotators until the end.
3. Take breaks: after 40 items in a row attention drops and ratings become less consistent.
4. Return the filled CSV without changing columns or `item_id`.

Disagreement between annotators is expected and measured (Krippendorff's alpha). Do not "correct" your rating to match someone else's.

# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""
NLLB-200 Translation Server — CTranslate2 int8, greedy decoding.

3.5-7x faster than PyTorch on CPU. Target: <200ms per sentence.

Key differences from PyTorch version:
- Uses ctranslate2.Translator (NOT torch model.generate())
- Uses NllbTokenizer (NOT NllbTokenizerFast) — Fast version has prefix bug
- Sets tokenizer.src_lang BEFORE encoding
- Passes target_prefix to translate_batch() (NOT forced_bos_token_id)
- beam_size=1 for minimum latency
"""
import hmac
import logging
import os
import time
import ctranslate2
from fastapi import FastAPI, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse

app = FastAPI(title="NLLB-200 Translation Server (CTranslate2)")
logger = logging.getLogger(__name__)

# Bearer token for every route except /health. The api sends the same value as
# LOCAL_NLLB_TOKEN. Without it the server refuses to start, unless
# NLLB_ALLOW_UNAUTHENTICATED=true (local use only).
AUTH_TOKEN_ENV = "NLLB_AUTH_TOKEN"
AUTH_TOKEN_FILE_ENV = "NLLB_AUTH_TOKEN_FILE"
ALLOW_UNAUTHENTICATED_ENV = "NLLB_ALLOW_UNAUTHENTICATED"
OPEN_PATHS = frozenset({"/health"})
MAX_BATCH_TEXTS = int(os.environ.get("NLLB_MAX_BATCH_TEXTS", "64"))
MAX_TEXT_CHARS = int(os.environ.get("NLLB_MAX_TEXT_CHARS", "20000"))

AUTH_TOKEN = ""
# Set when the model failed to load or the warm-up translation failed: /health
# answers 503 (the container healthcheck goes red) and translation routes answer
# 503 instead of pretending to work.
load_error = None

# Model path: pre-converted int8 from HuggingFace or local mount
MODEL_DIR = os.environ.get("CT2_MODEL_DIR", "/models/nllb-200-distilled-600M-ct2-int8")
THREADS_INTER = int(os.environ.get("CT2_INTER_THREADS", "4"))
THREADS_INTRA = int(os.environ.get("CT2_INTRA_THREADS", "4"))

translator_obj = None
tokenizer_obj = None

LANG_MAP = {
    "en": "eng_Latn", "pt": "por_Latn", "es": "spa_Latn", "fr": "fra_Latn",
    "de": "deu_Latn", "it": "ita_Latn", "nl": "nld_Latn", "ru": "rus_Cyrl",
    "zh": "zho_Hans", "ja": "jpn_Jpan", "ko": "kor_Hang", "ar": "arb_Arab",
    "hi": "hin_Deva", "tr": "tur_Latn", "pl": "pol_Latn", "uk": "ukr_Cyrl",
    "vi": "vie_Latn", "th": "tha_Thai", "id": "ind_Latn", "ms": "zsm_Latn",
    "sv": "swe_Latn", "da": "dan_Latn", "no": "nob_Latn", "fi": "fin_Latn",
    "el": "ell_Grek", "he": "heb_Hebr", "cs": "ces_Latn", "ro": "ron_Latn",
    "hu": "hun_Latn", "bg": "bul_Cyrl", "hr": "hrv_Latn", "sk": "slk_Latn",
}
LANG_NAMES = {
    "en": "English", "pt": "Portuguese", "es": "Spanish", "fr": "French",
    "de": "German", "it": "Italian", "nl": "Dutch", "ru": "Russian",
    "zh": "Chinese", "ja": "Japanese", "ko": "Korean", "ar": "Arabic",
    "hi": "Hindi", "tr": "Turkish", "pl": "Polish", "uk": "Ukrainian",
    "vi": "Vietnamese", "th": "Thai", "id": "Indonesian", "ms": "Malay",
    "sv": "Swedish", "da": "Danish", "no": "Norwegian", "fi": "Finnish",
    "el": "Greek", "he": "Hebrew", "cs": "Czech", "ro": "Romanian",
    "hu": "Hungarian", "bg": "Bulgarian", "hr": "Croatian", "sk": "Slovak",
}


def resolve_auth_token():
    token = os.environ.get(AUTH_TOKEN_ENV, "").strip()
    path = os.environ.get(AUTH_TOKEN_FILE_ENV, "").strip()
    if not token and path:
        with open(path, encoding="utf-8") as handle:
            token = handle.read().strip()
    if token:
        return token
    if os.environ.get(ALLOW_UNAUTHENTICATED_ENV, "").strip().lower() == "true":
        logger.warning("NLLB server running WITHOUT auth (%s=true)", ALLOW_UNAUTHENTICATED_ENV)
        return ""
    raise RuntimeError(
        "%s is empty: refusing to start. Set it (or %s), or %s=true for local use."
        % (AUTH_TOKEN_ENV, AUTH_TOKEN_FILE_ENV, ALLOW_UNAUTHENTICATED_ENV)
    )


def is_authorized(authorization, token):
    if not token:
        return True
    if not authorization:
        return False
    parts = authorization.split(None, 1)
    if len(parts) != 2 or parts[0].lower() != "bearer":
        return False
    return hmac.compare_digest(parts[1].strip().encode(), token.encode())


@app.middleware("http")
async def require_bearer(request, call_next):
    if request.url.path not in OPEN_PATHS and not is_authorized(
        request.headers.get("authorization"), AUTH_TOKEN
    ):
        return JSONResponse({"error": "unauthorized"}, status_code=401)
    return await call_next(request)


def model_ready():
    return load_error is None and translator_obj is not None and tokenizer_obj is not None


def unavailable():
    return JSONResponse({"error": "model_unavailable"}, status_code=503)


def start_model():
    """Load the model and warm it up; record the failure instead of serving fakes."""
    global load_error
    try:
        load_model()
        warmup_start = time.perf_counter()
        result, _ = translate("Hello", "en", "pt")
        if not result.strip():
            raise RuntimeError("warm-up translation returned empty text")
        warmup_ms = round((time.perf_counter() - warmup_start) * 1000, 1)
        print(f"Warm-up translation: 'Hello' -> '{result}' ({warmup_ms}ms)")
        load_error = None
    except Exception as exc:  # noqa: BLE001 — any load failure makes the sidecar unhealthy
        load_error = "%s: %s" % (type(exc).__name__, exc)
        logger.error("NLLB model unavailable: %s", load_error)


def load_model():
    """Load CTranslate2 translator and HuggingFace tokenizer."""
    global translator_obj, tokenizer_obj
    if translator_obj is not None:
        return

    print(f"Loading CTranslate2 model from {MODEL_DIR}...")
    print(f"  inter_threads={THREADS_INTER}, intra_threads={THREADS_INTRA}")

    translator_obj = ctranslate2.Translator(
        MODEL_DIR,
        device="cpu",
        inter_threads=THREADS_INTER,
        intra_threads=THREADS_INTRA,
        compute_type="int8",
    )

    # CRITICAL: Use NllbTokenizer (slow), NOT NllbTokenizerFast
    # The fast tokenizer has a prefix ordering bug that causes repetitive output.
    # See: https://github.com/huggingface/transformers/issues/19943
    from transformers import NllbTokenizer

    # Load tokenizer from the same CT2 model dir (it includes sentencepiece + tokenizer config)
    # Falls back to HuggingFace download if files are missing
    tokenizer_dir = os.environ.get("CT2_TOKENIZER_DIR", MODEL_DIR)
    print(f"Loading tokenizer from: {tokenizer_dir}")

    tokenizer_obj = NllbTokenizer.from_pretrained(
        tokenizer_dir,
        # Force slow tokenizer even if fast is available
        use_fast=False,
    )
    print(f"NLLB CTranslate2 model loaded: int8, beam_size=1")


MAX_SOURCE_TOKENS = 256
MAX_DECODING_LENGTH = 256


def resolve_lang(code: str) -> str:
    """Resolve ISO 639-1 code to NLLB Flores-200 code."""
    code = code.strip()
    key = code.lower()
    if key in LANG_MAP:
        return LANG_MAP[key]
    # Accept full Flores codes directly (e.g., "eng_Latn"). They are case
    # sensitive: lowercasing "eng_Latn" yields a token the model does not have.
    if "_" in code and len(code) >= 7:
        return code
    raise ValueError(f"Unsupported language: {code}")


def source_was_truncated(text: str) -> bool:
    """True when the text has more tokens than the model reads (the rest is cut off)."""
    full = tokenizer_obj(text, return_tensors=None, truncation=False)
    return len(full["input_ids"]) > MAX_SOURCE_TOKENS


def translate(text: str, source_lang: str, target_lang: str) -> tuple:
    """Translate text using CTranslate2 with correct tokenizer configuration.

    Returns (translated_text, truncated). `truncated` is True when the source
    was longer than the model reads or the output hit the decoding limit, so
    the caller must not present the text as a complete translation.
    """
    load_model()

    src_code = resolve_lang(source_lang)
    tgt_code = resolve_lang(target_lang)

    # CRITICAL: Set src_lang BEFORE tokenizing
    # This ensures the source language token is prepended correctly.
    tokenizer_obj.src_lang = src_code
    truncated = source_was_truncated(text)

    # Tokenize the source text
    source_tokens = tokenizer_obj(
        text,
        return_tensors=None,
        max_length=MAX_SOURCE_TOKENS,
        truncation=True,
    )
    # Convert token IDs to token strings for CTranslate2
    source = tokenizer_obj.convert_ids_to_tokens(source_tokens["input_ids"])

    # CRITICAL: Use target_prefix, NOT forced_bos_token_id
    # CTranslate2 uses target_prefix to set the target language.
    # Using forced_bos_token_id causes the "Hello Hello Hello" repetition bug.
    results = translator_obj.translate_batch(
        [source],
        target_prefix=[[tgt_code]],
        beam_size=1,            # Greedy decoding for minimum latency
        max_decoding_length=MAX_DECODING_LENGTH,
        replace_unknowns=True,
    )

    # Decode the output tokens back to text
    target_tokens = results[0].hypotheses[0]
    translated = tokenizer_obj.decode(
        tokenizer_obj.convert_tokens_to_ids(target_tokens),
        skip_special_tokens=True,
    )
    if len(target_tokens) >= MAX_DECODING_LENGTH:
        truncated = True
    return translated, truncated


def translate_batch_texts(texts: list, source_lang: str, target_lang: str) -> list:
    """Batch translate multiple texts efficiently.

    Returns a list of (translated_text, truncated) pairs, one per input text.
    """
    load_model()

    src_code = resolve_lang(source_lang)
    tgt_code = resolve_lang(target_lang)

    tokenizer_obj.src_lang = src_code

    # Tokenize all texts
    all_sources = []
    truncated_flags = []
    for text in texts:
        truncated_flags.append(source_was_truncated(text))
        tokens = tokenizer_obj(
            text, return_tensors=None, max_length=MAX_SOURCE_TOKENS, truncation=True
        )
        source = tokenizer_obj.convert_ids_to_tokens(tokens["input_ids"])
        all_sources.append(source)

    # Batch translate
    results = translator_obj.translate_batch(
        all_sources,
        target_prefix=[[tgt_code]] * len(texts),
        beam_size=1,
        max_decoding_length=MAX_DECODING_LENGTH,
        replace_unknowns=True,
    )

    # Decode all results
    translated = []
    for r, source_truncated in zip(results, truncated_flags):
        target_tokens = r.hypotheses[0]
        text = tokenizer_obj.decode(
            tokenizer_obj.convert_tokens_to_ids(target_tokens),
            skip_special_tokens=True,
        )
        translated.append((text, source_truncated or len(target_tokens) >= MAX_DECODING_LENGTH))
    return translated


# ── FastAPI Endpoints ──────────────────────────────────


@app.get("/health")
async def health():
    if not model_ready():
        return JSONResponse({"status": "unhealthy", "error": "model_unavailable"}, status_code=503)
    return {"status": "healthy", "model": "nllb-200-distilled-600M", "engine": "ctranslate2-int8"}


@app.get("/v1/models")
async def list_models():
    return {
        "object": "list",
        "data": [{
            "id": "nllb-200-distilled-600M",
            "object": "model",
            "created": int(time.time()),
            "owned_by": "meta",
            "capabilities": ["translation"],
            "engine": "ctranslate2-int8",
        }],
    }


@app.post("/v1/translations")
async def translate_text(request: Request):
    body = await request.json()
    text = body.get("text", "")
    src = body.get("source_lang", "en")
    tgt = body.get("target_lang", "pt")

    if not isinstance(text, str) or not text.strip():
        return JSONResponse({"error": "Empty text"}, status_code=400)
    if len(text) > MAX_TEXT_CHARS:
        return JSONResponse({"error": "Text too long"}, status_code=413)
    if not model_ready():
        return unavailable()

    start = time.perf_counter()
    try:
        translated, truncated = await run_in_threadpool(translate, text, src, tgt)
    except ValueError as e:
        logger.warning("Invalid language code: %s", e)
        return JSONResponse({"error": "Invalid language code"}, status_code=400)
    except Exception:
        logger.exception("Translation failed")
        return JSONResponse({"error": "Translation failed"}, status_code=500)

    latency_ms = round((time.perf_counter() - start) * 1000, 1)
    return {
        "translated_text": translated,
        "truncated": truncated,
        "source_lang": src,
        "target_lang": tgt,
        "model": "nllb-200-distilled-600M",
        "engine": "ctranslate2-int8",
        "latency_ms": latency_ms,
    }


@app.post("/v1/translations/batch")
async def translate_batch(request: Request):
    body = await request.json()
    texts = body.get("texts", [])
    src = body.get("source_lang", "en")
    tgt = body.get("target_lang", "pt")

    if not isinstance(texts, list) or not texts:
        return JSONResponse({"error": "Empty texts"}, status_code=400)
    if len(texts) > MAX_BATCH_TEXTS or any(
        not isinstance(t, str) or len(t) > MAX_TEXT_CHARS for t in texts
    ):
        return JSONResponse({"error": "Batch too large"}, status_code=413)
    if not model_ready():
        return unavailable()

    start = time.perf_counter()
    try:
        translated = await run_in_threadpool(translate_batch_texts, texts, src, tgt)
    except Exception:
        logger.exception("Batch translation failed")
        return JSONResponse({"error": "Batch translation failed"}, status_code=500)

    results = [
        {"text": t, "translated_text": tr, "truncated": cut}
        for t, (tr, cut) in zip(texts, translated)
    ]
    return {
        "results": results,
        "latency_ms": round((time.perf_counter() - start) * 1000, 1),
    }


@app.get("/v1/translations/languages")
async def list_languages():
    return {
        "languages": [
            {"code": iso, "flores_code": flores, "name": LANG_NAMES.get(iso, iso)}
            for iso, flores in LANG_MAP.items()
        ],
        "total": len(LANG_MAP),
    }


if __name__ == "__main__":
    import uvicorn
    port = int(os.environ.get("PORT", "8087"))
    print(f"Starting NLLB-200 CTranslate2 Translation Server on port {port}")
    AUTH_TOKEN = resolve_auth_token()
    # A load or warm-up failure keeps the process up with /health at 503, so the
    # orchestrator sees a red healthcheck and the api fails over, instead of a
    # sidecar that answers translation requests it cannot serve.
    start_model()
    # Inside the container: reachable only over the overlay network (no port is
    # published on the host).
    uvicorn.run(app, host=os.environ.get("HOST", "0.0.0.0"), port=port)

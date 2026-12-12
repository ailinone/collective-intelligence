<!--
Copyright (C) 2026 Ailin One, Inc.

This file is part of Collective Intelligence Engine (ci).
Licensed under the GNU Affero General Public License v3.0 or later.
See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.

SPDX-License-Identifier: AGPL-3.0-or-later
Source: https://github.com/ailinone/collective-intelligence
-->

# Rerank Endpoints

Total operations: 2

## POST `/v1/rerank`

### Purpose

Rerank documents against a query.

Cross-encoder reranking: rescores candidate documents against a query and returns them ordered by relevance, with indices referring to the original request order. Model selection is dynamic across every catalog model carrying the `reranking` capability; pass `model` to pin one.

### Authentication

Requires: Bearer token or API key.

### Parameters

This operation does not declare explicit parameters.

### Request Body

```json
{
  "query": "string",
  "documents": [
    "string"
  ],
  "model": "string",
  "top_n": 1,
  "top_k": 1,
  "return_documents": false,
  "strategy": "string",
  "allow_fallback": true
}
```

### Responses

| Status | Description |
|---|---|
| `200` | Documents reranked |
| `400` | #/components/responses/BadRequest |
| `401` | #/components/responses/Unauthorized |
| `403` | #/components/responses/Forbidden |
| `404` | #/components/responses/NotFound |
| `409` | #/components/responses/Conflict |
| `422` | #/components/responses/UnprocessableEntity |
| `429` | #/components/responses/TooManyRequests |
| `500` | #/components/responses/InternalServerError |
| `503` | Every reranker candidate failed |

### Error Handling

Client errors generally follow 4xx contracts (`BadRequest`, `Unauthorized`, `Forbidden`, `NotFound`, `Conflict`, `UnprocessableEntity`, `TooManyRequests`). Server failures return `500`.

### Rate Limits

Subject to tenant-level quota and platform-level rate-limit policies.

### Observability

Propagate and log `X-Request-Id` and `X-Correlation-Id` for traceability, debugging, and audit workflows.

### Examples

```bash
curl -X POST "https://api.ailin.one/v1/rerank" \
  -H "Authorization: Bearer $AILIN_TOKEN" \
  -H "X-API-Key: $AILIN_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"query":"string","documents":["string"],"model":"string","top_n":1,"top_k":1,"return_documents":false,"strategy":"string","allow_fallback":true}'
```

```ts
const response = await fetch("https://api.ailin.one/v1/rerank", {
  method: "POST",
  headers: {
    Authorization: `Bearer ${process.env.AILIN_TOKEN}`,
    "X-API-Key": process.env.AILIN_API_KEY || "",
    "Content-Type": "application/json",
  },
  body: JSON.stringify({
  "query": "string",
  "documents": [
    "string"
  ],
  "model": "string",
  "top_n": 1,
  "top_k": 1,
  "return_documents": false,
  "strategy": "string",
  "allow_fallback": true
}),
});
const data = await response.json();
```

```python
import os
import requests

response = requests.request(
    "POST",
    "https://api.ailin.one/v1/rerank",
    headers={
        "Authorization": f"Bearer {os.environ.get('AILIN_TOKEN', '')}",
        "X-API-Key": os.environ.get("AILIN_API_KEY", ""),
        "Content-Type": "application/json",
    },
    json={
    "query": "string",
    "documents": [
        "string"
    ],
    "model": "string",
    "top_n": 1,
    "top_k": 1,
    "return_documents": false,
    "strategy": "string",
    "allow_fallback": true
},
)
print(response.status_code)
print(response.text)
```

## POST `/v1/retrieval`

### Purpose

Two-stage retrieval over ingested vector stores.

Runs a pgvector kNN over the named vector stores (stage 1) and optionally a cross-encoder rerank over the recalled chunks (stage 2). Stores must already contain ingested files — create them via POST /v1/vector_stores. Reranking is fail-soft: a reranker outage degrades to vector order and is reported in `rerank.reason` rather than failing the request.

### Authentication

Requires: Bearer token or API key.

### Parameters

This operation does not declare explicit parameters.

### Request Body

```json
{
  "query": "string",
  "vector_store_ids": [
    "string"
  ],
  "top_k": 1,
  "max_chunks": 1,
  "score_threshold": 1,
  "file_ids": [
    "string"
  ],
  "rerank": false,
  "rerank_model": "string"
}
```

### Responses

| Status | Description |
|---|---|
| `200` | Chunks retrieved |
| `400` | #/components/responses/BadRequest |
| `401` | #/components/responses/Unauthorized |
| `403` | #/components/responses/Forbidden |
| `404` | #/components/responses/NotFound |
| `409` | #/components/responses/Conflict |
| `422` | #/components/responses/UnprocessableEntity |
| `429` | #/components/responses/TooManyRequests |
| `500` | #/components/responses/InternalServerError |
| `503` | Every reranker candidate failed (retrieval still degrades to vector order rather than failing; this applies to the retrieval call itself being unable to proceed) |

### Error Handling

Client errors generally follow 4xx contracts (`BadRequest`, `Unauthorized`, `Forbidden`, `NotFound`, `Conflict`, `UnprocessableEntity`, `TooManyRequests`). Server failures return `500`.

### Rate Limits

Subject to tenant-level quota and platform-level rate-limit policies.

### Observability

Propagate and log `X-Request-Id` and `X-Correlation-Id` for traceability, debugging, and audit workflows.

### Examples

```bash
curl -X POST "https://api.ailin.one/v1/retrieval" \
  -H "Authorization: Bearer $AILIN_TOKEN" \
  -H "X-API-Key: $AILIN_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"query":"string","vector_store_ids":["string"],"top_k":1,"max_chunks":1,"score_threshold":1,"file_ids":["string"],"rerank":false,"rerank_model":"string"}'
```

```ts
const response = await fetch("https://api.ailin.one/v1/retrieval", {
  method: "POST",
  headers: {
    Authorization: `Bearer ${process.env.AILIN_TOKEN}`,
    "X-API-Key": process.env.AILIN_API_KEY || "",
    "Content-Type": "application/json",
  },
  body: JSON.stringify({
  "query": "string",
  "vector_store_ids": [
    "string"
  ],
  "top_k": 1,
  "max_chunks": 1,
  "score_threshold": 1,
  "file_ids": [
    "string"
  ],
  "rerank": false,
  "rerank_model": "string"
}),
});
const data = await response.json();
```

```python
import os
import requests

response = requests.request(
    "POST",
    "https://api.ailin.one/v1/retrieval",
    headers={
        "Authorization": f"Bearer {os.environ.get('AILIN_TOKEN', '')}",
        "X-API-Key": os.environ.get("AILIN_API_KEY", ""),
        "Content-Type": "application/json",
    },
    json={
    "query": "string",
    "vector_store_ids": [
        "string"
    ],
    "top_k": 1,
    "max_chunks": 1,
    "score_threshold": 1,
    "file_ids": [
        "string"
    ],
    "rerank": false,
    "rerank_model": "string"
},
)
print(response.status_code)
print(response.text)
```


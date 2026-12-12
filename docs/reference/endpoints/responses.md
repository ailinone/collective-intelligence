<!--
Copyright (C) 2026 Ailin One, Inc.

This file is part of Collective Intelligence Engine (ci).
Licensed under the GNU Affero General Public License v3.0 or later.
See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.

SPDX-License-Identifier: AGPL-3.0-or-later
Source: https://github.com/ailinone/collective-intelligence
-->

# Responses Endpoints

Total operations: 3

## POST `/v1/responses`

### Purpose

Create a response.

OpenAI Responses API compatible endpoint. Creates a model response for the given input with optional tool calling and web search. Send an Idempotency-Key header to retry a non-streaming request without running (or billing) it twice. On non-streaming requests, when every provider attempt fails the response is 503 with an x-degraded header and a body whose status is failed.

### Authentication

Requires: Bearer token or API key.

### Parameters

| Name | In | Required | Type | Description |
|---|---|---|---|---|
| `Idempotency-Key` | header | no | string | Makes a non-streaming request safe to retry. The same key with the same body within 24 hours returns the original 2xx response again, marked with the Idempotency-Replayed: true response header, without running or billing the request a second time. The same key with a different body is rejected with 409 idempotency_key_reuse, and a retry that arrives while the first request is still running is rejected with 409 idempotency_in_progress. Keys are scoped to the authenticated organization, trimmed of surrounding whitespace, and limited to 255 characters (a longer key gets 400 idempotency_key_invalid). X-Idempotency-Key is accepted as an alias. Only 2xx results are cached, so a failed or 503 attempt can be retried with the same key. Streaming requests (stream true) and requests without the header are not affected. If the idempotency store is unavailable the request is refused with a retryable 503 idempotency_store_unavailable instead of running unprotected. |

### Request Body

```json
{
  "model": "string",
  "input": "string",
  "instructions": "string",
  "tools": [
    {
      "type": "function",
      "function": {},
      "web_search": {}
    }
  ],
  "tool_choice": "auto",
  "temperature": 1,
  "max_output_tokens": 1,
  "top_p": 1,
  "stream": true,
  "metadata": {},
  "strategy": "single",
  "quality_target": 1,
  "max_cost": 1
}
```

### Responses

| Status | Description |
|---|---|
| `200` | Response created successfully |
| `400` | #/components/responses/BadRequest |
| `401` | #/components/responses/Unauthorized |
| `403` | #/components/responses/Forbidden |
| `404` | #/components/responses/NotFound |
| `409` | #/components/responses/IdempotencyConflict |
| `422` | #/components/responses/UnprocessableEntity |
| `429` | #/components/responses/TooManyRequests |
| `500` | #/components/responses/InternalServerError |
| `503` | #/components/responses/ServiceUnavailable |

### Error Handling

Client errors generally follow 4xx contracts (`BadRequest`, `Unauthorized`, `Forbidden`, `NotFound`, `Conflict`, `UnprocessableEntity`, `TooManyRequests`). Server failures return `500`.

### Rate Limits

Subject to tenant-level quota and platform-level rate-limit policies.

### Observability

Propagate and log `X-Request-Id` and `X-Correlation-Id` for traceability, debugging, and audit workflows.

### Examples

```bash
curl -X POST "https://api.ailin.one/v1/responses" \
  -H "Authorization: Bearer $AILIN_TOKEN" \
  -H "X-API-Key: $AILIN_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"string","input":"string","instructions":"string","tools":[{"type":"function","function":{},"web_search":{}}],"tool_choice":"auto","temperature":1,"max_output_tokens":1,"top_p":1,"stream":true,"metadata":{},"strategy":"single","quality_target":1,"max_cost":1}'
```

```ts
const response = await fetch("https://api.ailin.one/v1/responses", {
  method: "POST",
  headers: {
    Authorization: `Bearer ${process.env.AILIN_TOKEN}`,
    "X-API-Key": process.env.AILIN_API_KEY || "",
    "Content-Type": "application/json",
  },
  body: JSON.stringify({
  "model": "string",
  "input": "string",
  "instructions": "string",
  "tools": [
    {
      "type": "function",
      "function": {},
      "web_search": {}
    }
  ],
  "tool_choice": "auto",
  "temperature": 1,
  "max_output_tokens": 1,
  "top_p": 1,
  "stream": true,
  "metadata": {},
  "strategy": "single",
  "quality_target": 1,
  "max_cost": 1
}),
});
const data = await response.json();
```

```python
import os
import requests

response = requests.request(
    "POST",
    "https://api.ailin.one/v1/responses",
    headers={
        "Authorization": f"Bearer {os.environ.get('AILIN_TOKEN', '')}",
        "X-API-Key": os.environ.get("AILIN_API_KEY", ""),
        "Content-Type": "application/json",
    },
    json={
    "model": "string",
    "input": "string",
    "instructions": "string",
    "tools": [
        {
            "type": "function",
            "function": {},
            "web_search": {}
        }
    ],
    "tool_choice": "auto",
    "temperature": 1,
    "max_output_tokens": 1,
    "top_p": 1,
    "stream": true,
    "metadata": {},
    "strategy": "single",
    "quality_target": 1,
    "max_cost": 1
},
)
print(response.status_code)
print(response.text)
```

## DELETE `/v1/responses/{response_id}`

### Purpose

Delete a response.

Deletes a response by ID.

### Authentication

Requires: Bearer token or API key.

### Parameters

| Name | In | Required | Type | Description |
|---|---|---|---|---|
| `response_id` | path | yes | string | - |

### Request Body

No JSON request body is required.

### Responses

| Status | Description |
|---|---|
| `200` | Default Response |
| `400` | #/components/responses/BadRequest |
| `401` | #/components/responses/Unauthorized |
| `403` | #/components/responses/Forbidden |
| `404` | #/components/responses/NotFound |
| `409` | #/components/responses/Conflict |
| `422` | #/components/responses/UnprocessableEntity |
| `429` | #/components/responses/TooManyRequests |
| `500` | #/components/responses/InternalServerError |

### Error Handling

Client errors generally follow 4xx contracts (`BadRequest`, `Unauthorized`, `Forbidden`, `NotFound`, `Conflict`, `UnprocessableEntity`, `TooManyRequests`). Server failures return `500`.

### Rate Limits

Subject to tenant-level quota and platform-level rate-limit policies.

### Observability

Propagate and log `X-Request-Id` and `X-Correlation-Id` for traceability, debugging, and audit workflows.

### Examples

```bash
curl -X DELETE "https://api.ailin.one/v1/responses/sample" \
  -H "Authorization: Bearer $AILIN_TOKEN" \
  -H "X-API-Key: $AILIN_API_KEY"
```

```ts
const response = await fetch("https://api.ailin.one/v1/responses/sample", {
  method: "DELETE",
  headers: {
    Authorization: `Bearer ${process.env.AILIN_TOKEN}`,
    "X-API-Key": process.env.AILIN_API_KEY || "",
  },
});
const data = await response.json();
```

```python
import os
import requests

response = requests.request(
    "DELETE",
    "https://api.ailin.one/v1/responses/sample",
    headers={
        "Authorization": f"Bearer {os.environ.get('AILIN_TOKEN', '')}",
        "X-API-Key": os.environ.get("AILIN_API_KEY", ""),
    },
)
print(response.status_code)
print(response.text)
```

## GET `/v1/responses/{response_id}`

### Purpose

Retrieve a response.

Retrieves a previously created response by ID.

### Authentication

Requires: Bearer token or API key.

### Parameters

| Name | In | Required | Type | Description |
|---|---|---|---|---|
| `response_id` | path | yes | string | - |

### Request Body

No JSON request body is required.

### Responses

| Status | Description |
|---|---|
| `200` | Default Response |
| `400` | #/components/responses/BadRequest |
| `401` | #/components/responses/Unauthorized |
| `403` | #/components/responses/Forbidden |
| `404` | #/components/responses/NotFound |
| `409` | #/components/responses/Conflict |
| `422` | #/components/responses/UnprocessableEntity |
| `429` | #/components/responses/TooManyRequests |
| `500` | #/components/responses/InternalServerError |

### Error Handling

Client errors generally follow 4xx contracts (`BadRequest`, `Unauthorized`, `Forbidden`, `NotFound`, `Conflict`, `UnprocessableEntity`, `TooManyRequests`). Server failures return `500`.

### Rate Limits

Subject to tenant-level quota and platform-level rate-limit policies.

### Observability

Propagate and log `X-Request-Id` and `X-Correlation-Id` for traceability, debugging, and audit workflows.

### Examples

```bash
curl -X GET "https://api.ailin.one/v1/responses/sample" \
  -H "Authorization: Bearer $AILIN_TOKEN" \
  -H "X-API-Key: $AILIN_API_KEY"
```

```ts
const response = await fetch("https://api.ailin.one/v1/responses/sample", {
  method: "GET",
  headers: {
    Authorization: `Bearer ${process.env.AILIN_TOKEN}`,
    "X-API-Key": process.env.AILIN_API_KEY || "",
  },
});
const data = await response.json();
```

```python
import os
import requests

response = requests.request(
    "GET",
    "https://api.ailin.one/v1/responses/sample",
    headers={
        "Authorization": f"Bearer {os.environ.get('AILIN_TOKEN', '')}",
        "X-API-Key": os.environ.get("AILIN_API_KEY", ""),
    },
)
print(response.status_code)
print(response.text)
```


# API testing with curl

Set these once in your shell:

```bash
export API_URL="http://architect-dev-1515995349.us-east-1.elb.amazonaws.com"
export TOKEN="<JWT from your identity provider, with the team claim>"
export PROJECT_ID="p-123"
```

Every project route needs `Authorization: Bearer $TOKEN`. The team comes from the token's team claim, never from the URL or body. Until `AUTH_ISSUER`, `AUTH_AUDIENCE` and `AUTH_JWKS_URL` are set on the stack, every protected route returns `401`.

## Health and errors

```bash
curl -i "$API_URL/health"              # 200 {"status":"ok"}
curl -i "$API_URL/nope"                # 404 {"error":"not_found"}
curl -i -X POST "$API_URL/projects/$PROJECT_ID/discover/message" -d '{}'   # 401 without a token
```

## Discovery

Send a message. Repeat until `isComplete` is `true`. The project is created on the first call.

```bash
curl -s -X POST "$API_URL/projects/$PROJECT_ID/discover/message" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"message":"An orders API for a small shop. Staff create and track orders."}' | jq .
```

Finalize the spec. This needs `isComplete` to be `true`, and it can run only once:

```bash
curl -s -X POST "$API_URL/projects/$PROJECT_ID/discover/finalize" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d '{}' | jq .
```

## Design

```bash
curl -s -X POST "$API_URL/projects/$PROJECT_ID/design/options" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d '{}' | jq .

# Use an id from the options response
curl -s -X POST "$API_URL/projects/$PROJECT_ID/design/adr" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"optionId":"serverless"}' | jq .
```

## Generate (file generation is a background job)

```bash
curl -s -X POST "$API_URL/projects/$PROJECT_ID/generate/plan" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d '{}' | jq .

# Returns 202 with a jobId
curl -s -X POST "$API_URL/projects/$PROJECT_ID/generate/files" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d '{}' | jq .
export JOB_ID="<jobId from the response>"

# Poll until status is "succeeded" (result included) or "failed" (error code)
curl -s "$API_URL/projects/$PROJECT_ID/jobs/$JOB_ID" -H "Authorization: Bearer $TOKEN" | jq .
```

## Deploy

```bash
curl -s -X POST "$API_URL/projects/$PROJECT_ID/deploy/explain-diff" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"cdkDiff":"[+] AWS::SQS::Queue OrdersQueue"}' | jq .
```

## Observe

Incident analysis is a background job. Poll it the same way as generation:

```bash
curl -s -X POST "$API_URL/projects/$PROJECT_ID/observe/analyze-incident" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"logs":"ERROR pool wait 2000ms","traces":"checkout span 2.4s","metrics":"p95 2400ms"}' | jq .

curl -s -X POST "$API_URL/projects/$PROJECT_ID/observe/suggestions" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"metrics":"p95 2400ms; cache hit rate 12%"}' | jq .
```

## Notes

- Limits: text inputs are capped at 4,000 characters. Logs, traces, metrics and diffs are capped at 100,000 characters each.
- Each team gets 20 LLM calls per minute by default (`LLM_RATE_LIMIT_PER_MINUTE`). Going over returns `429`.
- Errors return JSON with `error` (a code). Validation errors also list the failing fields under `details`.
- Discovery returns the whole reply as one JSON response. It is not streamed yet.

# API testing with curl

Set the base URL once in your shell:

```bash
export API_URL="http://architect-dev-1515995349.us-east-1.elb.amazonaws.com"
export TOKEN="<bearer token from your identity provider>"   # needed for the project endpoints
export PROJECT_ID="p-123"
```

## Working now

### Health check

```bash
curl -i "$API_URL/health"
```

Expected: `HTTP/1.1 200 OK` with body `{"status":"ok"}`.

### Unknown route

```bash
curl -i "$API_URL/does-not-exist"
```

Expected: `404` with body `{"error":"not_found"}`.

## Planned LLM endpoints

These are **not routed yet**. Calling them today returns `404`. The request and response shapes below come from `packages/shared/src/schemas/agent.ts`. Use them as the test cases once the routers are added. Every project endpoint needs `Authorization: Bearer $TOKEN`.

### 1. Discovery message

```bash
curl -i -X POST "$API_URL/projects/$PROJECT_ID/discover/message" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"message":"I want an orders API for a small shop. Staff create and track orders."}'
```

Response: `{ reply, questions[], specDraft, isComplete }`.

### 2. Discovery finalize

```bash
curl -i -X POST "$API_URL/projects/$PROJECT_ID/discover/finalize" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
```

Response: a full `ProjectSpec`.

### 3. Design options

```bash
curl -i -X POST "$API_URL/projects/$PROJECT_ID/design/options" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
```

Response: `{ options[] (2 to 5), recommendedId, reason }`.

### 4. Design ADR

```bash
curl -i -X POST "$API_URL/projects/$PROJECT_ID/design/adr" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"optionId":"serverless"}'
```

Response: `{ title, context, decision, optionsConsidered[], consequences[] }`.

### 5. Generate plan

```bash
curl -i -X POST "$API_URL/projects/$PROJECT_ID/generate/plan" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
```

Response: `{ files[{path,purpose}], assumptions[], todos[] }`.

### 6. Generate files (background job)

Start the job:

```bash
curl -i -X POST "$API_URL/projects/$PROJECT_ID/generate/files" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
```

Response: `{ jobId }`. Poll for the result with the job id from that response (the status route is not defined yet):

```bash
export JOB_ID="<jobId from the previous response>"
curl -i "$API_URL/projects/$PROJECT_ID/generate/files/$JOB_ID" \
  -H "Authorization: Bearer $TOKEN"
```

Result when complete: `{ files[{path,content}] }`.

### 7. Explain a CDK diff

```bash
curl -i -X POST "$API_URL/projects/$PROJECT_ID/deploy/explain-diff" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"cdkDiff":"[~] AWS::ECS::Service Service\n [+] AWS::SQS::Queue OrdersQueue"}'
```

Response: `{ summary, changes[], risks[], costDelta, requiresApproval }`.

### 8. Analyze an incident (background job)

```bash
curl -i -X POST "$API_URL/projects/$PROJECT_ID/observe/analyze-incident" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"logs":"2026-12-19T10:00:01Z ERROR pool wait 2000ms","traces":"span checkout 2.4s","metrics":"p95 latency 2400ms"}'
```

Response: a job id, the same as endpoint 6. The result is `{ summary, affectedSlo, affectedRequirement, rootCause, evidence[], fix, relatedAdrId, confidence }`.

### 9. Observe suggestions

```bash
curl -i -X POST "$API_URL/projects/$PROJECT_ID/observe/suggestions" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
```

Response: `{ suggestions[{title,reason,impact,effort,dataEvidence}] }`.

## Tips

- Add `-w "\nHTTP %{http_code} in %{time_total}s\n"` to see status and latency.
- Pipe through `jq` to read JSON responses: `... | jq .`
- Limits: text inputs are capped at 4,000 characters, and logs, traces, metrics and diffs at 100,000 characters each.

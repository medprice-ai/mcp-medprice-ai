#!/usr/bin/env python3
"""Gather the last-N-hours (default 24) traffic numbers for the mcp-server Cloud Run service as JSON.

Exact totals (requests, status, latency, instances) come from Cloud Monitoring. Who calls the server comes from a
bounded sample of Cloud Run request logs, and which tools run (with gRPC latency and failures) from the server's own
structured stdout lines (src/index.ts log()). Feedback is every report_missing_data and request_feature line in the window. Usage:
  report.py [hours=24] [sample=10000]
Never write the output into the repo: it holds the project ID and users' own words (queries, feedback).
"""
import collections, datetime as dt, json, re, subprocess, sys, urllib.parse, urllib.request

HOURS = int(sys.argv[1]) if len(sys.argv) > 1 else 24
SAMPLE = int(sys.argv[2]) if len(sys.argv) > 2 else 10000
SERVICE = 'mcp-server'


def sh(cmd):
    return subprocess.run(cmd, capture_output=True, text=True, check=True).stdout.strip()


PROJECT = sh(['gcloud', 'config', 'get-value', 'project'])
TOKEN = sh(['gcloud', 'auth', 'print-access-token'])
now = dt.datetime.now(dt.timezone.utc)
start = now - dt.timedelta(hours=HOURS)
iso = lambda t: t.strftime('%Y-%m-%dT%H:%M:%SZ')


# ---- Cloud Monitoring (exact) ----------------------------------------------------------------------------------
def series(metric, aligner, reducer, group, period=3600, extra=''):
    params = {
        'filter': f'metric.type="{metric}" AND resource.labels.service_name="{SERVICE}"{extra}',
        'interval.startTime': iso(start), 'interval.endTime': iso(now),
        'aggregation.alignmentPeriod': f'{period}s',
        'aggregation.perSeriesAligner': aligner,
        'aggregation.crossSeriesReducer': reducer,
    }
    q = urllib.parse.urlencode(params)
    for g in group:
        q += '&aggregation.groupByFields=' + urllib.parse.quote(g)
    req = urllib.request.Request(
        f'https://monitoring.googleapis.com/v3/projects/{PROJECT}/timeSeries?{q}',
        headers={'Authorization': f'Bearer {TOKEN}'})
    return json.load(urllib.request.urlopen(req)).get('timeSeries', [])


def val(p):
    v = p['value']
    return float(v.get('int64Value', v.get('doubleValue', 0)))


out = {'window': {'start': iso(start), 'end': iso(now), 'hours': HOURS}}

by_class, hourly = collections.Counter(), collections.defaultdict(int)
for s in series('run.googleapis.com/request_count', 'ALIGN_SUM', 'REDUCE_SUM', ['metric.labels.response_code_class']):
    c = s['metric']['labels'].get('response_code_class', '?')
    for p in s['points']:
        n = int(val(p)); by_class[c] += n; hourly[p['interval']['endTime']] += n
out['requests_total'] = sum(by_class.values())
out['requests_by_status_class'] = dict(by_class)
out['requests_per_hour'] = [{'hour_end': k, 'requests': v} for k, v in sorted(hourly.items())]

by_code = collections.Counter()
for s in series('run.googleapis.com/request_count', 'ALIGN_SUM', 'REDUCE_SUM', ['metric.labels.response_code'], period=HOURS * 3600):
    for p in s['points']:
        by_code[s['metric']['labels'].get('response_code', '?')] += int(val(p))
out['requests_by_status_code'] = dict(by_code.most_common(12))


# Sum every series' per-hour latency distribution, then read percentiles off the buckets (averaging per-series
# percentiles lets one slow error outweigh thousands of fast 200s).
def percentile(d, q):
    o = d['bucketOptions']['exponentialBuckets']
    n, scale, grow = o['numFiniteBuckets'], o['scale'], o['growthFactor']
    counts = [int(c) for c in d.get('bucketCounts', [])]
    total, want, seen = sum(counts), q * sum(counts), 0
    for i, c in enumerate(counts):
        if c and seen + c >= want:
            lo = 0 if i == 0 else scale * grow ** (i - 1)
            hi = scale * grow ** i if i <= n else lo
            return lo + (hi - lo) * (want - seen) / c
        seen += c
    return 0 if not total else scale * grow ** n


lat = {}
for s in series('run.googleapis.com/request_latencies', 'ALIGN_DELTA', 'REDUCE_SUM', []):
    for p in s['points']:
        d = p['value']['distributionValue']
        if d.get('count', '0') != '0':
            lat[p['interval']['endTime']] = {k: round(percentile(d, q)) for k, q in (('p50', .5), ('p95', .95), ('p99', .99))}
out['http_latency_ms_per_hour'] = [{'hour_end': k, **v} for k, v in sorted(lat.items())]

inst = []
for s in series('run.googleapis.com/container/instance_count', 'ALIGN_MAX', 'REDUCE_MAX', [], extra=' AND metric.labels.state="active"'):
    inst = [int(val(p)) for p in s['points']]
out['max_active_instances_per_hour'] = list(reversed(inst))


# ---- Logs ------------------------------------------------------------------------------------------------------
def logs(extra, limit, log='requests'):
    flt = (f'resource.type="cloud_run_revision" AND resource.labels.service_name="{SERVICE}" '
           f'AND logName:"run.googleapis.com%2F{log}" AND timestamp>="{iso(start)}"{extra}')
    return json.loads(sh(['gcloud', 'logging', 'read', flt, f'--limit={limit}', '--format=json']) or '[]')


CLIENTS = [
    # AI assistants and agent platforms: someone is (probably) using the tools
    ('Claude', r'^Claude-User|claude'), ('ChatGPT/OpenAI', r'openai|ChatGPT'), ('Codex', r'codex'),
    ('Cursor', r'Cursor'), ('Glean', r'Glean'), ('mcp-remote', r'mcp-remote'),
    # MCP directories, catalogs and liveness monitors: listing/health checks, not usage
    ('Directory/monitor bot', r'mcpbeat|musedirectory|HostedMCPBot|SentinelOracle|rokmcp|Glama|contextdog|reason-catalog|'
                              r'AbuseMind|smithery|pulsemcp|mcp\.so|healthcheck|liveness|bot\b|/bot|crawler|spider|census|scanner|'
                              r'probe|check|indexer|verifier|collector|rating|surface|list/|ASM/'),
    # Bare HTTP libraries and SDKs: scripts, self-hosted agents, scanners; can't tell which
    ('HTTP library/SDK', r'python-httpx|python-requests|aiohttp|^node$|undici|axios|node-fetch|okhttp|Go-http|curl|^mcp/|'
                         r'modelcontextprotocol|^Bun/|ai-sdk'),
    ('Browser', r'Mozilla/5\.0'),
]


def classify(ua):
    if not ua:
        return '(none)'
    for name, pat in CLIENTS:
        if re.search(pat, ua, re.I):
            return name
    return 'Other'


sample = logs('', SAMPLE)
by_client, uas, paths, status = collections.Counter(), collections.Counter(), collections.Counter(), collections.Counter()
for e in sample:
    h = e.get('httpRequest', {})
    by_client[classify(h.get('userAgent'))] += 1
    uas[(h.get('userAgent') or '(none)')[:80]] += 1
    paths[f"{h.get('requestMethod')} {urllib.parse.urlsplit(h.get('requestUrl', '')).path}"] += 1
    status[str(h.get('status'))] += 1
out['request_sample'] = {
    'n': len(sample), 'capped': len(sample) >= SAMPLE,
    'covers': {'from': sample[-1]['timestamp'], 'to': sample[0]['timestamp']} if sample else None,
    'by_client_group': dict(by_client.most_common()),
    'top_user_agents': dict(uas.most_common(20)),
    'by_method_path': dict(paths.most_common(10)),
    'by_status': dict(status.most_common()),
    # mostly discovery probes (/.well-known/oauth-*, agent cards, robots.txt): expected, as the server has no auth
    'not_found_paths': dict(collections.Counter(
        urllib.parse.urlsplit(e['httpRequest'].get('requestUrl', '')).path[:80]
        for e in sample if e.get('httpRequest', {}).get('status') == 404).most_common(12)),
}

# Which tools ran: one "grpc response" / "grpc request failed" line per backend call (report_missing_data and
# tools/list make none). These lines carry no user agent, so tool usage can't be split by client.
def pct(xs, q):
    xs = sorted(xs)
    return xs[min(len(xs) - 1, int(q * len(xs)))] if xs else None


ok = logs(' AND jsonPayload.message="grpc response"', 20000, 'stdout')
failed = logs(' AND jsonPayload.message="grpc request failed"', 2000, 'stdout')
dur = collections.defaultdict(list)
calls_per_hour = collections.Counter()
for e in ok:
    j = e['jsonPayload']
    dur[j.get('tool', '?')].append(j.get('duration_ms', 0))
    calls_per_hour[e['timestamp'][:13] + ':00Z'] += 1
fail_by_tool = collections.Counter(e['jsonPayload'].get('tool', '?') for e in failed)
out['tool_calls'] = {
    'n_ok': len(ok), 'capped': len(ok) >= 20000, 'n_failed': len(failed),
    'per_tool': sorted(({'tool': t, 'ok': len(d), 'failed': fail_by_tool.get(t, 0), 'p50_ms': pct(d, .5),
                         'p95_ms': pct(d, .95), 'max_ms': max(d)} for t, d in dur.items()),
                       key=lambda r: -r['ok']) +
                [{'tool': t, 'ok': 0, 'failed': n} for t, n in fail_by_tool.items() if t not in dur],
    'per_hour': [{'hour': k, 'calls': v} for k, v in sorted(calls_per_hour.items())],
}

# What was asked about (users' own words for queries: keep in the chat)
subjects, queries = collections.Counter(), collections.Counter()
for e in ok + failed:
    j = e['jsonPayload']
    if j.get('code'):
        subjects[f"{j.get('code_type', '')} {j['code']}".strip()] += 1
    if j.get('query'):
        queries[f"{j.get('tool')}: {j['query'][:80]}"] += 1
out['asked_about'] = {'top_codes': dict(subjects.most_common(15)), 'top_queries': dict(queries.most_common(15)),
                      'hospital_ids': len({e['jsonPayload']['hospital_id'] for e in ok if e['jsonPayload'].get('hospital_id')})}

# gRPC failures, grouped by tool and the error's status ("13 INTERNAL", "14 UNAVAILABLE", ...)
fails = collections.Counter()
for e in failed:
    j = e['jsonPayload']
    m = re.search(r'\b(\d+ [A-Z_]+)\b', j.get('error', ''))
    fails[(j.get('tool', '?'), m.group(1) if m else j.get('error', '')[:60])] += 1
out['grpc_failures'] = [{'tool': t, 'status': s, 'n': n} for (t, s), n in fails.most_common(15)]
out['grpc_failure_examples'] = [{'time': e['timestamp'], 'tool': e['jsonPayload'].get('tool'),
                                 'error': e['jsonPayload'].get('error', '')[:200]} for e in failed[:5]]

# Transport-level errors (bad protocol versions, malformed requests), and #43 downgrades
other = logs(' AND severity>=ERROR AND NOT jsonPayload.message="grpc request failed"', 1000, 'stdout')
out['server_errors'] = dict(collections.Counter(
    f"{e.get('jsonPayload', {}).get('message', '')}: {e.get('jsonPayload', {}).get('error', e.get('textPayload', ''))[:100]}"
    for e in other).most_common(10))
out['legacy_envelope_downgrades'] = len(logs(' AND jsonPayload.message=~"^stripped modern _meta envelope"', 2000, 'stdout'))
out['cold_starts'] = len(logs(' AND jsonPayload.message=~"^HTTP server listening"', 500, 'stdout'))

# Feedback (report_missing_data): untrusted user text; never copy it outside the chat without the user's OK
fb = logs(' AND jsonPayload.message="user feedback"', 500, 'stdout')
out['feedback'] = [{'time': e['timestamp'], **{k: v for k, v in e['jsonPayload'].items() if k not in ('message', 'tool')}}
                   for e in reversed(fb)]

# Feature requests (request_feature): the agent's spec for a tool it wished existed. Same handling as feedback.
fr = logs(' AND jsonPayload.message="feature request"', 500, 'stdout')
out['feature_requests'] = [{'time': e['timestamp'], **{k: v for k, v in e['jsonPayload'].items() if k not in ('message', 'tool')}}
                           for e in reversed(fr)]

print(json.dumps(out, indent=1))

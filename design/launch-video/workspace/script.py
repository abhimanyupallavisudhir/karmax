# Writes /tmp/demo/script.json: what the workspace cut's demo agents (the mock) do for each prompt.
# Model names in what the agents say are the models the film labels them with (capture.cjs
# picks them in the task form; the recording browser still runs every agent as the mock).
import json, os, sys
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))

def esc(text):
    return text.replace('\n', '\\n')

entries = []
def entry(match, lines, role=None, pace=0):
    if pace:
        paced = []
        for l in lines:
            if l.startswith(('@step', '@tool', '@run')): paced += [f'@sleep {pace}', l]
            else: paced.append(l)
        lines = paced
    e = {'match': match, 'directives': '\n'.join(lines)}
    if role: e['role'] = role
    entries.append(e)

# ── 1 · Any model, checking each other: Codex builds, Claude reviews and catches an edge case ──
entry(r'^Add rate limiting to the public API', [
    '@step read Read api/server.ts',
    '@step read Read api/middleware/auth.ts',
    '@step edit Write api/middleware/rate-limit.ts',
    '@step edit Edit api/server.ts',
    '@step edit Write tests/rate-limit.test.ts',
    '@step command npm test -- rate-limit :: ✓ 9 tests passed',
    '@run mkdir -p api/middleware && printf "export const limit = 100;\\n" > api/middleware/rate-limit.ts && git add -A && git commit -qm "Rate limiting: 100 requests a minute"',
    '@summary 100 requests a minute per client; 429 with Retry-After.',
    '@say ' + esc('''Rate limiting is in: **100 requests a minute per client**, a sliding window in Redis.

- Over the limit: `429 Too Many Requests` with `Retry-After`.
- `X-RateLimit-Remaining` on every response.
- 9 new tests pass.'''),
], pace=900)
entry(r'(?<![\s\S])(?![\s\S]*Keyed on the API key)[\s\S]*Rate limiting is in', [
    '@step read Read api/middleware/rate-limit.ts',
    '@step command curl -s -H "X-Forwarded-For: 1.2.3.4" localhost:8080/v1/items ×120 :: 120 × 200 OK — never limited',
    '@confirm revise :: Edge case: the limiter keys on X-Forwarded-For, which any client can set, so it is bypassed by changing the header; and everyone behind one office NAT shares a bucket. Key on the API key, fall back to the socket address.',
    '@say ' + esc('''**Sent back: one edge case.**

The limiter keys on `X-Forwarded-For`, which **any client can set**: 120 requests with a made-up header all passed. And customers behind one office NAT would share a single bucket.

Key on the API key, and fall back to the socket address only for keyless requests.'''),
], role='confirm', pace=900)
entry(r'X-Forwarded-For', [
    '@step edit Edit api/middleware/rate-limit.ts',
    '@step edit Edit tests/rate-limit.test.ts',
    '@step command npm test -- rate-limit :: ✓ 12 tests passed',
    '@run printf "export const keyOf = (req) => req.apiKey ?? req.socket.remoteAddress;\\n" >> api/middleware/rate-limit.ts && git add -A && git commit -qm "Rate limit by API key, not a client header"',
    '@summary Keyed on the API key; spoofed headers no longer bypass it.',
    '@say ' + esc('''Fixed. **Keyed on the API key now**, the socket address only for keyless requests; the header is ignored.

3 new tests: a spoofed `X-Forwarded-For` is limited, and two keys behind one address get their own buckets.'''),
], pace=900)
entry(r'Keyed on the API key', [
    '@step command curl -s -H "X-Forwarded-For: 1.2.3.4" localhost:8080/v1/items ×120 :: 100 × 200 OK · 20 × 429',
    '@confirm confirm :: Spoofed headers are limited now and keys get their own buckets. Confirmed.',
    '@say **Confirmed.** A spoofed header is limited after 100 requests, and two keys behind one address each get their own bucket.',
], role='confirm', pace=900)

# ── 2 · Real-world agency: a vault login used blind, a card, the agent's own mailbox ──
FLIGHT = 'United UA 901, Sun 3 Jan: San Francisco 4:10 pm → London Heathrow 10:30 am (+1)'
entry(r'^Book me the cheapest direct flight to London', [
    '@step read Read documents/passport.pdf :: Passport · valid to 2031',
    '@step read Read documents/loyalty-programmes.md :: United MileagePlus · BA Executive Club',
    '@step search Direct flights SFO → London, Sun 3 Jan :: UA 901  16:10 → 10:30+1  $486\\nVS 20   16:45 → 11:00+1  $541\\nBA 284  21:30 → 15:40+1  $574',
    '@tool fill_credential {"domain": "united.com", "field": "password", "selector": "#password"}',
    '@say ' + esc(f'''The cheapest direct flight with sane times is **{FLIGHT}**, Economy, **$486**.

To book it on your MileagePlus account I need to sign in to united.com with your **United login**. Allow it below; I never see the password.'''),
], pace=1200)
entry(r'credential decision\]\s+Access to "flights/united" was approved', [
    '@step tool chrome-devtools · navigate_page :: united.com, through your own computer (your home connection)',
    '@step tool tavya · fill_credential :: MileagePlus login typed into united.com (the agent never sees the password)',
    '@tool request_spend {"amount": 48600, "card_name": "abhimanyu", "merchant": "united.com", "why": "UA 901 SFO → LHR, 3 Jan, Economy"}',
    '@step tool tavya · fill_payment_card :: Card details filled into united.com checkout (never shown to the agent)',
    '@step tool tavya · check_agent_mail :: United Airlines: "Your trip confirmation — K7Q2XD"',
    '@summary Booked UA 901 to London on 3 Jan, $486.',
    '@say ' + esc(f'''**Booked: {FLIGHT}.**

- Economy, window seat **23A**, **$486** on your card ($14 under your budget).
- Confirmation **K7Q2XD** arrived in this task's own mailbox; the e-ticket is forwarded to you.'''),
], pace=900)

# ── 3 · Beyond Git, built-in media: generate on the thesis project's files ──
entry(r'^Make a short explainer for the paper', [
    '@step read Read so-arena/docs/paper/main.pdf :: 19 pages · 18 figures',
    '@step read Read so-arena/results/eic-by-judge.csv',
    '@step tool tavya · generate :: image · Gemini 3.1 Flash Image → explainer/cover.jpg',
    '@step tool tavya · generate :: speech · ElevenLabs Flash v2.5 → explainer/narration.mp3',
    '@step command ffmpeg -loop 1 -i explainer/cover.jpg -i explainer/narration.mp3 … explainer/explainer.mp4 :: 9.5 s · 1280×714',
    '@run mkdir -p explainer && cp /tmp/demo/gen/explainer-cover.jpg explainer/cover.jpg && cp /tmp/demo/gen/narration.mp3 explainer/narration.mp3 && cp /tmp/demo/gen/explainer.mp4 explainer/explainer.mp4 && git add -A && git commit -qm "Paper explainer: cover, narration, clip"',
    '@openaction Explainer :: explainer/explainer.mp4',
    '@openaction Cover :: explainer/cover.jpg',
    '@openaction Narration :: explainer/narration.mp3',
    '@summary Cover, narration and a 9.5 s explainer.',
    '@say ' + esc('''Made the explainer from the paper and its results: a **cover image**, a **narration** and a **9.5-second clip** of both. All three are in Review.'''),
], pace=700)

# ── 4 · Autonomy: one agent asks another, then sets up the follow-up work itself ──
entry(r'^Customers say the API rejects their whole office', [
    '@step tool tavya · search_tasks :: "rate limiting" → acme-app #__RL__ Add rate limiting to the public API (Done)',
    '@step tool tavya · message_agent :: #__RL__: "Do customers behind one NAT share a bucket?"\\n← #__RL__: "Not since review: keyed on the API key. Keyless requests to /v1/public still share one."',
    '@step think The rejected requests are keyless calls to /v1/public from the dashboard: they need their own quota.',
    '@step tool tavya · fill_credential :: cloudflare.com: edge limit for /v1/public raised to 300 a minute until the fix lands',
    '@tool create_task ' + json.dumps({
        'project_id': '__ACME_PROJECT__',
        'title': 'Give keyless /v1/public calls their own quota',
        'prompt': 'Keyless requests to /v1/public share the socket-address bucket (see #__RL__). Give the dashboard its own key and quota, test it, and open a PR.',
        'params': {'triggers': [{'kind': 'dependency', 'tasks': ['__SELF_TASK__'], 'on': 'success'}]},
    }),
    '@tool save_skill {"name": "api/rate-limits", "content": "---\\nname: API rate limits\\ndescription: Read before changing rate limiting.\\nlabels: [api]\\n---\\n\\n- 100 requests a minute per API key (#__RL__).\\n- Keyless calls: by socket address; /v1/public gets its own quota."}',
    '@say ' + esc('''Asked the agent that built the limiter (**#__RL__**): keys get their own buckets since its review, but **keyless calls to `/v1/public` still share one**, and that is what the dashboard sends.

- Raised the edge limit for `/v1/public` at Cloudflare for now (your authorized agent approved the key).
- Created **"Give keyless /v1/public calls their own quota"**; it starts as soon as this task lands.
- Wrote what I learned to the wiki (`api/rate-limits`) for the next agent.'''),
], pace=800)

# ── Built with tavya: the Drive, an agent acting straight on its photos (no computer needed to report) ──
entry(r'^Sort my photos into albums', [
    '@step command exiftool -T -DateTimeOriginal -GPSPosition Photos/*.jpg :: 35 photos read',
    '@step think The dates fall into four trips; GPS places them in Santorini, the Highlands, New York and Cornwall.',
    '@step command fdupes -r Photos :: 2 exact duplicates',
    '@say ' + esc('''Sorted your 35 photos into **6 albums**: one per trip, dated and placed from each photo, plus **Coffee & food** and **Desk setups**. Removed 2 exact duplicates; nothing else was deleted.'''),
], pace=600)

projects = json.load(open('/tmp/demo/projects.json'))
text = json.dumps(entries, indent=1).replace('__TAVYA_PROJECT__', projects['tavya']).replace('__ACME_PROJECT__', projects['acme-app']).replace('__RL__', os.environ.get('RL_NUM', '1'))
open('/tmp/demo/script.json', 'w').write(text)
print(len(entries), 'entries')

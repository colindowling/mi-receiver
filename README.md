# mi-receiver

MasterInbox webhook -> Slack speed-to-lead notifier.

- `POST /hook/<HOOK_SECRET>` — MasterInbox webhook target. Acks immediately, processes async.
- `GET  /health` — liveness + config visibility.
- `GET  /log/<HOOK_SECRET>` — last 50 raw payloads (payload-shape discovery).

Filters applied before anything reaches Slack:
1. Instantly **warmup traffic** (token pattern + missing campaign attribution)
2. Auto-replies / OOO / bounces
3. Outbound echoes (MasterInbox reports `last_msg_from == "me"`)
4. 5-minute dedupe window

Set `LEARN_MODE=0` once the payload shape is confirmed.

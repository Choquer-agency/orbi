# Incoming email webhook

The production Gmail insert path queues one webhook for each new incoming message in `bryce@choquer.agency`. The delivery target is fixed to:

```text
https://api2.cursor.sh/automations/webhook/cf6c7167-734e-5264-9569-eae6e9a9b9fb
```

The bearer credential is stored only in the production `CURSOR_INBOUND_WEBHOOK_BEARER` environment variable. Do not put it in source, the database payload or logs. Requests use POST with `Content-Type: application/json`, `Authorization: Bearer <secret>`, and a stable `Idempotency-Key` based on the mailbox and Gmail message ID.

The JSON body contains only `inbox`, `messageId`, `threadId`, `from`, `to`, `subject`, `snippet` and `receivedAt`. IDs are Gmail provider IDs, not Orbi record IDs. Sender and recipients are formatted as name/email strings. The snippet uses the first 300 characters of available body text, falling back to stripped HTML or Gmail's preview. `receivedAt` is an ISO timestamp.

Configuration is internal-only: `incomingWebhook:configure` with `enabled: true` activates from the current time. Repeating enable preserves that cutoff. Disable with `enabled: false`; enabling again starts a fresh cutoff. Old imports and reconnect backfills are excluded by message timestamp. SENT labels, DRAFT labels, draft records and mail sent from the account or its own aliases are excluded. Incoming replies on existing threads qualify normally.

The insert, delivery record and zero-delay scheduler entry share a transaction. The mailbox/message-ID index prevents duplicate events during sync retries or label updates. The action durably claims the event before its HTTP request, and does not follow redirects with the bearer credential.

Delivery is at-most-once: one automatic POST attempt per message. A network timeout, action interruption after claiming, or receiver error is not automatically retried, because the receiver might already have started an automation. This prevents duplicate POST attempts but cannot guarantee successful delivery in every failure scenario. An HTTP 2xx marks the delivery accepted, not proof that the downstream automation completed. Inspect `incomingWebhook:status` for recent queued, attempting, delivered or failed records. No event is sent until the configuration is enabled.

Latency follows Orbi's existing Gmail ingestion. An active push watch normally initiates sync within seconds. Polling and dropped-push recovery remain the existing fallbacks. This webhook does not create another Gmail poller or change Google authorization behavior.

Validation: `npx vitest run convex/incomingWebhook.test.ts`. Tests mock external HTTP requests and cover incoming payloads, provider IDs, duplicate ingestion, SENT, drafts, aliases, disabled configuration, historical mail, authentication headers and ambiguous request failures. Do not test the live Cursor URL with fabricated mail without explicit authorization to start its automation.

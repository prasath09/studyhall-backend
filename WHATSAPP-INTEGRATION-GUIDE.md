# Studyhall WhatsApp integration — v1.13.2

## New walk-in customer flow

When a customer sends `Hi`, `Hello`, or another supported greeting, the webhook sends a WhatsApp branch list. The list is generated from active branch records and maps the configured locations to Trichy - Uraiyur, Trichy - Thillainagar, Salem, Bangalore, and Tanjore. After a branch is chosen, the bot displays the branch's monthly fee and refundable deposit from the branch record, plus the configured daily walk-in fee (₹75 by default), then displays three reply buttons: Just Enquiry, Daily Walk-in, Monthly Subscription. The 5-location branch choices use a list selector because WhatsApp supports up to 10 list options; the next step uses 3 reply buttons. These interactive messages are only sent after a customer message, within the customer-service window. See [Meta's interactive messages guide](https://developers.facebook.com/docs/whatsapp/guides/interactive-messages).

- **Just Enquiry:** asks the customer to type their question, stores it in `whatsapp_inquiries`, confirms receipt, and shows it in WhatsApp Centre with a staff Reply link.
- **Daily Walk-in:** sends the daily walk-in form URL with the selected `branchId`.
- **Monthly Subscription:** reads available seat numbers from the selected branch in MySQL and displays them with Registration / Next Time buttons. Registration rechecks availability and sends the existing branch-prefilled registration URL. If no seats are available, Change Branch / Next Time are offered. No seat is reserved or allocated by WhatsApp.
- Both forms read the `branchId` query parameter and preselect that branch, while still allowing the student to change it.
- Branch options are sourced from active rows in the `branches` table, and fee/deposit values come from those rows. A location without an active branch record is not shown in the bot until that branch is configured in Studyhall.

## Where WhatsApp is included

| Screen / event | Message behavior | Trigger |
|---|---|---|
| Public registration | Submission acknowledgement; approval with member ID/seat/initial charges; rejection notice | Automatic after submit or staff review, only with recorded opt-in |
| Daily walk-in | Submission acknowledgement | Automatic after public form submit, only if the student checked the WhatsApp consent box |
| Monthly payments | Amount received, month, Paid/Partially Paid status, remaining balance, receipt reference | Automatic after each staff payment part is recorded |
| Uploaded payment receipts | Upload acknowledgement; verified amount and updated balance; rejection reason | Automatic on upload and staff verification decision, only with opt-in |
| Deposits | Deposit received; refund/adjustment/forfeiture closure and resulting balance | Automatic after transaction commit, only with opt-in |
| Membership | Membership status changes and seat/branch transfers | Automatic after staff update, only with opt-in |
| Renewals & Expiry | Renewal request and due/expiry reminders | Renewal template is staff-triggered per student; queued fee reminders can be sent in batches of up to 50 |
| WhatsApp replies | YES/NO renewal response updates the latest open renewal intent; STOP/UNSUBSCRIBE/CANCEL/END/QUIT opts the number out | Automatic when inbound webhook is received |
| Registration and member dialogs | Opens WhatsApp with a prefilled message for staff to review/send | Staff click; not an automatic API send |
| WhatsApp Centre | Consent totals, configuration indicators, recent inbound/outbound messages, delivery state | View/refresh |

Expenses, reports, dashboard metrics, and seat layout remain internal records and do not generate client messages. The system does not message contacts whose consent is absent or opted out. A WhatsApp message being accepted by Meta is not proof that the recipient read it; delivery/read callbacks update the log when Meta sends those webhook events.

## What is needed before live sending

1. In GoDaddy environment variables, set `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_BUSINESS_ACCOUNT_ID`, `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET`, `WHATSAPP_TEMPLATE_SERVICE_UPDATE`, and `WHATSAPP_TEMPLATE_LANGUAGE`. The provided Meta test Phone Number ID and Business Account ID are prefilled in `.env.example`; keep the access token and other secrets private. `WHATSAPP_GRAPH_VERSION` is configurable and defaults to `v27.0` in this package.
2. Create and obtain approval for a WhatsApp Utility template named to match `WHATSAPP_TEMPLATE_SERVICE_UPDATE`. Its body must have exactly three text parameters, in this order: recipient name, notification text, reference. A suggested body is: `Hello {{1}}, {{2}}. Reference: {{3}}. Reply STOP to stop WhatsApp updates.` Use the exact approved language code.
3. In Meta Developer webhook settings, use the callback URL shown in WhatsApp Centre: `https://s9lghpnkdn.c39.airoapp.ai/api/whatsapp/webhook`. Enter the same `WHATSAPP_VERIFY_TOKEN`, subscribe to the WhatsApp Business Account `messages` field, and ensure the Meta app secret matches `WHATSAPP_APP_SECRET`.
4. Restart/redeploy the Node API after changing environment values. Open WhatsApp Centre to confirm configuration indicators, then test using a number that explicitly opted in.

Outbound API sends use the approved template, including when the 24-hour service window is closed. The server checks the stored opt-in before every API send. Template/API failures are logged for review. The batch reminder action processes at most 50 queued records per click.

## Consent and data behavior

The public registration, daily walk-in, and payment upload forms contain separate optional WhatsApp consent checkboxes. The API records the source and time of affirmative consent. Existing members are not treated as opted in just because a phone number is present. Staff should obtain and record opt-in before using an API template for a manually entered contact. A supported STOP keyword immediately changes that number to opted out; subsequent API sends are skipped. The public forms offer a clear opt-out notice, but users can still contact the centre through normal channels.

The backend stores WhatsApp contacts and message audit rows in `whatsapp_contacts` and `whatsapp_message_logs`. It verifies webhook POST signatures with the Meta app secret, validates webhook setup with the verify token, deduplicates provider message IDs, and records Sent/Delivered/Read/Failed status callbacks. Renewal reply updates are recorded in the renewal intent and audit log.

## Current limits

- Renewal prompts and fee reminders are initiated by staff; no background scheduler or automatic recurring send is installed.
- WhatsApp reply automation is limited to YES/NO renewal responses and STOP-style opt-out keywords. Other replies are logged for staff follow-up.
- Responses update the latest open renewal intent for a matching member phone. Staff should review the renewal list before acting on ambiguous replies.
- The project is not deployed by preparing this ZIP. Configure the host and Meta webhook separately.

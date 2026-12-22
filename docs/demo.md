# Reproduce Jordan’s enquiry

The [film](media/demo.mp4) follows one local run. The form and inbox use fictional details. The edit shortens gaps between actions. The timestamps come from n8n and SQLite.

## Start with an empty desk

You need Node 26 and Python 3.9 or later. Cache the pinned n8n package once with `npx --yes n8n@2.50.17 --version`. The desk loads it offline. To see local suggestions, start Ollama with `qwen3:4b` installed. For a rules-only run, omit `ALLOW_REAL_MODEL=1`.

Run these commands from the repository root. Keep the path in this shell for the entire test. The temporary directory is suitable for a disposable exercise.

```bash
export DATA_DIR="$(mktemp -d)/office"
make office-init
ALLOW_REAL_MODEL=1 make office-desk
```

Open the gateway URL printed by the command. Leave the terminal running. The desk uses a local n8n instance, a SQLite queue and a local SMTP inbox. Stop it with Ctrl+C when you finish. The [business guide](business.md) explains how to keep your data in a permanent private directory and connect a website back end.

## Enter the same test values

Use Jordan Miles, `jordan.miles@example.test` and `+447700900101`. Leave Company blank. Choose **Leak repair** and **Normal**. Enter the following message.

> There’s a leak under my kitchen sink. Could someone come and have a look?

## Eight-step replay

| Step | Action | What to look for |
| --- | --- | --- |
| 1 | Fill in the details above | The consent box is unticked |
| 2 | Submit the form | The form asks for consent and the queue stays empty |
| 3 | Tick consent and submit again | The signed submission is in progress |
| 4 | Open the job in the work queue | The record shows plumbing, its n8n execution and the saved reply |
| 5 | Open the test inbox | The confirmation arrives at `jordan.miles@example.test` |
| 6 | Submit the identical form again | The repeat is blocked |
| 7 | Change only the message to “How much would it cost to fix the leak under my kitchen sink?” | Check the text before you submit |
| 8 | Submit the new question and open the job | It waits for staff review. The inbox still holds one email |

The local model is `qwen3:4b`, served through Ollama. In this run the rules classified the first enquiry as `SUPPORT` and the second as `QUOTE_REQUEST`. The model labels were advisory.

## Observed desk run

The run made 3 form requests and produced 2 jobs. It recorded 1 duplicate submission, 1 SMTP acceptance, 1 local mail receipt, 1 pending review, 0 approval decisions and 0 CRM changes. The draft matched the captured mail. All 3 n8n executions finished successfully.

The desk took 3008 ms to prepare the draft and 3232 ms to reach local SMTP acceptance.

The first case is in the plumbing queue with status `SMTP_ACCEPTED`. The second is in `quote_approval` with status `AWAITING_APPROVAL`. The pending review has not sent a second reply.

## What the times mean

The first time measures how long it took to save the draft. The second ends when the test server accepted the message. Neither measures when a customer reads an email.

Check the [recorded results](evidence/desk-run.json), [operator instructions](operations-business.md) and [case study](case-study.md). The [dashboard](metrics.html) covers a separate test with 21 examples.

# Demo reproduction

The [67-second film](media/demo.mp4) follows one synthetic enquiry from consent to a test reply. I recorded the form in one browser tab and edited the footage around the explanation. The [workflow map](engineering.html) shows the signed handoff to n8n, the TypeScript service and the recorded timings. Its source is the exported workflow, the benchmark file and the three readings below.

The [eight-step replay](index.html) uses the original screenshots. It includes the later identity conflict. The film finishes with a separate n8n run that counts the rows after resubmission. In both cases, a script makes the approval decision and the CRM runs locally in test mode.

## Setup

Start with the [operator runbook](runbook.md). You need Node 26, Poppler `pdftotext` for PDF fixtures, a cached `n8n@2.50.17` package and Ollama running with `qwen3:4b`.

```bash
make demo ALLOW_REAL_MODEL=1
```

Open `http://127.0.0.1:15860/` in one tab. Ports 15860 to 15863 must be free. Stop the demo with `Ctrl+C`.

## The eight steps

| Step | Screenshot time in source | On screen | Action |
| --- | --- | --- | --- |
| 1 | 00:02 | Website form for a water heater quote, urgency high, consent unticked | Submit Jordan's leaking-heater enquiry |
| 2 | 00:09 | Submission stops at the consent box | Tick consent and submit again, which sends a signed request to local n8n |
| 3 | 00:20 | Quote request awaiting approval, service 35, urgency 20, contacts 15, source 5, consent 15 | Read the 90-point score and the local Qwen3 suggestion |
| 4 | 00:30 | Approve or reject the test reply | Read the draft, which confirms receipt without a price, then select **Approve test reply** |
| 5 | 00:41 | Delivered Test, CRM Dry run | Observe one simulated delivery and the dry-run CRM check |
| 6 | 00:47 | Draft 1167 ms, scripted approval 22803 ms, first response 23997 ms | Read the three clocks |
| 7 | 01:00 | Duplicate blocked, one duplicate on the existing record | Choose **Replay same request** and look for **Duplicate blocked** with a duplicate count of one |
| 8 | 01:11 | Contact details need review | Change just the phone to `+447700900997`, submit and look for **Contact details need review** |

A script clicked **Approve test reply** in the recording. In the local demo, you make that decision at step 4.

The conflict in step 8 is an identity conflict. The email matches an existing contact but the phone differs. The desk asks the operator to check both values and does not overwrite the record.

The 409 response appears in the [capture log](evidence/ir08-capture.txt) and the original form shows a duplicate count. The [n8n smoke test](../scripts/n8n_demo.ts) checks SQLite for a single delivery attempt after replay.

## Capture and metrics

The capture log is [docs/evidence/ir08-capture.txt](evidence/ir08-capture.txt), the transcript is [docs/media/transcript.txt](media/transcript.txt) and the interactive recording is [docs/index.html](index.html). [Watch the narrated run](media/demo.mp4) or [download the timed captions](media/captions.vtt). The video has captions built in. Each phrase contains at most four words. I used my own AI voice clone for the narration.

Browser marks from the capture, in seconds from the start of the untrimmed recording.

| Mark | Seconds |
| --- | --- |
| 01-enquiry | 2.004 |
| 02-validation | 9.005 |
| 03-score | 20.006 |
| 04-draft | 30.005 |
| 05-delivered | 41.005 |
| 06-timing | 47.034 |
| 07-duplicate | 60.003 |
| 08-conflict | 71.003 |

The measured columns for this one run are 1167 ms pipeline, 22803 ms approval wait and 23997 ms first response. The edited film is 67.24 seconds, 1681 frames at 25 fps, 1760 by 990, with a 48 kHz mono AAC track. The browser check recorded three submits, one decision, four views, a local model observation, no extraneous requests and no secret leak.

Those readings belong to a single walkthrough. The [benchmark data](benchmark.json) and [timing dashboard](metrics.html) describe a separate set of 21 synthetic enquiries.

## Smoke evidence

Stop the demo with `Ctrl+C` before these commands so the ports are free.

```bash
make smoke-n8n ALLOW_REAL_MODEL=1
make smoke-ollama
make smoke-follow-up-desk
```

The n8n smoke result is in [the release smoke log](evidence/ir10-smoke.txt). The browser form run is in [docs/evidence/ir07-ui.txt](evidence/ir07-ui.txt). The follow-up desk smoke uses a signed loopback receiver only and there is no deployed sheet.

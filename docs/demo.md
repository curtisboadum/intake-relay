# Demo reproduction

This reproduces the 76-second recorded walkthrough with synthetic data, one Chrome tab, captions and no narration. The walkthrough uses a scripted operator decision, the local delivery simulator and a CRM dry run.

## Setup

Start with the [operator runbook](runbook.md). You need Node 26, Poppler `pdftotext` for PDF fixtures, a cached `n8n@2.50.17` package and Ollama running with `qwen3:4b`.

```bash
make demo ALLOW_REAL_MODEL=1
```

Open `http://127.0.0.1:15860/` in one tab. Ports 15860 to 15863 must be free. Stop the demo with `Ctrl+C`.

## The eight steps

| Step | Time in capture | On screen | Action |
| --- | --- | --- | --- |
| 1 | 00:00 | Website form for a water heater quote, urgency high, consent unticked | Submit Jordan's leaking-heater enquiry |
| 2 | 00:06 | Submission stops at the consent box | Tick consent and submit again, which sends a signed request to local n8n |
| 3 | 00:14 | Quote request awaiting approval, service 35, urgency 20, contacts 15, source 5, consent 15 | Read the 90-point score and the local Qwen3 suggestion |
| 4 | 00:24 | Approve or reject the test reply | Read the draft, which confirms receipt without a price, then select **Approve test reply** |
| 5 | 00:36 | Delivered Test, CRM Dry run | Observe one simulated delivery and the dry-run CRM check |
| 6 | 00:45 | Draft 1167 ms, scripted approval 22803 ms, first response 23997 ms | Read the three clocks |
| 7 | 00:54 | Duplicate blocked, one duplicate on the existing record | Submit the same request again, choose **Replay same request** and look for **Duplicate blocked** with a duplicate count of one |
| 8 | 01:04 | Contact details need review | Change just the phone to `+447700900997`, submit and look for **Contact details need review** |

The recording makes the step 4 approval with a script. A person following the demo selects **Approve test reply** after reading the draft.

The conflict in step 8 is an identity conflict. The email matches an existing contact but the phone differs. The desk asks the operator to check both values and does not overwrite the record.

The 409 response appears in the [capture log](evidence/ir08-capture.txt) and no delivery counter appears on screen. A separate automated smoke checks SQLite for a single delivery attempt on replay.

## Capture and metrics

The capture log is [docs/evidence/ir08-capture.txt](evidence/ir08-capture.txt), the transcript is [docs/media/transcript.txt](media/transcript.txt) and the interactive recording is [docs/index.html](index.html). The silent video is [docs/media/demo.mp4](media/demo.mp4).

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

The measured columns for this one run are 1167 ms pipeline, 22803 ms approval wait and 23997 ms first response. The capture is 76 seconds, 1900 frames at 25 fps, 1760 by 990, with no audio stream. The browser check recorded three submits, one decision, four views, a local model observation, no extraneous requests and no secret leak.

These numbers are one walkthrough. They are not benchmark percentiles and should not be compared with the 21-enquiry runs in [docs/benchmark.json](benchmark.json) or the [timing dashboard](metrics.html).

## Smoke evidence

Stop the demo with `Ctrl+C` before these commands so the ports are free.

```bash
make smoke-n8n
make smoke-ollama
make smoke-follow-up-desk
```

The n8n smoke result is in [docs/evidence/ir05-smoke-n8n.txt](evidence/ir05-smoke-n8n.txt). The browser form run is in [docs/evidence/ir07-ui.txt](evidence/ir07-ui.txt). The follow-up desk smoke uses a signed loopback receiver only and there is no deployed sheet.

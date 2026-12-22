# Intake Relay v2.0 walkthrough: narration script

Status: final reviewed script, recorded 22 December 2026 in the ElevenLabs `Curtis Clone` voice. The finished film is **82.88 seconds**; see `demo.mp4` and `docs/evidence/v2/walkthrough-qa.md`.

- Audience: a small service-business owner with no technical background.
- Voice: first-person builder, natural spoken cadence; 215 words, 1,183 characters.
- Data: synthetic customer and business only (Jordan Miles, Alder & Pine Home Services).
- Captions: **74 cues, four words maximum per cue**, timed from the ElevenLabs character alignment and placed in a fixed right-hand rail.
- Local capture label: **saved locally for testing**; no email goes to a customer.
- Separate online test label: one made-up message through Gmail to a throwaway test inbox over a temporary secure web address. No permanent public website, real customer or paid provider.
- Limit label: no live test of an unclear reply outcome was run. Unclear-outcome safety was tested locally only; resending was checked locally and in the separate online test.

## Narration

Here's how I fixed this with Intake Relay. An enquiry comes in, and the customer hears nothing. A regular customer gets treated like a stranger, or two people end up picking up the same job.

With version two, the customer fills in the form once, and gets a reference they can quote. Only the team can open the staff inbox, and inside there's one job with the customer's message and a prepared reply. A member of staff reads it, then approves the exact wording.

Here, the reply is saved locally for testing, so no email goes to a customer. Once that record is saved, the team can close the job. If someone sends the same request again straight away, they get the same reference and there's still one job, while a repeat customer can still ask for something new.

I also ran a separate online test. One made-up message went through Gmail to a throwaway test inbox over a temporary secure web address. It wasn't a permanent public website, a real customer, or a paid provider. If a reply's outcome is unclear, the job's held for a person and it isn't sent again automatically. I tested that safety locally, not on a live run. One request, one job, one approved reply, and a clear record.

## Caption grouping

`demo-grouped.txt` splits the script into 9 groups and 74 cues. Pipes (`|`) split cues, new lines separate visual/step groups, and no cue exceeds four words. Cue timing comes from `docs/evidence/v2/walkthrough-alignment.json`.

## Voice settings

- Provider: ElevenLabs `with-timestamps`, `eleven_multilingual_v2`.
- Voice: `Curtis Clone` (`3BmJa2CD7Ot7CF2vo1Zy`), professional clone owned by the account.
- Locked settings from Curtis's approved Voice Clone Settings reference: stability 0.6, similarity boost 0.9, style 0.0, speaker boost on, speed 1.1.
- Whole script generated in one request. No v1.1.0 audio was reused.

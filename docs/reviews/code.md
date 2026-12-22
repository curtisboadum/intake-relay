# Code review

21 December 2026 · Independent read-only OpenCode review of `859db44`. These notes summarise the original review. The [decisions and rechecks](dispositions.md) cover the subsequent changes.

The reviewer traced the intake contract through the state machine, approval, outbox, CRM, extraction, metrics, gateway and both n8n workflows. The review included the tests for those boundaries. It found transactional contact matching and single-use approval checks. An uncertain delivery correctly stopped the automatic retry path.

This was a source inspection. The clean-clone reviewer ran the [offline checks](clean-clone.txt). Integration runs are recorded separately.

| Finding | Severity | Location at review | What could go wrong |
|---|---|---|---|
| CR-01 | Medium | `src/outbox.ts` 399–417 | The caller could assert a delivery outcome without checking the destination. A false claim could lose a reply or cause a second one. |
| CR-02 | Medium | `src/state.ts` 390–472 | Contact matching could suppress a genuine second job, even after a rejection. |
| CR-03 | Low | `src/server.ts` 590–593 | The replay endpoint could recover workflow failures only. |
| CR-04 | Low | `src/gateway.ts` 555–584 | A failed n8n resume could leave an approved reply queued with no retry. |
| CR-05 | Low | `src/gateway.ts` 255 and 599–600 | An early error or restart could leave no mapping between an execution and the enquiry. The callback then returns 404. |
| CR-06 | Low | `src/state.ts` 491 and `src/db.ts` 289–302 | A stored approval flag had no effect on the transition guard. |
| CR-07 | Low | `01_contract/intake.state.json` 7 and 43–44 | The contract lists a duplicate state that the current runtime never enters. |

# Security review

21 December 2026 · Independent read-only OpenCode review of `859db44`. These notes summarise the original review. The [decisions and rechecks](dispositions.md) cover the subsequent changes.

The reviewer checked signing, approvals, stored nonces, transport restrictions, model output validation, the PDF adapter, the local repository scanner and workflow credential references. The reviewed code checked signature freshness, consumed approval tokens transactionally and held uncertain deliveries for reconciliation. A search of the workflow exports found credential references without literal secrets.

This inspection did not run the suite or cover the complete workflow JSON, CI configuration, dependency inventory or key cleanup. The release checks cover those separately.

| Finding | Severity | Location at review | Observation |
|---|---|---|---|
| SR-01 | Low | `src/server.ts` 164 and 197 | A leaked read credential could also sign commands. |
| SR-02 | Low | `src/approval.ts` 8 | The approval token remained valid for seven days. |
| SR-03 | Low | `src/state.ts` 744–748 | A repeat enquiry could trigger a second model call before contact matching. |
| SR-04 | Info | `src/db.ts` 27–41 | SQLite keeps unencrypted contact fields and messages. |
| SR-05 | Info | `src/server.ts` 182 | The helper creates a new nonce set for each call. The database provides durable replay prevention. |

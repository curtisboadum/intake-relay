# 05_exceptions

**Inputs:** failed validation, extraction, delivery or CRM-sync records.
**Process:** bounded retries, dead-letter storage and approved replay. IR-01 defines the exception states and reason guards; runtime handling arrives in IR-06.
**Outputs:** `dead_letters` rows with `reason_code`, audit entries and replay decisions.
**Check:** dead-letter replay is approved, audited and resolved once.

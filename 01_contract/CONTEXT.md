# 01_contract

**Inputs:** synthetic enquiry envelopes, approval records, delivery records and model-output samples.
**Process:** validate data against `intake.state.json` through `src/contract.ts`; never re-implement contract rules inside tests.
**Outputs:** canonical state contract and the generated `workflows/contract.fragment.json`.
**Check:** `make verify` runs both contract test files and fragment parity.

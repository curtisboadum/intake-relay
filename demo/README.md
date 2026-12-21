# Test a heating quote

This synthetic test sends no email and leaves your live CRM untouched.

1. Once you have cached `n8n@2.50.17`, run `make demo` from the repository root. Open <http://127.0.0.1:15860/>.
2. Keep the sample details for Jordan Miles, tick the consent box and press **Send test enquiry**.
3. Review the score breakdown, queue and draft. Keep this tab open. Refreshing it loses the approval token. Press **Approve test reply** and look for **DELIVERED TEST** and **Dry run**.
4. Press **Replay same request**. Look for **Duplicate blocked**.

Press **Ctrl+C** in the demo terminal to end the session and remove its test records.

## Optional browser check

Start a fresh demo. With Google Chrome and `playwright@1.66.1` installed, run `node scripts/check_browser.mjs` from a second terminal.

## Local assets

- [Fraunces](https://fontsource.org/fonts/fraunces) variable Latin, `@fontsource-variable/fraunces@5.3.2`. [OFL licence](fonts/fraunces-OFL.txt).
- [Public Sans](https://fontsource.org/fonts/public-sans) variable Latin, `@fontsource-variable/public-sans@5.3.1`. [OFL licence](fonts/public-sans-OFL.txt).
- The water heater is an original SVG created with assistance from Ollama Qwen3.5 9B.
- The demo loads both fonts from this folder.

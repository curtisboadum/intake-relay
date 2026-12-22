# Customer form

This guide runs the customer enquiry form and the private office service on one computer with two terminal windows. It needs Node 26 and Python 3.9 or later. No package install and no n8n are needed for this signed starter. Nothing is deployed to the public internet.

## First terminal

Open the project folder in both terminals. Run these commands in the first.

```bash
export DATA_DIR="$(mktemp -d)/office"
make office-init PROFILE="$PWD/config/north-studio.json"
make office-check
printf '%s\n' "$DATA_DIR"
make office-serve
```

`office-init` creates a workspace for the business. Use a new workspace for each business. `office-check` checks the permissions, profile and database. A new office has no database until the first service run.

Copy the absolute path printed by `printf` into the second terminal. Do not print or copy the signing key or any other secret from the workspace.

`office-serve` listens on 127.0.0.1 port 15861. Leave it running.

## Second terminal

Replace the example path with the exact path from the first terminal.

```bash
export DATA_DIR="/absolute/path/printed/above/office"
make office-form
```

Open [the customer form](http://127.0.0.1:15864/) on this computer. You should see North Studio, Portrait session and Print quote. Use the following fictional details.

| Field | Value |
| --- | --- |
| Name | Jordan Miles |
| Email | `jordan.miles@example.test` |
| Phone | `+447700900101` |
| Service | Portrait session |
| Message | Could I book a family portrait for next month? |

Leave urgency at its default. Try sending without consent. The form should ask for permission to reply. Tick the box and send it, then use **Start a new enquiry** to send the same details again.

Now choose Print quote and ask “How much would a set of three prints cost?” In my local test the first two submissions produced one booking enquiry and one captured email. The new question opened a second job for review. No appointment or price was agreed. The [final browser run](evidence/website-run.json) recorded the three accepted requests, two jobs and one captured email.

![The North Studio customer form with a browser-formatted phone number and consent checked](media/customer-form.png)

The screenshot comes from that local browser check. The customer details are fictional.

## Configure the business

Copy [the studio profile](../config/north-studio.json) and set your business ID, name, subject and a `.test` sender. Each service needs a label, a queue and a review flag. Use `review: true` for pricing services. Review takes precedence over the ordinary queue and sends those jobs to `quote_approval`. Use the absolute path to your copy as `PROFILE` when you initialise a fresh office.

The customer page shows the name and services from the file. It does not show prices.

## What the responses mean

A 202 response means the relay received the enquiry. It does not mean an email was sent or a person replied. The page shows a receipt when the relay accepts the request.

The server checks the details again. An address outside `.test`, or spacing the server does not accept, returns a generic rejection even if the browser did not flag that field.

The example accepts up to 20 attempts a minute across the whole form and up to eight in progress. If you see HTTP 429, wait before you try again.

## After testing

Stop the form with Ctrl+C in the second terminal. Then stop the service with Ctrl+C in the first. From that first terminal, list the jobs and check the office.

```bash
node scripts/business.ts list "$DATA_DIR"
make office-check
```

Look for one accepted message in `bookings` and one pending job in `quote_approval`. The captured email is in the private `mail/` folder. You can run the [integration test](../scripts/check_customer_site.test.ts) in a fresh temporary workspace with both services stopped.

```bash
node --test scripts/check_customer_site.test.ts
```

## Before using a public website

This launcher accepts test addresses only. Keep the two local listeners private. For a real website, connect your own back end to [the signed adapter](business.md#signed-serve-mode). Provide HTTPS, abuse protection, secure key storage and staff access controls. Use a separate workspace, approve the sender and test the provider with a controlled mailbox. This project has no live website, external mail result or live CRM.

See [business setup](business.md) and [business operations](operations-business.md).

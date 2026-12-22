// Server-rendered v2 surfaces. No client framework and no inline script/style,
// so the same strict Content-Security-Policy applies to every HTML response.
import type { PilotBusiness } from './domain.ts';

export function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  } as Record<string, string>)[char]);
}

function layout(title: string, body: string, options: { noIndex?: boolean; assetPrefix?: string } = {}): string {
  return `<!doctype html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${options.noIndex ? '<meta name="robots" content="noindex,nofollow">' : ''}
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="/assets/pilot.css">
</head>
<body>
<a class="skip-link" href="#main">Skip to main content</a>
${body}
</body>
</html>`;
}

function fieldError(errors: Record<string, string> | undefined, key: string): string {
  const message = errors?.[key];
  return message ? `<p class="field-error" id="${key}-error" data-error-for="${key}">${escapeHtml(message)}</p>` : `<p class="field-error" id="${key}-error" data-error-for="${key}" hidden></p>`;
}

function fieldAttrs(errors: Record<string, string> | undefined, key: string): string {
  return `aria-describedby="${key}-error"${errors?.[key] ? ' aria-invalid="true"' : ''}`;
}

export function renderCustomerForm(input: {
  business: PilotBusiness;
  mode: 'local-capture' | 'staging';
}): string {
  const services = Object.entries(input.business.services)
    .map(([key, service]) => `<option value="${escapeHtml(key)}">${escapeHtml(service.label)}</option>`).join('');
  const notice = input.mode === 'staging'
    ? `<div class="notice notice-test" role="note"><strong>Test deployment.</strong> This form is open only for a synthetic demonstration. Do not enter real personal or customer information.</div>`
    : `<div class="notice" role="note"><strong>Local capture mode.</strong> Use fictional details and a test email ending in <code>.test</code>. No message leaves this machine.</div>`;
  return layout(`${input.business.name} enquiry`, `<header class="site-header"><div class="wrap"><p class="eyebrow">${escapeHtml(input.business.name)}</p><h1>Tell us what you need</h1><p class="lede">Send the details once. You will get a reference you can quote, and the team will review your request before replying.</p></div></header>
<main id="main" class="wrap narrow">
${notice}
<div id="form-status" class="status-panel" role="status" aria-live="polite" hidden></div>
<form id="enquiry-form" class="card form-grid" data-capture="${input.mode === 'local-capture'}" novalidate>
  <p class="field-error full" id="form-error" data-error-for="form" hidden></p>
  <div class="field full">
    <label for="name">Full name</label>
    <input id="name" name="name" autocomplete="name" maxlength="120" required ${fieldAttrs(undefined, 'name')}>
    ${fieldError(undefined, 'name')}
  </div>
  <div class="field">
    <label for="email">Email address</label>
    <input id="email" name="email" type="email" inputmode="email" autocomplete="email" maxlength="254" required ${fieldAttrs(undefined, 'email')}>
    ${fieldError(undefined, 'email')}
  </div>
  <div class="field">
    <label for="phone">Phone number</label>
    <input id="phone" name="phone" type="tel" inputmode="tel" autocomplete="tel" maxlength="40" required ${fieldAttrs(undefined, 'phone')}>
    ${fieldError(undefined, 'phone')}
  </div>
  <div class="field full">
    <label for="serviceType">What do you need?</label>
    <select id="serviceType" name="serviceType" required ${fieldAttrs(undefined, 'serviceType')}>${services}</select>
    ${fieldError(undefined, 'serviceType')}
  </div>
  <div class="field full">
    <label for="message">What has happened?</label>
    <textarea id="message" name="message" rows="6" maxlength="4000" required ${fieldAttrs(undefined, 'message')}></textarea>
    ${fieldError(undefined, 'message')}
  </div>
  <fieldset class="field full">
    <legend>How should we reply?</legend>
    <div class="choice-row">
      <label class="choice"><input type="radio" name="contactPreference" value="email" checked> Email</label>
      <label class="choice"><input type="radio" name="contactPreference" value="phone"> Phone</label>
    </div>
    ${fieldError(undefined, 'contactPreference')}
  </fieldset>
  <div class="field full">
    <label for="appointmentPreference">Appointment preference <span class="optional">optional</span></label>
    <textarea id="appointmentPreference" name="appointmentPreference" rows="2" maxlength="500" ${fieldAttrs(undefined, 'appointmentPreference')}></textarea>
    ${fieldError(undefined, 'appointmentPreference')}
  </div>
  <p class="form-note full">By sending this form you agree that ${escapeHtml(input.business.name)} may use these details to answer this request. Do not include payment details or sensitive information.</p>
  <div class="form-actions full">
    <button class="button primary" id="submit-button" type="submit">Send enquiry</button>
    <p class="micro" id="retry-note">If the connection fails, your details stay in this tab and a retry uses the same request reference.</p>
  </div>
</form>
</main>
<script type="module" src="/assets/form.js"></script>`, { noIndex: input.mode === 'staging' });
}

export function renderLogin(input: { csrfToken: string; error?: string; locked?: boolean }): string {
  return layout('Staff sign in', `<main id="main" class="wrap narrow login-wrap">
<div class="card login-card">
<p class="eyebrow">Intake Relay</p>
<h1>Staff sign in</h1>
<p class="lede">This inbox contains customer enquiry data. Sign in to review, approve or close work.</p>
${input.error ? `<div class="notice notice-error" role="alert">${escapeHtml(input.error)}</div>` : ''}
<form method="post" action="/staff/login" class="form-grid">
  <input type="hidden" name="csrf" value="${escapeHtml(input.csrfToken)}">
  <div class="field full">
    <label for="password">Staff password</label>
    <input id="password" name="password" type="password" autocomplete="current-password" required minlength="12" maxlength="512">
  </div>
  <div class="form-actions full">
    <button class="button primary" type="submit"${input.locked ? ' disabled' : ''}>Sign in</button>
  </div>
</form>
</div>
</main>`, { noIndex: true });
}

function statusLabel(status: string): string {
  return ({
    awaiting_review: 'Awaiting review', approved: 'Approved', rejected: 'Rejected', closed: 'Closed', migrated: 'Migrated from v1',
    queued: 'Queued', in_flight: 'In flight', accepted: 'Accepted', uncertain: 'Uncertain', failed: 'Failed',
  } as Record<string, string>)[status] ?? status.replace(/_/g, ' ');
}

export function renderJobs(input: { business: PilotBusiness; jobs: any[]; csrfToken: string; operator?: boolean }): string {
  const rows = input.jobs.length === 0
    ? `<tr><td colspan="5">No enquiries yet.</td></tr>`
    : input.jobs.map((job) => `<tr>
<td><a href="/staff/jobs/${encodeURIComponent(job.id)}">${escapeHtml(job.contactName)}</a><div class="micro">${escapeHtml(job.title)}</div></td>
<td><span class="pill status-${escapeHtml(job.status)}">${escapeHtml(statusLabel(job.status))}</span></td>
<td>${job.deliveryState ? `<span class="pill status-${escapeHtml(job.deliveryState)}">${escapeHtml(statusLabel(job.deliveryState))}</span>` : '<span class="muted">No delivery</span>'}</td>
<td><time datetime="${escapeHtml(job.createdAt)}">${escapeHtml(job.createdAt.replace('T', ' ').slice(0, 16))} UTC</time></td>
</tr>`).join('');
  return layout('Staff jobs', `<header class="staff-bar"><div class="wrap wide staff-bar-inner"><div><p class="eyebrow">${escapeHtml(input.business.name)}</p><h1>Enquiry inbox</h1></div><form method="post" action="/staff/logout"><input type="hidden" name="csrf" value="${escapeHtml(input.csrfToken)}"><button class="button quiet" type="submit">Sign out</button></form></div></header>
<main id="main" class="wrap wide">
<div class="section-head"><div><h2>Jobs</h2><p class="lede">Customer requests stay separate even when the same person writes again.</p></div></div>
<div class="table-wrap" role="region" aria-label="Jobs table" tabindex="0"><table><thead><tr><th scope="col">Customer and request</th><th scope="col">Job</th><th scope="col">Delivery</th><th scope="col">Received</th></tr></thead><tbody>${rows}</tbody></table></div>
</main>`, { noIndex: true });
}

function actionForm(action: string, csrf: string, label: string, className: string, extra = ''): string {
  return `<form method="post" action="${action}" class="inline-form"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}">${extra}<button class="button ${className}" type="submit">${escapeHtml(label)}</button></form>`;
}

export function renderJob(input: { business: PilotBusiness; job: any; csrfToken: string; message?: string }): string {
  const { job, csrfToken } = input;
  const id = encodeURIComponent(job.id);
  const base = `/staff/jobs/${id}`;
  const canReview = job.status === 'awaiting_review';
  const canClose = job.status === 'rejected' || (job.status === 'approved' && job.deliveries.some((d: any) => d.state === 'accepted' || d.state === 'failed'));
  const canAppointment = !['closed', 'rejected', 'migrated'].includes(job.status);
  const deliveryRows = job.deliveries.length === 0
    ? '<p class="muted">No reply has been queued. Delivery starts only after an explicit approval.</p>'
    : job.deliveries.map((delivery: any) => `<dl class="facts">
<dt>State</dt><dd><span class="pill status-${escapeHtml(delivery.state)}">${escapeHtml(statusLabel(delivery.state))}</span></dd>
<dt>Recipient</dt><dd>${escapeHtml(delivery.recipient)}</dd>
<dt>Subject</dt><dd>${escapeHtml(delivery.subject)}</dd>
<dt>Attempts</dt><dd>${escapeHtml(delivery.attemptCount)}</dd>
<dt>Provider reference</dt><dd>${escapeHtml(delivery.providerMessageId ?? 'Not recorded')}</dd>
<dt>Accepted</dt><dd>${escapeHtml(delivery.acceptedAt ?? 'Not yet')}</dd>
<dt>Last outcome</dt><dd>${escapeHtml(delivery.lastErrorCode ?? 'None')}</dd>
</dl>${delivery.state === 'uncertain' ? `<form method="post" action="${base}/delivery/${encodeURIComponent(delivery.id)}/resolve" class="stack-form">
<input type="hidden" name="csrf" value="${escapeHtml(csrfToken)}">
<label for="delivery-decision">Reconciliation decision</label>
<select id="delivery-decision" name="decision"><option value="accepted">I checked: it was accepted</option><option value="failed">I checked: it was not accepted</option></select>
<label for="delivery-note">What did you check?</label>
<textarea id="delivery-note" name="note" rows="2" required maxlength="500"></textarea>
<button class="button secondary" type="submit">Record reconciliation</button></form>` : ''}`).join('<hr>');

  const appointmentRows = job.appointments.length === 0
    ? '<p class="muted">No appointment recorded.</p>'
    : `<ul class="plain-list">${job.appointments.map((a: any) => `<li><strong>${escapeHtml(a.starts_at)}</strong> to ${escapeHtml(a.ends_at)} · ${escapeHtml(statusLabel(a.status))}${a.note ? `<div class="micro">${escapeHtml(a.note)}</div>` : ''}</li>`).join('')}</ul>`;
  const appointmentForm = canAppointment ? `<details class="disclosure"><summary>Add an appointment</summary>
<form method="post" action="${base}/appointments" class="stack-form">
<input type="hidden" name="csrf" value="${escapeHtml(csrfToken)}">
<label for="startsAt">Starts (UTC)</label><input id="startsAt" name="startsAt" type="datetime-local" required>
<label for="endsAt">Ends (UTC)</label><input id="endsAt" name="endsAt" type="datetime-local" required>
<label for="appointment-note">Note (optional)</label><input id="appointment-note" name="note" maxlength="500">
<button class="button secondary" type="submit">Save appointment</button></form></details>` : '';

  const reviewActions = canReview ? `<section class="panel" aria-labelledby="decision-heading"><h2 id="decision-heading">Decision</h2>
<p class="lede">Approval queues the reply shown above. You can close the job after delivery is accepted or terminally failed. Rejecting queues nothing.</p>
<div class="action-row">${actionForm(`${base}/approve`, csrfToken, 'Approve and queue reply', 'primary')}</div>
<form method="post" action="${base}/reject" class="stack-form">
<input type="hidden" name="csrf" value="${escapeHtml(csrfToken)}">
<label for="reject-reason">Reason for rejecting</label>
<textarea id="reject-reason" name="reason" rows="2" required maxlength="1000"></textarea>
<button class="button danger" type="submit">Reject request</button>
</form></section>` : '';
  const closeAction = canClose ? `<section class="panel"><h2>Close job</h2>
<form method="post" action="${base}/close" class="stack-form">
<input type="hidden" name="csrf" value="${escapeHtml(csrfToken)}">
<label for="close-reason">Closing note</label>
<textarea id="close-reason" name="reason" rows="2" required maxlength="1000"></textarea>
<button class="button secondary" type="submit">Close job</button></form></section>` : '';

  const events = job.events.map((event: any) => `<li><div><strong>${escapeHtml(event.action)}</strong><div class="micro">${escapeHtml(event.actor)} · <time datetime="${escapeHtml(event.created_at)}">${escapeHtml(event.created_at)}</time></div></div><code>${escapeHtml(JSON.stringify(event.details))}</code></li>`).join('');
  return layout(`Job · ${job.contact.name}`, `<header class="staff-bar"><div class="wrap wide staff-bar-inner"><div><p class="eyebrow"><a href="/staff/jobs">Enquiry inbox</a></p><h1>${escapeHtml(job.contact.name)}</h1></div><form method="post" action="/staff/logout"><input type="hidden" name="csrf" value="${escapeHtml(csrfToken)}"><button class="button quiet" type="submit">Sign out</button></form></div></header>
<main id="main" class="wrap wide">
${input.message ? `<div class="notice" role="status">${escapeHtml(input.message)}</div>` : ''}
<div class="detail-head"><div><p class="eyebrow">${escapeHtml(job.title)}</p><p class="job-ref">Request ${escapeHtml(job.requestId)}</p></div><span class="pill status-${escapeHtml(job.status)}">${escapeHtml(statusLabel(job.status))}</span></div>
${job.status === 'migrated' ? '<div class="notice"><strong>Read-only archive.</strong> This job was imported from v1. No reply can be approved or sent from this record.</div>' : ''}
<div class="detail-grid">
<section class="card">
<h2>Customer request</h2>
<dl class="facts">
<dt>Name</dt><dd>${escapeHtml(job.contact.name)}</dd>
<dt>Email</dt><dd>${escapeHtml(job.contact.email)}</dd>
<dt>Phone</dt><dd>${escapeHtml(job.contact.phone)}</dd>
<dt>Reply by</dt><dd>${escapeHtml(job.contactPreference || 'Not stated')}</dd>
<dt>Received</dt><dd>${escapeHtml(job.createdAt)}</dd>
</dl>
<h3>Message</h3><p class="message-text">${escapeHtml(job.message)}</p>
${job.appointmentPreference ? `<h3>Appointment preference</h3><p>${escapeHtml(job.appointmentPreference)}</p>` : ''}
</section>
<section class="card">
<h2>Draft reply</h2>
<dl class="facts"><dt>To</dt><dd>${escapeHtml(job.draft.recipient)}</dd><dt>Subject</dt><dd>${escapeHtml(job.draft.subject)}</dd></dl>
<pre class="draft" tabindex="0">${escapeHtml(job.draft.body)}</pre>
</section>
</div>
${reviewActions}
<div class="detail-grid">
<section class="panel"><h2>Delivery</h2>${deliveryRows}</section>
<section class="panel"><h2>Appointments</h2>${appointmentRows}${appointmentForm}</section>
</div>
${closeAction}
<section class="panel"><h2>Audit trail</h2><ol class="audit-list">${events || '<li>No events.</li>'}</ol></section>
</main>`, { noIndex: true });
}

export function renderSimple(title: string, message: string): string {
  return layout(title, `<main id="main" class="wrap narrow"><div class="card"><p class="eyebrow">Intake Relay</p><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p><p><a href="/">Return to the form</a></p></div></main>`, { noIndex: true });
}

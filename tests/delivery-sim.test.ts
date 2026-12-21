import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createDeliverySimulator} from '../src/adapters/delivery_sim.ts';

const job = {outbox_id: 'out_1', intake_id: 'int_1', attempt: 1, destination: 'simulator', mode: 'test', payload: {reply: 'We received your enquiry.'}};

test('send returns success and handles retries', (t) => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());

    const sim1 = createDeliverySimulator(db);
    assert.equal(sim1(job), 'success');

    const sim2 = createDeliverySimulator(db);
    assert.equal(sim2({...job,attempt:2}), 'success');

    const rows = db.prepare('SELECT intake_id, reply FROM simulator_inbox').all() as any[];
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].intake_id, 'int_1');
    assert.strictEqual(rows[0].reply, 'We received your enquiry.');
});

test('idempotency on same outbox_id with different reply', (t) => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());

    const sim = createDeliverySimulator(db);
    assert.equal(sim(job), 'success');

    const job2 = {...job, payload: {reply: 'Different reply'}};
    assert.equal(sim(job2), 'fatal');

    const rows = db.prepare('SELECT intake_id, reply FROM simulator_inbox').all() as any[];
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].reply, 'We received your enquiry.');
});

test('invalid jobs return fatal', (t) => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());

    const invalidJobs = [
        {destination: 'mail'},
        {mode: 'live'},
        {outbox_id: ''},
        {intake_id: ''},
        {payload: {}},
        {payload: {reply: 'x'.repeat(6001)}},
        {payload: undefined},
        {payload: {reply: ''}}
    ];

    for (const j of invalidJobs) {
        const sim = createDeliverySimulator(db);
        assert.equal(sim({...job, ...j}), 'fatal');
    }

    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM simulator_inbox').get() as any).n, 0);
});

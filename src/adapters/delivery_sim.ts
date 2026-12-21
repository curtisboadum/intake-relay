import type {DatabaseSync} from 'node:sqlite';
export function createDeliverySimulator(db:DatabaseSync): (job:any) => 'success'|'fatal' {
    db.exec('CREATE TABLE IF NOT EXISTS simulator_inbox(outbox_id TEXT PRIMARY KEY, intake_id TEXT NOT NULL, reply TEXT NOT NULL, received_at TEXT NOT NULL)');
    const insert = db.prepare('INSERT INTO simulator_inbox (outbox_id,intake_id,reply,received_at) VALUES (?,?,?,?) ON CONFLICT(outbox_id) DO NOTHING');
    const select = db.prepare('SELECT intake_id, reply FROM simulator_inbox WHERE outbox_id=?');
    return function(job:any): 'success'|'fatal' {
        if (!job || job.mode !== 'test' || job.destination !== 'simulator') return 'fatal';
        if (typeof job.intake_id !== 'string' || job.intake_id === '') return 'fatal';
        if (typeof job.outbox_id !== 'string' || job.outbox_id === '') return 'fatal';
        const reply = job.payload?.reply;
        if (typeof reply !== 'string' || reply === '' || reply.length > 6000) return 'fatal';
        insert.run(job.outbox_id, job.intake_id, reply, new Date().toISOString());
        const row = select.get(job.outbox_id) as any;
        if (!row) return 'fatal';
        if (row.intake_id === job.intake_id && row.reply === job.payload.reply) return 'success';
        return 'fatal';
    };
}
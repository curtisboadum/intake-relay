import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateBusiness } from '../src/business.ts';

// Synthetic admin configuration examples. No real business or mailbox.
function readConfig(name: 'alder-pine' | 'north-studio'): unknown {
  return JSON.parse(readFileSync(new URL(`../config/${name}.json`, import.meta.url), 'utf8'));
}

function base(): any {
  return {
    id: 'alder-pine',
    name: 'Alder & Pine Home Services',
    from: 'desk@alder.example.test',
    subject: "We've received your enquiry",
    services: {
      boiler_repair: { label: 'Boiler repair', queue: 'service', review: false },
      water_heater_quote: { label: 'Water heater quote', queue: 'quotes', review: true },
      general: { label: 'General enquiry', queue: 'general', review: false },
      plumbing: { label: 'Plumbing', queue: 'service', review: false },
    },
    dedupeWindowMinutes: 30,
  };
}

function rejects(change: (profile: any) => void, pattern: RegExp): void {
  const profile = base();
  change(profile);
  assert.throws(() => validateBusiness(profile), pattern);
}

describe('valid profiles', () => {
  test('returns a deep frozen clone instead of the caller object', () => {
    const input = base();
    const result = validateBusiness(input);

    assert.deepEqual(result, input);
    assert.notEqual(result, input);
    assert.notEqual(result.services, input.services);
    assert.notEqual(result.services.boiler_repair, input.services.boiler_repair);

    assert.equal(Object.isFrozen(result), true);
    assert.equal(Object.isFrozen(result.services), true);
    for (const service of Object.values(result.services)) {
      assert.equal(Object.isFrozen(service), true);
    }

    input.name = 'Changed after validation';
    input.services.boiler_repair.label = 'Changed after validation';
    assert.equal(result.name, 'Alder & Pine Home Services');
    assert.equal(result.services.boiler_repair.label, 'Boiler repair');

    assert.throws(() => {
      (result as any).name = 'changed';
    }, TypeError);
    assert.throws(() => {
      result.services.boiler_repair.review = true;
    }, TypeError);
  });

  test('accepts boundary values for sizes and the dedupe window', () => {
    const profile = base();
    profile.id = 'a'.repeat(40);
    profile.name = 'A'.repeat(80);
    profile.subject = 'S'.repeat(120);
    profile.services.plumbing.label = 'L'.repeat(60);
    profile.services.plumbing.queue = 'q'.repeat(40);
    profile.dedupeWindowMinutes = 1440;

    assert.equal(validateBusiness(profile).dedupeWindowMinutes, 1440);
    profile.dedupeWindowMinutes = 1;
    assert.equal(validateBusiness(profile).dedupeWindowMinutes, 1);
  });

  test('accepts the Alder & Pine example and covers the existing service types', () => {
    const profile = validateBusiness(readConfig('alder-pine'));

    assert.equal(profile.id, 'alder-pine');
    assert.equal(profile.name, 'Alder & Pine Home Services');
    assert.equal(profile.from, 'desk@alder.example.test');
    assert.equal(profile.subject, "We've received your enquiry");

    // The existing relay service types are declared in src/score.ts.
    const existing = [
      'water_heater_quote',
      'drain_unblocking',
      'boiler_repair',
      'heating_repair',
      'leak_repair',
    ];
    for (const service of existing) assert.ok(service in profile.services, service);
    assert.ok('general' in profile.services);
    assert.ok('plumbing' in profile.services);
    assert.equal(profile.services.water_heater_quote.review, true);
  });

  test('accepts the North Studio example with its two new service types', () => {
    const profile = validateBusiness(readConfig('north-studio'));

    assert.equal(profile.id, 'north-studio');
    assert.equal(profile.name, 'North Studio');
    assert.deepEqual(Object.keys(profile.services).sort(), ['portrait_session', 'print_quote']);
    assert.equal(profile.services.print_quote.review, true);
    assert.equal(profile.services.portrait_session.review, false);
  });
});

describe('closed fields', () => {
  test('rejects a top-level recipient', () => {
    rejects((profile) => {
      profile.recipient = 'owner@alder.example.test';
    }, /unsupported field.*recipient/);
  });

  test('rejects top-level credentials and transport settings', () => {
    rejects((profile) => {
      profile.smtpPassword = 'not-a-secret';
    }, /unsupported field.*smtpPassword/);
    rejects((profile) => {
      profile.transport = 'smtp';
    }, /unsupported field.*transport/);
  });

  test('rejects service-level recipients and credentials', () => {
    rejects((profile) => {
      profile.services.boiler_repair.email = 'owner@alder.example.test';
    }, /unsupported field.*email/);
    rejects((profile) => {
      profile.services.boiler_repair.password = 'not-a-secret';
    }, /unsupported field.*password/);
  });

  test('rejects missing top-level and service fields', () => {
    rejects((profile) => {
      delete profile.subject;
    }, /missing subject/);
    rejects((profile) => {
      delete profile.services.boiler_repair.review;
    }, /missing review/);
  });
});

describe('plain JSON values only', () => {
  test('rejects non-object roots', () => {
    for (const raw of [null, undefined, [], 'profile', 42, true]) {
      assert.throws(() => validateBusiness(raw), /plain object/);
    }
  });

  test('rejects class instances, dates and maps', () => {
    class Profile {}
    for (const raw of [new Profile(), new Date(), new Map(), new Set()]) {
      assert.throws(() => validateBusiness(raw), /plain object/);
    }
  });

  test('rejects accessor properties', () => {
    const profile = base();
    Object.defineProperty(profile, 'name', { enumerable: true, get: () => 'Alder' });
    assert.throws(() => validateBusiness(profile), /data property/);
  });

  test('rejects symbol keys', () => {
    const profile = base();
    profile[Symbol('hidden')] = 'value';
    assert.throws(() => validateBusiness(profile), /symbol/);
  });

  test('rejects non-enumerable properties', () => {
    const profile = base();
    Object.defineProperty(profile, 'hidden', { value: 'value', enumerable: false });
    assert.throws(() => validateBusiness(profile), /enumerable/);
  });

  test('rejects non-plain service values', () => {
    rejects((profile) => {
      profile.services.boiler_repair = () => 'service';
    }, /plain object/);
    rejects((profile) => {
      profile.services.boiler_repair = ['Boiler repair', 'service', false];
    }, /plain object/);
    rejects((profile) => {
      profile.services = [];
    }, /plain object/);
  });

  test('rejects prototype keys without polluting Object.prototype', () => {
    const polluted = JSON.parse(
      `{"__proto__":{"polluted":true},${JSON.stringify(base()).slice(1)}`,
    );
    assert.throws(() => validateBusiness(polluted), /prototype key/);

    rejects((profile) => {
      profile.constructor = {};
    }, /prototype key/);
    rejects((profile) => {
      profile.prototype = {};
    }, /prototype key/);
    rejects((profile) => {
      profile.services = JSON.parse(
        '{"__proto__":{"label":"X","queue":"x","review":false}}',
      );
    }, /prototype key/);

    assert.equal(({} as any).polluted, undefined);
  });
});

describe('identity fields', () => {
  test('rejects ids that are not lowercase kebab-case', () => {
    for (const id of [
      '',
      'Alder-Pine',
      'alder_pine',
      'alder pine',
      'alder--pine',
      '-alder',
      'alder-',
      'alder/pine',
      'äl-der',
      'a'.repeat(41),
    ]) {
      rejects((profile) => {
        profile.id = id;
      }, /id/);
    }
  });

  test('rejects blank, padded, oversized or unsafe names', () => {
    for (const name of ['', '   ', ' Alder', 'Alder ', 'A'.repeat(81), 'Alder\nPine', 'Alder <b>Pine</b>']) {
      rejects((profile) => {
        profile.name = name;
      }, /name/);
    }
  });

  test('rejects blank, padded, oversized or unsafe subjects', () => {
    for (const subject of [
      '',
      '  ',
      ' Subject',
      'Subject ',
      'S'.repeat(121),
      'Hello\nworld',
      'Hello <script>alert(1)</script>',
    ]) {
      rejects((profile) => {
        profile.subject = subject;
      }, /subject/);
    }
  });

  test('rejects sender mailboxes that are invalid or unsafe', () => {
    for (const from of [
      '',
      'desk',
      'desk@',
      '@alder.example.test',
      'desk@@alder.example.test',
      'desk@alder',
      'desk@.example.test',
      'desk@alder..test',
      'desk@-alder.test',
      'desk@alder-.test',
      'de sk@alder.test',
      'desk@alder.test.',
      '<desk@alder.test>',
      'Desk <desk@alder.test>',
      'desk@alder.example.test\r\nBcc: victim@example.test',
      `${'a'.repeat(65)}@alder.example.test`,
      `desk@${'b'.repeat(64)}.test`,
      `${'a'.repeat(64)}@${`${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(63)}.test`}`,
    ]) {
      rejects((profile) => {
        profile.from = from;
      }, /from/);
    }
  });

  test('does not echo injected header values in the error', () => {
    const profile = base();
    profile.subject = 'Hello\r\nBcc: victim@example.test';
    assert.throws(
      () => validateBusiness(profile),
      (error: Error) => {
        assert.match(error.message, /control/);
        assert.doesNotMatch(error.message, /victim/);
        return true;
      },
    );
  });
});

describe('services', () => {
  test('rejects an empty or oversized service map', () => {
    rejects((profile) => {
      profile.services = {};
    }, /at least one service/);

    const many: any = {};
    for (let index = 0; index < 51; index += 1) {
      many[`service_${index}`] = { label: `Service ${index}`, queue: 'service', review: false };
    }
    rejects((profile) => {
      profile.services = many;
    }, /at most 50 services/);
  });

  test('rejects service keys that are not snake_case', () => {
    for (const key of [
      'Boiler-Repair',
      'boiler repair',
      'boiler__repair',
      '_boiler',
      'boiler_',
      'boiler.repair',
      'boiler/repair',
      '1boiler',
      'constructor',
      'b'.repeat(41),
    ]) {
      rejects((profile) => {
        profile.services = { [key]: { label: 'Service', queue: 'service', review: false } };
      }, /snake_case|prototype key/);
    }
  });

  test('rejects queues that are not snake_case or look like paths', () => {
    for (const queue of [
      '',
      'Service',
      'service queue',
      'service-queue',
      '../service',
      'service/1',
      '_service',
      'service__queue',
      'service.',
      'q'.repeat(41),
    ]) {
      rejects((profile) => {
        profile.services.boiler_repair.queue = queue;
      }, /queue/);
    }
  });

  test('rejects blank, oversized or unsafe labels', () => {
    for (const label of ['', '  ', ' Boiler', 'Boiler ', 'L'.repeat(61), 'Boiler\nrepair', 'Boiler <b>repair</b>']) {
      rejects((profile) => {
        profile.services.boiler_repair.label = label;
      }, /label/);
    }
  });

  test('rejects a non-boolean review flag', () => {
    for (const review of ['yes', 1, null, undefined]) {
      rejects((profile) => {
        profile.services.boiler_repair.review = review;
      }, /review/);
    }
  });

  test('requires review for pricing services', () => {
    rejects((profile) => {
      profile.services.water_heater_quote.review = false;
    }, /review must be true/);
    rejects((profile) => {
      profile.services.print_quote = { label: 'Print quote', queue: 'quotes', review: false };
    }, /review must be true/);
    rejects((profile) => {
      profile.services.estimate_request = {
        label: 'Estimate request',
        queue: 'quotes',
        review: false,
      };
    }, /review must be true/);
    rejects((profile) => {
      profile.services.consultation = {
        label: 'Pricing question',
        queue: 'general',
        review: false,
      };
    }, /review must be true/);
  });
});

describe('dedupe window', () => {
  test('rejects non-integers and out-of-range values', () => {
    for (const value of [0, 1441, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '30', true, null]) {
      rejects((profile) => {
        profile.dedupeWindowMinutes = value;
      }, /dedupeWindowMinutes/);
    }
  });
});

describe('all control characters', () => {
  test('rejects controls, separators and zero-width characters', () => {
    const unsafe = [
      '\n',
      '\r',
      '\t',
      '\0',
      '\x1f',
      '\x7f',
      '\x85',
      '\u2028',
      '\u2029',
      '\u200b',
      '\ufeff',
    ];
    for (const character of unsafe) {
      rejects((profile) => {
        profile.subject = `Hello${character}world`;
      }, /control/);
      rejects((profile) => {
        profile.services.boiler_repair.label = `Boiler${character}repair`;
      }, /control/);
    }
  });
});

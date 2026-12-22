export interface ScoreOptions {
    // Trusted admin configuration (a validated business profile's service
    // ids). Never read from the enquiry payload or any other form field.
    services?: readonly string[];
}

const DEFAULT_SERVICES: readonly string[] = [
    'water_heater_quote',
    'drain_unblocking',
    'boiler_repair',
    'heating_repair',
    'leak_repair',
];

export function scoreIntake(payload:Record<string,any>, options: ScoreOptions = {}) {
    const hasPhone = typeof payload.phone === 'string' && payload.phone.trim() !== '';
    const hasEmail = typeof payload.email === 'string' && payload.email.trim() !== '';

    if (!hasPhone && !hasEmail || payload.consent !== true) {
        return { score:0, label:'UNQUALIFIED', breakdown:{deterministic:true,factors:{service:0,urgency:0,contacts:0,budget:0,source:0,consent:0}}};
    }

    const services = Array.isArray(options.services) ? options.services : DEFAULT_SERVICES;
    const serviceType = payload.service_type;
    const budgetRegex = /GBP\s*\d+|\£\s*\d+/i;
    const factors = {
        service: typeof serviceType === 'string' && services.includes(serviceType) ? 35 : 0,
        urgency: ['high','urgent','emergency'].includes(payload.urgency) ? 20 : 0,
        contacts: (hasPhone && hasEmail) ? 15 : 8,
        budget: budgetRegex.test(payload.message) ? 10 : 0,
        source: ['website_form','partner_webhook'].includes(payload.source) ? 5 : 0,
        consent: 15
    };

    const score = Object.values(factors).reduce((sum, val) => sum + val, 0);
    let label: string;
    if (factors.service === 0) {
        label = 'NEEDS_REVIEW';
    } else if (score >= 75) {
        label = 'HIGH_INTENT';
    } else if (score >= 50) {
        label = 'NURTURE';
    } else {
        label = 'NEEDS_REVIEW';
    }

    return { score, label, breakdown:{deterministic:true,factors}};
}

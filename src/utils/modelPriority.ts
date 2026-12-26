import type { ModelPriorities } from '../types/account';

const MAX_MODEL_PRIORITY_KEY_LEN = 128;
const MAX_MODEL_PRIORITY_ENTRIES = 256;

const MODEL_PRIORITY_KEY_REGEX = /^[a-z0-9][a-z0-9._/:@-]{0,127}$/;

function isValidPriorityNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 100;
}

function normalizeModelPriorityKey(rawKey: string): string {
    return rawKey.trim().toLowerCase();
}

function isValidModelPriorityKey(rawKey: string): boolean {
    const key = normalizeModelPriorityKey(rawKey);
    if (!key || key.length > MAX_MODEL_PRIORITY_KEY_LEN) {
        return false;
    }
    if (key.includes('..') || key.endsWith('/')) {
        return false;
    }
    return MODEL_PRIORITY_KEY_REGEX.test(key);
}

export function normalizeModelPrioritiesPayload(
    modelPriorities: ModelPriorities,
    invalidPriorityMessage: string,
    invalidKeyMessage: (key: string) => string
): Record<string, number> {
    const normalized: Record<string, number> = {};
    const entries = Object.entries(modelPriorities);
    if (entries.length > MAX_MODEL_PRIORITY_ENTRIES) {
        throw new Error(invalidKeyMessage(`>${MAX_MODEL_PRIORITY_ENTRIES}`));
    }
    for (const [rawKey, val] of entries) {
        if (val === undefined || val === null) {
            continue;
        }
        const key = normalizeModelPriorityKey(rawKey);
        if (!isValidModelPriorityKey(key)) {
            throw new Error(invalidKeyMessage(rawKey));
        }
        if (!isValidPriorityNumber(val)) {
            throw new Error(invalidPriorityMessage);
        }
        if (Object.prototype.hasOwnProperty.call(normalized, key)) {
            throw new Error(invalidKeyMessage(rawKey));
        }
        normalized[key] = val;
    }
    return normalized;
}

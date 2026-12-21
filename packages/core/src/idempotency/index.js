/**
 * Idempotency key handling for Issue #249
 * - Request fingerprinting
 * - In-flight detection
 * - 24-hour expiration
 */
import { createHash } from 'node:crypto';
/**
 * Generate idempotency fingerprint from request.
 * Uses SHA-256 hash of: method + path + sorted JSON body
 */
export function generateFingerprint(options) {
    const { method, path, body } = options;
    // Sort object keys recursively for deterministic JSON
    const sortedBody = sortKeys(body);
    const bodyJson = JSON.stringify(sortedBody);
    const input = `${method.toUpperCase()}:${path}:${bodyJson}`;
    return createHash('sha256').update(input, 'utf8').digest('hex');
}
/**
 * Recursively sort object keys for deterministic serialization
 */
function sortKeys(obj) {
    if (obj === null || typeof obj !== 'object') {
        return obj;
    }
    if (Array.isArray(obj)) {
        return obj.map(sortKeys);
    }
    const sorted = {};
    const keys = Object.keys(obj).sort();
    for (const key of keys) {
        sorted[key] = sortKeys(obj[key]);
    }
    return sorted;
}
/**
 * Calculate expiration time (24 hours from now)
 */
export function calculateExpiration(now = new Date()) {
    return new Date(now.getTime() + 24 * 60 * 60 * 1000);
}
/**
 * Check if a key is expired
 */
export function isExpired(expiresAt, now = new Date()) {
    return expiresAt <= now;
}
//# sourceMappingURL=index.js.map
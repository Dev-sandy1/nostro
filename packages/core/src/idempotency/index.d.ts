/**
 * Idempotency key handling for Issue #249
 * - Request fingerprinting
 * - In-flight detection
 * - 24-hour expiration
 */
export interface IdempotencyOptions {
    /** HTTP method */
    method: string;
    /** Request path */
    path: string;
    /** Request body (already parsed) */
    body: unknown;
    /** Tenant ID for scoping */
    tenantId: string;
}
/**
 * Generate idempotency fingerprint from request.
 * Uses SHA-256 hash of: method + path + sorted JSON body
 */
export declare function generateFingerprint(options: IdempotencyOptions): string;
/**
 * Calculate expiration time (24 hours from now)
 */
export declare function calculateExpiration(now?: Date): Date;
/**
 * Check if a key is expired
 */
export declare function isExpired(expiresAt: Date, now?: Date): boolean;
//# sourceMappingURL=index.d.ts.map
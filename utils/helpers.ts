import { CombinedOrder, OrderDiff, TeslaTokens } from "../types";

// --- PKCE Helpers ---

function base64urlencode(buffer: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(buffer)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

export function generateCodeVerifier(): string {
  const randomBytes = new Uint8Array(32);
  crypto.getRandomValues(randomBytes);
  return base64urlencode(randomBytes.buffer);
}

export async function generateCodeChallenge(verifier: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(verifier);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return base64urlencode(digest);
}

// --- Token Helpers ---

export function isTokenValid(tokens: TeslaTokens, now = Date.now()): boolean {
    // Fleet access tokens may be opaque. Use Tesla's reported lifetime instead.
    return typeof tokens.access_token === 'string' && tokens.access_token.length > 0
      && Number.isFinite(tokens.expires_at) && tokens.expires_at > now + 60_000;
}

// --- Comparison Helpers ---

function isObject(obj: any): obj is object {
    return obj !== null && typeof obj === 'object' && !Array.isArray(obj);
}

// Helper to compare arrays. Using JSON.stringify is a pragmatic choice for this app's data.
// It's fast and handles nested structures, but is sensitive to property order in objects.
const areArraysEqual = (a: any[], b: any[]): boolean => {
    if (a.length !== b.length) {
        return false;
    }
    // This is a quick way to compare arrays of primitives or simple objects.
    // It will consider arrays with same elements but different order as different.
    return JSON.stringify(a) === JSON.stringify(b);
};

export function compareObjects(oldObj: any, newObj: any, path: string = '', diffs: OrderDiff = {}): OrderDiff {
    const a = oldObj || {};
    const b = newObj || {};

    const allKeys = new Set([...Object.keys(a), ...Object.keys(b)]);

    for (const key of allKeys) {
        const currentPath = path ? `${path}.${key}` : key;
        const oldVal = a[key];
        const newVal = b[key];

        if (Object.is(oldVal, newVal)) {
            continue; // Values are strictly equal, no change.
        }

        if (isObject(oldVal) && isObject(newVal)) {
            compareObjects(oldVal, newVal, currentPath, diffs);
        } else if (Array.isArray(oldVal) && Array.isArray(newVal)) {
            if (!areArraysEqual(oldVal, newVal)) {
                diffs[currentPath] = { old: oldVal, new: newVal };
            }
        } else {
            // This covers primitives, nulls, undefined, and type mismatches (e.g., object vs. array).
            // The Object.is check at the top has already filtered out identical values, so if we're here, it's a difference.
            diffs[currentPath] = { old: oldVal, new: newVal };
        }
    }
    return diffs;
}

export function compareOrders(oldOrders: CombinedOrder[], newOrders: CombinedOrder[]): Record<string, OrderDiff> {
    const allDiffs: Record<string, OrderDiff> = {};
    const newOrdersMap = new Map(newOrders.map(o => [o.order.referenceNumber, o]));

    for (const oldOrder of oldOrders) {
        const rn = oldOrder.order.referenceNumber;
        const newOrder = newOrdersMap.get(rn);
        if (newOrder) {
            const orderDiffs = compareObjects(oldOrder, newOrder);
            if(Object.keys(orderDiffs).length > 0) {
                allDiffs[rn] = orderDiffs;
            }
        }
    }
    return allDiffs;
}

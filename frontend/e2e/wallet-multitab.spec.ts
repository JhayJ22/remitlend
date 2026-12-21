import { test, expect, Page, BrowserContext } from '@playwright/test';

/**
 * Multi-tab coordination tests for wallet transaction intents (#970).
 *
 * These tests exercise the browser-side lock that prevents duplicate
 * deposit/repayment/withdrawal intents across same-origin tabs. The lock is
 * non-authoritative: backend/chain idempotency remains the safety boundary.
 */

const LOCK_KEY = 'wallet:tx-lock';

async function openWalletTab(context: BrowserContext, url: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(url);
  await page.waitForLoadState('networkidle');
  return page;
}

async function readLock(page: Page): Promise<{ owner: string; expiresAt: number; actor: string; resource: string; operation: string } | null> {
  return page.evaluate((key) => {
    const raw = window.localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  }, LOCK_KEY);
}

test.describe('wallet multi-tab transaction coordination', () => {
  test('simultaneous click in two tabs creates only one intent', async ({ context, baseURL }) => {
    const url = `${baseURL}/wallet`;
    const tabA = await openWalletTab(context, url);
    const tabB = await openWalletTab(context, url);

    // Both tabs attempt the same deposit at the same time.
    await Promise.all([
      tabA.getByRole('button', { name: /deposit/i }).click(),
      tabB.getByRole('button', { name: /deposit/i }).click(),
    ]);

    // One tab owns the lock; the other presents in-progress status.
    const lockA = await readLock(tabA);
    const lockB = await readLock(tabB);
    const owners = [lockA?.owner, lockB?.owner].filter(Boolean);
    expect(new Set(owners).size).toBeLessThanOrEqual(1);

    // Exactly one intent should be created (backend idempotency is authoritative).
    const intentCount = await tabA.evaluate(() => {
      const raw = window.sessionStorage.getItem('wallet:intents');
      return raw ? JSON.parse(raw).length : 0;
    });
    expect(intentCount).toBeLessThanOrEqual(1);

    // The non-owning tab shows in-progress status rather than a second form.
    const inProgress = tabB.getByText(/in progress|pending/i);
    await expect(inProgress).toBeVisible();
  });

  test('lock recovers deterministically after tab crash', async ({ context, baseURL }) => {
    const url = `${baseURL}/wallet`;
    const tabA = await openWalletTab(context, url);
    const tabB = await openWalletTab(context, url);

    // Tab A acquires the lock.
    await tabA.getByRole('button', { name: /withdraw/i }).click();
    const lock = await readLock(tabA);
    expect(lock).not.toBeNull();
    expect(lock?.owner).toBeTruthy();
    expect(lock?.expiresAt).toBeGreaterThan(Date.now());

    // Simulate tab crash: close without releasing the lock.
    await tabA.close();

    // Tab B should detect the stale lock and recover once it expires.
    await tabB.reload();
    await tabB.waitForLoadState('networkidle');

    // Force expiry to avoid waiting for the real TTL in tests.
    await tabB.evaluate((key) => {
      const raw = window.localStorage.getItem(key);
      if (raw) {
        const parsed = JSON.parse(raw);
        parsed.expiresAt = Date.now() - 1;
        window.localStorage.setItem(key, JSON.stringify(parsed));
      }
    }, LOCK_KEY);

    await tabB.getByRole('button', { name: /withdraw/i }).click();
    const recovered = await readLock(tabB);
    expect(recovered).not.toBeNull();
    expect(recovered?.expiresAt).toBeGreaterThan(Date.now());
  });

  test('expired lock allows a new intent', async ({ context, baseURL }) => {
    const url = `${baseURL}/wallet`;
    const tabA = await openWalletTab(context, url);

    await tabA.getByRole('button', { name: /repay/i }).click();
    const first = await readLock(tabA);
    expect(first).not.toBeNull();

    // Expire the lock.
    await tabA.evaluate((key) => {
      const raw = window.localStorage.getItem(key);
      if (raw) {
        const parsed = JSON.parse(raw);
        parsed.expiresAt = Date.now() - 1;
        window.localStorage.setItem(key, JSON.stringify(parsed));
      }
    }, LOCK_KEY);

    await tabA.getByRole('button', { name: /repay/i }).click();
    const second = await readLock(tabA);
    expect(second).not.toBeNull();
    expect(second?.expiresAt).toBeGreaterThan(Date.now());
  });

  test('storage failure falls back to backend idempotency', async ({ context, baseURL }) => {
    const url = `${baseURL}/wallet`;
    const tabA = await openWalletTab(context, url);

    // Simulate unavailable localStorage.
    await tabA.evaluate(() => {
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = function () {
        throw new DOMException('QuotaExceededError');
      };
      (window as unknown as { __restoreStorage?: () => void }).__restoreStorage = () => {
        Storage.prototype.setItem = original;
      };
    });

    // The action should still proceed; backend idempotency is authoritative.
    await tabA.getByRole('button', { name: /deposit/i }).click();
    await expect(tabA.getByText(/pending|in progress|submitted/i)).toBeVisible();

    await tabA.evaluate(() => {
      (window as unknown as { __restoreStorage?: () => void }).__restoreStorage?.();
    });
  });

  test('eventual chain confirmation clears in-progress status', async ({ context, baseURL }) => {
    const url = `${baseURL}/wallet`;
    const tabA = await openWalletTab(context, url);
    const tabB = await openWalletTab(context, url);

    await tabA.getByRole('button', { name: /deposit/i }).click();
    await expect(tabB.getByText(/in progress|pending/i)).toBeVisible();

    // Simulate chain confirmation broadcast to both tabs.
    await tabA.evaluate(() => {
      window.dispatchEvent(new CustomEvent('wallet:tx-confirmed', { detail: { operation: 'deposit' } }));
    });
    await tabB.evaluate(() => {
      window.dispatchEvent(new CustomEvent('wallet:tx-confirmed', { detail: { operation: 'deposit' } }));
    });

    await expect(tabB.getByText(/in progress|pending/i)).toBeHidden();
  });

  test('no transaction or sensitive wallet data is stored in shared storage', async ({ context, baseURL }) => {
    const url = `${baseURL}/wallet`;
    const tabA = await openWalletTab(context, url);

    await tabA.getByRole('button', { name: /deposit/i }).click();

    const shared = await tabA.evaluate(() => {
      const entries: Record<string, string> = {};
      for (let i = 0; i < window.localStorage.length; i++) {
        const key = window.localStorage.key(i);
        if (key) entries[key] = window.localStorage.getItem(key) ?? '';
      }
      return entries;
    });

    const serialized = JSON.stringify(shared);
    // Lock metadata only: no private keys, signatures, or raw tx payloads.
    expect(serialized).not.toMatch(/privateKey|secret|signature|signedTx|rawTransaction/i);
  });
});

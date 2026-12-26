import assert from 'node:assert/strict';
import test from 'node:test';
import { TabWriteLease } from '../../claudeville/src/application/TabWriteLease.js';

test('a tab can renew its lease until another tab takes over after expiry', () => {
    const rows = new Map();
    const storage = {
        getItem: key => rows.get(key),
        setItem: (key, value) => rows.set(key, value),
        removeItem: key => rows.delete(key),
    };
    let now = 100;
    const messages = [];
    const options = {
        key: 'writer',
        ttlMs: 10,
        getStorage: () => storage,
        now: () => now,
        channel: { postMessage: message => messages.push(message) },
    };
    const first = new TabWriteLease(options);
    const second = new TabWriteLease(options);

    storage.setItem('writer', '{truncated');
    const { acquired, token, expiresAt } = first.acquire();
    assert.equal(acquired, true);
    assert.equal(expiresAt, 110);
    assert.deepEqual(second.acquire(), { acquired: false, token, expiresAt });
    now = 105;
    assert.equal(first.renew(), true);
    assert.equal(second.release(), false);
    now = 114;
    assert.equal(second.acquire().acquired, false);
    now = 115;
    const takeover = second.acquire();
    assert.equal(takeover.acquired, true);
    assert.equal(first.renew(), false);
    assert.equal(first.release(), false);
    assert.equal(second.release(), true);
    assert.equal(rows.has('writer'), false);
    assert.deepEqual(messages, [
        { type: 'lease-acquired', token, expiresAt: 110 },
        { type: 'lease-renewed', token, expiresAt: 115 },
        { type: 'lease-acquired', token: takeover.token, expiresAt: 125 },
        { type: 'lease-released', token: takeover.token },
    ]);
});

test('unavailable storage allows application writers and blocks capture by default', () => {
    const getStorage = () => { throw new Error('Storage blocked'); };
    const options = { key: 'writer', ttlMs: 10, getStorage };
    const capture = new TabWriteLease(options);
    const writer = new TabWriteLease({ ...options, failOpen: true });
    assert.equal(capture.acquire().acquired, false);
    assert.equal(writer.acquire().acquired, true);
    assert.equal(writer.renew(), false);
    assert.equal(writer.release(), false);
});

test('a claim overwritten before confirmation is reported as lost', () => {
    let current = null;
    const lease = new TabWriteLease({
        key: 'writer',
        ttlMs: 10,
        getStorage: () => ({
            getItem: () => current,
            setItem: () => { current = JSON.stringify({ token: 'other', expiresAt: 110 }); },
        }),
        now: () => 100,
    });
    assert.equal(lease.acquire().acquired, false);
});

test('read-only ownership checks never acquire or renew a lease on a follower notification', () => {
    let now = 100;
    let raw = null;
    const storage = { getItem: () => raw, setItem: (_, value) => { raw = value; } };
    const options = { key: 'writer', ttlMs: 10, getStorage: () => storage, now: () => now, failOpen: true };
    const leader = new TabWriteLease(options);
    const follower = new TabWriteLease(options);
    assert.equal(follower.holds(), false);
    assert.equal(raw, null);
    leader.acquire();
    const initial = raw;
    now++;
    assert.equal(leader.holds(), true);
    assert.equal(follower.holds(), false);
    now = 110;
    assert.equal(leader.holds(), false);
    assert.equal(follower.holds(), false);
    assert.equal(raw, initial);
    assert.equal(follower.acquire().acquired, true);
    assert.equal(new TabWriteLease({ ...options, getStorage: () => null }).holds(), false);
});

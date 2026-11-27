import test from 'node:test';
import assert from 'node:assert/strict';
import { computeSheetPatch, applySheetPatch, isEmptyPatch } from './sheetPatch.js';

const rec = (id, extra = {}) => ({ id, email: `${id}@x.com`, ...extra });
const base = [rec('a'), rec('b'), rec('c'), rec('d')];

test('adding a record at the top sends only that record', () => {
    const next = [rec('new'), ...base];
    const patch = computeSheetPatch(base, next);
    assert.deepEqual(patch, { new: [rec('new')], changed: [], delete: [] });
    assert.deepEqual(applySheetPatch(base, patch), next);
});

test('editing a record sends only that record', () => {
    const next = base.map(r => r.id === 'c' ? { ...r, notes: 'edited' } : r);
    const patch = computeSheetPatch(base, next);
    assert.deepEqual(patch, { new: [], changed: [{ ...rec('c'), notes: 'edited' }], delete: [] });
    assert.deepEqual(applySheetPatch(base, patch), next);
});

test('deleting records sends only their ids', () => {
    const next = base.filter(r => r.id !== 'b' && r.id !== 'd');
    const patch = computeSheetPatch(base, next);
    assert.deepEqual(patch, { new: [], changed: [], delete: ['b', 'd'] });
    assert.deepEqual(applySheetPatch(base, patch), next);
});

test('no change gives an empty patch', () => {
    assert.equal(isEmptyPatch(computeSheetPatch(base, base.map(r => ({ ...r })))), true);
});

test('falls back to a full upload when rows are reordered', () => {
    assert.equal(computeSheetPatch(base, [base[1], base[0], base[2], base[3]]), null);
});

test('falls back when a new row is not at the top', () => {
    assert.equal(computeSheetPatch(base, [base[0], rec('new'), base[1], base[2], base[3]]), null);
});

test('falls back on missing or duplicate ids', () => {
    assert.equal(computeSheetPatch(base, [{ email: 'no-id' }, ...base]), null);
    assert.equal(computeSheetPatch(base, [rec('a'), ...base]), null);
    assert.equal(computeSheetPatch([...base, rec('a')], base), null);
    assert.equal(computeSheetPatch(base, [{ id: '' }, ...base]), null);
});

test('a patch built on a stale copy never removes rows another device added', () => {
    // The server already has 'remote' that this device has not seen yet.
    const server = [rec('remote'), ...base];
    const next = [rec('mine'), ...base];
    const patch = computeSheetPatch(base, next);
    assert.deepEqual(applySheetPatch(server, patch), [rec('mine'), rec('remote'), ...base]);
});

test('random edits always reproduce the intended sheet exactly', () => {
    let seed = 7;
    const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    for (let round = 0; round < 500; round += 1) {
        const previous = Array.from({ length: 1 + Math.floor(random() * 30) }, (_, i) => rec(`r${round}-${i}`, { n: i }));
        let next = previous
            .filter(() => random() > 0.15)
            .map(r => (random() > 0.8 ? { ...r, n: r.n + 1000 } : r));
        const added = Array.from({ length: Math.floor(random() * 3) }, (_, i) => rec(`new${round}-${i}`));
        next = [...added, ...next];
        const patch = computeSheetPatch(previous, next);
        assert.ok(patch, 'expected a patch');
        assert.deepEqual(applySheetPatch(previous, patch), next);
    }
});

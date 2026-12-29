import test from 'node:test';
import assert from 'node:assert/strict';
import { installDelegateMethods } from '../../claudeville/src/presentation/character-mode/installDelegateMethods.js';

test('installDelegateMethods installs non-enumerable methods, preserves own overrides, supports super, and rejects collisions', () => {
    class Base {
        constructor(value) {
            this.value = value;
        }
        ownMethod() {
            return `own:${this.value}`;
        }
    }
    const delegateA = {
        ownMethod() { return 'overwritten'; },
        fromA() { return `a:${this.value}`; },
        skippedFn() { return 'skipped'; },
        notAFunction: 42,
    };
    const delegateB = {
        fromB() { return `b:${this.value}`; },
    };

    installDelegateMethods(Base.prototype, [
        { methods: delegateA, skip: ['skippedFn'] },
        delegateB,
    ]);

    class Child extends Base {
        fromA() {
            return `child(${super.fromA()})`;
        }
    }

    const base = new Base(7);
    assert.equal(base.ownMethod(), 'own:7');
    assert.equal(base.fromA(), 'a:7');
    assert.equal(base.fromB(), 'b:7');
    assert.equal(base.skippedFn, undefined);
    assert.equal(base.notAFunction, undefined);
    assert.equal(Object.keys(Base.prototype).length, 0);
    const desc = Object.getOwnPropertyDescriptor(Base.prototype, 'fromA');
    assert.equal(desc.enumerable, false);
    assert.equal(desc.writable, true);
    assert.equal(desc.configurable, true);

    const child = new Child(9);
    assert.equal(child.fromA(), 'child(a:9)');

    class Colliding {}
    assert.throws(
        () => installDelegateMethods(Colliding.prototype, [{ dup() {} }, { dup() {} }]),
        /Duplicate delegate method "dup"/,
    );
});

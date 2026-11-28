'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

test('planImage skips small photos and caps the long side at 1600', async () => {
    const { planImage } = await import('../web/js/compress.js');
    assert.equal(planImage({ bytes: 500_000, width: 1200, height: 900 }), null);
    assert.deepEqual(planImage({ bytes: 4_000_000, width: 4000, height: 3000 }), { width: 1600, height: 1200 });
    assert.deepEqual(planImage({ bytes: 3_000_000, width: 1000, height: 800 }), { width: 1000, height: 800 }); // heavy but small: re-encode only
    assert.deepEqual(planImage({ bytes: 900_000, width: 1000, height: 3200 }), { width: 500, height: 1600 });
});

test('planVideo picks bitrate and size from the duration', async () => {
    const { planVideo } = await import('../web/js/compress.js');
    const a = planVideo({ duration: 60, width: 1920, height: 1080 });
    assert.equal(a.videoBps, Math.floor(15 * 1024 * 1024 * 8 / 60) - 128000);
    assert.deepEqual([a.width, a.height], [undefined, 720]);
    const p = planVideo({ duration: 60, width: 1080, height: 1920 }); // portrait: short side is the width
    assert.deepEqual([p.width, p.height], [720, undefined]);
    const low = planVideo({ duration: 200, width: 1920, height: 1080 }); // ~500 kbps
    assert.equal(low.height, 480);
    assert.equal(planVideo({ duration: 60, width: 640, height: 360 }).height, 360); // never enlarge
    assert.equal(planVideo({ duration: 600, width: 1920, height: 1080 }).tooLong, true);
});

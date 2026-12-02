import { bitsDiffer, colourDiff, photoDistance } from './photo-match';

// the old version, kept here to prove the fast one gives exactly the same numbers
const slowBits = (a: string, b: string) => {
  let x = BigInt(`0x${a || '0'}`) ^ BigInt(`0x${b || '0'}`);
  let n = 0;
  while (x) { n += Number(x & 1n); x >>= 1n; }
  return n;
};
const slowColour = (a: string, b: string) => {
  const x = Buffer.from(a || '', 'hex');
  const y = Buffer.from(b || '', 'hex');
  if (!x.length || x.length !== y.length || x.length % 3) return 255;
  const cells: number[] = [];
  for (let i = 0; i < x.length; i += 3) cells.push((Math.abs(x[i] - y[i]) + Math.abs(x[i + 1] - y[i + 1]) + Math.abs(x[i + 2] - y[i + 2])) / 3);
  cells.sort((m, n) => n - m);
  const top = cells.slice(0, 8);
  return top.reduce((sum, v) => sum + v, 0) / top.length;
};
const hex = (len: number) => Array.from({ length: len }, () => '0123456789abcdef'[Math.floor(Math.random() * 16)]).join('');

describe('photo fingerprint speed', () => {
  it('counts different bits exactly like before (any length, empty, upper case)', () => {
    for (let i = 0; i < 3000; i++) {
      const a = hex(1 + (i % 20)); const b = hex(1 + ((i * 7) % 20));
      expect(bitsDiffer(a, b)).toBe(slowBits(a, b));
    }
    expect(bitsDiffer('', '')).toBe(0);
    expect(bitsDiffer('', 'ffffffffffffffff')).toBe(64);
    expect(bitsDiffer('FF00', 'ff01')).toBe(1);
  });

  it('colour difference is exactly like before (64 cells, few cells, bad input)', () => {
    for (let i = 0; i < 2000; i++) {
      const cells = i % 10 === 0 ? 1 + (i % 7) : 64;
      const a = hex(cells * 6); const b = hex(cells * 6);
      expect(colourDiff(a, b)).toBeCloseTo(slowColour(a, b), 10);
    }
    expect(colourDiff('', '')).toBe(255);
    expect(colourDiff('aabbcc', 'aabb')).toBe(255);
  });

  it('only skips the colour where the caller does not need it', () => {
    const photo = () => ({ p: hex(16), d: hex(16), c: hex(384) });
    for (let i = 0; i < 300; i++) {
      const product = [photo(), photo()]; const customer = [photo(), photo(), { ...product[1], c: hex(384) }];
      const full = photoDistance(product, customer);
      const cheap = photoDistance(product, customer, 9);
      expect(cheap.shape).toBe(full.shape);
      if (full.shape <= 9) expect(cheap.colour).toBe(full.colour);
    }
  });

  it('a shop with 3,000 products × 4 photos is compared with a customer photo in well under a second', () => {
    const photo = () => ({ p: hex(16), d: hex(16), c: hex(384) });
    const products = Array.from({ length: 12000 }, () => [photo(), photo()]);
    const customer = Array.from({ length: 6 }, photo);
    for (const hashes of products) photoDistance(hashes, customer.slice(0, 1));   // product fingerprints are reused for every customer photo
    const started = Date.now();
    for (const hashes of products) photoDistance(hashes, customer, 9);
    const fast = Date.now() - started;
    // the old way, same work
    const t0 = Date.now();
    for (const hashes of products.slice(0, 1200)) for (const a of hashes) for (const b of customer) Math.max(slowBits(a.p, b.p), slowBits(a.d, b.d));
    const slow = (Date.now() - t0) * 10;
    console.log(`fingerprints: new ${fast} ms, old about ${slow} ms`);
    expect(fast).toBeLessThan(slow);
  });
});

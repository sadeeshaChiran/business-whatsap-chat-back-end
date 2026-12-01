import { AuthService } from './auth.service';

describe('login stays for 30 days of use (Agent Metra 1 Dec: signed out every day)', () => {
  const OLD = process.env.JWT_SECRET;
  beforeAll(() => { process.env.JWT_SECRET = 'x'.repeat(64); delete process.env.JWT_TTL_SECONDS; });
  afterAll(() => { process.env.JWT_SECRET = OLD; });

  const user = { id: 7, name: 'Agent', email: 'a@b.lk', company_id: 3, token_version: 2 } as any;
  const make = () => new AuthService({ findOne: async () => user } as any, {} as any, {} as any);
  const token = (service: AuthService, ageSeconds: number) => {
    const realNow = Date.now;
    Date.now = () => realNow() - ageSeconds * 1000;
    try { return (service as any).generateToken(user) as string; } finally { Date.now = realNow; }
  };

  it('a new login lasts 30 days', () => {
    const service = make();
    const payload = service.verifyToken(token(service, 0));
    expect(payload.exp - payload.iat).toBe(30 * 24 * 3600);
  });

  it('a token used after 12 hours is renewed; a fresh one is not', async () => {
    const service = make();
    expect(await service.renewIfOld(token(service, 60))).toBeNull();
    const renewed = await service.renewIfOld(token(service, 13 * 3600));
    expect(renewed).toBeTruthy();
    const payload = service.verifyToken(renewed!);
    expect(Math.abs(payload.iat - Math.floor(Date.now() / 1000))).toBeLessThan(5);
  });

  it('no renewal after "sign out everywhere" (token version changed)', async () => {
    const service = make();
    const old = token(service, 13 * 3600);
    user.token_version = 3;
    expect(await service.renewIfOld(old)).toBeNull();
    user.token_version = 2;
  });

  it('the password check does not block the server and still works', async () => {
    const service = make();
    const stored = service.hashPassword('Secret#123');
    expect(await service.verifyPasswordAsync('Secret#123', stored)).toBe(true);
    expect(await service.verifyPasswordAsync('wrong', stored)).toBe(false);
  });
});
